import { hasText } from "../../lib/json.ts";
import { sumCost } from "../../lib/pricing.ts";
import type { Cost, Pricer } from "../../lib/pricing.ts";
import { MAX_RESPONSE_AGENTS, STAGE_ORDER } from "../../lib/usage/rows.ts";
import {
  costCoverage,
  gapRolesOf,
  hasCompleteUser,
  hostRecordsOf,
} from "./cost-coverage.ts";
import {
  costDriversOf,
  rebuildContextOf,
  rebuildTotalOf,
  rebuildValuesOf,
} from "./cost-drivers.ts";
import { defined } from "./defined.ts";
import { sanitizeFacts } from "./diagnostics-facts.ts";
import type { RunFacts } from "./diagnostics-facts.ts";
import { retroObservations } from "./diagnostics-gates.ts";
import { heuristics, midOf } from "./diagnostics-heuristics.ts";
import type { CostContext } from "./diagnostics-heuristics.ts";
import { LIST_CAPS } from "./diagnostics-types.ts";
import type {
  CollectionHealthValues,
  CostValue,
  CountValue,
  ProvenanceValues,
  RatioValue,
  ReconcileId,
  ReconcileValues,
  RecoveryValues,
  ReportModel,
  RoleCoverageValues,
  SummaryValues,
  TurnRowValues,
} from "./diagnostics-types.ts";
import type { NA } from "./format.ts";
import { DASH, num } from "./format.ts";
import { invocationRowsOf } from "./invocation-rows.ts";
import { recoveryOf } from "./recovery.ts";
import {
  findingValuesOf,
  isGrounding,
  printedFindingsOf,
  printedSourcesOf,
} from "./report-findings.ts";
import { FOLD_ORDER, copilotRowsOf, sectionsOf } from "./report-sections.ts";
import type { Fold, FoldTable } from "./report-sections.ts";
import {
  NOT_APPLICABLE_COUNT,
  NOT_APPLICABLE_RATIO,
  UNAVAILABLE_COUNT,
  UNAVAILABLE_RATIO,
  UNAVAILABLE_TEXT,
  capList,
  cappedText,
  costShareOf,
  costValueOf,
  countOf,
  firstText,
  shareValueOf,
  textOf,
  unique,
} from "./report-values.ts";
import {
  ROLE_KEYS,
  ROLE_LABELS,
  STAGE_NAMES,
  TIERS,
  TIER_GAP_ROLES,
  TIER_LABELS,
  sourcesOf,
  tierOf,
} from "./report-vocabulary.ts";
import {
  agentResponseValuesOf,
  agentRowsOf,
  agentValuesOf,
  responseEvidence,
} from "./response-rows.ts";
import { timingSlotsOf } from "./round-timing.ts";
import { plural } from "./sanitize.ts";
import { billedTokens, sum } from "./usage-math.ts";
import {
  agentOf,
  cacheHitOf,
  computeShares,
  costsOf,
  groupDispatchRole,
  pricedCostOf,
  runUnitsOf,
  turnRowsOf,
  unitGroupsOf,
  usageCountsOf,
} from "./usage-units.ts";
import type { Unit } from "./usage-units.ts";

/** The values of a Role, Tier or Stage row; each field is the value its cell formats. */
const turnValuesOf = (
  g: {
    cost: Cost | undefined;
    tokens: number;
    hasUsage: boolean;
    cacheHit: RatioValue;
    userTurns: CountValue;
    llmTurns: CountValue;
    toolCalls: CountValue;
    toolTurns: CountValue;
  },
  share: number | typeof NA | null
): TurnRowValues => ({
  share: shareValueOf(share),
  cost: costValueOf(g.cost),
  tokens: g.hasUsage
    ? { state: "exact", value: g.tokens }
    : { state: "unavailable" },
  cacheHit: g.cacheHit,
  userTurns: g.userTurns,
  llmTurns: g.llmTurns,
  toolCalls: g.toolCalls,
  toolTurns: g.toolTurns,
});

/** The hosts a run names: its `hosts` list, else its single non-empty `host`. */
const hostsOf = (run: RunFacts) =>
  run.hosts && run.hosts.length > 0
    ? run.hosts
    : [run.host ?? ""].filter(Boolean);

