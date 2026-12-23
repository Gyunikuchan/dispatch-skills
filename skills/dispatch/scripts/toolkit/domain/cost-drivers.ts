import { sumCost } from "../../lib/pricing.ts";
import type { Cost } from "../../lib/pricing.ts";
import { defined } from "./defined.ts";
import { LIST_CAPS } from "./diagnostics-types.ts";
import type {
  CostDriverGroupValues,
  CostDriverValues,
  RebuildValues,
} from "./diagnostics-types.ts";
import { DASH, NA } from "./format.ts";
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
import { TIERS, tierOf } from "./report-vocabulary.ts";
import {
  cacheHitOf,
  computeShares,
  costBasisOf,
  costsOf,
  roleLabelOf,
  unitGroupsOf,
  unitTurnsOf,
  unitsBy,
} from "./usage-units.ts";
import type { Unit } from "./usage-units.ts";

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

export const rebuildValuesOf = (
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
export const rebuildContextOf = (units: readonly Unit[]) => {
  const own = units.filter((u) => u.rebuilds !== undefined);
  const total = rebuildTotalOf(own)?.cost;

  const [top] = [...unitsBy(own, driverKeyOf).values()]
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
      .toSorted(
        (a, b) =>
          (midOrNone(b.cost) ?? 0) - (midOrNone(a.cost) ?? 0) || byTokens(a, b)
      ),
    ...entries.filter((g) => !g.cost.priced).toSorted(byTokens),
  ];

  const shares = computeShares(ordered);
  let running = 0;

  const cumulative = shares.map((share) =>
    typeof share === "number" ? (running += share) : share
  );

  return { ordered, shares, cumulative };
};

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

const partValuesOf = (cost: Cost): CostDriverValues["parts"] => {
  const parts = cost.priced ? cost.parts : undefined;

  return {
    input: costPartOf(parts?.input),
    cacheWrite: costPartOf(parts?.cacheWrite),
    cacheRead: costPartOf(parts?.cacheRead),
    output: costPartOf(parts?.output),
  };
};

/** Every cost driver, ranked by cost with unpriced drivers last by tokens, plus the rows the table prints: all of up to `driversAll` drivers, else rows to the cumulative share within the row bounds, and one remainder. `null` with no priced cost or tokens. */
export const costDriversOf = (units: readonly Unit[]) => {
  const all = [...unitsBy(units, driverKeyOf)].map(([key, own]) =>
    driverOf(key, own)
  );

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
      parts: partValuesOf(g.cost),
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
