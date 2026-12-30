import type { Pricer } from "../../lib/pricing.ts";
import type { CostCoverage } from "./cost-coverage.ts";
import type { RunFacts } from "./diagnostics-facts.ts";
import { DASH, num } from "./format.ts";
import { numberOf, plainText } from "./report-values.ts";
import type { CountValue, TextValue } from "./report-values.ts";
import { plural } from "./sanitize.ts";

const collectionCountsText = (
  collection: WarningFacts["provenance"]["collection"]
) =>
  `corrupt ${num(collection.corrupt)} · unreadable ${num(collection.unreadable)} · incomplete ${num(collection.incomplete)} · storage-failed ${num(collection.storageFailed)}`;

interface WarningFacts {
  runs: readonly RunFacts[];
  pricer: Pricer | undefined;
  cover: CostCoverage;
  reconcile: readonly {
    check: string;
    passed: boolean;
    values: readonly [number, number];
  }[];
  provenance: {
    hosts: readonly string[];
    retroState: TextValue;
    collection: {
      state: string;
      corrupt: number;
      unreadable: number;
      incomplete: number;
      storageFailed: number;
    };
  };
  summaryValues: { surchargedCalls: CountValue };
}

interface Warning {
  line: string;
  /** The Gaps line of the summary already states it in plain words. */
  detail?: true;
}

/** A lower bound where some usage does not tell. */
const surchargeLines = ({
  surchargedCalls: calls,
}: WarningFacts["summaryValues"]): Warning[] => {
  const count = numberOf(calls) ?? 0;

  return count > 0
    ? [
        {
          line: `- Cost warning: the cost is too low, ${calls.state === "lowerBound" ? "at least " : ""}${plural(count, "call")} priced at the standard rate (fast mode, US-only inference or paid web search)`,
        },
      ]
    : [];
};

export const warningsOf = ({
  runs,
  pricer,
  cover: { coverage, rateBasis, priced, unpriced },
  reconcile,
  provenance: { collection, retroState, hosts },
  summaryValues,
}: WarningFacts): Warning[] => {
  const overrides = rateBasis.originCounts.override;

  return [
    ...(pricer || (priced > 0 && unpriced === 0)
      ? []
      : [
          {
            line: "- Rate warning: rate table unavailable",
            detail: true as const,
          },
        ]),
    ...(overrides > 0
      ? [
          {
            line: `- Rate warning: ${plural(overrides, "override rate")} applied`,
          },
        ]
      : []),
    ...surchargeLines(summaryValues),
    ...(coverage.partial
      ? [
          {
            line: `- Coverage warning: partial (${coverage.reasons.join(", ")})`,
            detail: true as const,
          },
        ]
      : []),
    ...reconcile.flatMap((r) =>
      r.passed
        ? []
        : [
            {
              line: `- Coverage warning: reconcile ${r.check}: ${r.values[0]} != ${r.values[1]}`,
            },
          ]
    ),
    ...(runs.some((r) =>
      (r.hostUsages ?? []).some((host) => host.unavailable !== undefined)
    )
      ? [
          {
            line: `- Host warning: ${hosts.join(", ") || DASH}`,
            detail: true as const,
          },
        ]
      : []),
    ...(collection.state === "partial"
      ? [
          {
            line: `- Collection warning: partial · ${collectionCountsText(collection)}`,
          },
        ]
      : []),
    ...(runs.some((r) =>
      ["invalid", "malformed", "unreadable"].includes(r.retroState)
    )
      ? [{ line: `- Retro warning: ${plainText(retroState)}` }]
      : []),
  ];
};
