import { sumCost } from "../../lib/pricing.ts";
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
  CopilotEvidence,
  Counters,
  CoverageReason,
  DiagnosticModelUsage,
  HostRole,
  HostUsageFacts,
  ResponseCoverage,
} from "../../lib/usage/rows.ts";
import { FAILURE_CLASSES } from "../types.ts";
import { defined } from "./defined.ts";
import {
  measured,
  opt,
  retroObservations,
  sanitizeFacts,
} from "./diagnostics-gates.ts";
import {
  bySeverity,
  NON_REVIEW_STAGES,
  phaseName,
  heuristics,
  reviewSubjectKey,
  sum,
} from "./diagnostics-heuristics.ts";
import {
  addYield,
  completeDelegateResponses,
  DASH,
  DELEGATE_CHILD_PREFIX,
  isSessionDelegate,
  LIST_CAPS,
  NA,
} from "./diagnostics-types.ts";
import type {
  AgentRow,
  AgentResponseRowValues,
  AgentRowValues,
  CostDriverValues,
  InvocationRowValues,
  PastCapRowValues,
  ReviewHealthValues,
  ReviewRoundRowValues,
  ReviewYieldRowValues,
  RoleCoverageValues,
  SummaryValues,
  CountValue,
  CostValue,
  DelegateResponseFacts,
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
  SlotYieldAttempt,
  SlotYieldFacts,
  TurnRowValues,
  Usage,
} from "./diagnostics-types.ts";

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

const midOf = (c: Cost) => (c.low + c.high) / 2;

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

/** LLM turns, tool calls and tool turns of turn rows, each with the same extra gap units. */
const usageCountsOf = (
  rows: readonly {
    usage?: { turns?: number; toolCalls?: number; toolTurns?: number };
  }[],
  extraUnmeasured = 0
) => ({
  llmTurns: countOf(
    rows.map((r) => r.usage?.turns),
    extraUnmeasured
  ),
  toolCalls: countOf(
    rows.map((r) => r.usage?.toolCalls),
    extraUnmeasured
  ),
  toolTurns: countOf(
    rows.map((r) => r.usage?.toolTurns),
    extraUnmeasured
  ),
});

// NOTE: Stored totals keep a number only from the exact state, so a lower bound never reaches a stored field.
const exactOf = (count: CountValue) =>
  count.state === "exact" ? count.value : undefined;

const addOmitted = (count: CountValue, extra: number): CountValue =>
  count.state === "exact" || count.state === "lowerBound"
    ? { ...count, value: count.value + extra }
    : count;

/** Attempt rows print only in the appendix, so a report that drops it counts its cited attempts as omitted. */
export const printedSourcesOf = (
  sources: FindingSources,
  appendixPrinted: boolean
): FindingSources =>
  sources.state === "notRecorded" || appendixPrinted
    ? sources
    : {
        ...sources,
        attempts: [],
        omitted: addOmitted(sources.omitted, sources.attempts.length),
      };

const hasAnyToken = (u: ModelUsage) =>
  u.input > 0 ||
  u.output > 0 ||
  (u.cacheWrite ?? 0) > 0 ||
  (u.reasoning ?? 0) > 0;

/** A cache share is partial when the scope is, a unit has no usage, or a unit has tokens and no cache-read counter. */
const cacheMissing = (
  units: readonly { usage?: ModelUsage | undefined }[],
  scopePartial: boolean
) =>
  scopePartial ||
  units.some(
    (u) => !u.usage || (u.usage.cacheRead === undefined && hasAnyToken(u.usage))
  );

// Usage rows that report a cache-read counter; the others make cache shares partial or unavailable.
const cacheReporting = (units: readonly { usage?: ModelUsage | undefined }[]) =>
  units.flatMap((u) => (u.usage?.cacheRead === undefined ? [] : [u.usage]));

const UNAVAILABLE_RATIO: RatioValue = { state: "unavailable" };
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

