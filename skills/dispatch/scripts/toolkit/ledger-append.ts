import type { JsonObject } from "../lib/json.ts";
import { insertLedgerRows, writeDb } from "../lib/session-db.ts";
import { readManifest } from "../lib/session.ts";
import { ToolError } from "../lib/tool-error.ts";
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
import { foldLedger, foldRows } from "./ledger.ts";
import { LOCK_WAIT_MS, withLease } from "./lock.ts";
import type { LockDeps } from "./lock.ts";
import { present } from "./narrow.ts";
import { allRows, defaultKey, validateRecord } from "./records.ts";
import type { Fold, Hashes, LedgerRecord, RecordInput } from "./records.ts";

const stampRecord = (
  record: RecordInput,
  key: string,
  seq: number,
  at: string
): LedgerRecord & JsonObject => ({ ...record, key, seq, at });

/** The session does not exist yet, so no lease, manifest or dedupe applies; the caller's gate judged `hashes`. */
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

/** A caller that appends an agent's own record passes this as `admit`. */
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
  results: AppendResult[];
  /** The stored row of each result; a row that ends a dropped follow-up or a cancelled move is not live. */
  rows: LedgerRecord[];
  warnings: string[];
}

type EventKind = "integrate" | "writer";

export interface LedgerTransaction {
  fold: Fold;
  append: (input: unknown) => Promise<AppendResult>;
  /**
   * Records an event that the toolkit made. The key names what the event follows, not its data, so a later event with equal data still records.
   * Without `follows` the event is new by the caller's own state check; a caller whose rerun meets a recorded event again passes a value that the rerun repeats.
   */
  event: <K extends EventKind>(
    kind: K,
    data: RecordInput<K>["data"],
    follows?: string
  ) => Promise<AppendResult>;
  /** `admit` judges each new record before the batch commits. */
  appendBatch: (
    items: readonly unknown[],
    admit?: (record: LedgerRecord) => void
  ) => Promise<AppendBatch>;
}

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

    return { existing };
  }

  const prepared = rule.prepare?.(record, { ...context, key });

  return {
    key,
    record: prepared?.record ?? record,
    warnings: [...warnings, ...(prepared?.warnings ?? [])],
  };
};

export type LedgerDeps = LockDeps & GitDeps;

/** The one write path of the ledger. */
const commitBatch = async (
  session: string,
  fold: Fold,
  deps: LedgerDeps,
  items: readonly unknown[],
  admit?: (record: LedgerRecord) => void
): Promise<AppendBatch> => {
  // One read serves the batch, so every decision in it binds one tree.
  let head: ReturnType<typeof integrationHeadTree> | undefined;

  const context = {
    session,
    root: readManifest(session).repositoryRoot,
    fold,
  };

  const results: AppendResult[] = [];
  const rows: LedgerRecord[] = [];
  const freedKeys = new Map<number, string>();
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

    if ("existing" in prepared) {
      results.push({ seq: prepared.existing.seq, deduped: true });
      rows.push(prepared.existing);
      continue;
    }

    const stored = stampRecord(
      prepared.record,
      prepared.key,
      context.fold.lastSeq + 1,
      new Date(deps.clock()).toISOString()
    );

    admit?.(stored);

    if ((context.fold.dropped ?? []).some((row) => row.key === stored.key)) {
      freedKeys.set(stored.seq, `${stored.key}#${stored.seq}`);
    }

    context.fold = foldRows([...allRows(context.fold), stored]);
    toWrite.push(stored);
    results.push({ seq: stored.seq, deduped: false });
    rows.push(stored);
    warnings.push(...prepared.warnings);
  }

  checkStepBack(session, context.fold, toWrite);

  if (toWrite.length) {
    writeDb(session, (tx) => {
      insertLedgerRows(tx, toWrite, freedKeys);
    });
  }

  // Callers hold this fold through the lease, so it changes in place.
  Object.assign(fold, context.fold);

  return { results, rows, warnings };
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
      event: async (kind, data, follows = String(fold.lastSeq)) =>
        await append({
          kind,
          by: "tool",
          key: `${kind}:${data.phase}:${follows}`,
          data,
        }),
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

export const appendRecords = async (
  session: string,
  input: unknown,
  deps: LedgerDeps
) =>
  await withLedger(session, deps, async ({ fold, appendBatch }) => ({
    ...(await appendBatch(Array.isArray(input) ? input : [input])),
    fold,
  }));
