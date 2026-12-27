import { sumCost, sumCostIfAll } from "../../lib/cost.ts";
import type { Cost, CostParts } from "../../lib/cost.ts";
import { hasText, sortedJson } from "../../lib/json.ts";
import type { Pricer } from "../../lib/pricing.ts";
import { agentKeyOf, agentNameText, agentNamesOf } from "./agent-names.ts";
import { agentSpendsOf } from "./agent-spends.ts";
import {
  costCoverage,
  isLowerBound,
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
import type {
  AccountingRowValues,
  CollectionHealthValues,
  ComparisonValues,
  ContextSourcesValues,
  CostValue,
  CountValue,
  FollowUpRowValues,
  GroundingRowValues,
  ProvenanceValues,
  ReconcileId,
  ReconcileValues,
  ReportModel,
  RetroValues,
  ReviewRecoveryValues,
  SummaryValues,
  TurnRowValues,
  VerificationValues,
} from "./diagnostics-types.ts";
import { DASH } from "./format.ts";
import { invocationRowsOf } from "./invocation-rows.ts";
import { measured } from "./launch-facts.ts";
import { recoveryOf } from "./recovery.ts";
import { findingValuesOf, printedFindingsOf } from "./report-findings.ts";
import { accountingRowsOf, sectionsOf } from "./report-sections.ts";
import {
  NOT_APPLICABLE_COUNT,
  UNAVAILABLE_COUNT,
  costShareOf,
  costValueOf,
  countCell,
  countOf,
  firstText,
  shareValueOf,
  textOf,
  unique,
  midOrNone,
  tokenCountOf,
} from "./report-values.ts";
import {
  ROLE_KEYS,
  ROLE_LABELS,
  TIERS,
  TIER_GAP_ROLES,
  TIER_LABELS,
  tierOf,
} from "./report-vocabulary.ts";
import { warningsOf } from "./report-warnings.ts";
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
import {
  STAGE_ORDER,
  isUnattributed,
  STAGE_NAMES,
  namedStage,
} from "./stages.ts";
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
    counts: Omit<TurnRowValues, "share" | "cost" | "tokens">;
    own: V;
    /** Kept beside `value`, which the report files hold. */
    lowerBound?: L;
  }[],
  isLast: (own: V) => boolean = () => false
) => {
  const ranked = groups.toSorted(
    (a, b) => Number(isLast(a.own)) - Number(isLast(b.own)) || byCost(a, b)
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
    lowerBound: g.lowerBound,
  }));
};

/** A lower bound when a span is one or a run has none beside a span. */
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

