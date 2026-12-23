// Pure cost estimation: the shipped rate table plus the config `pricing` override price banded usage counters.
// Pricing never throws for facts or override input; only `loadPricing` reads files.

import path from "node:path";

import { readConfig } from "./config.ts";
import type { ReadFile } from "./config.ts";
import { isRecord } from "./json.ts";
import type { JsonValue } from "./json.ts";
import { readTextIfPresent } from "./node-fs-ext.ts";
import { BAND_EDGES, OTHER_KEY } from "./usage/bands.ts";
import { addCounters, BANDS, splitUsageKey } from "./usage/rows.ts";
import type { Bands, CacheRebuilds, Counters } from "./usage/rows.ts";

// SECTION: Types

/** The tier options that give the low and the high total; the parts come from them, so they add up to the totals. Null when an option has no rate. */
const extremes = <T extends { low: number; high: number }>(
  options: readonly (T | undefined)[]
) => {
  let cheapest: T | undefined;
  let dearest: T | undefined;

  for (const option of options) {
    if (!option) {
      return null;
    }

    cheapest = cheapest && cheapest.low <= option.low ? cheapest : option;
    dearest = dearest && dearest.high >= option.high ? dearest : option;
  }

  return cheapest && dearest ? { cheapest, dearest } : null;
};

/** USD per 1M tokens. */
const priceUsage = (
  matched: MatchedRate | undefined,
  usage: Counters & { bands?: Bands },
  reasoningInOutput: boolean | undefined,
  onDate: string | undefined
) => {
  if (!matched) {
    return unpriced();
  }

  const { entry, origin, match } = matched;
  const effectiveDay = isIsoDate(onDate) ? onDate : null;
  const active = activeRateSet(entry, effectiveDay);
  const apart = reasoningInOutput === false;

  // Each band prices at the tiers its prompt range spans; an aggregate spans every tier up to its own prompt size.
  const spans: { c: Counters; first: number; last: number }[] = [];

  for (const [i, band] of BANDS.entries()) {
    const c = usage?.bands?.[band];

    if (c) {
      const lower = BAND_EDGES[i - 1];
      spans.push({
        c,
        first: tierAt(active, lower === undefined ? 0 : lower + 1),
        last: tierAt(active, BAND_EDGES[i] ?? Infinity),
      });
    }
  }

  if (!spans.length) {
    spans.push({
      c: usage ?? NONE,
      first: 0,
      last: tierAt(active, promptOf(usage ?? NONE)),
    });
  }

  let high = 0;
  let low = 0;

  const parts = emptyParts();

  const reasons = new Set<CostReason>();

  for (const { c, first, last } of spans) {
    const options = Array.from({ length: last - first + 1 }, (_, i) =>
      rated(c, tierRates(active, first + i), apart)
    );

    const found = extremes(options);

    if (!found) {
      return unpriced();
    }

    const { cheapest, dearest } = found;

    low += cheapest.low / MTOK;
    high += dearest.high / MTOK;

    for (const key of PART_KEYS) {
      parts[key].low += cheapest.parts[key].low / MTOK;
      parts[key].high += dearest.parts[key].high / MTOK;
    }

    if (first < last) {
      reasons.add("tier unknown");
    }

    if (options.some((o) => o?.ttl === true)) {
      reasons.add("cache TTL unknown");
    }
  }

  const rateBasis = {
    origin,
    match,
    effectiveDay,
    periodFrom: active.from ?? null,
  };

  return Number.isFinite(high)
    ? { low, high, priced: true, reasons, rateBasis, parts }
    : unpriced();
};

interface Rates {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite5m?: number;
  cacheWrite1h?: number;
}

interface Tier {
  abovePromptTokens: number;
  rates: Rates;
}

interface Period {
  from: string;
  rates: Rates;
  tiers?: Tier[];
}

interface PriceEntry {
  rates: Rates;
  tiers?: Tier[];
  periods?: Period[];
}

export type CostReason =
  | "unpriced model"
  | "no usage"
  | "tier unknown"
  | "cache TTL unknown";

