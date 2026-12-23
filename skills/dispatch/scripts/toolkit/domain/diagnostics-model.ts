import { FAILURE_CLASSES } from "../../lib/failure-class.ts";
import { priceRebuilds, sumCost } from "../../lib/pricing.ts";
import type { Cost, CostReason, Pricer } from "../../lib/pricing.ts";
import type { DispatchRole } from "../../lib/usage/dispatch-role.ts";
import {
  addCounters,
  HOST_ROLES,
  MAX_RESPONSE_AGENTS,
  splitUsageKey,
  STAGE_ORDER,
  tokenTotal,
  withoutActivity,
} from "../../lib/usage/rows.ts";
import type {
  CacheRebuilds,
  CopilotEvidence,
  Counters,
  CoverageReason,
  DiagnosticModelUsage,
  HostRole,
  HostUsageFacts,
  HostUsageRow,
  ResponseCoverage,
} from "../../lib/usage/rows.ts";
import { defined } from "./defined.ts";
import {
  measured,
  opt,
  retroObservations,
  sanitizeFacts,
} from "./diagnostics-gates.ts";
import {
  bySeverity,
  DIAGNOSTIC_THRESHOLDS,
  phaseName,
  heuristics,
  midOf,
  num,
  reviewSubjectKey,
  sum,
} from "./diagnostics-heuristics.ts";
import type { CostContext } from "./diagnostics-heuristics.ts";
import {
  completeDelegateResponses,
  DASH,
  DELEGATE_CHILD_PREFIX,
  isSessionDelegate,
  LIST_CAPS,
  NA,
  yieldRowKey,
} from "./diagnostics-types.ts";
import type {
  AgentRow,
  AgentResponseRowValues,
  Category,
  RoleLabel,
  CollectionHealthValues,
  ProvenanceValues,
  RecoveryValues,
  AgentRowValues,
  CostDriverGroupValues,
  CostDriverValues,
  RebuildValues,
  GroundingRowValues,
  InvocationRowValues,
  PhaseRowValues,
  RoundTimingRowValues,
  UnmeasuredReason,
  RoundWorkloadRowValues,
  TokenPlatformRowValues,
  TokenStageRowValues,
  PastCapRowValues,
  ReviewChurnRunValues,
  ReviewChurnValues,
  ReviewHealthValues,
  ReviewRoundRowValues,
  ReviewYieldRowValues,
  ReviewYieldTotalValues,
  ReconcileId,
  ReconcileValues,
  RoleCoverageValues,
  SummaryValues,
  TextValue,
  CountValue,
  CostValue,
  DelegateResponseFacts,
  DispatchTier,
  Finding,
  FindingSources,
  FindingValues,
  InvocationFacts,
  ModelUsage,
  PhaseFacts,
  RatioValue,
  ReportModel,
  RetroObservation,
  RunFacts,
  Stake,
  TurnRowValues,
  Usage,
  YieldIssueFacts,
  SeverityCounts,
  YieldRowFacts,
} from "./diagnostics-types.ts";
import { plural } from "./sanitize.ts";

/** Tokens a row bills: reasoning adds to the total only when the platform counts it apart from output. */
export const billedTokens = (u: Counters, reasoningInOutput?: boolean) =>
  tokenTotal(u) + (reasoningInOutput === false ? (u.reasoning ?? 0) : 0);

export interface UsageSample {
  usage: ModelUsage;
  reasoningInOutput?: boolean | undefined;
}

export interface Totals {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
  all: number;
}

const totalsOf = (samples: readonly UsageSample[]) => {
  const acc: ModelUsage = { input: 0, output: 0 };
  let all = 0;

  for (const s of samples) {
    addCounters(acc, s.usage);
    all += billedTokens(s.usage, s.reasoningInOutput);
  }

  return { ...acc, all };
};

export const totals = (samples: readonly UsageSample[]) =>
  samples.length > 0 ? totalsOf(samples) : undefined;

/** The first `cap` items of a list and the number of items past it. */
const capList = <T>(items: readonly T[], cap: number) => ({
  kept: items.slice(0, cap),
  omitted: Math.max(0, items.length - cap),
});

export const hasText = <T extends string>(value: T | undefined): value is T =>
  value !== undefined && value !== "";

const UNAVAILABLE_COUNT: CountValue = { state: "unavailable" };
const NOT_APPLICABLE_COUNT: CountValue = { state: "notApplicable" };

/** Sums the units that have a value; each unit without one, and each extra unmeasured unit, adds to `unmeasured`. */
export const countOf = (
  unitValues: readonly (number | undefined)[],
  extraUnmeasured = 0
): CountValue => {
  const measuredValues = unitValues.flatMap((v) =>
    v === undefined ? [] : [v]
  );

  if (measuredValues.length === 0) {
    return UNAVAILABLE_COUNT;
  }

  const value = measuredValues.reduce((n, v) => n + v, 0);

  const unmeasured =
    unitValues.length - measuredValues.length + extraUnmeasured;

  return unmeasured === 0
    ? { state: "exact", value }
    : { state: "lowerBound", value, unmeasured };
};

/** Reviewer turns over rounds: each round's measured launches are one unit, and each unmeasured launch adds one. */
export const reviewerCountOf = (
  rounds: readonly {
    reviewerTurns?: number;
    reviewerTurnsUnmeasured?: number;
  }[]
) =>
  countOf(
    rounds.flatMap((round) =>
      round.reviewerTurns === undefined ? [] : [round.reviewerTurns]
    ),
    rounds.reduce((n, round) => n + (round.reviewerTurnsUnmeasured ?? 0), 0)
  );

/** The launches with an unrecorded step among the rows, each counted once however many rows it has. */
const unrecordedOf = (rows: readonly { unrecorded?: object }[]) =>
  new Set(rows.flatMap((r) => r.unrecorded ?? [])).size;

/** LLM turns, tool calls and tool turns of turn rows, each with the same extra gap units and one per launch with an unrecorded step. */
const usageCountsOf = (
  rows: readonly {
    usage?: { turns?: number; toolCalls?: number; toolTurns?: number };
    unrecorded?: object;
  }[],
  extraUnmeasured = 0
) => {
  const gaps = extraUnmeasured + unrecordedOf(rows);

  return {
    llmTurns: countOf(
      rows.map((r) => r.usage?.turns),
      gaps
    ),
    toolCalls: countOf(
      rows.map((r) => r.usage?.toolCalls),
      gaps
    ),
    toolTurns: countOf(
      rows.map((r) => r.usage?.toolTurns),
      gaps
    ),
  };
};

// NOTE: Stored totals keep a number only from the exact state, so a lower bound never reaches a stored field.
const exactOf = (count: CountValue) =>
  count.state === "exact" ? count.value : undefined;

const addOmitted = (count: CountValue, extra: number): CountValue =>
  count.state === "exact" || count.state === "lowerBound"
    ? { ...count, value: count.value + extra }
    : count;

/** Attempt rows print only in the appendix and agent rows only in the agent table, so a report that drops one counts its cited rows as omitted. */
export const printedSourcesOf = (
  sources: FindingSources,
  appendixPrinted: boolean,
  agentsPrinted = true
): FindingSources => {
  if (sources.state === "notRecorded") {
    return sources;
  }

  const agents = agentsPrinted ? (sources.agents ?? []) : [];

  const dropped =
    (appendixPrinted ? 0 : sources.attempts.length) +
    (sources.agents?.length ?? 0) -
    agents.length;

  return dropped === 0
    ? sources
    : {
        ...sources,
        attempts: appendixPrinted ? sources.attempts : [],
        ...(sources.agents !== undefined && { agents }),
        omitted: addOmitted(sources.omitted, dropped),
      };
};

const hasAnyToken = (u: ModelUsage) =>
  u.input > 0 ||
  u.output > 0 ||
  (u.cacheWrite ?? 0) > 0 ||
  (u.reasoning ?? 0) > 0;

/** A cache share is partial when the scope is, a unit has no usage or an unrecorded step, or a unit has tokens and no cache-read counter. */
const cacheMissing = (
  units: readonly { usage?: ModelUsage | undefined; unrecorded?: object }[],
  scopePartial: boolean
) =>
  scopePartial ||
  unrecordedOf(units) > 0 ||
  units.some(
    (u) => !u.usage || (u.usage.cacheRead === undefined && hasAnyToken(u.usage))
  );

// Usage rows that report a cache-read counter; the others make cache shares partial or unavailable.
const cacheReporting = (units: readonly { usage?: ModelUsage | undefined }[]) =>
  units.flatMap((u) => (u.usage?.cacheRead === undefined ? [] : [u.usage]));

const UNAVAILABLE_RATIO: RatioValue = { state: "unavailable" };
const UNAVAILABLE_TEXT: TextValue = { state: "unavailable" };
const NOT_APPLICABLE_TEXT: TextValue = { state: "notApplicable" };
const NOT_APPLICABLE_RATIO: RatioValue = { state: "notApplicable" };

export const cacheHitOf = (
  units: readonly { usage?: ModelUsage | undefined }[],
  scopePartial = false
): RatioValue => {
  const reporting = cacheReporting(units);

  if (!reporting.length) {
    return UNAVAILABLE_RATIO;
  }

  const inp = reporting.reduce((n, usage) => n + usage.input, 0);
  const cr = reporting.reduce((n, usage) => n + (usage.cacheRead ?? 0), 0);
  const cw = reporting.reduce((n, usage) => n + (usage.cacheWrite ?? 0), 0);
  const d = inp + cr + cw;

  if (d === 0) {
    return NOT_APPLICABLE_RATIO;
  }

  return {
    state: "exact",
    value: cr / d,
    partial: cacheMissing(units, scopePartial),
  };
};

const addSeverities = (total: SeverityCounts, counts: SeverityCounts) => {
  total.MUST += counts.MUST;
  total.SHOULD += counts.SHOULD;
  total.CONSIDER += counts.CONSIDER;
};

/** The share cell as a count: its printed integer percentage, or the state that prints `—` or `n/a`. */
const shareValueOf = (share: number | typeof NA | null): CountValue => {
  if (share === NA) {
    return NOT_APPLICABLE_COUNT;
  }

  return share === null ? UNAVAILABLE_COUNT : { state: "exact", value: share };
};

// Cost units: one host row, one `model#effort` entry of a launched CLI invocation, or one invocation without usage. Rollups sum unit costs.
export interface Unit {
  platform: string;
  phase?: string;
  stage: string;
  role: string;
  model: string;
  effort: string;
  configured: boolean;
  usage?: ModelUsage;
  reasoningInOutput?: boolean;
  coverage?: readonly CoverageReason[];
  usageSource?: InvocationFacts["usageSource"];
  /** One object per launch whose session usage lacks a step, shared by its units, so a count adds the launch once. */
  unrecorded?: object;
  cost: Cost | undefined;
  row: boolean;
  dispatchRole?: DispatchRole;
  /** The run-qualified label the agent table prints; absent when the source names no agent. */
  agent?: string;
  /** A call of the advisor model inside its parent agent's turn; the unit keeps its parent's role and tier. */
  advisor?: true;
  /** One object per delegate launch, shared by its units; absent on a host or subagent unit. */
  launch?: object;
  /** The run prefix of a host or subagent unit, which keeps unlabelled agents of two runs apart. */
  runPrefix?: string;
  /** Absent when the records cannot show rebuilds. */
  rebuilds?: CacheRebuilds;
  /** Set on a unit that rebuilt, when a rate table is available. */
  rebuildCost?: Cost;
}

/** The usage samples of the units that report usage; token columns and cost read the same units. */
export const unitSamples = (units: readonly Unit[]): UsageSample[] =>
  units.flatMap((u) =>
    u.usage ? [{ usage: u.usage, reasoningInOutput: u.reasoningInOutput }] : []
  );

interface TurnRow {
  platform: string;
  stage: string;
  role: string;
  dispatchRole?: DispatchRole;
  usage?: ModelUsage;
  reasoningInOutput?: boolean;
  cost: Cost | undefined;
  limited?: boolean;
  unrecorded?: object;
}

const priceUnitFor = (
  pricer: Pricer,
  model: string,
  usage: ModelUsage | undefined,
  inOutput: boolean | undefined,
  onDate: string | undefined
) => {
  if (usage && model !== DASH) {
    return pricer.price(model, usage, inOutput, onDate);
  }

  return {
    low: 0,
    high: 0,
    priced: false,
    reasons: new Set<CostReason>([
      usage === undefined ? "no usage" : "unpriced model",
    ]),
  };
};

const priceUnit = (
  pricer: Pricer | undefined,
  model: string,
  usage: ModelUsage | undefined,
  inOutput: boolean | undefined,
  onDate: string | undefined
) =>
  pricer ? priceUnitFor(pricer, model, usage, inOutput, onDate) : undefined;

/** The host stage a phase reports; `integration review` counts as `code review`. */
const hostStageOfPhase = (phase: string | undefined) =>
  phase === "integration review"
    ? "code review"
    : STAGE_ORDER.find((stage) => stage === phase);

const stageForPhase = (run: RunFacts, phaseKey: string | undefined) =>
  hostStageOfPhase(run.phases.find((p) => p.key === phaseKey)?.name) ?? DASH;

const delegateFallbackUsageFor = (i: {
  usage: Usage;
  usageSource?: InvocationFacts["usageSource"] | undefined;
  coverage?: readonly CoverageReason[] | undefined;
  responses?: readonly DelegateResponseFacts[] | undefined;
}) => {
  if (i.usageSource === "stdout") {
    return withoutActivity(i.usage);
  }

  const delegates =
    i.usage.turns === undefined ? completeDelegateResponses(i) : undefined;

  if (!delegates) {
    return i.usage;
  }

  return {
    ...i.usage,
    turns: delegates.reduce((n, r) => n + r.observed, 0),
    ...opt("toolCalls", exactOf(countOf(delegates.map((r) => r.toolCalls)))),
    ...opt("toolTurns", exactOf(countOf(delegates.map((r) => r.toolTurns)))),
  };
};

