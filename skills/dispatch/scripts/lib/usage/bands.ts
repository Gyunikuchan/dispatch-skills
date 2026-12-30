import {
  ACTIVITY_KEYS,
  addCounters,
  BAND_TOPS,
  BANDS,
  sumCounters,
  tokenTotal,
  usageKey,
  withoutActivity,
} from "./counters.ts";
import type {
  BandedCounters,
  Bands,
  CacheRebuilds,
  Counters,
  DiagnosticModelUsage,
  ModelMap,
} from "./counters.ts";
import type { ModelCall } from "./store.ts";

const compareKeys = (a: string, b: string) => {
  if (a < b) {
    return -1;
  }

  if (a > b) {
    return 1;
  }

  return 0;
};

const MAX_MODEL_KEYS = 32;
export const OTHER_KEY = "other";

export const promptOf = (row: Counters) =>
  row.input + (row.cacheRead ?? 0) + (row.cacheWrite ?? 0);

const bandOf = (row: Counters) => {
  const prompt = promptOf(row);

  return BAND_TOPS.find(({ top }) => prompt <= top)?.band ?? "gt272k";
};

const addBands = (total: Bands, part: Bands) => {
  for (const band of BANDS) {
    const tokens = part[band];

    if (tokens) {
      addCounters((total[band] ??= { input: 0, output: 0 }), tokens);
    }
  }
};

export const addRebuilds = (total: CacheRebuilds, part: CacheRebuilds) => {
  total.count += part.count;
  total.longestWaitMs = Math.max(total.longestWaitMs, part.longestWaitMs);
  addBands(total.bands, part.bands);

  return total;
};

/** Keeps an activity count, and the bands, only when both sides have them. */
export const mergeModelUsage = (
  a: DiagnosticModelUsage,
  b: DiagnosticModelUsage
) => {
  const { bands: _, ...counts } = withoutActivity(a);
  const merged: DiagnosticModelUsage = addCounters(counts, b);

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
    merged.bands = {};
    addBands(merged.bands, a.bands);
    addBands(merged.bands, b.bands);
  }

  return merged;
};

const rewritten = (row: Counters, tokens: number): Counters => {
  const w5m = row.cacheWrite5m ?? 0;
  const w1h = row.cacheWrite1h ?? 0;
  const out: Counters = { input: 0, output: 0, cacheWrite: tokens };

  if (w5m + w1h > 0) {
    out.cacheWrite1h = Math.round((tokens * w1h) / (w5m + w1h));
    out.cacheWrite5m = tokens - out.cacheWrite1h;
  }

  return out;
};

/** Only an agent that reports a cache write is measurable; a row of another agent has no entry. */
export const cacheRebuilds = (rows: readonly ModelCall[]) => {
  const agents = new Map<string, ModelCall[]>();

  for (const row of rows) {
    if (row.responseActor !== undefined) {
      const key = `${row.role}\0${row.responseActor}`;
      const list = agents.get(key) ?? [];
      list.push(row);
      agents.set(key, list);
    }
  }

  const tallies = new Map<ModelCall, CacheRebuilds>();

  for (const agentRows of agents.values()) {
    // A call of another context, such as an advisor call, has its own cache.
    const calls = agentRows
      .filter((r) => r.skip !== "other-context")
      .toSorted((a, b) => a.atMs - b.atMs);

    if (!calls.some((r) => (r.cacheWrite ?? 0) > 0)) {
      continue;
    }

    for (const row of agentRows) {
      tallies.set(row, { count: 0, longestWaitMs: 0, bands: {} });
    }

    for (const [i, row] of calls.entries()) {
      const previous = calls[i - 1];

      if (!previous || promptOf(row) < promptOf(previous)) {
        continue;
      }

      const cached = (previous.cacheRead ?? 0) + (previous.cacheWrite ?? 0);

      const tokens = Math.min(
        cached - (row.cacheRead ?? 0),
        row.cacheWrite ?? 0
      );

      if (tokens > 0) {
        tallies.set(row, {
          count: 1,
          longestWaitMs: row.atMs - previous.atMs,
          bands: { [bandOf(row)]: rewritten(row, tokens) },
        });
      }
    }
  }

  return tallies;
};

export const foldRows = (rows: readonly ModelCall[]) => {
  const models: Record<string, BandedCounters> = {};

  for (const row of rows) {
    const key = usageKey(row.model, row.effort);
    const entry = models[key] ?? { input: 0, output: 0 };
    models[key] = entry;
    addCounters(entry, row);
    addBands((entry.bands ??= {}), { [bandOf(row)]: row });
  }

  return { total: sumCounters(rows), models };
};

/** `models` is a result of `boundModels`. */
export const boundedKeyOf = (
  models: Record<string, Counters>,
  row: Pick<ModelCall, "model" | "effort">
) => {
  const key = usageKey(row.model, row.effort);

  return Object.hasOwn(models, key) ? key : OTHER_KEY;
};

/** Keeps the largest keys by `tokenTotal`, ties by ascending key, and merges the rest into `other`. */
export const boundModels = <T extends Counters>(
  models: Record<string, T>,
  foldOther: (rows: T[]) => Counters = sumCounters
) => {
  const existingOther = models[OTHER_KEY];
  const entries = Object.entries(models).filter(([key]) => key !== OTHER_KEY);

  if (entries.length <= MAX_MODEL_KEYS && !existingOther) {
    return { ...models };
  }

  const overflowCount = Math.max(0, entries.length - MAX_MODEL_KEYS);
  const dropped = new Set<string>();

  if (overflowCount > 0) {
    const ranked = [...entries].toSorted(
      (a, b) => tokenTotal(a[1]) - tokenTotal(b[1]) || compareKeys(a[0], b[0])
    );

    for (const [key] of ranked.slice(0, overflowCount)) {
      dropped.add(key);
    }
  }

  const out: ModelMap<T | Counters> = {};

  for (const [key, value] of entries) {
    if (!dropped.has(key)) {
      out[key] = value;
    }
  }

  if (overflowCount > 0 || existingOther) {
    out[OTHER_KEY] = foldOther([
      ...(existingOther ? [existingOther] : []),
      ...entries.flatMap(([key, value]) => (dropped.has(key) ? [value] : [])),
    ]);
  }

  return out;
};
