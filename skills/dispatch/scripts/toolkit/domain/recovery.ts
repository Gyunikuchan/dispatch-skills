import { FAILURE_CLASSES } from "../../lib/failure-class.ts";
import { hasText } from "../../lib/json.ts";
import { sumCost } from "../../lib/pricing.ts";
import type { Cost, Pricer } from "../../lib/pricing.ts";
import type { CostCoverage } from "./cost-coverage.ts";
import { costCoverage } from "./cost-coverage.ts";
import type { InvocationFacts, RunFacts } from "./diagnostics-facts.ts";
import { phaseName, reviewSubjectKey } from "./diagnostics-heuristics.ts";
import type {
  CostValue,
  ReviewChurnRunValues,
  ReviewChurnValues,
  CountValue,
  RecoveryValues,
} from "./diagnostics-types.ts";
import { DASH } from "./format.ts";
import {
  UNAVAILABLE_COUNT,
  costShareOf,
  costValueOf,
  countOf,
  sumCostValues,
  NOT_APPLICABLE_RATIO,
  countCell,
  midOf,
} from "./report-values.ts";
import { sum, isLaunchedCli } from "./usage-math.ts";
import { costsOf, hasPartialCost, priceUnitFor } from "./usage-units.ts";
import type { Unit, PricedRun } from "./usage-units.ts";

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

/** The review name shared by the `Rounds past cap` bullet and the review-choice lines. */
export const reviewLabel = (run: RunFacts, key: string) =>
  reviewSubjectKey(key) ?? phaseName(run, key);

/** One run's review churn: the rounds past the cap or with a fix-induced finding, priced from the round's host counters and its delegate launches. */
const churnOfRun = (
  priced: PricedRun,
  runNumber: number,
  pricer: Pricer | undefined
): ReviewChurnRunValues => {
  const { run, units, total } = priced;
  const reviews = new Set<string>();
  const pastCapReviews = new Set<string>();
  const costs: Cost[] = [];
  const pastCapCosts: Cost[] = [];
  let partial = false;
  let rounds = 0;
  let pastCapRounds = 0;

  const unattributed = run.invocations.filter(
    (i) =>
      isLaunchedCli(i) &&
      reviewSubjectKey(i.phase) !== undefined &&
      i.reviewRound === undefined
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

      const delegates = units.filter(
        ({ launch }) => launch?.phase === key && launch.reviewRound === round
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
      partial || costCoverage([priced], pricer).coverage.partial
    ),
    partial,
    pastCapReviews: [...pastCapReviews],
    pastCapRounds,
    pastCapCost: asValue(pastCapCosts, pastCapRounds),
    unattributedReviewLaunches: unattributed.length,
  };
};

const reviewChurnOf = (
  priced: readonly PricedRun[],
  pricer: Pricer | undefined,
  { total, coverage }: CostCoverage
): ReviewChurnValues => {
  const byRun = priced.flatMap((run, idx) => {
    const c = churnOfRun(run, idx + 1, pricer);

    return c.rounds > 0 || c.unattributedReviewLaunches > 0 ? [c] : [];
  });

  const rounds = byRun.reduce((n, c) => n + c.rounds, 0);
  const partial = byRun.some((c) => c.partial);

  const cost: CostValue =
    rounds === 0 && pricer
      ? { low: 0, high: 0 }
      : sumCostValues(byRun.map((c) => c.cost));

  return {
    rounds,
    cost,
    share: costShareOf(cost, total, partial || coverage.partial),
    partial,
    unattributedReviewLaunches: byRun.reduce(
      (n, c) => n + c.unattributedReviewLaunches,
      0
    ),
    byRun,
  };
};

const recoveryCoverageOf = (
  runs: readonly RunFacts[]
): RecoveryValues["coverage"] => {
  if (runs.some((run) => (run.collection?.partial ?? 0) > 0)) {
    return "partial";
  }

  return runs.some((run) => run.invocations.some(isLaunchedCli))
    ? "observed"
    : "unknown";
};

