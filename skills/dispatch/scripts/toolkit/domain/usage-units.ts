import { hasText } from "../../lib/json.ts";
import { priceRebuilds, sumCost } from "../../lib/pricing.ts";
import type { Cost, Pricer } from "../../lib/pricing.ts";
import type { DispatchRole } from "../../lib/usage/dispatch-role.ts";
import {
  LIMITED_RESPONSE_BASES,
  STAGE_ORDER,
  splitUsageKey,
  withoutActivity,
  MAX_RESPONSE_AGENTS,
} from "../../lib/usage/rows.ts";
import type {
  CacheRebuilds,
  CoverageReason,
  HostUsageRow,
} from "../../lib/usage/rows.ts";
import { defined, opt } from "./defined.ts";
import { DELEGATE_CHILD_PREFIX } from "./diagnostic-events.ts";
import {
  completeDelegateResponses,
  isSessionDelegate,
} from "./diagnostics-facts.ts";
import type { InvocationFacts, RunFacts } from "./diagnostics-facts.ts";
import type { RatioValue, RoleLabel } from "./diagnostics-types.ts";
import type {
  DelegateResponseFacts,
  ModelUsage,
  Usage,
} from "./diagnostics-usage.ts";
import { DASH, NA } from "./format.ts";
import {
  NOT_APPLICABLE_RATIO,
  UNAVAILABLE_RATIO,
  countOf,
  exactOf,
  midOrNone,
} from "./report-values.ts";
import { billedTokens, measured, isLaunchedCli } from "./usage-math.ts";
import type { UsageSample } from "./usage-math.ts";

/** The launches with an unrecorded step among the rows, each counted once however many rows it has. */
export const unrecordedOf = (rows: readonly { unrecorded?: object }[]) =>
  new Set(rows.flatMap((r) => r.unrecorded ?? [])).size;

/** LLM turns, tool calls and tool turns of turn rows, each with the same extra gap units and one per launch with an unrecorded step. */
export const usageCountsOf = (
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
  dispatchRole?: DispatchRole;
  /** The run-qualified label the agent table prints; absent when the source names no agent. */
  agent?: string;
  /** A call of the advisor model inside its parent agent's turn; the unit keeps its parent's role and tier. */
  advisor?: true;
  /** The launch a delegate unit belongs to; absent on a host or subagent unit. */
  launch?: InvocationFacts;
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

export const priceUnitFor = (
  pricer: Pricer,
  model: string,
  usage: ModelUsage | undefined,
  inOutput: boolean | undefined,
  onDate: string | undefined
): Cost => {
  if (usage && model !== DASH) {
    return pricer.price(model, usage, inOutput, onDate);
  }

  return {
    priced: false,
    reasons: new Set([usage === undefined ? "no usage" : "unpriced model"]),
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
export const hostStageOfPhase = (phase: string | undefined) =>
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

export const invocationUnits = (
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
  pricer: Pricer | undefined,
  onDate: string | undefined
) => {
  const out: Unit[] = [];
  const { usage } = i;
  const effort = i.effort ?? DASH;
  const unrecorded = unrecordedMarkOf(i);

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
      stage,
      role: "delegate",
      model,
      effort: effortName,
      configured,
      ...(cleanPart && { usage: cleanPart }),
      ...opt("dispatchRole", i.dispatchRole),
      ...(!(usage?.reasoningInOutput === undefined) && {
        reasoningInOutput: usage.reasoningInOutput,
      }),
      ...opt("coverage", i.coverage),
      ...opt("usageSource", i.usageSource),
      ...opt("unrecorded", unrecorded),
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

/** The label prefix that keeps the same agent label of different runs apart; empty for a single run. */
export const runPrefixOf = (index: number, runCount: number) =>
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
  cost: priceUnit(pricer, h.model, h, h.reasoningInOutput, run.startedAt),
});

/** The label of each agent of a run that has responses, in first-seen order; the agents past the label cap have none. */
export const agentLabelsOf = (run: RunFacts) => {
  const labels = new Map<string, string>();
  // NOTE: each label prefix numbers from 1 independently; MAX_RESPONSE_AGENTS still caps all labels together.
  const ordinals = new Map<string, number>();
  const unlabelled = new Set<string>();

  const responses: readonly { agent?: string; role: string }[] = [
    ...(run.hostUsages ?? []).flatMap((record) => record.responses ?? []),
    ...run.invocations
      .filter(isLaunchedCli)
      .flatMap((launch) => launch.responses ?? []),
  ];

  for (const { agent, role } of responses) {
    if (!hasText(agent) || labels.has(agent)) {
      continue;
    }

    if (labels.size >= MAX_RESPONSE_AGENTS) {
      unlabelled.add(agent);
      continue;
    }

    const prefix = agent.startsWith(DELEGATE_CHILD_PREFIX)
      ? "delegate-child"
      : role;

    const ordinal = (ordinals.get(prefix) ?? 0) + 1;

    ordinals.set(prefix, ordinal);
    labels.set(agent, `${prefix}-${ordinal}`);
  }

  return { labels, unlabelled: unlabelled.size };
};

/** The units of one run; its agent labels carry the run prefix of a multi-run report. */
export const unitsOf = (
  run: RunFacts,
  pricer: Pricer | undefined,
  runPrefix = ""
): Unit[] => {
  const { labels } = agentLabelsOf(run);

  const hostUnits = (run.hostUsages ?? []).flatMap((record) =>
    record.rows.map((h) =>
      hostUnitOf(record.platform ?? DASH, h, pricer, run, runPrefix)
    )
  );

  const delegateUnits = run.invocations
    .filter(isLaunchedCli)
    .flatMap((launch) => {
      const agent = launch.responses?.find(
        (r) => hasText(r.agent) && !r.agent.startsWith(DELEGATE_CHILD_PREFIX)
      )?.agent;

      const label = agent === undefined ? undefined : labels.get(agent);

      return invocationUnits(
        launch,
        stageForPhase(run, launch.phase),
        pricer,
        run.startedAt
      ).map((unit) => ({
        ...unit,
        phase: launch.phase,
        launch,
        ...(label !== undefined && { agent: `${runPrefix}${label}` }),
      }));
    });

  return [...hostUnits, ...delegateUnits];
};

/** A run, its units and their summed cost; each launch is priced once here. */
export interface PricedRun {
  run: RunFacts;
  units: readonly Unit[];
  total: Cost;
}

/** Agent labels are qualified by run, as the agent table prints them. */
export const pricedRunsOf = (
  runs: readonly RunFacts[],
  pricer: Pricer | undefined
): PricedRun[] =>
  runs.map((run, index) => {
    const units = unitsOf(run, pricer, runPrefixOf(index, runs.length));

    return { run, units, total: sumCost(costsOf(units)) };
  });

/** Unified turn rows across host, subagents, delegates, and delegate-child responses without duplicating cost/tokens. */
// oxlint-disable-next-line eslint/complexity -- rows branch per unit usage, response role and coverage.
export const turnRowsOf = (run: RunFacts, units: readonly Unit[]) => {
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
    if (!isLaunchedCli(i)) {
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

      const limited =
        LIMITED_RESPONSE_BASES.has(r.basis) &&
        r.observed !== undefined &&
        isSessionDelegate(i);

      const turns =
        r.coverage === "complete" || limited ? r.observed : undefined;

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
        ...(limited && { limited: true }),
      });
    }
  }

  return out;
};

