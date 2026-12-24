import { hasText } from "../../lib/json.ts";
import { sumCost, sumCostIfAll } from "../../lib/pricing.ts";
import type { Cost, Pricer } from "../../lib/pricing.ts";
import { MAX_RESPONSE_AGENTS, STAGE_ORDER } from "../../lib/usage/rows.ts";
import {
  costCoverage,
  coverageCountsOf,
  gapRolesOf,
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
import { partialCoverageWarning } from "./diagnostics-json.ts";
import { LIST_CAPS } from "./diagnostics-types.ts";
import type {
  CollectionHealthValues,
  CountValue,
  Finding,
  GroundingRowValues,
  ProvenanceValues,
  ReconcileId,
  ReconcileValues,
  ReportModel,
  SummaryValues,
  TurnRowValues,
} from "./diagnostics-types.ts";
import { DASH, num } from "./format.ts";
import { invocationRowsOf } from "./invocation-rows.ts";
import { recoveryOf } from "./recovery.ts";
import {
  findingValuesOf,
  printedFindingsOf,
  printedSourcesOf,
} from "./report-findings.ts";
import type { PrintedFinding } from "./report-findings.ts";
import {
  FOLD_ORDER,
  accountingRowsOf,
  cutTable,
  sectionsOf,
  phaseValuesOf,
} from "./report-sections.ts";
import type { Fold, FoldableTable, FoldTable } from "./report-sections.ts";
import {
  NOT_APPLICABLE_COUNT,
  UNAVAILABLE_COUNT,
  capList,
  cappedText,
  costShareOf,
  costValueOf,
  countOf,
  firstText,
  shareValueOf,
  textOf,
  unique,
  midOrNone,
  tokenCountOf,
} from "./report-values.ts";
import {
  isUnattributed,
  ROLE_KEYS,
  ROLE_LABELS,
  STAGE_NAMES,
  TIERS,
  TIER_GAP_ROLES,
  TIER_LABELS,
  tierOf,
} from "./report-vocabulary.ts";
import {
  agentResponseValuesOf,
  agentRowsOf,
  agentValuesOf,
  responseEvidence,
} from "./response-rows.ts";
import type { ResponseEvidence } from "./response-rows.ts";
import { groundingPhaseOf, retroObservations } from "./retro-notes.ts";
import { plural } from "./sanitize.ts";
import { sum } from "./usage-math.ts";
import {
  cacheHitOf,
  computeShares,
  costBasisOf,
  costsOf,
  groupDispatchRole,
  roleLabelOf,
  runPrefixOf,
  turnRowsOf,
  unitGroupsOf,
  usageCountsOf,
  pricedRunsOf,
} from "./usage-units.ts";
import type { Unit, PricedRun } from "./usage-units.ts";

/** The rows of a Role, Tier or Stage table: `value` holds the fields that the table and the JSON share; `gaps` and `reasons` only feed the printed Coverage cell. */
const spendRowsOf = <V extends object>(
  groups: readonly {
    cost: Cost;
    tokens: number;
    hasUsage: boolean;
    counts: Omit<TurnRowValues, "share" | "cost" | "tokens">;
    own: V;
    gaps: ReadonlySet<string>;
    reasons: readonly string[];
  }[]
) => {
  // Rows of equal cost keep their present order, and the unattributed stage stays last.
  const isLast = ({ own }: { own: V }) =>
    "stage" in own &&
    typeof own.stage === "string" &&
    isUnattributed(own.stage);

  const ranked = groups.toSorted(
    (a, b) => Number(isLast(a)) - Number(isLast(b)) || byCost(a, b)
  );

  const shares = computeShares(ranked);

  return ranked.map((g, i) => ({
    value: {
      share: shareValueOf(shares[i] ?? null),
      cost: costValueOf(g.cost),
      tokens: tokenCountOf(g),
      ...g.counts,
      ...g.own,
    },
    gaps: g.gaps,
    reasons: g.reasons,
  }));
};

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

const effectiveDayText = (days: readonly (string | null)[]) => {
  const labels = days.map((day) => day ?? "base-rate fallback");

  if (days.length > 8) {
    return `${days.length} rate days or base-rate fallbacks`;
  }

  return labels.join(", ") || undefined;
};

/** What the five reconciliation checks compare; each `expected` pair holds two numbers that independent sources must agree on. */
interface ReconcileInput {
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

export const reconcileChecks = (input: ReconcileInput): ReconcileValues[] => [
  checkOf("usage-counted-once", [input.usageCountedOnce, 0]),
  checkOf("drivers-sum", input.driverCents),
  checkOf("yield-total", input.yieldIssues),
  checkOf("yield-unresolved", [input.yieldUnresolved, 0]),
  checkOf("round-critical", [input.roundsWithoutCritical, 0]),
];

const centsOf = (costs: readonly Cost[]) =>
  Math.round(100 * costs.reduce((n, c) => n + (midOrNone(c) ?? 0), 0));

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
    (retro[index]?.values ?? []).flatMap((o): GroundingRowValues[] => {
      const phase = groundingPhaseOf(o);

      return phase === undefined
        ? []
        : [
            {
              run: index + 1,
              phase,
              evidence: o.evidence,
              assessment: o.impact,
              proposedChange: o.proposedFix,
            },
          ];
    })
  );

  const priced = pricedRunsOf(runs, pricer);
  const allUnits = priced.flatMap(({ units }) => units);
  const cover = costCoverage(priced, pricer);

  const turnRowsByRun = priced.map(({ run, units }) => turnRowsOf(run, units));

  const allTurnRows = turnRowsByRun.flat();
  const { rows: responses, noLabel } = responseEvidence(runs);
  const agentRows = agentRowsOf(responses, pricer);
  const recovery = recoveryOf(priced, pricer, cover);

  // A run's findings weigh its own host and subagent groups, agents and past-cap review churn against its own priced cost.
  const costContextOf = (
    { units, total }: PricedRun,
    idx: number
  ): CostContext => {
    const pastCap = recovery.values.reviewChurn.byRun.find(
      (c) => c.run === idx + 1
    );

    const agents = agentRows.filter((a) => a.run === idx + 1);
    const prefix = runPrefixOf(idx, runs.length);

    const agentOf = (own: readonly Unit[]) => {
      const labels = new Set(own.map((u) => u.agent));

      return labels.size === 1
        ? agents.find((a) => labels.has(`${prefix}${a.id}`))?.id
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
        pricer &&
          ((i) =>
            sumCostIfAll(
              run.units.flatMap((u) => (u.launch === i ? [u.cost] : []))
            )),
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
  const hosts = [...new Set(runs.flatMap((run) => run.hosts ?? []))];
  const hostTurnsComplete = gapUnits.length === 0;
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
      counts: {
        cacheHit: cacheHitOf(rUnits, rPartial),
        userTurns: role === "host" ? userTurnsTotal : NOT_APPLICABLE_COUNT,
        ...usageCountsOf(tRows, roleGapUnits(role)),
      },
      own: {
        role,
        label: ROLE_LABELS[role],
        coverage: meta.counts,
        limited: tRows.some((r) => r.limited === true),
      },
      gaps: meta.gaps,
      reasons: cover.delegateReasons,
    };
  });

  // A Stage or Tier row's Coverage cell: counts and delegate reasons from its own units, gaps from `gapRoles`.
  const groupCoverageOf = (
    units: readonly Unit[],
    gapRoles: readonly string[]
  ) => {
    const delegates = units.filter((u) => u.role === "delegate");
    const launches = new Set(delegates.flatMap((u) => u.launch ?? []));

    return {
      coverage: coverageCountsOf(
        units,
        units.length > 0 && delegates.length === units.length,
        launches.size > 0 ? [...launches] : undefined
      ),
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

    const { coverage, gaps, reasons } = groupCoverageOf(
      sUnits,
      ["host", "subagent"].filter((role) => sUnits.some((u) => u.role === role))
    );

    return {
      ...costBasisOf(tRows),
      counts: {
        cacheHit: cacheHitOf(sUnits, stPartial),
        userTurns,
        ...usageCountsOf(tRows, stageGapUnits(stage)),
      },
      own: {
        stage,
        coverage,
        limited: tRows.some((r) => r.limited === true),
      },
      gaps,
      reasons,
    };
  });

  // Tier table: the Role table's rows regrouped by routing tier, so each column sums to the Role table's. A host gap belongs to the host tier and a subagent gap to the unknown tier.
  const tierGroups = TIERS.flatMap((tier) => {
    const tRows = allTurnRows.filter((r) => tierOf(r) === tier);
    const tUnits = allUnits.filter((u) => tierOf(u) === tier);
    const gapRole = TIER_GAP_ROLES[tier];
    const tierGaps = gapRole === undefined ? 0 : roleGapUnits(gapRole);

    if (tRows.length === 0 && tUnits.length === 0 && tierGaps === 0) {
      return [];
    }

    const { coverage, gaps, reasons } = groupCoverageOf(
      tUnits,
      gapRole === undefined ? [] : [gapRole]
    );

    return [
      {
        ...costBasisOf(tUnits),
        counts: {
          cacheHit: cacheHitOf(tUnits, tierGaps > 0),
          userTurns: tier === "host" ? userTurnsTotal : NOT_APPLICABLE_COUNT,
          ...usageCountsOf(tRows, tierGaps),
        },
        own: {
          tier,
          label: TIER_LABELS[tier],
          roles: [
            ...new Set([...tRows, ...tUnits].map(roleLabelOf)),
          ].toSorted(),
          coverage,
          limited: tRows.some((r) => r.limited === true),
        },
        gaps,
        reasons,
      },
    ];
  });

  // The tier table prints only beside subagents or delegates.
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
      share: recovery.values.wasteShare,
      sharePartial: recovery.values.wastePartial,
    },
    recovery: {
      extraLaunches: recovery.values.extraLaunches,
      supersededLaunches: recovery.values.reworkLaunches,
      nudges: recovery.values.nudges,
      wrapUps: recovery.values.wrapUps,
      writerRelaunches: recovery.values.writerRelaunches,
    },
  };

  const sections = sectionsOf(
    runs,
    responses,
    grounding,
    priced.map(({ units }) => units),
    pricer
  );

  const drivers = costDriversOf(allUnits);
  const accountingRows = accountingRowsOf(runs);
  const hostCut = capList(hosts, LIST_CAPS.hosts);

  const osCut = capList(
    [...new Set(runs.map((run) => run.os ?? DASH))],
    LIST_CAPS.osValues
  );

  const hostsText = cappedText(hostCut);
  const { rateBasis } = cover;

  const collectionPartial = runs.some((r) =>
    Object.entries(r.collection).some(
      ([key, n]) => key !== "completed" && n > 0
    )
  );

  let collectionState: CollectionHealthValues["state"] = "unknown";

  if (collectionPartial) {
    collectionState = "partial";
  } else if (runs.some((r) => r.collection.completed > 0)) {
    collectionState = "complete for observed captures";
  }

  const collected = (key: keyof RunFacts["collection"]) =>
    sum(runs.map((r) => r.collection[key]));

  const collectionCounts = `corrupt ${num(collected("corrupt"))} · unreadable ${num(collected("unreadable"))} · incomplete ${num(collected("incomplete"))} · storage-failed ${num(collected("storageFailed"))}`;

  const retroStates = unique(runs.map((run) => run.retroState));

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
    roundsWithoutCritical: sections.timing.filter(
      (slots) =>
        !slots.some(
          (slot) => slot.critical || slot.unmeasured.state === "value"
        )
    ).length,
  });

  const warnings = [
    ...(pricer ? [] : ["- Rate warning: rate table unavailable"]),
    ...(rateBasis.originCounts.override > 0
      ? [
          `- Rate warning: ${plural(rateBasis.originCounts.override, "override rate")} applied`,
        ]
      : []),
    ...(scope.partial ? [partialCoverageWarning(scope.reasons)] : []),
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
    ...(runs.some((r) =>
      ["invalid", "malformed", "unreadable"].includes(r.retroState)
    )
      ? [`- Retro warning: ${retroStates}`]
      : []),
  ];

  const builds = runs.flatMap((run) => run.provenance);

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
    retroState: textOf(retroStates),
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
    responses,
    agentRows,
    noLabel,
    recovery,
    hostTurnsComplete,
    roleRows: spendRowsOf(roleGroups),
    stageRows: spendRowsOf(stageGroups),
    summaryValues,
    drivers,
    sections,
    accountingRows,
    pricer,
    tables: {
      ...sections.tables,
      accounting: cutTable(accountingRows, MAX_RESPONSE_AGENTS),
      tiers: cutTable(spendRowsOf(tiersShown)),
    } satisfies Record<FoldTable, FoldableTable<unknown>>,
  };
};