/** Cache-read tokens over the role's token total, which is `null` without a unit and 0 for a measured zero. */
const cacheReadShareOf = (
  units: readonly { usage?: ModelUsage | undefined }[],
  roleTokens: number | null,
  scopePartial: boolean
): RatioValue => {
  if (roleTokens === null) {
    return UNAVAILABLE_RATIO;
  }

  if (roleTokens === 0) {
    return NOT_APPLICABLE_RATIO;
  }

  const reporting = cacheReporting(units);

  if (!reporting.length) {
    return UNAVAILABLE_RATIO;
  }

  const cr = reporting.reduce((n, usage) => n + (usage.cacheRead ?? 0), 0);

  return {
    state: "exact",
    value: cr / roleTokens,
    partial: cacheMissing(units, scopePartial),
  };
};

/** The share cell as a count: its printed integer percentage, or the state that prints `—` or `n/a`. */
const shareValueOf = (share: number | typeof NA | null): CountValue => {
  if (share === NA) {
    return NOT_APPLICABLE_COUNT;
  }

  return share === null ? UNAVAILABLE_COUNT : { state: "exact", value: share };
};

export const usageSamples = (items: readonly InvocationFacts[]) =>
  items.flatMap((i) => {
    const usage = measured(i);

    return usage
      ? [
          {
            usage,
            reasoningInOutput: usage.reasoningInOutput,
          },
        ]
      : [];
  });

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
  cost: Cost | undefined;
  row: boolean;
}

