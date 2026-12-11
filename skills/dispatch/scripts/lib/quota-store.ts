import crypto from "node:crypto";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

import type {
  DeadCliEntry,
  DeadCliKey,
  DeadCliRecord,
  EmptyOutputKey,
  EmptyOutputRecord,
  QuotaGeneration,
  QuotaKey,
  QuotaObservation,
} from "../toolkit/types.ts";
import { nodeErrorCode } from "./fs-ext.ts";
import { sha256 } from "./hash.ts";
import { isNonBlank, isRecord } from "./json.ts";
import {
  isGenerationId,
  isQuotaGeneration,
  isQuotaObservation,
  keyTuple,
  RECORD_LIMIT,
  quotaKeyTuple,
} from "./quota-record.ts";
import {
  getDoc,
  listDocs,
  putDoc,
  putDocOnce,
  readDb,
  writeDb,
} from "./session-db.ts";
import type { DocStore } from "./session-db.ts";
import { STATE_DIR } from "./session-paths.ts";
import { readManifest, sessionOwnershipFault } from "./session.ts";

const QUOTA_SCOPE = "EQUOTA_SCOPE";

const quotaScopeError = (message: string) =>
  Object.assign(new Error(message), { code: QUOTA_SCOPE });

/** The caller named a quota store it may not use: a foreign session or an invalid key. */
export const isQuotaScopeError = (error: unknown): error is Error =>
  error instanceof Error && nodeErrorCode(error) === QUOTA_SCOPE;

interface QuotaStoreOptions {
  sessionDir: string;
  repositoryRoot: string;
  bucketWidth: number;
}

interface QuotaState {
  generations: QuotaGeneration[];
  observations: QuotaObservation[];
  warnings: string[];
}

const WARNING = "Quota state unavailable; use the normal platform cascade.";

/** Docs keys keep the session-relative name each record had as a file. */
const QUOTA_ROOT = `${STATE_DIR}/quota`;
const DEAD_CLI_ROOT = `${QUOTA_ROOT}/dead-cli`;

const copyKey = (key: QuotaKey) => ({
  platform: key.platform,
  model: key.model,
  mode: key.mode,
});

const validKey = (key: QuotaKey) =>
  isNonBlank(key.platform) &&
  isNonBlank(key.mode) &&
  (key.model === null || isNonBlank(key.model)) &&
  Buffer.byteLength(quotaKeyTuple(key)) <= 2048;

const freshGeneration = (key: QuotaKey): QuotaGeneration => ({
  schemaVersion: 2,
  key: copyKey(key),
  generation: crypto.randomUUID(),
});

/** Resolves the session before any database opens, because a nested open on a real file waits on its own lock. */
const ownedSession = (options: QuotaStoreOptions) => {
  const session = path.resolve(options.sessionDir);

  if (
    sessionOwnershipFault(
      session,
      options.repositoryRoot,
      readManifest(session)
    ) !== undefined
  ) {
    throw quotaScopeError("Quota session ownership mismatch");
  }

  return session;
};

/** The owned session and the docs-key prefix of one quota key's marker and bucket rows. */
const quotaScope = (options: QuotaStoreOptions, key: QuotaKey) => {
  if (
    !Number.isSafeInteger(options.bucketWidth) ||
    options.bucketWidth <= 0 ||
    !validKey(key)
  ) {
    throw quotaScopeError("Invalid quota key or bucket width");
  }

  return {
    session: ownedSession(options),
    base: `${QUOTA_ROOT}/${sha256(quotaKeyTuple(key))}`,
  };
};

/** The key's generation marker; the first reader claims a fresh one and every racer adopts the stored winner. */
const adoptGeneration = (session: string, base: string, key: QuotaKey) => {
  const markerKey = `${base}/generation.json`;

  const value =
    readDb(session, (db) => getDoc(db, "quota", markerKey)) ??
    writeDb(
      session,
      (tx) => putDocOnce(tx, "quota", markerKey, freshGeneration(key)).body
    );

  if (!isQuotaGeneration(value, key)) {
    throw new Error("Invalid quota generation");
  }

  return value;
};

