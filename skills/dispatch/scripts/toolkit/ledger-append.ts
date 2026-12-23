import type { JsonObject } from "../lib/json.ts";
import { insertLedgerRows, writeDb } from "../lib/session-db.ts";
import { readManifest } from "../lib/session.ts";
import {
  appendRule,
  checkStepBack,
  integrationHeadTree,
} from "./append-rules.ts";
import {
  isExternalSkippedNote,
  isLiteNoteKey,
} from "./domain/fix-review-lite.ts";
import { CLEANUP_KEY } from "./domain/ids.ts";
import { stableValue } from "./domain/stable-value.ts";
import type { GitDeps } from "./git.ts";
import { foldLedger } from "./ledger.ts";
import { LOCK_WAIT_MS, withLease } from "./lock.ts";
import type { LockDeps } from "./lock.ts";
import { present } from "./narrow.ts";
import { ToolError } from "./output.ts";
import { defaultKey, validateRecord } from "./records.ts";
import type { Fold, LedgerRecord, RecordInput } from "./records.ts";

// The `JsonObject` view lets the stamped record go into a ledger row.
const stampRecord = (
  record: RecordInput,
  key: string,
  seq: number,
  at: string
): LedgerRecord & JsonObject => ({ ...record, key, seq, at });

/** Validates and stamps one batch with consecutive seqs from `firstSeq`; it reads no manifest and takes no lease, so it runs before a session exists. */
export const stampRecords = (
  inputs: readonly RecordInput[],
  firstSeq: number,
  at: string
) =>
  inputs.map((input, index) => {
    // `stored` defaults to false, so the envelope refuses the `seq` and `at` this stamp sets.
    const record = validateRecord(input);

    return stampRecord(
      record,
      record.key ?? defaultKey(record),
      firstSeq + index,
      at
    );
  });

/** Refuses a note that only the toolkit may write; a caller that appends an agent's own record passes it as `admit`. */
export const assertHandWritten = (record: LedgerRecord) => {
  if (record.kind !== "note") {
    return;
  }

  if (CLEANUP_KEY.parse(record.key) !== null) {
    throw new ToolError(
      1,
      "invalid-input",
      "Use ledger append - --cleanup for a bound cleanup checkpoint"
    );
  }

  if (isExternalSkippedNote(record.key, record.data.text)) {
    throw new ToolError(
      1,
      "invalid-input",
      "Only brief fix-review-lite --skip records a skipped lite note"
    );
  }

  if (record.by === "tool" && isLiteNoteKey(record.key)) {
    throw new ToolError(
      1,
      "invalid-input",
      "A lite note is by orchestrator; only the toolkit records one by tool"
    );
  }
};

interface AppendResult {
  seq: number;
  deduped: boolean;
}

interface AppendBatch {
  /** One result per item, in order. */
  results: AppendResult[];
  warnings: string[];
}

export interface LedgerTransaction {
  fold: Fold;
  append: (input: unknown) => Promise<AppendResult>;
  /** Appends every item or none; `admit` judges each new record before the batch commits. */
  appendBatch: (
    items: readonly unknown[],
    admit?: (record: LedgerRecord) => void
  ) => Promise<AppendBatch>;
}

/** The record to store under a new key, or the seq of the record that already holds the key with the same content. */
const prepareRecord = (
  session: string,
  fold: Fold,
  validated: RecordInput,
  tree: Awaited<ReturnType<typeof integrationHeadTree>>
) => {
  const rule = appendRule(validated.kind);
  const root = readManifest(session).repositoryRoot;

  // Normalizing before dedupe makes the absolute and relative forms of one file one record.
  const record = rule.normalize?.(validated, { root, tree }) ?? validated;

  const key = record.key ?? defaultKey(record);
  const existing = fold.records.find((row) => row.key === key);

  if (existing) {
    const content = ({ kind, by, quote, data }: RecordInput) =>
      stableValue({
        kind,
        by,
        ...(quote !== undefined && { quote }),
        data:
          kind === record.kind
            ? (rule.identity?.(data, record.data) ?? data)
            : data,
      });

    if (content(existing) !== content(record)) {
      throw new ToolError(
        2,
        "key-conflict",
        `key ${key} has different content`
      );
    }

    return { seq: existing.seq };
  }

  return {
    key,
    ...(rule.prepare?.(record, { session, root, fold, key }) ?? {
      record,
      warnings: [],
    }),
  };
};

