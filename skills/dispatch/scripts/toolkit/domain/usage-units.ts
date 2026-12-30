import { sumCost } from "../../lib/cost.ts";
import type { Cost } from "../../lib/cost.ts";
import { hasText } from "../../lib/json.ts";
import {
  hasLimitedResponses,
  isPlatformId,
} from "../../lib/platform-registry.ts";
import {
  priceBilling,
  priceBillingRebuilds,
  priceRebuilds,
} from "../../lib/pricing.ts";
import type { OverridePricer, Pricer } from "../../lib/pricing.ts";
import {
  pickActivity,
  splitUsageKey,
  withoutActivity,
} from "../../lib/usage/counters.ts";
import type {
  Activity,
  CacheRebuilds,
  DiagnosticModelUsage,
} from "../../lib/usage/counters.ts";
import { MAX_RESPONSE_AGENTS } from "../../lib/usage/folds.ts";
import type { CoverageReason } from "../../lib/usage/launch-usage.ts";
import { hasUsageTokens } from "../../lib/usage/read.ts";
import type { CallEvidence } from "../../lib/usage/store.ts";
import { agentIdOf, delegateKindOf, isDelegateChild } from "./agent-ids.ts";
import { defined, opt } from "./defined.ts";
import type { InvocationFacts, RunFacts } from "./diagnostics-facts.ts";
import { sharedRole } from "./dispatch-role.ts";
import type { DispatchRole, RoleLabel } from "./dispatch-role.ts";
import { DASH, NA } from "./format.ts";
import type { HostUsageRow } from "./host-usage.ts";
import {
  completeDelegateResponses,
  couldSpend,
  isLaunchedCli,
  isSessionDelegate,
  measured,
} from "./launch-facts.ts";
import {
  NOT_APPLICABLE_RATIO,
  UNAVAILABLE_RATIO,
  countOf,
  exactOf,
  midOrNone,
} from "./report-values.ts";
import type { RatioValue } from "./report-values.ts";
import { STAGE_ORDER, followUpAt } from "./stages.ts";
import { billedTokens, cacheReadsOf } from "./usage-math.ts";
import type { UsageSample } from "./usage-math.ts";

export const unrecordedOf = (rows: readonly { unrecorded?: object }[]) =>
  new Set(rows.flatMap((r) => r.unrecorded ?? [])).size;

