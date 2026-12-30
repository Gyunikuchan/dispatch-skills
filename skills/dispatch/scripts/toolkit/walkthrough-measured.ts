import type { OverridePricer, Pricer } from "../lib/pricing.ts";
import { hasPartialCaptures } from "./domain/cost-coverage.ts";
import type { RunFacts } from "./domain/diagnostics-facts.ts";
import { reportData } from "./domain/diagnostics-model.ts";
import type { ReportData } from "./domain/diagnostics-model.ts";
import { reviewsSection, unmeasuredReviews } from "./walkthrough-reviews.ts";
import { spendSection, unmeasuredSpend } from "./walkthrough-spend.ts";

// Every figure comes from one `reportData` result, so the page and `diagnostics.json` cannot differ.

const FAILED = "the calculation failed";

const spendOf = (data: ReportData) => {
  const { runs } = data;

  if (
    runs.some(
      ({ collection }) => collection.completed + collection.incomplete > 0
    )
  ) {
    return spendSection(data);
  }

  return unmeasuredSpend(
    hasPartialCaptures(runs)
      ? "the toolkit call records are missing or unreadable"
      : "no toolkit call was recorded"
  );
};

/** A fault gives nothing, so it never stops the page or the other section. */
const orNothing = <T>(build: () => T) => {
  try {
    return build();
  } catch {
    return null;
  }
};

/** The sections that a measurement of the run gives the walkthrough page, and the reviewer names of each finding by its issue key. */
export const measuredSections = (
  measurement:
    | {
        runs: readonly RunFacts[];
        pricer: Pricer | undefined;
        overridePricer?: OverridePricer;
      }
    | { failure: string }
) => {
  const data =
    "failure" in measurement
      ? undefined
      : orNothing(() =>
          reportData(
            measurement.runs,
            measurement.pricer,
            undefined,
            measurement.overridePricer
          )
        );

  const spend = data && orNothing(() => spendOf(data));
  const reviews = data && orNothing(() => reviewsSection(data));
  const { section, reviewers } = reviews ?? unmeasuredReviews(FAILED);

  return { sections: [spend ?? unmeasuredSpend(FAILED), section], reviewers };
};
