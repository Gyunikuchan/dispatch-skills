import type {
  DeadCliFailure,
  DeadCliRecord,
  EmptyOutputRecord,
  QuotaObservation,
} from "../lib/quota-record.ts";

// SECTION: Quota cooldown

const COOLDOWN_MS = 3_600_000;

/** Failures of one bucket share a stored row, so a busy key writes one row per cooldown. */
export const quotaBucket = (at: number) => Math.floor(at / COOLDOWN_MS);

/** The buckets that can hold a failure still cooling at `now`. */
export const coolingBuckets = (now: number) => [
  quotaBucket(now),
  quotaBucket(now) - 1,
];

/** A failure in the future says nothing: the clock went back. */
export const quotaCooling = (
  observations: readonly Pick<QuotaObservation, "observedAt">[],
  now: number
) =>
  observations.some(
    ({ observedAt }) => observedAt <= now && now - observedAt < COOLDOWN_MS
  );

// SECTION: Breakers

/** The failures newer than the latest reset, newest first. A malformed row (`null`) among them hides the history, so none count. */
const sinceReset = <T extends { kind: string }, F extends T>(
  rows: readonly (T | null)[],
  isFailure: (row: T) => row is F
) => {
  const failures: F[] = [];

  for (const row of rows) {
    if (row === null) {
      return [];
    }

    if (!isFailure(row)) {
      break;
    }

    failures.push(row);
  }

  return failures;
};

const EMPTY_OUTPUT_TRIP_STREAK = 2;

/** Opens on consecutive failures since the latest reset. */
export const emptyOutputBreakerOpen = (
  rows: readonly (EmptyOutputRecord | null)[]
) =>
  sinceReset(
    rows,
    (row): row is EmptyOutputRecord => row.kind === "empty-output-failure"
  ).length >= EMPTY_OUTPUT_TRIP_STREAK;

/** One slot's failed rounds since its latest reset, newest first. */
export const deadCliFailures = (rows: readonly (DeadCliRecord | null)[]) =>
  sinceReset(
    rows,
    (row): row is DeadCliRecord & DeadCliFailure => row.kind === "round-failure"
  );

/** Opens on failures in two consecutive rounds of one review; the current review counts only rounds before `current.round`, so its rounds 1 and 2 run the full cascade, while a trip in an earlier review holds from round 1. */
export const deadCliBreakerOpen = (
  failures: readonly Pick<DeadCliFailure, "review" | "round">[],
  current: { review: string; round: number }
) => {
  const earlier = failures.filter(
    ({ review, round }) => review !== current.review || round < current.round
  );

  return earlier.some(({ review, round }) =>
    earlier.some((next) => next.review === review && next.round === round + 1)
  );
};
