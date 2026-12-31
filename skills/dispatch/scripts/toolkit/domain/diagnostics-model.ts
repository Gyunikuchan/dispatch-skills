import { sumCost, sumCostIfAll } from "../../lib/cost.ts";
import type { Cost } from "../../lib/cost.ts";
import { hasText, sortedJson } from "../../lib/json.ts";
import type { OverridePricer, Pricer } from "../../lib/pricing.ts";
import { agentNameText, agentNamesOf } from "./agent-names.ts";
import { agentSpendsOf } from "./agent-spends.ts";
import {
  costCoverage,
  isLowerBound,
  roleLowerBoundsOf,
  coverageCountsOf,
  gapRolesOf,
  hasPartialCaptures,
  hostRecordsOf,
  hostCoverageOf,
} from "./cost-coverage.ts";
import {
  byCost,
  costDriversOf,
  rebuildContextOf,
  rebuildTotalOf,
  rebuildValuesOf,
} from "./cost-drivers.ts";
import { defined, opt } from "./defined.ts";
import { sanitizeFacts } from "./diagnostics-facts.ts";
import type { RunFacts } from "./diagnostics-facts.ts";
import { heuristics } from "./diagnostics-heuristics.ts";
import type { CostContext } from "./diagnostics-heuristics.ts";
import { DASH } from "./format.ts";
import { invocationRowsOf } from "./invocation-rows.ts";
import { measured } from "./launch-facts.ts";
import { recoveryOf } from "./recovery.ts";
import type { ComparisonValues } from "./report-comparison.ts";
import { contextSourcesOf } from "./report-context.ts";
import { deliveredOf } from "./report-delivery.ts";
import { findingValuesOf, printedFindingsOf } from "./report-findings.ts";
import { followUpRowsOf } from "./report-follow-ups.ts";
import { groundingOf } from "./report-grounding.ts";
import { accountingRowsOf, sectionsOf } from "./report-sections.ts";
import { slotRecoveryOf } from "./report-slot-recovery.ts";
import {
  NOT_APPLICABLE_COUNT,
  UNAVAILABLE_COUNT,
  costShareOf,
  costValueOf,
  countCell,
  countFrom,
  countOf,
  firstText,
  shareValueOf,
  textOf,
  unique,
  midOrNone,
  tokenCountOf,
} from "./report-values.ts";
import type { CostValue, CountValue } from "./report-values.ts";
import { verificationOf } from "./report-verification.ts";
import {
  ROLE_KEYS,
  ROLE_LABELS,
  TIERS,
  TIER_GAP_ROLES,
  TIER_LABELS,
  tierOf,
} from "./report-vocabulary.ts";
import { warningsOf } from "./report-warnings.ts";
import { workingTimeOf } from "./report-working-time.ts";
import {
  agentRowsOf,
  agentValuesOf,
  responseEvidence,
  responseTableRows,
} from "./response-rows.ts";
import {
  RETRO_REJECTIONS,
  groundingPhaseOf,
  retroObservations,
} from "./retro-notes.ts";
import type { RetroNotes } from "./retro-notes.ts";
import { STAGE_ORDER, isUnattributed, STAGE_NAMES } from "./stages.ts";
import type { HostStage } from "./stages.ts";
import { sum } from "./usage-math.ts";
import {
  cacheHitOf,
  computeShares,
  costBasisOf,
  costsOf,
  groupDispatchRole,
  roleLabelOf,
  turnRowsOf,
  unitGroupsOf,
  usageCountsOf,
  pricedRunsOf,
} from "./usage-units.ts";
import type { Unit, PricedRun } from "./usage-units.ts";

const spendRowsOf = <V extends object, L = never>(
  groups: readonly {
    cost: Cost;
    tokens: number;
    hasUsage: boolean;
    values: V;
    /** Kept beside `value`, which the report files hold. */
    lowerBound?: L;
  }[],
  isLast: (values: V) => boolean = () => false
) => {
  const ranked = groups.toSorted(
    (a, b) =>
      Number(isLast(a.values)) - Number(isLast(b.values)) || byCost(a, b)
  );

  const shares = computeShares(ranked);

  return ranked.map((g, i) => ({
    value: {
      share: shareValueOf(shares[i] ?? null),
      cost: costValueOf(g.cost),
      tokens: tokenCountOf(g),
      ...g.values,
    },
    lowerBound: g.lowerBound,
  }));
};

