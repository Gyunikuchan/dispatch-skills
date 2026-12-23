import { FAILURE_CLASSES } from "../../lib/failure-class.ts";
import { hasText } from "../../lib/json.ts";
import { sumCost } from "../../lib/pricing.ts";
import type { Cost, Pricer } from "../../lib/pricing.ts";
import { costCoverage } from "./cost-coverage.ts";
import { defined } from "./defined.ts";
import type { InvocationFacts, RunFacts } from "./diagnostics-facts.ts";
import {
  midOf,
  phaseName,
  reviewSubjectKey,
} from "./diagnostics-heuristics.ts";
import type {
  CostValue,
  ReviewChurnRunValues,
  ReviewChurnValues,
} from "./diagnostics-types.ts";
import { DASH } from "./format.ts";
import {
  UNAVAILABLE_COUNT,
  costShareOf,
  costValueOf,
  countOf,
  sumCostValues,
} from "./report-values.ts";
import { measured, sum } from "./usage-math.ts";
import {
  costsOf,
  hasPartialCost,
  invocationUnits,
  priceUnitFor,
  runUnitsOf,
} from "./usage-units.ts";
import type { Unit } from "./usage-units.ts";

const failureCauses: ReadonlySet<string> = new Set(FAILURE_CLASSES);

const attemptCauseOf = (
  attempt: InvocationFacts,
  prior: InvocationFacts | undefined
) => {
  if (attempt.superseded === true) {
    return { cause: "superseded generation", rework: 1, extra: 0 };
  }

  if (
    prior !== undefined ||
    (attempt.targetSlot !== undefined && attempt.targetSlot !== "")
  ) {
    const outcome =
      prior?.outcome === "ok" ? prior.validationOutcome : prior?.outcome;

    const validation =
      prior?.validationOutcome !== undefined &&
      prior.validationOutcome !== "" &&
      prior.validationOutcome !== "ok";

    let cause = "unknown cause";

    if (outcome !== undefined && outcome !== "" && failureCauses.has(outcome)) {
      cause = outcome;
    } else if (validation) {
      cause = "validation";
    } else if (attempt.targetSlot !== undefined && attempt.targetSlot !== "") {
      cause = "reserve or fallback";
    }

    return { cause, rework: 0, extra: 1 };
  }

  if (attempt.nudge === true) {
    return { cause: "nudge", rework: 0, extra: 0 };
  }

  if (attempt.wrapUp === true) {
    return { cause: "wrap-up", rework: 0, extra: 0 };
  }

  return { cause: undefined, rework: 0, extra: 0 };
};

/** The review keys of a run with their round numbers, records and cap; the last recorded cap wins, as in H2, and round.json supplies it even when no findings.json exists. */
export const reviewRoundsOf = (run: RunFacts) => {
  const timing = run.roundTiming ?? [];
  const workload = run.roundWorkload ?? [];

  const keys = new Set([
    ...run.reviews.map((r) => r.phase ?? DASH),
    ...timing.map((t) => t.review),
    ...workload.map((w) => w.review),
  ]);

  return [...keys].map((key) => {
    const reviews = run.reviews.filter((r) => (r.phase ?? DASH) === key);
    const timed = timing.filter((t) => t.review === key);
    const worked = workload.filter((w) => w.review === key);

    const rounds = [
      ...new Set([...reviews, ...worked, ...timed].map((r) => r.round)),
    ].toSorted((a, b) => a - b);

    const cap = [...reviews, ...timed]
      .filter((r) => r.cap !== undefined)
      .toSorted((a, b) => a.round - b.round)
      .at(-1)?.cap;

    return { key, reviews, timed, worked, rounds, cap };
  });
};