export const usageCountsOf = (
  rows: readonly {
    usage?: Activity;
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

const cacheMissing = (
  units: readonly {
    usage?: DiagnosticModelUsage | undefined;
    unrecorded?: object;
  }[],
  scopePartial: boolean
) =>
  scopePartial ||
  unrecordedOf(units) > 0 ||
  units.some(
    (u) =>
      !u.usage || (u.usage.cacheRead === undefined && hasUsageTokens(u.usage))
  );

const cacheReporting = (
  units: readonly { usage?: DiagnosticModelUsage | undefined }[]
) => units.flatMap((u) => (u.usage?.cacheRead === undefined ? [] : [u.usage]));

export const cacheHitOf = (
  units: readonly { usage?: DiagnosticModelUsage | undefined }[],
  scopePartial = false
): RatioValue => {
  const reporting = cacheReporting(units);

  if (!reporting.length) {
    return UNAVAILABLE_RATIO;
  }

  const { share } = cacheReadsOf(reporting);

  if (share === undefined) {
    return NOT_APPLICABLE_RATIO;
  }

  return {
    state: "exact",
    value: share,
    partial: cacheMissing(units, scopePartial),
  };
};

// Cost units: one host row, one `model#effort` entry of a launched CLI invocation, or one invocation without usage. Rollups sum unit costs.
export interface Unit {
  platform: string;
  /** The ordinal of the follow-up after delivery that the unit falls in. */
  followUp?: number;
  stage: string;
  role: string;
  model: string;
  effort: string;
  configured: boolean;
  usage?: DiagnosticModelUsage;
  coverage?: readonly CoverageReason[];
  usageSource?: InvocationFacts["usageSource"];
  /** One object per launch whose session usage lacks a step, shared by its units, so a count adds the launch once. */
  unrecorded?: object;
  cost: Cost | undefined;
  dispatchRole?: DispatchRole;
  /** The ordinal of the run of the unit; agent labels are unique in it only. */
  run: number;
  /** Absent when the source names no agent. */
  agent?: string;
  /** A call of the advisor model inside its parent agent's turn; the unit keeps its parent's role and tier. */
  advisor?: true;
  /** The launch a delegate unit belongs to; absent on a host or subagent unit. */
  launch?: InvocationFacts;
  /** Absent when the records cannot show rebuilds. */
  rebuilds?: CacheRebuilds;
  /** Set on a unit that rebuilt, when a rate table is available. */
  rebuildCost?: Cost;
}

export const unitSamples = (units: readonly Unit[]): UsageSample[] =>
  units.flatMap((u) =>
    u.usage ? [{ usage: u.usage, platform: u.platform }] : []
  );

interface TurnRow {
  stage: string;
  followUp?: number;
  role: string;
  dispatchRole?: DispatchRole;
  usage?: DiagnosticModelUsage;
  unrecorded?: object;
}

export const priceUnit = (
  pricer: Pricer | undefined,
  model: string,
  usage: DiagnosticModelUsage | undefined,
  platform: string | null | undefined,
  onDate: string | undefined,
  evidence?: CallEvidence,
  overridePricer?: OverridePricer
): Cost | undefined => {
  if (platform === "copilot" && usage) {
    const override =
      model === DASH
        ? undefined
        : (pricer?.priceOverride ?? overridePricer)?.(
            model,
            usage,
            platform,
            onDate
          );

    if (override?.priced === true) {
      return override;
    }

    return (
      (evidence && priceBilling(evidence.billing)) ??
      (pricer &&
        (model === DASH
          ? { priced: false, reasons: new Set(["unpriced model"]) }
          : pricer.priceShipped(model, usage, platform, onDate)))
    );
  }

  if (!pricer) {
    return undefined;
  }

  if (usage && model !== DASH) {
    return pricer.price(model, usage, platform, onDate);
  }

  return {
    priced: false,
    reasons: new Set([usage === undefined ? "no usage" : "unpriced model"]),
  };
};

export const hostStageOfPhase = (phase: string | undefined) =>
  STAGE_ORDER.find((stage) => stage === phase);

const stageForPhase = (run: RunFacts, phaseKey: string | undefined) =>
  hostStageOfPhase(run.phases.find((p) => p.key === phaseKey)?.name) ?? DASH;

/** The counts that the launch's usage states; usage without a turn count takes those of the complete delegate responses. */
export const launchActivityOf = (
  launch: Parameters<typeof completeDelegateResponses>[0] & {
    usage?: Activity | undefined;
  }
): Activity => {
  const stated = pickActivity(launch.usage ?? {});

  const delegates =
    stated.turns === undefined ? completeDelegateResponses(launch) : undefined;

  return delegates
    ? {
        ...stated,
        turns: delegates.reduce((n, r) => n + r.observed, 0),
        ...opt(
          "toolCalls",
          exactOf(countOf(delegates.map((r) => r.toolCalls)))
        ),
        ...opt(
          "toolTurns",
          exactOf(countOf(delegates.map((r) => r.toolTurns)))
        ),
      }
    : stated;
};

// NOTE: stdout usage has no turn count, so it is already one unmeasured unit.
const unrecordedMarkOf = (i: InvocationFacts) =>
  i.usage !== undefined &&
  i.usageSource === "session" &&
  i.coverage?.includes("unrecorded steps") === true
    ? {}
    : undefined;

const invocationUnits = (
  i: InvocationFacts,
  stage: string,
  pricer: Pricer | undefined,
  onDate: string | undefined,
  overridePricer?: OverridePricer
) => {
  const out: Omit<Unit, "run">[] = [];
  const { usage } = i;
  const effort = i.effort ?? DASH;
  const unrecorded = unrecordedMarkOf(i);

  const unit = (
    model: string,
    effortName: string,
    part: DiagnosticModelUsage | undefined,
    configured = false,
    evidence?: CallEvidence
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
      ...opt("coverage", i.coverage),
      ...opt("usageSource", i.usageSource),
      ...opt("unrecorded", unrecorded),
      cost: priceUnit(
        pricer,
        model,
        cleanPart,
        i.platform,
        onDate,
        evidence,
        overridePricer
      ),
    };
  };

  if (usage?.actors) {
    for (const actor of usage.actors) {
      const entry = unit(
        actor.model || DASH,
        actor.effort ?? DASH,
        actor,
        false,
        actor.evidence
      );

      entry.role = actor.role;
      out.push(entry);
    }

    return out;
  }

  if (usage?.models) {
    for (const [key, part] of Object.entries(usage.models)) {
      const split = splitUsageKey(key);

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
        usage && { ...usage, ...launchActivityOf(i) },
        !ambiguous && observed === undefined,
        usage?.evidence
      )
    );
  }

  return out;
};