const delegateFallbackUsage = (i: {
  usage?: Usage | undefined;
  usageSource?: InvocationFacts["usageSource"] | undefined;
  coverage?: readonly CoverageReason[] | undefined;
  responses?: readonly DelegateResponseFacts[] | undefined;
}) =>
  i.usage === undefined
    ? undefined
    : delegateFallbackUsageFor({ ...i, usage: i.usage });

// NOTE: stdout usage has no turn count, so it is already one unmeasured unit.
const unrecordedMarkOf = (i: {
  usage?: object | undefined;
  usageSource?: InvocationFacts["usageSource"];
  coverage?: readonly CoverageReason[] | undefined;
}) =>
  i.usage !== undefined &&
  i.usageSource === "session" &&
  i.coverage?.includes("unrecorded steps") === true
    ? {}
    : undefined;

const invocationUnits = (
  i: Pick<
    InvocationFacts,
    | "platform"
    | "model"
    | "usageSource"
    | "reportedModels"
    | "reportedModelAmbiguous"
    | "coverage"
  > & {
    dispatchRole?: DispatchRole | undefined;
    effort?: string | null | undefined;
    usage?: Usage | undefined;
    responses?: readonly DelegateResponseFacts[];
  },
  stage: string,
  phase: string | undefined,
  pricer: Pricer | undefined,
  onDate: string | undefined,
  agent?: string
) => {
  const out: Unit[] = [];
  const { usage } = i;
  const effort = i.effort ?? DASH;
  const unrecorded = unrecordedMarkOf(i);
  const launch = {};

  const unit = (
    model: string,
    effortName: string,
    part: ModelUsage | undefined,
    configured = false
  ) => {
    const cleanPart =
      part && i.usageSource === "stdout" ? withoutActivity(part) : part;

    return {
      platform: i.platform,
      ...opt("phase", phase),
      stage,
      role: "delegate",
      launch,
      model,
      effort: effortName,
      configured,
      ...(cleanPart && { usage: cleanPart }),
      ...opt("dispatchRole", i.dispatchRole),
      ...opt("agent", agent),
      ...(!(usage?.reasoningInOutput === undefined) && {
        reasoningInOutput: usage.reasoningInOutput,
      }),
      ...opt("coverage", i.coverage),
      ...opt("usageSource", i.usageSource),
      ...opt("unrecorded", unrecorded),
      row: true,
      cost: priceUnit(
        pricer,
        configured ? model.slice(model.lastIndexOf("/") + 1) : model,
        cleanPart,
        usage?.reasoningInOutput,
        onDate
      ),
    };
  };

  if (usage?.actors) {
    for (const actor of usage.actors) {
      const entry = unit(actor.model || DASH, actor.effort ?? DASH, actor);
      entry.role = actor.role;
      out.push(entry);
    }

    return out;
  }

  if (usage?.models) {
    for (const [key, part] of Object.entries(usage.models)) {
      const split = splitUsageKey(key);

      // A `<model>#<effort>` key renders an empty part as `—`.
      out.push(
        split.effort === undefined
          ? unit(key, effort, part)
          : unit(split.model || DASH, split.effort || DASH, part)
      );
    }
  } else {
    const reported = i.reportedModels ?? [];
    const ambiguous = i.reportedModelAmbiguous ?? reported.length > 1;
    const [observed] = reported;
    out.push(
      unit(
        ambiguous ? DASH : (observed ?? i.model),
        effort,
        delegateFallbackUsage(i),
        !ambiguous && observed === undefined
      )
    );
  }

  return out;
};

/** The summed cost of a launched invocation; `undefined` unless it yields at least one unit and every unit is priced. */
const pricedCostOf = (run: RunFacts, i: InvocationFacts, pricer: Pricer) => {
  const costs = invocationUnits(
    { ...i, usage: measured(i) },
    stageForPhase(run, i.phase),
    i.phase,
    pricer,
    run.startedAt
  ).map((u) => u.cost);

  return costs.length > 0 && costs.every((c) => c?.priced === true)
    ? sumCost(costs.filter((c) => c !== undefined))
    : undefined;
};

/** The label prefix that keeps the same agent label of different runs apart; empty for a single run. */
const runPrefixOf = (index: number, runCount: number) =>
  runCount > 1 ? `run ${index + 1} ` : "";

const hostUnitOf = (
  platform: string,
  h: HostUsageRow,
  pricer: Pricer | undefined,
  run: RunFacts,
  runPrefix: string
): Unit => ({
  platform,
  ...opt("phase", h.phase),
  stage: h.stage,
  role: h.role,
  model: h.model,
  effort: h.effort ?? DASH,
  configured: false,
  usage: h,
  runPrefix,
  ...opt("rebuilds", h.rebuilds),
  ...(pricer &&
    (h.rebuilds?.count ?? 0) > 0 && {
      rebuildCost: priceRebuilds(
        pricer,
        h.model,
        defined(h.rebuilds),
        run.startedAt
      ),
    }),
  ...opt("dispatchRole", h.dispatchRole),
  ...(hasText(h.agent) && { agent: `${runPrefix}${h.agent}` }),
  ...(h.advisor === true && { advisor: true as const }),
  ...(!(h.reasoningInOutput === undefined) && {
    reasoningInOutput: h.reasoningInOutput,
  }),
  row: true,
  cost: priceUnit(pricer, h.model, h, h.reasoningInOutput, run.startedAt),
});

/** The units of one run; its agent labels carry the run prefix of a multi-run report. */
export const unitsOf = (
  run: RunFacts,
  pricer: Pricer | undefined,
  runPrefix = ""
) => {
  const out: Unit[] = [];
  // NOTE: An invocation gets the label `registerResponse` gives its first non-child response: `<role>-<n>` in first-seen order per role, one label for every unit of the invocation.
  const labels = new Map<string, string>();
  const ordinals = new Map<string, number>();

  for (const record of run.hostUsages ?? []) {
    out.push(
      ...record.rows.map((h) =>
        hostUnitOf(record.platform ?? DASH, h, pricer, run, runPrefix)
      )
    );
  }

  for (const i of run.invocations) {
    if (i.surface !== "cli" || !i.launched) {
      continue;
    }

    const named = i.responses?.find(
      (r) => hasText(r.agent) && !r.agent.startsWith(DELEGATE_CHILD_PREFIX)
    );

    let label: string | undefined;

    if (named?.agent !== undefined) {
      const ordinal = (ordinals.get(named.role) ?? 0) + 1;

      label = labels.get(named.agent);

      if (label === undefined) {
        label = `${named.role}-${ordinal}`;
        labels.set(named.agent, label);
        ordinals.set(named.role, ordinal);
      }
    }

    out.push(
      ...invocationUnits(
        { ...i, usage: measured(i) },
        stageForPhase(run, i.phase),
        i.phase,
        pricer,
        run.startedAt,
        label === undefined ? undefined : `${runPrefix}${label}`
      )
    );
  }

  return out;
};

/** Each run's units, with agent labels qualified by run as the agent table prints them. */
const runUnitsOf = (runs: readonly RunFacts[], pricer: Pricer | undefined) =>
  runs.map((run, index) =>
    unitsOf(run, pricer, runPrefixOf(index, runs.length))
  );

/** Unified turn rows across host, subagents, delegates, and delegate-child responses without duplicating cost/tokens. */
// oxlint-disable-next-line eslint/complexity -- rows branch per unit usage, response role and coverage.
const turnRowsOf = (run: RunFacts, units: readonly Unit[]) => {
  const out: TurnRow[] = units.map((u) => ({
    platform: u.platform,
    stage: u.stage,
    role: u.role,
    ...opt("dispatchRole", u.dispatchRole),
    ...(u.usage && { usage: u.usage }),
    ...(!(u.reasoningInOutput === undefined) && {
      reasoningInOutput: u.reasoningInOutput,
    }),
    cost: u.cost,
    ...opt("unrecorded", u.unrecorded),
  }));

  for (const i of run.invocations) {
    if (
      i.surface !== "cli" ||
      !i.launched ||
      (i.responses?.length ?? 0) === 0
    ) {
      continue;
    }

    if (measured(i)?.actors?.some((a) => a.role === "subagent") === true) {
      continue;
    }

    const stage = stageForPhase(run, i.phase);

    for (const r of i.responses ?? []) {
      if (r.role !== "subagent") {
        continue;
      }

      const codexLimited =
        r.basis === "codex-token-count" &&
        r.observed !== undefined &&
        isSessionDelegate(i);

      const turns =
        r.coverage === "complete" || codexLimited ? r.observed : undefined;

      out.push({
        platform: i.platform,
        stage,
        role: "subagent",
        dispatchRole: r.dispatchRole ?? "unknown",
        cost: undefined,
        usage: {
          input: 0,
          output: 0,
          ...opt("turns", turns),
          ...opt("toolCalls", turns === undefined ? undefined : r.toolCalls),
          ...opt("toolTurns", turns === undefined ? undefined : r.toolTurns),
        },
        ...(codexLimited && { limited: true }),
      });
    }
  }

  return out;
};

export const costsOf = (units: readonly { cost?: Cost | undefined }[]) =>
  units.flatMap((u) => u.cost ?? []);

/** A cost cell's value: the priced range, or `unavailable` where `formatCost` prints `—`. */
const costValueOf = (cost: Cost | undefined): CostValue =>
  cost?.priced === true
    ? { low: cost.low, high: cost.high }
    : { state: "unavailable" };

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

const findingValuesOf = (f: Finding): FindingValues => ({
  ...f,
  code: f.source === "retro" ? (f.id ?? f.source) : f.source,
});

// NOTE: An agent row holds a cost only when its cost is priced; an unpriced agent has no cost key.
const agentValuesOf = (agentRow: AgentRow): AgentRowValues => ({
  run: agentRow.run,
  id: agentRow.id,
  dispatchRole: agentRow.dispatchRole,
  ...(agentRow.cost?.priced === true && { cost: costValueOf(agentRow.cost) }),
  costPartial: agentRow.costPartial,
});

const ROLE_LABELS = {
  host: "Host",
  subagent: "Subagents",
  delegate: "Platform delegates",
} as const;

const isRole = (key: string): key is keyof typeof ROLE_LABELS =>
  Object.hasOwn(ROLE_LABELS, key);

const ROLE_KEYS = Object.keys(ROLE_LABELS).filter(isRole);
const ROLE_NAMES: readonly string[] = ROLE_KEYS;

const TIERS: readonly DispatchTier[] = [
  "host",
  "utility",
  "coding",
  "reasoning",
  "orchestrator",
  "unknown",
];

const TIER_LABELS = {
  host: "Host",
  utility: "Utility",
  coding: "Coding",
  reasoning: "Reasoning",
  orchestrator: "Orchestrator",
  unknown: "Unknown",
} as const satisfies Record<DispatchTier, string>;

// NOTE: distinct from `REVIEW_STAGES` of the toolkit, which also holds `delegate`; a delegate outside a review stage has no tier.
const TIER_REASONING_STAGES: ReadonlySet<string> = new Set([
  "plan review",
  "design review",
  "code review",
]);

const TIER_BY_DISPATCH_ROLE: Partial<Record<DispatchRole, DispatchTier>> = {
  explorer: "utility",
  utility: "utility",
  writer: "coding",
  reviewer: "reasoning",
  "child-orchestrator": "orchestrator",
  "verifier-lead": "utility",
};

// The role whose usage gap lands in a tier's counts.
const TIER_GAP_ROLES: Partial<Record<DispatchTier, string>> = {
  host: "host",
  unknown: "subagent",
};

/** The routing tier of a row: the host row, then its Dispatch role, then a delegate's review stage; the rest are unknown. */
const tierOf = (row: {
  role: string;
  dispatchRole?: DispatchRole | undefined;
  stage: string;
}): DispatchTier => {
  if (row.role === "host") {
    return "host";
  }

  const byRole =
    row.dispatchRole === undefined
      ? undefined
      : TIER_BY_DISPATCH_ROLE[row.dispatchRole];

  if (byRole !== undefined) {
    return byRole;
  }

  return row.role === "delegate" && TIER_REASONING_STAGES.has(row.stage)
    ? "reasoning"
    : "unknown";
};

const STAGE_NAMES: readonly string[] = STAGE_ORDER;

const stageRank = (stage: string) => {
  const rank = STAGE_NAMES.indexOf(stage);

  return rank === -1 ? 99 : rank;
};

/** Code-unit order with `null` compared as its text, as a bare `sort()` orders these values. */
const byText = (a: string | null, b: string | null) => {
  const left = String(a);
  const right = String(b);

  if (left === right) {
    return 0;
  }

  return left < right ? -1 : 1;
};

interface UsageEvidence {
  usage?: ModelUsage | undefined;
  usageSource?: InvocationFacts["usageSource"];
  coverage?: readonly CoverageReason[];
}

export const sourceOfUsage = (item: UsageEvidence) => {
  if (!item.usage) {
    return "unmeasured";
  }

  if (
    item.usageSource === "stdout" &&
    item.coverage?.some(
      (reason) =>
        reason === "transcript unavailable" || reason === "unrecorded steps"
    ) === true
  ) {
    return "stdout fallback";
  }

  return item.usageSource ?? "legacy source unknown";
};

const sourcesOf = (items: readonly UsageEvidence[]) => {
  const counts = {
    session: 0,
    stdout: 0,
    "stdout fallback": 0,
    "legacy source unknown": 0,
    unmeasured: 0,
  };

  for (const item of items) {
    counts[sourceOfUsage(item)] += 1;
  }

  return counts;
};

const basesOf = (units: readonly Unit[]) =>
  units.flatMap((u) => u.cost?.rateBasis ?? []);

/** A host usage record, or `undefined` for the record a run lacks. */
type HostRecord = HostUsageFacts | undefined;

