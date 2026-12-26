import type { Pricer } from "../../lib/pricing.ts";
import type { CostCoverage } from "./cost-coverage.ts";
import type { RunFacts } from "./diagnostics-facts.ts";
import type {
  CollectionHealthValues,
  ProvenanceValues,
  ReconcileValues,
  SummaryValues,
} from "./diagnostics-types.ts";
import { num } from "./format.ts";
import { cappedText, plainText } from "./report-values.ts";
import { plural } from "./sanitize.ts";

const PARTIAL_COVERAGE = "- Coverage warning: partial";

export const collectionCountsText = (collection: CollectionHealthValues) =>
  `corrupt ${num(collection.corrupt)} · unreadable ${num(collection.unreadable)} · incomplete ${num(collection.incomplete)} · storage-failed ${num(collection.storageFailed)}`;

interface WarningFacts {
  runs: readonly RunFacts[];
  pricer: Pricer | undefined;
  cover: CostCoverage;
  reconcile: readonly ReconcileValues[];
  provenance: ProvenanceValues;
  hostCut: Parameters<typeof cappedText>[0];
  summaryValues: Pick<SummaryValues, "surchargedCalls">;
}

/** A lower bound where some usage does not tell. */
const surchargeLines = ({
  surchargedCalls: calls,
}: WarningFacts["summaryValues"]) =>
  (calls.state === "exact" || calls.state === "lowerBound") && calls.value > 0
    ? [
        `- Cost warning: the cost is too low, ${calls.state === "lowerBound" ? "at least " : ""}${plural(calls.value, "call")} priced at the standard rate (fast mode, US-only inference or paid web search)`,
      ]
    : [];

export const warningLines = ({
  runs,
  pricer,
  cover: { coverage, rateBasis },
  reconcile,
  provenance: { collection, retroState },
  hostCut,
  summaryValues,
}: WarningFacts) => {
  const overrides = rateBasis.originCounts.override;

  return [
    ...(pricer ? [] : ["- Rate warning: rate table unavailable"]),
    ...(overrides > 0
      ? [`- Rate warning: ${plural(overrides, "override rate")} applied`]
      : []),
    ...surchargeLines(summaryValues),
    ...(coverage.partial
      ? [`${PARTIAL_COVERAGE} (${coverage.reasons.join(", ")})`]
      : []),
    ...reconcile.flatMap((r) =>
      r.passed
        ? []
        : [
            `- Coverage warning: reconcile ${r.check}: ${r.values[0]} != ${r.values[1]}`,
          ]
    ),
    ...(runs.some((r) =>
      (r.hostUsages ?? []).some((host) => host.unavailable !== undefined)
    )
      ? [`- Host warning: ${cappedText(hostCut)}`]
      : []),
    ...(collection.state === "partial"
      ? [`- Collection warning: partial · ${collectionCountsText(collection)}`]
      : []),
    ...(runs.some((r) =>
      ["invalid", "malformed", "unreadable"].includes(r.retroState)
    )
      ? [`- Retro warning: ${plainText(retroState)}`]
      : []),
  ];
};

/** Whether the warning lines of a stored report name a measured gap; its JSON holds that fact only there. */
export const hasPartialCoverage = (lines: readonly string[]) =>
  lines.some((line) => line.startsWith(PARTIAL_COVERAGE));