/** The clock of a run with a lower-bound span stops early, so its stage times are lower bounds too. */
const stageTimeOf = (
  runs: readonly RunFacts[],
  stage: HostStage
): CountValue => {
  if (!runs.some((run) => run.stageTimes?.[stage] !== undefined)) {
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

/** What earlier reports are compared with: the verb and start that this report states; absent when it states either not. */
export const comparedRunOf = (runs: readonly RunFacts[]) => {
  const verb = runs.map((run) => run.verb).find(hasText);
  const startedAt = earliestStartOf(runs);

  return verb === undefined || startedAt === undefined
    ? undefined
    : { verb, startedAt };
};

const addUp = (values: readonly number[]) =>
  values.reduce((total, value) => total + value, 0);

/** The main agent's own usage: no subagent and no delegate launch. */
const mainUnitsOf = (units: readonly Unit[]) =>
  units.filter((u) => u.role === "host" && u.launch === undefined);

/** The source rows of one run, each priced at the main agent's average cost per written and per re-read token. */
const contextRowsOf = ({ run, units }: PricedRun) => {
  const measuredRecords = hostRecordsOf(run).flatMap((record) =>
    record?.contextSources ? [record] : []
  );

  const rows = measuredRecords.flatMap(
    (record) => record.contextSources?.rows ?? []
  );

  const platforms = new Set(
    measuredRecords.map((record) => record.platform ?? DASH)
  );

  // An advisor keeps its own context, so its rates are not those of these tokens.
  const own = mainUnitsOf(units).filter(
    (u) => u.advisor !== true && platforms.has(u.platform)
  );

  const total = sumCost(costsOf(own));
  const parts = total.priced ? total.parts : undefined;

  // The larger denominator keeps the rows within the cost, also when the usage or the sources are read in part.
  const rateOf = (key: "cacheWrite" | "cacheRead") => {
    const used = addUp(own.map((u) => u.usage?.[key] ?? 0));

    const sourced = addUp(
      rows.map((r) => (key === "cacheRead" ? r.rereadTokens : r.tokens))
    );

    const tokens = Math.max(used, sourced, 1);

    return {
      low: (parts?.[key].low ?? 0) / tokens,
      high: (parts?.[key].high ?? 0) / tokens,
    };
  };

  const write = rateOf("cacheWrite");
  const read = rateOf("cacheRead");

  return rows.map((row) => ({
    ...row,
    cost: parts && {
      low: row.tokens * write.low + row.rereadTokens * read.low,
      high: row.tokens * write.high + row.rereadTokens * read.high,
    },
  }));
};

const contextSourcesOf = (
  priced: readonly PricedRun[]
): ContextSourcesValues => {
  const records = priced.flatMap(({ run }) => hostRecordsOf(run));
  const measuredSources = records.flatMap((r) => r?.contextSources ?? []);

  if (measuredSources.length === 0) {
    return { state: "notMeasured" };
  }

  const rows = Map.groupBy(priced.flatMap(contextRowsOf), ({ group, name }) =>
    JSON.stringify([group, name])
  );

  const main = sumCost(costsOf(priced.flatMap((p) => mainUnitsOf(p.units))));
  const parts = main.priced ? main.parts : undefined;

  const partValue = (key: keyof CostParts): CostValue =>
    parts ? parts[key] : { state: "unavailable" };

  const total = (pick: (source: (typeof measuredSources)[number]) => number) =>
    addUp(measuredSources.map(pick));

  const turns = total((s) => s.turns);

  const overTurns = (value: number) =>
    turns === 0 ? { state: "notApplicable" as const } : value;

  return {
    state: "measured",
    rows: [...rows.values()]
      .map((same) => {
        const first = defined(same[0]);
        const costs = same.flatMap((r) => r.cost ?? []);

        return {
          ...first,
          tokens: addUp(same.map((r) => r.tokens)),
          calls: addUp(same.map((r) => r.calls)),
          rereadTokens: addUp(same.map((r) => r.rereadTokens)),
          cost:
            costs.length === 0
              ? { state: "unavailable" as const }
              : {
                  low: addUp(costs.map((c) => c.low)),
                  high: addUp(costs.map((c) => c.high)),
                },
        };
      })
      .toSorted((a, b) => b.tokens - a.tokens),
    rewritten: total((s) => s.rewritten),
    partial: measuredSources.length < records.length,
    costByClass: {
      input: partValue("input"),
      cacheWrite: partValue("cacheWrite"),
      cacheRead: partValue("cacheRead"),
      output: partValue("output"),
    },
    turns,
    averageContext: overTurns(
      Math.round(total((s) => s.averageContext * s.turns) / Math.max(turns, 1))
    ),
    largestContext: overTurns(
      Math.max(...measuredSources.map((s) => s.largestContext))
    ),
    compactions: total((s) => s.compactions),
    toolTurns: total((s) => s.toolTurns),
    singleCallTurns: total((s) => s.singleCallTurns),
  };
};

/** A report over several runs has no split, because its capture span also holds the time between them. */
const workingTimeValuesOf = (
  runs: readonly RunFacts[]
): SummaryValues["workingTime"] => {
  const [only, ...more] = runs;
  const split = more.length === 0 ? only?.workingTime : undefined;
  const open = only?.captureSpan?.lowerBound === true;

  const part = (value: number | undefined): CountValue =>
    value !== undefined && open
      ? { state: "lowerBound", value, unmeasured: 1 }
      : countCell(value);

  return {
    agentsMs: part(split?.agentsMs),
    toolkitMs: part(split?.toolkitMs),
    mainMs: part(split?.mainMs),
  };
};

const deliveredValuesOf = (
  runs: readonly RunFacts[],
  cost: CostValue
): SummaryValues["delivered"] => {
  const size = runs.length === 1 ? runs[0]?.delivered : undefined;
  const lines = size && size.added + size.removed;

  let costPer100Lines: SummaryValues["delivered"]["costPer100Lines"] = {
    state: "unavailable",
  };

  if (lines === 0) {
    costPer100Lines = { state: "notApplicable" };
  } else if (lines !== undefined && "low" in cost) {
    costPer100Lines = {
      low: (cost.low * 100) / lines,
      high: (cost.high * 100) / lines,
    };
  }

  return {
    files: countCell(size?.files),
    added: countCell(size?.added),
    removed: countCell(size?.removed),
    costPer100Lines,
  };
};

const verificationValuesOf = (
  runs: readonly RunFacts[]
): VerificationValues => {
  const parts = runs.flatMap((run) => run.verification ?? []);

  const total = (pick: (part: (typeof parts)[number]) => number) =>
    parts.reduce((n, part) => n + pick(part), 0);

  return parts.length === 0
    ? { state: "unavailable" }
    : {
        state: "value",
        cycles: total((part) => part.cycles),
        durationMs: total((part) => part.durationMs),
        verifiers: total((part) => part.verifiers),
        untimed: total((part) => part.untimed ?? 0),
      };
};

const reviewRecoveryOf = (
  runs: readonly RunFacts[]
): ReviewRecoveryValues[] => {
  const executions = runs.flatMap((run) => run.recoveryExecutions ?? []);

  return runs
    .flatMap((run) => run.recoverySelections ?? [])
    .toSorted(
      (a, b) =>
        a.round - b.round ||
        a.generation - b.generation ||
        a.ref.localeCompare(b.ref)
    )
    .map(({ ref, round, generation }) => ({
      ref,
      round,
      generation,
      executions: executions.flatMap((execution) =>
        execution.ref === ref
          ? [
              {
                reused: countCell(execution.reused),
                launched: countCell(execution.launched),
                unresolved: countCell(execution.unresolved),
              },
            ]
          : []
      ),
    }));
};

const retroValuesOf = (
  retro: readonly (ReturnType<typeof retroObservations> | undefined)[]
): RetroValues => {
  const collected = retro.filter((r) => r !== undefined);

  return {
    accepted: sum(collected.map((r) => r.values.length)) ?? 0,
    rejected: sum(collected.map((r) => r.rejected)) ?? 0,
    rejectedBy: Object.fromEntries(
      RETRO_REJECTIONS.flatMap((reason) => {
        const count = sum(collected.map((r) => r.rejectedBy[reason])) ?? 0;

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
}: ReturnType<typeof accountingRowsOf>[number]): AccountingRowValues => ({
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
  checkOf("stage-split", [input.stagesSplitWrong, 0]),
  checkOf("stage-times", [input.runsTimedWrong, 0]),
];

const centsOf = (costs: readonly (Cost | CostValue)[]) =>
  Math.round(100 * costs.reduce((n, c) => n + (midOrNone(c) ?? 0), 0));

const roleLowerBoundsOf = (
  units: readonly Unit[],
  runs: readonly RunFacts[]
) => {
  const boundOf = (role: keyof typeof ROLE_LABELS) =>
    isLowerBound(
      role,
      units.filter((u) => u.role === role),
      runs
    );

  return {
    host: boundOf("host"),
    subagent: boundOf("subagent"),
    delegate: boundOf("delegate"),
  };
};

/** A row's cost and tokens come from the same usage units as its stages, so they are their sums. */
const followUpRowsOf = (
  { run, units }: PricedRun,
  turnRows: ReturnType<typeof turnRowsOf>,
  runNumber: number
): { value: FollowUpRowValues; lowerBound: boolean }[] => {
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

  return followUps.map(({ startMs, state, landedMs }, index) => {
    const ownUnits = defined(unitGroups[index]);
    const ownRows = turnRows.filter((r) => r.followUp === index + 1);
    const basis = costBasisOf(ownUnits);

    const stages = [...Map.groupBy(ownUnits, (u) => u.stage)]
      .map(([stage, rows]) => ({ stage, ...costBasisOf(rows) }))
      .toSorted(byCost);

    const lowerBound = Object.values(roleLowerBoundsOf(ownUnits, [run])).some(
      Boolean
    );

    const row: FollowUpRowValues = {
      run: runNumber,
      followUp: index + 1,
      state,
      cost: costValueOf(basis.cost),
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
      requestToCommitMs:
        landedMs === undefined
          ? NOT_APPLICABLE_COUNT
          : countCell(landedMs - startMs),
      stages: stages.map((s) => ({
        stage: namedStage(s.stage),
        cost: costValueOf(s.cost),
        tokens: tokenCountOf(s),
      })),
    };

    return { value: row, lowerBound };
  });
};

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
  comparison?: ComparisonValues
) => {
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
    const limited = tRows.some((r) => r.limited === true);

    return {
      ...meta.basis,
      counts: {
        cacheHit: cacheHitOf(rUnits, rPartial),
        userTurns: role === "host" ? userTurnsTotal : NOT_APPLICABLE_COUNT,
        ...usageCountsOf(tRows, roleGapUnits(role)),
      },
      lowerBound: isLowerBound(role, rUnits, runs),
      own: {
        role,
        label: ROLE_LABELS[role],
        coverage: meta.counts,
        limited,
      },
    };
  });

  const stageKeys = [
    ...new Set([
      ...STAGE_ORDER.filter(
        (s) =>
          allTurnRows.some((r) => r.stage === s) ||
          runs.some((run) => run.stageTimes?.[s] !== undefined) ||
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

    const timeMs = hostStage ? stageTimeOf(runs, hostStage) : UNAVAILABLE_COUNT;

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
      counts: {
        cacheHit: cacheHitOf(sUnits, stPartial),
        userTurns,
        ...usageCountsOf(tRows, stageGapUnits(stage)),
      },
      own: {
        stage,
        timeMs,
        userWaitMs:
          timeMs.state === "unavailable"
            ? UNAVAILABLE_COUNT
            : userWaitOf(runs, hostStage),
        hostCost: costOfRole("host"),
        subagentCost: costOfRole("subagent"),
        delegateCost: costOfRole("delegate"),
        coverage,
        limited: tRows.some((r) => r.limited === true),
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

    const limited = tRows.some((r) => r.limited === true);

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
          limited,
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
  const [topDriver] = drivers?.rows ?? [];
  const contextValues = contextSourcesOf(priced);

  const [topContext] =
    contextValues.state === "measured" ? contextValues.rows : [];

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

  const summaryValues: SummaryValues = {
    runs: runs.length,
    captureSpanMs: captureSpanOf(runs),
    userWaitMs: userWaitOf(runs),
    toolkitMs: countOf([
      sum(runs.flatMap((run) => run.phases.map((p) => p.wallMs))),
    ]),
    workingTime: workingTimeValuesOf(runs),
    delivered: deliveredValuesOf(runs, costValueOf(total)),
    verb: firstText(runs.map((run) => run.verb)),
    level: firstText(runs.map((run) => run.level)),
    cost: costValueOf(total),
    costPartial: total.priced && scope.partial,
    priced: cover.priced,
    unpriced: cover.unpriced,
    surchargedCalls,
    gaps: scope.gaps,
    comparison: comparison ?? { state: "unavailable" },
    largestCost: {
      agent: textOf(topDriver?.value.agent),
      cost: topDriver?.value.cost ?? { state: "unavailable" },
      share: topDriver?.value.share ?? UNAVAILABLE_COUNT,
    },
    largestContext: topContext ?? {
      state:
        contextValues.state === "measured" ? "notApplicable" : "notMeasured",
    },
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
  };

  const sections = sectionsOf(
    runs,
    responses,
    priced.map(({ units }) => units),
    pricer
  );

  const accountingRows = accountingRowsOf(runs);

  const hosts = [...new Set(runs.flatMap((run) => run.hosts ?? []))];
  const os = [...new Set(runs.map((run) => run.os))];

  const { rateBasis } = cover;

  let collectionState: CollectionHealthValues["state"] = "unknown";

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
      centsOf((drivers?.printed ?? []).map(({ value }) => value.cost)),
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
          [g.own.hostCost, g.own.subagentCost, g.own.delegateCost].reduce(
            (n, c) => n + (midOrNone(c) ?? 0),
            0
          ) - (midOrNone(g.cost) ?? 0)
        ) >= 0.005
    ).length,
    runsTimedWrong: runs.filter(
      ({ stageTimes, captureSpan }) =>
        stageTimes !== undefined &&
        captureSpan !== undefined &&
        sum(Object.values(stageTimes)) !== captureSpan.end - captureSpan.start
    ).length,
  });

  const builds = runs.flatMap((run) => run.provenance);

  const settings = runs.find((run) => run.settings)?.settings;

  const provenance: ProvenanceValues = {
    config: [
      ...new Map(
        builds.flatMap(({ config }) =>
          config ? [[sortedJson(config), config] as const] : []
        )
      ).values(),
    ],
    settings: settings
      ? { state: "value", ...settings }
      : { state: "unavailable" },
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
    allUnits,
    cover,
    reconcile,
    provenance,
    responses,
    agentRows,
    noLabel,
    recovery,
    hostTurnsComplete,
    roleRows: spendRowsOf(roleGroups),
    stageRows: spendRowsOf(stageGroups, ({ stage }) => isUnattributed(stage)),
    followUps,
    summaryValues,
    drivers,
    agentSpends: agentSpendsOf(drivers?.rows ?? []),
    grounding,
    sections,
    accountingRows,
    verification: verificationValuesOf(runs),
    contextSources: contextValues,
    contextEfficiency: responseTableRows(responses),
    reviewRecovery: reviewRecoveryOf(runs),
    pricer,
    tierRows: spendRowsOf(tiersShown),
  };
};

export type ReportData = ReturnType<typeof reportData>;

export const reportModel = (data: ReportData): ReportModel => {
  const { sections, drivers } = data;

  const printedAgents = new Set(
    sections.rows.responses.flatMap(({ entries }) =>
      entries.flatMap(({ ref }) => (ref ? [agentKeyOf(ref)] : []))
    )
  );

  // NOTE: the key order is the diagnostics JSON key order; serializeDiagnostics spreads this object.
  return {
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
    costDrivers: drivers?.rows.map((r) => r.value) ?? [],
    grounding: data.grounding,
    verification: data.verification,
    contextSources: data.contextSources,
    contextEfficiency: data.contextEfficiency.map((r) => r.value),
    accounting: data.accountingRows.map(accountingValuesOf),
    reviewRecovery: data.reviewRecovery,
    tokensByPlatform: sections.rows.platform,
    tokensByStage: sections.rows.stage,
    phases: sections.rows.phase,
    recovery: data.recovery.values,
    roundTiming: sections.timing.flat(),
    roundWorkload: sections.workload,
    agents: {
      rows: data.agentRows
        .filter((a) => printedAgents.has(agentKeyOf(a)))
        .map(agentValuesOf),
      noLabel: data.noLabel,
      responseRows: sections.rows.responses.map((r) => r.value),
    },
    findings: data.findings.flatMap((f) => f.causes.map(findingValuesOf)),
    invocations: invocationRowsOf(data.runs).map(({ value }) => value),
    omitted: {
      costDrivers: drivers?.more.count ?? 0,
      costDriversUnpriced: drivers?.more.unpriced ?? 0,
      remainderByTier: drivers?.more.byTier ?? [],
    },
  };
};
