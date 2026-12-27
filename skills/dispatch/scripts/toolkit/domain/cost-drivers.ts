import { sumCost } from "../../lib/cost.ts";
import type { Cost } from "../../lib/cost.ts";
import { agentKeyOf, agentLabelOf, runPrefixOf } from "./agent-names.ts";
import type { AgentNames, AgentRef } from "./agent-names.ts";
import type { Spender } from "./agent-spends.ts";
import { isLowerBound, knownSourceNotes, rateNotes } from "./cost-coverage.ts";
import { defined } from "./defined.ts";
import type { RunFacts } from "./diagnostics-facts.ts";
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
  costValueText,
  countOf,
  shareValueOf,
  tokenCountOf,
  midOrNone,
  midOf,
} from "./report-values.ts";
import { TIERS, WORK_NAMES, modelNameOf, tierOf } from "./report-vocabulary.ts";
import {
  cacheHitOf,
  computeShares,
  costBasisOf,
  costsOf,
  roleLabelOf,
  unitGroupsOf,
  unitTurnsOf,
} from "./usage-units.ts";
import type { Unit } from "./usage-units.ts";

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

export const rebuildValuesOf = (
  total: ReturnType<typeof rebuildTotalOf>
): RebuildValues => ({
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

    const value: CostDriverGroupValues = {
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

const partValuesOf = (cost: Cost): CostDriverValues["parts"] => {
  const parts = cost.priced ? cost.parts : undefined;

  return {
    input: costPartOf(parts?.input),
    cacheWrite: costPartOf(parts?.cacheWrite),
    cacheRead: costPartOf(parts?.cacheRead),
    output: costPartOf(parts?.output),
  };
};

/** The row that sums the drivers past the cut has no more fields than this. */
type PrintedDriver = Pick<
  CostDriverValues,
  | "agent"
  | "platform"
  | "dispatchRoles"
  | "tiers"
  | "models"
  | "stages"
  | "cost"
  | "parts"
  | "share"
  | "cumulativeShare"
  | "rebuilds"
>;

/** `notes` only feeds the printed notes cell. */
export interface DriverRow {
  value: PrintedDriver;
  spender: Spender;
  notes: string[];
}

const spendValuesOf = (row: {
  cost: Cost;
  share: number | typeof NA | null;
  cumulative: number | typeof NA | null;
}) => ({
  cost: costValueOf(row.cost),
  parts: partValuesOf(row.cost),
  share: shareValueOf(row.share),
  cumulativeShare: shareValueOf(row.cumulative),
});

const notesOf = (units: readonly Unit[]) => [
  ...knownSourceNotes(units),
  ...rateNotes(units),
];

/** `null` with no priced cost or tokens. */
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
    return null;
  }

  const ordered = rankByCost(all);

  const reached = ordered.findIndex(
    ({ cumulative }) =>
      typeof cumulative === "number" &&
      cumulative / 100 >= LIST_CAPS.driversShare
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
  const restShare = sharesSumOf(rest.map((g) => g.share));
  const unpriced = rest.filter((g) => !g.cost.priced).length;

  const byTier = TIERS.flatMap((tier) => {
    const own = restUnits.filter((u) => tierOf(u) === tier);

    return own.length > 0
      ? [{ tier, cost: costValueOf(sumCost(costsOf(own))) }]
      : [];
  });

  const restLabel = `${rest.length} more${unpriced > 0 ? ` (${unpriced} unpriced)` : ""}`;

  const remainder: DriverRow[] =
    rest.length === 0
      ? []
      : [
          {
            spender: { kind: "label", label: restLabel },
            value: {
              agent: restLabel,
              platform: NA,
              dispatchRoles: [],
              tiers: [],
              models: [],
              stages: [],
              ...spendValuesOf({
                cost: sumCost(costsOf(restUnits)),
                share: restShare,
                cumulative:
                  typeof restShare === "number"
                    ? sharesSumOf(ordered.map((g) => g.share))
                    : restShare,
              }),
              rebuilds: rebuildValuesOf(rebuildTotalOf(restUnits)),
            },
            notes: [
              ...byTier.map((t) => `${t.tier} ${costValueText(t.cost)}`),
              ...notesOf(restUnits),
            ],
          },
        ];

  const groups = driverGroupsOf(ordered, runCount);

  const rows = ordered.map((g) => {
    const value: CostDriverValues = {
      agent: g.agent,
      role: g.role,
      platform: g.platform,
      dispatchRoles: g.dispatchRoles,
      tiers: g.tiers,
      launches: g.launches,
      ...spendValuesOf(g),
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
      notes: notesOf(g.units),
      lowerBound: isLowerBound(g.role, g.units, runs),
    };
  });

  return {
    rows,
    printed: [...rows.slice(0, printed), ...remainder],
    more: { count: rest.length, unpriced, byTier },
  };
};