const agentKeyOf = ({ run, id }: Pick<ResponseEvidence, "run" | "id">) =>
  `${run}\0${id}`;

/** What a compacted report prints: the appendix or not, the best `keep` findings, and the rows that each folded table keeps. */
export interface Shown {
  appendixPrinted: boolean;
  keep: number;
  fold: Fold;
}

/** The compacted report that the text and the JSON both format: the rows each table keeps, and the kept findings with the sources that still print. */
export const compactedView = (
  data: ReturnType<typeof reportData>,
  { appendixPrinted, keep, fold }: Shown
) => {
  const { tables, findings } = data;

  const omittedRows: Fold = Object.fromEntries(
    FOLD_ORDER.flatMap((table) =>
      fold[table] === undefined
        ? []
        : [[table, tables[table].count - fold[table]] as const]
    )
  );

  const rows = {
    responses: tables.responses.at(fold.responses),
    timing: tables.timing.at(fold.timing),
    workload: tables.workload.at(fold.workload),
    accounting: tables.accounting.at(fold.accounting),
    phase: tables.phase.at(fold.phase),
    stage: tables.stage.at(fold.stage),
    platform: tables.platform.at(fold.platform),
    health: tables.health.at(fold.health),
    yield: tables.yield.at(fold.yield),
    tiers: tables.tiers.at(fold.tiers),
  } satisfies Record<FoldTable, readonly object[]>;

  const printedAgents = new Set(
    rows.responses.flatMap(({ entries }) => entries.map(agentKeyOf))
  );

  const printedCause = (cause: Finding): Finding => ({
    ...cause,
    sources: printedSourcesOf(cause.sources, appendixPrinted),
  });

  return {
    data,
    appendixPrinted,
    rows,
    omittedRows,
    findings: findings
      .slice(0, keep)
      .map(({ causes: [first, ...more], ...finding }): PrintedFinding => ({
        ...finding,
        causes: [printedCause(first), ...more.map(printedCause)],
      })),
    omittedFindings: findings
      .slice(keep)
      .reduce((n, f) => n + f.causes.length, 0),
    agentRows: data.agentRows.filter((a) => printedAgents.has(agentKeyOf(a))),
  };
};