/** The records of a run; a run with none counts as one absent record, so it shows the same gap as an unread one. */
const hostRecordsOf = (run: RunFacts): readonly HostRecord[] =>
  run.hostUsages !== undefined && run.hostUsages.length > 0
    ? run.hostUsages
    : [undefined];

const hasRowOf = (h: HostRecord, role: HostRole) =>
  h?.rows.some((entry) => entry.role === role) === true;

/** The host usage read succeeded and reported no host reader note. */
const hostReadComplete = (h: HostRecord) =>
  Boolean(h && !h.unavailable && !Object.keys(h.notes?.host ?? {}).length);

/** The host usage read is absent or reported an unavailable reason. */
const hostReadFailed = (h: HostRecord) => !h || h.unavailable !== undefined;

/** The hosts a run names: its `hosts` list, else its single non-empty `host`. */
const hostsOf = (run: RunFacts) =>
  run.hosts && run.hosts.length > 0
    ? run.hosts
    : [run.host ?? ""].filter(Boolean);

const hasCompleteUser = (h: HostRecord) =>
  hostReadComplete(h) && h?.userTurns !== undefined;

/** A host gap: the host usage read is absent, failed, incomplete, or has no host row. */
const hostGap = (h: HostRecord) =>
  !(hostReadComplete(h) && hasRowOf(h, "host"));

/** A subagent gap: a subagent reader note, or no subagent row while the host read did not succeed. */
const subagentGap = (h: HostRecord) =>
  Object.keys(h?.notes?.subagent ?? {}).length > 0 ||
  (!hasRowOf(h, "subagent") && (!h || Boolean(h.unavailable)));

/** Roles whose usage of the run has a gap; each gap record is one extra unmeasured unit of its role. */
const gapRolesOf = (run: RunFacts) =>
  hostRecordsOf(run).flatMap((h) => [
    ...(hostGap(h) ? ["host"] : []),
    ...(subagentGap(h) ? ["subagent"] : []),
  ]);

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

// Inputs are sanitized by the report or by sessionFacts before comparison.
export const costCoverage = (
  runs: readonly RunFacts[],
  pricer: Pricer | undefined,
  units: readonly Unit[] = runUnitsOf(runs, pricer).flat()
) => {
  const costs = costsOf(units);

  const total = sumCost(costs);

  const delegates = runs.flatMap((run) =>
    run.invocations.filter((i) => i.surface === "cli" && i.launched)
  );

  const sources = sourcesOf(delegates);

  const delegateReasons = [
    ...new Set(delegates.flatMap((i) => i.coverage ?? [])),
  ].toSorted();

  const unreadHostSessions =
    sum(runs.map((run) => run.unreadHostSessions)) ?? 0;

  const priced = costs.filter((c) => c.priced).length;
  const reasons = new Set<string>(total.reasons);
  let partial = !pricer || priced < costs.length;

  if (!pricer) {
    reasons.add("rate table unavailable");
  }

  if (total.low < total.high) {
    reasons.add("bounded cost range");
  }

  if (runs.some((run) => (run.collection?.partial ?? 0) > 0)) {
    partial = true;
    reasons.add("captures partial");
  }

  const roleGapsOf = (role: (typeof ROLE_KEYS)[number]) => {
    const gaps = new Set<string>();

    if (role === "delegate") {
      if (sources.unmeasured) {
        gaps.add("delegate usage unavailable");
      }

      if (sources["legacy source unknown"]) {
        gaps.add("delegate legacy source unknown");
      }

      if (sources["stdout fallback"]) {
        gaps.add("delegate stdout fallback");
      }

      for (const reason of delegateReasons) {
        gaps.add(`delegate coverage: ${reason}`);
      }
    } else {
      // NOTE: A missing subagent row is a gap only when the host read failed; a successful read that found no subagent is not.
      if (
        runs.some((run) =>
          hostRecordsOf(run).some((h) =>
            role === "host"
              ? hostReadFailed(h) || !hasRowOf(h, role)
              : hostReadFailed(h) && !hasRowOf(h, role)
          )
        )
      ) {
        gaps.add(
          role === "host"
            ? "host usage unavailable"
            : "subagent usage unavailable"
        );
      }

      if (role === "host" && unreadHostSessions > 0) {
        gaps.add(`host sessions unread ${unreadHostSessions}`);
      }

      for (const run of runs) {
        for (const h of run.hostUsages ?? []) {
          for (const note of Object.keys(h.notes?.[role] ?? {})) {
            gaps.add(note);
          }
        }
      }
    }

    return gaps;
  };

  const roles = ROLE_KEYS.map((role) => {
    const own = units.filter((u) => u.role === role);
    const observed = own.filter((u) => u.usage);
    const cost = sumCost(costsOf(own));

    const tokens = observed.length
      ? observed.reduce(
          (n, u) => n + billedTokens(defined(u.usage), u.reasoningInOutput),
          0
        )
      : null;

    const gaps = roleGapsOf(role);

    if (gaps.size > 0) {
      partial = true;
    }

    for (const gap of gaps) {
      reasons.add(gap);
    }

    const unpriced = own.filter(
      (u) => u.usage !== undefined && u.cost !== undefined && !u.cost.priced
    ).length;

    const counts: RoleCoverageValues = {
      usageGroups:
        role === "delegate"
          ? NOT_APPLICABLE_COUNT
          : { state: "exact", value: observed.length },
      unpricedUnits: unpriced,
      sources: role === "delegate" ? sources : { state: "notApplicable" },
    };

    return { role, tokens, cost, gaps, counts };
  });

  const bases = basesOf(units);
  const days = [...new Set(bases.map((b) => b.effectiveDay))].toSorted(byText);
  const origins = [...new Set(bases.map((b) => b.origin))].toSorted();
  const matches = [...new Set(bases.map((b) => b.match))].toSorted();
  const periods = [...new Set(bases.map((b) => b.periodFrom))].toSorted(byText);
  const originCounts = { shipped: 0, override: 0 };
  const matchCounts = { qualified: 0, wildcard: 0, generic: 0 };

  for (const basis of bases) {
    originCounts[basis.origin] += 1;
    matchCounts[basis.match] += 1;
  }

  const rateBasis = {
    tableAsOf: pricer?.meta.asOf ?? null,
    effectiveDay: days.length === 1 ? (days[0] ?? null) : null,
    effectiveDays: days,
    origins,
    matches,
    periods,
    originCounts,
    matchCounts,
  };

  return {
    total,
    priced,
    unpriced: costs.length - priced,
    coverage: { partial, reasons: [...reasons].toSorted(), sources },
    rateBasis,
    roles,
    delegateReasons,
  };
};

const largestRemainder = (exact: readonly number[]) => {
  // Largest remainder: floor each part, then give the residual points to the largest fractions.
  const parts = exact.map(Math.floor);
  const fraction = (k: number) => defined(exact[k]) - defined(parts[k]);

  const order = exact
    .map((_, k) => k)
    .toSorted((x, y) => fraction(y) - fraction(x) || x - y);

  for (
    let k = 0, left = 100 - parts.reduce((n, s) => n + s, 0);
    left > 0;
    left -= 1, k += 1
  ) {
    const index = defined(order[k % order.length]);
    parts[index] = defined(parts[index]) + 1;
  }

  return parts;
};

// NOTE: A zero total makes each shareable group's share a measured zero (`n/a`); the rest keep `—`.
const computeShares = (
  groups: readonly { cost: Cost; tokens: number; hasUsage: boolean }[]
): (number | typeof NA | null)[] => {
  const hasPriced = groups.some((g) => g.cost.priced);

  const isShareable = (g: (typeof groups)[number]) =>
    hasPriced ? g.cost.priced : g.hasUsage;

  const total = hasPriced
    ? groups.filter((g) => g.cost.priced).reduce((n, g) => n + midOf(g.cost), 0)
    : groups.reduce((n, g) => n + g.tokens, 0);

  if (total === 0) {
    return groups.map((g) => (isShareable(g) ? NA : null));
  }

  const shareable = groups.flatMap((g, i) => (isShareable(g) ? [i] : []));

  const parts = largestRemainder(
    shareable.map((i) => {
      const group = defined(groups[i]);

      return ((hasPriced ? midOf(group.cost) : group.tokens) / total) * 100;
    })
  );

  const out: (number | null)[] = groups.map(() => null);

  for (const [idx, gi] of shareable.entries()) {
    out[gi] = defined(parts[idx]);
  }

  return out;
};

type ResponseEvidence = Omit<DelegateResponseFacts, "role"> & {
  role: "host" | "subagent" | "delegate";
  models?: Record<string, DiagnosticModelUsage>;
  // NOTE: run and id are set only on a labelled identity; an unlabelled row has neither.
  run?: number;
  id?: string;
  // The `reasoningInOutput` that prices this entry: its host record's, or the run's first record's for a delegate entry.
  reasoningInOutput?: boolean;
  // The pricing day of the entry's run; set on every entry, labelled or not.
  startedAt?: string;
};

// NOTE: each label prefix numbers from 1 independently; MAX_RESPONSE_AGENTS still caps all aliases together.
const registerResponse = (
  entry: ResponseEvidence,
  aliases: Map<string, string>,
  ordinals: Map<string, number>,
  runCount: number,
  index: number
) => {
  const { agent, ...rest } = entry;

  if (agent === undefined || agent === "") {
    return rest;
  }

  let label = aliases.get(agent);

  if (
    (label === undefined || label === "") &&
    aliases.size < MAX_RESPONSE_AGENTS
  ) {
    const prefix = agent.startsWith(DELEGATE_CHILD_PREFIX)
      ? "delegate-child"
      : entry.role;

    const ordinal = (ordinals.get(prefix) ?? 0) + 1;

    ordinals.set(prefix, ordinal);
    label = `${prefix}-${ordinal}`;
    aliases.set(agent, label);
  }

  return label === undefined || label === ""
    ? {
        ...rest,
        coverage: entry.coverage === "complete" ? "partial" : entry.coverage,
      }
    : {
        ...rest,
        agent: `${runPrefixOf(index, runCount)}${label}`,
        run: index + 1,
        id: label,
      };
};

// NOTE: Rule 12: a record that holds agentsDropped true, or no such field, may hide an identity, whether or not it stored responses.
const recordsHidingAgentsOf = (run: RunFacts) => {
  const host = (run.hostUsages ?? []).filter(
    (h) => h.agentsDropped !== false
  ).length;

  return host + run.invocations.filter((i) => i.agentsDropped !== false).length;
};

const responseEvidence = (runs: readonly RunFacts[]) => {
  const rows: ResponseEvidence[] = [];

  const unlabelled = {
    identities: 0,
    unmeasured: 0,
    // NOTE: distinct unlabelled identities per stage, counted in each stage where the identity has a record.
    byStage: new Map<string, number>(),
  };

  // NOTE: Each gap unit (a run's host or subagent read, one launch without responses) is its own row; a gap-only group still prints `—`.
  const unknown = (
    role: ResponseEvidence["role"],
    stage: ResponseEvidence["stage"] = "unattributed"
  ) => {
    rows.push({ role, stage, basis: "unavailable", coverage: "unknown" });
  };

  const addHostGaps = (
    record: HostRecord,
    host: readonly { role: string }[],
    markUnknown: (
      role: ResponseEvidence["role"],
      stage?: ResponseEvidence["stage"]
    ) => void
  ) => {
    if (
      !host.some((entry) => entry.role === "host") ||
      Object.keys(record?.notes?.host ?? {}).length
    ) {
      markUnknown("host");
    }

    // NOTE: A record whose host read succeeded with no subagent usage has no subagent gap, so it gets no unknown row.
    if (
      subagentGap(record) ||
      (hasRowOf(record, "subagent") &&
        !host.some((entry) => entry.role === "subagent"))
    ) {
      markUnknown("subagent");
    }
  };

  const addInvocationResponses = (
    invocation: InvocationFacts,
    phaseNames: Map<string, string | undefined>,
    register: (entry: ResponseEvidence) => ResponseEvidence,
    markUnknown: (
      role: ResponseEvidence["role"],
      stage?: ResponseEvidence["stage"]
    ) => void,
    targetRows: ResponseEvidence[]
  ) => {
    if (invocation.surface !== "cli" || !invocation.launched) {
      return;
    }

    const phase = phaseNames.get(invocation.phase);

    const stage = hostStageOfPhase(phase) ?? "unattributed";

    const responses = invocation.responses ?? [];

    if (responses.length > 0) {
      targetRows.push(...responses.map(register));
    } else {
      markUnknown("delegate", stage);
    }
  };

  for (const [index, run] of runs.entries()) {
    const aliases = new Map<string, string>();
    const ordinals = new Map<string, number>();
    const identities = new Map<string, Set<string>>();

    // A delegate has no host record; its entries price with the run's first record, as the single record did.
    const delegateReasoning = hostReasoningInOutput(run.hostUsages?.[0]);

    const register = (entry: ResponseEvidence) => {
      if (hasText(entry.agent)) {
        identities.set(
          entry.agent,
          new Set([...(identities.get(entry.agent) ?? []), entry.stage])
        );
      }

      return registerResponse(
        { ...entry, ...opt("startedAt", run.startedAt) },
        aliases,
        ordinals,
        runs.length,
        index
      );
    };

    // The responses of all the run's records pass one register loop, so every label stays unique.
    for (const record of run.hostUsages ?? []) {
      const reasoningInOutput = hostReasoningInOutput(record);

      rows.push(
        ...(record.responses ?? []).map((entry) =>
          register({ ...entry, ...opt("reasoningInOutput", reasoningInOutput) })
        )
      );
    }

    for (const record of hostRecordsOf(run)) {
      addHostGaps(record, record?.responses ?? [], unknown);
    }

    const phaseNames = new Map(
      run.phases.map((phase) => [phase.key, phase.name])
    );

    const registerDelegate = (entry: ResponseEvidence) =>
      register({ ...entry, ...opt("reasoningInOutput", delegateReasoning) });

    for (const invocation of run.invocations) {
      addInvocationResponses(
        invocation,
        phaseNames,
        registerDelegate,
        unknown,
        rows
      );
    }

    if ((run.collection?.partial ?? 0) > 0) {
      unknown("delegate");
    }

    // Each run labels its identities up to MAX_RESPONSE_AGENTS; a run's identities are never shared with another run.
    for (const [agent, stages] of identities) {
      if (aliases.has(agent)) {
        continue;
      }

      unlabelled.identities += 1;

      for (const stage of stages) {
        unlabelled.byStage.set(stage, (unlabelled.byStage.get(stage) ?? 0) + 1);
      }
    }

    unlabelled.unmeasured += recordsHidingAgentsOf(run);
  }

  return { rows, unlabelled };
};