/** A lower bound when a span is one or a run has none beside a span. */
const captureSpanOf = (runs: readonly RunFacts[]): CountValue => {
  const spans = runs.flatMap((run) => run.captureSpan ?? []);

  if (spans.length === 0) {
    return UNAVAILABLE_COUNT;
  }

  // Only a session that takes follow-ups has idle time, and a report of several runs, a design with its increments, holds none.
  const duration =
    Math.max(...spans.map((span) => span.end)) -
    Math.min(...spans.map((span) => span.start)) -
    (sum(runs.map((run) => run.idleMs)) ?? 0);

  const open =
    runs.length - spans.length + spans.filter((span) => span.lowerBound).length;

  return countFrom(duration, open);
};

/** A shorter overlap carries no information. */
const SHOWN_OVERLAP_MS = 1000;

/** The stages that took the clock from `stage`, summed over the runs, the longest first. */
const overlapsOf = (runs: readonly RunFacts[], stage: HostStage) =>
  STAGE_ORDER.map((other) => ({
    stage: other,
    timeMs: runs.reduce(
      (total, run) => total + (run.stageOverlaps?.[stage]?.[other] ?? 0),
      0
    ),
  }))
    .filter(({ timeMs }) => timeMs >= SHOWN_OVERLAP_MS)
    .toSorted((a, b) => b.timeMs - a.timeMs);

/** The clock of a run with a lower-bound span stops early, so its stage times are lower bounds too. */
const stageTimeOf = (
  runs: readonly RunFacts[],
  stage: HostStage,
  overlapped: boolean
): CountValue => {
  // An overlapped stage that the clock never read has a measured 0 ms.
  if (
    !overlapped &&
    !runs.some((run) => run.stageTimes?.[stage] !== undefined)
  ) {
    return UNAVAILABLE_COUNT;
  }

  // A run whose clock never read the stage gives it 0 ms.
  const time = countOf(
    runs.map((run) => run.stageTimes && (run.stageTimes[stage] ?? 0))
  );

  const open = runs.filter((run) => run.captureSpan?.lowerBound).length;

  return time.state === "exact" && open > 0
    ? { state: "lowerBound", value: time.value, unmeasured: open }
    : time;
};

/** A measured run that never waited in the stage gives it 0 ms; no stage asks for the whole run. */
const userWaitOf = (runs: readonly RunFacts[], stage?: HostStage) =>
  countOf(
    runs.map(
      ({ userWaits }) =>
        userWaits &&
        (stage === undefined
          ? Object.values(userWaits).reduce((total, ms) => total + ms, 0)
          : (userWaits[stage] ?? 0))
    )
  );

const earliestStartOf = (runs: readonly RunFacts[]) =>
  runs
    .flatMap((run) =>
      hasText(run.startedAtInstant) ? [run.startedAtInstant] : []
    )
    .filter((instant) => Number.isFinite(Date.parse(instant)))
    .toSorted((a, b) => Date.parse(a) - Date.parse(b))[0];

const latestEndOf = (runs: readonly RunFacts[]) => {
  const ends = runs.flatMap(({ captureSpan }) => captureSpan?.end ?? []);

  return ends.length === 0
    ? undefined
    : new Date(Math.max(...ends)).toISOString();
};

/** What earlier reports are compared with: the verb and start that this report states; absent when it states either not. */
export const comparedRunOf = (runs: readonly RunFacts[]) => {
  const verb = runs.map((run) => run.verb).find(hasText);
  const startedAt = earliestStartOf(runs);

  return verb === undefined || startedAt === undefined
    ? undefined
    : { verb, startedAt };
};

const retroValuesOf = (retro: readonly (RetroNotes | undefined)[]) => {
  const collected = retro.filter((r) => r !== undefined);
  const rejections = collected.flatMap((r) => r.rejections);

  return {
    accepted: sum(collected.map((r) => r.values.length)) ?? 0,
    rejected: rejections.length,
    rejectedBy: Object.fromEntries(
      RETRO_REJECTIONS.flatMap((reason) => {
        const count = rejections.filter((r) => r.reason === reason).length;

        return count > 0 ? [[reason, count]] : [];
      })
    ),
  };
};

