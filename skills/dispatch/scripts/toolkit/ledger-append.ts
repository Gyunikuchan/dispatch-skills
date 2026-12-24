import type { JsonObject } from "../lib/json.ts";
import { insertLedgerRows, writeDb } from "../lib/session-db.ts";
import { readManifest } from "../lib/session.ts";
import {
  appendRule,
  bindDecision,
  checkStepBack,
  integrationHeadTree,
  sameContent,
  withBindHashes,
} from "./append-rules.ts";
import {
  isExternalSkippedNote,
  isLiteNoteKey,
} from "./domain/fix-review-lite.ts";
import type { GitDeps } from "./git.ts";
import { foldLedger } from "./ledger.ts";
import { LOCK_WAIT_MS, withLease } from "./lock.ts";
import type { LockDeps } from "./lock.ts";
import { present } from "./narrow.ts";
import { ToolError } from "./output.ts";
import { defaultKey, validateRecord } from "./records.ts";
import type { Fold, Hashes, LedgerRecord, RecordInput } from "./records.ts";

// The `JsonObject` view lets the stamped record go into a ledger row.
const stampRecord = (
  record: RecordInput,
  key: string,
  seq: number,
  at: string
): LedgerRecord & JsonObject => ({ ...record, key, seq, at });

/** The first rows of a session that does not exist yet, so no lease, manifest or dedupe applies; a `bind` takes `hashes`, which the caller's gate judged. */
export const seedRows = (
  inputs: readonly RecordInput[],
  at: string,
  hashes: Hashes
) =>
  inputs.map((input, index) => {
    // `stored` defaults to false, so the envelope refuses the `seq` and `at` this stamp sets.
    const record = validateRecord(input);

    const row = stampRecord(
      record,
      record.key ?? defaultKey(record),
      index + 1,
      at
    );

    return row.kind === "bind" ? withBindHashes(row, hashes) : row;
  });

/** Refuses a note that only the toolkit may write; a caller that appends an agent's own record passes it as `admit`. */
export const assertHandWritten = (record: LedgerRecord) => {
  if (record.kind !== "note") {
    return;
  }

  if (isExternalSkippedNote(record.key, record.data.text)) {
    throw new ToolError(
      "invalid-input",
      "Only brief fix-review-lite --skip records a skipped lite note"
    );
  }

  if (record.by === "tool" && isLiteNoteKey(record.key)) {
    throw new ToolError(
      "invalid-input",
      "A lite note is by orchestrator; only the toolkit records one by tool"
    );
  }
};

export interface AppendResult {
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
  context: { session: string; root: string; fold: Fold },
  validated: RecordInput,
  judged: Parameters<typeof bindDecision>[1] | undefined
) => {
  const rule = appendRule(validated.kind);

  // Normalizing before dedupe makes the absolute and relative forms of one file one record.
  const normalized = rule.normalize?.(validated, context.root) ?? validated;

  const { record, warnings } =
    judged === undefined
      ? { record: normalized, warnings: [] }
      : bindDecision(normalized, judged);

  const key = record.key ?? defaultKey(record);
  const existing = context.fold.records.find((row) => row.key === key);

  if (existing) {
    if (!sameContent(existing, record)) {
      throw new ToolError("key-conflict", `key ${key} has different content`);
    }

    return { seq: existing.seq };
  }

  const prepared = rule.prepare?.(record, { ...context, key });

  return {
    key,
    record: prepared?.record ?? record,
    warnings: [...warnings, ...(prepared?.warnings ?? [])],
  };
};

/** What every ledger write needs: the lease, and Git for a record that binds the integration tree. */
export type LedgerDeps = LockDeps & GitDeps;

/** The one write path: validates, dedupes and stamps `items` against the fold, refuses missing step-back rulings, commits the batch in one transaction, then extends the fold. */
const commitBatch = async (
  session: string,
  fold: Fold,
  deps: LedgerDeps,
  items: readonly unknown[],
  admit?: (record: LedgerRecord) => void
): Promise<AppendBatch> => {
  // One read serves the batch, so every decision in it binds one tree.
  let head: ReturnType<typeof integrationHeadTree> | undefined;

  const working: Fold = {
    records: [...fold.records],
    lastSeq: fold.lastSeq,
  };

  const context = {
    session,
    root: readManifest(session).repositoryRoot,
    fold: working,
  };

  const results: AppendResult[] = [];
  const toWrite: (LedgerRecord & JsonObject)[] = [];
  const warnings: string[] = [];

  for (const item of items) {
    // `stored` defaults to false, so the envelope refuses the stored-only `seq` and `at`.
    const validated = validateRecord(item);

    const decision = appendRule(validated.kind).judges?.(validated);

    const judged = decision && {
      decision,
      // oxlint-disable-next-line eslint/no-await-in-loop -- the first decision starts the read that later ones share.
      head: await (head ??= integrationHeadTree(session, fold, deps)),
    };

    const prepared = prepareRecord(context, validated, judged);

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
  deps: LedgerDeps,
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
  deps: LedgerDeps,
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
  deps: LedgerDeps
) =>
  await withLedger(session, deps, async ({ fold, appendBatch }) => ({
    ...(await appendBatch(Array.isArray(input) ? input : [input])),
    fold,
  }));
