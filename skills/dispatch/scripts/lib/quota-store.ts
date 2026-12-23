import crypto from "node:crypto";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { nodeErrorCode } from "./fs-ext.ts";
import { sha256 } from "./hash.ts";
import { isNonBlank } from "./json.ts";
import type {
  DeadCliEntry,
  DeadCliKey,
  DeadCliRecord,
  EmptyOutputKey,
  EmptyOutputRecord,
  QuotaGeneration,
  QuotaKey,
  QuotaObservation,
} from "./quota-record.ts";
import {
  isDeadCliRecord,
  isEmptyOutputRecord,
  isQuotaGeneration,
  isQuotaObservation,
  keyTuple,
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

/** Docs keys keep the session-relative name each record had as a file. */
const QUOTA_ROOT = `${STATE_DIR}/quota/`;
const EMPTY_OUTPUT_ROOT = `${QUOTA_ROOT}empty-output-`;
const DEAD_CLI_ROOT = `${QUOTA_ROOT}dead-cli/`;

const KEY_LIMIT = 2048;
const RECORD_LIMIT = 4096;

/** The docs-key prefix of one store key; the hash keeps a slot id such as `codex[0]` out of it. */
const baseOf = (root: string, ...parts: readonly (string | null)[]) => {
  const tuple = keyTuple(...parts);

  if (
    parts.some((part) => part !== null && !isNonBlank(part)) ||
    Buffer.byteLength(tuple) > KEY_LIMIT
  ) {
    throw quotaScopeError("Invalid quota key");
  }

  return `${root}${sha256(tuple)}`;
};

const quotaBase = (key: QuotaKey) =>
  baseOf(QUOTA_ROOT, key.platform, key.model, key.mode);

const freshGeneration = ({
  platform,
  model,
  mode,
}: QuotaKey): QuotaGeneration => ({
  schemaVersion: 2,
  key: { platform, model, mode },
  generation: crypto.randomUUID(),
});

const withinLimit = (body: unknown) =>
  Buffer.byteLength(JSON.stringify(body)) <= RECORD_LIMIT;

// SECTION: Sequence stores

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

/** The rows of one key's sequence store, newest first. */
const keyRows = (session: string, store: DocStore, base: string) =>
  readDb(session, (db) => sequenceGroups(db, store, `${base}/`).get("") ?? []);

/** `null` stands for a malformed row, so a reader can tell a gap from a short history. */
const wellFormed = <T>(
  rows: readonly SequenceRow[],
  is: (body: unknown, seq: number) => body is T
) =>
  rows.map(({ seq, body }) =>
    withinLimit(body) && is(body, seq) ? body : null
  );

// NOTE: a `putDocOnce` hit takes the next seq, so concurrent writers never overwrite or share a seq.
const claimSeq = <T extends object>(
  session: string,
  store: DocStore,
  base: string,
  record: (seq: number) => T
): T => {
  for (let seq = (keyRows(session, store, base)[0]?.seq ?? 0) + 1; ; seq += 1) {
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

// SECTION: Handle

/** The quota and breaker rows of one session. Every call throws on a store fault or a session of another repository. */
export const quotaStore = (sessionDir: string, repositoryRoot: string) => {
  const session = path.resolve(sessionDir);
  let owned = false;

  // Runs before any database opens, because a nested open on a real file waits on its own lock.
  const ownedSession = () => {
    if (
      !owned &&
      sessionOwnershipFault(session, repositoryRoot, readManifest(session)) !==
        undefined
    ) {
      throw quotaScopeError("Quota session ownership mismatch");
    }

    owned = true;

    return session;
  };

  return {
    /** The key's generation marker; the first reader claims a fresh one and every racer adopts the stored winner. */
    generation: (key: QuotaKey): QuotaGeneration => {
      const markerKey = `${quotaBase(key)}/generation.json`;

      const value =
        readDb(ownedSession(), (db) => getDoc(db, "quota", markerKey)) ??
        writeDb(
          ownedSession(),
          (tx) => putDocOnce(tx, "quota", markerKey, freshGeneration(key)).body
        );

      if (!withinLimit(value) || !isQuotaGeneration(value, key)) {
        throw new Error("Invalid quota generation");
      }

      return value;
    },

    /** Starts a new generation, so no stored observation applies to the key; the last committed one wins. */
    renewGeneration: (key: QuotaKey) => {
      const markerKey = `${quotaBase(key)}/generation.json`;
      const generation = freshGeneration(key);

      writeDb(ownedSession(), (tx) => {
        putDoc(tx, "quota", markerKey, generation);
      });

      return generation;
    },

    /** The well-formed observations of `marker` in `buckets`. */
    observations: (marker: QuotaGeneration, buckets: readonly number[]) => {
      const base = quotaBase(marker.key);

      return readDb(ownedSession(), (db) =>
        buckets.flatMap((bucket): QuotaObservation[] => {
          const value = getDoc(
            db,
            "quota",
            `${base}/${marker.generation}.${bucket}.json`
          );

          return value !== undefined &&
            withinLimit(value) &&
            isQuotaObservation(value, marker, bucket)
            ? [value]
            : [];
        })
      );
    },

    /** Keeps the first observation of a bucket and reports whether this one is it. It never changes a marker, so a late completion cannot revive its generation. */
    observe: (marker: QuotaGeneration, bucket: number, observedAt: number) => {
      const row: QuotaObservation = { ...marker, bucket, observedAt };
      const docKey = `${quotaBase(marker.key)}/${marker.generation}.${bucket}.json`;

      return writeDb(
        ownedSession(),
        (tx) => putDocOnce(tx, "quota", docKey, row).inserted
      );
    },

    /** One key's empty-output rows, newest first. */
    emptyOutputs: (key: EmptyOutputKey) =>
      wellFormed(
        keyRows(
          ownedSession(),
          "empty_output",
          baseOf(EMPTY_OUTPUT_ROOT, key.platform, key.model)
        ),
        (body, seq) => isEmptyOutputRecord(body, key, seq)
      ),

    appendEmptyOutput: (
      { platform, model }: EmptyOutputKey,
      kind: EmptyOutputRecord["kind"],
      observedAt: number
    ) =>
      claimSeq(
        ownedSession(),
        "empty_output",
        baseOf(EMPTY_OUTPUT_ROOT, platform, model),
        (seq): EmptyOutputRecord => ({
          schemaVersion: 2,
          kind,
          platform,
          model,
          seq,
          observedAt,
        })
      ),

    /** One slot's dead-CLI rows, newest first. */
    deadClis: (key: DeadCliKey) =>
      wellFormed(
        keyRows(
          ownedSession(),
          "dead_cli",
          baseOf(DEAD_CLI_ROOT, key.platform, key.slot)
        ),
        isDeadCliRecord
      ),

    /** The newest dead-CLI row of every slot that has a well-formed one. */
    latestDeadClis: () =>
      readDb(ownedSession(), (db) =>
        [...sequenceGroups(db, "dead_cli", DEAD_CLI_ROOT).values()].flatMap(
          (rows) =>
            wellFormed(rows.slice(0, 1), isDeadCliRecord).filter(
              (row) => row !== null
            )
        )
      ),

    appendDeadCli: (
      { platform, slot }: DeadCliKey,
      entry: DeadCliEntry,
      observedAt: number
    ) =>
      claimSeq(
        ownedSession(),
        "dead_cli",
        baseOf(DEAD_CLI_ROOT, platform, slot),
        (seq): DeadCliRecord => ({
          schemaVersion: 2,
          ...entry,
          platform,
          slot,
          seq,
          observedAt,
        })
      ),
  };
};

export type QuotaStore = ReturnType<typeof quotaStore>;