/** Read only the exact marker and two buckets for each configured key, including reserves. */
export const readQuotaState = (
  options: QuotaStoreOptions,
  keys: readonly QuotaKey[],
  now: number
) => {
  const result: QuotaState = {
    generations: [],
    observations: [],
    warnings: [],
  };

  if (!Number.isSafeInteger(now) || now < 0) {
    return { ...result, warnings: [WARNING] };
  }

  for (const key of keys) {
    try {
      const { session, base } = quotaScope(options, key);
      const generation = adoptGeneration(session, base, key);
      const observations: QuotaObservation[] = [];
      const bucket = Math.floor(now / options.bucketWidth);

      for (const number of [bucket, bucket - 1]) {
        if (number < 0) {
          continue;
        }

        try {
          const value = readDb(session, (db) =>
            getDoc(
              db,
              "quota",
              `${base}/${generation.generation}.${number}.json`
            )
          );

          if (value === undefined) {
            continue;
          }

          if (
            !isQuotaObservation(
              value,
              key,
              generation.generation,
              options.bucketWidth,
              now
            ) ||
            value.bucket !== number
          ) {
            throw new Error("Invalid quota observation");
          }

          if (now - value.observedAt < options.bucketWidth) {
            observations.push(value);
          }
        } catch {
          if (!result.warnings.length) {
            result.warnings.push(WARNING);
          }
        }
      }

      result.generations.push(generation);
      result.observations.push(...observations);
    } catch {
      if (!result.warnings.length) {
        result.warnings.push(WARNING);
      }
    }
  }

  return result;
};

/** Publication never changes a marker, including for a late old-generation completion. */
export const publishQuotaFailure = (
  options: QuotaStoreOptions,
  key: QuotaKey,
  generation: string,
  observedAt: number
) => {
  try {
    const row: QuotaObservation = {
      schemaVersion: 2,
      key: copyKey(key),
      generation,
      observedAt,
      bucket: Math.floor(observedAt / options.bucketWidth),
    };

    if (
      !validKey(row.key) ||
      !isGenerationId(row.generation) ||
      !Number.isSafeInteger(observedAt) ||
      observedAt < 0
    ) {
      throw new Error("Invalid quota observation");
    }

    const { session, base } = quotaScope(options, key);

    return {
      published: writeDb(
        session,
        (tx) =>
          putDocOnce(
            tx,
            "quota",
            `${base}/${generation}.${row.bucket}.json`,
            row
          ).inserted
      ),
    };
  } catch {
    return { published: false, warning: WARNING };
  }
};

/** Reset one exact key with one upsert; the last committed generation wins. */
export const reprobeQuota = (
  options: QuotaStoreOptions,
  key: QuotaKey
): QuotaGeneration => {
  const { session, base } = quotaScope(options, key);
  const generation = freshGeneration(key);

  writeDb(session, (tx) => {
    putDoc(tx, "quota", `${base}/generation.json`, generation);
  });

  return generation;
};

// SECTION: Empty-output breaker

export interface EmptyOutputSnapshot {
  records: EmptyOutputRecord[];
  warnings: string[];
}

const emptyOutputKeyValid = (key: EmptyOutputKey) =>
  isNonBlank(key.platform) &&
  (key.model === null || isNonBlank(key.model)) &&
  Buffer.byteLength(keyTuple(key.platform, key.model)) <= 2048;

const emptyOutputScope = (options: QuotaStoreOptions, key: EmptyOutputKey) => {
  if (!emptyOutputKeyValid(key)) {
    throw new Error("Invalid empty-output key");
  }

  return {
    session: ownedSession(options),
    base: `${QUOTA_ROOT}/empty-output-${sha256(keyTuple(key.platform, key.model))}`,
  };
};

interface SequenceRow {
  seq: number;
  body: unknown;
}