export interface AppliedRateBasis {
  origin: "shipped" | "override";
  match: "qualified" | "wildcard" | "generic";
  effectiveDay: string | null;
  periodFrom: string | null;
}

const PART_KEYS = ["input", "cacheWrite", "cacheRead", "output"] as const;

/** A cost split by token class; the four sum to the cost's `low` and `high`. */
export type CostParts = Record<(typeof PART_KEYS)[number], CostRange>;

const emptyParts = (): CostParts => ({
  input: { low: 0, high: 0 },
  cacheWrite: { low: 0, high: 0 },
  cacheRead: { low: 0, high: 0 },
  output: { low: 0, high: 0 },
});

/** USD; `low` equals `high` unless a tier or cache TTL is unknown. */
export interface CostRange {
  low: number;
  high: number;
}

export interface PricedCost extends CostRange {
  priced: true;
  reasons: Set<CostReason>;
  rateBasis?: AppliedRateBasis;
  parts?: CostParts;
}

export type Cost = PricedCost | { priced: false; reasons: Set<CostReason> };

interface MatchedRate {
  entry: PriceEntry;
  origin: AppliedRateBasis["origin"];
  match: AppliedRateBasis["match"];
}

export interface Pricer {
  meta: { asOf: string; source: readonly string[] };
  price: (
    model: string,
    usage: Counters & { bands?: Bands },
    reasoningInOutput?: boolean,
    onDate?: string
  ) => Cost;
}

// SECTION: Validation

const RATE_KEYS = new Set([
  "input",
  "output",
  "cacheRead",
  "cacheWrite5m",
  "cacheWrite1h",
]);

const isRate = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0;

const ratesProblem = (v: unknown, where: string) => {
  if (!isRecord(v)) {
    return `${where} not an object`;
  }

  for (const [key, rate] of Object.entries(v)) {
    if (!RATE_KEYS.has(key)) {
      return `${where}.${key} unknown key`;
    }

    if (!isRate(rate)) {
      return `${where}.${key} must be a finite number >= 0`;
    }
  }

  return ["input", "output"]
    .map((key) =>
      v[key] === undefined ? `${where}.${key} missing` : undefined
    )
    .find(Boolean);
};

const rateKeys = (r: unknown) =>
  Object.keys(isRecord(r) ? r : {})
    .toSorted()
    .join(",");

export const isIsoDate = (v: JsonValue | undefined): v is string => {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(v)) {
    return false;
  }

  const d = new Date(`${v}T00:00:00Z`);

  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v);
};

const tiersProblem = (
  tiers: unknown,
  baseRates: unknown,
  where: string
): string | undefined => {
  if (tiers === undefined) {
    return undefined;
  }

  if (!Array.isArray(tiers)) {
    return `${where} not an array`;
  }

  // Tiers share the base rate keys so a lookup never mixes tiers.
  let previous = 0;

  for (const [i, tier] of tiers.entries()) {
    const slot = `${where}[${i}]`;

    if (
      !isRecord(tier) ||
      Object.keys(tier).some(
        (key) => key !== "abovePromptTokens" && key !== "rates"
      )
    ) {
      return `${slot} must hold only abovePromptTokens and rates`;
    }

    const at = tier["abovePromptTokens"];

    if (typeof at !== "number" || !Number.isSafeInteger(at) || at <= previous) {
      return `${slot}.abovePromptTokens must be a positive integer above the previous tier`;
    }

    previous = at;
    const tierBad = ratesProblem(tier["rates"], `${slot}.rates`);

    if (tierBad !== undefined) {
      return tierBad;
    }

    if (rateKeys(tier["rates"]) !== rateKeys(baseRates)) {
      return `${slot}.rates keys differ from rates`;
    }
  }

  return undefined;
};

