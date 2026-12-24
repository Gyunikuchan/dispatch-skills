// Cost values: their shape, sums and text. Pure on purpose: a report adds and prints costs without loading a rate table.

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

export const PART_KEYS = [
  "input",
  "cacheWrite",
  "cacheRead",
  "output",
] as const;

/** A cost split by token class; the four sum to the cost's `low` and `high`. */
export type CostParts = Record<(typeof PART_KEYS)[number], CostRange>;

export const emptyParts = (): CostParts => ({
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

// SECTION: Sums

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

/** The range of a cost for ranking and totals, where an unpriced one counts 0. */
export const costRangeOf = (cost: Cost): CostRange =>
  cost.priced ? { low: cost.low, high: cost.high } : { low: 0, high: 0 };

// SECTION: Text

const usd = (v: number) => {
  if (v === 0) {
    return "$0";
  }

  if (v < 0.01) {
    return "$<0.01";
  }

  return `$${v.toFixed(2)}`;
};

/** `~$value`, or `~$low–$high` for a range. */
export const formatCost = (cost: CostRange) => {
  const [low, high] = [usd(cost.low), usd(cost.high)];

  return low === high ? `~${low}` : `~${low}–${high}`;
};