/** One run's review churn: the rounds past the cap or with a fix-induced finding, priced from the round's host counters and its delegate launches. */
const churnOfRun = (
  run: RunFacts,
  runNumber: number,
  units: readonly Unit[],
  pricer: Pricer | undefined
): ReviewChurnRunValues => {
  const reviews = new Set<string>();
  const pastCapReviews = new Set<string>();
  const costs: Cost[] = [];
  const pastCapCosts: Cost[] = [];
  let partial = false;
  let rounds = 0;
  let pastCapRounds = 0;

  const launched = run.invocations.filter(
    (i) => i.surface === "cli" && i.launched
  );

  const unattributed = launched.filter(
    (i) =>
      reviewSubjectKey(i.phase) !== undefined && i.reviewRound === undefined
  );

  for (const {
    key,
    reviews: facts,
    worked,
    rounds: nums,
    cap,
  } of reviewRoundsOf(run)) {
    const label = reviewLabel(run, key);
    let churned = false;

    for (const round of nums) {
      const past = cap !== undefined && round > cap;

      if (
        !past &&
        (facts.find((r) => r.round === round)?.fixInduced ?? 0) === 0
      ) {
        continue;
      }

      churned = true;
      rounds += 1;
      reviews.add(label);

      const workload = worked.find((w) => w.round === round);
      const host = Object.entries(workload?.hostModels ?? {});

      const hostCosts = pricer
        ? host.map(([model, usage]) =>
            priceUnitFor(
              pricer,
              model,
              usage,
              workload?.hostReasoningInOutput,
              run.startedAt
            )
          )
        : [];

      const delegates = launched
        .filter((i) => i.phase === key && i.reviewRound === round)
        .flatMap((i) =>
          invocationUnits(
            { ...i, usage: measured(i) },
            "unattributed",
            i.phase,
            pricer,
            run.startedAt
          )
        );

      const roundCosts = [...hostCosts, ...costsOf(delegates)];

      partial ||=
        host.length === 0 ||
        hostCosts.some((c) => !c.priced) ||
        delegates.some(hasPartialCost);

      costs.push(...roundCosts);

      if (past) {
        pastCapRounds += 1;
        pastCapReviews.add(label);
        pastCapCosts.push(...roundCosts);
      }
    }

    partial ||= churned && unattributed.some((i) => i.phase === key);
  }

  const total = sumCost(costsOf(units));

  const asValue = (list: readonly Cost[], n: number): CostValue =>
    n === 0 && pricer ? { low: 0, high: 0 } : costValueOf(sumCost(list));

  const cost = asValue(costs, rounds);

  return {
    run: runNumber,
    reviews: [...reviews],
    rounds,
    cost,
    share: costShareOf(
      cost,
      total,
      partial || costCoverage([run], pricer, units).coverage.partial
    ),
    partial,
    pastCapReviews: [...pastCapReviews],
    pastCapRounds,
    pastCapCost: asValue(pastCapCosts, pastCapRounds),
    unattributedReviewLaunches: unattributed.length,
  };
};