const hostRebuildCost = (
  platform: string,
  h: HostUsageRow,
  pricer: Pricer | undefined,
  onDate: string | undefined,
  overridePricer?: OverridePricer
): Cost | undefined => {
  if (!(h.rebuilds && h.rebuilds.count > 0)) {
    return undefined;
  }

  const { rebuilds } = h;

  if (platform !== "copilot") {
    return pricer && priceRebuilds(pricer, h.model, rebuilds, onDate);
  }

  const price = pricer?.priceOverride ?? overridePricer;

  const override =
    price && h.model !== DASH
      ? priceRebuilds({ price }, h.model, rebuilds, onDate, platform)
      : undefined;

  return override?.priced === true
    ? override
    : (priceBillingRebuilds(rebuilds, h.evidence?.billing) ??
        (pricer &&
          priceRebuilds(
            { price: pricer.priceShipped },
            h.model,
            rebuilds,
            onDate,
            platform
          )));
};

const hostUnitOf = (
  platform: string,
  h: HostUsageRow,
  pricer: Pricer | undefined,
  run: RunFacts,
  runNumber: number,
  overridePricer?: OverridePricer
): Unit => ({
  platform,
  ...opt("followUp", h.followUp),
  stage: h.stage,
  role: h.role,
  model: h.model,
  effort: h.effort ?? DASH,
  configured: false,
  usage: h,
  run: runNumber,
  ...opt("rebuilds", h.rebuilds),
  ...opt(
    "rebuildCost",
    hostRebuildCost(platform, h, pricer, run.startedAt, overridePricer)
  ),
  ...opt("dispatchRole", h.dispatchRole),
  ...(hasText(h.agent) && { agent: h.agent }),
  ...(h.advisor === true && { advisor: true as const }),
  cost: priceUnit(
    pricer,
    h.model,
    h,
    platform,
    run.startedAt,
    h.evidence,
    overridePricer
  ),
});

/** A host read already gave its agents their final labels, which its rows hold too; a delegate agent gets its number here. Both count against one cap. */
export const agentLabelsOf = (run: RunFacts) => {
  const labels = new Map<string, string>();
  const ordinals = new Map<string, number>();
  const unlabelled = new Set<string>();

  const numbered = (agent: string) => {
    const kind = delegateKindOf(agent);
    const ordinal = (ordinals.get(kind) ?? 0) + 1;
    ordinals.set(kind, ordinal);

    return agentIdOf(kind, ordinal);
  };

  const label = (
    responses: readonly { agent?: string }[],
    labelOf: (agent: string) => string
  ) => {
    for (const { agent } of responses) {
      if (!hasText(agent) || labels.has(agent)) {
        continue;
      }

      if (labels.size >= MAX_RESPONSE_AGENTS) {
        unlabelled.add(agent);
      } else {
        labels.set(agent, labelOf(agent));
      }
    }
  };

  label(
    (run.hostUsages ?? []).flatMap((record) => record.responses ?? []),
    (agent) => agent
  );

  label(
    run.invocations
      .filter(isLaunchedCli)
      .flatMap((launch) => launch.responses ?? []),
    numbered
  );

  return { labels, unlabelled: unlabelled.size };
};

const followUpOfLaunch = (run: RunFacts, { startMs }: InvocationFacts) =>
  startMs === undefined
    ? undefined
    : followUpAt(
        (run.followUps ?? []).map((followUp) => followUp.startMs),
        startMs
      );

const unitsOf = (
  run: RunFacts,
  pricer: Pricer | undefined,
  runNumber: number,
  overridePricer?: OverridePricer
): Unit[] => {
  const { labels } = agentLabelsOf(run);

  const hostUnits = (run.hostUsages ?? []).flatMap((record) =>
    record.rows.map((h) =>
      hostUnitOf(
        record.platform ?? DASH,
        h,
        pricer,
        run,
        runNumber,
        overridePricer
      )
    )
  );

  const delegateUnits = run.invocations.filter(couldSpend).flatMap((launch) => {
    const agent = launch.responses?.find(
      (r) => hasText(r.agent) && !isDelegateChild(r.agent)
    )?.agent;

    const label = agent === undefined ? undefined : labels.get(agent);

    return invocationUnits(
      launch,
      stageForPhase(run, launch.phase),
      pricer,
      run.startedAt,
      overridePricer
    ).map((unit) => ({
      ...unit,
      ...opt("followUp", followUpOfLaunch(run, launch)),
      launch,
      run: runNumber,
      ...opt("agent", label),
    }));
  });

  return [...hostUnits, ...delegateUnits];
};

export interface PricedRun {
  run: RunFacts;
  units: readonly Unit[];
  total: Cost;
}

