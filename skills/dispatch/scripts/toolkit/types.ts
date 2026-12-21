import type { SlotSkipClass } from "../lib/quota-record.ts";

export const FAILURE_CLASSES = [
  "quota",
  "context-overflow",
  "auth",
  "model-not-found",
  "cli-outdated",
  "model-not-loaded",
  "sandbox-unsupported",
  "not-found",
  "timeout",
  "buffer",
  "empty-output",
  "capacity",
  "refusal",
  "no-report",
  "blocked",
  "truncated",
  "launch-error",
  "integrity",
  "config",
] as const;

export type FailureClass = (typeof FAILURE_CLASSES)[number];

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

export interface EmptyOutputRecord {
  schemaVersion: 2;
  kind: "empty-output-failure" | "empty-output-reset";
  platform: string;
  model: string | null;
  seq: number;
  observedAt: number;
}

// SECTION: Dead-CLI breaker

export interface DeadCliKey {
  platform: string;
  slot: string;
}

export type DeadCliEntry =
  | {
      kind: "round-failure";
      review: string;
      round: number;
      cls: SlotSkipClass;
    }
  | {
      kind: "round-reset";
      review?: string;
      round?: number;
      reason: "settled" | "reprobe";
    };

export type DeadCliRecord = DeadCliKey &
  DeadCliEntry & { schemaVersion: 2; seq: number; observedAt: number };