export type CompactedView = ReturnType<typeof compactedView>;

/** The JSON model of a compacted report. */
export const reportModel = ({
  data,
  appendixPrinted,
  rows,
  omittedRows,
  findings,
  omittedFindings,
  agentRows,
}: CompactedView): ReportModel => {
  const { sections, drivers } = data;

  // NOTE: the key order is the diagnostics JSON key order; serializeDiagnostics spreads this object.
  return {
    truncated: false,
    provenance: data.provenance,
    warnings: data.warnings,
    reconcile: data.reconcile,
    summary: data.summaryValues,
    reviewHealth: {
      ...sections.reviewHeader,
      roundRows: rows.health,
      yields: rows.yield.map((y) => y.value),
      yieldTotal: sections.yieldTotal,
      pastCap: sections.pastCap,
      choices: sections.choices,
    },
    roles: data.roleRows.map((r) => r.value),
    tiers: rows.tiers.map((r) => r.value),
    stages: data.stageRows.map((r) => r.value),
    costDrivers: drivers?.drivers ?? [],
    grounding: sections.groundingValues,
    tokensByPlatform: rows.platform,
    tokensByStage: rows.stage,
    phases: rows.phase.map(phaseValuesOf),
    recovery: data.recovery.values,
    roundTiming: rows.timing.flat(),
    roundWorkload: rows.workload.map((round) => round.value),
    agents: {
      rows: agentRows.map(agentValuesOf),
      noLabel: data.noLabel,
      responseRows: rows.responses.map(agentResponseValuesOf),
    },
    findings: findings.flatMap((f) => f.causes.map(findingValuesOf)),
    invocations: appendixPrinted
      ? invocationRowsOf(data.runs).map(({ value }) => value)
      : [],
    omitted: {
      ...sections.omitted,
      hosts: data.hostCut.omitted,
      osValues: data.osCut.omitted,
      findings: omittedFindings,
      costDrivers: drivers?.more?.count ?? 0,
      costDriversUnpriced: drivers?.more?.unpriced ?? 0,
      remainderByTier: (drivers?.more?.byTier ?? []).map(({ tier, cost }) => ({
        tier,
        cost: costValueOf(cost),
      })),
      tableRows: omittedRows,
    },
  };
};