const accountingValuesOf = ({
  stage,
  role,
  agent,
  model,
  effort,
  depth,
  evidence: { tokens, lineage, actor, billing },
}: ReturnType<typeof accountingRowsOf>[number]) => ({
  stage,
  role,
  actor: textOf(agent),
  model: textOf(model),
  effort: textOf(effort ?? undefined),
  depth: countCell(depth),
  tokens,
  lineage,
  actorCoverage: actor,
  nanoAiu: countCell(billing.totalNanoAiu),
  multipliers: [...(billing.multipliers ?? [])],
  billingStatuses: [...(billing.statuses ?? [])],
  billingCoverage: billing.coverage,
});

const effectiveDayText = (days: readonly (string | null)[]) => {
  const labels = days.map((day) => day ?? "base-rate fallback");

  if (days.length > 8) {
    return `${days.length} rate days or base-rate fallbacks`;
  }

  return labels.join(", ") || undefined;
};

/** Each pair holds two numbers that independent sources must agree on. */
interface ReconcileInput {
  usageCountedOnce: number;
  /** Cents. */
  driverCents: readonly [number, number];
  yieldIssues: readonly [number, number];
  yieldUnresolved: number;
  roundsWithoutCritical: number;
  /** Stages whose host, subagent and delegate costs do not add up to the stage cost. */
  stagesSplitWrong: number;
  /** Runs whose stage times do not add up to their capture span. */
  runsTimedWrong: number;
}

const checkOf = (check: string, values: readonly [number, number]) => ({
  check,
  passed: values[0] === values[1],
  values,
});

/** `values` are the two numbers that a check compares, in the units its id names. */
const reconcileChecks = (input: ReconcileInput) => [
  checkOf("usage-counted-once", [input.usageCountedOnce, 0]),
  checkOf("drivers-sum", input.driverCents),
  checkOf("yield-total", input.yieldIssues),
  checkOf("yield-unresolved", [input.yieldUnresolved, 0]),
  checkOf("round-critical", [input.roundsWithoutCritical, 0]),
  checkOf("stage-split", [input.stagesSplitWrong, 0]),
  checkOf("stage-times", [input.runsTimedWrong, 0]),
];

const centsOf = (costs: readonly (Cost | CostValue)[]) =>
  Math.round(100 * costs.reduce((n, c) => n + (midOrNone(c) ?? 0), 0));

const groupCoverageOf = (units: readonly Unit[]) => {
  const delegates = units.filter((u) => u.role === "delegate");
  const launches = new Set(delegates.flatMap((u) => u.launch ?? []));

  return coverageCountsOf(
    units,
    units.length > 0 && delegates.length === units.length,
    launches.size > 0 ? [...launches] : undefined
  );
};