/** Rows of one sequence store grouped by the key segment between `prefix` and `<seq>.json` (`""` when none), newest first by numeric `seq`: `10.json` sorts before `9.json` as text. */
const sequenceGroups = (db: DatabaseSync, store: DocStore, prefix: string) => {
  const groups = new Map<string, SequenceRow[]>();

  for (const { key, body } of listDocs(db, store, prefix)) {
    const match = /^(?:(?<group>[^/]+)\/)?(?<seq>[1-9]\d*)\.json$/u.exec(
      key.slice(prefix.length)
    );

    const seq = Number(match?.groups?.["seq"]);

    if (match !== null && Number.isSafeInteger(seq)) {
      const group = match.groups?.["group"] ?? "";
      const rows = groups.get(group) ?? [];

      rows.push({ seq, body });
      groups.set(group, rows);
    }
  }

  for (const rows of groups.values()) {
    rows.sort((a, b) => b.seq - a.seq);
  }

  return groups;
};

const emptyOutputRecordOf = (
  value: unknown,
  key: EmptyOutputKey,
  seq: number
): EmptyOutputRecord => {
  if (!isRecord(value)) {
    throw new Error("Invalid empty-output record");
  }

  const { kind, observedAt } = value;

  if (
    value["schemaVersion"] !== 2 ||
    (kind !== "empty-output-failure" && kind !== "empty-output-reset") ||
    value["platform"] !== key.platform ||
    value["model"] !== key.model ||
    value["seq"] !== seq ||
    typeof observedAt !== "number" ||
    !Number.isSafeInteger(observedAt) ||
    observedAt < 0
  ) {
    throw new Error("Invalid empty-output record");
  }

  return {
    schemaVersion: 2,
    kind,
    platform: key.platform,
    model: key.model,
    seq,
    observedAt,
  };
};

// Stops at the latest reset (every reset kind ends in "-reset"): older records cannot change the open state and are never judged.
const readSinceReset = <T extends { kind: string }>(
  rows: readonly SequenceRow[],
  parse: (value: unknown, seq: number) => T
) => {
  const records: T[] = [];

  for (const { seq, body } of rows) {
    // A body over the record bound reads as corrupt, however well-shaped.
    if (Buffer.byteLength(JSON.stringify(body)) > RECORD_LIMIT) {
      throw new Error("Oversized quota record");
    }

    const record = parse(body, seq);

    records.push(record);

    if (record.kind.endsWith("-reset")) {
      break;
    }
  }

  return records.toReversed();
};

export const readEmptyOutputBreaker = (
  options: QuotaStoreOptions,
  key: EmptyOutputKey
): EmptyOutputSnapshot => {
  try {
    const { session, base } = emptyOutputScope(options, key);

    const rows = readDb(
      session,
      (db) => sequenceGroups(db, "empty_output", `${base}/`).get("") ?? []
    );

    return {
      records: readSinceReset(rows, (value, seq) =>
        emptyOutputRecordOf(value, key, seq)
      ),
      warnings: [],
    };
  } catch {
    return { records: [], warnings: [WARNING] };
  }
};

// NOTE: a `putDocOnce` hit takes the next seq, so concurrent writers never overwrite or share a seq.
const claimSeq = <T extends object>(
  session: string,
  store: DocStore,
  base: string,
  record: (seq: number) => T
): T => {
  const newest = readDb(
    session,
    (db) => sequenceGroups(db, store, `${base}/`).get("")?.[0]?.seq
  );

  for (let seq = (newest ?? 0) + 1; ; seq += 1) {
    const row = record(seq);

    if (
      writeDb(
        session,
        (tx) => putDocOnce(tx, store, `${base}/${seq}.json`, row).inserted
      )
    ) {
      return row;
    }
  }
};

const publishEmptyOutput = (
  options: QuotaStoreOptions,
  key: EmptyOutputKey,
  kind: EmptyOutputRecord["kind"],
  observedAt: number
): EmptyOutputRecord => {
  if (!Number.isSafeInteger(observedAt) || observedAt < 0) {
    throw new Error("Invalid empty-output observation");
  }

  const { session, base } = emptyOutputScope(options, key);

  return claimSeq(session, "empty_output", base, (seq) => ({
    schemaVersion: 2,
    kind,
    platform: key.platform,
    model: key.model,
    seq,
    observedAt,
  }));
};

const tryPublishEmptyOutput = (
  options: QuotaStoreOptions,
  key: EmptyOutputKey,
  kind: EmptyOutputRecord["kind"],
  observedAt: number
) => {
  try {
    publishEmptyOutput(options, key, kind, observedAt);

    return { published: true };
  } catch {
    return { published: false, warning: WARNING };
  }
};

