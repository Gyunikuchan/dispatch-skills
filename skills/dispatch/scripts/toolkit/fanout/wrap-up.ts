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

interface SlotTiming {
  startedAt: number;
  settled?: { at: number; ok: boolean };
}

/** The active CLI slots of one fan-out call; it only times the stop, the runner owns the clock. */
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

  const stopOf = (
    slot: string,
    start: number
  ): { atMs: number; trigger: WrapUpRecord["trigger"] } => {
    const cap = start + policy.softCapMs;
    const settledAt: number[] = [];
    const durations: number[] = [];
    let waiting = false;

    for (const [key, peer] of slots) {
      if (key === slot) {
        continue;
      }

      if (!peer.settled) {
        waiting = true;
        continue;
      }

      settledAt.push(peer.settled.at);

      if (peer.settled.ok) {
        durations.push(peer.settled.at - peer.startedAt);
      }
    }

    const afterPeers =
      waiting || !durations.length
        ? cap
        : Math.max(
            start + policy.floorMs,
            Math.max(...settledAt) +
              Math.max(
                policy.peerGraceMinMs,
                policy.peerGraceFactor * median(durations)
              )
          );

    return afterPeers < cap
      ? { atMs: afterPeers, trigger: "peers" }
      : { atMs: cap, trigger: "soft-cap" };
  };

  /** Opens a logical slot before its first launch; a reserve reopens its slot from its own start. */
  return (slot: string) => {
    const entry: SlotTiming = { startedAt: now() };

    slots.set(slot, entry);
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
              const stop = stopOf(slot, start);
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
        entry.settled = { at: now(), ok };
        rearm();
      },
    };
  };
};
