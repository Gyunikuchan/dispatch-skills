import type { CostRange } from "../../lib/cost.ts";
import { costText } from "./digest-cells.ts";
import { plural } from "./sanitize.ts";

/** The earlier reports that a comparison needs: fewer give a median that one unusual run decides. */
export const EARLIER_RUNS_NEEDED = 3;

/** This report against the medians of `count` earlier reports of the same verb; `partial` counts those with a partial cost. */
export type ComparisonValues =
  | {
      state: "compared";
      count: number;
      partial: number;
      cost: CostRange;
      spanMs: number;
      /** The median cost of each stage that enough of those reports measured, and their number. */
      stages: { stage: string; count: number; cost: CostRange }[];
    }
  | { state: "too few"; count: number }
  | { state: "unavailable" };

/** What follows the cost of this report. */
export const medianText = (comparison: ComparisonValues, verb: string) => {
  if (comparison.state === "compared") {
    const partial =
      comparison.partial > 0 ? `, ${comparison.partial} partial` : "";

    return `, median of ${plural(comparison.count, `earlier ${verb} run`)} ${costText(comparison.cost)}${partial}`;
  }

  return comparison.state === "too few"
    ? `, no earlier median (${comparison.count} of ${EARLIER_RUNS_NEEDED} reports)`
    : "";
};
