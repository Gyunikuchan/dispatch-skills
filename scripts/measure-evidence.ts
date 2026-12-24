import type { CostRange } from "../skills/dispatch/scripts/lib/cost.ts";
import type { Pricer } from "../skills/dispatch/scripts/lib/pricing.ts";
import type { ResponseCoverage } from "../skills/dispatch/scripts/lib/usage/rows.ts";
import type { CostCoverage } from "../skills/dispatch/scripts/toolkit/domain/cost-coverage.ts";
import type { RunFacts } from "../skills/dispatch/scripts/toolkit/domain/diagnostics-facts.ts";
import type {
  AgentRow,
  CostValue,
  CountValue,
  RecoveryValues,
} from "../skills/dispatch/scripts/toolkit/domain/diagnostics-types.ts";
import { recoveryOf } from "../skills/dispatch/scripts/toolkit/domain/recovery.ts";
import { exactOf } from "../skills/dispatch/scripts/toolkit/domain/report-values.ts";
import {
  agentRowsOf,
  groupResponseRows,
  responseEvidence,
  responseTotals,
} from "../skills/dispatch/scripts/toolkit/domain/response-rows.ts";
import { roundSpanOf } from "../skills/dispatch/scripts/toolkit/domain/round-timing.ts";
import { sum } from "../skills/dispatch/scripts/toolkit/domain/usage-math.ts";
import type { PricedRun } from "../skills/dispatch/scripts/toolkit/domain/usage-units.ts";

interface ResponseTotals {
  observed: number | null;
  matchedObserved: number | null;
  matchedUncachedInput: number | null;
  coverage: ResponseCoverage;
}

type CostEvidence = (CostRange & { partial: boolean }) | null;

type RecoveryCount =
  | "extraLaunches"
  | "reworkLaunches"
  | "nudges"
  | "wrapUps"
  | "writerRelaunches";

type RecoveryEvidence = Pick<
  RecoveryValues,
  | "failedAttempts"
  | "failedDriverMs"
  | "reviewChurn"
  | "coverage"
  | "wastePartial"
> &
  Record<RecoveryCount, number | null> & {
    causeDriverMs: Record<string, CountValue>;
    byCause: Record<string, { count: number; cost: CostEvidence }>;
    wasteCost: CostEvidence;
    wasteShare: number | null;
  };

/** One side's `efficiency` block of comparison.json; the types here state that file's format. */
export interface RunEvidence {
  responseEvents: Omit<ResponseTotals, "matchedUncachedInput"> & {
    byStageRole: (ResponseTotals & {
      stage: string;
      role: string;
      basis: string;
      toolCalls: number | null;
      toolTurns: number | null;
      uncachedInputPerResponse: number | null;
      newInputPerResponse: number | null;
    })[];
  };
  matchedUncachedInput: number | null;
  /** Only events with paired input count. */
  uncachedInputPerResponse: number | null;
  agents: { rows: AgentRow[]; noLabel: CountValue };
  recovery: RecoveryEvidence;
  criticalPath: {
    review: string;
    round: number;
    elapsedMs: number | null;
    finishingSlot: string | null;
  }[];
  reviewOutcomes: {
    rounds: number;
    accepted: number | undefined;
    rejected: number | undefined;
    recurring: number | null;
  } | null;
}

const perResponse = (totals: ResponseTotals) =>
  totals.matchedObserved !== null &&
  totals.matchedObserved > 0 &&
  totals.matchedUncachedInput !== null
    ? totals.matchedUncachedInput / totals.matchedObserved
    : null;

const reviewOutcomesOf = (
  rounds: RunFacts["reviews"]
): RunEvidence["reviewOutcomes"] =>
  rounds.length === 0
    ? null
    : {
        rounds: rounds.length,
        accepted: sum(rounds.map((round) => round.accepted)),
        rejected: sum(rounds.map((round) => round.rejected)),
        recurring: rounds.every((round) => round.recurring !== undefined)
          ? (sum(rounds.map((round) => round.recurring)) ?? null)
          : null,
      };

const costEvidenceOf = (cost: CostValue, partial: boolean): CostEvidence =>
  "low" in cost ? { ...cost, partial } : null;

const exactOrNull = (value: CountValue) => exactOf(value) ?? null;

const recoveryEvidenceOf = ({
  values,
  wasteCostPartial,
}: ReturnType<typeof recoveryOf>): RecoveryEvidence => {
  const causes = Object.entries(values.byCause);

  return {
    failedAttempts: values.failedAttempts,
    failedDriverMs: values.failedDriverMs,
    causeDriverMs: Object.fromEntries(
      causes.map(([cause, { driverMs }]) => [cause, driverMs])
    ),
    reviewChurn: values.reviewChurn,
    extraLaunches: exactOrNull(values.extraLaunches),
    reworkLaunches: exactOrNull(values.reworkLaunches),
    nudges: exactOrNull(values.nudges),
    wrapUps: exactOrNull(values.wrapUps),
    writerRelaunches: exactOrNull(values.writerRelaunches),
    coverage: values.coverage,
    byCause: Object.fromEntries(
      causes.map(([cause, { count: launches, cost, partial }]) => [
        cause,
        { count: launches, cost: costEvidenceOf(cost, partial) },
      ])
    ),
    wasteCost: costEvidenceOf(values.wasteCost, wasteCostPartial),
    wasteShare:
      values.wasteShare.state === "exact" ? values.wasteShare.value : null,
    wastePartial: values.wastePartial,
  };
};

/** The evidence of one priced run; its facts are sanitized. */
export const runEvidenceOf = (
  priced: PricedRun,
  pricer: Pricer | undefined,
  cover: CostCoverage
): RunEvidence => {
  const { run } = priced;
  const { rows, noLabel } = responseEvidence([run]);
  const all = responseTotals(rows);

  return {
    responseEvents: {
      observed: all.observed,
      matchedObserved: all.matchedObserved,
      coverage: all.coverage,
      byStageRole: groupResponseRows(rows, false).map(
        ({ stage, role, basis, entries }) => {
          const { newInputPerResponse, ...totals } = responseTotals(entries);

          return {
            stage,
            role,
            basis,
            ...totals,
            uncachedInputPerResponse: perResponse(totals),
            newInputPerResponse,
          };
        }
      ),
    },
    matchedUncachedInput: all.matchedUncachedInput,
    uncachedInputPerResponse: perResponse(all),
    agents: { rows: agentRowsOf(rows, pricer), noLabel },
    recovery: recoveryEvidenceOf(recoveryOf([priced], pricer, cover)),
    criticalPath: (run.roundTiming ?? []).map((round) => {
      const { critical, wallMs, lowerBound } = roundSpanOf(round);
      const exact = critical !== undefined && !lowerBound;

      return {
        review: round.review,
        round: round.round,
        elapsedMs: exact ? (wallMs ?? null) : null,
        finishingSlot: exact ? critical.name : null,
      };
    }),
    reviewOutcomes: reviewOutcomesOf(run.reviews),
  };
};
