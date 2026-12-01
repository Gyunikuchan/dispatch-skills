import { formatCost, sumCost } from "../../lib/pricing.ts";
import type { Cost, CostReason, Pricer } from "../../lib/pricing.ts";
import type { DispatchRole } from "../../lib/usage/dispatch-role.ts";
import {
  addCounters,
  HOST_ROLES,
  MAX_RESPONSE_AGENTS,
  STAGE_ORDER,
  tokenTotal,
} from "../../lib/usage/rows.ts";
import type {
  CopilotEvidence,
  Counters,
  CoverageReason,
  DiagnosticModelUsage,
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
  NON_REVIEW_STAGES,
  num,
  pct,
  phaseName,
  plural,
  reviewSubjectKey,
  selectFindings,
  sum,
} from "./diagnostics-heuristics.ts";
import type { FindingInputs } from "./diagnostics-heuristics.ts";
import {
  addYield,
  CATEGORIES,
  completeDelegateResponses,
  DASH,
  DIAGNOSTIC_LIMITS,
  isSessionDelegate,
  LIST_CAPS,
  NA,
  RETRO_REJECTIONS,
} from "./diagnostics-types.ts";
import type {
  AgentRow,
  AgentResponseRowValues,
  AgentRowValues,
  CostDriverValues,
  InvocationRowValues,
  PastCapRowValues,
  ReviewChoiceRowValues,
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
  SourceRef,
  TurnRowValues,
  Usage,
} from "./diagnostics-types.ts";

const APART = new Set(["opencode", "agy"]);

const reasoningApart = (
  platform: string,
  reasoningInOutput: boolean | undefined
) =>
  reasoningInOutput === undefined ? APART.has(platform) : !reasoningInOutput;

export const billedTokens = (
  u: Counters,
  platform: string,
  reasoningInOutput?: boolean
) =>
  tokenTotal(u) +
  (reasoningApart(platform, reasoningInOutput) ? (u.reasoning ?? 0) : 0);

interface UsageSample {
  usage: ModelUsage;
  platform: string;
  reasoningInOutput?: boolean | undefined;
}

interface Totals {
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
    all += billedTokens(s.usage, s.platform, s.reasoningInOutput);
  }

  return { ...acc, all };
};

const totals = (samples: readonly UsageSample[]) =>
  samples.length > 0 ? totalsOf(samples) : undefined;

/** `1h 4m 12s` | `45s` | `<1s`; unavailable renders `—`. */

export const formatDuration = (ms: number | undefined) => {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) {
    return DASH;
  }

  if (ms < 1000) {
    return "<1s";
  }

  const s = Math.floor(ms / 1000);

  const h = Math.floor(s / 3600);

  const m = Math.floor((s % 3600) / 60);

  if (h > 0) {
    return `${h}h ${m}m ${s % 60}s`;
  }

  return m > 0 ? `${m}m ${s % 60}s` : `${s}s`;
};

const configuredModelOf = (model: string, configured: boolean | undefined) => {
  if (model === DASH) {
    return DASH;
  }

  return configured === true ? `${model} (configured)` : model;
};

/** One run's findings, with its labelled agents and stage costs as the tables print them. */
export const heuristics = (run: RunFacts, pricer?: Pricer, runNumber = 1) =>
  selectFindings(run, formatDuration, findingInputsOf(run, pricer), runNumber);

// Only a `<` that could open a tag, comment, or declaration is escaped, so `<1s` stays readable.
const md = (text: string) => text.replaceAll(/<(?=[A-Za-z/!?])/gu, "&lt;");
const cell = (text: string) => md(text).replaceAll("|", String.raw`\|`);
const row = (cells: readonly string[]) => `| ${cells.map(cell).join(" | ")} |`;

const tableHeader = (columns: readonly string[]) => [
  row(columns.map((column) => column.replace(/^:/u, ""))),
  row(columns.map((column) => (column.startsWith(":") ? "---:" : "---"))),
];

const tokenCells = (t: Totals | undefined, prefix = "") =>
  [t?.input, t?.cacheRead, t?.cacheWrite, t?.output].map((n) =>
    n === undefined ? DASH : `${prefix}${num(n)}`
  );

const unique = (values: readonly string[]) =>
  [...new Set(values)].join(", ") || DASH;

/** The first `cap` items of a list and the number of items past it. */
const capList = <T>(items: readonly T[], cap: number) => ({
  kept: items.slice(0, cap),
  omitted: Math.max(0, items.length - cap),
});

const omittedAtCap = (omitted: number) => `+${omitted} omitted at the list cap`;

const cappedText = (cut: { kept: readonly string[]; omitted: number }) =>
  [...cut.kept, ...(cut.omitted === 0 ? [] : [omittedAtCap(cut.omitted)])].join(
    ", "
  ) || DASH;

/** The marker line of a bullet list at its cap; no line when the list is whole. */
const capMarkerLines = (prefix: string, omitted: number) =>
  omitted === 0 ? [] : [`${prefix} ${omittedAtCap(omitted)}`];

/** A blank line and the omitted-row note when a folded table kept fewer rows than it holds. */
const foldNote = (kept: number | undefined, total: number, label: string) =>
  kept !== undefined && kept < total
    ? ["", `${total - kept} ${label} omitted.`]
    : [];

const sourceOf = (f: Finding) =>
  f.source === "retro" ? `host retro \`${f.id ?? DASH}\`` : f.source;

const summaryLine = (f: Finding) =>
  md(
    `${CATEGORIES[f.category]} · \`${f.component}\` (${f.source === "retro" ? "host retro" : f.source})`
  );

const midOf = (c: Cost) => (c.low + c.high) / 2;

// SECTION: Count values

const UNAVAILABLE_COUNT: CountValue = { state: "unavailable" };
const NOT_APPLICABLE_COUNT: CountValue = { state: "notApplicable" };

