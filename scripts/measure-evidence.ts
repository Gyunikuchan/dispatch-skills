import type { Pricer } from "../skills/dispatch/scripts/lib/pricing.ts";
import type { ResponseCoverage } from "../skills/dispatch/scripts/lib/usage/rows.ts";
import type { RunFacts } from "../skills/dispatch/scripts/toolkit/domain/diagnostics-facts.ts";
import type {
  AgentRow,
  CountValue,
} from "../skills/dispatch/scripts/toolkit/domain/diagnostics-types.ts";
import { recoveryOf } from "../skills/dispatch/scripts/toolkit/domain/recovery.ts";
import {
  agentRowsOf,
  groupResponseRows,
  responseEvidence,
  responseTotals,
} from "../skills/dispatch/scripts/toolkit/domain/response-rows.ts";
import { roundSpanOf } from "../skills/dispatch/scripts/toolkit/domain/round-timing.ts";
import { sum } from "../skills/dispatch/scripts/toolkit/domain/usage-math.ts";

interface ResponseTotals {
  observed: number | null;
  matchedObserved: number | null;
  matchedUncachedInput: number | null;
  coverage: ResponseCoverage;
}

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
  recovery: ReturnType<typeof recoveryOf>;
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

/** The evidence of one run; its facts are sanitized. */
export const runEvidenceOf = (
  run: RunFacts,
  pricer: Pricer | undefined
): RunEvidence => {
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
    recovery: recoveryOf([run], pricer),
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
