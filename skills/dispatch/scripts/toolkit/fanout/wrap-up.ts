import type { WrapUpPolicy } from "../../policy/roster.ts";
import type { SoftWrapUp, WrapUpRecord } from "./store.ts";

const median = (values: readonly number[]) => {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = sorted.length / 2;

  return (
    ((sorted[Math.floor(middle)] ?? 0) + (sorted[Math.ceil(middle) - 1] ?? 0)) /
    2
  );
};

/** The share of a round's voices that must settle before the others are stragglers. */
const SETTLED_SHARE = 0.75;

interface SlotTiming {
  /** Absent unless a platform voice of this call runs the slot. */
  startedAt?: number;
  settled?: { at: number; ok: boolean };
}

/** The logical slots of one round; it only times the stop, the runner owns the clock. */
export const wrapUpCoordinator = (
  policy: WrapUpPolicy,
  now: () => number,
  onRecord: (slot: string, record: WrapUpRecord) => void
) => {
  const slots = new Map<string, SlotTiming>();

  const running = new Set<() => void>();

  const rearm = () => {
    for (const update of running) {
      update();
    }
  };

  /** When the round's stragglers are due, or null while too few voices have settled or none has succeeded. */
  const stragglerAt = () => {
    const settled = [...slots.values()]
      .flatMap(({ startedAt, settled: end }) =>
        end ? [{ ...end, startedAt }] : []
      )
      .toSorted((a, b) => a.at - b.at);

    const shareAt = settled[Math.ceil(SETTLED_SHARE * slots.size) - 1]?.at;
    const firstOkAt = settled.find((voice) => voice.ok)?.at;

    if (shareAt === undefined || firstOkAt === undefined) {
      return null;
    }

    const reachedAt = Math.max(shareAt, firstOkAt);

    // Only the voices settled by then, so a later one never extends the grace.
    const durations = settled.flatMap(({ at, ok, startedAt }) =>
      ok && at <= reachedAt && startedAt !== undefined ? [at - startedAt] : []
    );

    return (
      reachedAt +
      Math.max(
        policy.peerGraceMinMs,
        policy.peerGraceFactor * median(durations)
      )
    );
  };

  const stopOf = (
    start: number
  ): { atMs: number | null; trigger: WrapUpRecord["trigger"] } => {
    const cap =
      policy.softCapMs === undefined ? null : start + policy.softCapMs;

    const peersAt = stragglerAt();

    const afterPeers =
      peersAt === null ? null : Math.max(start + policy.floorMs, peersAt);

    return afterPeers !== null && (cap === null || afterPeers < cap)
      ? { atMs: afterPeers, trigger: "peers" }
      : { atMs: cap, trigger: "soft-cap" };
  };

  /** Counts a slot that no platform voice of this call times: settled with `ok`, or else running. */
  const seat = (slot: string, ok?: boolean) => {
    slots.set(slot, ok === undefined ? {} : { settled: { at: now(), ok } });
    rearm();
  };

  /** The first settlement of a slot stands. */
  const settle = (slot: string, ok: boolean) => {
    const entry = slots.get(slot);

    if (entry && !entry.settled) {
      entry.settled = { at: now(), ok };
      rearm();
    }
  };

  /** Opens a logical slot before its first launch; a reserve reopens its slot from its own start. */
  const open = (slot: string) => {
    slots.set(slot, { startedAt: now() });
    rearm();

    return {
      /** The signal of one fresh attempt, and whether its early stop fired. */
      attempt: () => {
        const start = now();
        let trigger: WrapUpRecord["trigger"] = "soft-cap";
        let triggered = false;

        const softWrapUp: SoftWrapUp = {
          subscribe: (arm) => {
            const update = () => {
              const stop = stopOf(start);
              ({ trigger } = stop);
              arm(stop.atMs);
            };

            running.add(update);
            update();

            return () => {
              running.delete(update);
            };
          },
          onOutcome: (outcome) => {
            triggered = outcome.state === "triggered";
            onRecord(slot, {
              ...outcome,
              trigger,
              elapsedMs: Math.round(now() - start),
            });
          },
        };

        return { softWrapUp, triggered: () => triggered };
      },
      settle: (ok: boolean) => {
        settle(slot, ok);
      },
    };
  };

  return Object.assign(open, { seat, settle });
};