interface TurnRow {
  platform: string;
  stage: string;
  role: string;
  usage?: ModelUsage;
  reasoningInOutput?: boolean;
  cost: Cost | undefined;
  limited?: boolean;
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

const invocationUnits = (
  i: Omit<SlotYieldAttempt, "effort" | "usage"> & {
    effort?: string | null | undefined;
    usage?: Usage | undefined;
    responses?: readonly DelegateResponseFacts[];
  },
  stage: string,
  phase: string | undefined,
  pricer: Pricer | undefined,
  onDate: string | undefined
) => {
  const out: Unit[] = [];
  const { usage } = i;
  const effort = i.effort ?? DASH;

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
      model,
      effort: effortName,
      configured,
      ...(cleanPart && { usage: cleanPart }),
      ...(!(usage?.reasoningInOutput === undefined) && {
        reasoningInOutput: usage.reasoningInOutput,
      }),
      ...opt("coverage", i.coverage),
      ...opt("usageSource", i.usageSource),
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

export const unitsOf = (run: RunFacts, pricer: Pricer | undefined) => {
  const out: Unit[] = [];

  for (const record of run.hostUsages ?? []) {
    for (const h of record.rows) {
      out.push({
        platform: record.platform ?? DASH,
        ...opt("phase", h.phase),
        stage: h.stage,
        role: h.role,
        model: h.model,
        effort: h.effort ?? DASH,
        configured: false,
        usage: h,
        ...(!(h.reasoningInOutput === undefined) && {
          reasoningInOutput: h.reasoningInOutput,
        }),
        row: true,
        cost: priceUnit(pricer, h.model, h, h.reasoningInOutput, run.startedAt),
      });
    }
  }

  for (const i of run.invocations) {
    if (i.surface !== "cli" || !i.launched) {
      continue;
    }

    out.push(
      ...invocationUnits(
        { ...i, usage: measured(i) },
        stageForPhase(run, i.phase),
        i.phase,
        pricer,
        run.startedAt
      )
    );
  }

  return out;
};

/** Unified turn rows across host, subagents, delegates, and delegate-child responses without duplicating cost/tokens. */
const turnRowsOf = (run: RunFacts, units: readonly Unit[]) => {
  const out: TurnRow[] = units.map((u) => ({
    platform: u.platform,
    stage: u.stage,
    role: u.role,
    ...(u.usage && { usage: u.usage }),
    ...(!(u.reasoningInOutput === undefined) && {
      reasoningInOutput: u.reasoningInOutput,
    }),
    cost: u.cost,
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

/** The values of a Role or Stage row; each field is the value its cell formats. */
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
});

const yieldModelOf = (
  kind: string,
  model: string | null | undefined,
  isToolRow: boolean
) => {
  if (kind === "native") {
    return "native";
  }

  return isToolRow ? NA : (model ?? DASH);
};

const ROLE_LABELS = {
  host: "Host",
  subagent: "Subagents",
  delegate: "Platform delegates",
} as const;

const isRole = (key: string): key is keyof typeof ROLE_LABELS =>
  Object.hasOwn(ROLE_LABELS, key);

const ROLE_KEYS = Object.keys(ROLE_LABELS).filter(isRole);
const ROLE_NAMES: readonly string[] = ROLE_KEYS;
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
    item.coverage?.includes("transcript unavailable") === true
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
  units = runs.flatMap((run) => unitsOf(run, pricer))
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
        agent: runCount > 1 ? `run ${index + 1} ${label}` : label,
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

      return registerResponse(entry, aliases, ordinals, runs.length, index);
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
      agentDetail ? (entry.agent ?? "Unnamed or folded") : "",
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

/** The one Dispatch role of a group's records; records that disagree, or lack the field, give `unknown`. */
const groupDispatchRole = (
  entries: readonly { dispatchRole?: DispatchRole | undefined }[]
): DispatchRole => {
  const roles = new Set(
    entries.map((entry) => entry.dispatchRole ?? "unknown")
  );

  const [only] = roles;

  return roles.size === 1 && only !== undefined ? only : "unknown";
};

/** The rendered response groups: the stored totals, with each count as a count value over the group's rows. */
export const responseTableGroups = (
  rows: readonly ResponseEvidence[],
  agentDetail: boolean
) =>
  groupResponseRows(rows, agentDetail).map(({ entries, ...group }) => ({
    ...group,
    ...responseTotals(entries),
    observed: countOf(entries.map((entry) => entry.observed)),
    toolCalls: countOf(entries.map((entry) => entry.toolCalls)),
    toolTurns: countOf(entries.map((entry) => entry.toolTurns)),
    dispatchRole: groupDispatchRole(entries),
  }));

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

/** Each labelled identity of each run: its Dispatch role, and its cost over the non-review records when all of them are priced. */
const agentRowsOf = (
  runs: readonly RunFacts[],
  rows: readonly ResponseEvidence[],
  pricer: Pricer | undefined
): AgentRow[] =>
  identityGroupsOf(rows).map(({ run, id, entries }) => ({
    run,
    id,
    dispatchRole: groupDispatchRole(entries),
    ...opt("cost", agentCostOf(entries, defined(runs[run - 1]), pricer)),
  }));

/** The record's host rows' shared `reasoningInOutput`; undefined when they disagree or set none. */
const hostReasoningInOutput = (record: HostRecord) => {
  const values = new Set(record?.rows.map((r) => r.reasoningInOutput));

  return values.size === 1 ? [...values][0] : undefined;
};

/** An agent's cost sums its non-review records; a record without complete counters or with an unpriced model, or no counted record, makes it unavailable. A delegate's subagent has no cost. */
const agentCostOf = (
  entries: readonly ResponseEvidence[],
  run: RunFacts,
  pricer: Pricer | undefined
): Cost | undefined => {
  const counted = entries.filter((entry) => NON_REVIEW_STAGES.has(entry.stage));

  if (
    pricer === undefined ||
    counted.length === 0 ||
    entries.some(
      (entry) => entry.id?.startsWith(DELEGATE_CHILD_PREFIX) === true
    )
  ) {
    return undefined;
  }

  const costs = counted.flatMap((entry) => {
    const models = Object.entries(entry.models ?? {});

    if (entry.coverage !== "complete" || models.length === 0) {
      return [];
    }

    const unitCosts = models.map(([model, usage]) =>
      priceUnitFor(pricer, model, usage, entry.reasoningInOutput, run.startedAt)
    );

    return unitCosts.every((cost) => cost.priced) ? [sumCost(unitCosts)] : [];
  });

  return costs.length === counted.length ? sumCost(costs) : undefined;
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

const recoveryOf = (runs: readonly RunFacts[], pricer?: Pricer) => {
  const groups = new Map<string, { units: Unit[]; count: number }>();
  const wasteUnits: Unit[] = [];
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
      const group = groups.get(cause) ?? { units: [], count: 0 };
      group.count += 1;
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

  const allUnits = runs.flatMap((run) => unitsOf(run, pricer));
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
        ? midOf({ ...wasteCost, priced: true, reasons: new Set() }) /
          midOf(totalCost)
        : null;

    return {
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

const criticalPathOf = (runs: readonly RunFacts[]) =>
  runs.flatMap((run) =>
    (run.roundTiming ?? []).map(({ review, round, slots }) => {
      let first = Infinity;
      let last = -Infinity;
      let finishingSlot: string | null = null;

      for (const { slot, attempts } of slots) {
        if (slot === DASH) {
          return { review, round, elapsedMs: null, finishingSlot: null };
        }

        for (const { surface, startMs, endMs } of attempts) {
          if (surface === "native") {
            continue;
          }

          if (
            surface !== "cli" ||
            startMs === undefined ||
            endMs === undefined ||
            endMs < startMs
          ) {
            return { review, round, elapsedMs: null, finishingSlot: null };
          }

          first = Math.min(first, startMs);

          if (endMs > last) {
            last = endMs;
            finishingSlot = slot;
          }
        }
      }

      return {
        review,
        round,
        elapsedMs: finishingSlot === null ? null : last - first,
        finishingSlot,
      };
    })
  );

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
      rows: agentRowsOf(runs, responses, pricer),
      noLabel: noLabelCountOf(unlabelled),
    },
    recovery: recoveryOf(runs, pricer),
    criticalPath: criticalPathOf(runs),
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
  label: string;
  phase: string;
  outcome?: string;
  timing: readonly (number | undefined)[];
  items: readonly InvocationFacts[];
  pinned: boolean;
};

/** The values of one agent-table row, from the same group that `responseCells` formats. */
const agentResponseValuesOf = (
  g: ReturnType<typeof responseTableGroups>[number]
): AgentResponseRowValues => ({
  stage: g.stage,
  role: g.role,
  basis: g.basis,
  agent: g.agent ?? null,
  dispatchRole: g.dispatchRole,
  observed: g.observed,
  coverage: g.coverage,
  matchedObserved: countOf([g.matchedObserved ?? undefined]),
  matchedUncachedInput: countOf([g.matchedUncachedInput ?? undefined]),
  uncachedInputPerResponse: g.uncachedInputPerResponse,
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
    (i.lifecycleSteps?.length ?? 0) > 0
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
      effort: i.effort ?? null,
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

/** One review-yield row per kind, platform and model. */
const yieldKey = (row: SlotYieldFacts) =>
  [row.kind, row.platform, row.model ?? ""].join("\0");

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
    units,
    tokens: 0,
  };
};

/** Row units grouped by stage, platform, role, model, effort and configured flag, in first-seen order. */
const unitGroupsOf = (units: readonly Unit[]) => {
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

/** Ranked cost-driver groups: up to 5 listed groups plus one remainder row, with their shares; `null` with no priced cost or tokens. */
export const costDriversOf = (units: readonly Unit[]) => {
  const all = unitGroupsOf(units).map((g) => {
    const cost = sumCost(costsOf(g.units));

    return {
      ...g,
      cost,
      mid: cost.priced ? midOf(cost) : 0,
      hasUsage: g.units.some((u) => u.usage),
    };
  });

  const hasPriced = all.some((g) => g.cost.priced);
  const totalTokens = all.reduce((n, g) => n + g.tokens, 0);

  if (!hasPriced && totalTokens === 0) {
    return null;
  }

  const byTokens = (a: (typeof all)[number], b: (typeof all)[number]) =>
    b.tokens - a.tokens || a.key.localeCompare(b.key);

  // NOTE: With no priced group, the priced half is empty and every group sorts by tokens.
  const ordered = [
    ...all
      .filter((g) => g.cost.priced)
      .toSorted((a, b) => b.mid - a.mid || byTokens(a, b)),
    ...all.filter((g) => !g.cost.priced).toSorted(byTokens),
  ];

  const listed = ordered.slice(0, 5);
  const rest = ordered.slice(5);
  const display = [...listed];

  const restUnpriced = hasPriced
    ? rest.filter((g) => !g.cost.priced).length
    : 0;

  if (rest.length > 0) {
    const label = restUnpriced
      ? `${rest.length} more (${restUnpriced} unpriced)`
      : `${rest.length} more`;

    display.push({
      key: "\u00FF",
      stage: label,
      platform: NA,
      role: NA,
      model: NA,
      effort: NA,
      configured: false,
      units: rest.flatMap((g) => g.units),
      tokens: rest.reduce((n, g) => n + g.tokens, 0),
      cost: sumCost(costsOf(rest.flatMap((g) => g.units))),
      mid: 0,
      hasUsage: rest.some((g) => g.hasUsage),
    });
  }

  const shares = computeShares(display);

  return {
    display,
    shares,
    drivers: listed.map((g, idx): CostDriverValues => ({
      stage: g.stage,
      platform: g.platform,
      role: g.role,
      model: g.model,
      effort: g.effort,
      configured: g.configured,
      cost: costValueOf(g.cost),
      share: shareValueOf(shares[idx] ?? null),
      tokens: g.hasUsage
        ? { state: "exact", value: g.tokens }
        : { state: "unavailable" },
      cacheHit: cacheHitOf(g.units),
      llmTurns: countOf(g.units.map((u) => u.usage?.turns)),
    })),
    more:
      rest.length > 0
        ? { count: rest.length, unpriced: restUnpriced }
        : undefined,
  };
};

/** A usage group of the stage token table; a merged row carries its own coverage text. */
const tokenRowOf = (g: ReturnType<typeof unitGroupOf>) => ({
  ...g,
  samples: g.units.flatMap((u) =>
    u.usage ? [{ usage: u.usage, reasoningInOutput: u.reasoningInOutput }] : []
  ),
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
    const units = defined(runUnits[index]);

    const mkRow = (
      phase: string,
      outcome: string | undefined,
      timing: readonly (number | undefined)[],
      items: readonly InvocationFacts[],
      own: readonly Unit[],
      key?: string
    ) => ({
      label,
      phase,
      ...opt("outcome", outcome),
      timing,
      items,
      units: own,
      tokens: totals(usageSamples(items))?.all ?? 0,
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
      const reasons = [...new Set(delegates.flatMap((i) => i.coverage ?? []))];
      segments.push(
        `delegates ${delegates.filter((i) => measured(i)).length}/${delegates.length}${reasons.length ? ` ${reasons.join(", ")}` : ""}`
      );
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

    const covReasons = [
      ...new Set(rest.flatMap((r) => [...r.coverageReasons])),
    ].join(", ");

    return {
      stage: smaller(rest),
      platform: DASH,
      role: DASH,
      model: DASH,
      effort: DASH,
      configured: false,
      samples: rest.flatMap((r) => r.samples),
      measured: 0,
      launched: 0,
      coverageReasons: new Set<CoverageReason>(),
      costNotes: new Set(rest.flatMap((r) => [...r.costNotes])),
      units: rest.flatMap((r) => r.units),
      tokens: 0,
      key: "",
      coverage: delegates.length
        ? `${delegates.reduce((n, r) => n + r.measured, 0)}/${delegates.reduce((n, r) => n + r.launched, 0)}${covReasons ? ` ${covReasons}` : ""}`
        : covReasons || DASH,
    };
  };

  // Review health data
  const yields = new Map<string, SlotYieldFacts>();
  const yieldUnits = new Map<string, Unit[]>();

  for (const run of runs) {
    for (const yRow of run.slotYield ?? []) {
      const key = yieldKey(yRow);

      const units = (yRow.attempts ?? []).flatMap((a) =>
        invocationUnits(a, "code review", undefined, pricer, run.startedAt)
      );

      if (units.length) {
        yieldUnits.set(key, [...(yieldUnits.get(key) ?? []), ...units]);
      }

      const current = yields.get(key);

      if (!current) {
        yields.set(key, {
          ...yRow,
          raised: { ...yRow.raised },
          ...(yRow.attempts && { attempts: [...yRow.attempts] }),
        });
        continue;
      }

      addYield(current, yRow);
    }
  }

  const yieldRows = [...yields.values()].toSorted(
    (a, b) =>
      a.kind.localeCompare(b.kind) ||
      a.platform.localeCompare(b.platform) ||
      (a.model ?? "").localeCompare(b.model ?? "")
  );

  const yieldEntries = yieldRows.map((entry) => {
    const units = yieldUnits.get(yieldKey(entry)) ?? [];
    const totalCost = sumCost(units.flatMap((u) => u.cost ?? []));
    const isToolRow = entry.kind === "tool";

    const costPartial =
      entry.measured < entry.launched ||
      units.some((u) => (u.coverage?.length ?? 0) > 0) ||
      units.some((u) => u.cost !== undefined && !u.cost.priced);

    // A tool row has no launch and no cost, so its cost cells are `n/a` through the value.
    const value: ReviewYieldRowValues = {
      platform: entry.platform,
      model: yieldModelOf(entry.kind, entry.model, isToolRow),
      raised: entry.raised,
      fixInduced: entry.fixInduced ?? 0,
      accepted: entry.accepted,
      rejected: entry.rejected,
      duplicate: entry.duplicate,
      cost: isToolRow ? { state: "notApplicable" } : costValueOf(totalCost),
      costPartial: totalCost.priced && costPartial,
      costPerAccepted: costPerAcceptedValueOf(
        entry.accepted,
        isToolRow,
        totalCost
      ),
      priorLaunchesExcluded: entry.priorLaunches ?? 0,
    };

    return { entry, units, totalCost, value };
  });

  const timing = runs.flatMap((run) => run.roundTiming ?? []);
  const workload = runs.flatMap((run) => run.roundWorkload ?? []);
  const reviews = runs.flatMap((run) => run.reviews);

  const hasReviewHealth =
    reviews.length > 0 ||
    timing.length > 0 ||
    workload.length > 0 ||
    yieldRows.length > 0 ||
    runs.some((run) => (run.reviewChoices?.length ?? 0) > 0);

  const pastCapRows: PastCapRowValues[] = [];
  const reviewKeys = new Set<string>();

  const roundEntries: {
    run: number;
    review: string;
    round: number;
    totalRounds: number;
    wallMs: number | null;
    cliOnly: boolean;
    hostTurns?: number;
    reviewerTurns?: number;
    reviewerTurnsUnmeasured?: number;
    accepted?: number;
    rejected?: number;
    recurring?: number;
  }[] = [];

  for (const [runIndex, run] of runs.entries()) {
    const rReviews = run.reviews;
    const rTiming = run.roundTiming ?? [];
    const rWorkload = run.roundWorkload ?? [];
    const rCrit = criticalPathOf([run]);

    for (const rk of new Set([
      ...rReviews.map((r) => r.phase ?? DASH),
      ...rTiming.map((t) => t.review),
      ...rWorkload.map((w) => w.review),
    ])) {
      reviewKeys.add(`${runIndex}\0${rk}`);
      const rList = rReviews.filter((r) => (r.phase ?? DASH) === rk);
      const wList = rWorkload.filter((w) => w.review === rk);
      const tList = rTiming.filter((t) => t.review === rk);
      const cList = rCrit.filter((c) => c.review === rk);

      const roundNums = [
        ...new Set([
          ...rList.map((r) => r.round),
          ...wList.map((w) => w.round),
          ...tList.map((t) => t.round),
          ...cList.map((c) => c.round),
        ]),
      ].toSorted((a, b) => a - b);

      const totalRounds = Math.max(...roundNums);

      const review = reviewLabel(run, rk);

      // The last recorded cap wins, as in H2; round.json supplies it even when no findings.json exists.
      const cap = [...rList, ...tList]
        .filter((r) => r.cap !== undefined)
        .toSorted((a, b) => a.round - b.round)
        .at(-1)?.cap;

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
        const cp = cList.find((c) => c.round === rn);

        const hasNativeUntimed =
          tm?.slots.some((s) =>
            s.attempts.some((a) => a.surface === "native")
          ) ?? false;

        roundEntries.push({
          run: runIndex + 1,
          review,
          round: rn,
          totalRounds,
          wallMs: cp?.elapsedMs ?? null,
          cliOnly: hasNativeUntimed,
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
    wallMs: e.wallMs,
    cliOnly: e.cliOnly,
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
  const responseAgentRows = responseTableGroups(efficiency.responses, true);

  return {
    phaseRows,
    mergePhases,
    tokenRows,
    mergeStages,
    platformRows,
    mergePlatforms,
    yieldEntries,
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
      pastCap: pastCapCut.kept,
      choices: choiceLines.flatMap((line) =>
        keptChoices.has(line) ? [line.row] : []
      ),
    }),
    groundingCut,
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

/** Every value of the report before compaction, from each run's sanitized facts. */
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

  const findings = bySeverity(
    runs.flatMap((run, index) => [
      ...heuristics(
        run,
        index + 1,
        pricer && ((i) => pricedCostOf(run, i, pricer))
      ),
      ...(retro[index]?.values ?? [])
        .filter((o) => !isGrounding(o))
        .map((o) => ({
          source: "retro",
          run: index + 1,
          id: o.id,
          category: o.category,
          component: o.component,
          evidence: o.evidence,
          impact: o.impact,
          proposedFix: o.proposedFix,
          sources: { state: "notRecorded" as const },
        })),
    ])
  );

  const runUnits = runs.map((run) => unitsOf(run, pricer));
  const allUnits = runUnits.flat();

  const turnRowsByRun = runs.map((run, idx) =>
    turnRowsOf(run, defined(runUnits[idx]))
  );

  const allTurnRows = turnRowsByRun.flat();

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
  const efficiency = efficiencyOf(runs, pricer);
  const { recovery } = efficiency;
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
      cacheReadShare: cacheReadShareOf(rUnits, meta.tokens, rPartial),
      cacheHit: cacheHitOf(rUnits, rPartial),
      userTurns: role === "host" ? userTurnsTotal : NOT_APPLICABLE_COUNT,
      ...usageCountsOf(tRows, roleGapUnits(role)),
      gaps: meta.gaps,
      counts: meta.counts,
      limited: tRows.some((r) => r.limited === true),
    };
  });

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
      cost: sumCost(costsOf(tRows)),
      tokens,
      hasUsage: obs.length > 0,
      cacheHit: cacheHitOf(sUnits, stPartial),
      userTurns,
      ...usageCountsOf(tRows, stageGapUnits(stage)),
      limited: tRows.some((r) => r.limited === true),
    };
  });

  // The Summary numbers: each bullet prints from these values, and the JSON `summary` holds the same ones.
  const summaryValues: SummaryValues = {
    runs: runs.length,
    captureSpanMs: captureSpanOf(runs),
    toolkitMs:
      sum(runs.flatMap((run) => run.phases.map((p) => p.wallMs))) ?? null,
    cost: costValueOf(total),
    costPartial: total.priced && scope.partial,
    priced: cover.priced,
    unpriced: cover.unpriced,
    cacheHit: cacheHitOf(allUnits, !hostTurnsComplete),
    limited: allTurnRows.some((r) => r.limited === true),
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
      cost: recovery.wasteCost
        ? { low: recovery.wasteCost.low, high: recovery.wasteCost.high }
        : { state: "unavailable" },
      costPartial: recovery.wasteCost?.partial === true,
      share:
        recovery.wasteShare === null
          ? noShareRatio
          : {
              state: "exact" as const,
              value: recovery.wasteShare,
              partial: recovery.wastePartial,
            },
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

  const sections = sectionsOf(runs, efficiency, grounding, runUnits, pricer);
  const copilotRows = copilotRowsOf(runs);

  return {
    runs,
    retro,
    findings,
    allUnits,
    cover,
    hosts,
    hostCut: capList(hosts, LIST_CAPS.hosts),
    osCut: capList(
      [...new Set(runs.map((run) => run.os ?? DASH))],
      LIST_CAPS.osValues
    ),
    efficiency,
    hostTurnsComplete,
    allHaveCollection,
    workloadCalls,
    zeroWasteShare,
    roleGroups,
    roleShares: computeShares(roleGroups),
    stageGroups,
    stageShares: computeShares(stageGroups),
    summaryValues,
    drivers: costDriversOf(allUnits),
    sections,
    copilotRows,
    pricer,
    counts: {
      ...sections.counts,
      copilot: Math.min(copilotRows.length, MAX_RESPONSE_AGENTS),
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

  // NOTE: the key order is the diagnostics JSON key order; serializeDiagnostics spreads this object.
  return {
    truncated: false,
    summary: data.summaryValues,
    reviewHealth: sections.reviewHealthValues(fold),
    roles: data.roleGroups.map((g, i) => ({
      ...turnValuesOf(g, data.roleShares[i] ?? null),
      role: g.role,
      label: g.label,
      cacheReadShare: g.cacheReadShare,
      coverage: g.counts,
      limited: g.limited,
    })),
    stages: data.stageGroups.map((g, i) => ({
      ...turnValuesOf(g, data.stageShares[i] ?? null),
      stage: g.stage,
      limited: g.limited,
    })),
    costDrivers: drivers?.drivers ?? [],
    agents: {
      // The identities of the agent-table rows the fold kept; a row the fold removed is not an agent row of the report.
      rows: agentRowsOf(
        runs,
        groupResponseRows(efficiency.responses, true)
          .slice(0, fold.responses)
          .flatMap((group) => group.entries),
        data.pricer
      ).map(agentValuesOf),
      noLabel: efficiency.agents.noLabel,
      responseRows: sections.responseAgentRows
        .slice(0, fold.responses)
        .map(agentResponseValuesOf),
    },
    findings: findings.slice(0, shown.keep).map((f) =>
      findingValuesOf({
        ...f,
        sources: printedSourcesOf(f.sources, shown.appendixPrinted),
      })
    ),
    invocations: shown.appendixPrinted ? invocationRowsOf(runs) : [],
    omitted: {
      ...sections.omitted,
      hosts: data.hostCut.omitted,
      osValues: data.osCut.omitted,
      findings: findings.length - shown.keep,
      costDrivers: drivers?.more?.count ?? 0,
      costDriversUnpriced: drivers?.more?.unpriced ?? 0,
      tableRows,
    },
  };
};
