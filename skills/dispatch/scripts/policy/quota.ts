const QUOTA_COOLDOWN_MS = 3_600_000;

/** A failure in the future says nothing: the clock went back. */
export const quotaCooling = (failedAt: number | null, now: number) =>
  failedAt !== null && failedAt <= now && now - failedAt < QUOTA_COOLDOWN_MS;

// SECTION: Breakers

const EMPTY_OUTPUT_TRIP_STREAK = 2;

export const emptyOutputBreakerOpen = (streak: number) =>
  streak >= EMPTY_OUTPUT_TRIP_STREAK;

/** Opens on failures in two consecutive rounds of one review; the current review counts only rounds before `current.round`, so its rounds 1 and 2 run the full cascade, while a trip in an earlier review holds from round 1. */
export const deadCliBreakerOpen = (
  failures: readonly { review: string; round: number }[],
  current: { review: string; round: number }
) => {
  const earlier = failures.filter(
    ({ review, round }) => review !== current.review || round < current.round
  );

  return earlier.some(({ review, round }) =>
    earlier.some((next) => next.review === review && next.round === round + 1)
  );
};
