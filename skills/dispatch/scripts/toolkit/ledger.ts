import { errorMessage } from "../lib/fs-ext.ts";
import { isRecord, parseJson } from "../lib/json.ts";
import { ledgerRecords, readDb } from "../lib/session-db.ts";
import { artifactHash } from "./artifacts.ts";
import { readRepositoryFile } from "./contained-path.ts";
import { ToolError } from "./output.ts";
import { artifactKinds, KINDS, validateRecord } from "./records.ts";
import type { BoundPaths, Fold, Hashes, LedgerRecord } from "./records.ts";

export const foldLedger = (session: string): Fold => {
  const records: LedgerRecord[] = [];

  for (const { seq, record } of readDb(session, ledgerRecords)) {
    let kind = "";

    try {
      const parsed = parseJson(record);

      // The kind shows even when validation refuses the rest of the record.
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
        2,
        "ledger-corrupt",
        `invalid record at seq ${seq}${kind}: ${errorMessage(error)}`
      );
    }
  }

  return { records, lastSeq: records.at(-1)?.seq ?? 0 };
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

export const queryLedger = (
  fold: Fold,
  filter: { kind?: unknown; key?: unknown; since?: unknown } = {}
) => {
  if (
    filter.kind !== undefined &&
    !KINDS.some((kind) => kind === filter.kind)
  ) {
    throw new ToolError(
      1,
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
        1,
        "invalid-input",
        "filter.since must be a nonnegative safe integer."
      );
    }
  }

  return fold.records.filter(
    (row) =>
      (filter.kind === undefined || row.kind === filter.kind) &&
      (filter.key === undefined || row.key === filter.key) &&
      row.seq > since
  );
};
