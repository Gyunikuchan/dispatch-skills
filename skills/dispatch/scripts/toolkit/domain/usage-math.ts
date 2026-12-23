import {
  ACTIVITY_KEYS,
  addCounters,
  BANDS,
  tokenTotal,
  withoutActivity,
} from "../../lib/usage/rows.ts";
import type { Bands, Counters } from "../../lib/usage/rows.ts";
import type { InvocationFacts } from "./diagnostics-facts.ts";
import type { ModelUsage } from "./diagnostics-usage.ts";

export const sum = (values: readonly (number | undefined)[]) =>
  values.some((v) => v !== undefined)
    ? values.reduce<number>((a, v) => a + (v ?? 0), 0)
    : undefined;

export const mergeModelUsage = (a: ModelUsage, b: ModelUsage) => {
  const merged: ModelUsage = addCounters(withoutActivity(a), b);

  for (const key of ACTIVITY_KEYS) {
    const aValue = a[key];
    const bValue = b[key];

    if (
      aValue !== undefined &&
      bValue !== undefined &&
      Number.isSafeInteger(aValue + bValue)
    ) {
      merged[key] = aValue + bValue;
    }
  }

  if (a.bands && b.bands) {
    const bands: Bands = { ...a.bands };

    const added = Object.entries(b.bands).filter(
      (entry): entry is [keyof Bands, Counters] => isBand(entry[0])
    );

    for (const [band, bv] of added) {
      bands[band] = bands[band]
        ? addCounters({ ...bands[band] }, bv)
        : { ...bv };
    }

    merged.bands = bands;
  } else {
    delete merged.bands;
  }

  return merged;
};

/** Input, cache writes and output; reasoning adds only where the platform counts it apart from output. */
export const uncached = (
  u: ModelUsage,
  reasoningInOutput: boolean | undefined
) =>
  u.input +
  (u.cacheWrite ?? 0) +
  u.output +
  (reasoningInOutput === false ? (u.reasoning ?? 0) : 0);

/** A launch of a platform CLI; a native reviewer run and a skipped attempt have no usage of their own. */
export const isLaunchedCli = ({ surface, launched }: InvocationFacts) =>
  surface === "cli" && launched;

export const measured = (i: InvocationFacts) =>
  isLaunchedCli(i) ? i.usage : undefined;

/** Tokens a row bills: reasoning adds to the total only when the platform counts it apart from output. */
export const billedTokens = (u: Counters, reasoningInOutput?: boolean) =>
  tokenTotal(u) + (reasoningInOutput === false ? (u.reasoning ?? 0) : 0);

export interface UsageSample {
  usage: ModelUsage;
  reasoningInOutput?: boolean | undefined;
}

export interface Totals {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
  all: number;
}

const totalsOf = (samples: readonly UsageSample[]) => {
  const acc: ModelUsage = { input: 0, output: 0 };
  let all = 0;

  for (const s of samples) {
    addCounters(acc, s.usage);
    all += billedTokens(s.usage, s.reasoningInOutput);
  }

  return { ...acc, all };
};

export const totals = (samples: readonly UsageSample[]) =>
  samples.length > 0 ? totalsOf(samples) : undefined;

export const isBand = (key: string): key is keyof Bands =>
  BANDS.some((band) => band === key);