export const costsOf = (units: readonly { cost?: Cost | undefined }[]) =>
  units.flatMap((u) => u.cost ?? []);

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
export const computeShares = (
  groups: readonly { cost: Cost; tokens: number; hasUsage: boolean }[]
): (number | typeof NA | null)[] => {
  const hasPriced = groups.some((g) => g.cost.priced);

  const isShareable = (g: (typeof groups)[number]) =>
    hasPriced ? g.cost.priced : g.hasUsage;

  const total = hasPriced
    ? groups.reduce((n, g) => n + (midOrNone(g.cost) ?? 0), 0)
    : groups.reduce((n, g) => n + g.tokens, 0);

  if (total === 0) {
    return groups.map((g) => (isShareable(g) ? NA : null));
  }

  const shareable = groups.flatMap((g, i) => (isShareable(g) ? [i] : []));

  const parts = largestRemainder(
    shareable.map((i) => {
      const group = defined(groups[i]);

      return ((midOrNone(group.cost) ?? group.tokens) / total) * 100;
    })
  );

  const out: (number | null)[] = groups.map(() => null);

  for (const [idx, gi] of shareable.entries()) {
    out[gi] = defined(parts[idx]);
  }

  return out;
};

/** The one Dispatch role of a group's records, `host` for host records; records that disagree, or lack the field, give `unknown`. */
export const groupDispatchRole = (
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

export const tokensOf = (units: readonly Unit[]) =>
  units.reduce(
    (n, u) => n + (u.usage ? billedTokens(u.usage, u.reasoningInOutput) : 0),
    0
  );

/** LLM turns of the units, one extra unmeasured unit per launch with an unrecorded step. */
export const unitTurnsOf = (units: readonly Unit[]) =>
  countOf(
    units.map((u) => u.usage?.turns),
    unrecordedOf(units)
  );

export const hasPartialCost = (unit: Unit) =>
  (unit.coverage?.length ?? 0) > 0 || unit.cost?.priced === false;

export const unitGroupOf = (u: Unit, key: string) => {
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
export const unitGroupsOf = (units: readonly Unit[], byAgent = false) => {
  const groups = new Map<string, ReturnType<typeof unitGroupOf>>();

  for (const u of units) {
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

export const roleLabelOf = (u: Unit): RoleLabel =>
  u.role === "host" ? "host" : (u.dispatchRole ?? "unknown");

export const unitsBy = (units: readonly Unit[], keyOf: (u: Unit) => string) => {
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

export const costBasisOf = (units: readonly Unit[]) => ({
  cost: sumCost(costsOf(units)),
  tokens: tokensOf(units),
  hasUsage: units.some((u) => u.usage),
});

/** A group names an agent only when every unit of it carries the same label. */
export const agentOf = (units: readonly Unit[]) => {
  const [agent, ...rest] = new Set(units.map((u) => u.agent));

  return agent !== undefined && rest.length === 0 ? { agent } : {};
};
