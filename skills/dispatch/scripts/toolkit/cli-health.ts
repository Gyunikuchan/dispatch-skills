import { keyTuple } from "../lib/quota-record.ts";
import type {
  DeadCliEntry,
  DeadCliKey,
  EmptyOutputKey,
  QuotaGeneration,
  QuotaKey,
} from "../lib/quota-record.ts";
import type { QuotaStore } from "../lib/quota-store.ts";
import {
  coolingBuckets,
  deadCliFailures,
  emptyOutputBreakerOpen,
  quotaBucket,
  quotaCooling,
} from "../policy/quota.ts";

const failOpen = <T>(work: () => T, fallback: T) => {
  try {
    return work();
  } catch {
    return fallback;
  }
};

/** What the session knows about a CLI before and after a launch. A store fault never fails a launch: reads answer healthy and writes are lost. */
export const cliHealth = (store: QuotaStore) => {
  const quotas = new Map<
    string,
    { marker: QuotaGeneration; cooling: boolean } | null
  >();

  const quotaOf = (key: QuotaKey, now: number) => {
    const id = keyTuple(key.platform, key.model, key.mode);
    let known = quotas.get(id);

    if (known === undefined) {
      known = failOpen(() => {
        const marker = store.generation(key);

        const observations = failOpen(
          () => store.observations(marker, coolingBuckets(now)),
          []
        );

        return { marker, cooling: quotaCooling(observations, now) };
      }, null);
      quotas.set(id, known);
    }

    return known;
  };

  return {
    /** The first answer holds for the life of this handle, so one wave treats a key one way. */
    quotaCooling: (key: QuotaKey, now: number) =>
      quotaOf(key, now)?.cooling === true,

    /** Records against the generation that admitted the launch, so a reprobe during it wins. */
    quotaFailed: (key: QuotaKey, now: number) => {
      const marker = quotaOf(key, now)?.marker;

      if (marker !== undefined) {
        failOpen(() => store.observe(marker, quotaBucket(now), now), false);
      }
    },

    emptyOutputOpen: (key: EmptyOutputKey) =>
      emptyOutputBreakerOpen(failOpen(() => store.emptyOutputs(key), [])),

    settleEmptyOutput: (key: EmptyOutputKey, failed: boolean, now: number) => {
      failOpen(
        () =>
          store.appendEmptyOutput(
            key,
            failed ? "empty-output-failure" : "empty-output-reset",
            now
          ),
        null
      );
    },

    /** The slot's failed rounds since its latest reset, newest first. */
    deadCliFailures: (key: DeadCliKey) =>
      deadCliFailures(failOpen(() => store.deadClis(key), [])),

    settleDeadCli: (key: DeadCliKey, entry: DeadCliEntry, now: number) => {
      failOpen(() => store.appendDeadCli(key, entry, now), null);
    },
  };
};

/** The user's explicit retry: the key and every breaker of its platform start clean. A store fault surfaces. */
export const reprobeCli = (store: QuotaStore, key: QuotaKey, now: number) => {
  store.renewGeneration(key);
  store.appendEmptyOutput(key, "empty-output-reset", now);

  for (const row of store.latestDeadClis()) {
    if (row.platform === key.platform) {
      store.appendDeadCli(row, { kind: "round-reset", reason: "reprobe" }, now);
    }
  }
};
