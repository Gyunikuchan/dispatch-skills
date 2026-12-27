import { formatCost } from "../../lib/cost.ts";
import type { Cost, CostRange } from "../../lib/cost.ts";
import { hasText } from "../../lib/json.ts";
import type { ResponseCoverage } from "../../lib/usage/store.ts";
import type {
  CostValue,
  CountValue,
  RatioValue,
  TextValue,
} from "./diagnostics-types.ts";
import { DASH, NA } from "./format.ts";

export const capList = <T>(items: readonly T[], cap: number) => ({
  kept: items.slice(0, cap),
  omitted: Math.max(0, items.length - cap),
});

export const listText = (values: readonly string[]) => values.join(", ") || NA;

export const UNAVAILABLE_COUNT: CountValue = { state: "unavailable" };

export const NOT_APPLICABLE_COUNT: CountValue = { state: "notApplicable" };

export const countOf = (
  unitValues: readonly (number | undefined)[],
  extraUnmeasured = 0
): CountValue => {
  const measuredValues = unitValues.flatMap((v) =>
    v === undefined ? [] : [v]
  );

  if (measuredValues.length === 0) {
    return UNAVAILABLE_COUNT;
  }

  const value = measuredValues.reduce((n, v) => n + v, 0);

  const unmeasured =
    unitValues.length - measuredValues.length + extraUnmeasured;

  return unmeasured === 0
    ? { state: "exact", value }
    : { state: "lowerBound", value, unmeasured };
};

/** Reviewer turns over rounds: each round's measured launches are one unit, and each unmeasured launch adds one. */
export const reviewerCountOf = (
  rounds: readonly {
    reviewerTurns?: number;
    reviewerTurnsUnmeasured?: number;
  }[]
) =>
  countOf(
    rounds.flatMap((round) =>
      round.reviewerTurns === undefined ? [] : [round.reviewerTurns]
    ),
    rounds.reduce((n, round) => n + (round.reviewerTurnsUnmeasured ?? 0), 0)
  );

// NOTE: Stored totals keep a number only from the exact state, so a lower bound never reaches a stored field.
export const exactOf = (count: CountValue) =>
  count.state === "exact" ? count.value : undefined;

export const addOmitted = (count: CountValue, extra: number): CountValue =>
  count.state === "exact" || count.state === "lowerBound"
    ? { ...count, value: count.value + extra }
    : count;

export const UNAVAILABLE_RATIO: RatioValue = { state: "unavailable" };

export const UNAVAILABLE_TEXT: TextValue = { state: "unavailable" };

export const NOT_APPLICABLE_TEXT: TextValue = { state: "notApplicable" };

export const NOT_APPLICABLE_RATIO: RatioValue = { state: "notApplicable" };

export const shareValueOf = (share: number | typeof NA | null): CountValue => {
  if (share === NA) {
    return NOT_APPLICABLE_COUNT;
  }

  return share === null ? UNAVAILABLE_COUNT : { state: "exact", value: share };
};

export const midOf = (cost: CostRange) => (cost.low + cost.high) / 2;

export const costValueOf = (cost: Cost | undefined): CostValue =>
  cost?.priced === true
    ? { low: cost.low, high: cost.high }
    : { state: "unavailable" };

export const costValueText = (cost: CostValue) =>
  "low" in cost ? formatCost(cost) : DASH;

export const midOrNone = (cost: Cost | CostValue | undefined) =>
  cost !== undefined && "low" in cost ? midOf(cost) : undefined;

export const sumCostValues = (values: readonly CostValue[]): CostValue => {
  const priced = values.filter((v) => "low" in v);

  return priced.length === 0
    ? { state: "unavailable" }
    : {
        low: priced.reduce((n, v) => n + v.low, 0),
        high: priced.reduce((n, v) => n + v.high, 0),
      };
};

export const costShareOf = (
  cost: CostValue,
  total: Cost,
  partial: boolean
): RatioValue =>
  "low" in cost && total.priced && midOf(total) > 0
    ? {
        state: "exact",
        value: midOf(cost) / midOf(total),
        partial,
      }
    : UNAVAILABLE_RATIO;

export const perTurnRatio = (
  value: number | null,
  coverage: ResponseCoverage
): RatioValue =>
  value === null
    ? UNAVAILABLE_RATIO
    : { state: "exact", value, partial: coverage !== "complete" };

export const tokenCountOf = (g: {
  hasUsage: boolean;
  tokens: number;
}): CountValue =>
  g.hasUsage ? { state: "exact", value: g.tokens } : UNAVAILABLE_COUNT;

export const costPartOf = (part: { low: number; high: number } | undefined) =>
  part ?? ({ state: "unavailable" } as const);

export const unique = (values: readonly string[]) =>
  [...new Set(values)].join(", ") || DASH;

export const omittedAtCap = (omitted: number) =>
  `+${omitted} omitted at the list cap`;

export const cappedText = (cut: { kept: readonly string[]; omitted: number }) =>
  [...cut.kept, ...(cut.omitted === 0 ? [] : [omittedAtCap(cut.omitted)])].join(
    ", "
  ) || DASH;

export const countCell = (n: number | undefined): CountValue =>
  n === undefined ? UNAVAILABLE_COUNT : { state: "exact", value: n };

export const textOf = (value: string | undefined): TextValue =>
  hasText(value) ? { state: "value", value } : UNAVAILABLE_TEXT;

export const plainText = (text: TextValue) =>
  text.state === "value" ? text.value : DASH;

export const firstText = (values: readonly (string | undefined)[]) =>
  textOf(values.find(hasText));
