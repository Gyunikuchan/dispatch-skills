export const LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

export type Level = (typeof LEVELS)[number];

export type FindingId = string;

export type SlotId = string;

export type FailureClass =
  | "quota"
  | "context-overflow"
  | "auth"
  | "model-not-found"
  | "cli-outdated"
  | "model-not-loaded"
  | "sandbox-unsupported"
  | "not-found"
  | "timeout"
  | "buffer"
  | "empty-output"
  | "capacity"
  | "refusal"
  | "no-report"
  | "blocked"
  | "truncated"
  | "integrity"
  | "config";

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
      cls: "empty-output" | "not-found" | "timeout";
    }
  | {
      kind: "round-reset";
      review?: string;
      round?: number;
      reason: "settled" | "reprobe";
    };

export type DeadCliRecord = DeadCliKey &
  DeadCliEntry & { schemaVersion: 2; seq: number; observedAt: number };

interface QuotaDecision {
  key: QuotaKey;
  generation: string | null;
  skipped: boolean;
  reason: "quota-cooldown" | null;
  observedAt?: number;
  expiresAt?: number;
}

export interface QuotaSnapshot {
  schemaVersion: 1;
  policyVersion: 1;
  decidedAt: number;
  decisions: QuotaDecision[];
}
