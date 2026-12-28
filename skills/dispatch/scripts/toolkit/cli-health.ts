import { quotaDocKey } from "../lib/quota-store.ts";
import type {
  DeadCliFailure,
  DeadCliKey,
  EmptyOutputKey,
  QuotaKey,
  QuotaStore,
} from "../lib/quota-store.ts";
import { emptyOutputBreakerOpen, quotaCooling } from "../policy/quota.ts";

const failOpen = <T>(work: () => T, fallback: T) => {
  try {
    return work();
  } catch {
    return fallback;
  }
};

/** A store fault never fails a launch: reads answer healthy and writes are lost. */
export const cliHealth = (store: QuotaStore) => {
  const quotas = new Map<
    string,
    { generation: number; cooling: boolean } | null
  >();

  const quotaOf = (key: QuotaKey, now: number) => {
    const id = quotaDocKey(key);
    let known = quotas.get(id);

    if (known === undefined) {
      known = failOpen(() => {
        const { generation, failedAt } = store.quota(key);

        return { generation, cooling: quotaCooling(failedAt, now) };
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
      const admitted = quotaOf(key, now);

      if (admitted) {
        failOpen(() => {
          store.quotaFailed(key, admitted.generation, now);
        }, undefined);
      }
    },

    emptyOutputOpen: (key: EmptyOutputKey) =>
      emptyOutputBreakerOpen(failOpen(() => store.emptyOutputStreak(key), 0)),

    settleEmptyOutput: (key: EmptyOutputKey, emptyOutput: boolean) => {
      failOpen(() => {
        store.settleEmptyOutput(key, emptyOutput);
      }, undefined);
    },

    /** Newest first. */
    deadCliFailures: (key: DeadCliKey) =>
      failOpen(() => store.deadCliFailures(key), []),

    settleDeadCli: (key: DeadCliKey, failure: DeadCliFailure | null) => {
      failOpen(() => {
        store.settleDeadCli(key, failure);
      }, undefined);
    },
  };
};