const responseTotals = (rows: readonly ResponseEvidence[]) => {
  const observed = sum(rows.map((entry) => entry.observed)) ?? null;

  const matched = rows.filter(
    (entry) =>
      entry.observed !== undefined &&
      entry.uncachedInput !== undefined &&
      (entry.observed > 0 || entry.uncachedInput === 0)
  );

  const matchedObserved = sum(matched.map((entry) => entry.observed)) ?? null;

  const matchedUncachedInput =
    sum(matched.map((entry) => entry.uncachedInput)) ?? null;

  // A matched entry that reports no cache-write counter adds none, so `New input / turn` then equals the uncached figure.
  const matchedCacheWrite = sum(matched.map((entry) => entry.cacheWrite)) ?? 0;

  const toolCalls =
    exactOf(countOf(rows.map((entry) => entry.toolCalls))) ?? null;

  const toolTurns =
    exactOf(countOf(rows.map((entry) => entry.toolTurns))) ?? null;

  let responseCoverage: ResponseCoverage = "partial";

  if (observed === null) {
    responseCoverage = "unknown";
  } else if (
    rows.every(
      (entry) => entry.coverage === "complete" && entry.observed !== undefined
    )
  ) {
    responseCoverage = "complete";
  }

  return {
    observed,
    matchedObserved,
    matchedUncachedInput,
    coverage: responseCoverage,
    toolCalls,
    toolTurns,
    uncachedInputPerResponse:
      matchedObserved !== null &&
      matchedObserved !== 0 &&
      matchedUncachedInput !== null
        ? matchedUncachedInput / matchedObserved
        : null,
    newInputPerResponse:
      matchedObserved !== null &&
      matchedObserved !== 0 &&
      matchedUncachedInput !== null
        ? (matchedUncachedInput + matchedCacheWrite) / matchedObserved
        : null,
  };
};

const groupResponseRows = (
  rows: readonly ResponseEvidence[],
  agentDetail: boolean
) => {
  const groups = new Map<string, ResponseEvidence[]>();

  for (const entry of rows) {
    const key = [
      entry.stage,
      entry.role,
      entry.basis,
      agentDetail ? (entry.agent ?? UNNAMED_AGENT) : "",
    ].join("|");

    const group = groups.get(key);

    if (group) {
      group.push(entry);
    } else {
      groups.set(key, [entry]);
    }
  }

  return [...groups.entries()].map(([key, entries]) => {
    const [stage = "", role = "", basis = "", agent] = key.split("|");

    return {
      stage,
      role,
      basis,
      ...opt("agent", agent === undefined || agent === "" ? undefined : agent),
      entries,
    };
  });
};

const groupResponses = (
  rows: readonly ResponseEvidence[],
  agentDetail: boolean
) =>
  groupResponseRows(rows, agentDetail).map(({ entries, ...group }) => ({
    ...group,
    ...responseTotals(entries),
  }));

/** The one Dispatch role of a group's records, `host` for host records; records that disagree, or lack the field, give `unknown`. */
const groupDispatchRole = (
  entries: readonly {
    role?: string;
    dispatchRole?: DispatchRole | undefined;
  }[]
): RoleLabel => {
  const roles = new Set<RoleLabel>(
    entries.map((entry) =>
      entry.role === "host" ? "host" : (entry.dispatchRole ?? "unknown")
    )
  );

  const [only] = roles;

  return roles.size === 1 && only !== undefined ? only : "unknown";
};

/** The entries' summed cost; `undefined` unless each entry has complete counters and every model priced. */
const entriesCostOf = (
  entries: readonly ResponseEvidence[],
  pricer: Pricer | undefined
): Cost | undefined => {
  if (pricer === undefined || entries.length === 0) {
    return undefined;
  }

  const costs = entries.flatMap((entry) => {
    const models = Object.entries(entry.models ?? {});

    if (entry.coverage !== "complete" || models.length === 0) {
      return [];
    }

    const unitCosts = models.map(([model, usage]) =>
      priceUnitFor(
        pricer,
        model,
        usage,
        entry.reasoningInOutput,
        entry.startedAt
      )
    );

    return unitCosts.every((cost) => cost.priced) ? [sumCost(unitCosts)] : [];
  });

  return costs.length === entries.length ? sumCost(costs) : undefined;
};

/** The model with the largest billed-token share over the entries, whatever its effort. */
const modelOfEntries = (entries: readonly ResponseEvidence[]): TextValue => {
  const tokens = new Map<string, number>();

  for (const entry of entries) {
    for (const [key, usage] of Object.entries(entry.models ?? {})) {
      const { model } = splitUsageKey(key);

      tokens.set(
        model,
        (tokens.get(model) ?? 0) + billedTokens(usage, entry.reasoningInOutput)
      );
    }
  }

  const [best] = [...tokens].toSorted(
    ([a, x], [b, y]) => y - x || (a < b ? -1 : 1)
  );

  return best === undefined
    ? { state: "unavailable" }
    : { state: "value", value: best[0] };
};

const midOrNone = (cost: Cost | undefined) =>
  cost?.priced === true ? midOf(cost) : undefined;

const turnsOf = (count: CountValue) =>
  count.state === "exact" || count.state === "lowerBound" ? count.value : 0;

const tokensOf = (units: readonly Unit[]) =>
  units.reduce(
    (n, u) => n + (u.usage ? billedTokens(u.usage, u.reasoningInOutput) : 0),
    0
  );

/** LLM turns of the units, one extra unmeasured unit per launch with an unrecorded step. */
const unitTurnsOf = (units: readonly Unit[]) =>
  countOf(
    units.map((u) => u.usage?.turns),
    unrecordedOf(units)
  );

/** The cost and usage values of a host or subagent agent row, from its own entries. */
const entriesUsageOf = (
  entries: readonly ResponseEvidence[],
  pricer: Pricer | undefined
) => {
  const samples = entries.map((entry) =>
    Object.values(entry.models ?? {}).map((usage) => ({
      usage,
      reasoningInOutput: entry.reasoningInOutput,
    }))
  );

  const incomplete = entries.filter(
    (entry, i) =>
      entry.coverage !== "complete" && defined(samples[i]).length > 0
  ).length;

  return {
    cost: entriesCostOf(entries, pricer),
    tokens: countOf(
      samples.map((own) =>
        own.length > 0
          ? own.reduce(
              (n, s) => n + billedTokens(s.usage, s.reasoningInOutput),
              0
            )
          : undefined
      ),
      incomplete
    ),
    cacheHit: cacheHitOf(
      samples.flat(),
      entries.some((entry) => entry.coverage !== "complete")
    ),
    llmTurns: countOf(entries.map((entry) => entry.observed)),
  };
};

/** The cost and usage values of a delegate agent row, from the units of its launches; its cost needs every unit priced. */
const launchUsageOf = (units: readonly Unit[]) => {
  const costs = costsOf(units);

  return {
    cost:
      units.length > 0 &&
      costs.length === units.length &&
      costs.every((c) => c.priced)
        ? sumCost(costs)
        : undefined,
    tokens: countOf(
      units.map((u) => (u.usage ? tokensOf([u]) : undefined)),
      unrecordedOf(units)
    ),
    cacheHit: cacheHitOf(units),
    llmTurns: unitTurnsOf(units),
  };
};

/** The rendered response groups: the stored totals, with each count as a count value over the group's rows. An agent-detail group also holds its model, cost and usage, and those groups sort by cost midpoint (unpriced last), then observed turns. */
export const responseTableGroups = (
  rows: readonly ResponseEvidence[],
  agentDetail: boolean,
  pricer?: Pricer,
  units: readonly Unit[] = []
) => {
  const rowGroups = groupResponseRows(rows, agentDetail);

  // A label with one delegate group takes all its units; a label with several splits them by stage.
  const delegateUnitsOf = (agent: string | undefined, stage: string) => {
    const split =
      rowGroups.filter((g) => g.role === "delegate" && g.agent === agent)
        .length > 1;

    return units.filter(
      (u) =>
        u.launch !== undefined &&
        u.agent !== undefined &&
        u.agent === agent &&
        (!split || (u.stage === DASH ? "unattributed" : u.stage) === stage)
    );
  };

  const groups = rowGroups.map(({ entries, ...group }) => ({
    ...group,
    ...responseTotals(entries),
    observed: countOf(entries.map((entry) => entry.observed)),
    toolCalls: countOf(entries.map((entry) => entry.toolCalls)),
    toolTurns: countOf(entries.map((entry) => entry.toolTurns)),
    dispatchRole: groupDispatchRole(entries),
    model: modelOfEntries(entries),
    ...(group.role === "delegate"
      ? launchUsageOf(delegateUnitsOf(group.agent, group.stage))
      : entriesUsageOf(entries, pricer)),
    entries,
  }));

  return agentDetail
    ? groups.toSorted(
        (a, b) =>
          (midOrNone(b.cost) ?? -1) - (midOrNone(a.cost) ?? -1) ||
          turnsOf(b.observed) - turnsOf(a.observed)
      )
    : groups;
};

/** The labelled identities of the rows, each with its records, in first-seen order. */
const identityGroupsOf = (rows: readonly ResponseEvidence[]) => {
  const identities = new Map<
    string,
    { run: number; id: string; entries: ResponseEvidence[] }
  >();

  for (const entry of rows) {
    if (entry.run === undefined || entry.id === undefined) {
      continue;
    }

    const key = `${entry.run}\0${entry.id}`;

    const identity = identities.get(key) ?? {
      run: entry.run,
      id: entry.id,
      entries: [],
    };

    identity.entries.push(entry);
    identities.set(key, identity);
  }

  return [...identities.values()];
};

/** Each labelled identity of each run: its Dispatch role, and its cost over all its records when every one is priced. A delegate's subagent has no cost. */
const agentRowsOf = (
  rows: readonly ResponseEvidence[],
  pricer: Pricer | undefined
): AgentRow[] =>
  identityGroupsOf(rows).map(({ run, id, entries }) => {
    const counted = entries.filter(
      (entry) => entry.id?.startsWith(DELEGATE_CHILD_PREFIX) !== true
    );

    const cost = entriesCostOf(counted, pricer);

    return {
      run,
      id,
      dispatchRole: groupDispatchRole(entries),
      ...opt("cost", cost),
      costPartial: cost === undefined || counted.length < entries.length,
    };
  });

/** The record's host rows' shared `reasoningInOutput`; undefined when they disagree or set none. */
const hostReasoningInOutput = (record: HostRecord) => {
  const values = new Set(record?.rows.map((r) => r.reasoningInOutput));

  return values.size === 1 ? [...values][0] : undefined;
};

/** The no-label count: identities past the label cap, a lower bound while a record that may hold more is unmeasured. */
const noLabelCountOf = (unlabelled: {
  identities: number;
  unmeasured: number;
}): CountValue =>
  unlabelled.unmeasured === 0
    ? { state: "exact", value: unlabelled.identities }
    : {
        state: "lowerBound",
        value: unlabelled.identities,
        unmeasured: unlabelled.unmeasured,
      };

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

const hasPartialCost = (unit: Unit) =>
  (unit.coverage?.length ?? 0) > 0 || unit.cost?.priced === false;