const periodsProblem = (periods: unknown): string | undefined => {
  if (periods === undefined) {
    return undefined;
  }

  if (!Array.isArray(periods)) {
    return "periods not an array";
  }

  let previous: string | undefined;

  for (const [i, period] of periods.entries()) {
    const slot = `periods[${i}]`;

    if (
      !isRecord(period) ||
      Object.keys(period).some(
        (key) => key !== "from" && key !== "rates" && key !== "tiers"
      )
    ) {
      return `${slot} must hold only from, rates and tiers`;
    }

    const { from } = period;

    if (!isIsoDate(from)) {
      return `${slot}.from must be a valid YYYY-MM-DD date`;
    }

    if (previous !== undefined && from <= previous) {
      return `${slot}.from must be after the previous period`;
    }

    previous = from;
    const rateBad = ratesProblem(period["rates"], `${slot}.rates`);

    if (rateBad !== undefined) {
      return rateBad;
    }

    const tierBad = tiersProblem(
      period["tiers"],
      period["rates"],
      `${slot}.tiers`
    );

    if (tierBad !== undefined) {
      return tierBad;
    }
  }

  return undefined;
};

/** The first reason an entry is invalid, or undefined when it is valid. */
const entryProblem = (entry: unknown) => {
  if (!isRecord(entry)) {
    return "not an object";
  }

  const extra = Object.keys(entry).find(
    (key) => !["rates", "tiers", "periods"].includes(key)
  );

  if (extra !== undefined) {
    return `unknown key ${extra}`;
  }

  return (
    ratesProblem(entry["rates"], "rates") ??
    tiersProblem(entry["tiers"], entry["rates"], "tiers") ??
    periodsProblem(entry["periods"])
  );
};

const isPriceEntry = (entry: unknown): entry is PriceEntry =>
  entryProblem(entry) === undefined;

/** One message per malformed override entry, naming the key and the reason. */
export const pricingProblems = (override: unknown) => {
  if (override === undefined) {
    return [];
  }

  if (!isRecord(override)) {
    return ["pricing: not an object"];
  }

  return Object.entries(override).flatMap(([key, entry]) => {
    const problem = entryProblem(entry);

    return problem === undefined ? [] : [`pricing.${key}: ${problem}`];
  });
};

// SECTION: Matching

const WILDCARD = "/*";

const SUFFIXES = [
  /\[1m\]$/u,
  /@\d[\d-]*$/u,
  /-v\d+:\d+$/u,
  /-\d{8}$/u,
  /[-:]free$/u,
];

/** Shipped table first, then the override on top; undefined when the shipped table is invalid. */
export const resolvePricing = (
  table: unknown,
  override: unknown
): Pricer | undefined => {
  if (
    !isRecord(table) ||
    typeof table["asOf"] !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/u.test(table["asOf"]) ||
    !Array.isArray(table["source"]) ||
    !table["source"].every((url) => typeof url === "string") ||
    !isRecord(table["models"]) ||
    Object.values(table["models"]).some(
      (entry) => entryProblem(entry) !== undefined
    )
  ) {
    return undefined;
  }

  const models = new Map<string, MatchedRate>();
  const qualified = new Map<string, MatchedRate>();
  const wildcards = new Map<string, MatchedRate>();

  const sources = [
    ["shipped", table["models"]],
    ["override", isRecord(override) ? override : {}],
  ] as const;

  for (const [origin, entries] of sources) {
    for (const [key, entry] of Object.entries(entries)) {
      if (!isPriceEntry(entry)) {
        continue;
      }

      let match: "wildcard" | "qualified" | "generic";
      let index: Map<string, MatchedRate>;

      if (key.endsWith(WILDCARD)) {
        match = "wildcard";
        index = wildcards;
      } else if (key.indexOf("/") > 0) {
        match = "qualified";
        index = qualified;
      } else {
        match = "generic";
        index = models;
      }

      index.set(key.toLowerCase(), { entry, origin, match });
    }
  }

  const find = (id: string) => {
    let rest = id.toLowerCase();
    const slash = rest.indexOf("/");

    if (slash > 0) {
      const exact = qualified.get(rest);

      if (exact) {
        return exact;
      }

      const wildcard = wildcards.get(rest.slice(0, slash) + WILDCARD);

      if (wildcard) {
        return wildcard;
      }

      rest = rest.slice(slash + 1);
    }

    // Stacked suffixes (`-20260101-free`) strip in any order, so repeat until stable.
    for (let previous = ""; previous !== rest;) {
      previous = rest;

      for (const suffix of SUFFIXES) {
        rest = rest.replace(suffix, "");
      }
    }

    let best: string | undefined;

    for (const key of models.keys()) {
      const boundary =
        rest.length === key.length ||
        ".:/".includes(rest[rest.length - key.length - 1] ?? "");

      if (rest.endsWith(key) && boundary && key.length > (best?.length ?? 0)) {
        best = key;
      }
    }

    return best === undefined ? undefined : models.get(best);
  };

  return {
    meta: { asOf: table["asOf"], source: table["source"] },
    price: (
      model: string,
      usage: Counters & { bands?: Bands },
      reasoningInOutput?: boolean,
      onDate?: string
    ) => {
      const id = splitUsageKey(model).model;

      return priceUsage(
        id === OTHER_KEY ? undefined : find(id),
        usage,
        reasoningInOutput,
        onDate
      );
    },
  };
};