/** Earliest span start to latest span end, never summed; a lower bound when a span is one or a run has none beside a span. */
const captureSpanOf = (runs: readonly RunFacts[]): CountValue => {
  const spans = runs.flatMap((run) => run.captureSpan ?? []);

  if (spans.length === 0) {
    return UNAVAILABLE_COUNT;
  }

  const duration =
    Math.max(...spans.map((span) => span.end)) -
    Math.min(...spans.map((span) => span.start));

  const open =
    runs.length - spans.length + spans.filter((span) => span.lowerBound).length;

  return open > 0
    ? { state: "lowerBound", value: duration, unmeasured: open }
    : { state: "exact", value: duration };
};

/** The `UTC day` of the rate basis: its days, `<n> rate days or base-rate fallbacks` past 8, or `undefined` with none. */
export const effectiveDayText = (days: readonly (string | null)[]) => {
  const labels = days.map((day) => day ?? "base-rate fallback");

  if (days.length > 8) {
    return `${days.length} rate days or base-rate fallbacks`;
  }

  return labels.join(", ") || undefined;
};

/** What the five reconciliation checks compare; each `expected` pair holds two numbers that independent sources must agree on. */
export interface ReconcileInput {
  usageCountedOnce: number;
  /** Cents: the printed driver rows plus the remainder, and the run's priced total. */
  driverCents: readonly [number, number];
  /** The distinct issues the findings files hold, and the Total Unique the yield rows build. */
  yieldIssues: readonly [number, number];
  yieldUnresolved: number;
  roundsWithoutCritical: number;
}

const checkOf = (
  check: ReconcileId,
  values: readonly [number, number]
): ReconcileValues => ({
  check,
  passed: values[0] === values[1],
  values: [values[0], values[1]],
});

/** The reconciliation identities: a usage row counted in one run, drivers that sum to the total, a yield Total that matches the findings files, no unresolved duplicate, and a critical slot or reason in every round. */
export const reconcileChecks = (input: ReconcileInput): ReconcileValues[] => [
  checkOf("usage-counted-once", [input.usageCountedOnce, 0]),
  checkOf("drivers-sum", input.driverCents),
  checkOf("yield-total", input.yieldIssues),
  checkOf("yield-unresolved", [input.yieldUnresolved, 0]),
  checkOf("round-critical", [input.roundsWithoutCritical, 0]),
];

const centsOf = (costs: readonly Cost[]) =>
  Math.round(100 * costs.reduce((n, c) => n + (c.priced ? midOf(c) : 0), 0));

