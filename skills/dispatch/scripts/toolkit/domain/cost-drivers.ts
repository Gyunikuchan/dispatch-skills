import { sumCost } from "../../lib/cost.ts";
import type { Cost } from "../../lib/cost.ts";
import { agentKeyOf, agentLabelOf, runPrefixOf } from "./agent-names.ts";
import type { AgentName, AgentNames, AgentRef } from "./agent-names.ts";
import { isLowerBound } from "./cost-coverage.ts";
import { defined } from "./defined.ts";
import type { RunFacts } from "./diagnostics-facts.ts";
import { DASH } from "./format.ts";
import {
  NOT_APPLICABLE_COUNT,
  costPartOf,
  costValueOf,
  countOf,
  shareValueOf,
  tokenCountOf,
  midOrNone,
  midOf,
} from "./report-values.ts";
import { WORK_NAMES, modelNameOf, tierOf } from "./report-vocabulary.ts";
import {
  cacheHitOf,
  computeShares,
  costBasisOf,
  roleLabelOf,
  unitGroupsOf,
  unitTurnsOf,
} from "./usage-units.ts";
import type { Unit } from "./usage-units.ts";

/** Whose cost a driver row holds; `unlabelled` agents of a run share one name, and `label` has no work name. */
export type Spender =
  | { kind: "agent"; name: AgentName }
  | { kind: "label"; label: string }
  | { kind: "unlabelled"; prefix: string }
  | {
      kind: "delegate";
      work: string;
      platform: string;
      model: string;
      launches: number;
    };

const shareRank = (share: number | string | null) =>
  typeof share === "number" ? share : -1;

const breakdownOf = (units: readonly Unit[], keyOf: (u: Unit) => string) => {
  const groups = [...Map.groupBy(units, keyOf).values()];
  const shares = computeShares(groups.map(costBasisOf));

  return groups
    .map((own, i) => ({ first: defined(own[0]), share: shares[i] ?? null }))
    .toSorted((a, b) => shareRank(b.share) - shareRank(a.share));
};

const refOf = ({ run, agent }: Unit): AgentRef | undefined =>
  agent === undefined ? undefined : { run, id: agent };

const driverKeyOf = (u: Unit) => {
  if (u.launch !== undefined) {
    return ["delegate", u.platform, u.model, u.effort].join("\0");
  }

  const ref = refOf(u);

  return (
    ref === undefined
      ? ["unlabelled", u.run, u.platform, u.role, u.dispatchRole]
      : ["agent", agentKeyOf(ref), u.platform, u.role]
  ).join("\0");
};

/** `undefined` where none rebuilt and a unit cannot show it. */
export const rebuildTotalOf = (units: readonly Unit[]) => {
  const tallies = units.flatMap((u) => u.rebuilds ?? []);
  const count = tallies.reduce((n, t) => n + t.count, 0);

  return count === 0 && (tallies.length === 0 || tallies.length < units.length)
    ? undefined
    : {
        count,
        longestWaitMs: Math.max(...tallies.map((t) => t.longestWaitMs)),
        cost:
          count === 0
            ? ({
                low: 0,
                high: 0,
                priced: true,
                reasons: new Set(),
              } satisfies Cost)
            : sumCost(units.flatMap((u) => u.rebuildCost ?? [])),
      };
};

export const rebuildValuesOf = (total: ReturnType<typeof rebuildTotalOf>) => ({
  cost: costValueOf(total?.cost),
  count: countOf([total?.count]),
  longestWaitMs:
    total?.count === 0 ? NOT_APPLICABLE_COUNT : countOf([total?.longestWaitMs]),
});

const agentSpenderOf = (
  u: Unit,
  names: AgentNames,
  runCount: number
): Spender => {
  const ref = refOf(u);

  if (ref === undefined) {
    return { kind: "unlabelled", prefix: runPrefixOf(u.run, runCount) };
  }

  const name = names(ref);

  return name === undefined
    ? { kind: "label", label: agentLabelOf(ref, runCount) }
    : { kind: "agent", name };
};

const driverOf = (
  key: string,
  units: Unit[],
  names: AgentNames,
  runCount: number
) => {
  const first = defined(units[0]);
  const ref = refOf(first);
  const launches = new Set(units.flatMap((u) => u.launch ?? [])).size;
  const delegate = launches > 0;
  const dispatchRoles = [...new Set(units.map(roleLabelOf))];

  const models = breakdownOf(units, (u) =>
    [u.model, u.effort, u.configured, u.advisor === true].join("\0")
  ).map(({ first: u, share }) => ({
    model: u.model,
    effort: u.effort,
    configured: u.configured,
    advisor: u.advisor === true,
    share: shareValueOf(share),
  }));

  const spender: Spender = delegate
    ? {
        kind: "delegate",
        work: dispatchRoles.map((role) => WORK_NAMES[role]).join(" / "),
        platform: first.platform,
        model: modelNameOf(defined(models[0])),
        launches,
      }
    : agentSpenderOf(first, names, runCount);

  return {
    key,
    spender,
    agent: delegate
      ? `delegate ×${launches}`
      : agentLabelOf(
          ref ?? { run: first.run, id: `${first.role} (no label)` },
          runCount
        ),
    role: delegate ? "delegate" : first.role,
    platform: first.platform,
    dispatchRoles,
    tiers: [...new Set(units.map(tierOf))],
    launches: delegate
      ? ({ state: "exact", value: launches } as const)
      : NOT_APPLICABLE_COUNT,
    models,
    stages: breakdownOf(units, (u) => u.stage).map(({ first: u, share }) => ({
      stage: u.stage,
      share: shareValueOf(share),
    })),
    units,
    ...costBasisOf(units),
  };
};

