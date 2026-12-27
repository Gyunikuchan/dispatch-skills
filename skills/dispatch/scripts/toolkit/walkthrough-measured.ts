import type { Pricer } from "../lib/pricing.ts";
import { hasPartialCaptures } from "./domain/cost-coverage.ts";
import type { RunFacts } from "./domain/diagnostics-facts.ts";
import { reportData } from "./domain/diagnostics-model.ts";
import type { ReportData } from "./domain/diagnostics-model.ts";
import type { HtmlElement } from "./domain/html.ts";
import { spendSection, unmeasuredSpend } from "./walkthrough-spend.ts";

// Every figure comes from one `reportData` result, so the page and `diagnostics.json` cannot differ.
const SECTIONS: readonly ((data: ReportData) => HtmlElement)[] = [spendSection];

const FAILED = unmeasuredSpend("the calculation failed");

/** The sections that a measurement of the run gives the walkthrough page; a fault never stops the page. */
export const measuredSections = (
  measurement:
    | { runs: readonly RunFacts[]; pricer: Pricer | undefined }
    | { failure: string }
): HtmlElement[] => {
  if ("failure" in measurement) {
    return [FAILED];
  }

  const { runs, pricer } = measurement;

  if (
    runs.every(
      ({ collection }) => collection.completed + collection.incomplete === 0
    )
  ) {
    return [
      unmeasuredSpend(
        hasPartialCaptures(runs)
          ? "the toolkit call records are missing or unreadable"
          : "no toolkit call was recorded"
      ),
    ];
  }

  try {
    const data = reportData(runs, pricer);

    return SECTIONS.map((section) => section(data));
  } catch {
    return [FAILED];
  }
};
