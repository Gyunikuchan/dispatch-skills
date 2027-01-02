import { formatCost } from "../../lib/cost.ts";
import type { Cost, CostRange } from "../../lib/cost.ts";
import { hasText } from "../../lib/json.ts";
import type { ResponseCoverage } from "../../lib/usage/store.ts";
import { DASH, NA } from "./format.ts";

export type CountValue =
  | { state: "exact"; value: number }
  | { state: "lowerBound"; value: number; unmeasured: number }
  | { state: "unavailable" }
  | { state: "notApplicable" };

/** A cache cell: a share of its total, `partial` when an unmeasured unit lies inside the total. */
export type RatioValue =
  | { state: "exact"; value: number; partial: boolean }
  | { state: "unavailable" }
  | { state: "notApplicable" };

export type TextValue =
  | { state: "value"; value: string }
  | { state: "unavailable" }
  | { state: "notApplicable" };

export type CostValue = CostRange | { state: "unavailable" };

export const listText = (values: readonly string[]) => values.join(", ") || NA;

export const UNAVAILABLE_COUNT: CountValue = { state: "unavailable" };

export const NOT_APPLICABLE_COUNT: CountValue = { state: "notApplicable" };

export const countFrom = (value: number, unmeasured: number): CountValue =>
  unmeasured === 0
    ? { state: "exact", value }
    : { state: "lowerBound", value, unmeasured };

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

  return countFrom(value, unmeasured);
};

/** The sum of the measured counts; a lower bound when one is a lower bound or was not measured. */
export const sumCountValues = (values: readonly CountValue[]) =>
  countOf(
    values.map((count) => ("value" in count ? count.value : undefined)),
    values.reduce(
      (n, count) => n + (count.state === "lowerBound" ? count.unmeasured : 0),
      0
    )
  );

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

/** A lower bound counts as its value. */
export const numberOf = (count: CountValue) =>
  "value" in count ? count.value : undefined;

// NOTE: Stored totals keep a number only from the exact state, so a lower bound never reaches a stored field.
export const exactOf = (count: CountValue) =>
  count.state === "exact" ? count.value : undefined;

export const UNAVAILABLE_RATIO: RatioValue = { state: "unavailable" };

const UNAVAILABLE_TEXT: TextValue = { state: "unavailable" };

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

/** Highest first; one without a cost sorts last. */
export const byCostValue = (a: { cost: CostValue }, b: { cost: CostValue }) =>
  (midOrNone(b.cost) ?? -1) - (midOrNone(a.cost) ?? -1);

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

export const countCell = (n: number | undefined): CountValue =>
  n === undefined ? UNAVAILABLE_COUNT : { state: "exact", value: n };

export const textOf = (value: string | undefined): TextValue =>
  hasText(value) ? { state: "value", value } : UNAVAILABLE_TEXT;

export const plainText = (text: TextValue) =>
  text.state === "value" ? text.value : DASH;

export const firstText = (values: readonly (string | undefined)[]) =>
  textOf(values.find(hasText));