/** The review keys of a run with their round numbers, records and cap; the last recorded cap wins, as in H2, and round.json supplies it even when no findings.json exists. */
const reviewRoundsOf = (run: RunFacts) => {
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

const sumCostValues = (values: readonly CostValue[]): CostValue => {
  const priced = values.filter((v) => "low" in v);

  return priced.length === 0
    ? { state: "unavailable" }
    : {
        low: priced.reduce((n, v) => n + v.low, 0),
        high: priced.reduce((n, v) => n + v.high, 0),
      };
};

const costShareOf = (
  cost: CostValue,
  total: Cost,
  partial: boolean
): RatioValue =>
  "low" in cost && total.priced && midOf(total) > 0
    ? {
        state: "exact",
        value: midOf(cost) / midOf(total),
        partial,
      }
    : UNAVAILABLE_RATIO;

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
      const past =
        cap === undefined
          ? round >= DIAGNOSTIC_THRESHOLDS.reviewRounds
          : round > cap;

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

const recoveryOf = (runs: readonly RunFacts[], pricer?: Pricer) => {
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

/** Efficiency from sanitized observations. Ratios use only events with paired input. */
export const efficiencyOf = (runs: readonly RunFacts[], pricer?: Pricer) => {
  const { rows: responses, unlabelled } = responseEvidence(runs);

  const {
    observed,
    matchedObserved,
    coverage: responseCoverage,
    matchedUncachedInput,
    uncachedInputPerResponse,
  } = responseTotals(responses);

  const rounds = runs.flatMap((run) => run.reviews);

  const recurring =
    rounds.length && rounds.every((round) => round.recurring !== undefined)
      ? (sum(rounds.map((round) => round.recurring)) ?? null)
      : null;

  return {
    responseEvents: {
      observed,
      matchedObserved,
      coverage: responseCoverage,
      byStageRole: groupResponses(responses, false),
    },
    matchedUncachedInput,
    uncachedInputPerResponse,
    responses,
    agents: {
      rows: agentRowsOf(responses, pricer),
      noLabel: noLabelCountOf(unlabelled),
    },
    recovery: recoveryOf(runs, pricer),
    criticalPath: runs.flatMap((run) =>
      (run.roundTiming ?? []).map((round) => {
        const { critical, wallMs, lowerBound } = roundSpanOf(round);
        const exact = critical !== undefined && !lowerBound;

        return {
          review: round.review,
          round: round.round,
          elapsedMs: exact ? defined(wallMs) : null,
          finishingSlot: exact ? critical.name : null,
        };
      })
    ),
    reviewOutcomes: rounds.length
      ? {
          rounds: rounds.length,
          accepted: sum(rounds.map((round) => round.accepted)),
          rejected: sum(rounds.map((round) => round.rejected)),
          recurring,
        }
      : null,
  };
};

interface Foldable {
  units: readonly Unit[];
  tokens: number;
  key: string;
}

export const FOLD_ORDER = [
  "responses",
  "timing",
  "workload",
  "copilot",
  "phase",
  "stage",
  "platform",
  "health",
  "yield",
  "tiers",
] as const;

type FoldTable = (typeof FOLD_ORDER)[number];

export type Fold = Partial<Record<FoldTable, number>>;

/** Keeps the `keep` best-ranked rows (high cost, low cost, tokens, key; unpriced counts 0) in normal order and merges the rest into one trailing row. */
export const foldTable = <R extends Foldable>(
  rows: readonly R[],
  keep: number | undefined,
  merge: (rest: R[]) => R,
  pinned: (row: R) => boolean = () => false
) => {
  const free = rows.filter((r) => !pinned(r));

  if (keep === undefined || keep >= free.length) {
    return [...rows];
  }

  const best = free
    .map((r) => ({ r, c: sumCost(r.units.flatMap((u) => u.cost ?? [])) }))
    .toSorted(
      (a, b) =>
        b.c.high - a.c.high ||
        b.c.low - a.c.low ||
        b.r.tokens - a.r.tokens ||
        (a.r.key < b.r.key ? -1 : 1)
    );

  const kept = new Set(best.slice(0, keep).map(({ r }) => r));

  return [
    ...rows.filter((r) => pinned(r) || kept.has(r)),
    merge(free.filter((r) => !kept.has(r))),
  ];
};

export const smaller = (rest: readonly unknown[]) =>
  `${rest.length} smaller rows`;

type PhaseRow = Foldable & {
  run: number;
  label: string;
  phase: string;
  outcome?: string;
  timing: readonly (number | undefined)[];
  items: readonly InvocationFacts[];
  pinned: boolean;
};

const UNNAMED_AGENT = "Unnamed or folded";

/** A per-turn cell as a ratio value: `partial` unless every row of the group is a complete count. */
const perTurnRatio = (
  value: number | null,
  coverage: ResponseCoverage
): RatioValue =>
  value === null
    ? UNAVAILABLE_RATIO
    : { state: "exact", value, partial: coverage !== "complete" };

/** The values of one agent-table row, from the same group that `responseCells` formats. */
const agentResponseValuesOf = (
  g: ReturnType<typeof responseTableGroups>[number]
): AgentResponseRowValues => ({
  stage: g.stage,
  role: g.role,
  basis: g.basis,
  agent:
    g.agent === undefined || g.agent === UNNAMED_AGENT
      ? { state: "notApplicable" }
      : { state: "value", value: g.agent },
  dispatchRole: g.dispatchRole,
  observed: g.observed,
  coverage: g.coverage,
  matchedObserved: countOf([g.matchedObserved ?? undefined]),
  matchedUncachedInput: countOf([g.matchedUncachedInput ?? undefined]),
  newInputPerTurn: perTurnRatio(g.newInputPerResponse, g.coverage),
  model: g.model,
  cost: costValueOf(g.cost),
  tokens: g.tokens,
  cacheHit: g.cacheHit,
  llmTurns: g.llmTurns,
  toolCalls: g.toolCalls,
  toolTurns: g.toolTurns,
});

const overviewPhase = (p: PhaseFacts) => {
  if (reviewSubjectKey(p.key) !== undefined) {
    return `${p.name} · ${p.key}`;
  }

  return p.key === p.name || p.key === p.name.replaceAll(" ", "-")
    ? p.name
    : `${p.name} · ${p.key}`;
};

/** The review name shared by the `Rounds past cap` bullet and the review-choice lines. */
const reviewLabel = (run: RunFacts, key: string) =>
  reviewSubjectKey(key) ?? phaseName(run, key);

/** A row's runtime: the summed span of its launches, a lower bound when some launch has none, unavailable when none has. */
const yieldRuntimeOf = (
  launches: number,
  untimed: number,
  ms: number
): CountValue => {
  if (untimed === launches) {
    return UNAVAILABLE_COUNT;
  }

  return untimed
    ? { state: "lowerBound", value: ms, unmeasured: untimed }
    : { state: "exact", value: ms };
};

/** The value of the `Cost / accepted` cell: no meaning on a tool row or with no accepted finding. */
const costPerAcceptedValueOf = (
  accepted: number,
  isToolRow: boolean,
  totalCost: Cost
): ReviewYieldRowValues["costPerAccepted"] => {
  if (isToolRow || accepted === 0) {
    return { state: "notApplicable" };
  }

  return totalCost.priced
    ? { low: totalCost.low / accepted, high: totalCost.high / accepted }
    : { state: "unavailable" };
};

export const appendixPlatformOf = (i: InvocationFacts) => {
  if (i.surface === "native") {
    return `${i.platform} (native)`;
  }

  if (hasText(i.mode) && i.mode !== "cli") {
    return `${i.platform} (${i.mode})`;
  }

  return i.platform;
};

const appendixIdentityOf = (
  i: InvocationFacts,
  review: boolean,
  ordinal: number | undefined
) => {
  if (hasText(i.subject)) {
    return review
      ? ` · launch ${i.subject}/${ordinal ?? DASH}`
      : ` · subject ${i.subject} · launch ${ordinal ?? DASH}`;
  }

  return ordinal === undefined ? "" : ` · launch ${ordinal}`;
};

const nativeStateOf = (outcome: string) => {
  if (outcome === "ok") {
    return "completed";
  }

  return outcome === "native-pending" ? "pending" : "unavailable";
};

export const appendixOutcomeCellOf = (i: InvocationFacts) => {
  const suffix = [
    i.nudge === true ? " · nudge" : "",
    i.wrapUp === true ? " · wrapUp" : "",
    hasText(i.validationOutcome) ? ` · validation ${i.validationOutcome}` : "",
    hasText(i.routingOutcome) ? ` · routing ${i.routingOutcome}` : "",
    i.slotState === undefined ? "" : ` · slot ${i.slotState}`,
    i.outcome !== "ok" && (i.lifecycleSteps?.length ?? 0) > 0
      ? ` · lifecycle ${(i.lifecycleSteps ?? []).map((s) => `${s.step} ${s.outcome} ${s.elapsedMs}/${s.budgetMs} ms`).join(", ")}`
      : "",
    i.launched ? "" : " (not launched)",
  ].join("");

  return i.surface === "native"
    ? `native ${i.nativeState ?? nativeStateOf(i.outcome)}`
    : `${i.outcome}${suffix}`;
};

/** The Phase cell of an appendix row: the phase name, its identity and its slot. */
export const appendixPhaseOf = (run: RunFacts, i: InvocationFacts) => {
  const review = reviewSubjectKey(i.phase) !== undefined;

  const ordinal =
    i.attempt !== undefined && i.attempt > 0 ? i.attempt : undefined;

  return (
    phaseName(run, i.phase) +
    appendixIdentityOf(i, review, ordinal) +
    (hasText(i.slot) ? ` · slot ${i.slot}` : "")
  );
};

/** The Model cell of an appendix row; a reported model that differs from the configured one is named. */
export const appendixModelOf = (i: InvocationFacts) => {
  const reported = i.reportedModels ?? [];

  const reportedDiffers =
    reported.length > 0 && !(reported.length === 1 && reported[0] === i.model);

  return reportedDiffers
    ? `${i.model} (reported: ${reported.join(", ")})`
    : i.model;
};

/** One row per invocation of each run, in the order the appendix prints them; the cells come from the same helpers. */
const invocationRowsOf = (runs: readonly RunFacts[]): InvocationRowValues[] =>
  runs.flatMap((run, index) =>
    run.invocations.map((i, attemptIndex): InvocationRowValues => ({
      run: index + 1,
      id: String(attemptIndex + 1),
      phase: appendixPhaseOf(run, i),
      platform: appendixPlatformOf(i),
      model: appendixModelOf(i),
      effort: hasText(i.effort)
        ? { state: "value", value: i.effort }
        : UNAVAILABLE_TEXT,
      durationMs:
        i.durationMs === undefined
          ? UNAVAILABLE_COUNT
          : { state: "exact", value: i.durationMs },
      outcome: appendixOutcomeCellOf(i),
    }))
  );

const isGrounding = (o: RetroObservation) => o.id.startsWith("grounding-");

// SECTION: Report sections

/** The phase timing columns, in table order. */
const PHASE_TIMING_KEYS = ["wallMs", "driverMs", "hostMs", "userMs"] as const;

const unitGroupOf = (u: Unit, key: string) => {
  const units: Unit[] = [];

  return {
    key,
    stage: u.stage,
    platform: u.platform,
    role: u.role,
    model: u.model,
    effort: u.effort,
    configured: u.configured,
    advisor: u.advisor === true,
    units,
    tokens: 0,
  };
};

/** Row units grouped by stage, platform, role, model, effort, configured flag and advisor flag, in first-seen order; `byAgent` also splits them by agent and Dispatch role. */
const unitGroupsOf = (units: readonly Unit[], byAgent = false) => {
  const groups = new Map<string, ReturnType<typeof unitGroupOf>>();

  for (const u of units) {
    if (!u.row) {
      continue;
    }

    const key = [
      u.stage,
      u.platform,
      u.role,
      u.model,
      u.effort,
      String(u.configured),
      String(u.advisor === true),
      ...(byAgent ? [u.agent ?? "", u.dispatchRole ?? ""] : []),
    ].join("\0");

    const group = groups.get(key) ?? unitGroupOf(u, key);
    group.units.push(u);

    if (u.usage) {
      group.tokens += billedTokens(u.usage, u.reasoningInOutput);
    }

    groups.set(key, group);
  }

  return [...groups.values()];
};

/** The sum of a remainder's printed shares; a remainder with no numeric share keeps the state its groups share. */
const sharesSumOf = (
  shares: readonly (number | typeof NA | null)[]
): number | typeof NA | null => {
  const parts = shares.filter((s) => typeof s === "number");

  if (parts.length > 0) {
    return parts.reduce((n, s) => n + s, 0);
  }

  return shares.includes(NA) ? NA : null;
};

const roleLabelOf = (u: Unit): RoleLabel =>
  u.role === "host" ? "host" : (u.dispatchRole ?? "unknown");

const unitsBy = (units: readonly Unit[], keyOf: (u: Unit) => string) => {
  const groups = new Map<string, Unit[]>();

  for (const u of units) {
    const key = keyOf(u);
    const own = groups.get(key);

    if (own) {
      own.push(u);
    } else {
      groups.set(key, [u]);
    }
  }

  return groups;
};

const costBasisOf = (units: readonly Unit[]) => ({
  cost: sumCost(costsOf(units)),
  tokens: tokensOf(units),
  hasUsage: units.some((u) => u.usage),
});

const shareRank = (share: number | string | null) =>
  typeof share === "number" ? share : -1;

/** Each value of `keyOf` with its share of the units' cost midpoint, or of their tokens when unpriced, largest first. */
const breakdownOf = (units: readonly Unit[], keyOf: (u: Unit) => string) => {
  const groups = [...unitsBy(units, keyOf).values()];
  const shares = computeShares(groups.map(costBasisOf));

  return groups
    .map((own, i) => ({ first: defined(own[0]), share: shares[i] ?? null }))
    .toSorted((a, b) => shareRank(b.share) - shareRank(a.share));
};

// NOTE: Delegates group by platform, model and effort; a host or subagent by its label, else by run, platform, role and Dispatch role.
const driverKeyOf = (u: Unit) => {
  if (u.launch !== undefined) {
    return ["delegate", u.platform, u.model, u.effort].join("\0");
  }

  return (
    u.agent === undefined
      ? ["unlabelled", u.runPrefix, u.platform, u.role, u.dispatchRole]
      : ["agent", u.agent, u.platform, u.role]
  ).join("\0");
};

/** The rebuilds of the units: `undefined` where none rebuilt and a unit cannot show it. */
const rebuildTotalOf = (units: readonly Unit[]) => {
  const tallies = units.flatMap((u) => u.rebuilds ?? []);
  const count = tallies.reduce((n, t) => n + t.count, 0);

  return count === 0 && (tallies.length === 0 || tallies.length < units.length)
    ? undefined
    : {
        count,
        longestWaitMs: Math.max(...tallies.map((t) => t.longestWaitMs)),
        cost:
          count === 0
            ? {
                low: 0,
                high: 0,
                priced: true,
                reasons: new Set<CostReason>(),
              }
            : sumCost(units.flatMap((u) => u.rebuildCost ?? [])),
      };
};

const rebuildValuesOf = (
  total: ReturnType<typeof rebuildTotalOf>
): RebuildValues => ({
  cost: costValueOf(total?.cost),
  count: countOf([total?.count]),
  longestWaitMs:
    total?.count === 0 ? NOT_APPLICABLE_COUNT : countOf([total?.longestWaitMs]),
});

/** A host or subagent row's name: its label, else its role after the run prefix. */
const agentNameOf = (u: Unit) =>
  u.agent ?? `${u.runPrefix ?? ""}${u.role} (no label)`;

const driverOf = (key: string, units: Unit[]) => {
  const first = defined(units[0]);
  const launches = new Set(units.flatMap((u) => u.launch ?? [])).size;
  const delegate = launches > 0;

  return {
    key,
    agent: delegate ? `delegate ×${launches}` : agentNameOf(first),
    role: delegate ? "delegate" : first.role,
    platform: first.platform,
    dispatchRoles: [...new Set(units.map(roleLabelOf))],
    tiers: [...new Set(units.map(tierOf))],
    launches: delegate
      ? ({ state: "exact", value: launches } as const)
      : NOT_APPLICABLE_COUNT,
    models: breakdownOf(units, (u) =>
      [u.model, u.effort, u.configured, u.advisor === true].join("\0")
    ).map(({ first: u, share }) => ({
      model: u.model,
      effort: u.effort,
      configured: u.configured,
      advisor: u.advisor === true,
      share,
    })),
    stages: breakdownOf(units, (u) => u.stage).map(({ first: u, share }) => ({
      stage: u.stage,
      share,
    })),
    units,
    ...costBasisOf(units),
  };
};

/** The rebuild cost of one run and the host or subagent that paid most of it; only host units hold a tally. */
const rebuildContextOf = (units: readonly Unit[]) => {
  const own = units.filter((u) => u.rebuilds !== undefined);
  const cost = rebuildTotalOf(own)?.cost;

  const [top] = [...unitsBy(own, driverKeyOf).values()]
    .flatMap((agentUnits) => {
      const total = rebuildTotalOf(agentUnits);
      const first = defined(agentUnits[0]);

      return total?.cost.priced === true ? [{ first, ...total }] : [];
    })
    .toSorted((a, b) => midOf(b.cost) - midOf(a.cost));

  return cost === undefined || top === undefined
    ? {}
    : {
        rebuild: {
          cost,
          agent: {
            id: agentNameOf(top.first),
            dispatchRole: roleLabelOf(top.first),
            cost: top.cost,
            count: top.count,
            longestWaitMs: top.longestWaitMs,
          },
        },
      };
};

/** Priced entries by cost midpoint, then unpriced ones by tokens, each with its share and cumulative share. */
const rankByCost = <
  T extends { key: string; cost: Cost; tokens: number; hasUsage: boolean },
>(
  entries: readonly T[]
) => {
  const byTokens = (a: T, b: T) =>
    b.tokens - a.tokens || a.key.localeCompare(b.key);

  // NOTE: With no priced entry, the priced half is empty and every entry sorts by tokens.
  const ordered = [
    ...entries
      .filter((g) => g.cost.priced)
      .toSorted((a, b) => midOf(b.cost) - midOf(a.cost) || byTokens(a, b)),
    ...entries.filter((g) => !g.cost.priced).toSorted(byTokens),
  ];

  const shares = computeShares(ordered);
  let running = 0;

  const cumulative = shares.map((share) =>
    typeof share === "number" ? (running += share) : share
  );

  return { ordered, shares, cumulative };
};

const tokenCountOf = (g: { hasUsage: boolean; tokens: number }): CountValue =>
  g.hasUsage ? { state: "exact", value: g.tokens } : UNAVAILABLE_COUNT;

/** The groups of all drivers, ranked together; each names the driver that holds it. */
const driverGroupsOf = (drivers: readonly { key: string; units: Unit[] }[]) => {
  const { ordered, shares, cumulative } = rankByCost(
    drivers.flatMap((driver) =>
      unitGroupsOf(driver.units, true).map((g) => ({
        ...g,
        ...costBasisOf(g.units),
        driver: driver.key,
      }))
    )
  );

  return ordered.map((g, idx) => {
    const first = defined(g.units[0]);

    const value: CostDriverGroupValues = {
      stage: g.stage,
      platform: g.platform,
      role: g.role,
      agent: first.agent ?? DASH,
      dispatchRole: roleLabelOf(first),
      tier: tierOf(first),
      model: g.model,
      effort: g.effort,
      configured: g.configured,
      advisor: g.advisor,
      cost: costValueOf(g.cost),
      share: shareValueOf(shares[idx] ?? null),
      cumulativeShare: shareValueOf(cumulative[idx] ?? null),
      tokens: tokenCountOf(g),
      cacheHit: cacheHitOf(g.units),
      llmTurns: unitTurnsOf(g.units),
    };

    return { driver: g.driver, value };
  });
};

const costPartOf = (part: { low: number; high: number } | undefined) =>
  part ?? ({ state: "unavailable" } as const);

/** Every cost driver, ranked by cost with unpriced drivers last by tokens, plus the rows the table prints: all of up to `driversAll` drivers, else rows to the cumulative share within the row bounds, and one remainder. `null` with no priced cost or tokens. */
export const costDriversOf = (units: readonly Unit[]) => {
  const all = [
    ...unitsBy(
      units.filter((u) => u.row),
      driverKeyOf
    ),
  ].map(([key, own]) => driverOf(key, own));

  const hasPriced = all.some((g) => g.cost.priced);
  const totalTokens = all.reduce((n, g) => n + g.tokens, 0);

  if (!hasPriced && totalTokens === 0) {
    return null;
  }

  const { ordered, shares, cumulative } = rankByCost(all);

  const reached = cumulative.findIndex(
    (c) => typeof c === "number" && c / 100 >= LIST_CAPS.driversShare
  );

  const printed =
    ordered.length <= LIST_CAPS.driversAll
      ? ordered.length
      : Math.min(
          LIST_CAPS.driversMax,
          Math.max(
            LIST_CAPS.driversMin,
            reached === -1 ? ordered.length : reached + 1
          )
        );

  const rest = ordered.slice(printed);
  const restUnits = rest.flatMap((g) => g.units);
  const restShare = sharesSumOf(shares.slice(printed));
  const unpriced = rest.filter((g) => !g.cost.priced).length;

  // The `N more` row has no identity cells; its numbers are over all the units it holds.
  const remainder =
    rest.length === 0
      ? []
      : [
          {
            group: {
              key: "",
              agent: `${rest.length} more${unpriced > 0 ? ` (${unpriced} unpriced)` : ""}`,
              role: NA,
              platform: NA,
              dispatchRoles: [],
              tiers: [],
              launches: NOT_APPLICABLE_COUNT,
              models: [],
              stages: [],
              units: restUnits,
              ...costBasisOf(restUnits),
            },
            share: restShare,
            cumulative:
              typeof restShare === "number" ? sharesSumOf(shares) : restShare,
          },
        ];

  const display = [
    ...ordered.slice(0, printed),
    ...remainder.map((r) => r.group),
  ].map((g) => ({ ...g, rebuilds: rebuildTotalOf(g.units) }));

  const groups = driverGroupsOf(ordered);

  return {
    display,
    shares: [...shares.slice(0, printed), ...remainder.map((r) => r.share)],
    cumulative: [
      ...cumulative.slice(0, printed),
      ...remainder.map((r) => r.cumulative),
    ],
    drivers: ordered.map((g, idx): CostDriverValues => ({
      agent: g.agent,
      role: g.role,
      platform: g.platform,
      dispatchRoles: g.dispatchRoles,
      tiers: g.tiers,
      launches: g.launches,
      cost: costValueOf(g.cost),
      parts: {
        input: costPartOf(g.cost.parts?.input),
        cacheWrite: costPartOf(g.cost.parts?.cacheWrite),
        cacheRead: costPartOf(g.cost.parts?.cacheRead),
        output: costPartOf(g.cost.parts?.output),
      },
      share: shareValueOf(shares[idx] ?? null),
      cumulativeShare: shareValueOf(cumulative[idx] ?? null),
      tokens: tokenCountOf(g),
      cacheHit: cacheHitOf(g.units),
      llmTurns: unitTurnsOf(g.units),
      models: g.models.map((m) => ({ ...m, share: shareValueOf(m.share) })),
      rebuilds: rebuildValuesOf(rebuildTotalOf(g.units)),
      stages: g.stages.map((s) => ({ ...s, share: shareValueOf(s.share) })),
      groups: groups.flatMap((entry) =>
        entry.driver === g.key ? [entry.value] : []
      ),
    })),
    more:
      rest.length > 0
        ? {
            count: rest.length,
            unpriced,
            byTier: TIERS.flatMap((tier) => {
              const own = restUnits.filter((u) => tierOf(u) === tier);

              return own.length > 0
                ? [{ tier, cost: sumCost(costsOf(own)) }]
                : [];
            }),
          }
        : undefined,
  };
};

/** A usage group of the stage token table; a merged row carries its own coverage text. */
const tokenRowOf = (g: ReturnType<typeof unitGroupOf>) => ({
  ...g,
  samples: unitSamples(g.units),
  measured: g.units.filter((u) => u.usage).length,
  launched: g.units.length,
  coverageReasons: new Set(g.units.flatMap((u) => u.coverage ?? [])),
  costNotes: new Set<string>(
    g.units.flatMap((u) => [...(u.cost?.reasons ?? [])])
  ),
});

export type TokenRow = ReturnType<typeof tokenRowOf> & { coverage?: string };

type PlatformRow = Foldable & {
  platform: string;
  samples: UsageSample[];
  segments: string[];
  costNotes: string[];
};

export const configuredModelOf = (
  model: string,
  configured: boolean | undefined,
  advisor?: boolean
) => {
  if (model === DASH) {
    return DASH;
  }

  const label = configured === true ? `${model} (configured)` : model;

  return advisor === true ? `${label} (advisor)` : label;
};

export const unique = (values: readonly string[]) =>
  [...new Set(values)].join(", ") || DASH;

export const omittedAtCap = (omitted: number) =>
  `+${omitted} omitted at the list cap`;

export const cappedText = (cut: { kept: readonly string[]; omitted: number }) =>
  [...cut.kept, ...(cut.omitted === 0 ? [] : [omittedAtCap(cut.omitted)])].join(
    ", "
  ) || DASH;

export const rateNotes = (units: readonly Unit[]) => {
  const notes = new Set<string>();

  for (const { cost } of units) {
    const basis = cost?.rateBasis;

    if (basis && (basis.origin === "override" || basis.match !== "generic")) {
      notes.add(
        `${basis.origin} ${basis.match} rate (${basis.effectiveDay ?? "base fallback"})`
      );
    }
  }

  const labels = [...notes].toSorted();

  return labels.length > 8
    ? [...labels.slice(0, 8), `${labels.length - 8} more rate bases`]
    : labels;
};

export const knownSourceNotes = (units: readonly Unit[]) =>
  [
    ...new Set(units.flatMap((u) => (u.usageSource ? [sourceOfUsage(u)] : []))),
  ].toSorted();

/** A delegate coverage cell: the measured launches of all launched, then any reasons for the rest. */
const measuredText = (
  count: number,
  launched: number,
  reasons: Iterable<string>
) => {
  const why = [...reasons].join(", ");

  return `${count}/${launched} measured${why ? ` (${why})` : ""}`;
};

/** The coverage cell of launched CLI invocations; `—` with none. */
export const delegateCoverageOf = (items: readonly InvocationFacts[]) => {
  const launched = items.filter((i) => i.surface === "cli" && i.launched);

  return launched.length
    ? measuredText(
        launched.filter((i) => measured(i)).length,
        launched.length,
        new Set(launched.flatMap((i) => i.coverage ?? []))
      )
    : DASH;
};

export const coverageRow = (r: TokenRow) =>
  [
    r.coverage ??
      (r.role === "delegate"
        ? measuredText(r.measured, r.launched, r.coverageReasons)
        : DASH),
    ...knownSourceNotes(r.units),
  ].join(" · ");

export const costNotesOf = (r: TokenRow) => [
  ...r.costNotes,
  ...rateNotes(r.units),
];

type RoundTiming = NonNullable<RunFacts["roundTiming"]>[number];

/** Why a slot with no valid attempt is unmeasured: a native slot without a matched span, else a killed, unended or unlaunched CLI attempt. */
const unmeasuredReasonOf = (
  attempts: RoundTiming["slots"][number]["attempts"]
): UnmeasuredReason => {
  if (attempts.some((a) => a.surface === "native")) {
    return "native without timing";
  }

  const started = attempts.filter((a) => a.startMs !== undefined);

  if (started.some((a) => a.wrapUp === true || a.outcome === "timeout")) {
    return "killed";
  }

  return started.length > 0 ? "no end" : "not launched";
};

/**
 * The one critical-path computation. A slot spans its earliest valid start to its latest valid end; the slot that ends last is critical,
 * and a round with an unmeasured slot marks it a lower bound. Offsets run from the round's first start, slack to the critical end.
 */
export const timingSlotsOf = (round: RoundTiming) => {
  const spans = round.slots.map(({ attempts }) => {
    const valid = attempts.flatMap((a) =>
      a.startMs !== undefined && a.endMs !== undefined && a.endMs >= a.startMs
        ? [{ start: a.startMs, end: a.endMs }]
        : []
    );

    return valid.length
      ? {
          start: Math.min(...valid.map((v) => v.start)),
          end: Math.max(...valid.map((v) => v.end)),
        }
      : undefined;
  });

  const timed = spans.flatMap((span) => span ?? []);
  const first = Math.min(...timed.map((span) => span.start));
  const last = Math.max(...timed.map((span) => span.end));
  const latest = spans.findIndex((span) => span?.end === last);

  return round.slots.map((slot, i) => {
    const span = spans[i];
    const critical = i === latest;

    return {
      slot:
        slot.responder === undefined
          ? slot.slot
          : `${slot.slot} → ${slot.responder}`,
      name: slot.slot,
      startOffsetMs: span && span.start - first,
      wallMs: span && span.end - span.start,
      slackMs: span && last - span.end,
      critical,
      lowerBound: critical && timed.length < spans.length,
      unmeasured: span ? undefined : unmeasuredReasonOf(slot.attempts),
    };
  });
};

/** A round's critical slot and its wall (first start to critical end); `lowerBound` when any slot is unmeasured. */
const roundSpanOf = (round: RoundTiming) => {
  const slots = timingSlotsOf(round);
  const critical = slots.find((slot) => slot.critical);

  return {
    critical,
    wallMs:
      critical && defined(critical.startOffsetMs) + defined(critical.wallMs),
    lowerBound: slots.some((slot) => slot.unmeasured !== undefined),
  };
};

const countCell = (n: number | undefined): CountValue =>
  n === undefined ? UNAVAILABLE_COUNT : { state: "exact", value: n };

/** The token classes of a row's usage samples; a class the samples lack is unavailable. */
const tokenClassesOf = (samples: UsageSample[]) => {
  const t = totals(samples);

  return {
    input: countCell(t?.input),
    cacheRead: countCell(t?.cacheRead),
    cacheWrite: countCell(t?.cacheWrite),
    output: countCell(t?.output),
    reasoning: countCell(t?.reasoning),
  };
};

/** The rows and list cuts of the sections below the Summary; `diagnostics-render.ts` formats them per fold. */
// oxlint-disable-next-line eslint/complexity -- section rows branch per run phase shape, review record presence, and unit-row coverage.
export const sectionsOf = (
  runs: readonly RunFacts[],
  efficiency: ReturnType<typeof efficiencyOf>,
  grounding: readonly (RetroObservation & { run: number })[],
  runUnits: readonly (readonly Unit[])[],
  pricer?: Pricer
) => {
  const allUnits = runUnits.flat();
  const phaseRows: PhaseRow[] = [];

  for (const [index, run] of runs.entries()) {
    const label = `${index + 1} · ${run.verb ?? DASH} · ${run.level ?? DASH}`;
    // A phase row holds delegate units only: host and subagent spend has no recorded phase, so the Stage table carries it.
    const units = defined(runUnits[index]).filter((u) => u.role === "delegate");

    const mkRow = (
      phase: string,
      outcome: string | undefined,
      timing: readonly (number | undefined)[],
      items: readonly InvocationFacts[],
      own: readonly Unit[],
      key?: string
    ) => ({
      run: index + 1,
      label,
      phase,
      ...opt("outcome", outcome),
      timing,
      items,
      units: own,
      tokens: totals(unitSamples(own))?.all ?? 0,
      key: `${index}\0${key ?? ""}`,
      pinned: key === undefined,
    });

    phaseRows.push(
      ...run.phases.map((p) =>
        mkRow(
          overviewPhase(p),
          p.outcome,
          PHASE_TIMING_KEYS.map((k) => p[k]),
          run.invocations.filter((i) => i.phase === p.key),
          units.filter((u) => u.phase === p.key),
          p.key
        )
      )
    );

    const known = (phase: string | undefined) =>
      run.phases.some((p) => p.key === phase);

    const unmatched = run.invocations.filter((i) => !known(i.phase));
    const before = units.filter((u) => !known(u.phase));

    if (before.length) {
      phaseRows.push(
        mkRow(
          "unattributed phase",
          undefined,
          [undefined, undefined, undefined, undefined],
          unmatched,
          before
        )
      );
    }

    if (run.phases.length !== 1 || unmatched.length || before.length) {
      phaseRows.push(
        mkRow(
          "all phases",
          run.outcome,
          PHASE_TIMING_KEYS.map((k) => sum(run.phases.map((p) => p[k]))),
          run.invocations,
          units
        )
      );
    }
  }

  const mergePhases = (rest: PhaseRow[]) => ({
    run: rest[0]?.run ?? 0,
    label: DASH,
    phase: smaller(rest),
    timing: PHASE_TIMING_KEYS.map((_, k) => sum(rest.map((r) => r.timing[k]))),
    items: rest.flatMap((r) => r.items),
    units: rest.flatMap((r) => r.units),
    tokens: 0,
    key: "",
    pinned: false,
  });

  const tokenRows: TokenRow[] = unitGroupsOf(allUnits)
    .map(tokenRowOf)
    .toSorted(
      (a, b) =>
        stageRank(a.stage) - stageRank(b.stage) ||
        a.platform.localeCompare(b.platform) ||
        ROLE_NAMES.indexOf(a.role) - ROLE_NAMES.indexOf(b.role) ||
        a.model.localeCompare(b.model) ||
        a.effort.localeCompare(b.effort)
    );

  const platforms = new Set([
    ...tokenRows.map((r) => r.platform),
    ...runs.flatMap((r) => (r.hostUsages ?? []).map((h) => h.platform ?? DASH)),
    ...allUnits.map((u) => u.platform),
  ]);

  const platformRows: PlatformRow[] = [];

  for (const platform of [...platforms].toSorted()) {
    const selected = tokenRows.filter((r) => r.platform === platform);

    const hosts = runs.flatMap((r) =>
      (r.hostUsages ?? []).filter((h) => (h.platform ?? DASH) === platform)
    );

    const segments: string[] = [];

    for (const role of HOST_ROLES) {
      const roleRows = selected.filter((r) => r.role === role);

      const roleNotes = hosts.flatMap((h) =>
        Object.entries(h.notes?.[role] ?? {})
      );

      const aggregated = new Map<string, number>();

      for (const [key, n] of roleNotes) {
        aggregated.set(key, (aggregated.get(key) ?? 0) + n);
      }

      const noteText = aggregated.size
        ? ` (${[...aggregated].map(([key, n]) => `${key} ${n}`).join(", ")})`
        : "";

      if (role === "host" && hosts.length) {
        const reasons = [
          ...new Set(
            hosts.flatMap((h) => (h.unavailable ? [h.unavailable] : []))
          ),
        ];

        if (roleRows.length) {
          segments.push(`host measured${noteText}`);
        }

        if (reasons.length) {
          segments.push(
            `host unavailable: ${reasons.join(", ")}${roleRows.length ? "" : noteText}`
          );
        } else if (!roleRows.length) {
          segments.push(`host unavailable: no usage records${noteText}`);
        }
      }

      if (role === "subagent" && (roleRows.length || aggregated.size)) {
        segments.push(
          `${roleRows.length ? "subagents measured" : "subagents not measured"}${noteText}`
        );
      }
    }

    const delegates = runs
      .flatMap((r) => r.invocations)
      .filter(
        (i) => i.platform === platform && i.surface === "cli" && i.launched
      );

    if (delegates.length) {
      segments.push(`delegates ${delegateCoverageOf(delegates)}`);
    }

    const mine = allUnits.filter((u) => u.platform === platform);

    const costNotes = [
      ...new Set(mine.flatMap((u) => [...(u.cost?.reasons ?? [])])),
    ];

    const samples = selected.flatMap((r) => r.samples);
    platformRows.push({
      platform,
      samples,
      segments,
      costNotes,
      units: mine,
      tokens: samples.reduce(
        (n, s) => n + billedTokens(s.usage, s.reasoningInOutput),
        0
      ),
      key: platform,
    });
  }

  const mergePlatforms = (rest: PlatformRow[]) => ({
    platform: smaller(rest),
    samples: rest.flatMap((r) => r.samples),
    segments: [...new Set(rest.flatMap((r) => r.segments))],
    costNotes: [...new Set(rest.flatMap((r) => r.costNotes))],
    units: rest.flatMap((r) => r.units),
    tokens: 0,
    key: "",
  });

  const mergeStages = (rest: TokenRow[]): TokenRow => {
    const delegates = rest.filter((r) => r.role === "delegate");

    const covReasons = new Set(rest.flatMap((r) => [...r.coverageReasons]));

    return {
      stage: smaller(rest),
      platform: DASH,
      role: DASH,
      model: DASH,
      effort: DASH,
      configured: false,
      advisor: false,
      samples: rest.flatMap((r) => r.samples),
      measured: 0,
      launched: 0,
      coverageReasons: new Set<CoverageReason>(),
      costNotes: new Set(rest.flatMap((r) => [...r.costNotes])),
      units: rest.flatMap((r) => r.units),
      tokens: 0,
      key: "",
      coverage: delegates.length
        ? measuredText(
            delegates.reduce((n, r) => n + r.measured, 0),
            delegates.reduce((n, r) => n + r.launched, 0),
            covReasons
          )
        : [...covReasons].join(", ") || DASH,
    };
  };

  // Review health data: issue keys are run-unique, so the runs' yield facts merge by union.
  const yieldBuckets = new Map<
    string,
    {
      row: YieldRowFacts;
      units: Unit[];
      held: Set<string>;
      runtimeMs: number;
      untimed: number;
      rounds: number;
      raised: SeverityCounts;
      attempts: YieldRowFacts["attempts"][number][];
    }
  >();

  const yieldIssues = new Map<string, YieldIssueFacts>();

  for (const run of runs) {
    const buckets = (run.reviewYield?.rows ?? []).map((row) => {
      const key = yieldRowKey(row);

      const bucket = yieldBuckets.get(key) ?? {
        row,
        units: [],
        held: new Set<string>(),
        runtimeMs: 0,
        untimed: 0,
        rounds: 0,
        raised: { MUST: 0, SHOULD: 0, CONSIDER: 0 },
        attempts: [],
      };

      yieldBuckets.set(key, bucket);
      bucket.attempts.push(...row.attempts);
      bucket.rounds += row.rounds;
      addSeverities(bucket.raised, row.raised);

      for (const attempt of row.attempts) {
        bucket.units.push(
          ...invocationUnits(
            {
              ...attempt,
              platform: row.platform,
              model: row.model ?? DASH,
              effort: row.effort,
            },
            "code review",
            undefined,
            pricer,
            run.startedAt
          )
        );

        const span =
          attempt.startMs === undefined || attempt.endMs === undefined
            ? -1
            : attempt.endMs - attempt.startMs;

        if (span < 0) {
          bucket.untimed += 1;
        } else {
          bucket.runtimeMs += span;
        }
      }

      return bucket;
    });

    for (const issue of run.reviewYield?.issues ?? []) {
      yieldIssues.set(issue.canonical, issue);

      for (const index of issue.rows) {
        buckets[index]?.held.add(issue.canonical);
      }
    }
  }

  const holders = new Map<string, number>();

  for (const { held } of yieldBuckets.values()) {
    for (const key of held) {
      holders.set(key, (holders.get(key) ?? 0) + 1);
    }
  }

  const rulingCount = (
    keys: Iterable<string>,
    ruling: "accepted" | "rejected"
  ) =>
    [...keys].filter((key) => yieldIssues.get(key)?.ruling === ruling).length;

  const yieldEntries = [...yieldBuckets.values()]
    .map((bucket) => {
      const { row, units, held, runtimeMs, untimed, attempts } = bucket;
      const isToolRow = row.kind === "tool";
      const totalCost = sumCost(units.flatMap((u) => u.cost ?? []));
      const accepted = rulingCount(held, "accepted");
      const exclusive = [...held].filter((key) => holders.get(key) === 1);

      const costPartial =
        attempts.some((a) => a.usage === undefined) ||
        units.some((u) => (u.coverage?.length ?? 0) > 0) ||
        units.some((u) => u.cost !== undefined && !u.cost.priced);

      const value: ReviewYieldRowValues = {
        platform:
          row.kind === "native" ? `${row.platform} (native)` : row.platform,
        model: isToolRow ? NA : (row.model ?? DASH),
        effort: row.effort ?? (isToolRow ? NA : DASH),
        unique: held.size,
        exclusive: exclusive.length,
        shared: held.size - exclusive.length,
        rounds: isToolRow
          ? { state: "notApplicable" }
          : { state: "exact", value: bucket.rounds },
        raised: isToolRow ? { state: "notApplicable" } : bucket.raised,
        accepted,
        rejected: rulingCount(held, "rejected"),
        runtimeMs: isToolRow
          ? { state: "notApplicable" }
          : yieldRuntimeOf(attempts.length, untimed, runtimeMs),
        cost: isToolRow ? { state: "notApplicable" } : costValueOf(totalCost),
        costPartial: totalCost.priced && costPartial,
        costPerAccepted: costPerAcceptedValueOf(accepted, isToolRow, totalCost),
      };

      return { units, totalCost, value };
    })
    .toSorted(
      (a, b) =>
        b.value.unique - a.value.unique ||
        b.value.accepted - a.value.accepted ||
        a.value.platform.localeCompare(b.value.platform) ||
        a.value.model.localeCompare(b.value.model) ||
        a.value.effort.localeCompare(b.value.effort)
    );

  const raisedTotal = { MUST: 0, SHOULD: 0, CONSIDER: 0 };

  for (const bucket of yieldBuckets.values()) {
    addSeverities(raisedTotal, bucket.raised);
  }

  const yieldTotal: ReviewYieldTotalValues = {
    unique: holders.size,
    raised: raisedTotal,
    accepted: rulingCount(holders.keys(), "accepted"),
    rejected: rulingCount(holders.keys(), "rejected"),
    unresolvedDuplicates: runs.reduce(
      (n, run) => n + (run.yieldIssues?.unresolved ?? 0),
      0
    ),
  };

  const timing = runs.flatMap((run, idx) =>
    (run.roundTiming ?? []).map((t) => ({ ...t, run: idx + 1 }))
  );

  const workload = runs.flatMap((run, idx) =>
    (run.roundWorkload ?? []).map((w) => ({ ...w, run: idx + 1 }))
  );

  const reviews = runs.flatMap((run) => run.reviews);

  const hasReviewHealth =
    reviews.length > 0 ||
    timing.length > 0 ||
    workload.length > 0 ||
    yieldEntries.length > 0 ||
    runs.some((run) => (run.reviewChoices?.length ?? 0) > 0);

  const pastCapRows: PastCapRowValues[] = [];
  const reviewKeys = new Set<string>();

  const roundEntries: {
    run: number;
    review: string;
    round: number;
    totalRounds: number;
    wallMs: number | undefined;
    lowerBound: boolean;
    hostTurns?: number;
    reviewerTurns?: number;
    reviewerTurnsUnmeasured?: number;
    accepted?: number;
    rejected?: number;
    recurring?: number;
  }[] = [];

  for (const [runIndex, run] of runs.entries()) {
    for (const {
      key: rk,
      reviews: rList,
      timed: tList,
      worked: wList,
      rounds: roundNums,
      cap,
    } of reviewRoundsOf(run)) {
      reviewKeys.add(`${runIndex}\0${rk}`);
      const totalRounds = Math.max(...roundNums);
      const review = reviewLabel(run, rk);

      const pastCap = roundNums.filter((rn) => cap !== undefined && rn > cap);

      if (cap !== undefined && pastCap.length) {
        const causes = capList(
          pastCap.map((rn) => ({
            round: rn,
            cause: rList.find((r) => r.round === rn)?.cause ?? "unrecorded",
          })),
          LIST_CAPS.entriesPerLine
        );

        pastCapRows.push({
          run: runIndex + 1,
          review,
          cap,
          rounds: causes.kept,
          omittedEntries: causes.omitted,
        });
      }

      for (const rn of roundNums) {
        const rev = rList.find((r) => r.round === rn);
        const wl = wList.find((w) => w.round === rn);
        const tm = tList.find((t) => t.round === rn);
        const span = tm && roundSpanOf(tm);

        roundEntries.push({
          run: runIndex + 1,
          review,
          round: rn,
          totalRounds,
          wallMs: span?.wallMs,
          lowerBound: span?.lowerBound ?? false,
          ...opt("hostTurns", wl?.hostTurns),
          ...opt("reviewerTurns", wl?.reviewerTurns),
          ...opt("reviewerTurnsUnmeasured", wl?.reviewerTurnsUnmeasured),
          ...opt("accepted", rev?.accepted),
          ...opt("rejected", rev?.rejected),
          ...opt("recurring", rev?.recurring),
        });
      }
    }
  }

  const pastCapCut = capList(pastCapRows, LIST_CAPS.roundsPastCapLines);

  // Fix choices and Step-backs lines interleave in print order; each kind keeps its own line cap.
  const choiceLines = runs.flatMap((run, runIndex) =>
    (run.reviewChoices ?? []).flatMap((choice) => {
      const review = reviewLabel(run, choice.phase);

      const steps = capList(
        choice.stepBacks.map((s) => ({ round: s.round, outcome: s.outcome })),
        LIST_CAPS.entriesPerLine
      );

      return [
        ...(choice.proposed || choice.alternative
          ? [
              {
                kind: "fix" as const,
                row: {
                  kind: "fix" as const,
                  run: runIndex + 1,
                  review,
                  proposed: choice.proposed,
                  alternative: choice.alternative,
                },
              },
            ]
          : []),
        ...(choice.stepBacks.length
          ? [
              {
                kind: "step-backs" as const,
                row: {
                  kind: "step-backs" as const,
                  run: runIndex + 1,
                  review,
                  steps: steps.kept,
                  omittedEntries: steps.omitted,
                },
              },
            ]
          : []),
      ];
    })
  );

  const fixCut = capList(
    choiceLines.filter((line) => line.kind === "fix"),
    LIST_CAPS.fixChoiceLines
  );

  const stepBackCut = capList(
    choiceLines.filter((line) => line.kind === "step-backs"),
    LIST_CAPS.stepBackLines
  );

  // Line objects are compared by identity: each kept line is one object of `choiceLines`.
  const keptChoices = new Set([...fixCut.kept, ...stepBackCut.kept]);

  const roundRows = roundEntries.map((e): ReviewRoundRowValues => ({
    run: e.run,
    review: e.review,
    round: e.round,
    totalRounds: e.totalRounds,
    wallMs: countOf([e.wallMs]),
    lowerBound: e.lowerBound,
    hostTurns: countOf([e.hostTurns]),
    reviewerTurns: reviewerCountOf([e]),
    accepted: countOf([e.accepted]),
    rejected: countOf([e.rejected]),
    recurring: countOf([e.recurring]),
  }));

  // The header counts of the Review health section, shared by its text and its JSON.
  const reviewHeader = {
    reviews: reviewKeys.size,
    rounds: roundEntries.length,
    hostTurns: countOf(roundEntries.map((e) => e.hostTurns)),
    reviewerTurns: reviewerCountOf(roundEntries),
  };

  const groundingCut = capList(grounding, LIST_CAPS.groundingRows);

  const responseAgentRows = responseTableGroups(
    efficiency.responses,
    true,
    pricer,
    runUnits.flat()
  );

  return {
    phaseRows,
    mergePhases,
    tokenRows,
    mergeStages,
    platformRows,
    mergePlatforms,
    yieldEntries,
    yieldTotal,
    timing,
    workload,
    hasReviewHealth,
    pastCapCut,
    choiceLines,
    keptChoices,
    roundRows,
    reviewHeader,
    reviewHealthValues: (fold: Fold): ReviewHealthValues => ({
      ...reviewHeader,
      roundRows: roundRows.slice(0, fold.health),
      yields: yieldEntries.slice(0, fold.yield).map((y) => y.value),
      yieldTotal,
      pastCap: pastCapCut.kept,
      choices: choiceLines.flatMap((line) =>
        keptChoices.has(line) ? [line.row] : []
      ),
    }),
    groundingCut,
    groundingValues: groundingCut.kept.map((g): GroundingRowValues => ({
      run: g.run,
      phase: g.id.slice("grounding-".length),
      evidence: g.evidence,
      assessment: g.impact,
      proposedChange: g.proposedFix,
    })),
    platformValues: (fold: Fold): TokenPlatformRowValues[] =>
      foldTable(platformRows, fold.platform, mergePlatforms).map((r) => ({
        platform: r.platform,
        ...tokenClassesOf(r.samples),
        coverage:
          [...r.segments, ...knownSourceNotes(r.units)].join(" · ") || DASH,
        costNotes: [...r.costNotes, ...rateNotes(r.units)],
        cost: costValueOf(sumCost(costsOf(r.units))),
      })),
    stageValues: (fold: Fold): TokenStageRowValues[] =>
      foldTable(tokenRows, fold.stage, mergeStages).map((r) => ({
        stage: r.stage,
        platform: r.platform,
        role: r.role,
        model: configuredModelOf(r.model, r.configured, r.advisor),
        effort:
          r.effort === DASH
            ? UNAVAILABLE_TEXT
            : { state: "value", value: r.effort },
        ...tokenClassesOf(r.samples),
        coverage: coverageRow(r),
        costNotes: costNotesOf(r),
        cost: costValueOf(sumCost(costsOf(r.units))),
      })),
    phaseValues: (fold: Fold): PhaseRowValues[] =>
      foldTable(phaseRows, fold.phase, mergePhases, (r) => r.pinned).map(
        (r) => {
          const t = tokenClassesOf(unitSamples(r.units));
          const [wallMs, driverMs, hostMs, userMs] = r.timing.map(countCell);

          return {
            run: r.run,
            phase: r.phase,
            outcome:
              r.outcome === undefined
                ? UNAVAILABLE_TEXT
                : { state: "value", value: r.outcome },
            wallMs: defined(wallMs),
            driverMs: defined(driverMs),
            hostMs: defined(hostMs),
            userMs: defined(userMs),
            invocations: r.items.length,
            input: t.input,
            cacheRead: t.cacheRead,
            cacheWrite: t.cacheWrite,
            output: t.output,
            coverage: delegateCoverageOf(r.items),
            cost: costValueOf(sumCost(costsOf(r.units))),
          };
        }
      ),
    timingValues: (fold: Fold): RoundTimingRowValues[] =>
      timing.slice(0, fold.timing).flatMap((round) =>
        timingSlotsOf(round).map((slot) => ({
          run: round.run,
          review: round.review,
          round: round.round,
          slot: slot.slot,
          startOffsetMs: countCell(slot.startOffsetMs),
          wallMs: countCell(slot.wallMs),
          slackMs: countCell(slot.slackMs),
          critical: slot.critical,
          lowerBound: slot.lowerBound,
          unmeasured: slot.unmeasured
            ? { state: "value", value: slot.unmeasured }
            : NOT_APPLICABLE_TEXT,
        }))
      ),
    workloadValues: (fold: Fold): RoundWorkloadRowValues[] =>
      workload.slice(0, fold.workload).map((round) => ({
        run: round.run,
        review: round.review,
        round: round.round,
        kind: round.kind ?? DASH,
        callsTotal: countCell(round.calls?.total),
        hostTokens: countCell(round.calls ? round.hostTokens : undefined),
        hostTurns: countCell(round.hostTurns),
        reviewerTurns: reviewerCountOf([round]),
      })),
    responseAgentRows,
    omitted: {
      groundingRows: groundingCut.omitted,
      roundsPastCapLines: pastCapCut.omitted,
      fixChoiceLines: fixCut.omitted,
      stepBackLines: stepBackCut.omitted,
    },
    counts: {
      responses: responseAgentRows.length,
      timing: timing.length,
      workload: workload.length,
      health: roundRows.length,
      yield: yieldEntries.length,
      stage: tokenRows.length,
      phase: phaseRows.filter((r) => !r.pinned).length,
      platform: platformRows.length,
    },
  };
};

export type Sections = ReturnType<typeof sectionsOf>;

/** Copilot accounting rows: host rows of Copilot runs, then the actors of each measured Copilot invocation. */
export const copilotRowsOf = (runs: readonly RunFacts[]) => {
  const values: {
    stage: string;
    role: string;
    agent?: string | undefined;
    model: string;
    effort?: string | null | undefined;
    depth?: number | undefined;
    copilot?: CopilotEvidence | undefined;
  }[] = [];

  for (const run of runs) {
    for (const record of run.hostUsages ?? []) {
      if (record.platform === "copilot") {
        for (const r of record.rows) {
          values.push({ ...r, depth: r.maxDepth });
        }
      }
    }

    for (const i of run.invocations) {
      if (i.platform === "copilot" && measured(i)) {
        const actors = i.usage?.actors ?? [];

        if (actors.length > 0) {
          for (const a of actors) {
            values.push({ ...a, stage: phaseName(run, i.phase) });
          }
        } else {
          values.push({
            stage: phaseName(run, i.phase),
            role: "delegate",
            model: i.model,
            effort: i.effort,
            copilot: i.usage?.copilot,
          });
        }
      }
    }
  }

  return values;
};

// SECTION: Report values

const textOf = (value: string | undefined): TextValue =>
  hasText(value) ? { state: "value", value } : UNAVAILABLE_TEXT;

/** The first non-empty value in run order. */
const firstText = (values: readonly (string | undefined)[]) =>
  textOf(values.find(hasText));

/** The `UTC day` of the rate basis: its days, `<n> rate days or base-rate fallbacks` past 8, or `undefined` with none. */
export const effectiveDayText = (days: readonly (string | null)[]) => {
  const labels = days.map((day) => day ?? "base-rate fallback");

  if (days.length > 8) {
    return `${days.length} rate days or base-rate fallbacks`;
  }

  return labels.join(", ") || undefined;
};

/** A group names an agent only when every unit of it carries the same label. */
const agentOf = (units: readonly Unit[]) => {
  const [agent, ...rest] = new Set(units.map((u) => u.agent));

  return agent !== undefined && rest.length === 0 ? { agent } : {};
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

/** One printed finding: the causes that share a heuristic and component, and their summed stake. */
export interface PrintedFinding {
  category: Category;
  stake: Stake;
  causes: [Finding, ...Finding[]];
}

/** The summed costs of the causes, else their summed times. */
const stakeSumOf = (causes: readonly Finding[]): Stake => {
  const costs = causes.flatMap((f) => ("low" in f.stake ? [f.stake] : []));

  if (costs.length > 0) {
    return {
      low: costs.reduce((n, c) => n + c.low, 0),
      high: costs.reduce((n, c) => n + c.high, 0),
    };
  }

  const ms = sum(causes.map((f) => ("ms" in f.stake ? f.stake.ms : undefined)));

  return ms === undefined ? { state: "unavailable" } : { ms };
};

// Costs rank above times, and times above findings with neither.
const stakeRankOf = (stake: Stake): [number, number] => {
  if ("low" in stake) {
    return [2, midOf(stake)];
  }

  return "ms" in stake ? [1, stake.ms] : [0, 0];
};

const byStake = (a: { stake: Stake }, b: { stake: Stake }) => {
  const [kindA, sizeA] = stakeRankOf(a.stake);
  const [kindB, sizeB] = stakeRankOf(b.stake);

  return kindB - kindA || sizeB - sizeA;
};

/** Merges the causes of one heuristic and component, the largest stake first and a retro finding standing alone, and ranks them by stake, then category, then the order raised. */
const printedFindingsOf = (raised: readonly Finding[]): PrintedFinding[] => {
  const groups = new Map<string, PrintedFinding["causes"]>();

  for (const [index, f] of raised.toSorted(byStake).entries()) {
    const key =
      f.source === "retro" ? String(index) : `${f.source}\0${f.component}`;

    const causes = groups.get(key);

    if (causes) {
      causes.push(f);
    } else {
      groups.set(key, [f]);
    }
  }

  return bySeverity(
    [...groups.values()].map((causes) => ({
      category: causes[0].category,
      stake: stakeSumOf(causes),
      causes,
    }))
  ).toSorted(byStake);
};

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
  const efficiency = efficiencyOf(runs, pricer);
  const { recovery } = efficiency;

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
      agents: efficiency.agents.rows.filter((a) => a.run === idx + 1),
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

  const sections = sectionsOf(runs, efficiency, grounding, runUnits, pricer);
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
      run.provenance ?? [{ version: run.version, build: run.build }]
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
    efficiency,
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
  const { runs, findings, efficiency, sections, drivers, counts } = data;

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
      rows: efficiency.agents.rows
        .filter((a) => keptAgents.has(`${a.run}\0${a.id}`))
        .map(agentValuesOf),
      noLabel: efficiency.agents.noLabel,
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