/** Reads `references/pricing.json` and the config `pricing` override; undefined only when the shipped table is unusable. */
export const loadPricing = (
  skillRoot: string,
  read: ReadFile = readTextIfPresent
): Pricer | undefined => {
  try {
    const text = read(path.join(skillRoot, "references", "pricing.json"));

    if (text === null) {
      return undefined;
    }

    // A missing or unreadable config leaves the shipped rates in force.
    const file = readConfig(skillRoot, read);

    return resolvePricing(
      JSON.parse(text),
      "config" in file ? file.config.pricing : undefined
    );
  } catch {
    return undefined;
  }
};

// SECTION: Pricing

const MTOK = 1_000_000;
const NONE: Counters = { input: 0, output: 0 };

const unpriced = (): Cost => ({
  priced: false,
  reasons: new Set(["unpriced model"]),
});

const tokens = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;

const promptOf = (c: Counters) =>
  tokens(c.input) + tokens(c.cacheRead) + tokens(c.cacheWrite);

interface RateSet {
  rates: Rates;
  tiers?: Tier[];
  from?: string;
}

const tierRates = (set: RateSet, tier: number) =>
  (tier ? set.tiers?.[tier - 1]?.rates : undefined) ?? set.rates;

/** Tier index for a prompt size: 0 is the base rate; tier N applies above its threshold. */
const tierAt = (set: RateSet, prompt: number) =>
  set.tiers?.filter((t) => t.abovePromptTokens < prompt).length ?? 0;

const activeRateSet = (entry: PriceEntry, onDate: string | null) => {
  const { rates, tiers } = entry;
  const base: RateSet = { rates, ...(tiers && { tiers }) };

  if (onDate === null || !entry.periods || entry.periods.length === 0) {
    return base;
  }

  let active: RateSet = base;

  for (const period of entry.periods) {
    if (period.from <= onDate) {
      active = period;
    } else {
      break;
    }
  }

  return active;
};

const exact = (value: number) => ({ low: value, high: value });

/** Cost of one counter set at one rate object in USD per 1M tokens; undefined when a nonzero counter has no rate. */
const rated = (
  c: Counters,
  r: Rates,
  reasoningApart: boolean
):
  | { low: number; high: number; ttl: boolean; parts: CostParts }
  | undefined => {
  const read = tokens(c.cacheRead);
  const w5m = tokens(c.cacheWrite5m);
  const w1h = tokens(c.cacheWrite1h);

  const rest = Math.max(0, tokens(c.cacheWrite) - w5m - w1h);

  if (
    (read && r.cacheRead === undefined) ||
    (w5m && r.cacheWrite5m === undefined) ||
    (w1h && r.cacheWrite1h === undefined)
  ) {
    return undefined;
  }

  // An unsplit write needs both TTL rates; they bound its cost.
  if (rest && (r.cacheWrite5m === undefined || r.cacheWrite1h === undefined)) {
    return undefined;
  }

  const input = tokens(c.input) * r.input;

  const output =
    (tokens(c.output) + (reasoningApart ? tokens(c.reasoning) : 0)) * r.output;

  const cacheRead = read * (r.cacheRead ?? 0);
  const split5m = w5m * (r.cacheWrite5m ?? 0);
  const split1h = w1h * (r.cacheWrite1h ?? 0);
  const base = input + output + cacheRead + split5m + split1h;

  const [lowRate, highRate] = rest
    ? [
        Math.min(r.cacheWrite5m ?? 0, r.cacheWrite1h ?? 0),
        Math.max(r.cacheWrite5m ?? 0, r.cacheWrite1h ?? 0),
      ]
    : [0, 0];

  const parts: CostParts = {
    input: exact(input),
    cacheWrite: {
      low: split5m + split1h + rest * lowRate,
      high: split5m + split1h + rest * highRate,
    },
    cacheRead: exact(cacheRead),
    output: exact(output),
  };

  return {
    low: base + rest * lowRate,
    high: base + rest * highRate,
    ttl: lowRate !== highRate,
    parts,
  };
};