export const recordEmptyOutputFailure = (
  options: QuotaStoreOptions,
  key: EmptyOutputKey,
  observedAt: number
) => tryPublishEmptyOutput(options, key, "empty-output-failure", observedAt);

export const resetEmptyOutputBreaker = (
  options: QuotaStoreOptions,
  key: EmptyOutputKey,
  observedAt: number
) => tryPublishEmptyOutput(options, key, "empty-output-reset", observedAt);

// Explicit reprobe: a write failure surfaces to the caller instead of failing open.
export const reprobeEmptyOutputBreaker = (
  options: QuotaStoreOptions,
  key: EmptyOutputKey,
  observedAt: number
) => publishEmptyOutput(options, key, "empty-output-reset", observedAt);

// SECTION: Dead-CLI breaker

const safeInt = (value: unknown): value is number =>
  Number.isSafeInteger(value);

const validDeadCli = (value: unknown, seq: number): value is DeadCliRecord =>
  isRecord(value) &&
  value["schemaVersion"] === 2 &&
  value["seq"] === seq &&
  typeof value["platform"] === "string" &&
  typeof value["slot"] === "string" &&
  safeInt(value["observedAt"]) &&
  (value["kind"] === "round-failure"
    ? typeof value["review"] === "string" &&
      safeInt(value["round"]) &&
      (value["cls"] === "empty-output" ||
        value["cls"] === "not-found" ||
        value["cls"] === "timeout")
    : value["kind"] === "round-reset" &&
      (value["reason"] === "settled" || value["reason"] === "reprobe") &&
      (value["review"] === undefined || typeof value["review"] === "string") &&
      (value["round"] === undefined || safeInt(value["round"])));

const deadCliRecordOf = (value: unknown, seq: number) => {
  if (!validDeadCli(value, seq)) {
    throw new Error("Invalid dead-CLI record");
  }

  return value;
};

// The slot id (for example codex[0]) never reaches a key: the key segment is a hash.
const deadCliScope = (options: QuotaStoreOptions, key: DeadCliKey) => ({
  session: ownedSession(options),
  base: `${DEAD_CLI_ROOT}/${sha256(keyTuple(key.platform, key.slot))}`,
});

// Fail open: a corrupt or unreadable store reads closed.
export const readDeadCliBreaker = (
  options: QuotaStoreOptions,
  key: DeadCliKey
) => {
  try {
    const { session, base } = deadCliScope(options, key);

    const rows = readDb(
      session,
      (db) => sequenceGroups(db, "dead_cli", `${base}/`).get("") ?? []
    );

    return { records: readSinceReset(rows, deadCliRecordOf) };
  } catch {
    return { records: [] };
  }
};

// Throws on a store fault: the reprobe surfaces it, the voice ignores it.
export const publishDeadCli = (
  options: QuotaStoreOptions,
  key: DeadCliKey,
  entry: DeadCliEntry,
  observedAt: number
) => {
  const { session, base } = deadCliScope(options, key);

  return claimSeq(session, "dead_cli", base, (seq): DeadCliRecord => ({
    schemaVersion: 2,
    ...entry,
    platform: key.platform,
    slot: key.slot,
    seq,
    observedAt,
  }));
};

// Explicit reprobe resets every slot of the platform; a write failure surfaces. Each slot is judged alone, so a slot with an invalid record reads closed and never stops another slot's reset.
export const reprobeDeadCliBreaker = (
  options: QuotaStoreOptions,
  platform: string,
  observedAt: number
) => {
  const session = ownedSession(options);

  const slots = readDb(session, (db) =>
    [...sequenceGroups(db, "dead_cli", `${DEAD_CLI_ROOT}/`).values()].flatMap(
      (rows) => {
        try {
          const newest = readSinceReset(rows, deadCliRecordOf).at(-1);

          return newest?.platform === platform ? [newest] : [];
        } catch {
          return [];
        }
      }
    )
  );

  for (const newest of slots) {
    publishDeadCli(
      options,
      newest,
      { kind: "round-reset", reason: "reprobe" },
      observedAt
    );
  }
};
