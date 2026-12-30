import { runPrefixOf } from "./agent-names.ts";
import {
  gapRolesOf,
  hostCoverageOf,
  hostRecordsOf,
  roleLowerBoundsOf,
} from "./cost-coverage.ts";
import { byCost } from "./cost-drivers.ts";
import { defined } from "./defined.ts";
import { costText, countText, table, timeText } from "./digest-cells.ts";
import { DASH } from "./format.ts";
import {
  NOT_APPLICABLE_COUNT,
  costValueOf,
  countCell,
  countOf,
  shareValueOf,
  tokenCountOf,
} from "./report-values.ts";
import { namedStage } from "./stages.ts";
import { computeShares, costBasisOf, usageCountsOf } from "./usage-units.ts";
import type { PricedRun, turnRowsOf } from "./usage-units.ts";

/** The follow-ups after delivery of one run. A row's cost and tokens come from the same usage units as its stages, so they are their sums. */
export const followUpRowsOf = (
  { run, units }: PricedRun,
  turnRows: ReturnType<typeof turnRowsOf>,
  runNumber: number
) => {
  const followUps = run.followUps ?? [];
  const records = hostRecordsOf(run);
  const gapRoles = gapRolesOf(run);

  const unitGroups = followUps.map((_, index) =>
    units.filter((u) => u.followUp === index + 1)
  );

  // The work before the first follow-up completes the cost of the run.
  const shares = computeShares(
    [...unitGroups, units.filter((u) => u.followUp === undefined)].map(
      costBasisOf
    )
  );

  return followUps.map(({ startMs, state, landedMs, waitedMs }, index) => {
    const ownUnits = defined(unitGroups[index]);
    const ownRows = turnRows.filter((r) => r.followUp === index + 1);
    const basis = costBasisOf(ownUnits);

    const stages = [...Map.groupBy(ownUnits, (u) => u.stage)]
      .map(([stage, rows]) => ({ stage, ...costBasisOf(rows) }))
      .toSorted(byCost);

    const lowerBound = Object.values(roleLowerBoundsOf(ownUnits, [run])).some(
      Boolean
    );

    const value = {
      run: runNumber,
      followUp: index + 1,
      state,
      cost: costValueOf(basis.cost),
      /** Of the cost of its run. */
      share: shareValueOf(shares[index] ?? null),
      tokens: tokenCountOf(basis),
      llmTurns: usageCountsOf(
        ownRows,
        gapRoles.filter((role) => ownRows.some((r) => r.role === role)).length
      ).llmTurns,
      userTurns: countOf(
        records.map((h) =>
          hostCoverageOf(h).userTurns === undefined
            ? undefined
            : (h?.userTurnsByFollowUp?.[index] ?? 0)
        )
      ),
      /** The time from its start to its commit without the waits; `notApplicable` for one that did not land, unavailable when the waits are not measured. */
      workedMs:
        landedMs === undefined
          ? NOT_APPLICABLE_COUNT
          : countCell(
              waitedMs === undefined ? undefined : landedMs - startMs - waitedMs
            ),
      /** Largest first; the stages that its cost and tokens split into. */
      stages: stages.map((s) => ({
        stage: namedStage(s.stage),
        cost: costValueOf(s.cost),
        tokens: tokenCountOf(s),
      })),
    };

    return { value, lowerBound };
  });
};

type FollowUpRowValues = ReturnType<typeof followUpRowsOf>[number]["value"];

export const followUpLines = (
  followUps: readonly FollowUpRowValues[],
  runCount: number
) =>
  table(followUps, [
    ["Follow-up", (f) => `${runPrefixOf(f.run, runCount)}${f.followUp}`],
    ["State", (f) => f.state],
    ["Cost", (f) => costText(f.cost)],
    ["Share", (f) => (f.share.state === "exact" ? `${f.share.value}%` : DASH)],
    ["Turns", (f) => countText(f.llmTurns)],
    [
      "Worked",
      ({ workedMs: span }) =>
        span.state === "notApplicable" ? "no commit" : timeText(span),
    ],
  ]);