export const recoveryOf = (runs: readonly RunFacts[], pricer?: Pricer) => {
  const groups = new Map<
    string,
    { units: Unit[]; count: number; driverMs: (number | undefined)[] }
  >();

  const wasteUnits: Unit[] = [];
  const failedDriverMs: (number | undefined)[] = [];
  let extraLaunches = 0;
  let reworkLaunches = 0;
  let nudges = 0;
  let wrapUps = 0;
  const writerRelaunches = sum(runs.map((run) => run.relaunches)) ?? null;

  for (const run of runs) {
    const previous = new Map<string, InvocationFacts>();

    for (const attempt of run.invocations) {
      if (attempt.surface !== "cli") {
        continue;
      }

      const slot = attempt.targetSlot ?? attempt.slot;

      const key = hasText(slot)
        ? `${attempt.subject ?? attempt.phase}|${slot}`
        : undefined;

      const prior = key === undefined ? undefined : previous.get(key);

      if (key !== undefined) {
        previous.set(key, attempt);
      }

      if (!attempt.launched) {
        continue;
      }

      if (attempt.nudge === true) {
        nudges += 1;
      }

      if (attempt.wrapUp === true) {
        wrapUps += 1;
      }

      const durationMs = Number.isFinite(attempt.durationMs)
        ? attempt.durationMs
        : undefined;

      if (attempt.outcome !== "ok") {
        failedDriverMs.push(durationMs);
      }

      const { cause, rework, extra } = attemptCauseOf(attempt, prior);

      reworkLaunches += rework;
      extraLaunches += extra;

      if (!hasText(cause)) {
        continue;
      }

      const units = invocationUnits(
        { ...attempt, usage: measured(attempt) },
        "unattributed",
        attempt.phase,
        pricer,
        run.startedAt
      );

      wasteUnits.push(...units);
      const group = groups.get(cause) ?? { units: [], count: 0, driverMs: [] };
      group.count += 1;
      group.driverMs.push(durationMs);
      group.units.push(...units);
      groups.set(cause, group);
    }
  }

  const byCause = Object.fromEntries(
    [...groups.entries()]
      .toSorted(([a], [b]) => a.localeCompare(b))
      .map(([cause, group]) => {
        const cost = sumCost(costsOf(group.units));

        const partial = group.units.some(hasPartialCost);

        return [
          cause,
          {
            count: group.count,
            cost: cost.priced
              ? { low: cost.low, high: cost.high, partial }
              : null,
          },
        ];
      })
  );

  let collectionCoverage: "partial" | "observed" | "unknown" = "unknown";

  if (runs.some((run) => (run.collection?.partial ?? 0) > 0)) {
    collectionCoverage = "partial";
  } else if (
    runs.some((run) =>
      run.invocations.some(
        (attempt) => attempt.surface === "cli" && attempt.launched
      )
    )
  ) {
    collectionCoverage = "observed";
  }

  const runUnits = runUnitsOf(runs, pricer);
  const allUnits = runUnits.flat();
  const totalCost = sumCost(costsOf(allUnits));
  const wasteSum = sumCost(costsOf(wasteUnits));
  const denomPartial = costCoverage(runs, pricer, allUnits).coverage.partial;

  const finishRecovery = () => {
    const wastePartial = wasteUnits.some(hasPartialCost) || denomPartial;

    const wasteCostOf = (collection: typeof collectionCoverage) => {
      if (collection === "unknown") {
        return null;
      }

      if (wasteUnits.length === 0) {
        return { low: 0, high: 0, partial: false };
      }

      return wasteSum.priced
        ? {
            low: wasteSum.low,
            high: wasteSum.high,
            partial: wasteUnits.some(hasPartialCost),
          }
        : null;
    };

    const wasteCost = wasteCostOf(collectionCoverage);

    const wasteShare =
      wasteCost && totalCost.priced && midOf(totalCost) > 0
        ? midOf(wasteCost) / midOf(totalCost)
        : null;

    const byRun = runs.flatMap((run, idx) => {
      const c = churnOfRun(run, idx + 1, defined(runUnits[idx]), pricer);

      return c.rounds > 0 || c.unattributedReviewLaunches > 0 ? [c] : [];
    });

    const churnRounds = byRun.reduce((n, c) => n + c.rounds, 0);
    const churnPartial = byRun.some((c) => c.partial);

    const churnCost =
      churnRounds === 0 && pricer
        ? ({ low: 0, high: 0 } satisfies CostValue)
        : sumCostValues(byRun.map((c) => c.cost));

    const reviewChurn: ReviewChurnValues = {
      rounds: churnRounds,
      cost: churnCost,
      share: costShareOf(churnCost, totalCost, churnPartial || denomPartial),
      partial: churnPartial,
      unattributedReviewLaunches: byRun.reduce(
        (n, c) => n + c.unattributedReviewLaunches,
        0
      ),
      byRun,
    };

    const unknown = collectionCoverage === "unknown";
    // No failed attempt is a measured zero; a failed attempt without a duration makes the time a lower bound.
    const failed = countOf([failedDriverMs.length]);

    const failedMs = countOf(
      failedDriverMs.length === 0 ? [0] : failedDriverMs
    );

    return {
      failedAttempts: unknown ? UNAVAILABLE_COUNT : failed,
      failedDriverMs: unknown ? UNAVAILABLE_COUNT : failedMs,
      causeDriverMs: Object.fromEntries(
        [...groups].map(([cause, group]) => [cause, countOf(group.driverMs)])
      ),
      reviewChurn,
      extraLaunches: collectionCoverage === "unknown" ? null : extraLaunches,
      reworkLaunches: collectionCoverage === "unknown" ? null : reworkLaunches,
      nudges: collectionCoverage === "unknown" ? null : nudges,
      wrapUps: collectionCoverage === "unknown" ? null : wrapUps,
      writerRelaunches,
      coverage: collectionCoverage,
      byCause,
      wasteCost,
      wasteShare,
      wastePartial,
    };
  };

  return finishRecovery();
};

/** The review name shared by the `Rounds past cap` bullet and the review-choice lines. */
export const reviewLabel = (run: RunFacts, key: string) =>
  reviewSubjectKey(key) ?? phaseName(run, key);