const driverMsOf = ({ durationMs }: InvocationFacts) =>
  Number.isFinite(durationMs) ? durationMs : undefined;

interface CauseGroup {
  units: Unit[];
  driverMs: (number | undefined)[];
}

/** The launches that repeat, replace or follow up another one, by cause, and what they cost; `wasteCostPartial` marks a waste cost that lacks a part. */
export const recoveryOf = (
  priced: readonly PricedRun[],
  pricer: Pricer | undefined,
  cover: CostCoverage
) => {
  const groups = new Map<string, CauseGroup>();
  let extraLaunches = 0;
  let reworkLaunches = 0;

  for (const { run, units } of priced) {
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

      const { cause, rework, extra } = attemptCauseOf(attempt, prior);

      reworkLaunches += rework;
      extraLaunches += extra;

      if (!hasText(cause)) {
        continue;
      }

      const group = groups.get(cause) ?? { units: [], driverMs: [] };
      group.driverMs.push(driverMsOf(attempt));
      group.units.push(...units.filter((u) => u.launch === attempt));
      groups.set(cause, group);
    }
  }

  const launched = priced.flatMap(({ run }) =>
    run.invocations.filter(isLaunchedCli)
  );

  const failedDriverMs = launched.flatMap((attempt) =>
    attempt.outcome === "ok" ? [] : [driverMsOf(attempt)]
  );

  const { total } = cover;
  const coverage = recoveryCoverageOf(priced.map(({ run }) => run));
  const wasteUnits = [...groups.values()].flatMap((group) => group.units);

  const unitsPartial = wasteUnits.some(hasPartialCost);
  const wastePartial = unitsPartial || cover.coverage.partial;

  const observed = (count: CountValue) =>
    coverage === "unknown" ? UNAVAILABLE_COUNT : count;

  const wasteCostOf = (): CostValue => {
    if (coverage === "unknown") {
      return { state: "unavailable" };
    }

    return wasteUnits.length === 0
      ? { low: 0, high: 0 }
      : costValueOf(sumCost(costsOf(wasteUnits)));
  };

  const wasteCost = wasteCostOf();

  const values: RecoveryValues = {
    coverage,
    extraLaunches: observed(countCell(extraLaunches)),
    reworkLaunches: observed(countCell(reworkLaunches)),
    nudges: observed(
      countCell(launched.filter((a) => a.nudge === true).length)
    ),
    wrapUps: observed(
      countCell(launched.filter((a) => a.wrapUp === true).length)
    ),
    writerRelaunches: countCell(sum(priced.map(({ run }) => run.relaunches))),
    failedAttempts: observed(countCell(failedDriverMs.length)),
    // NOTE: no failed attempt is a measured zero; a failed attempt without a duration makes the time a lower bound.
    failedDriverMs: observed(
      countOf(failedDriverMs.length === 0 ? [0] : failedDriverMs)
    ),
    wasteCost,
    // NOTE: a priced total of 0 makes the share a measured zero.
    wasteShare:
      "low" in wasteCost && total.priced && midOf(total) === 0
        ? NOT_APPLICABLE_RATIO
        : costShareOf(wasteCost, total, wastePartial),
    wastePartial,
    byCause: Object.fromEntries(
      [...groups]
        .toSorted(([a], [b]) => a.localeCompare(b))
        .map(([cause, { units, driverMs }]) => {
          const cost = sumCost(costsOf(units));

          return [
            cause,
            {
              count: driverMs.length,
              cost: costValueOf(cost),
              partial: cost.priced && units.some(hasPartialCost),
              driverMs: countOf(driverMs),
            },
          ];
        })
    ),
    reviewChurn: reviewChurnOf(priced, pricer, cover),
  };

  return { values, wasteCostPartial: "low" in wasteCost && unitsPartial };
};
