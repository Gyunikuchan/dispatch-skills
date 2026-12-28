import type { RunFacts } from "./diagnostics-facts.ts";
import { costText, countText } from "./digest-cells.ts";
import { countCell, numberOf } from "./report-values.ts";
import type { CostValue } from "./report-values.ts";
import { plural } from "./sanitize.ts";

/** The size of the landed delivery. */
export const deliveredOf = (runs: readonly RunFacts[], cost: CostValue) => {
  const size = runs.length === 1 ? runs[0]?.delivered : undefined;
  const lines = size && size.added + size.removed;

  let costPer100Lines: CostValue | { state: "notApplicable" } = {
    state: "unavailable",
  };

  if (lines === 0) {
    costPer100Lines = { state: "notApplicable" };
  } else if (lines !== undefined && "low" in cost) {
    costPer100Lines = {
      low: (cost.low * 100) / lines,
      high: (cost.high * 100) / lines,
    };
  }

  return {
    files: countCell(size?.files),
    added: countCell(size?.added),
    removed: countCell(size?.removed),
    costPer100Lines,
  };
};

export const deliveredLines = ({
  files: count,
  added,
  removed,
  costPer100Lines: cost,
}: ReturnType<typeof deliveredOf>) => {
  const files = numberOf(count);

  return files === undefined
    ? []
    : [
        `- Delivered ${plural(files, "file")}, +${countText(added)} −${countText(removed)}${"low" in cost ? `: ${costText(cost)} per 100 changed lines` : ""}`,
      ];
};