/** Sums the units that have a value; each unit without one, and each extra unmeasured unit, adds to `unmeasured`. */
const countOf = (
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
const reviewerCountOf = (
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

export const countText = (count: CountValue, limited = false) => {
  if (count.state === "exact") {
    return `${num(count.value)}${limited ? " (limited)" : ""}`;
  }

  if (count.state === "lowerBound") {
    return `≥${num(count.value)} (${num(count.unmeasured)} unmeasured${limited ? ", limited" : ""})`;
  }

  if (count.state === "unavailable") {
    return DASH;
  }

  return NA;
};

const addOmitted = (count: CountValue, extra: number): CountValue =>
  count.state === "exact" || count.state === "lowerBound"
    ? { ...count, value: count.value + extra }
    : count;

/** Attempt rows print only in the appendix, so a report that drops it counts its cited attempts as omitted. */
const printedSourcesOf = (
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

/** The Source line's sources: each cited list, the record kind, and `omitted` unless it is an exact zero. */
const sourcesTextOf = (sources: FindingSources, multiRun: boolean) => {
  if (sources.state === "notRecorded") {
    return "not recorded";
  }

  const cited = (label: string, refs: readonly SourceRef[]) =>
    refs.length === 0
      ? []
      : [
          `${label} ${refs.map((ref) => (multiRun ? `run ${ref.run} ${ref.id}` : ref.id)).join(", ")}`,
        ];

  const parts = [
    ...cited("agents", sources.agents),
    ...cited("reviews", sources.reviews),
    ...cited("attempts", sources.attempts),
    ...(sources.recordKind === undefined ? [] : [sources.recordKind]),
    ...(sources.omitted.state === "exact" && sources.omitted.value === 0
      ? []
      : [`omitted ${countText(sources.omitted)}`]),
  ];

  return parts.length === 0 ? "none" : parts.join(" · ");
};

/** One side of a tool cell: a lower bound keeps its `≥`, every other state prints as `countText` does. */
const countSide = (count: CountValue) =>
  count.state === "lowerBound" ? `≥${num(count.value)}` : countText(count);

/** The unmeasured counts of a tool cell: one shared count, or `<calls> / <turns>` when the two lower bounds differ. */
const unmeasuredText = (calls: CountValue, turns: CountValue) => {
  const callsUnmeasured =
    calls.state === "lowerBound" ? calls.unmeasured : undefined;

  const turnsUnmeasured =
    turns.state === "lowerBound" ? turns.unmeasured : undefined;

  if (
    callsUnmeasured !== undefined &&
    turnsUnmeasured !== undefined &&
    callsUnmeasured !== turnsUnmeasured
  ) {
    return `${num(callsUnmeasured)} / ${num(turnsUnmeasured)} unmeasured`;
  }

  const shared = callsUnmeasured ?? turnsUnmeasured;

  return shared === undefined ? "" : `${num(shared)} unmeasured`;
};

/** `<calls> (<tool turns>)` with one suffix that states the unmeasured counts, then `limited`. */
export const toolCellOf = (
  calls: CountValue,
  turns: CountValue,
  limited = false
) => {
  if (calls.state === "unavailable" && turns.state === "unavailable") {
    return DASH;
  }

  const flags = [unmeasuredText(calls, turns), limited ? "limited" : ""].filter(
    (flag) => flag !== ""
  );

  return `${countSide(calls)} (${countSide(turns)})${flags.length ? ` (${flags.join(", ")})` : ""}`;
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

const cacheHitOf = (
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

/** The printed form of a ratio cell: the rounded percentage, with `(partial)` when an unmeasured unit lies inside it. */
export const ratioText = (ratio: RatioValue) => {
  if (ratio.state === "unavailable") {
    return DASH;
  }

  if (ratio.state === "notApplicable") {
    return NA;
  }

  return `${pct(ratio.value)}${ratio.partial ? " (partial)" : ""}`;
};

/** The share cell as a count: its printed integer percentage, or the state that prints `—` or `n/a`. */
const shareValueOf = (share: number | typeof NA | null): CountValue => {
  if (share === NA) {
    return NOT_APPLICABLE_COUNT;
  }

  return share === null ? UNAVAILABLE_COUNT : { state: "exact", value: share };
};

const shareBar = (percent: number | typeof NA | null) => {
  if (percent === NA) {
    return NA;
  }

  if (percent === null) {
    return DASH;
  }

  const filled =
    percent >= 1 ? Math.min(10, Math.max(1, Math.round(percent / 10))) : 0;

  return `${"█".repeat(filled)}${"░".repeat(10 - filled)} ${percent}%`;
};

const coverage = (items: readonly InvocationFacts[]) => {
  const launched = items.filter((i) => i.surface === "cli" && i.launched);

  return launched.length
    ? `${launched.filter((i) => measured(i)).length}/${launched.length}`
    : DASH;
};

const usageSamples = (items: readonly InvocationFacts[]) =>
  items.flatMap((i) => {
    const usage = measured(i);

    return usage
      ? [
          {
            usage,
            platform: i.provider,
            reasoningInOutput: usage.reasoningInOutput,
          },
        ]
      : [];
  });

// Cost units: one host row, one `model#effort` entry of a launched CLI invocation, or one invocation without usage. Rollups sum unit costs.
interface Unit {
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
  platform: string,
  model: string,
  usage: ModelUsage | undefined,
  inOutput: boolean | undefined,
  onDate: string | undefined
) => {
  if (usage && model !== DASH) {
    return pricer.price(
      model,
      usage,
      !reasoningApart(platform, inOutput),
      onDate
    );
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
  platform: string,
  model: string,
  usage: ModelUsage | undefined,
  inOutput: boolean | undefined,
  onDate: string | undefined
) =>
  pricer
    ? priceUnitFor(pricer, platform, model, usage, inOutput, onDate)
    : undefined;

const stageForPhase = (run: RunFacts, phaseKey: string | undefined) => {
  const phase = run.phases.find((p) => p.key === phaseKey)?.name;

  return phase === "integration review"
    ? "code review"
    : (STAGE_ORDER.find((x) => x === phase) ?? DASH);
};

const delegateFallbackUsageFor = (i: {
  usage: Usage;
  usageSource?: InvocationFacts["usageSource"] | undefined;
  coverage?: readonly CoverageReason[] | undefined;
  responses?: readonly DelegateResponseFacts[] | undefined;
}) => {
  if (i.usageSource === "stdout") {
    const { turns: _t, toolCalls: _c, toolTurns: _tt, ...rest } = i.usage;

    return rest;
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
      part && i.usageSource === "stdout"
        ? (() => {
            const { turns: _t, toolCalls: _c, toolTurns: _tt, ...rest } = part;

            return rest;
          })()
        : part;

    return {
      platform: i.provider,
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
        i.provider,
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
      const at = key.indexOf("#");
      out.push(
        unit(
          at === -1 ? key : key.slice(0, at) || DASH,
          at === -1 ? effort : key.slice(at + 1) || DASH,
          part
        )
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

export const unitsOf = (run: RunFacts, pricer: Pricer | undefined) => {
  const out: Unit[] = [];
  const hostPlatform = run.hostUsage?.platform ?? DASH;

  for (const h of run.hostUsage?.rows ?? []) {
    out.push({
      platform: hostPlatform,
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
      cost: priceUnit(
        pricer,
        hostPlatform,
        h.model,
        h,
        h.reasoningInOutput,
        run.startedAt
      ),
    });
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
        platform: i.provider,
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

const costsOf = (units: readonly { cost?: Cost | undefined }[]) =>
  units.flatMap((u) => u.cost ?? []);

const costText = (units: readonly { cost?: Cost | undefined }[]) =>
  formatCost(sumCost(costsOf(units)));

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

const findingValuesOf = (f: Finding): FindingValues => {
  const { cost, ...rest } = f;

  return {
    ...rest,
    code: f.source === "retro" ? (f.id ?? f.source) : f.source,
    ...(cost !== undefined && { cost: costValueOf(cost ?? undefined) }),
  };
};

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
  delegate: "CLI delegates",
} as const;

const isRole = (key: string): key is keyof typeof ROLE_LABELS =>
  Object.hasOwn(ROLE_LABELS, key);

const ROLE_KEYS = Object.keys(ROLE_LABELS).filter(isRole);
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

const USAGE_SOURCES = [
  "session",
  "stdout",
  "stdout fallback",
  "legacy source unknown",
  "unmeasured",
] as const;

interface UsageEvidence {
  usage?: ModelUsage | undefined;
  usageSource?: InvocationFacts["usageSource"];
  coverage?: readonly CoverageReason[];
}

const sourceOfUsage = (item: UsageEvidence) => {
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

const sourceCountsText = (counts: Readonly<Record<string, number>>) =>
  USAGE_SOURCES.flatMap((source) =>
    (counts[source] ?? 0) > 0 ? [`${num(counts[source])} ${source}`] : []
  );

const basesOf = (units: readonly Unit[]) =>
  units.flatMap((u) => u.cost?.rateBasis ?? []);

/** The host usage read succeeded and reported no host reader note. */
const hostReadComplete = (r: RunFacts) =>
  Boolean(
    r.hostUsage &&
    !r.hostUsage.unavailable &&
    !Object.keys(r.hostUsage.notes?.host ?? {}).length
  );

/** The host usage read is absent or reported an unavailable reason. */
const hostReadFailed = (r: RunFacts) =>
  !r.hostUsage || r.hostUsage.unavailable !== undefined;

const hasCompleteHost = (r: RunFacts) =>
  hostReadComplete(r) &&
  (r.hostUsage?.rows.some((entry) => entry.role === "host") ?? false);

const hasCompleteUser = (r: RunFacts) =>
  hostReadComplete(r) && r.hostUsage?.userTurns !== undefined;

/** A host gap: the host usage read is absent, failed, incomplete, or has no host row. */
const hostGap = (r: RunFacts) => !hasCompleteHost(r);

/** A subagent gap: a subagent reader note, or no subagent row while the host read did not succeed. */
const subagentGap = (r: RunFacts) =>
  Object.keys(r.hostUsage?.notes?.subagent ?? {}).length > 0 ||
  (r.hostUsage?.rows.some((entry) => entry.role === "subagent") !== true &&
    (!r.hostUsage || Boolean(r.hostUsage.unavailable)));

/** Roles whose usage of the run has a gap; each gap is one extra unmeasured unit of its role. */
const gapRolesOf = (run: RunFacts) => [
  ...(hostGap(run) ? ["host"] : []),
  ...(subagentGap(run) ? ["subagent"] : []),
];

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

const captureSpanText = (span: CountValue) =>
  span.state === "exact" || span.state === "lowerBound"
    ? `${span.state === "lowerBound" ? "≥" : ""}${formatDuration(span.value)}`
    : DASH;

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

  const otherHostThreads = runs.some((run) => {
    const hosts =
      (run.hosts?.length ?? 0) > 0
        ? run.hosts
        : [run.host].filter((h): h is string => h !== undefined && h !== "");

    return (hosts ?? []).some((host) => host !== run.hostUsage?.platform);
  });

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

  const roleGapsOf = (role: string) => {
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
      const hasRow = (run: RunFacts) =>
        run.hostUsage?.rows.some((entry) => entry.role === role) === true;

      // NOTE: A missing subagent row is a gap only when the host read failed; a successful read that found no subagent is not.
      if (
        runs.some((run) =>
          role === "host"
            ? hostReadFailed(run) || !hasRow(run)
            : hostReadFailed(run) && !hasRow(run)
        )
      ) {
        gaps.add(
          role === "host"
            ? "host usage unavailable"
            : "subagent usage unavailable"
        );
      }

      if (role === "host" && otherHostThreads) {
        gaps.add("other host threads unmeasured");
      }

      for (const run of runs) {
        for (const [noteRole, values] of Object.entries(
          run.hostUsage?.notes ?? {}
        )) {
          if (noteRole !== role) {
            continue;
          }

          for (const note of Object.keys(values ?? {})) {
            gaps.add(note);
          }
        }
      }
    }

    return gaps;
  };

  // The Coverage cell's counts come from the row's `counts` field; notes text stays beside them.
  const roleCoverageNotesOf = (
    role: string,
    gaps: Set<string>,
    counts: RoleCoverageValues
  ) => {
    const notes =
      role === "delegate"
        ? [
            ...("state" in counts.sources
              ? []
              : sourceCountsText(counts.sources)),
            ...delegateReasons,
          ]
        : [...gaps];

    if (counts.unpricedUnits > 0) {
      notes.push(`${plural(counts.unpricedUnits, "observed unit")} unpriced`);
    }

    if (counts.usageGroups.state === "exact" && counts.usageGroups.value > 0) {
      notes.unshift(`${num(counts.usageGroups.value)} usage groups`);
    }

    if (role === "host") {
      const unavailable = [
        ...new Set(runs.flatMap((run) => run.hostUsage?.unavailable ?? [])),
      ].toSorted();

      notes.push(...unavailable);
    }

    return notes;
  };

  const roles = ROLE_KEYS.map((role) => {
    const own = units.filter((u) => u.role === role);
    const observed = own.filter((u) => u.usage);
    const cost = sumCost(costsOf(own));

    const tokens = observed.length
      ? observed.reduce(
          (n, u) =>
            n + billedTokens(defined(u.usage), u.platform, u.reasoningInOutput),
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

    const coverageNotes = roleCoverageNotesOf(role, gaps, counts);

    return { role, tokens, cost, coverage: coverageNotes, counts };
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
  };
};

const rateNotes = (units: readonly Unit[]) => {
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

const liftedRateNote = (units: readonly Unit[]) => {
  const days = [
    ...new Set(
      units.flatMap((u) => {
        const b = u.cost?.rateBasis;

        return b && b.origin === "shipped" && b.match === "generic"
          ? [b.effectiveDay ?? "base fallback"]
          : [];
      })
    ),
  ].toSorted();

  const label = days.length > 4 ? `${days.length} days` : days.join(", ");

  return days.length > 0
    ? `Rate note: shipped generic rate (${label}).`
    : undefined;
};

const knownSourceNotes = (units: readonly Unit[]) =>
  [
    ...new Set(units.flatMap((u) => (u.usageSource ? [sourceOfUsage(u)] : []))),
  ].toSorted();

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

/** Ranked `## Cost drivers` section (up to 5 stage/platform/role/model/effort groups plus remainder). */
const costDrivers = (units: readonly Unit[]) => {
  interface DriverGroup {
    key: string;
    stage: string;
    platform: string;
    role: string;
    model: string;
    effort: string;
    configured: boolean;
    units: Unit[];
    tokens: number;
  }

  const map = new Map<string, DriverGroup>();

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

    const g = map.get(key) ?? {
      key,
      stage: u.stage,
      platform: u.platform,
      role: u.role,
      model: u.model,
      effort: u.effort,
      configured: u.configured,
      units: [],
      tokens: 0,
    };

    g.configured ||= u.configured;
    g.units.push(u);

    if (u.usage) {
      g.tokens += billedTokens(u.usage, u.platform, u.reasoningInOutput);
    }

    map.set(key, g);
  }

  const all = [...map.values()].map((g) => {
    const cost = sumCost(g.units.flatMap((u) => u.cost ?? []));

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
    return {
      lines: ["## Cost drivers", "", "No priced cost or tokens.", ""],
      drivers: [],
      more: undefined,
    };
  }

  const byTokens = (a: (typeof all)[number], b: (typeof all)[number]) =>
    b.tokens - a.tokens || a.key.localeCompare(b.key);

  const ordered = hasPriced
    ? [
        ...all
          .filter((g) => g.cost.priced)
          .toSorted((a, b) => b.mid - a.mid || byTokens(a, b)),
        ...all.filter((g) => !g.cost.priced).toSorted(byTokens),
      ]
    : [...all].toSorted(byTokens);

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
      cost: sumCost(rest.flatMap((g) => g.units.flatMap((u) => u.cost ?? []))),
      mid: 0,
      hasUsage: rest.some((g) => g.hasUsage),
    });
  }

  const shares = computeShares(display);

  const sourceNotes = (own: readonly Unit[]) =>
    [...knownSourceNotes(own), ...rateNotes(own)].join(", ") || "none";

  const rows = display.map((g, idx) =>
    row([
      g.stage,
      g.platform,
      g.role,
      configuredModelOf(g.model, g.configured),
      g.effort,
      formatCost(g.cost),
      shareBar(shares[idx] ?? null),
      g.hasUsage ? num(g.tokens) : DASH,
      ratioText(cacheHitOf(g.units)),
      countText(countOf(g.units.map((u) => u.usage?.turns))),
      sourceNotes(g.units),
    ])
  );

  const note = liftedRateNote(units);

  return {
    lines: [
      "## Cost drivers",
      "",
      ...tableHeader([
        "Stage",
        "Platform",
        "Role",
        "Model",
        "Effort",
        ":Cost",
        "Share",
        ":Tokens (all classes)",
        ":Cache hit",
        ":LLM turns",
        "Source and rate notes",
      ]),
      ...rows,
      ...(note === undefined || note === "" ? [] : ["", note]),
      "",
    ],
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

// SECTION: Folding

type ResponseEvidence = Omit<DelegateResponseFacts, "role"> & {
  role: "host" | "subagent" | "delegate";
  models?: Record<string, DiagnosticModelUsage>;
  // NOTE: run and id are set only on a labelled identity; an unlabelled row has neither.
  run?: number;
  id?: string;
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
    const prefix = agent.startsWith("delegate-child-")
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
  const host =
    run.hostUsage !== undefined && run.hostUsage.agentsDropped !== false
      ? 1
      : 0;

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
    run: RunFacts,
    host: readonly { role: string }[],
    markUnknown: (
      role: ResponseEvidence["role"],
      stage?: ResponseEvidence["stage"]
    ) => void
  ) => {
    if (
      !host.some((entry) => entry.role === "host") ||
      Object.keys(run.hostUsage?.notes?.host ?? {}).length
    ) {
      markUnknown("host");
    }

    // NOTE: A run whose host read succeeded with no subagent usage has no subagent gap, so it gets no unknown row.
    if (
      subagentGap(run) ||
      (run.hostUsage?.rows.some((entry) => entry.role === "subagent") ===
        true &&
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

    const stage =
      phase === "integration review"
        ? "code review"
        : (STAGE_ORDER.find((candidate) => candidate === phase) ??
          "unattributed");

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

    const register = (entry: ResponseEvidence) => {
      if (entry.agent !== undefined && entry.agent !== "") {
        identities.set(
          entry.agent,
          new Set([...(identities.get(entry.agent) ?? []), entry.stage])
        );
      }

      return registerResponse(entry, aliases, ordinals, runs.length, index);
    };

    const host = run.hostUsage?.responses ?? [];
    rows.push(...host.map(register));

    addHostGaps(run, host, unknown);

    const phaseNames = new Map(
      run.phases.map((phase) => [phase.key, phase.name])
    );

    for (const invocation of run.invocations) {
      addInvocationResponses(invocation, phaseNames, register, unknown, rows);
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
const responseTableGroups = (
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

/** A partial record's observed turns are a lower bound: they add to the value and add one unmeasured remainder. */
const agentTurnsOf = (entries: readonly ResponseEvidence[]): CountValue => {
  const counted = entries.filter((entry) => NON_REVIEW_STAGES.has(entry.stage));

  return countOf(
    counted.map((entry) => entry.observed),
    counted.filter(
      (entry) => entry.coverage !== "complete" && entry.observed !== undefined
    ).length
  );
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
    entries.some((entry) => entry.id?.startsWith("delegate-child-") === true)
  ) {
    return undefined;
  }

  const costs = counted.flatMap((entry) => {
    const models = Object.entries(entry.models ?? {});

    if (entry.coverage !== "complete" || models.length === 0) {
      return [];
    }

    const unitCosts = models.map(([model, usage]) =>
      priceUnitFor(
        pricer,
        run.hostUsage?.platform ?? DASH,
        model,
        usage,
        undefined,
        run.startedAt
      )
    );

    return unitCosts.every((cost) => cost.priced) ? [sumCost(unitCosts)] : [];
  });

  return costs.length === counted.length ? sumCost(costs) : undefined;
};

/** One run's labelled agents and stage costs, labelled and priced as its tables print them. */
const findingInputsOf = (
  run: RunFacts,
  pricer: Pricer | undefined
): FindingInputs => {
  const { rows, unlabelled } = responseEvidence([run]);
  const turnRows = turnRowsOf(run, unitsOf(run, pricer));

  return {
    agents: identityGroupsOf(rows).map(({ id, entries }) => ({
      id,
      dispatchRole: groupDispatchRole(entries),
      stages: [
        ...new Set(
          entries
            .map((entry) => entry.stage)
            .filter((stage) => NON_REVIEW_STAGES.has(stage))
        ),
      ],
      turns: agentTurnsOf(entries),
      cost: agentCostOf(entries, run, pricer) ?? null,
    })),
    unlabelled: {
      byStage: unlabelled.byStage,
      unmeasured: unlabelled.unmeasured,
    },
    // NOTE: A stage's cost sums its priced turn rows as the Stage table does, so a partly priced stage prints its priced sum.
    stageCosts: new Map<string, Cost | null>(
      [...new Set(turnRows.map((turn) => turn.stage))].map((stage) => {
        const cost = sumCost(
          costsOf(turnRows.filter((turn) => turn.stage === stage))
        );

        return [stage, cost.priced ? cost : null] as const;
      })
    ),
  };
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

const failureCauses = new Set([
  "quota",
  "context-overflow",
  "auth",
  "model-not-found",
  "cli-outdated",
  "model-not-loaded",
  "sandbox-unsupported",
  "not-found",
  "timeout",
  "buffer",
  "empty-output",
  "capacity",
  "refusal",
  "no-report",
  "blocked",
  "truncated",
  "integrity",
  "config",
]);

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

      const key =
        slot === undefined || slot === ""
          ? undefined
          : `${attempt.subject ?? attempt.phase}|${slot}`;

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

      if (cause === undefined || cause === "") {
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

  const byCauseOf = () =>
    Object.fromEntries(
      [...groups.entries()]
        .toSorted(([a], [b]) => a.localeCompare(b))
        .map(([cause, group]) => {
          const costs = costsOf(group.units);

          const cost = sumCost(costs);

          const partial = group.units.some(
            (unit) =>
              (unit.coverage?.length ?? 0) > 0 || unit.cost?.priced === false
          );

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

  const byCause = byCauseOf();

  const collectionCoverageOf = (): "partial" | "observed" | "unknown" => {
    let state: "partial" | "observed" | "unknown" = "unknown";

    if (runs.some((run) => (run.collection?.partial ?? 0) > 0)) {
      state = "partial";
    } else if (
      runs.some((run) =>
        run.invocations.some(
          (attempt) => attempt.surface === "cli" && attempt.launched
        )
      )
    ) {
      state = "observed";
    }

    return state;
  };

  const collectionCoverage = collectionCoverageOf();

  const allUnits = runs.flatMap((run) => unitsOf(run, pricer));
  const totalCost = sumCost(costsOf(allUnits));
  const wasteSum = sumCost(costsOf(wasteUnits));
  const denomPartial = costCoverage(runs, pricer, allUnits).coverage.partial;

  const finishRecovery = () => {
    const wastePartial =
      wasteUnits.some(
        (u) => (u.coverage?.length ?? 0) > 0 || u.cost?.priced === false
      ) || denomPartial;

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
            partial: wasteUnits.some(
              (u) => (u.coverage?.length ?? 0) > 0 || u.cost?.priced === false
            ),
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

const FOLD_ORDER = [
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

type Fold = Partial<Record<FoldTable, number>>;

/** Keeps the `keep` best-ranked rows (high cost, low cost, tokens, key; unpriced counts 0) in normal order and merges the rest into one trailing row. */
const foldTable = <R extends Foldable>(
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

const smaller = (rest: readonly unknown[]) => `${rest.length} smaller rows`;

type PhaseRow = Foldable & {
  label: string;
  phase: string;
  outcome?: string;
  timing: readonly (number | undefined)[];
  items: readonly InvocationFacts[];
  pinned: boolean;
};

const observedNumber = (n: number | null) => (n === null ? DASH : num(n));

const responseCells = (
  entry: ReturnType<typeof responseTableGroups>[number]
) => [
  countText(entry.observed),
  entry.coverage === "unknown" ? "unavailable" : entry.coverage,
  observedNumber(entry.matchedObserved),
  observedNumber(entry.matchedUncachedInput),
  entry.uncachedInputPerResponse === null
    ? DASH
    : entry.uncachedInputPerResponse.toFixed(2),
  toolCellOf(entry.toolCalls, entry.toolTurns),
];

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

const sampleCells = (samples: UsageSample[]) => {
  const t = totals(samples);

  return [
    ...tokenCells(t),
    t?.reasoning === undefined ? DASH : num(t.reasoning),
  ];
};

const roundTimingLines = (
  rounds: NonNullable<RunFacts["roundTiming"]>,
  limit: number | undefined
) => {
  const kept = rounds.slice(0, limit ?? rounds.length);

  const lines = [
    "### Review round timing",
    "",
    ...tableHeader(["Review", ":Round", "Slot", ":Wall", "Critical path"]),
  ];

  for (const round of kept) {
    const spans = round.slots.map((slot) => {
      const invalid =
        slot.attempts.length === 0 ||
        slot.attempts.some(
          (a) =>
            a.startMs === undefined ||
            a.endMs === undefined ||
            a.endMs < a.startMs
        );

      return invalid
        ? undefined
        : {
            start: Math.min(...slot.attempts.map((a) => defined(a.startMs))),
            end: Math.max(...slot.attempts.map((a) => defined(a.endMs))),
          };
    });

    const latest = spans.every(Boolean)
      ? spans.findIndex(
          (s) =>
            defined(s).end === Math.max(...spans.map((x) => defined(x).end))
        )
      : -1;

    for (const [i, slot] of round.slots.entries()) {
      lines.push(
        row([
          round.review,
          String(round.round),
          slot.responder === undefined
            ? slot.slot
            : `${slot.slot} → ${slot.responder}`,
          formatDuration(spans[i] && spans[i].end - spans[i].start),
          i === latest ? "✓" : DASH,
        ])
      );
    }
  }

  if (kept.length < rounds.length) {
    lines.push(
      "",
      `${rounds.length - kept.length} review timing rounds omitted`
    );
  }

  lines.push("");

  return lines;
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

/** A yield cost cell: the priced range with its `partial` suffix, `—` when unavailable, `n/a` when not applicable. */
export const yieldCostText = (
  value: ReviewYieldRowValues["cost"],
  partial: boolean
) => {
  if ("low" in value) {
    return `${formatCost({ low: value.low, high: value.high, priced: true, reasons: new Set() })}${partial ? " partial" : ""}`;
  }

  return value.state === "unavailable" ? DASH : NA;
};

/** The `Cost / accepted` cell: `0 accepted` for a row with no accepted finding, else the cost cell's form of the value. */
export const costPerAcceptedText = (
  yieldValue: Pick<
    ReviewYieldRowValues,
    "accepted" | "costPartial" | "costPerAccepted"
  >
) =>
  yieldValue.accepted === 0 &&
  "state" in yieldValue.costPerAccepted &&
  yieldValue.costPerAccepted.state === "notApplicable"
    ? "0 accepted"
    : yieldCostText(yieldValue.costPerAccepted, yieldValue.costPartial);

/** A round's wall-span cell; `(CLI only)` marks a span that excludes native rounds. */
const spanTextOf = (wallMs: number | null, cliOnly: boolean) =>
  wallMs === null
    ? DASH
    : `${formatDuration(wallMs)}${cliOnly ? " (CLI only)" : ""}`;

// oxlint-disable-next-line eslint/complexity -- section assembly branches per run phase shape, fault presence, and unit-row coverage.
const buildSections = (
  runs: readonly RunFacts[],
  efficiency: ReturnType<typeof efficiencyOf>,
  grounding: readonly (RetroObservation & { run: number })[],
  runUnits: readonly (readonly Unit[])[],
  metadataLines: readonly string[],
  pricer?: Pricer
) => {
  const singleRun = runs.length === 1;
  const allUnits = runUnits.flat();
  const notes: string[] = [];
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
          [p.wallMs, p.driverMs, p.hostMs, p.userMs],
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
          (["wallMs", "driverMs", "hostMs", "userMs"] as const).map((k) =>
            sum(run.phases.map((p) => p[k]))
          ),
          run.invocations,
          units
        )
      );
    }

    if (run.fault) {
      notes.push(
        `- Run ${index + 1} fault: \`${run.fault.cls}\`${run.fault.effectId === undefined || run.fault.effectId === "" ? "" : ` in \`${run.fault.effectId}\``}; ${run.fault.waitBy === "user" ? "user" : "host"} wait ${formatDuration(run.fault.hostWaitMs)}; driver ${formatDuration(run.fault.driverMs)}.`
      );
    }
  }

  const TIMING_COLS = ["Wall", "Driver", "Host", "User wait"] as const;

  const showTiming = TIMING_COLS.map((_, idx) =>
    phaseRows.some((r) => r.timing[idx] !== undefined)
  );

  const mergePhases = (rest: PhaseRow[]) => ({
    label: DASH,
    phase: smaller(rest),
    timing: [0, 1, 2, 3].map((k) => sum(rest.map((r) => r.timing[k]))),
    items: rest.flatMap((r) => r.items),
    units: rest.flatMap((r) => r.units),
    tokens: 0,
    key: "",
    pinned: false,
  });

  interface TokenRow {
    stage: string;
    platform: string;
    role: string;
    model: string;
    effort: string;
    configured: boolean;
    samples: UsageSample[];
    measured: number;
    launched: number;
    coverageReasons: Set<CoverageReason>;
    costNotes: Set<string>;
    units: Unit[];
    tokens: number;
    key: string;
    coverage?: string;
  }

  const rows = new Map<string, TokenRow>();

  for (const u of allUnits) {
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

    const entry = rows.get(key) ?? {
      stage: u.stage,
      platform: u.platform,
      role: u.role,
      model: u.model,
      effort: u.effort,
      configured: u.configured,
      samples: [],
      measured: 0,
      launched: 0,
      coverageReasons: new Set<CoverageReason>(),
      costNotes: new Set<string>(),
      units: [],
      tokens: 0,
      key,
    };

    entry.launched += 1;
    entry.units.push(u);

    if (u.usage) {
      entry.measured += 1;
      entry.samples.push({
        usage: u.usage,
        platform: u.platform,
        reasoningInOutput: u.reasoningInOutput,
      });
      entry.tokens += billedTokens(u.usage, u.platform, u.reasoningInOutput);
    }

    for (const reason of u.coverage ?? []) {
      entry.coverageReasons.add(reason);
    }

    for (const reason of u.cost?.reasons ?? []) {
      entry.costNotes.add(reason);
    }

    rows.set(key, entry);
  }

  const sorted = [...rows.values()].toSorted(
    (a, b) =>
      stageRank(a.stage) - stageRank(b.stage) ||
      a.platform.localeCompare(b.platform) ||
      ["host", "subagent", "delegate"].indexOf(a.role) -
        ["host", "subagent", "delegate"].indexOf(b.role) ||
      a.model.localeCompare(b.model) ||
      a.effort.localeCompare(b.effort)
  );

  const platforms = new Set([
    ...sorted.map((r) => r.platform),
    ...runs.flatMap((r) => (r.hostUsage ? [r.hostUsage.platform ?? DASH] : [])),
    ...allUnits.map((u) => u.platform),
  ]);

  const coverageRow = (r: TokenRow) =>
    [
      r.coverage ??
        (r.role === "delegate"
          ? `${r.measured}/${r.launched}${r.coverageReasons.size ? ` ${[...r.coverageReasons].join(", ")}` : ""}`
          : DASH),
      ...knownSourceNotes(r.units),
    ].join(" · ");

  const costNotesRow = (r: TokenRow) =>
    [...r.costNotes, ...rateNotes(r.units)].join(", ") || DASH;

  type PlatformRow = Foldable & {
    platform: string;
    samples: UsageSample[];
    segments: string[];
    costNotes: string[];
  };

  const platformRows: PlatformRow[] = [];

  for (const platform of [...platforms].toSorted()) {
    const selected = sorted.filter((r) => r.platform === platform);

    const hosts = runs.flatMap((r) =>
      r.hostUsage && (r.hostUsage.platform ?? DASH) === platform
        ? [r.hostUsage]
        : []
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
        (i) => i.provider === platform && i.surface === "cli" && i.launched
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
        (n, s) => n + billedTokens(s.usage, s.platform, s.reasoningInOutput),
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
      const key = [yRow.kind, yRow.provider, yRow.model ?? ""].join("\0");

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
      a.provider.localeCompare(b.provider) ||
      (a.model ?? "").localeCompare(b.model ?? "")
  );

  const showFixInduced = yieldRows.some((entry) => (entry.fixInduced ?? 0) > 0);

  const yieldEntries = yieldRows.map((entry) => {
    const key = [entry.kind, entry.provider, entry.model ?? ""].join("\0");
    const units = yieldUnits.get(key) ?? [];
    const totalCost = sumCost(units.flatMap((u) => u.cost ?? []));
    const isToolRow = entry.kind === "tool";

    const partial =
      entry.measured < entry.launched ||
      units.some((u) => (u.coverage?.length ?? 0) > 0)
        ? " partial"
        : "";

    const costPartial =
      partial ||
      (units.some((u) => u.cost !== undefined && !u.cost.priced)
        ? " partial"
        : "");

    const models = [
      ...new Set(
        units
          .filter(
            (u) => u.usage !== undefined && u.model !== DASH && !u.configured
          )
          .map((u) => u.model)
      ),
    ];

    const priorLaunchesExcluded = entry.priorLaunches ?? 0;

    const costNotes =
      [
        ...totalCost.reasons,
        ...rateNotes(units),
        ...knownSourceNotes(units),
        ...(models.length && models.some((m) => m !== entry.model)
          ? [`reported: ${models.join(", ")}`]
          : []),
        ...(priorLaunchesExcluded > 0
          ? [`${priorLaunchesExcluded} prior-generation launches excluded`]
          : []),
      ].join(", ") || "none";

    const model = yieldModelOf(entry.kind, entry.model, isToolRow);

    const msc = `${entry.raised.MUST}/${entry.raised.SHOULD}/${entry.raised.CONSIDER}`;

    // A tool row has no launch and no cost, so its cost cells are `n/a` through the value.
    const value: ReviewYieldRowValues = {
      provider: entry.provider,
      model,
      raised: entry.raised,
      fixInduced: entry.fixInduced ?? 0,
      accepted: entry.accepted,
      rejected: entry.rejected,
      duplicate: entry.duplicate,
      cost: isToolRow ? { state: "notApplicable" } : costValueOf(totalCost),
      costPartial: totalCost.priced && costPartial !== "",
      costPerAccepted: costPerAcceptedValueOf(
        entry.accepted,
        isToolRow,
        totalCost
      ),
      priorLaunchesExcluded,
    };

    const line = row([
      entry.provider,
      value.model,
      msc,
      ...(showFixInduced ? [String(entry.fixInduced ?? 0)] : []),
      String(value.accepted),
      String(value.rejected),
      String(value.duplicate),
      yieldCostText(value.cost, value.costPartial),
      costPerAcceptedText(value),
      costNotes,
    ]);

    return { line, value };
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

  const pastCapLineOf = (line: PastCapRowValues) =>
    `- Rounds past cap: ${singleRun ? "" : `run ${line.run} `}${line.review} (cap ${line.cap}): ${cappedText({ kept: line.rounds.map((r) => `R${r.round} ${r.cause}`), omitted: line.omittedEntries })}`;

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

  const choiceLineOf = (choice: ReviewChoiceRowValues) => {
    const label = `${singleRun ? "" : `run ${choice.run} `}${choice.review}`;

    return choice.kind === "fix"
      ? `- Fix choices: ${label}: ${choice.proposed} proposed, ${choice.alternative} alternative`
      : `- Step-backs: ${label}: ${cappedText({ kept: choice.steps.map((s) => `R${s.round} ${s.outcome}`), omitted: choice.omittedEntries })}`;
  };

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

  const choiceBullets = [
    ...choiceLines.flatMap((line) =>
      keptChoices.has(line) ? [choiceLineOf(line.row)] : []
    ),
    ...capMarkerLines("- Fix choices:", fixCut.omitted),
    ...capMarkerLines("- Step-backs:", stepBackCut.omitted),
  ];

  const roundRowOf = (
    e: (typeof roundEntries)[number]
  ): ReviewRoundRowValues => ({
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
  });

  const roundRows = roundEntries.map(roundRowOf);

  const healthRows = roundRows.map((v) =>
    row([
      ...(singleRun ? [] : [String(v.run)]),
      v.review,
      `${v.round}/${v.totalRounds}`,
      spanTextOf(v.wallMs, v.cliOnly),
      countText(v.hostTurns),
      countText(v.reviewerTurns),
      countText(v.accepted),
      countText(v.rejected),
      countText(v.recurring),
    ])
  );

  // The header counts of the Review health section, shared by its text and its JSON.
  const reviewHeader = {
    reviews: reviewKeys.size,
    rounds: roundEntries.length,
    hostTurns: countOf(roundEntries.map((e) => e.hostTurns)),
    reviewerTurns: reviewerCountOf(roundEntries),
  };

  const reviewHealthValues = (fold: Fold): ReviewHealthValues => ({
    reviews: reviewHeader.reviews,
    rounds: reviewHeader.rounds,
    hostTurns: reviewHeader.hostTurns,
    reviewerTurns: reviewHeader.reviewerTurns,
    roundRows: roundRows.slice(0, fold.health),
    yields: yieldEntries.slice(0, fold.yield).map((y) => y.value),
    pastCap: pastCapCut.kept,
    choices: choiceLines.flatMap((line) =>
      keptChoices.has(line) ? [line.row] : []
    ),
  });

  const reviewHealth = (fold: Fold) => {
    if (!hasReviewHealth) {
      return [];
    }

    const out: string[] = ["## Review health", ""];

    if (roundEntries.length) {
      const kept = healthRows.slice(0, fold.health);
      out.push(
        `- ${plural(reviewHeader.reviews, "review")} · ${plural(reviewHeader.rounds, "round")} · Host turns ${countText(reviewHeader.hostTurns)} · Reviewer turns ${countText(reviewHeader.reviewerTurns)}`,
        ...pastCapCut.kept.map(pastCapLineOf),
        ...capMarkerLines("- Rounds past cap:", pastCapCut.omitted),
        ...choiceBullets,
        "",
        ...tableHeader([
          ...(singleRun ? [] : ["Run"]),
          "Review",
          ":Round",
          ":Wall span",
          ":Host turns",
          ":Reviewer turns",
          ":Accepted",
          ":Rejected",
          ":Recurring",
        ]),
        ...kept,
        ...foldNote(fold.health, healthRows.length, "review round rows"),
        ""
      );
    }

    if (!roundEntries.length && choiceBullets.length) {
      out.push(...choiceBullets, "");
    }

    if (yieldRows.length) {
      const kept = yieldEntries.slice(0, fold.yield).map((y) => y.line);
      out.push(
        "### Responder yield",
        "",
        ...tableHeader([
          "Provider",
          "Model",
          "M/S/C",
          ...(showFixInduced ? [":Fix-induced"] : []),
          ":Accepted",
          ":Rejected",
          ":Dup",
          ":Cost",
          ":Cost / accepted",
          "Notes",
        ]),
        ...kept,
        ...foldNote(fold.yield, yieldEntries.length, "yield rows"),
        ""
      );
    }

    return out;
  };

  const groundingCut = capList(grounding, LIST_CAPS.groundingRows);

  const groundingLines = () => {
    if (!grounding.length) {
      return [];
    }

    return [
      "### Grounding",
      "",
      ...tableHeader([
        ...(singleRun ? [] : ["Run"]),
        "Phase",
        "Evidence",
        "Assessment",
        "Proposed change",
      ]),
      ...groundingCut.kept.map((g) =>
        row([
          ...(singleRun ? [] : [String(g.run)]),
          g.id.slice("grounding-".length),
          g.evidence,
          g.impact,
          g.proposedFix,
        ])
      ),
      ...(groundingCut.omitted === 0
        ? []
        : ["", omittedAtCap(groundingCut.omitted)]),
      "",
    ];
  };

  const responseAgentRows = responseTableGroups(efficiency.responses, true);

  const tokenColumns = [
    ":Uncached input",
    ":Cache read",
    ":Cache write",
    ":Output",
    ":Reasoning",
    "Coverage",
    "Cost notes",
    ":Cost",
  ];

  const tier2Cost = (fold: Fold) => [
    "<details>",
    "",
    "<summary>Cost & token breakdown (platform, stage, model, and metadata)</summary>",
    "",
    ...metadataLines,
    "",
    "### Tokens by platform",
    "",
    ...tableHeader(["Platform", ...tokenColumns]),
    ...(platforms.size
      ? foldTable(platformRows, fold.platform, mergePlatforms).map((r) =>
          row([
            r.platform,
            ...sampleCells(r.samples),
            [...r.segments, ...knownSourceNotes(r.units)].join(" · ") || DASH,
            [...r.costNotes, ...rateNotes(r.units)].join(", ") || DASH,
            costText(r.units),
          ])
        )
      : [row(new Array<string>(9).fill(DASH))]),
    "",
    "### Tokens by stage",
    "",
    "Host/subagent stages are time-derived; delegates recorded.",
    "",
    ...tableHeader([
      "Stage",
      "Platform",
      "Role",
      "Model",
      "Effort",
      ...tokenColumns,
    ]),
    ...(sorted.length
      ? foldTable(sorted, fold.stage, mergeStages).map((entry) =>
          row([
            entry.stage,
            entry.platform,
            entry.role,
            configuredModelOf(entry.model, entry.configured),
            entry.effort,
            ...sampleCells(entry.samples),
            coverageRow(entry),
            costNotesRow(entry),
            costText(entry.units),
          ])
        )
      : [row(new Array<string>(13).fill(DASH))]),
    "",
    "</details>",
    "",
  ];

  const responseColumns = [
    "Event basis",
    ":Observed turns",
    "Coverage",
    ":Matched turns",
    ":Matched uncached input",
    ":Uncached input / turn",
    ":Tool calls (tool turns)",
  ];

  const tier2Efficiency = (fold: Fold) => {
    const { recovery } = efficiency;
    const kept = responseAgentRows.slice(0, fold.responses);
    const showRecovery = fold.responses === undefined || fold.responses > 0;

    return [
      "<details>",
      "",
      "<summary>Turn & context efficiency (by stage, role, and agent)</summary>",
      "",
      ...(showRecovery
        ? [
            `- CLI recovery: ${recovery.coverage}`,
            ...Object.entries(recovery.byCause).map(
              ([cause, { count, cost }]) =>
                `  - ${cause} · ${count} launches · ${cost ? formatCost({ ...cost, priced: true, reasons: new Set() }) + (cost.partial ? " (partial)" : "") : DASH}`
            ),
            "",
          ]
        : []),
      "### Context efficiency by stage and role",
      "",
      ...tableHeader(["Stage", "Role", ...responseColumns]),
      ...responseTableGroups(efficiency.responses, false).map((entry) =>
        row([entry.stage, entry.role, entry.basis, ...responseCells(entry)])
      ),
      "",
      "### Turns & context efficiency by agent",
      "",
      ...tableHeader([
        "Stage",
        "Role",
        "Agent",
        "Dispatch role",
        ...responseColumns,
      ]),
      ...kept.map((entry) =>
        row([
          entry.stage,
          entry.role,
          entry.agent ?? DASH,
          entry.dispatchRole,
          entry.basis,
          ...responseCells(entry),
        ])
      ),
      ...(kept.length < responseAgentRows.length
        ? [
            "",
            `${responseAgentRows.length - kept.length} response detail rows omitted. Stage totals include them.`,
          ]
        : []),
      "",
      `Agents with no label: ${countText(efficiency.agents.noLabel)}.`,
      "",
      "</details>",
      "",
    ];
  };

  const tier2Execution = (fold: Fold) => {
    const out: string[] = [
      "<details>",
      "",
      "<summary>Execution & review detail (phases, per-slot timing, and workload)</summary>",
      "",
      "### Phases",
      "",
      "Host and subagent cost is attributed to a phase by time; delegate cost and every token column use the recorded delegate phase.",
      "",
      ...tableHeader([
        ...(singleRun ? [] : ["Run"]),
        "Phase",
        "Outcome",
        ...TIMING_COLS.flatMap((column, index) =>
          showTiming[index] === true ? [`:${column}`] : []
        ),
        ":Invocations",
        ":Input",
        ":Cache read",
        ":Cache write",
        ":Output",
        ":Coverage",
        ":Cost",
      ]),
      ...foldTable(phaseRows, fold.phase, mergePhases, (r) => r.pinned).map(
        (r) =>
          row([
            ...(singleRun ? [] : [r.label]),
            r.phase,
            r.outcome ?? DASH,
            ...r.timing
              .filter((_, idx) => showTiming[idx] === true)
              .map(formatDuration),
            String(r.items.length),
            ...tokenCells(totals(usageSamples(r.items))),
            coverage(r.items),
            costText(r.units),
          ])
      ),
      ...(notes.length ? ["", ...notes] : []),
      "",
    ];

    if (timing.length) {
      out.push(...roundTimingLines(timing, fold.timing));
    }

    if (workload.length) {
      const storageFailed =
        sum(runs.map((run) => run.collection?.storageFailed)) ?? 0;

      const eligible = workload.filter(
        (round) => round.kind === "plan" || round.kind === "design"
      );

      const over = eligible.filter(
        (round) => (round.calls?.total ?? 0) > 10 || (round.hostTurns ?? 0) > 25
      );

      let overText = "";

      if (fold.workload === undefined) {
        overText = over
          .map((round) => `${round.review} round ${round.round}`)
          .join(", ");
      } else if (over.length > 0) {
        overText = plural(over.length, "round");
      }

      out.push(
        "### Review round workload",
        "",
        ...tableHeader([
          "Review",
          ":Round",
          "Toolkit calls",
          ":Host tokens",
          ":Host turns",
          ":Reviewer turns",
        ]),
        ...workload
          .slice(0, fold.workload)
          .map((round) =>
            row([
              round.review,
              String(round.round),
              round.calls
                ? `${num(round.calls.total)}${round.calls.phases.length ? `: ${round.calls.phases.map((p) => `${p.key} ${num(p.count)}`).join(" · ")}` : ""}`
                : DASH,
              round.calls && round.hostTokens !== undefined
                ? num(round.hostTokens)
                : DASH,
              round.hostTurns === undefined ? DASH : num(round.hostTurns),
              countText(reviewerCountOf([round])),
            ])
          ),
        "",
        "Observed toolkit calls only (`report`, `diagnostics`, and outside-window work excluded).",
        ...(fold.workload !== undefined && fold.workload < workload.length
          ? [`${workload.length - fold.workload} workload rows omitted.`]
          : []),
        ...(eligible.length
          ? [
              `Advisory budget (lightweight fix review): <=10 toolkit calls, <=25 host turns; over: ${
                overText === "" ? "none" : overText
              }`,
            ]
          : []),
        ...(storageFailed
          ? [
              `${plural(storageFailed, "capture storage failure")}: calls from failed updates may be missing from the counts above.`,
            ]
          : []),
        ""
      );
    }

    return [...out, "</details>", ""];
  };

  return {
    reviewHealth,
    reviewHealthValues,
    groundingLines,
    tier2Cost,
    tier2Efficiency,
    tier2Execution,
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
      health: healthRows.length,
      yield: yieldEntries.length,
      stage: sorted.length,
      phase: phaseRows.filter((r) => !r.pinned).length,
      platform: platformRows.length,
    },
  };
};

const appendixProviderOf = (i: InvocationFacts) => {
  if (i.surface === "native") {
    return `${i.provider} (native)`;
  }

  if (i.mode !== undefined && i.mode !== "" && i.mode !== "cli") {
    return `${i.provider} (${i.mode})`;
  }

  return i.provider;
};

const appendixIdentityOf = (
  i: InvocationFacts,
  review: boolean,
  ordinal: number | undefined
) => {
  if (i.subject !== undefined && i.subject !== "") {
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

const appendixOutcomeCellOf = (i: InvocationFacts) => {
  const suffix = [
    i.nudge === true ? " · nudge" : "",
    i.wrapUp === true ? " · wrapUp" : "",
    i.validationOutcome === undefined || i.validationOutcome === ""
      ? ""
      : ` · validation ${i.validationOutcome}`,
    i.routingOutcome === undefined || i.routingOutcome === ""
      ? ""
      : ` · routing ${i.routingOutcome}`,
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
const appendixPhaseOf = (run: RunFacts, i: InvocationFacts) => {
  const review = reviewSubjectKey(i.phase) !== undefined;

  const ordinal =
    i.attempt !== undefined && i.attempt > 0 ? i.attempt : undefined;

  return (
    phaseName(run, i.phase) +
    appendixIdentityOf(i, review, ordinal) +
    (i.slot === undefined || i.slot === "" ? "" : ` · slot ${i.slot}`)
  );
};

/** The Model cell of an appendix row; a reported model that differs from the configured one is named. */
const appendixModelOf = (i: InvocationFacts) => {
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
      provider: appendixProviderOf(i),
      model: appendixModelOf(i),
      effort: i.effort ?? null,
      durationMs:
        i.durationMs === undefined
          ? UNAVAILABLE_COUNT
          : { state: "exact", value: i.durationMs },
      outcome: appendixOutcomeCellOf(i),
    }))
  );

// oxlint-disable-next-line eslint/complexity -- appendix branches per invocation usage, reasoning presence, and provenance snapshot.
const appendix = (runs: readonly RunFacts[]) => {
  const singleRun = runs.length === 1;

  const configured = runs.some((run) =>
    run.invocations.some(
      (i) => i.configuredEffort !== undefined && i.configuredEffort !== ""
    )
  );

  const lines = [
    "<details>",
    "",
    "<summary>Invocations, provenance, and configuration</summary>",
    "",
    ...tableHeader([
      ...(singleRun ? [] : ["Run"]),
      "Phase",
      "Attempt id",
      "Provider",
      "Model",
      "Effort",
      ...(configured ? ["Configured effort"] : []),
      ":Duration",
      ":Input",
      ":Cache read",
      ":Cache write",
      ":Output",
      ":Reasoning",
      ":Total",
      "Outcome",
    ]),
  ];

  for (const [index, run] of runs.entries()) {
    for (const [attemptIndex, i] of run.invocations.entries()) {
      const launched = measured(i);

      const usage = launched
        ? totals([
            {
              usage: launched,
              platform: i.provider,
              reasoningInOutput: i.usage?.reasoningInOutput,
            },
          ])
        : undefined;

      const all = usage?.all;

      const apart = usage
        ? usage.all -
          usage.input -
          (usage.cacheRead ?? 0) -
          (usage.cacheWrite ?? 0) -
          usage.output
        : 0;

      let reasoningCell = DASH;

      if (usage?.reasoning !== undefined) {
        reasoningCell =
          apart > 0 ? num(apart) : `${num(usage.reasoning)} (in output)`;
      }

      const provider = appendixProviderOf(i);

      const model = appendixModelOf(i);

      lines.push(
        row([
          ...(singleRun ? [] : [String(index + 1)]),
          appendixPhaseOf(run, i),
          String(attemptIndex + 1),
          provider,
          model,
          i.surface === "native" && i.effort !== undefined && i.effort !== ""
            ? `${i.effort} (configured)`
            : (i.effort ?? DASH),
          ...(configured ? [i.configuredEffort ?? DASH] : []),
          formatDuration(i.durationMs),
          ...tokenCells(usage),
          reasoningCell,
          all === undefined ? DASH : num(all),
          appendixOutcomeCellOf(i),
        ])
      );
    }
  }

  lines.push("");

  for (const [index, run] of runs.entries()) {
    lines.push(
      `Run ${index + 1}: ${run.verb ?? DASH} · ${run.level ?? DASH} · pins ${run.pins ?? DASH} · ${run.outcome ?? DASH}.`,
      ""
    );

    for (const snapshot of run.provenance ?? [
      { version: run.version, build: run.build, config: run.config },
    ]) {
      if (
        (snapshot.version === undefined || snapshot.version === "") &&
        (snapshot.build === undefined || snapshot.build === "") &&
        snapshot.config === undefined
      ) {
        lines.push(
          "Provenance: unknown historical implementation and configuration.",
          ""
        );
      }

      lines.push(
        `Provenance: dispatch ${snapshot.version ?? DASH} · build ${snapshot.build ?? DASH}.`,
        ""
      );

      if (snapshot.config && Object.keys(snapshot.config).length) {
        lines.push(
          "```json",
          JSON.stringify(snapshot.config, null, 2),
          "```",
          ""
        );
      }
    }
  }

  return [...lines, "</details>", ""];
};

const recoveryCount = (n: number | undefined) =>
  n === undefined ? "uncollected" : num(n);

const recoveryLines = (runs: readonly RunFacts[]) => {
  const selections = runs
    .flatMap((run) => run.recoverySelections ?? [])
    .toSorted(
      (a, b) =>
        a.round - b.round ||
        a.generation - b.generation ||
        a.ref.localeCompare(b.ref)
    );

  if (!selections.length) {
    return [];
  }

  const executions = new Map<
    string,
    NonNullable<RunFacts["recoveryExecutions"]>
  >();

  for (const execution of runs.flatMap((run) => run.recoveryExecutions ?? [])) {
    const group = executions.get(execution.ref) ?? [];
    group.push(execution);
    executions.set(execution.ref, group);
  }

  const lines = selections.slice(0, 5).map(({ ref, round, generation }) => {
    const observed = executions.get(ref) ?? [];

    const details = observed
      .slice(0, 3)
      .map(
        ({ reused, launched, unresolved }) =>
          `reused ${recoveryCount(reused)}, launched ${recoveryCount(launched)}, unresolved ${recoveryCount(unresolved)}`
      )
      .join(" · ");

    return `  - Code integration R${round} g${generation} (${ref}) · ${details || "Execution uncollected"}${observed.length > 3 ? ` · ${observed.length - 3} more calls` : ""}`;
  });

  if (selections.length > 5) {
    lines.push(`  - ${selections.length - 5} more selections`);
  }

  return ["- Explicit review recovery (logical slots per call)", ...lines];
};

const isGrounding = (o: RetroObservation) => o.id.startsWith("grounding-");

const fitsReport = (text: string, limit: number) =>
  Buffer.byteLength(text) <= limit;

// NOTE: The byte cut keeps 256 bytes for its closing line, so a smaller limit cannot hold a cut report.
const MIN_REPORT_BYTES = 4096;

/** One aggregate line across runs; the stage table carries the verification tokens and cost. */
const verificationLine = (runs: readonly RunFacts[]) => {
  const parts = runs.flatMap((run) =>
    run.verification ? [run.verification] : []
  );

  if (!parts.length) {
    return [];
  }

  const total = (pick: (part: (typeof parts)[number]) => number) =>
    parts.reduce((n, part) => n + pick(part), 0);

  const untimed = total((part) => part.untimed ?? 0);

  return [
    `- Verification: ${plural(
      total((part) => part.cycles),
      "cycle"
    )} · ${formatDuration(total((part) => part.durationMs))} · ${plural(
      total((part) => part.verifiers),
      "verifier"
    )} returned${untimed ? ` (${untimed} without a recorded start)` : ""}`,
    "",
  ];
};

/** Renders the session report from every run's facts; compaction drops the Appendix, then lower-severity findings, then folds Tier-2 details before Tier-1 yield. */

// oxlint-disable-next-line eslint/complexity -- report assembly branches per host/provenance presence and compaction tier.
export const renderDiagnostics = (
  input: readonly RunFacts[],
  pricer?: Pricer,
  reportBytes: number = DIAGNOSTIC_LIMITS.reportBytes
) => {
  if (reportBytes < MIN_REPORT_BYTES) {
    throw new RangeError(`reportBytes must be at least ${MIN_REPORT_BYTES}`);
  }

  const fits = (text: string) => fitsReport(text, reportBytes);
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
      ...heuristics(run, pricer, index + 1),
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
    runs.filter((run) => gapRolesOf(run).includes(role)).length;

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

  const {
    total,
    priced,
    unpriced,
    coverage: scope,
    rateBasis,
    roles,
  } = costCoverage(runs, pricer, allUnits);

  const collected = retro.filter((r) => r !== undefined);

  const retroRejections = RETRO_REJECTIONS.flatMap((reason) => {
    const count = sum(collected.map((r) => r.rejectedBy[reason])) ?? 0;

    return count > 0 ? [`${reason} ${count}`] : [];
  });

  const hosts = [
    ...new Set(
      runs.flatMap((run) => {
        if ((run.hosts?.length ?? 0) > 0) {
          return run.hosts ?? [];
        }

        return run.host === undefined || run.host === "" ? [] : [run.host];
      })
    ),
  ];

  const hostCut = capList(hosts, LIST_CAPS.hosts);
  const hostsText = cappedText(hostCut);

  const osCut = capList(
    [...new Set(runs.map((run) => run.os ?? DASH))],
    LIST_CAPS.osValues
  );

  const osText = cappedText(osCut);

  const measuredPlatforms = [
    ...new Set(
      runs.flatMap((run) => {
        const host = run.hostUsage;

        return host !== undefined &&
          host.platform !== undefined &&
          host.platform !== "" &&
          host.rows.some((r) => r.role === "host")
          ? [host.platform]
          : [];
      })
    ),
  ];

  const hostScope =
    hosts.length > 1
      ? ` · ${measuredPlatforms.length ? `host rows measure the ${measuredPlatforms.join(", ")} thread; other hosts' threads are unmeasured` : "no host thread is measured"}`
      : "";

  const days = rateBasis.effectiveDays;

  const dayText =
    days.length > 8
      ? `${days.length} rate days or base-rate fallbacks`
      : days.map((day) => day ?? "base-rate fallback").join(", ") || DASH;

  const collectionPartial = runs.some((r) =>
    Object.entries(r.collection ?? {}).some(
      ([key, n]) => key !== "completed" && n > 0
    )
  );

  let collectionState = "unknown";

  if (collectionPartial) {
    collectionState = "partial";
  } else if (runs.some((r) => (r.collection?.completed ?? 0) > 0)) {
    collectionState = "complete for observed captures";
  }

  const retroStates = unique(
    runs.map((run, index) => run.retroState ?? retro[index]?.state ?? "missing")
  );

  const hasHostRows = runs.some((run) => (run.hostUsage?.rows.length ?? 0) > 0);

  const metadataLines = [
    `- Build: ${unique(runs.flatMap((run) => (run.provenance ?? [{ version: run.version, build: run.build }]).map((p) => `dispatch ${p.version ?? DASH} · build ${p.build ?? DASH}`)))}`,
    `- Host: ${hostsText}${hostScope} · OS: ${osText}`,
    ...(pricer
      ? [
          `- Rate basis: table ${rateBasis.tableAsOf} · UTC day ${dayText} · ${rateBasis.originCounts.shipped} shipped, ${rateBasis.originCounts.override} override · ${rateBasis.matchCounts.qualified} qualified, ${rateBasis.matchCounts.wildcard} wildcard, ${rateBasis.matchCounts.generic} generic`,
        ]
      : []),
    ...(runs.some((run) => run.timingScope === "tool-calls")
      ? [
          `- Timing scope: summed tool-call durations (overlap possible); host reasoning, user wait, ${hasHostRows ? "native/writer timing" : "native/writer usage"}, pre-enablement work unavailable.`,
        ]
      : []),
    hasHostRows
      ? "- Full conversation totals: host/subagent cover current host thread in window; other threads, full collection, and storage loss are unobservable."
      : "- Full conversation totals unavailable: CLI launches only; full collection and storage loss are unobservable.",
    `- Host retro: ${retroStates} · ${sum(collected.map((r) => r.values.length)) ?? 0} accepted · ${sum(collected.map((r) => r.rejected)) ?? 0} rejected${retroRejections.length ? ` (${retroRejections.join(", ")})` : ""}`,
    `- Collection health: ${collectionState} · corrupt ${num(sum(runs.map((r) => r.collection?.corrupt)))} · unreadable ${num(sum(runs.map((r) => r.collection?.unreadable)))} · incomplete ${num(sum(runs.map((r) => r.collection?.incomplete)))} · storage-failed ${num(sum(runs.map((r) => r.collection?.storageFailed)))}`,
  ];

  const efficiency = efficiencyOf(runs, pricer);
  const { recovery } = efficiency;

  const anyHostGap = runs.some(hostGap);
  const anySubagentGap = runs.some(subagentGap);
  const hostTurnsComplete = !anyHostGap && !anySubagentGap;

  const userTurnsTotal = countOf(
    runs.map((r) => (hasCompleteUser(r) ? r.hostUsage?.userTurns : undefined))
  );

  const {
    llmTurns: llmTurnsTotal,
    toolCalls: toolCallsTotal,
    toolTurns: toolTurnsTotal,
  } = usageCountsOf(allTurnRows, summaryGapUnits);

  const summaryLimited = allTurnRows.some((r) => r.limited === true);

  const allHaveCollection = runs.every(
    (r) =>
      r.collection?.completed !== undefined &&
      r.collection?.incomplete !== undefined
  );

  const sessionActions = allHaveCollection
    ? sum(
        runs.map(
          (r) =>
            (r.collection?.completed ?? 0) + (r.collection?.incomplete ?? 0)
        )
      )
    : undefined;

  const workloadCalls = runs
    .flatMap((r) => r.roundWorkload ?? [])
    .flatMap((w) => (w.calls ? [w.calls.total] : []));

  // The collection record counts the toolkit calls when every run has one; otherwise the review window does.
  const toolkitCalls = countOf(
    allHaveCollection
      ? [sessionActions]
      : [workloadCalls.length > 0 ? sum(workloadCalls) : undefined]
  );

  let toolkitCallsText = `Captured toolkit calls ${DASH}`;

  if (allHaveCollection) {
    toolkitCallsText = `Captured toolkit calls ${countText(toolkitCalls)}${collectionPartial ? " (partial)" : ""} (excl. report/diagnostics)`;
  } else if (workloadCalls.length > 0) {
    toolkitCallsText = `Review-window toolkit calls ${countText(toolkitCalls)} (excl. report/diagnostics)`;
  }

  const subagentCountTotal = countOf(
    runs.map((r) => r.hostUsage?.subagentCount)
  );

  const maxSubagentDepthVals = runs.map((r) => r.hostUsage?.maxSubagentDepth);

  const maxSubagentDepthTotal =
    maxSubagentDepthVals.length &&
    maxSubagentDepthVals.every((v) => v !== undefined)
      ? Math.max(...maxSubagentDepthVals)
      : undefined;

  const wasteCostText = recovery.wasteCost
    ? `${formatCost({ ...recovery.wasteCost, priced: true, reasons: new Set() })}${recovery.wasteCost.partial ? " (partial)" : ""}`
    : DASH;

  // A priced total of 0 makes the share a measured zero; no waste cost or no priced total leaves no share.
  const noShareText =
    recovery.wasteCost && total.priced && midOf(total) === 0 ? NA : DASH;

  const wasteShareText =
    recovery.wasteShare === null
      ? noShareText
      : `${pct(recovery.wasteShare)}${recovery.wastePartial ? " (partial)" : ""}`;

  const warnings: string[] = [];

  if (!pricer) {
    warnings.push("- Rate warning: rate table unavailable");
  }

  if (rateBasis.originCounts.override > 0) {
    warnings.push(
      `- Rate warning: ${plural(rateBasis.originCounts.override, "override rate")} applied`
    );
  }

  if (scope.partial) {
    warnings.push(`- Coverage warning: partial (${scope.reasons.join(", ")})`);
  }

  if (hosts.length > 1 || runs.some((r) => r.hostUsage?.unavailable)) {
    warnings.push(`- Host warning: ${hostsText}${hostScope}`);
  }

  if (collectionPartial) {
    warnings.push(
      `- Collection warning: partial · corrupt ${num(sum(runs.map((r) => r.collection?.corrupt)))} · unreadable ${num(sum(runs.map((r) => r.collection?.unreadable)))} · incomplete ${num(sum(runs.map((r) => r.collection?.incomplete)))} · storage-failed ${num(sum(runs.map((r) => r.collection?.storageFailed)))}`
    );
  }

  if (
    runs.some((r, i) =>
      ["invalid", "malformed", "unreadable"].includes(
        r.retroState ?? retro[i]?.state ?? ""
      )
    )
  ) {
    warnings.push(`- Retro warning: ${retroStates}`);
  }

  // Role table (reconciles Summary & Stage via allTurnRows)
  const roleGroups = ROLE_KEYS.map((role) => {
    const tRows = allTurnRows.filter((r) => r.role === role);
    const rUnits = allUnits.filter((u) => u.role === role);
    const meta = defined(roles.find((r) => r.role === role));

    const roleLimited = tRows.some((r) => r.limited === true);

    const cov = [...meta.coverage, ...(roleLimited ? ["limited"] : [])];

    const rPartial =
      (role === "host" && anyHostGap) ||
      (role === "subagent" && anySubagentGap);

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
      coverage: cov.join(", ") || "no recorded launches",
      coverageCounts: meta.counts,
      limited: roleLimited,
    };
  });

  const roleShares = computeShares(roleGroups);

  // Stage table (reconciles Summary & Role via allTurnRows)
  const stageKeys = [
    ...new Set([
      ...STAGE_ORDER.filter(
        (s) =>
          allTurnRows.some((r) => r.stage === s) ||
          runs.some((run) => run.hostUsage?.userTurnsByStage?.[s] !== undefined)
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
      (n, r) =>
        n + billedTokens(defined(r.usage), r.platform, r.reasoningInOutput),
      0
    );

    const userTurns =
      stage === DASH
        ? UNAVAILABLE_COUNT
        : countOf(
            runs.map((r) =>
              hasCompleteUser(r)
                ? ((hostStage && r.hostUsage?.userTurnsByStage?.[hostStage]) ??
                  0)
                : undefined
            )
          );

    const stLimited = tRows.some((r) => r.limited === true);

    const stPartial =
      (sUnits.some((u) => u.role === "host") && anyHostGap) ||
      (sUnits.some((u) => u.role === "subagent") && anySubagentGap);

    return {
      stage,
      cost: sumCost(costsOf(tRows)),
      tokens,
      hasUsage: obs.length > 0,
      cacheHit: cacheHitOf(sUnits, stPartial),
      userTurns,
      ...usageCountsOf(tRows, stageGapUnits(stage)),
      limited: stLimited,
    };
  });

  const stageShares = computeShares(stageGroups);

  const summaryColumns = [
    "Share",
    ":Cost",
    ":Tokens (all classes)",
    ":Cache hit",
    ":User turns",
    ":LLM turns",
    ":Tool calls (tool turns)",
  ];

  const roleColumns = [
    ...summaryColumns.slice(0, 3),
    ":Cache-read share",
    ...summaryColumns.slice(3),
  ];

  // The Summary numbers: each bullet prints from these values, and the JSON `summary` holds the same ones.
  const noShareRatio =
    noShareText === NA ? NOT_APPLICABLE_RATIO : UNAVAILABLE_RATIO;

  const wasteShareRatio =
    recovery.wasteShare === null
      ? noShareRatio
      : {
          state: "exact" as const,
          value: recovery.wasteShare,
          partial: recovery.wastePartial,
        };

  const summaryValues: SummaryValues = {
    runs: runs.length,
    captureSpanMs: captureSpanOf(runs),
    toolkitMs:
      sum(runs.flatMap((run) => run.phases.map((p) => p.wallMs))) ?? null,
    cost: costValueOf(total),
    costPartial: total.priced && scope.partial,
    priced,
    unpriced,
    cacheHit: cacheHitOf(allUnits, !hostTurnsComplete),
    limited: summaryLimited,
    userTurns: userTurnsTotal,
    llmTurns: llmTurnsTotal,
    toolCalls: toolCallsTotal,
    toolTurns: toolTurnsTotal,
    toolkitCalls,
    subagents: subagentCountTotal,
    maxSubagentDepth: countOf([maxSubagentDepthTotal]),
    waste: {
      cost: recovery.wasteCost
        ? { low: recovery.wasteCost.low, high: recovery.wasteCost.high }
        : { state: "unavailable" },
      costPartial: recovery.wasteCost?.partial === true,
      share: wasteShareRatio,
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

  const leadHead = [
    "# Dispatch diagnostics",
    "",
    "Review before sharing: dispatch-owned data only (no source, objective, paths, identities); fixes unverified.",
    "",
    "`—` unavailable · `n/a` not applicable · `≥` lower bound · `~` USD estimate · bars show cost-midpoint share (or tokens if unpriced).",
    "",
    "## Summary",
    "",
    `- Runs: ${summaryValues.runs} · Host: ${hostsText} · OS: ${osText} · Capture span: ${captureSpanText(summaryValues.captureSpanMs)} · Toolkit time: ${formatDuration(summaryValues.toolkitMs ?? undefined)}`,
    `- Estimated cost ${pricer ? formatCost(total) : "not estimated (rate table unavailable)"}${summaryValues.costPartial ? " (partial)" : ""} · priced ${summaryValues.priced} · unpriced ${summaryValues.unpriced} · Cache hit: ${ratioText(summaryValues.cacheHit)}`,
    `- Turns: User ${countText(summaryValues.userTurns)} · LLM ${countText(summaryValues.llmTurns, summaryValues.limited)} · Tool calls ${toolCellOf(summaryValues.toolCalls, summaryValues.toolTurns, summaryValues.limited)} · ${toolkitCallsText}`,
    `- Subagents: ${countText(summaryValues.subagents)} · max depth ${countText(summaryValues.maxSubagentDepth)}`,
  ];

  // Top findings sit in the Summary after the Subagents bullet; `keep` is the number of findings the report keeps.
  const topFindingsLines = (keep: number) =>
    keep === 0
      ? []
      : [
          `- Top findings: ${findings
            .slice(0, Math.min(keep, 3))
            .map((f, i) => `${i + 1}. ${summaryLine(f)}`)
            .join("; ")}`,
        ];

  const termsLines = [
    "Terms:",
    "- Capture span: earliest capture start to latest recorded end, across runs; it includes the time between toolkit calls. `≥` marks a capture with no recorded end. Toolkit time: the sum of phase wall times, so overlapping phases add up.",
    "- Tokens (all classes): input, output, cache-read and cache-write tokens, plus reasoning tokens where the platform bills them apart. Cache-read share: cache-read tokens ÷ Tokens (all classes) of the role. Cache hit: cache-read tokens ÷ (input + cache-read + cache-write) of the units that report cache counters.",
    "- Tool calls: each tool invocation. Tool turns: LLM turns that called at least one tool.",
    "- Usage group: one folded host or subagent usage row for a stage, model and effort; not an agent or a message.",
    "- Delegate usage sources: `session` (transcript), `stdout` (delegate output), `stdout fallback` (stdout used when the transcript was unavailable), `legacy source unknown` (usage without a recorded source), `unmeasured` (no usage).",
    "- `none`: a notes cell with no source or rate note, or a finding whose Source line cites no row.",
    "- Source: a finding's heuristic or retro id and run, then the rows it cites: `agents` (agent table), `reviews` (review subject key, on its round rows), `attempts` (attempt id, in the appendix), or a record kind. `omitted N`: cited rows this report does not print. `not recorded`: a retro finding, whose sources are not recorded.",
    "- `toolkit refusals`: H8 reads rejected toolkit operations; `writer launches`: H9 reads writer relaunches. Neither cites a row.",
    "- Attempt id: the ordinal of an invocation row in the appendix, per run, in print order.",
    "- Launch: the attempt ordinal Dispatch stored for a launch; the appendix shows it as `launch`.",
    "- Review subject key: the `review-<16 hex>` key of a review; its round rows print it and findings cite it.",
    "- `partial`: the run has a measured gap. The Summary Coverage warning and the Role table Coverage column name each reason. A cost or share marked `partial` omits that gap. `limited`: a Codex turn count taken from token-count events. Unmeasured unit: a lower-bound count states the number of its unmeasured units; one missing host or subagent read counts in each row it can lower; a lower-bound capture span states no count.",
    "- Dispatch role: the role Dispatch launched the agent under (`explorer`, `utility`, `writer`, `reviewer`, `child-orchestrator`); `unknown` when no launch record matches, or the records of one agent disagree.",
    "- Agents with no label: identities past the label cap of a run; a `≥` count has records that may hold more identities.",
    "- `+N omitted at the list cap`: a list stops at its cap; N values are not printed.",
  ];

  const driverTable = costDrivers(allUnits);

  const leadTail = [
    ...recoveryLines(runs),
    `- Waste / recovery: ${wasteCostText} · share ${wasteShareText} · extra ${countText(summaryValues.recovery.extraLaunches)} · superseded ${countText(summaryValues.recovery.supersededLaunches)} · nudge ${countText(summaryValues.recovery.nudges)} · wrap-up ${countText(summaryValues.recovery.wrapUps)} · writer relaunches ${countText(summaryValues.recovery.writerRelaunches)}`,
    ...warnings,
    "",
    ...termsLines,
    "",
    "### Spend & Turns by Role",
    "",
    ...tableHeader(["Role", ...roleColumns, "Coverage"]),
    ...roleGroups.map((g, i) =>
      row([
        g.label,
        shareBar(roleShares[i] ?? null),
        formatCost(g.cost),
        g.hasUsage ? num(g.tokens) : DASH,
        ratioText(g.cacheReadShare),
        ratioText(g.cacheHit),
        countText(g.userTurns),
        countText(g.llmTurns),
        toolCellOf(g.toolCalls, g.toolTurns),
        g.coverage,
      ])
    ),
    "",
    "### Spend & Turns by Stage",
    "",
    ...(hostTurnsComplete
      ? []
      : [
          "Stage totals use measured usage groups. The Summary flags missing host or subagent data.",
          "",
        ]),
    ...tableHeader(["Stage", ...summaryColumns]),
    ...(stageGroups.length
      ? stageGroups.map((g, i) =>
          row([
            g.stage,
            shareBar(stageShares[i] ?? null),
            formatCost(g.cost),
            g.hasUsage ? num(g.tokens) : DASH,
            ratioText(g.cacheHit),
            countText(g.userTurns),
            countText(g.llmTurns, g.limited),
            toolCellOf(g.toolCalls, g.toolTurns, g.limited),
          ])
        )
      : [row(new Array<string>(8).fill(NA))]),
    "",
    ...verificationLine(runs),
    ...driverTable.lines,
  ];

  const sections = buildSections(
    runs,
    efficiency,
    grounding,
    runUnits,
    metadataLines,
    pricer
  );

  const findingLines = (keep: number, appendixPrinted: boolean) => {
    if (!findings.length) {
      return ["## Findings", "", "No findings.", ""];
    }

    const lines = ["## Findings", ""];

    for (const [i, f] of findings.slice(0, keep).entries()) {
      const sources = sourcesTextOf(
        printedSourcesOf(f.sources, appendixPrinted),
        runs.length > 1
      );

      lines.push(
        `### ${i + 1}. ${CATEGORIES[f.category]} · \`${f.component}\``,
        "",
        `- Source: ${sourceOf(f)} · run ${f.run ?? DASH} · ${sources}`,
        `- Evidence: ${md(f.evidence)}`,
        `- Impact: ${md(f.impact)}`,
        `- Proposed fix (unverified): ${md(f.proposedFix)}`,
        ""
      );
    }

    if (keep < findings.length) {
      lines.push(
        `${plural(findings.length - keep, "lower-severity finding")} omitted at the report size limit.`,
        ""
      );
    }

    return lines;
  };

  const tail = appendix(runs);
  const copilot = copilotDetails(runs);

  const counts: Record<FoldTable, number> = {
    ...sections.counts,
    copilot: copilot.count,
  };

  const assemble = (withAppendix: boolean, keep: number, fold: Fold = {}) =>
    [
      ...leadHead,
      ...topFindingsLines(keep),
      ...leadTail,
      ...sections.reviewHealth(fold),
      ...sections.groundingLines(),
      ...findingLines(keep, withAppendix),
      ...sections.tier2Cost(fold),
      ...sections.tier2Efficiency(fold),
      ...sections.tier2Execution(fold),
      ...copilot.render(fold.copilot),
      ...(withAppendix
        ? tail
        : [
            "<details>",
            "",
            "<summary>Invocations, provenance, and configuration</summary>",
            "",
            "Omitted at the report size limit.",
            "",
            "</details>",
            "",
          ]),
    ].join("\n");

  // The printed state of the text: whether the appendix prints and how many findings it keeps; the model holds the same.
  let shown = { appendixPrinted: true, keep: findings.length };
  let text = assemble(true, findings.length);

  if (!fits(text)) {
    shown = { appendixPrinted: false, keep: findings.length };
    text = assemble(false, findings.length);
  }

  for (let keep = findings.length - 1; !fits(text) && keep >= 0; keep -= 1) {
    shown = { appendixPrinted: false, keep };
    text = assemble(false, keep);
  }

  const fold: Fold = {};

  for (const table of FOLD_ORDER) {
    if (fits(text)) {
      break;
    }

    if (!counts[table]) {
      continue;
    }

    const render = (n: number) => assemble(false, 0, { ...fold, [table]: n });
    let lo = 0;

    for (let hi = fits(render(0)) ? counts[table] - 1 : 0; lo < hi;) {
      const mid = Math.floor((lo + hi + 1) / 2);

      if (fits(render(mid))) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }

    fold[table] = lo;
    text = render(lo);
    shown = { appendixPrinted: false, keep: 0 };
  }

  const truncated = !fits(text);

  if (truncated) {
    const cut = Buffer.from(text)
      .subarray(0, reportBytes - 256)
      .toString();

    text = `${cut.slice(0, cut.lastIndexOf("\n"))}\n\nTruncated at the report size limit.\n`;
  }

  // Each folded table holds the rows it kept; the rest print as one merged row, so its omitted count is the rest.
  const tableRows = Object.fromEntries(
    FOLD_ORDER.flatMap((table) =>
      fold[table] === undefined
        ? []
        : [[table, counts[table] - fold[table]] as const]
    )
  );

  const model: ReportModel = truncated
    ? { truncated: true }
    : {
        truncated: false,
        summary: summaryValues,
        reviewHealth: sections.reviewHealthValues(fold),
        costDrivers: driverTable.drivers,
        invocations: shown.appendixPrinted ? invocationRowsOf(runs) : [],
        roles: roleGroups.map((g, i) => ({
          ...turnValuesOf(g, roleShares[i] ?? null),
          role: g.role,
          label: g.label,
          cacheReadShare: g.cacheReadShare,
          coverage: g.coverageCounts,
          limited: g.limited,
        })),
        stages: stageGroups.map((g, i) => ({
          ...turnValuesOf(g, stageShares[i] ?? null),
          stage: g.stage,
          limited: g.limited,
        })),
        agents: {
          // The identities of the agent-table rows the fold kept; a row the fold removed is not an agent row of the report.
          rows: agentRowsOf(
            runs,
            groupResponseRows(efficiency.responses, true)
              .slice(0, fold.responses)
              .flatMap((group) => group.entries),
            pricer
          ).map(agentValuesOf),
          noLabel: efficiency.agents.noLabel,
          responseRows: responseTableGroups(efficiency.responses, true)
            .slice(0, fold.responses)
            .map(agentResponseValuesOf),
        },
        findings: findings.slice(0, shown.keep).map((f) =>
          findingValuesOf({
            ...f,
            sources: printedSourcesOf(f.sources, shown.appendixPrinted),
          })
        ),
        omitted: {
          ...sections.omitted,
          hosts: hostCut.omitted,
          osValues: osCut.omitted,
          findings: findings.length - shown.keep,
          costDrivers: driverTable.more?.count ?? 0,
          costDriversUnpriced: driverTable.more?.unpriced ?? 0,
          tableRows,
        },
      };

  return {
    text,
    findings: findings.length,
    ...opt("top", findings[0] && summaryLine(findings[0])),
    model,
  };
};

const copilotDetails = (runs: readonly RunFacts[]) => {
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
    if (run.hostUsage?.platform === "copilot") {
      for (const r of run.hostUsage.rows) {
        values.push({
          stage: r.stage,
          role: r.role,
          agent: r.agent,
          model: r.model,
          effort: r.effort,
          depth: r.maxDepth,
          copilot: r.copilot,
        });
      }
    }

    for (const i of run.invocations) {
      if (i.provider === "copilot" && measured(i)) {
        const actors = i.usage?.actors ?? [];

        if (actors.length > 0) {
          for (const a of actors) {
            values.push({
              stage: phaseName(run, i.phase),
              role: a.role,
              agent: a.agent,
              model: a.model,
              effort: a.effort,
              depth: a.depth,
              copilot: a.copilot,
            });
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

  const count = Math.min(values.length, MAX_RESPONSE_AGENTS);

  return {
    count,
    render: (keep = count) => {
      if (!values.length) {
        return [];
      }

      const reasons = [
        ...(values.length > count
          ? [
              `${values.length - count} beyond the ${MAX_RESPONSE_AGENTS}-row detail cap`,
            ]
          : []),
        ...(keep < count
          ? [`${count - keep} additional rows omitted at the report size limit`]
          : []),
      ];

      return [
        "<details>",
        "",
        "<summary>Copilot accounting evidence</summary>",
        "",
        "Supported local records only; unknown formats and unresolved nesting limit coverage. Reported nano-AI units and premium-request multipliers are not USD or final charges. Token-priced costs are USD estimates.",
        "",
        ...tableHeader([
          "Stage",
          "Role",
          "Actor",
          "Model (observed)",
          "Effort (observed)",
          ":Depth",
          "Tokens / lineage / actors",
          ":Reported nano-AI units",
          "Multiplier",
          "Billing state / coverage",
        ]),
        ...values
          .slice(0, keep)
          .map((v) =>
            row([
              v.stage,
              v.role,
              v.agent ?? "Other or unknown actors",
              v.model || DASH,
              v.effort ?? DASH,
              v.depth === undefined ? DASH : String(v.depth),
              v.copilot
                ? `${v.copilot.tokenCoverage} / ${v.copilot.lineageCoverage} / ${v.copilot.actorCoverage}`
                : "unknown",
              v.copilot?.billing.totalNanoAiu === undefined
                ? DASH
                : String(v.copilot.billing.totalNanoAiu),
              v.copilot?.billing.multipliers?.join(", ") ?? DASH,
              `${v.copilot?.billing.statuses?.join(", ") ?? DASH} / ${v.copilot?.billing.coverage ?? "unknown"}`,
            ])
          ),
        ...(keep < values.length
          ? [
              "",
              `Detail coverage partial: ${values.length - keep} accounting rows omitted (${reasons.join("; ")}); measured token and cost rollups retain all rows.`,
            ]
          : []),
        "",
        "</details>",
        "",
      ];
    },
  };
};