/** The cost of a rebuild tally: writing its tokens again minus reading them from the cache. */
export const priceRebuilds = (
  pricer: Pricer,
  model: string,
  rebuilds: CacheRebuilds,
  onDate?: string
): Cost => {
  const written: Counters = { input: 0, output: 0 };
  const read: Counters = { input: 0, output: 0 };
  const writtenBands: Bands = {};
  const readBands: Bands = {};

  for (const band of BANDS) {
    const c = rebuilds.bands[band];

    if (c) {
      const asRead = { input: 0, output: 0, cacheRead: c.cacheWrite ?? 0 };
      writtenBands[band] = c;
      readBands[band] = asRead;
      addCounters(written, c);
      addCounters(read, asRead);
    }
  }

  const write = pricer.price(
    model,
    { ...written, bands: writtenBands },
    undefined,
    onDate
  );

  const hit = pricer.price(
    model,
    { ...read, bands: readBands },
    undefined,
    onDate
  );

  return write.priced && hit.priced
    ? {
        low: write.low - hit.high,
        high: write.high - hit.low,
        priced: true,
        reasons: new Set([...write.reasons, ...hit.reasons]),
      }
    : unpriced();
};

// SECTION: Rendering helpers

/** The parts of the priced costs; undefined when one of them has no parts. */
const sumParts = (priced: readonly PricedCost[]): CostParts | undefined => {
  const total = emptyParts();

  for (const { parts } of priced) {
    if (!parts) {
      return undefined;
    }

    for (const key of PART_KEYS) {
      total[key].low += parts[key].low;
      total[key].high += parts[key].high;
    }
  }

  return total;
};

/** The sum of the priced costs, with the reasons of all; unpriced when none is priced. */
export const sumCost = (costs: readonly Cost[]): Cost => {
  const priced = costs.filter((c) => c.priced);
  const reasons = new Set(costs.flatMap((c) => [...c.reasons]));

  if (priced.length === 0) {
    return { priced: false, reasons };
  }

  const parts = sumParts(priced);

  return {
    low: priced.reduce((total, c) => total + c.low, 0),
    high: priced.reduce((total, c) => total + c.high, 0),
    priced: true,
    reasons,
    ...(parts && { parts }),
  };
};

/** The sum when there is at least one cost and every cost is priced. */
export const sumCostIfAll = (
  costs: readonly (Cost | undefined)[]
): PricedCost | undefined => {
  const priced = costs.flatMap((c) => (c?.priced === true ? [c] : []));

  if (priced.length === 0 || priced.length < costs.length) {
    return undefined;
  }

  const total = sumCost(priced);

  return total.priced ? total : undefined;
};

const usd = (v: number) => {
  if (v === 0) {
    return "$0";
  }

  if (v < 0.01) {
    return "$<0.01";
  }

  return `$${v.toFixed(2)}`;
};

/** The range of a cost for ranking and totals, where an unpriced one counts 0. */
export const costRangeOf = (cost: Cost): CostRange =>
  cost.priced ? { low: cost.low, high: cost.high } : { low: 0, high: 0 };

/** `~$value`, or `~$low–$high` for a range. */
export const formatCost = (cost: CostRange) => {
  const [low, high] = [usd(cost.low), usd(cost.high)];

  return low === high ? `~${low}` : `~${low}–${high}`;
};