export const pricedRunsOf = (
  runs: readonly RunFacts[],
  pricer: Pricer | undefined,
  overridePricer?: OverridePricer
): PricedRun[] =>
  runs.map((run, index) => {
    const units = unitsOf(run, pricer, index + 1, overridePricer);

    return { run, units, total: sumCost(costsOf(units)) };
  });

export const turnRowsOf = (run: RunFacts, units: readonly Unit[]) => {
  const out: TurnRow[] = units.map((u) => ({
    stage: u.stage,
    ...opt("followUp", u.followUp),
    role: u.role,
    ...opt("dispatchRole", u.dispatchRole),
    ...(u.usage && { usage: u.usage }),
    ...opt("unrecorded", u.unrecorded),
  }));

  for (const i of run.invocations) {
    if (!couldSpend(i)) {
      continue;
    }

    if (measured(i)?.actors?.some((a) => a.role === "subagent") === true) {
      continue;
    }

    const stage = stageForPhase(run, i.phase);
    const followUp = followUpOfLaunch(run, i);

    for (const r of i.responses ?? []) {
      if (r.role !== "subagent") {
        continue;
      }

      const limited =
        isPlatformId(i.platform) &&
        hasLimitedResponses(i.platform) &&
        r.observed !== undefined &&
        isSessionDelegate(i);

      const turns =
        r.coverage === "complete" || limited ? r.observed : undefined;

      out.push({
        stage,
        ...opt("followUp", followUp),
        role: "subagent",
        dispatchRole: r.dispatchRole ?? "unknown",
        usage: {
          input: 0,
          output: 0,
          ...opt("turns", turns),
          ...opt("toolCalls", turns === undefined ? undefined : r.toolCalls),
          ...opt("toolTurns", turns === undefined ? undefined : r.toolTurns),
        },
      });
    }
  }

  return out;
};

export const costsOf = (units: readonly { cost?: Cost | undefined }[]) =>
  units.flatMap((u) => u.cost ?? []);

const largestRemainder = (exact: readonly number[]) => {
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

export const roleLabelOf = (row: {
  role: string;
  dispatchRole?: DispatchRole | undefined;
}): RoleLabel =>
  row.role === "host" ? "host" : (row.dispatchRole ?? "unknown");

export const groupDispatchRole = (
  entries: readonly Parameters<typeof roleLabelOf>[0][]
): RoleLabel => sharedRole(entries.map(roleLabelOf));

type SpendRow = Pick<Unit, "cost" | "usage" | "platform">;

export const tokensOf = (units: readonly SpendRow[]) =>
  units.reduce(
    (n, u) => n + (u.usage ? billedTokens(u.usage, u.platform) : 0),
    0
  );

export const unitTurnsOf = (units: readonly Unit[]) =>
  countOf(
    units.map((u) => u.usage?.turns),
    unrecordedOf(units)
  );

export const hasPartialCost = (unit: Unit) =>
  (unit.coverage?.length ?? 0) > 0 ||
  unit.cost?.priced === false ||
  isUnpricedMeasured(unit);

export const isUnpricedMeasured = (unit: Unit): boolean =>
  Boolean(unit.usage) && unit.cost?.priced !== true;

export const unitGroupsOf = (
  units: readonly Unit[],
  extraKeyOf: (u: Unit) => readonly string[] = () => []
) =>
  [
    ...Map.groupBy(units, (u) =>
      [
        u.stage,
        u.platform,
        u.role,
        u.model,
        u.effort,
        String(u.configured),
        String(u.advisor === true),
        ...extraKeyOf(u),
      ].join("\0")
    ),
  ].map(([key, own]) => {
    const u = defined(own[0]);

    return {
      key,
      stage: u.stage,
      platform: u.platform,
      role: u.role,
      model: u.model,
      effort: u.effort,
      configured: u.configured,
      advisor: u.advisor === true,
      units: own,
      tokens: tokensOf(own),
    };
  });

export const costBasisOf = (units: readonly SpendRow[]) => ({
  cost: sumCost(costsOf(units)),
  tokens: tokensOf(units),
  hasUsage: units.some((u) => u.usage),
});

interface UsageEvidence {
  usage?: DiagnosticModelUsage | undefined;
  usageSource?: InvocationFacts["usageSource"];
  coverage?: readonly CoverageReason[];
}

export const sourceOfUsage = (item: UsageEvidence) => {
  if (!item.usage || !item.usageSource) {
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

  return item.usageSource;
};

/** In the order the report prints them. */
export const sourcesOf = (items: readonly UsageEvidence[]) => {
  const counts = {
    session: 0,
    stdout: 0,
    "stdout fallback": 0,
    unmeasured: 0,
  };

  for (const item of items) {
    counts[sourceOfUsage(item)] += 1;
  }

  return counts;
};
