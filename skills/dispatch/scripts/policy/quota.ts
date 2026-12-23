import { isQuotaGeneration, isQuotaObservation } from "../lib/quota-record.ts";
import type {
  DeadCliRecord,
  EmptyOutputRecord,
  QuotaGeneration,
  QuotaKey,
  QuotaObservation,
} from "../lib/quota-record.ts";

export const H = 3_600_000;

/** Missing or unverifiable evidence leaves the configured cascade eligible. */
export const quotaSnapshot = (
  keys: readonly QuotaKey[],
  generations: readonly unknown[],
  observations: readonly unknown[],
  now: number
) => ({
  schemaVersion: 1,
  policyVersion: 1,
  decidedAt: now,
  decisions: keys.map((key) => {
    const marker = generations.find((value): value is QuotaGeneration =>
      isQuotaGeneration(value, key)
    );

    const base = {
      key: { ...key },
      generation: marker?.generation ?? null,
      skipped: false,
      reason: null,
    };

    if (!marker || !Number.isSafeInteger(now) || now < 0) {
      return base;
    }

    const matches = observations.filter(
      (value): value is QuotaObservation =>
        isQuotaObservation(value, key, marker.generation, H, now) &&
        now - value.observedAt < H
    );

    let observation: QuotaObservation | undefined;

    for (const row of matches) {
      if (
        observation === undefined ||
        row.observedAt < observation.observedAt
      ) {
        observation = row;
      }
    }

    return observation
      ? {
          ...base,
          skipped: true,
          reason: "quota-cooldown" as const,
          observedAt: observation.observedAt,
          expiresAt: observation.observedAt + H,
        }
      : base;
  }),
});

// SECTION: Empty-output breaker

const EMPTY_OUTPUT_TRIP_STREAK = 2;

/** Only failures strictly after the latest reset count; ordering uses seq, never observedAt. */
export const emptyOutputBreakerOpen = (snapshot: {
  readonly records: readonly EmptyOutputRecord[];
}) => {
  let streak = 0;

  for (const record of snapshot.records.toSorted((a, b) => a.seq - b.seq)) {
    streak = record.kind === "empty-output-reset" ? 0 : streak + 1;
  }

  return streak >= EMPTY_OUTPUT_TRIP_STREAK;
};

// SECTION: Dead-CLI breaker

const roundId = (review: string, round: number) =>
  JSON.stringify([review, round]);

/** Opens on failures in two consecutive rounds of one review since the latest reset; the current review counts only rounds before `current.round`, so its rounds 1 and 2 run the full cascade, while a trip in an earlier review holds from round 1. */
export const deadCliBreakerOpen = (
  snapshot: { readonly records: readonly DeadCliRecord[] },
  current: { review: string; round: number }
) => {
  const failed = new Set<string>();

  for (const record of snapshot.records.toSorted((a, b) => a.seq - b.seq)) {
    if (record.kind === "round-reset") {
      failed.clear();
    } else if (
      record.review !== current.review ||
      record.round < current.round
    ) {
      failed.add(roundId(record.review, record.round));
    }
  }

  return snapshot.records.some(
    (record) =>
      record.kind === "round-failure" &&
      failed.has(roundId(record.review, record.round)) &&
      failed.has(roundId(record.review, record.round + 1))
  );
};