/** Every value of the report before compaction, from each run's sanitized facts. */
// oxlint-disable-next-line eslint/complexity -- the report values branch per role, stage, tier, coverage and provenance rule.
export const reportData = (input: readonly RunFacts[], pricer?: Pricer) => {
  const runs = input.map(sanitizeFacts);

  const retro = runs.map((run) =>
    run.observations === undefined
      ? undefined
      : retroObservations(run.observations)
  );

  const grounding = runs.flatMap((_, index) =>
    (retro[index]?.values ?? [])
      .filter(isGrounding)
      .map((o) => ({ ...o, run: index + 1 }))
  );

  const runUnits = runUnitsOf(runs, pricer);
  const allUnits = runUnits.flat();

  const turnRowsByRun = runs.map((run, idx) =>
    turnRowsOf(run, defined(runUnits[idx]))
  );

  const allTurnRows = turnRowsByRun.flat();
  const { rows: responses, noLabel } = responseEvidence(runs);
  const agentRows = agentRowsOf(responses, pricer);
  const recovery = recoveryOf(runs, pricer);

  // A run's findings weigh its own host and subagent groups, agents and past-cap review churn against its own priced cost.
  const costContextOf = (idx: number): CostContext => {
    const units = defined(runUnits[idx]);
    const pastCap = recovery.reviewChurn.byRun.find((c) => c.run === idx + 1);

    return {
      total: sumCost(costsOf(units)),
      groups: unitGroupsOf(units)
        .filter((g) => g.role === "host" || g.role === "subagent")
        .map((g) => ({
          stage: g.stage,
          platform: g.platform,
          role: g.role,
          model: g.model,
          effort: g.effort,
          dispatchRole: groupDispatchRole(g.units),
          ...agentOf(g.units),
          cost: sumCost(costsOf(g.units)),
        })),
      agents: agentRows.filter((a) => a.run === idx + 1),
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
    runs.flatMap((run, index) => [
      ...heuristics(
        run,
        index + 1,
        pricer && ((i) => pricedCostOf(run, i, pricer)),
        costContextOf(index)
      ),
      ...(retro[index]?.values ?? [])
        .filter((o) => !isGrounding(o))
        .map((o) => ({
          source: "retro",
          run: index + 1,
          id: o.id,
          category: o.category,
          component: o.component,
          stake: { state: "unavailable" as const },
          evidence: o.evidence,
          impact: o.impact,
          proposedFix: o.proposedFix,
          sources: { state: "notRecorded" as const },
        })),
    ])
  );

  // A role gap of a run is one extra unmeasured unit of its role; a stage takes it only where the run has a turn row of that role.
  const summaryGapUnits = runs.reduce(
    (n, run) => n + gapRolesOf(run).length,
    0
  );

  const roleGapUnits = (role: string) =>
    runs.reduce(
      (n, run) => n + gapRolesOf(run).filter((gap) => gap === role).length,
      0
    );

  const stageGapUnits = (stage: string) =>
    runs.reduce(
      (n, run, idx) =>
        n +
        gapRolesOf(run).filter((role) =>
          defined(turnRowsByRun[idx]).some(
            (turnRow) => turnRow.stage === stage && turnRow.role === role
          )
        ).length,
      0
    );

  const cover = costCoverage(runs, pricer, allUnits);
  const { total, coverage: scope } = cover;
  const hosts = [...new Set(runs.flatMap(hostsOf))];
  const anyHostGap = runs.some((run) => gapRolesOf(run).includes("host"));

  const anySubagentGap = runs.some((run) =>
    gapRolesOf(run).includes("subagent")
  );

  const hostTurnsComplete = !anyHostGap && !anySubagentGap;

  const roleGap = (role: string) =>
    (role === "host" && anyHostGap) || (role === "subagent" && anySubagentGap);

  const hostRecords = runs.flatMap(hostRecordsOf);

  const userTurnsTotal = countOf(
    hostRecords.map((h) => (hasCompleteUser(h) ? h?.userTurns : undefined))
  );

  const allHaveCollection = runs.every(
    (r) =>
      r.collection?.completed !== undefined &&
      r.collection?.incomplete !== undefined
  );

  const workloadCalls = runs
    .flatMap((r) => r.roundWorkload ?? [])
    .flatMap((w) => (w.calls ? [w.calls.total] : []));

  // The collection record counts the toolkit calls when every run has one; otherwise the review window does.
  const toolkitCalls = countOf(
    allHaveCollection
      ? [
          sum(
            runs.map(
              (r) =>
                (r.collection?.completed ?? 0) + (r.collection?.incomplete ?? 0)
            )
          ),
        ]
      : [workloadCalls.length > 0 ? sum(workloadCalls) : undefined]
  );

  const maxSubagentDepthVals = hostRecords.map((h) => h?.maxSubagentDepth);

  // A priced total of 0 makes the waste share a measured zero; no waste cost or no priced total leaves no share.
  const zeroWasteShare = Boolean(
    recovery.wasteCost && total.priced && midOf(total) === 0
  );

  const noShareRatio = zeroWasteShare
    ? NOT_APPLICABLE_RATIO
    : UNAVAILABLE_RATIO;

  // Role table (reconciles Summary & Stage via allTurnRows)
  const roleGroups = ROLE_KEYS.map((role) => {
    const tRows = allTurnRows.filter((r) => r.role === role);
    const rUnits = allUnits.filter((u) => u.role === role);
    const meta = defined(cover.roles.find((r) => r.role === role));

    const rPartial = roleGap(role);

    return {
      role,
      label: ROLE_LABELS[role],
      cost: meta.cost,
      tokens: meta.tokens ?? 0,
      hasUsage: meta.tokens !== null,
      cacheHit: cacheHitOf(rUnits, rPartial),
      userTurns: role === "host" ? userTurnsTotal : NOT_APPLICABLE_COUNT,
      ...usageCountsOf(tRows, roleGapUnits(role)),
      gaps: meta.gaps,
      counts: meta.counts,
      limited: tRows.some((r) => r.limited === true),
    };
  });

  // A Stage or Tier row's Coverage cell: counts and delegate reasons from its own units, gaps from `gapRoles`.
  const groupCoverageOf = (
    units: readonly Unit[],
    gapRoles: readonly string[]
  ) => {
    const observed = units.filter((u) => u.usage);
    const delegates = units.filter((u) => u.role === "delegate");

    return {
      counts: {
        usageGroups:
          delegates.length === units.length && units.length > 0
            ? NOT_APPLICABLE_COUNT
            : {
                state: "exact" as const,
                value: observed.filter((u) => u.role !== "delegate").length,
              },
        unpricedUnits: observed.filter(
          (u) => u.cost !== undefined && !u.cost.priced
        ).length,
        sources:
          delegates.length > 0
            ? sourcesOf(delegates)
            : { state: "notApplicable" as const },
      } satisfies RoleCoverageValues,
      gaps: new Set(
        cover.roles.flatMap((r) =>
          gapRoles.includes(r.role) ? [...r.gaps] : []
        )
      ),
      reasons: [
        ...new Set(delegates.flatMap((u) => u.coverage ?? [])),
      ].toSorted(),
    };
  };

  // Stage table (reconciles Summary & Role via allTurnRows)
  const stageKeys = [
    ...new Set([
      ...STAGE_ORDER.filter(
        (s) =>
          allTurnRows.some((r) => r.stage === s) ||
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
    const obs = tRows.filter((r) => r.usage);

    const tokens = obs.reduce(
      (n, r) => n + billedTokens(defined(r.usage), r.reasoningInOutput),
      0
    );

    const userTurns =
      stage === DASH
        ? UNAVAILABLE_COUNT
        : countOf(
            hostRecords.map((h) =>
              hasCompleteUser(h)
                ? ((hostStage && h?.userTurnsByStage?.[hostStage]) ?? 0)
                : undefined
            )
          );

    const stPartial = sUnits.some((u) => roleGap(u.role));

    return {
      stage,
      ...groupCoverageOf(
        sUnits,
        ["host", "subagent"].filter((role) =>
          sUnits.some((u) => u.role === role)
        )
      ),
      cost: sumCost(costsOf(tRows)),
      tokens,
      hasUsage: obs.length > 0,
      cacheHit: cacheHitOf(sUnits, stPartial),
      userTurns,
      ...usageCountsOf(tRows, stageGapUnits(stage)),
      limited: tRows.some((r) => r.limited === true),
    };
  });

  // Tier table: the Role table's rows regrouped by routing tier, so each column sums to the Role table's. A host gap belongs to the host tier and a subagent gap to the unknown tier.
  const tierGroups = TIERS.flatMap((tier) => {
    const tRows = allTurnRows.filter((r) => tierOf(r) === tier);
    const tUnits = allUnits.filter((u) => tierOf(u) === tier);
    const gapRole = TIER_GAP_ROLES[tier];
    const gapUnits = gapRole === undefined ? 0 : roleGapUnits(gapRole);

    if (tRows.length === 0 && tUnits.length === 0 && gapUnits === 0) {
      return [];
    }

    const observed = tUnits.filter((u) => u.usage);

    const tokens = observed.reduce(
      (n, u) => n + billedTokens(defined(u.usage), u.reasoningInOutput),
      0
    );

    return [
      {
        tier,
        label: TIER_LABELS[tier],
        ...groupCoverageOf(tUnits, gapRole === undefined ? [] : [gapRole]),
        userTurns: tier === "host" ? userTurnsTotal : NOT_APPLICABLE_COUNT,
        roles: [
          ...new Set(
            [...tRows, ...tUnits].map((r) =>
              r.role === "host" ? "host" : (r.dispatchRole ?? "unknown")
            )
          ),
        ].toSorted(),
        cost: sumCost(costsOf(tUnits)),
        tokens,
        hasUsage: observed.length > 0,
        cacheHit: cacheHitOf(tUnits, gapUnits > 0),
        ...usageCountsOf(tRows, gapUnits),
        limited: tRows.some((r) => r.limited === true),
      },
    ];
  });

  // The tier table prints only beside subagents or delegates.
  const tiersShown = allTurnRows.some((r) => r.role !== "host")
    ? tierGroups
    : [];

  const wasteCost: CostValue = recovery.wasteCost
    ? { low: recovery.wasteCost.low, high: recovery.wasteCost.high }
    : { state: "unavailable" };

  const wasteShare: RatioValue =
    recovery.wasteShare === null
      ? noShareRatio
      : {
          state: "exact",
          value: recovery.wasteShare,
          partial: recovery.wastePartial,
        };

  const ownUnits = allUnits.filter((u) => u.launch === undefined);
  const measuredUnits = ownUnits.filter((u) => u.rebuilds !== undefined);
  const rebuilt = rebuildTotalOf(measuredUnits);

  const rebuildsPartial =
    rebuilt !== undefined &&
    (measuredUnits.length < ownUnits.length ||
      summaryGapUnits > 0 ||
      ownUnits.some(
        (u) => (u.rebuilds?.count ?? 0) > 0 && u.rebuildCost?.priced !== true
      ));

  // The Summary numbers: each bullet prints from these values, and the JSON `summary` holds the same ones.
  const summaryValues: SummaryValues = {
    runs: runs.length,
    captureSpanMs: captureSpanOf(runs),
    toolkitMs: countOf([
      sum(runs.flatMap((run) => run.phases.map((p) => p.wallMs))),
    ]),
    verb: firstText(runs.map((run) => run.verb)),
    level: firstText(runs.map((run) => run.level)),
    cost: costValueOf(total),
    costPartial: total.priced && scope.partial,
    priced: cover.priced,
    unpriced: cover.unpriced,
    cacheHit: cacheHitOf(allUnits, !hostTurnsComplete),
    limited: allTurnRows.some((r) => r.limited === true),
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
    ...usageCountsOf(allTurnRows, summaryGapUnits),
    toolkitCalls,
    subagents: countOf(hostRecords.map((h) => h?.subagentCount)),
    maxSubagentDepth: countOf([
      maxSubagentDepthVals.length &&
      maxSubagentDepthVals.every((v) => v !== undefined)
        ? Math.max(...maxSubagentDepthVals)
        : undefined,
    ]),
    waste: {
      cost: wasteCost,
      costPartial: recovery.wasteCost?.partial === true,
      share: wasteShare,
      sharePartial: recovery.wastePartial,
    },
    recovery: {
      extraLaunches: countOf([recovery.extraLaunches ?? undefined]),
      supersededLaunches: countOf([recovery.reworkLaunches ?? undefined]),
      nudges: countOf([recovery.nudges ?? undefined]),
      wrapUps: countOf([recovery.wrapUps ?? undefined]),
      writerRelaunches: countOf([recovery.writerRelaunches ?? undefined]),
    },
  };

  const recoveryValues: RecoveryValues = {
    coverage: recovery.coverage,
    extraLaunches: summaryValues.recovery.extraLaunches,
    reworkLaunches: summaryValues.recovery.supersededLaunches,
    nudges: summaryValues.recovery.nudges,
    wrapUps: summaryValues.recovery.wrapUps,
    writerRelaunches: summaryValues.recovery.writerRelaunches,
    failedAttempts: recovery.failedAttempts,
    failedDriverMs: recovery.failedDriverMs,
    wasteCost,
    wasteShare,
    wastePartial: recovery.wastePartial,
    byCause: Object.fromEntries(
      Object.entries(recovery.byCause).map(([cause, { count, cost }]) => [
        cause,
        {
          count,
          cost: cost
            ? { low: cost.low, high: cost.high }
            : { state: "unavailable" },
          partial: cost?.partial === true,
          driverMs: recovery.causeDriverMs[cause] ?? UNAVAILABLE_COUNT,
        },
      ])
    ),
    reviewChurn: recovery.reviewChurn,
  };

  const sections = sectionsOf(runs, responses, grounding, runUnits, pricer);
  const drivers = costDriversOf(allUnits);
  const copilotRows = copilotRowsOf(runs);
  const hostCut = capList(hosts, LIST_CAPS.hosts);

  const osCut = capList(
    [...new Set(runs.map((run) => run.os ?? DASH))],
    LIST_CAPS.osValues
  );

  const hostsText = cappedText(hostCut);
  const { rateBasis } = cover;

  const collectionPartial = runs.some((r) =>
    Object.entries(r.collection ?? {}).some(
      ([key, n]) => key !== "completed" && n > 0
    )
  );

  let collectionState: CollectionHealthValues["state"] = "unknown";

  if (collectionPartial) {
    collectionState = "partial";
  } else if (runs.some((r) => (r.collection?.completed ?? 0) > 0)) {
    collectionState = "complete for observed captures";
  }

  const collected = (key: keyof NonNullable<RunFacts["collection"]>) =>
    sum(runs.map((r) => r.collection?.[key]));

  const collectionCounts = `corrupt ${num(collected("corrupt"))} · unreadable ${num(collected("unreadable"))} · incomplete ${num(collected("incomplete"))} · storage-failed ${num(collected("storageFailed"))}`;

  const retroStates = unique(
    runs.map((run, index) => run.retroState ?? retro[index]?.state ?? "missing")
  );

  const reconcile = reconcileChecks({
    usageCountedOnce: sum(runs.map((run) => run.usageCountedOnce)) ?? 0,
    driverCents: [
      centsOf((drivers?.display ?? []).map((g) => g.cost)),
      centsOf([total]),
    ],
    yieldIssues: [
      sum(runs.map((run) => run.yieldIssues?.distinct)) ?? 0,
      sections.yieldTotal.unique,
    ],
    yieldUnresolved: sections.yieldTotal.unresolvedDuplicates,
    roundsWithoutCritical: sections.timing.filter((round) => {
      const slots = timingSlotsOf(round);

      return !slots.some(
        (slot) => slot.critical || slot.unmeasured !== undefined
      );
    }).length,
  });

  // The warning lines print as bullets; the Markdown and the JSON share them.
  const warnings = [
    ...(pricer ? [] : ["- Rate warning: rate table unavailable"]),
    ...(rateBasis.originCounts.override > 0
      ? [
          `- Rate warning: ${plural(rateBasis.originCounts.override, "override rate")} applied`,
        ]
      : []),
    ...(scope.partial
      ? [`- Coverage warning: partial (${scope.reasons.join(", ")})`]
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
      ? [`- Host warning: ${hostsText}`]
      : []),
    ...(collectionPartial
      ? [`- Collection warning: partial · ${collectionCounts}`]
      : []),
    ...(runs.some((r, i) =>
      ["invalid", "malformed", "unreadable"].includes(
        r.retroState ?? retro[i]?.state ?? ""
      )
    )
      ? [`- Retro warning: ${retroStates}`]
      : []),
  ];

  const builds = runs.flatMap(
    (run): { version?: string | undefined; build?: string | undefined }[] =>
      run.provenance ?? [{}]
  );

  const [startedAt] = runs
    .flatMap((run) =>
      hasText(run.startedAtInstant) ? [run.startedAtInstant] : []
    )
    .filter((instant) => Number.isFinite(Date.parse(instant)))
    .toSorted((a, b) => Date.parse(a) - Date.parse(b));

  const dayText = effectiveDayText(rateBasis.effectiveDays);

  const provenance: ProvenanceValues = {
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
    verb: summaryValues.verb,
    level: summaryValues.level,
    hosts: hostCut.kept,
    os: osCut.kept,
    startedAt: textOf(startedAt),
    rateBasis: {
      tableAsOf: textOf(rateBasis.tableAsOf ?? undefined),
      effectiveDay: textOf(dayText),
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
    retroState: retroStates === DASH ? UNAVAILABLE_TEXT : textOf(retroStates),
  };

  return {
    runs,
    retro,
    findings,
    allUnits,
    cover,
    hosts,
    hostCut,
    osCut,
    hostsText,
    osText: cappedText(osCut),
    dayText,
    collectionPartial,
    collectionState,
    collectionCounts,
    retroStates,
    warnings,
    reconcile,
    provenance,
    recoveryValues,
    responses,
    agentRows,
    noLabel,
    recovery,
    hostTurnsComplete,
    allHaveCollection,
    workloadCalls,
    zeroWasteShare,
    roleGroups,
    roleShares: computeShares(roleGroups),
    tierGroups: tiersShown,
    tierShares: computeShares(tiersShown),
    stageGroups,
    stageShares: computeShares(stageGroups),
    summaryValues,
    drivers,
    sections,
    copilotRows,
    pricer,
    counts: {
      ...sections.counts,
      copilot: Math.min(copilotRows.length, MAX_RESPONSE_AGENTS),
      tiers: tiersShown.length,
    } satisfies Record<FoldTable, number>,
  };
};

/** The JSON model of a compacted report: the rows the text keeps, with each fold's omitted rows counted. */
export const reportModel = (
  data: ReturnType<typeof reportData>,
  shown: { appendixPrinted: boolean; keep: number },
  fold: Fold
): ReportModel => {
  const { runs, findings, sections, drivers, counts } = data;

  // Each folded table holds the rows it kept; the rest print as one merged row, so its omitted count is the rest.
  const tableRows = Object.fromEntries(
    FOLD_ORDER.flatMap((table) =>
      fold[table] === undefined
        ? []
        : [[table, counts[table] - fold[table]] as const]
    )
  );

  const keptCauses = findings.slice(0, shown.keep).flatMap((f) => f.causes);

  const keptAgents = new Set(
    sections.responseAgentRows
      .slice(0, fold.responses)
      .flatMap((group) => group.entries.map((e) => `${e.run}\0${e.id}`))
  );

  // NOTE: the key order is the diagnostics JSON key order; serializeDiagnostics spreads this object.
  return {
    truncated: false,
    provenance: data.provenance,
    warnings: data.warnings,
    reconcile: data.reconcile,
    summary: data.summaryValues,
    reviewHealth: sections.reviewHealthValues(fold),
    roles: data.roleGroups.map((g, i) => ({
      ...turnValuesOf(g, data.roleShares[i] ?? null),
      role: g.role,
      label: g.label,
      coverage: g.counts,
      limited: g.limited,
    })),
    tiers: data.tierGroups.slice(0, fold.tiers).map((g, i) => ({
      ...turnValuesOf(g, data.tierShares[i] ?? null),
      tier: g.tier,
      label: g.label,
      roles: g.roles,
      coverage: g.counts,
      limited: g.limited,
    })),
    stages: data.stageGroups.map((g, i) => ({
      ...turnValuesOf(g, data.stageShares[i] ?? null),
      stage: g.stage,
      coverage: g.counts,
      limited: g.limited,
    })),
    costDrivers: drivers?.drivers ?? [],
    grounding: sections.groundingValues,
    tokensByPlatform: sections.platformValues(fold),
    tokensByStage: sections.stageValues(fold),
    phases: sections.phaseValues(fold),
    recovery: data.recoveryValues,
    roundTiming: sections.timingValues(fold),
    roundWorkload: sections.workloadValues(fold),
    agents: {
      // The identities of the agent-table rows the fold kept; a row the fold removed is not an agent row of the report.
      rows: data.agentRows
        .filter((a) => keptAgents.has(`${a.run}\0${a.id}`))
        .map(agentValuesOf),
      noLabel: data.noLabel,
      responseRows: sections.responseAgentRows
        .slice(0, fold.responses)
        .map(agentResponseValuesOf),
    },
    findings: keptCauses.map((f) =>
      findingValuesOf({
        ...f,
        sources: printedSourcesOf(
          f.sources,
          shown.appendixPrinted,
          fold.responses !== 0
        ),
      })
    ),
    invocations: shown.appendixPrinted ? invocationRowsOf(runs) : [],
    omitted: {
      ...sections.omitted,
      hosts: data.hostCut.omitted,
      osValues: data.osCut.omitted,
      findings:
        findings.reduce((n, f) => n + f.causes.length, 0) - keptCauses.length,
      costDrivers: drivers?.more?.count ?? 0,
      costDriversUnpriced: drivers?.more?.unpriced ?? 0,
      remainderByTier: (drivers?.more?.byTier ?? []).map(({ tier, cost }) => ({
        tier,
        cost: costValueOf(cost),
      })),
      tableRows,
    },
  };
};
