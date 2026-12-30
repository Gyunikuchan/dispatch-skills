// Pricing never throws for facts or override input.

import path from "node:path";

import type { ConfigFile, ReadFile } from "./config.ts";
import { emptyParts, PART_KEYS } from "./cost.ts";
import type {
  AppliedRateBasis,
  Cost,
  CostParts,
  CostReason,
  PricedCost,
} from "./cost.ts";
import { isIsoDate, isRecord } from "./json.ts";
import { readTextIfPresent } from "./node-fs-ext.ts";
import { reasoningApart } from "./platform-registry.ts";
import { OTHER_KEY, promptOf } from "./usage/bands.ts";
import {
  addCounters,
  BAND_TOPS,
  BANDS,
  splitUsageKey,
} from "./usage/counters.ts";
import type {
  BandedCounters,
  Bands,
  CacheRebuilds,
  Counters,
} from "./usage/counters.ts";
import type { CallEvidence } from "./usage/store.ts";

// SECTION: Price of one usage

/** The parts come from the chosen options, so they add up to the totals. */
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

const priceUsage = (
  matched: MatchedRate | undefined,
  usage: BandedCounters,
  platform: string | null | undefined,
  onDate: string | undefined
) => {
  if (!matched) {
    return unpriced();
  }

  const { entry, origin, match } = matched;
  const effectiveDay = isIsoDate(onDate) ? onDate : null;
  const active = activeRateSet(entry, effectiveDay);
  const apart = reasoningApart(platform);

  // Each band prices at the tiers its prompt range spans; an aggregate spans every tier up to its own prompt size.
  const spans: { c: Counters; first: number; last: number }[] = [];

  let bottom = 0;

  for (const { band, top } of BAND_TOPS) {
    const c = usage.bands?.[band];

    if (c) {
      spans.push({
        c,
        first: tierAt(active, bottom),
        last: tierAt(active, top),
      });
    }

    bottom = top + 1;
  }

  if (!spans.length) {
    spans.push({
      c: usage,
      first: 0,
      last: tierAt(active, promptOf(usage)),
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

// SECTION: Types

const REQUIRED_RATE_KEYS = ["input", "output"] as const;

const OPTIONAL_RATE_KEYS = [
  "cacheRead",
  "cacheWrite5m",
  "cacheWrite1h",
] as const;

/** USD per 1M tokens. */
type Rates = Record<(typeof REQUIRED_RATE_KEYS)[number], number> &
  Partial<Record<(typeof OPTIONAL_RATE_KEYS)[number], number>>;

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

interface MatchedRate {
  entry: PriceEntry;
  origin: AppliedRateBasis["origin"];
  match: AppliedRateBasis["match"];
}

export interface Pricer {
  meta: { asOf: string; source: readonly string[] };
  price: (
    model: string,
    usage: BandedCounters,
    platform?: string | null,
    onDate?: string
  ) => Cost;
  priceShipped: Pricer["price"];
  priceOverride: OverridePricer;
}

export type OverridePricer = (
  ...args: Parameters<Pricer["price"]>
) => Cost | undefined;

// SECTION: Validation

const RATE_KEYS: ReadonlySet<string> = new Set([
  ...REQUIRED_RATE_KEYS,
  ...OPTIONAL_RATE_KEYS,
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

  return REQUIRED_RATE_KEYS.map((key) =>
    v[key] === undefined ? `${where}.${key} missing` : undefined
  ).find(Boolean);
};

const rateKeys = (r: unknown) =>
  Object.keys(isRecord(r) ? r : {})
    .toSorted()
    .join(",");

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

/** The id without its route and its version and price suffixes, as the rate table names a model. */
export const genericId = (id: string) => {
  let rest = id.toLowerCase().slice(id.lastIndexOf("/") + 1);

  // Stacked suffixes (`-20260101-free`) strip in any order, so repeat until stable.
  for (let previous = ""; previous !== rest;) {
    previous = rest;

    for (const suffix of SUFFIXES) {
      rest = rest.replace(suffix, "");
    }
  }

  return rest;
};

/** Undefined when the shipped table is invalid. */
export const resolvePricing = (
  table: unknown,
  override: unknown
): Pricer | undefined => {
  if (
    !isRecord(table) ||
    !isIsoDate(table["asOf"]) ||
    !Array.isArray(table["source"]) ||
    !table["source"].every((url) => typeof url === "string") ||
    !isRecord(table["models"]) ||
    Object.values(table["models"]).some(
      (entry) => entryProblem(entry) !== undefined
    )
  ) {
    return undefined;
  }

  const shipped = rateLookup([["shipped", table["models"]]]);
  const overrides = overrideEntries(override);

  return {
    meta: { asOf: table["asOf"], source: table["source"] },
    price: modelPricer(
      rateLookup([["shipped", table["models"]], ...overrides])
    ),
    priceShipped: modelPricer(shipped),
    priceOverride: resolveOverridePricer(override),
  };
};

const overrideEntries = (override: unknown) =>
  [["override", isRecord(override) ? override : {}]] as const;

const rateLookup = (
  sources: readonly (readonly ["shipped" | "override", object])[]
) => {
  const models = new Map<string, MatchedRate>();
  const qualified = new Map<string, MatchedRate>();
  const wildcards = new Map<string, MatchedRate>();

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

  return (id: string) => {
    const full = id.toLowerCase();
    const slash = full.indexOf("/");

    if (slash > 0) {
      const routed =
        qualified.get(full) ?? wildcards.get(full.slice(0, slash) + WILDCARD);

      if (routed) {
        return routed;
      }
    }

    const rest = genericId(full);
    let best: string | undefined;

    for (const key of models.keys()) {
      const boundary =
        rest.length === key.length ||
        ".:".includes(rest[rest.length - key.length - 1] ?? "");

      if (rest.endsWith(key) && boundary && key.length > (best?.length ?? 0)) {
        best = key;
      }
    }

    return best === undefined ? undefined : models.get(best);
  };
};

const matchedModel = (find: ReturnType<typeof rateLookup>, model: string) => {
  const id = splitUsageKey(model).model;

  return id === OTHER_KEY ? undefined : find(id);
};

const modelPricer =
  (find: ReturnType<typeof rateLookup>): Pricer["price"] =>
  (model, usage, platform, onDate) =>
    priceUsage(matchedModel(find, model), usage, platform, onDate);

export const resolveOverridePricer = (override: unknown): OverridePricer => {
  const find = rateLookup(overrideEntries(override));

  return (model, usage, platform, onDate) => {
    const match = matchedModel(find, model);

    return match && priceUsage(match, usage, platform, onDate);
  };
};

export const NANO_AIU_PER_USD = 1e11;

const billingCost = (nanoAiu: number, parts?: CostParts): PricedCost => {
  const usd = nanoAiu / NANO_AIU_PER_USD;

  return {
    low: usd,
    high: usd,
    priced: true,
    reasons: new Set(),
    rateBasis: {
      origin: "billing",
      match: "billing",
      effectiveDay: null,
      periodFrom: null,
    },
    ...(parts && { parts }),
  };
};

export const priceBilling = (
  billing: CallEvidence["billing"]
): PricedCost | undefined => {
  if (billing.coverage !== "complete" || billing.totalNanoAiu === undefined) {
    return undefined;
  }

  const breakdown = billing.parts;
  const parts = breakdown && emptyParts();

  if (breakdown && parts) {
    for (const key of PART_KEYS) {
      const usd = breakdown[key] / NANO_AIU_PER_USD;
      parts[key] = { low: usd, high: usd };
    }
  }

  return billingCost(billing.totalNanoAiu, parts);
};

export const priceBillingRebuilds = (
  rebuilds: CacheRebuilds,
  billing: CallEvidence["billing"] | undefined
): PricedCost | undefined => {
  const { cacheWrite, cacheRead } = billing?.rates ?? {};

  if (
    billing?.coverage !== "complete" ||
    typeof cacheWrite !== "number" ||
    typeof cacheRead !== "number"
  ) {
    return undefined;
  }

  const tokens = BANDS.reduce(
    (sum, band) => sum + (rebuilds.bands[band]?.cacheWrite ?? 0),
    0
  );

  return billingCost(tokens * (cacheWrite - cacheRead));
};

/** Undefined only when the shipped table is unusable. */
export const loadPricing = (
  skillRoot: string,
  config: ConfigFile,
  read: ReadFile = readTextIfPresent
): Pricer | undefined => {
  try {
    const text = read(path.join(skillRoot, "references", "pricing.json"));

    if (text === null) {
      return undefined;
    }

    return resolvePricing(
      JSON.parse(text),
      "config" in config ? config.config.pricing : undefined
    );
  } catch {
    return undefined;
  }
};

// SECTION: Pricing

const MTOK = 1_000_000;

const unpriced = (): Cost => ({
  priced: false,
  reasons: new Set(["unpriced model"]),
});

const tokens = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;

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

/** Undefined when a nonzero counter has no rate. */
const rated = (
  c: Counters,
  r: Rates,
  apart: boolean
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
    (tokens(c.output) + (apart ? tokens(c.reasoning) : 0)) * r.output;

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
  pricer: { price: OverridePricer },
  model: string,
  rebuilds: CacheRebuilds,
  onDate?: string,
  platform?: string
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
    platform,
    onDate
  );

  const hit = pricer.price(
    model,
    { ...read, bands: readBands },
    platform,
    onDate
  );

  return write?.priced === true && hit?.priced === true
    ? {
        low: write.low - hit.high,
        high: write.high - hit.low,
        priced: true,
        reasons: new Set([...write.reasons, ...hit.reasons]),
      }
    : unpriced();
};