// oxlint-disable-next-line eslint/complexity -- the report values branch per role, stage, tier, coverage and provenance rule.
export const reportData = (
  input: readonly RunFacts[],
  pricer?: Pricer,
  comparison?: ComparisonValues,
  overridePricer?: OverridePricer
) => {
  const runs = input.map(sanitizeFacts);

  const retro = runs.map((run) =>
    run.observations === undefined
      ? undefined
      : retroObservations(run.observations)
  );

  const priced = pricedRunsOf(runs, pricer, overridePricer);
  const allUnits = priced.flatMap(({ units }) => units);
  const cover = costCoverage(priced, pricer);

  const turnRowsByRun = priced.map(({ run, units }) => turnRowsOf(run, units));

  const allTurnRows = turnRowsByRun.flat();
  const { rows: responses, noLabel } = responseEvidence(runs);
  const agentRows = agentRowsOf(responses, pricer, overridePricer);
  const recovery = recoveryOf(priced, pricer, cover, overridePricer);

  const agentNames = agentNamesOf(
    [
      ...priced.flatMap(({ units }, index) =>
        [...Map.groupBy(units, (u) => u.agent)].flatMap(([id, own]) =>
          id === undefined
            ? []
            : [{ run: index + 1, id, role: groupDispatchRole(own) }]
        )
      ),
      ...agentRows.map(({ run, id, dispatchRole }) => ({
        run,
        id,
        role: dispatchRole,
      })),
    ],
    runs.length
  );

  const costContextOf = (
    { units, total }: PricedRun,
    idx: number
  ): CostContext => {
    const pastCap = recovery.values.reviewChurn.byRun.find(
      (c) => c.run === idx + 1
    );

    const agents = agentRows.filter((a) => a.run === idx + 1);

    const agentOf = (own: readonly Unit[]) => {
      const labels = new Set(own.map((u) => u.agent));

      return labels.size === 1
        ? agents.find((a) => labels.has(a.id))?.id
        : undefined;
    };

    return {
      total,
      groups: unitGroupsOf(units)
        .filter((g) => g.role === "host" || g.role === "subagent")
        .map((g) => ({
          stage: g.stage,
          platform: g.platform,
          role: g.role,
          model: g.model,
          effort: g.effort,
          dispatchRole: groupDispatchRole(g.units),
          agent: agentOf(g.units),
          cost: sumCost(costsOf(g.units)),
        })),
      agents,
      nameOf: (id) => {
        const name =
          id === undefined ? undefined : agentNames({ run: idx + 1, id });

        return name && agentNameText(name);
      },
      ...rebuildContextOf(units),
      ...(pastCap && {
        pastCap: {
          reviews: pastCap.pastCapReviews,
          rounds: pastCap.pastCapRounds,
          cost: pastCap.pastCapCost,
        },
      }),
    };
  };

  const findings = printedFindingsOf(
    priced.flatMap((run, index) => [
      ...heuristics(
        run.run,
        index + 1,
        (i) =>
          sumCostIfAll(
            run.units.flatMap((u) => (u.launch === i ? [u.cost] : []))
          ),
        costContextOf(run, index)
      ),
      ...(retro[index]?.values ?? [])
        .filter((o) => groundingPhaseOf(o) === undefined)
        .map((o) => ({
          source: "retro",
          run: index + 1,
          id: o.id,
          category: o.category,
          component: o.component,
          ...opt("rule", o.rule),
          stake: { state: "unavailable" as const },
          evidence: o.evidence,
          impact: o.impact,
          proposedFix: o.proposedFix,
          sources: { state: "notRecorded" as const },
        })),
    ])
  );

  // A role gap of a run is one extra unmeasured unit of its role; a stage takes it only where the run has a turn row of that role.
  const gapUnits = runs.flatMap((run, idx) =>
    gapRolesOf(run).map((role) => ({ role, idx }))
  );

  const roleGapUnits = (role: string) =>
    gapUnits.filter((gap) => gap.role === role).length;

  const stageGapUnits = (stage: string) =>
    gapUnits.filter(({ role, idx }) =>
      defined(turnRowsByRun[idx]).some(
        (turnRow) => turnRow.stage === stage && turnRow.role === role
      )
    ).length;

  const { total, coverage: scope } = cover;
  const roleGap = (role: string) => roleGapUnits(role) > 0;

  const hostRecords = runs.flatMap(hostRecordsOf);

  const userTurnsTotal = countOf(
    hostRecords.map((h) => hostCoverageOf(h).userTurns)
  );

  const toolkitCalls = countOf([
    sum(runs.map((r) => r.collection.completed + r.collection.incomplete)),
  ]);

  const maxSubagentDepthVals = hostRecords.map((h) => h?.maxSubagentDepth);

  const roleGroups = ROLE_KEYS.map((role) => {
    const tRows = allTurnRows.filter((r) => r.role === role);
    const rUnits = allUnits.filter((u) => u.role === role);
    const meta = defined(cover.roles.find((r) => r.role === role));

    const rPartial = roleGap(role);

    return {
      ...meta.basis,
      lowerBound: isLowerBound(role, rUnits, runs),
      values: {
        cacheHit: cacheHitOf(rUnits, rPartial),
        userTurns: role === "host" ? userTurnsTotal : NOT_APPLICABLE_COUNT,
        ...usageCountsOf(tRows, roleGapUnits(role)),
        role,
        label: ROLE_LABELS[role],
        coverage: meta.counts,
      },
    };
  });

  const stageKeys = [
    ...new Set([
      ...STAGE_ORDER.filter(
        (s) =>
          allTurnRows.some((r) => r.stage === s) ||
          runs.some((run) => run.stageTimes?.[s] !== undefined) ||
          overlapsOf(runs, s).length > 0 ||
          runs.some(
            (run) =>
              run.hostUsages?.some(
                (h) => h.userTurnsByStage?.[s] !== undefined
              ) === true
          )
      ),
      ...allTurnRows.flatMap((r) =>
        STAGE_NAMES.includes(r.stage) ? [] : [r.stage]
      ),
    ]),
  ];

  const stageGroups = stageKeys.map((stage) => {
    const hostStage = STAGE_ORDER.find((candidate) => candidate === stage);
    const tRows = allTurnRows.filter((r) => r.stage === stage);
    const sUnits = allUnits.filter((u) => u.stage === stage);

    const userTurns =
      stage === DASH
        ? UNAVAILABLE_COUNT
        : countOf(
            hostRecords.map((h) =>
              hostCoverageOf(h).userTurns === undefined
                ? undefined
                : ((hostStage && h?.userTurnsByStage?.[hostStage]) ?? 0)
            )
          );

    const stPartial = sUnits.some((u) => roleGap(u.role));

    const overlaps = hostStage ? overlapsOf(runs, hostStage) : [];

    const timeMs = hostStage
      ? stageTimeOf(runs, hostStage, overlaps.length > 0)
      : UNAVAILABLE_COUNT;

    const elapsedMs: CountValue =
      "value" in timeMs
        ? {
            ...timeMs,
            value: overlaps.reduce(
              (ms, entry) => ms + entry.timeMs,
              timeMs.value
            ),
          }
        : timeMs;

    const coverage = groupCoverageOf(sUnits);

    const costOfRole = (role: string): CostValue => {
      const own = sUnits.filter((u) => u.role === role);

      // Without a gap, no unit means that none of the role ran.
      return pricer && own.length === 0 && !roleGap(role)
        ? { low: 0, high: 0 }
        : costValueOf(sumCost(costsOf(own)));
    };

    return {
      ...costBasisOf(sUnits),
      lowerBound: roleLowerBoundsOf(sUnits, runs),
      values: {
        cacheHit: cacheHitOf(sUnits, stPartial),
        userTurns,
        ...usageCountsOf(tRows, stageGapUnits(stage)),
        stage,
        /** Clock time in the stage; `unavailable` for work that has no clock time of its own. */
        timeMs,
        /** The stages that the clock read within this stage's intervals. */
        overlaps,
        /** `timeMs` plus the overlaps. */
        elapsedMs,
        /** The part of `timeMs` that waited for the user. */
        userWaitMs:
          timeMs.state === "unavailable"
            ? UNAVAILABLE_COUNT
            : userWaitOf(runs, hostStage),
        hostCost: costOfRole("host"),
        subagentCost: costOfRole("subagent"),
        delegateCost: costOfRole("delegate"),
        coverage,
      },
    };
  });

  const tierGroups = TIERS.flatMap((tier) => {
    const tRows = allTurnRows.filter((r) => tierOf(r) === tier);
    const tUnits = allUnits.filter((u) => tierOf(u) === tier);
    const gapRole = TIER_GAP_ROLES[tier];
    const tierGaps = gapRole === undefined ? 0 : roleGapUnits(gapRole);

    if (tRows.length === 0 && tUnits.length === 0 && tierGaps === 0) {
      return [];
    }

    const coverage = groupCoverageOf(tUnits);

    return [
      {
        ...costBasisOf(tUnits),
        values: {
          cacheHit: cacheHitOf(tUnits, tierGaps > 0),
          userTurns: tier === "host" ? userTurnsTotal : NOT_APPLICABLE_COUNT,
          ...usageCountsOf(tRows, tierGaps),
          tier,
          label: TIER_LABELS[tier],
          roles: [
            ...new Set([...tRows, ...tUnits].map(roleLabelOf)),
          ].toSorted(),
          coverage,
        },
      },
    ];
  });

  const followUps = priced.flatMap((run, index) =>
    followUpRowsOf(run, defined(turnRowsByRun[index]), index + 1)
  );

  const tiersShown = allTurnRows.some((r) => r.role !== "host")
    ? tierGroups
    : [];

  const ownUnits = allUnits.filter((u) => u.launch === undefined);
  const measuredUnits = ownUnits.filter((u) => u.rebuilds !== undefined);
  const rebuilt = rebuildTotalOf(measuredUnits);

  const rebuildsPartial =
    rebuilt !== undefined &&
    (measuredUnits.length < ownUnits.length ||
      gapUnits.length > 0 ||
      ownUnits.some(
        (u) => (u.rebuilds?.count ?? 0) > 0 && u.rebuildCost?.priced !== true
      ));

  const drivers = costDriversOf(allUnits, runs, agentNames);

  const surchargedCalls = countOf(
    runs.flatMap((run) => [
      ...(run.hostUsages ?? []).flatMap((h) =>
        h.rows.map((r) => r.surchargedCalls)
      ),
      ...run.invocations.flatMap((i) => {
        const usage = measured(i);

        return usage ? [usage.surchargedCalls] : [];
      }),
    ])
  );

  const summaryValues = {
    runs: runs.length,
    captureSpanMs: captureSpanOf(runs),
    /** The part of the run's time that it waited for the user. */
    userWaitMs: userWaitOf(runs),
    toolkitMs: countOf([
      sum(runs.flatMap((run) => run.phases.map((p) => p.wallMs))),
    ]),
    workingTime: workingTimeOf(runs),
    delivered: deliveredOf(runs, costValueOf(total)),
    verb: firstText(runs.map((run) => run.verb)),
    level: firstText(runs.map((run) => run.level)),
    cost: costValueOf(total),
    costPartial: total.priced && scope.partial,
    priced: cover.priced,
    unpriced: cover.unpriced,
    /** Calls billed above the standard rate, so the cost is too low. */
    surchargedCalls,
    /** The measured gaps behind `costPartial`, in plain words. */
    gaps: scope.gaps,
    comparison: comparison ?? { state: "unavailable" as const },
    cacheHit: cacheHitOf(allUnits, gapUnits.length > 0),
    /** Host and subagent cache rebuilds; `partial` when one of them is not measurable or a rebuild has no rate. */
    cacheRebuilds: {
      ...rebuildValuesOf(rebuilt),
      share: costShareOf(
        costValueOf(rebuilt?.cost),
        total,
        rebuildsPartial || scope.partial
      ),
      partial: rebuildsPartial,
    },
    userTurns: userTurnsTotal,
    ...usageCountsOf(allTurnRows, gapUnits.length),
    toolkitCalls,
    subagents: countOf(hostRecords.map((h) => h?.subagentCount)),
    maxSubagentDepth: countOf([
      maxSubagentDepthVals.length &&
      maxSubagentDepthVals.every((v) => v !== undefined)
        ? Math.max(...maxSubagentDepthVals)
        : undefined,
    ]),
    waste: {
      cost: recovery.values.wasteCost,
      costPartial: recovery.wasteCostPartial,
    },
  };

  const sections = sectionsOf(
    runs,
    responses,
    priced.map(({ units }) => units),
    pricer,
    overridePricer
  );

  const accountingRows = accountingRowsOf(runs);

  const hosts = [...new Set(runs.flatMap((run) => run.hosts ?? []))];
  const os = [...new Set(runs.map((run) => run.os))];

  const { rateBasis } = cover;

  let collectionState:
    | "complete for observed captures"
    | "partial"
    | "unknown" = "unknown";

  if (hasPartialCaptures(runs)) {
    collectionState = "partial";
  } else if (runs.some((r) => r.collection.completed > 0)) {
    collectionState = "complete for observed captures";
  }

  const collected = (key: keyof RunFacts["collection"]) =>
    sum(runs.map((r) => r.collection[key]));

  const reconcile = reconcileChecks({
    usageCountedOnce: sum(runs.map((run) => run.usageCountedOnce)) ?? 0,
    driverCents: [
      centsOf(drivers.map(({ value }) => value.cost)),
      centsOf([total]),
    ],
    yieldIssues: [
      sum(runs.map((run) => run.yieldIssues?.distinct)) ?? 0,
      sections.yieldTotal.unique,
    ],
    yieldUnresolved: sections.yieldTotal.unresolvedDuplicates,
    roundsWithoutCritical: sections.timing.filter(
      (slots) =>
        !slots.some(
          (slot) => slot.critical || slot.unmeasured.state === "value"
        )
    ).length,
    stagesSplitWrong: stageGroups.filter(
      (g) =>
        Math.abs(
          [
            g.values.hostCost,
            g.values.subagentCost,
            g.values.delegateCost,
          ].reduce((n, c) => n + (midOrNone(c) ?? 0), 0) -
            (midOrNone(g.cost) ?? 0)
        ) >= 0.005
    ).length,
    runsTimedWrong: runs.filter(
      ({ stageTimes, captureSpan, idleMs = 0 }) =>
        stageTimes !== undefined &&
        captureSpan !== undefined &&
        sum(Object.values(stageTimes)) !==
          captureSpan.end - captureSpan.start - idleMs
    ).length,
  });

  const builds = runs.flatMap((run) => run.provenance);

  const settings = runs.find((run) => run.settings)?.settings;

  const provenance = {
    /** Each distinct configuration snapshot. */
    config: [
      ...new Map(
        builds.flatMap(({ config }) =>
          config ? [[sortedJson(config), config] as const] : []
        )
      ).values(),
    ],
    settings: settings
      ? { state: "value" as const, ...settings }
      : { state: "unavailable" as const },
    version: textOf(
      [
        ...new Set(
          builds.flatMap((p) => (hasText(p.version) ? [p.version] : []))
        ),
      ].join(", ")
    ),
    build: textOf(
      [
        ...new Set(builds.flatMap((p) => (hasText(p.build) ? [p.build] : []))),
      ].join(", ")
    ),
    hosts,
    os,
    startedAt: textOf(earliestStartOf(runs)),
    /** Start plus capture span gives no end, because the span leaves out idle time. */
    endedAt: textOf(latestEndOf(runs)),
    rateBasis: {
      tableAsOf: textOf(rateBasis.tableAsOf ?? undefined),
      effectiveDay: textOf(effectiveDayText(rateBasis.effectiveDays)),
      originCounts: rateBasis.originCounts,
      matchCounts: rateBasis.matchCounts,
    },
    collection: {
      state: collectionState,
      corrupt: collected("corrupt") ?? 0,
      unreadable: collected("unreadable") ?? 0,
      incomplete: collected("incomplete") ?? 0,
      storageFailed: collected("storageFailed") ?? 0,
    },
    retroState: textOf(unique(runs.map((run) => run.retroState))),
    retro: retroValuesOf(retro),
  };

  return {
    runs,
    findings,
    cover,
    reconcile,
    provenance,
    responses,
    agentRows,
    noLabel,
    recovery,
    roleRows: spendRowsOf(roleGroups),
    stageRows: spendRowsOf(stageGroups, ({ stage }) => isUnattributed(stage)),
    followUps,
    summaryValues,
    drivers,
    agentSpends: agentSpendsOf(drivers),
    grounding: groundingOf(retro),
    sections,
    accountingRows,
    verification: verificationOf(runs),
    contextSources: contextSourcesOf(priced),
    contextEfficiency: responseTableRows(responses),
    reviewRecovery: slotRecoveryOf(runs),
    pricer,
    tierRows: spendRowsOf(tiersShown),
  };
};

