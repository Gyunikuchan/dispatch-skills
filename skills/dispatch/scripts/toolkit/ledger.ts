import { errorMessage } from "../lib/fs-ext.ts";
import { isRecord, parseJson } from "../lib/json.ts";
import { ledgerRecords, readDb } from "../lib/session-db.ts";
import { ToolError } from "../lib/tool-error.ts";
import { artifactHash } from "./artifacts.ts";
import { readRepositoryFile } from "./contained-path.ts";
import { pendingMove } from "./integration-state.ts";
import {
  allRows,
  artifactKinds,
  isPhase,
  KINDS,
  validateRecord,
} from "./records.ts";
import type { BoundPaths, Fold, Hashes, LedgerRecord } from "./records.ts";

/** The index of the first row of the follow-up that the last `reopened` row opened; -1 without one. */
const followUpStart = (rows: readonly LedgerRecord[]) => {
  const reopened = rows.findLastIndex((row) =>
    isPhase(row, "integrate", "reopened")
  );

  const before = rows.findLastIndex(
    (row, index) =>
      index < reopened &&
      (isPhase(row, "integrate", "reopened") ||
        (isPhase(row, "integrate", "move-started") &&
          row.data.action === "reopen"))
  );

  const started = rows[before];

  return started && isPhase(started, "integrate", "move-started")
    ? before
    : reopened;
};

/** Splits every stored row, in order, into the live rows and the dropped ones. */
export const foldRows = (rows: readonly LedgerRecord[]): Fold => {
  const records: LedgerRecord[] = [];
  const dropped: LedgerRecord[] = [];

  for (const row of rows) {
    if (isPhase(row, "integrate", "dropped")) {
      const start = followUpStart(records);

      dropped.push(...(start === -1 ? [] : records.splice(start)), row);
    } else if (isPhase(row, "integrate", "move-cancelled")) {
      const move = pendingMove({ records, lastSeq: row.seq });

      // The rows between the two stay live, because a cancelled drop may have withdrawn a delivery write.
      dropped.push(
        ...(move?.data.action === row.data.action
          ? records.splice(records.indexOf(move), 1)
          : []),
        row
      );
    } else {
      records.push(row);
    }
  }

  return {
    records,
    dropped: dropped.toSorted((a, b) => a.seq - b.seq),
    lastSeq: rows.at(-1)?.seq ?? 0,
  };
};

export interface DroppedSpan {
  /** The seq of the `dropped` row. */
  seq: number;
  startMs: number;
  endMs: number;
}

/** The time of each dropped follow-up, from its first row to its `dropped` row. */
export const droppedSpans = ({ dropped = [] }: Fold): DroppedSpan[] =>
  dropped.flatMap((row, index) => {
    if (!isPhase(row, "integrate", "dropped")) {
      return [];
    }

    const first = dropped[followUpStart(dropped.slice(0, index))];

    return first
      ? [
          {
            seq: row.seq,
            startMs: Date.parse(first.at),
            endMs: Date.parse(row.at),
          },
        ]
      : [];
  });

export const foldLedger = (session: string): Fold => {
  const records: LedgerRecord[] = [];

  for (const { seq, record } of readDb(session, ledgerRecords)) {
    let kind = "";

    try {
      const parsed = parseJson(record);

      if (isRecord(parsed) && typeof parsed["kind"] === "string") {
        kind = `, kind ${parsed["kind"]}`;
      }

      const stored = validateRecord(parsed, true);

      if (stored.seq !== seq) {
        throw new Error(`seq is ${stored.seq}, not the row number`);
      }

      records.push(stored);
    } catch (error) {
      throw new ToolError(
        "ledger-corrupt",
        `invalid record at seq ${seq}${kind}: ${errorMessage(error)}`
      );
    }
  }

  return foldRows(records);
};

export const currentSnapshot = (root: string, bound: BoundPaths = {}) => {
  const hashes: Hashes = {};
  const bytes: Hashes = {};

  for (const kind of artifactKinds(bound)) {
    const source = readRepositoryFile(root, bound[kind] ?? "");

    bytes[kind] = source;
    hashes[kind] = source === null ? null : artifactHash(kind, source);
  }

  return { bytes, hashes };
};

export const currentHashes = (root: string, bound?: BoundPaths) =>
  currentSnapshot(root, bound).hashes;

/** Reads the dropped rows too, so the history stays complete. */
export const queryLedger = (
  fold: Fold,
  filter: { kind?: unknown; key?: unknown; since?: unknown } = {}
) => {
  if (
    filter.kind !== undefined &&
    !KINDS.some((kind) => kind === filter.kind)
  ) {
    throw new ToolError(
      "invalid-input",
      `filter.kind must be one of: ${KINDS.join(", ")}.`
    );
  }

  let since = 0;

  if (filter.since !== undefined) {
    const text =
      typeof filter.since === "string" || typeof filter.since === "number"
        ? String(filter.since).trim()
        : "";

    since = Number(text);

    if (text === "" || !Number.isSafeInteger(since) || since < 0) {
      throw new ToolError(
        "invalid-input",
        "filter.since must be a nonnegative safe integer."
      );
    }
  }

  return allRows(fold).filter(
    (row) =>
      (filter.kind === undefined || row.kind === filter.kind) &&
      (filter.key === undefined || row.key === filter.key) &&
      row.seq > since
  );
};
