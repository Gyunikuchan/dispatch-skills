import { formatCost } from "../../lib/cost.ts";
import type { CostRange } from "../../lib/cost.ts";
import { DASH, formatDuration, num } from "./format.ts";
import { byCostValue, midOrNone, sumCostValues } from "./report-values.ts";
import type { CostValue, CountValue } from "./report-values.ts";
import { plural } from "./sanitize.ts";

// The cells and lines that the sections of the digest share.

/** Free text on one line that no table, list or heading reads as markup; a `<` escapes only where it could open a tag. */
export const inline = (text: string) =>
  text
    .replaceAll(/\s+/gu, " ")
    .replaceAll(/<(?=[A-Za-z/!?])/gu, "&lt;")
    .trim();

const row = (cells: readonly string[]) =>
  `|${cells.map((c) => inline(c).replaceAll("|", String.raw`\|`)).join("|")}|`;

type Column<R> = readonly [head: string, cellOf: (value: R) => string];

/** A column that is empty or unmeasured in every row is left out. */
export const table = <R>(rows: readonly R[], columns: readonly Column<R>[]) => {
  if (rows.length === 0) {
    return [];
  }

  const kept = columns.filter(([, cellOf]) =>
    rows.some((value) => !["", DASH].includes(cellOf(value)))
  );

  return [
    row(kept.map(([head]) => head)),
    `|${"-|".repeat(kept.length)}`,
    ...rows.map((value) => row(kept.map(([, cellOf]) => cellOf(value)))),
  ];
};

/** The head says that costs are estimates, so no cost carries the estimate mark. */
export const costText = (cost: CostValue | CostRange) =>
  "low" in cost ? formatCost(cost).replace("~", "") : DASH;

export const partialText = (cost: CostValue, partial: boolean) =>
  `${costText(cost)}${partial && "low" in cost ? " (partial)" : ""}`;

const boundText = (count: CountValue, textOf: (value: number) => string) => {
  if (count.state === "exact") {
    return textOf(count.value);
  }

  if (count.state === "lowerBound") {
    return `≥${textOf(count.value)}`;
  }

  return count.state === "unavailable" ? DASH : "n/a";
};

export const countText = (count: CountValue) => boundText(count, num);

export const timeText = (span: CountValue) => boundText(span, formatDuration);

export const tokensText = (n: number) => {
  if (n >= 1_000_000) {
    return `${(n / 1_000_000).toFixed(2)}M`;
  }

  if (n >= 1000) {
    return `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k`;
  }

  return num(n);
};

interface Ranked {
  cost: CostValue;
  tokens: number;
}

/** The rows that a section prints, by cost and then by tokens, and the others. A row needs `share` of `total` when that is measured. */
export const cutRows = <R extends Ranked>(
  rows: readonly R[],
  total: number | undefined,
  { rows: cap, share }: { rows: number; share: number }
) => {
  const ranked = rows.toSorted(
    (a, b) => byCostValue(a, b) || b.tokens - a.tokens
  );

  const kept = ranked
    .filter((value) => {
      const mid = midOrNone(value.cost);

      return total === undefined || mid === undefined || mid >= total * share;
    })
    .slice(0, cap);

  return { kept, rest: ranked.filter((value) => !kept.includes(value)) };
};

/** The one line that follows a cut. */
export const restLine = (
  rest: readonly Ranked[],
  noun: string,
  priced: boolean
): string[] => {
  if (rest.length === 0) {
    return [];
  }

  const unpriced = rest.filter(({ cost }) => !("low" in cost)).length;

  if (!priced) {
    return ["", `${plural(rest.length, `more ${noun}`)}, cost not measured.`];
  }

  const cost = costText(sumCostValues(rest.map((r) => r.cost)));

  return [
    "",
    `${plural(rest.length, `more ${noun}`)}: ${cost}${unpriced > 0 ? `, ${unpriced} of them unpriced` : ""}.`,
  ];
};