export type ReportData = ReturnType<typeof reportData>;

/** The report that `renderDiagnostics` returns beside the text, with every row. Value cells never hold a bare `null`. */
export const reportModel = (data: ReportData) => {
  const { sections } = data;

  // NOTE: the key order is the diagnostics JSON key order; serializeDiagnostics spreads this object.
  return {
    /** Always `false`: an earlier build cut oversized reports, which readers still skip by it. */
    truncated: false,
    provenance: data.provenance,
    warnings: warningsOf(data).map(({ line }) => line),
    reconcile: data.reconcile,
    summary: data.summaryValues,
    reviewHealth: {
      ...sections.reviewHeader,
      roundRows: sections.rows.health,
      yields: sections.yieldEntries.map((y) => y.value),
      yieldTotal: sections.yieldTotal,
      pastCap: sections.pastCap,
      choices: sections.choices,
    },
    roles: data.roleRows.map((r) => r.value),
    tiers: data.tierRows.map((r) => r.value),
    stages: data.stageRows.map((r) => r.value),
    followUps: data.followUps.map((r) => r.value),
    costDrivers: data.drivers.map((r) => r.value),
    grounding: data.grounding,
    verification: data.verification,
    contextSources: data.contextSources,
    contextEfficiency: data.contextEfficiency,
    accounting: data.accountingRows.map(accountingValuesOf),
    reviewRecovery: data.reviewRecovery,
    tokensByPlatform: sections.rows.platform,
    tokensByStage: sections.rows.stage,
    phases: sections.rows.phase,
    recovery: data.recovery.values,
    roundTiming: sections.timing.flat(),
    roundWorkload: sections.workload,
    agents: {
      rows: data.agentRows.map(agentValuesOf),
      noLabel: data.noLabel,
      responseRows: sections.rows.responses,
    },
    findings: data.findings.flatMap((f) => f.causes.map(findingValuesOf)),
    invocations: invocationRowsOf(data.runs),
  };
};

export type ReportModel = ReturnType<typeof reportModel>;
