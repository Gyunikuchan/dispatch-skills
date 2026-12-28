const CACHE_COUNTER_KEYS = ["cacheRead", "cacheWrite"] as const;

const CACHE_SPLIT_KEYS = ["cacheWrite5m", "cacheWrite1h"] as const;

const OTHER_COUNTER_KEYS = ["reasoning"] as const;

export const BASE_OPTIONAL_COUNTER_KEYS = [
  ...CACHE_COUNTER_KEYS,
  ...OTHER_COUNTER_KEYS,
] as const;

const OPTIONAL_COUNTER_KEYS = [
  ...CACHE_COUNTER_KEYS,
  ...CACHE_SPLIT_KEYS,
  ...OTHER_COUNTER_KEYS,
] as const;

export const COUNTER_KEYS = [
  "input",
  "output",
  ...OPTIONAL_COUNTER_KEYS,
] as const;

/** The counters without the cache-write lifetime split, which a store can leave out or state wrongly. */
export const BASE_COUNTER_KEYS = [
  "input",
  "output",
  ...BASE_OPTIONAL_COUNTER_KEYS,
] as const;

/** Summed only when both sides report them, and dropped from stdout usage, which holds no trusted call counts. */
export const ACTIVITY_KEYS = ["turns", "toolCalls", "toolTurns"] as const;

export type ActivityKey = (typeof ACTIVITY_KEYS)[number];

export type Activity = Partial<Record<ActivityKey, number>>;

/** Calls billed above the standard rate, so their price is too low; absent means not measured. */
export interface Surcharges {
  surchargedCalls?: number;
}

export const withoutActivity = <T extends Activity>(usage: T) => {
  const { turns: _t, toolCalls: _c, toolTurns: _tt, ...rest } = usage;

  return rest;
};

export const turnWith = (toolCalls: number) => ({
  turns: 1,
  toolCalls,
  toolTurns: toolCalls > 0 ? 1 : 0,
});

export const pickActivity = (usage: Activity): Activity => {
  const picked: Activity = {};

  for (const key of ACTIVITY_KEYS) {
    if (usage[key] !== undefined) {
      picked[key] = usage[key];
    }
  }

  return picked;
};

export type Counters = { input: number; output: number } & Partial<
  Record<(typeof OPTIONAL_COUNTER_KEYS)[number], number>
>;

/** Prompt-size bands in ascending order; a band includes its `top`. */
export const BAND_TOPS = [
  { band: "le100k", top: 100_000 },
  { band: "le200k", top: 200_000 },
  { band: "le272k", top: 272_000 },
  { band: "gt272k", top: Infinity },
] as const;

export const BANDS = BAND_TOPS.map(({ band }) => band);

type Band = (typeof BANDS)[number];

export type Bands = Partial<Record<Band, Counters>>;

export type BandedCounters = Counters & { bands?: Bands };

export type DiagnosticModelUsage = BandedCounters & Activity;

/** `bands` holds the rewritten tokens by the call's prompt-size band, with `input` and `output` 0. */
export interface CacheRebuilds {
  count: number;
  longestWaitMs: number;
  bands: Bands;
}

export const addCounters = <T extends Counters>(total: T, part: Counters) => {
  total.input += part.input;
  total.output += part.output;

  for (const key of OPTIONAL_COUNTER_KEYS) {
    if (total[key] !== undefined || part[key] !== undefined) {
      total[key] = (total[key] ?? 0) + (part[key] ?? 0);
    }
  }

  return total;
};

export const sumCounters = (parts: readonly Counters[]) => {
  const total: Counters = { input: 0, output: 0 };

  for (const part of parts) {
    addCounters(total, part);
  }

  return total;
};

export const addToModel = (
  models: Record<string, Counters>,
  key: string,
  part: Counters
) => {
  addCounters((models[key] ??= { input: 0, output: 0 }), part);
};

export const tokenTotal = (u: Counters) =>
  u.input + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0) + u.output;

export const usageKey = (
  model: string | null | undefined,
  effort: string | null | undefined
) => `${model ?? ""}#${effort ?? ""}`;

export interface ModelMap<V> {
  [key: string]: V;
}

export const pickCounters = (usage: Counters): Counters => {
  const { input, output } = usage;
  const picked: Counters = { input, output };

  for (const key of OPTIONAL_COUNTER_KEYS) {
    if (usage[key] !== undefined) {
      picked[key] = usage[key];
    }
  }

  return picked;
};

/** An unreported counter counts as 0. */
export const sameCounters = (
  a: Counters,
  b: Counters,
  keys: readonly (keyof Counters)[] = COUNTER_KEYS
) => keys.every((key) => (a[key] ?? 0) === (b[key] ?? 0));

/** Whether the parts split the whole without a rest; ignores the lifetime split of the cache writes. */
export const addsUpTo = (parts: readonly Counters[], whole: Counters) =>
  parts.length > 0 &&
  sameCounters(sumCounters(parts), whole, BASE_COUNTER_KEYS);

/** Prototype-free, so a model named like an `Object.prototype` member stays an ordinary key. */
export const emptyModelMap = <V>() => {
  const map: ModelMap<V> = {};
  Object.setPrototypeOf(map, null);

  return map;
};

export const splitUsageKey = (key: string) => {
  const at = key.indexOf("#");

  return at === -1
    ? { model: key, effort: undefined }
    : { model: key.slice(0, at), effort: key.slice(at + 1) };
};
