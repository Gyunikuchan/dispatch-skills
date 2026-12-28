// What a session remembers about failing CLIs: one doc per key holds its current state.
import { isSlotSkipClass } from "./failure-class.ts";
import type { SlotSkipClass } from "./failure-class.ts";
import { isCount, isRecord } from "./json.ts";
import { getDoc, listDocs, putDoc, readDb, writeDb } from "./session-db.ts";

export interface QuotaKey {
  platform: string;
  model: string | null;
  mode: string;
}

export type EmptyOutputKey = Pick<QuotaKey, "platform" | "model">;

export interface DeadCliKey {
  platform: string;
  slot: string;
}

export interface DeadCliFailure {
  review: string;
  round: number;
  cls: SlotSkipClass;
}

const docKey = (...parts: readonly (string | null)[]) => JSON.stringify(parts);

export const quotaDocKey = ({ platform, model, mode }: QuotaKey) =>
  docKey(platform, model, mode);

// SECTION: Guards
// An absent or malformed doc reads as healthy, so that a damaged one never skips a launch.

interface QuotaState {
  /** Counts the reprobes of the key. */
  generation: number;
  failedAt: number | null;
}

const quotaState = (value: unknown): QuotaState => {
  const healthy = { generation: 0, failedAt: null };

  if (!isRecord(value)) {
    return healthy;
  }

  const { generation, failedAt } = value;

  return isCount(generation) && (failedAt === null || isCount(failedAt))
    ? { generation, failedAt }
    : healthy;
};

const streakOf = (value: unknown) =>
  isRecord(value) && isCount(value["streak"]) ? value["streak"] : 0;

const isDeadCliFailure = (value: unknown): value is DeadCliFailure =>
  isRecord(value) &&
  typeof value["review"] === "string" &&
  isCount(value["round"]) &&
  isSlotSkipClass(value["cls"]);

const failuresOf = (value: unknown): readonly DeadCliFailure[] =>
  Array.isArray(value) && value.every(isDeadCliFailure) ? value : [];

// SECTION: Handle

/** Every call throws on a store fault. */
export const quotaStore = (session: string) => ({
  quota: (key: QuotaKey) =>
    quotaState(readDb(session, (db) => getDoc(db, "quota", quotaDocKey(key)))),

  /** Does nothing after a reprobe that followed the read of `generation`. */
  quotaFailed: (key: QuotaKey, generation: number, failedAt: number) => {
    const id = quotaDocKey(key);

    writeDb(session, (tx) => {
      if (quotaState(getDoc(tx, "quota", id)).generation === generation) {
        putDoc(tx, "quota", id, { generation, failedAt });
      }
    });
  },

  emptyOutputStreak: ({ platform, model }: EmptyOutputKey) =>
    streakOf(
      readDb(session, (db) =>
        getDoc(db, "empty_output", docKey(platform, model))
      )
    ),

  settleEmptyOutput: (
    { platform, model }: EmptyOutputKey,
    emptyOutput: boolean
  ) => {
    const id = docKey(platform, model);

    writeDb(session, (tx) => {
      const current = streakOf(getDoc(tx, "empty_output", id));
      const streak = emptyOutput ? current + 1 : 0;

      if (streak !== current) {
        putDoc(tx, "empty_output", id, { streak });
      }
    });
  },

  /** The failed rounds since the last round that the CLI did not fail, newest first. */
  deadCliFailures: ({ platform, slot }: DeadCliKey) =>
    failuresOf(
      readDb(session, (db) => getDoc(db, "dead_cli", docKey(platform, slot)))
    ),

  /** `failure` is null for a round that the CLI did not fail. */
  settleDeadCli: (
    { platform, slot }: DeadCliKey,
    failure: DeadCliFailure | null
  ) => {
    const id = docKey(platform, slot);

    writeDb(session, (tx) => {
      const failures = failuresOf(getDoc(tx, "dead_cli", id));

      if (failure !== null || failures.length > 0) {
        putDoc(
          tx,
          "dead_cli",
          id,
          failure === null ? [] : [failure, ...failures]
        );
      }
    });
  },

  /** Reopens the quota key, its empty-output breaker and every dead-CLI slot of its platform. */
  reprobe: (key: QuotaKey) => {
    const { platform, model } = key;
    const id = quotaDocKey(key);

    writeDb(session, (tx) => {
      const { generation } = quotaState(getDoc(tx, "quota", id));

      putDoc(tx, "quota", id, { generation: generation + 1, failedAt: null });
      putDoc(tx, "empty_output", docKey(platform, model), { streak: 0 });

      for (const slot of listDocs(
        tx,
        "dead_cli",
        `[${JSON.stringify(platform)},`
      )) {
        putDoc(tx, "dead_cli", slot.key, []);
      }
    });
  },
});

export type QuotaStore = ReturnType<typeof quotaStore>;
