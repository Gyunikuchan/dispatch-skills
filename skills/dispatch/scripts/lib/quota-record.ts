// Quota and breaker records and their shape guards. Pure on purpose: `policy` imports it, under the same rule as `platform-registry.ts`.

import { isSlotSkipClass } from "./failure-class.ts";
import type { SlotSkipClass } from "./failure-class.ts";
import { isRecord } from "./json.ts";

export interface QuotaKey {
  platform: string;
  model: string | null;
  mode: string;
}

export interface QuotaGeneration {
  schemaVersion: 2;
  key: QuotaKey;
  generation: string;
}

export type QuotaObservation = QuotaGeneration & {
  bucket: number;
  observedAt: number;
};

// SECTION: Empty-output breaker

export interface EmptyOutputKey {
  platform: string;
  model: string | null;
}

export interface EmptyOutputRecord extends EmptyOutputKey {
  schemaVersion: 2;
  kind: "empty-output-failure" | "empty-output-reset";
  seq: number;
  observedAt: number;
}

// SECTION: Dead-CLI breaker

export interface DeadCliKey {
  platform: string;
  slot: string;
}

export interface DeadCliFailure {
  kind: "round-failure";
  review: string;
  round: number;
  cls: SlotSkipClass;
}

export type DeadCliEntry =
  | DeadCliFailure
  | {
      kind: "round-reset";
      review?: string;
      round?: number;
      reason: "settled" | "reprobe";
    };

export type DeadCliRecord = DeadCliKey &
  DeadCliEntry & { schemaVersion: 2; seq: number; observedAt: number };

// SECTION: Guards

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

const safeInt = (value: unknown): value is number =>
  Number.isSafeInteger(value);

const isTime = (value: unknown): value is number =>
  safeInt(value) && value >= 0;

/** A schema-2 generation marker for exactly `key`. */
export const isQuotaGeneration = (
  value: unknown,
  key: QuotaKey
): value is QuotaGeneration =>
  isRecord(value) &&
  value["schemaVersion"] === 2 &&
  isKeyShape(value["key"]) &&
  quotaKeyTuple(value["key"]) === quotaKeyTuple(key) &&
  typeof value["generation"] === "string" &&
  /^[a-f0-9-]{36}$/u.test(value["generation"]);

/** An observation of `generation` in `bucket`; whether it still counts is policy. */
export const isQuotaObservation = (
  value: unknown,
  { key, generation }: QuotaGeneration,
  bucket: number
): value is QuotaObservation =>
  isQuotaGeneration(value, key) &&
  value.generation === generation &&
  "bucket" in value &&
  value.bucket === bucket &&
  "observedAt" in value &&
  isTime(value.observedAt);

export const isEmptyOutputRecord = (
  value: unknown,
  key: EmptyOutputKey,
  seq: number
): value is EmptyOutputRecord =>
  isRecord(value) &&
  value["schemaVersion"] === 2 &&
  (value["kind"] === "empty-output-failure" ||
    value["kind"] === "empty-output-reset") &&
  value["platform"] === key.platform &&
  value["model"] === key.model &&
  value["seq"] === seq &&
  isTime(value["observedAt"]);

export const isDeadCliRecord = (
  value: unknown,
  seq: number
): value is DeadCliRecord =>
  isRecord(value) &&
  value["schemaVersion"] === 2 &&
  value["seq"] === seq &&
  typeof value["platform"] === "string" &&
  typeof value["slot"] === "string" &&
  safeInt(value["observedAt"]) &&
  (value["kind"] === "round-failure"
    ? typeof value["review"] === "string" &&
      safeInt(value["round"]) &&
      isSlotSkipClass(value["cls"])
    : value["kind"] === "round-reset" &&
      (value["reason"] === "settled" || value["reason"] === "reprobe") &&
      (value["review"] === undefined || typeof value["review"] === "string") &&
      (value["round"] === undefined || safeInt(value["round"])));
