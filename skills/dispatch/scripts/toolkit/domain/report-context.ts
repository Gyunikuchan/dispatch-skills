import { sumCost } from "../../lib/cost.ts";
import type { CostParts } from "../../lib/cost.ts";
import { hostRecordsOf } from "./cost-coverage.ts";
import { defined } from "./defined.ts";
import {
  costText,
  cutRows,
  restLine,
  table,
  tokensText,
} from "./digest-cells.ts";
import { DASH, num } from "./format.ts";
import type { ContextRow } from "./host-context.ts";
import { costPartOf, midOrNone, sumCostValues } from "./report-values.ts";
import { plural } from "./sanitize.ts";
import { costsOf } from "./usage-units.ts";
import type { PricedRun, Unit } from "./usage-units.ts";

// SECTION: values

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

/** What filled the context of the host sessions. Each cost is an estimate. */
export const contextSourcesOf = (priced: readonly PricedRun[]) => {
  const records = priced.flatMap(({ run }) => hostRecordsOf(run));
  const measuredSources = records.flatMap((r) => r?.contextSources ?? []);

  if (measuredSources.length === 0) {
    return { state: "notMeasured" as const };
  }

  const rows = Map.groupBy(priced.flatMap(contextRowsOf), ({ group, name }) =>
    JSON.stringify([group, name])
  );

  const main = sumCost(costsOf(priced.flatMap((p) => mainUnitsOf(p.units))));
  const parts = main.priced ? main.parts : undefined;

  const partValue = (key: keyof CostParts) => costPartOf(parts?.[key]);

  const total = (pick: (source: (typeof measuredSources)[number]) => number) =>
    addUp(measuredSources.map(pick));

  const turns = total((s) => s.turns);

  const overTurns = (value: number) =>
    turns === 0 ? { state: "notApplicable" as const } : value;

  return {
    state: "measured" as const,
    rows: [...rows.values()]
      .map((same) => {
        const first = defined(same[0]);
        const costs = same.flatMap((r) => r.cost ?? []);

        return {
          ...first,
          tokens: addUp(same.map((r) => r.tokens)),
          calls: addUp(same.map((r) => r.calls)),
          rereadTokens: addUp(same.map((r) => r.rereadTokens)),
          cost: sumCostValues(costs),
        };
      })
      .toSorted((a, b) => b.tokens - a.tokens),
    rewritten: total((s) => s.rewritten),
    /** One of the host sessions gives no context data. */
    partial: measuredSources.length < records.length,
    /** The main agent's cost by token class. */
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

type ContextSourcesValues = ReturnType<typeof contextSourcesOf>;

// SECTION: digest

/** The rows that the digest prints at most, and the share of the main agent's cost that a row needs. */
const CUT = { rows: 12, share: 0.01 } as const;

export const contextSummaryLines = (sources: ContextSourcesValues) =>
  sources.state === "measured" &&
  typeof sources.averageContext === "number" &&
  typeof sources.largestContext === "number"
    ? [
        `- Main agent: ${tokensText(sources.averageContext)} tokens of context per turn on average, ${tokensText(sources.largestContext)} at most, ${plural(sources.compactions, "compaction")} · ${sources.singleCallTurns} of ${sources.toolTurns} tool turns made one call${sources.partial ? " (one host session gives no context data)" : ""}`,
      ]
    : [];

const GROUP_NAMES = {
  "dispatch-rules": "rules",
  "toolkit-results": "toolkit",
  "other-tool-results": "tool output",
  "agent-replies": "agent replies",
  "user-messages": "user and system text",
  "own-output": "own output",
  "mixed-or-unknown": "mixed or unknown",
} as const satisfies Record<ContextRow["group"], string>;

const sourceName = ({ group, name }: ContextRow) => {
  if (name === undefined) {
    return GROUP_NAMES[group];
  }

  if (group !== "other-tool-results") {
    return `${GROUP_NAMES[group]}: ${name}`;
  }

  return name === "shell" ? "shell output" : name;
};

export const contextLines = (sources: ContextSourcesValues) => {
  if (sources.state !== "measured" || sources.rows.length === 0) {
    return [];
  }

  const { input, cacheWrite, cacheRead, output } = sources.costByClass;
  const main = sumCostValues([input, cacheWrite, cacheRead, output]);
  const total = midOrNone(main);
  const { kept, rest } = cutRows(sources.rows, total, CUT);
  const sourced = sumCostValues(sources.rows.map((r) => r.cost));

  const unsourced =
    "low" in main && "low" in sourced
      ? {
          low: Math.max(0, main.low - sourced.low),
          high: Math.max(0, main.high - sourced.high, main.low - sourced.low),
        }
      : undefined;

  return [
    ...(total === undefined
      ? []
      : [
          `Main agent cost: cache writes ${costText(cacheWrite)}, cache reads ${costText(cacheRead)}, output ${costText(output)}, input ${costText(input)}. A source's cost is its first write plus each later re-read until a compaction, an estimate.`,
          "",
        ]),
    ...table(kept, [
      ["Source", sourceName],
      ["Cost", (r) => costText(r.cost)],
      ["New tokens", (r) => tokensText(r.tokens)],
      ["Calls", (r) => num(r.calls)],
      ["Re-read tokens", (r) => tokensText(r.rereadTokens)],
    ]),
    ...restLine(rest, "source", total !== undefined),
    ...(unsourced === undefined
      ? []
      : [
          "",
          `Without a source: ${costText(unsourced)} (output generation, uncached input, advisor calls, compaction calls, rewrites of expired cache, what a compaction kept, and context held from before the run, such as the fixed prompt and tool definitions).`,
        ]),
  ];
};