/** The one write path: validates, dedupes and stamps `items` against the fold, refuses missing step-back rulings, commits the batch in one transaction, then extends the fold. */
const commitBatch = async (
  session: string,
  fold: Fold,
  deps: LockDeps & Partial<GitDeps>,
  items: readonly unknown[],
  admit?: (record: LedgerRecord) => void
): Promise<AppendBatch> => {
  // One read serves the batch, so every decision in it binds one tree.
  let head: ReturnType<typeof integrationHeadTree> | undefined;

  const working: Fold = {
    records: [...fold.records],
    lastSeq: fold.lastSeq,
  };

  const results: AppendResult[] = [];
  const toWrite: (LedgerRecord & JsonObject)[] = [];
  const warnings: string[] = [];

  for (const item of items) {
    // `stored` defaults to false, so the envelope refuses the stored-only `seq` and `at`.
    const validated = validateRecord(item);

    const tree =
      appendRule(validated.kind).judgesTree?.(validated) === true
        ? // oxlint-disable-next-line eslint/no-await-in-loop -- the first decision starts the read that later ones share.
          await (head ??= integrationHeadTree(session, fold, deps))
        : null;

    const prepared = prepareRecord(session, working, validated, tree);

    if ("seq" in prepared) {
      results.push({ seq: prepared.seq, deduped: true });
      continue;
    }

    const stored = stampRecord(
      prepared.record,
      prepared.key,
      working.lastSeq + 1,
      new Date(deps.clock()).toISOString()
    );

    admit?.(stored);
    working.records.push(stored);
    working.lastSeq = stored.seq;
    toWrite.push(stored);
    results.push({ seq: stored.seq, deduped: false });
    warnings.push(...prepared.warnings);
  }

  checkStepBack(session, working, toWrite);

  if (toWrite.length) {
    writeDb(session, (tx) => {
      insertLedgerRows(tx, toWrite);
    });
  }

  fold.records.push(...toWrite);
  fold.lastSeq = working.lastSeq;

  return { results, warnings };
};

export const withLedger = async <T>(
  session: string,
  deps: LockDeps & Partial<GitDeps>,
  fn: (tx: LedgerTransaction) => Promise<T>
) =>
  await withLease(session, "session", deps, LOCK_WAIT_MS, async (broken) => {
    const fold = foldLedger(session);

    const append = async (input: unknown) => {
      const { results } = await commitBatch(session, fold, deps, [input]);

      return present(results[0], "an append result");
    };

    if (broken) {
      await append({
        kind: "note",
        key: `stale-lock:${broken.host}:${broken.pid}:${broken.at}`,
        by: "tool",
        data: {
          text: `Broke stale lock from pid ${broken.pid} on ${broken.host}`,
        },
      });
    }

    return await fn({
      fold,
      append,
      appendBatch: async (items, admit) =>
        await commitBatch(session, fold, deps, items, admit),
    });
  });

export const withPostFold = async <T extends object>(
  session: string,
  deps: LockDeps & Partial<GitDeps>,
  fn: (tx: LedgerTransaction) => Promise<T>
) =>
  await withLedger(session, deps, async (tx) => ({
    ...(await fn(tx)),
    postFold: tx.fold,
  }));

/** Appends one record or one batch as its own transaction. */
export const appendRecords = async (
  session: string,
  input: unknown,
  deps: LockDeps & Partial<GitDeps>
) =>
  await withLedger(session, deps, async ({ fold, appendBatch }) => ({
    ...(await appendBatch(Array.isArray(input) ? input : [input])),
    fold,
  }));