/** The units of one run; only host units hold a tally. */
export const rebuildContextOf = (units: readonly Unit[]) => {
  const own = units.filter((u) => u.rebuilds !== undefined);
  const total = rebuildTotalOf(own)?.cost;

  const [top] = [...Map.groupBy(own, driverKeyOf).values()]
    .flatMap((agentUnits) => {
      const first = defined(agentUnits[0]);
      const tally = rebuildTotalOf(agentUnits);

      return tally?.cost.priced === true
        ? [{ first, ...tally, cost: tally.cost }]
        : [];
    })
    .toSorted((a, b) => midOf(b.cost) - midOf(a.cost));

  return total?.priced !== true || top === undefined
    ? {}
    : {
        rebuild: {
          cost: total,
          agent: {
            id: top.first.agent,
            dispatchRole: roleLabelOf(top.first),
            cost: top.cost,
            count: top.count,
            longestWaitMs: top.longestWaitMs,
          },
        },
      };
};

export const byCost = (
  a: { cost: Cost; tokens: number },
  b: { cost: Cost; tokens: number }
) =>
  Number(b.cost.priced) - Number(a.cost.priced) ||
  (midOrNone(b.cost) ?? 0) - (midOrNone(a.cost) ?? 0) ||
  b.tokens - a.tokens;

const rankByCost = <
  T extends { key: string; cost: Cost; tokens: number; hasUsage: boolean },
>(
  entries: readonly T[]
) => {
  const ordered = entries.toSorted(
    (a, b) => byCost(a, b) || a.key.localeCompare(b.key)
  );

  const shares = computeShares(ordered);
  let running = 0;

  return ordered.map((entry, idx) => {
    const share = shares[idx] ?? null;

    return {
      ...entry,
      share,
      cumulative: typeof share === "number" ? (running += share) : share,
    };
  });
};

const driverGroupsOf = (
  drivers: readonly { key: string; units: Unit[] }[],
  runCount: number
) =>
  rankByCost(
    drivers.flatMap((driver) =>
      unitGroupsOf(driver.units, (u) => {
        const ref = refOf(u);

        return [ref ? agentKeyOf(ref) : "", u.dispatchRole ?? ""];
      }).map((g) => ({
        ...g,
        ...costBasisOf(g.units),
        driver: driver.key,
      }))
    )
  ).map((g) => {
    const first = defined(g.units[0]);
    const ref = refOf(first);

    const value = {
      stage: g.stage,
      platform: g.platform,
      role: g.role,
      agent: ref ? agentLabelOf(ref, runCount) : DASH,
      dispatchRole: roleLabelOf(first),
      tier: tierOf(first),
      model: g.model,
      effort: g.effort,
      configured: g.configured,
      advisor: g.advisor,
      cost: costValueOf(g.cost),
      share: shareValueOf(g.share),
      cumulativeShare: shareValueOf(g.cumulative),
      tokens: tokenCountOf(g),
      cacheHit: cacheHitOf(g.units),
      llmTurns: unitTurnsOf(g.units),
    };

    return { driver: g.driver, value };
  });

const partValuesOf = (cost: Cost) => {
  const parts = cost.priced ? cost.parts : undefined;

  return {
    input: costPartOf(parts?.input),
    cacheWrite: costPartOf(parts?.cacheWrite),
    cacheRead: costPartOf(parts?.cacheRead),
    output: costPartOf(parts?.output),
  };
};

/** No row without a priced cost or tokens. */
export const costDriversOf = (
  units: readonly Unit[],
  runs: readonly RunFacts[],
  names: AgentNames
) => {
  const runCount = runs.length;

  const all = [...Map.groupBy(units, driverKeyOf)].map(([key, own]) =>
    driverOf(key, own, names, runCount)
  );

  const hasPriced = all.some((g) => g.cost.priced);
  const totalTokens = all.reduce((n, g) => n + g.tokens, 0);

  if (!hasPriced && totalTokens === 0) {
    return [];
  }

  const ordered = rankByCost(all);

  const groups = driverGroupsOf(ordered, runCount);

  return ordered.map((g) => {
    const value = {
      agent: g.agent,
      role: g.role,
      platform: g.platform,
      dispatchRoles: g.dispatchRoles,
      tiers: g.tiers,
      launches: g.launches,
      cost: costValueOf(g.cost),
      parts: partValuesOf(g.cost),
      share: shareValueOf(g.share),
      cumulativeShare: shareValueOf(g.cumulative),
      tokens: tokenCountOf(g),
      cacheHit: cacheHitOf(g.units),
      llmTurns: unitTurnsOf(g.units),
      models: g.models,
      rebuilds: rebuildValuesOf(rebuildTotalOf(g.units)),
      stages: g.stages,
      groups: groups.flatMap((entry) =>
        entry.driver === g.key ? [entry.value] : []
      ),
    };

    return {
      value,
      spender: g.spender,
      lowerBound: isLowerBound(g.role, g.units, runs),
    };
  });
};

export type CostDriver = ReturnType<typeof costDriversOf>[number];
