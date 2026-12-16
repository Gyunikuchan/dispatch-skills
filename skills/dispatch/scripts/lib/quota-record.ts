// Quota record guards and size limits. Pure on purpose: `policy` imports it, under the same rule as `platform-registry.ts`.

import type {
  FailureClass,
  QuotaGeneration,
  QuotaKey,
  QuotaObservation,
} from "../toolkit/types.ts";
import { isRecord } from "./json.ts";

export const GENERATION_LIMIT = 8192;
export const RECORD_LIMIT = 4096;

/** The classes that send a slot to its reserve after two rounds: it returns nothing, has no launchable binary or model, or stays silent until its window ends. `auth` stays out so a slot recovers once its login works. */
export const SLOT_SKIP_CLASSES = [
  "empty-output",
  "not-found",
  "model-not-found",
  "timeout",
] as const satisfies readonly FailureClass[];

export type SlotSkipClass = (typeof SLOT_SKIP_CLASSES)[number];

export const isSlotSkipClass = (value: unknown): value is SlotSkipClass =>
  SLOT_SKIP_CLASSES.some((cls) => cls === value);

const bounded = (value: unknown, limit: number) => {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).length <= limit;
  } catch {
    return false;
  }
};

/** The versioned key tuple every quota store hashes or compares; a key-version bump changes it in one place. */
export const keyTuple = (...parts: readonly (string | null)[]) =>
  JSON.stringify(["v2", ...parts]);

export const quotaKeyTuple = (key: QuotaKey) =>
  keyTuple(key.platform, key.model, key.mode);

const isKeyShape = (value: unknown): value is QuotaKey =>
  isRecord(value) &&
  typeof value["platform"] === "string" &&
  typeof value["mode"] === "string" &&
  (value["model"] === null || typeof value["model"] === "string");

export const isGenerationId = (value: unknown) =>
  typeof value === "string" && /^[a-f0-9-]{36}$/u.test(value);

/** A schema-2 generation marker for exactly `key`. */
export const isQuotaGeneration = (
  value: unknown,
  key: QuotaKey
): value is QuotaGeneration =>
  isRecord(value) &&
  bounded(value, GENERATION_LIMIT) &&
  value["schemaVersion"] === 2 &&
  isKeyShape(value["key"]) &&
  quotaKeyTuple(value["key"]) === quotaKeyTuple(key) &&
  isGenerationId(value["generation"]);

/** An observation of `generation` whose bucket matches `observedAt` and that is not in the future; expiry is the caller's rule. */
export const isQuotaObservation = (
  value: unknown,
  key: QuotaKey,
  generation: string,
  bucketWidth: number,
  now: number
): value is QuotaObservation => {
  if (!isRecord(value)) {
    return false;
  }

  const { observedAt, bucket } = value;

  return (
    isQuotaGeneration(value, key) &&
    bounded(value, RECORD_LIMIT) &&
    value.generation === generation &&
    typeof observedAt === "number" &&
    Number.isSafeInteger(observedAt) &&
    observedAt >= 0 &&
    Number.isSafeInteger(observedAt + bucketWidth) &&
    observedAt <= now &&
    Number.isSafeInteger(bucket) &&
    bucket === Math.floor(observedAt / bucketWidth)
  );
};
