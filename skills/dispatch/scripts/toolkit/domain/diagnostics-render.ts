import { formatCost } from "../../lib/cost.ts";
import type { CostRange } from "../../lib/cost.ts";
import type { Pricer } from "../../lib/pricing.ts";
import { agentNameText } from "./agent-names.ts";
import { spenderText } from "./agent-spends.ts";
import type { Spender } from "./agent-spends.ts";
import type { RunFacts } from "./diagnostics-facts.ts";
import { reportData, reportModel } from "./diagnostics-model.ts";
import type { ReportData } from "./diagnostics-model.ts";
import { EARLIER_RUNS_NEEDED } from "./diagnostics-types.ts";
import type {
  ComparisonValues,
  CostValue,
  CountValue,
  Finding,
  ReportModel,
  RoundTimingRowValues,
  Stake,
  SummaryValues,
} from "./diagnostics-types.ts";
import { DASH, formatDuration, num, pct } from "./format.ts";
import type { ContextRow } from "./host-context.ts";
import type { PrintedFinding } from "./report-findings.ts";
import {
  countOf,
  midOrNone,
  plainText,
  sumCostValues,
} from "./report-values.ts";
import { WORK_NAMES, modelNameOf } from "./report-vocabulary.ts";
import { warningsOf } from "./report-warnings.ts";
import { plural } from "./sanitize.ts";
import { namedStage } from "./stages.ts";
import { sum } from "./usage-math.ts";

// The digest of the report model for an agent: each fact once, small rows cut, and every section names the JSON key that holds all rows.

/** The rows that a section prints at most, and the share of its total that a row needs. */
const CUTS = {
  agents: { rows: 15, share: 0.02 },
  context: { rows: 12, share: 0.01 },
  rounds: 20,
  actions: { rows: 10, ms: 60_000 },
} as const;

/** Free text on one line that no table, list or heading reads as markup; a `<` escapes only where it could open a tag. */
const inline = (text: string) =>
  text
    .replaceAll(/\s+/gu, " ")
    .replaceAll(/<(?=[A-Za-z/!?])/gu, "&lt;")
    .trim();

const row = (cells: readonly string[]) =>
  `|${cells.map((c) => inline(c).replaceAll("|", String.raw`\|`)).join("|")}|`;

type Column<R> = readonly [head: string, cellOf: (value: R) => string];

/** A column that is empty or unmeasured in every row is left out. */
const table = <R>(rows: readonly R[], columns: readonly Column<R>[]) => {
  if (rows.length === 0) {
    return [];
  }

  const kept = columns.filter(([, cellOf]) =>
    rows.some((value) => !["", DASH].includes(cellOf(value)))
  );

  return [
    row(kept.map(([head]) => head)),
    `|${"-|".repeat(kept.length)}`,
    ...rows.map((value) => row(kept.map(([, cellOf]) => cellOf(value)))),
  ];
};

const section = (title: string, keys: string, body: readonly string[]) =>
  body.length === 0 ? [] : [`## ${title} [${keys}]`, "", ...body, ""];

/** The head says that costs are estimates, so no cost carries the estimate mark. */
const costText = (cost: CostValue | CostRange) =>
  "low" in cost ? formatCost(cost).replace("~", "") : DASH;

const partialText = (cost: CostValue, partial: boolean) =>
  `${costText(cost)}${partial && "low" in cost ? " (partial)" : ""}`;

const measuredValue = (count: CountValue) =>
  count.state === "exact" || count.state === "lowerBound"
    ? count.value
    : undefined;

const boundText = (count: CountValue, textOf: (value: number) => string) => {
  if (count.state === "exact") {
    return textOf(count.value);
  }

  if (count.state === "lowerBound") {
    return `≥${textOf(count.value)}`;
  }

  return count.state === "unavailable" ? DASH : "n/a";
};

const countText = (count: CountValue) => boundText(count, num);

const timeText = (span: CountValue) => boundText(span, formatDuration);

/** The total time of the rows that a cut leaves out; an unmeasured row makes it a lower bound. */
const restTimeText = (rows: readonly { wallMs: CountValue }[]) =>
  timeText(countOf(rows.map(({ wallMs }) => measuredValue(wallMs))));

const tokensText = (n: number) => {
  if (n >= 1_000_000) {
    return `${(n / 1_000_000).toFixed(2)}M`;
  }

  if (n >= 1000) {
    return `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k`;
  }

  return num(n);
};

interface Ranked {
  cost: CostValue;
  tokens: number;
}

/** The rows that a section prints, by cost and then by tokens, and the others. A row needs `share` of `total` when that is measured. */
const cutRows = <R extends Ranked>(
  rows: readonly R[],
  total: number | undefined,
  { rows: cap, share }: { rows: number; share: number }
) => {
  const ranked = rows.toSorted(
    (a, b) =>
      (midOrNone(b.cost) ?? -1) - (midOrNone(a.cost) ?? -1) ||
      b.tokens - a.tokens
  );

  const kept = ranked
    .filter((value) => {
      const mid = midOrNone(value.cost);

      return total === undefined || mid === undefined || mid >= total * share;
    })
    .slice(0, cap);

  return { kept, rest: ranked.filter((value) => !kept.includes(value)) };
};

/** The one line that follows a cut. */
const restLine = (
  rest: readonly Ranked[],
  noun: string,
  priced: boolean
): string[] => {
  if (rest.length === 0) {
    return [];
  }

  const unpriced = rest.filter(({ cost }) => !("low" in cost)).length;

  if (!priced) {
    return ["", `${plural(rest.length, `more ${noun}`)}, cost not measured.`];
  }

  const cost = costText(sumCostValues(rest.map((r) => r.cost)));

  return [
    "",
    `${plural(rest.length, `more ${noun}`)}: ${cost}${unpriced > 0 ? `, ${unpriced} of them unpriced` : ""}.`,
  ];
};

// SECTION: head and summary

const headLines = (data: ReportData, model: ReportModel) => {
  const { summary, provenance } = model;
  const { runs } = data;
  const hosts = provenance.hosts.join(", ");

  const what = [
    plainText(summary.verb),
    plainText(summary.level),
    hosts,
  ].filter((part) => part !== DASH && part !== "");

  const origin = [
    `Dispatch ${plainText(provenance.version)} build ${plainText(provenance.build)}`,
    provenance.os.join(", "),
    plainText(provenance.startedAt).slice(0, 10),
    ...(runs.length > 1 ? [`${runs.length} runs`] : []),
  ].filter((part) => part !== "");

  return [
    `# Dispatch diagnostics${what.length > 0 ? `: ${what.join(", ")}` : ""}`,
    "",
    `${origin.join(" · ")}. ${data.pricer ? "Costs are list-price estimates. " : ""}\`—\` not measured, \`≥\` lower bound. Component paths are below the shipped \`dispatch\` skill folder. All rows: \`diagnostics.json\`, under the key in [brackets]; ask for it if it was not shared. This report holds no project content.`,
  ];
};

const settingText = ({
  platform,
  models,
  effort,
}: {
  platform?: string | undefined;
  models: readonly string[];
  effort?: string | undefined;
}) =>
  [platform, models.join(" then "), effort]
    .filter((part) => part !== undefined && part !== "")
    .join(" ");

const reviewerSettings = (
  reviewers: Extract<
    ReportModel["provenance"]["settings"],
    { state: "value" }
  >["reviewers"]
) =>
  reviewers.map(({ platform = "reviewer", ...setting }) =>
    `${platform} ${settingText(setting)}`.trim()
  );

const configLines = ({ provenance: { settings } }: ReportModel) => {
  if (settings.state !== "value") {
    return [];
  }

  const { writer, utility, reviewers, phases } = settings;

  const parts = [
    ...(writer ? [`writer ${settingText(writer)}`] : []),
    ...(utility ? [`utility ${settingText(utility)}`] : []),
    ...(reviewers.length > 0
      ? [`reviewers ${reviewerSettings(reviewers).join(", ")}`]
      : []),
    ...phases.map(
      (p) =>
        `${p.phase}: ${p.reviewers} reviewers, ${plural(p.rounds, "round")}`
    ),
  ];

  return parts.length === 0
    ? []
    : ["", `Config [provenance.settings]: ${parts.join(" · ")}.`];
};

const medianText = ({ comparison, verb }: SummaryValues) => {
  if (comparison.state === "compared") {
    const partial =
      comparison.partial > 0 ? `, ${comparison.partial} partial` : "";

    return `, median of ${plural(comparison.count, `earlier ${plainText(verb)} run`)} ${costText(comparison.cost)}${partial}`;
  }

  return comparison.state === "too few"
    ? `, no earlier median (${comparison.count} of ${EARLIER_RUNS_NEEDED} reports)`
    : "";
};

const clockText = ({ runs, captureSpanMs, userWaitMs }: SummaryValues) => {
  const span = measuredValue(captureSpanMs);

  if (span === undefined) {
    return "time not measured";
  }

  const bound = captureSpanMs.state === "lowerBound" ? "≥" : "";
  const waited = measuredValue(userWaitMs);

  if (runs > 1) {
    return `${bound}${formatDuration(span)} from first to last record (holds time between runs)${waited === undefined ? "" : `, ${formatDuration(waited)} waiting for the user`}`;
  }

  return waited === undefined
    ? `${bound}${formatDuration(span)} from first to last record, waiting not measured`
    : `worked ${bound}${formatDuration(span - waited)}, waited ${formatDuration(waited)} for the user`;
};

const wasteLine = ({ summary, recovery }: ReportModel) => {
  const { count, cost, longestWaitMs, partial } = summary.cacheRebuilds;
  const { waste } = summary;
  const churn = recovery.reviewChurn;
  const rebuilds = measuredValue(count);

  const parts = [
    ...(rebuilds !== undefined && rebuilds > 0
      ? [
          `cache rebuilds ${costText(cost)} (${rebuilds}, longest wait ${timeText(longestWaitMs)}${partial ? ", partial" : ""})`,
        ]
      : []),
    ...("low" in waste.cost && waste.cost.high > 0
      ? [`retries ${partialText(waste.cost, waste.costPartial)}`]
      : []),
    ...(churn.rounds > 0
      ? [
          `review churn ${partialText(churn.cost, churn.partial)} (${plural(churn.rounds, "round")})`,
        ]
      : []),
    ...(churn.unattributedReviewLaunches > 0
      ? [plural(churn.unattributedReviewLaunches, "unattributed review launch")]
      : []),
  ];

  return parts.length === 0 ? [] : [`- Waste: ${parts.join(" · ")}`];
};

/** The warnings that no gap of the summary states. */
const warningLines = (data: ReportData) =>
  warningsOf(data)
    .filter(
      ({ line, detail }) => !detail && !line.includes("rate table unavailable")
    )
    .map(({ line }) => line);

/** Each part prints in whole seconds, so the last one takes what rounding drops from the others. */
const workingTimeLines = ({
  workingTime: { agentsMs, toolkitMs, mainMs },
}: SummaryValues) => {
  const agents = measuredValue(agentsMs);
  const toolkit = measuredValue(toolkitMs);
  const main = measuredValue(mainMs);

  if (agents === undefined || toolkit === undefined || main === undefined) {
    return [];
  }

  const rest = main + (agents % 1000) + (toolkit % 1000);
  const bound = mainMs.state === "lowerBound" ? "≥" : "";

  return [
    `- Working time: ${timeText(agentsMs)} with a subagent or delegate running · ${timeText(toolkitMs)} in toolkit calls only · ${bound}${formatDuration(rest)} main agent alone`,
  ];
};

const summaryLines = (
  data: ReportData,
  model: ReportModel,
  warnings: readonly string[]
) => {
  const { summary, contextSources: context } = model;
  const { delivered, cacheHit, llmTurns, gaps } = summary;

  const cost = data.pricer
    ? `${partialText(summary.cost, summary.costPartial)}${medianText(summary)}`
    : "not estimated";

  const hit =
    cacheHit.state === "exact"
      ? ` · cache hit ${pct(cacheHit.value)}${cacheHit.partial ? " (partial)" : ""}`
      : "";

  const files = measuredValue(delivered.files);

  return [
    `- Cost ${cost} · ${clockText(summary)} · ${countText(llmTurns)} turns${hit}`,
    ...(files === undefined
      ? []
      : [
          `- Delivered ${plural(files, "file")}, +${countText(delivered.added)} −${countText(delivered.removed)}${"low" in delivered.costPer100Lines ? `: ${costText(delivered.costPer100Lines)} per 100 changed lines` : ""}`,
        ]),
    ...(context.state === "measured" &&
    typeof context.averageContext === "number" &&
    typeof context.largestContext === "number"
      ? [
          `- Main agent: ${tokensText(context.averageContext)} tokens of context per turn on average, ${tokensText(context.largestContext)} at most, ${plural(context.compactions, "compaction")} · ${context.singleCallTurns} of ${context.toolTurns} tool turns made one call${context.partial ? " (one host session gives no context data)" : ""}`,
        ]
      : []),
    ...workingTimeLines(summary),
    ...wasteLine(model),
    ...(gaps.length > 0
      ? [
          `- Measurement gaps: ${gaps.join("; ")}${summary.costPartial ? ", so the real cost can be higher" : ""}`,
        ]
      : []),
    ...warnings,
  ];
};

// SECTION: findings

const stakeText = (stake: Stake) => {
  if ("ms" in stake) {
    return formatDuration(stake.ms);
  }

  return "low" in stake ? costText(stake) : undefined;
};

const findingLines = (
  { category, stake, causes }: PrintedFinding,
  index: number,
  multiRun: boolean
) => {
  const [first] = causes;
  const amount = stakeText(stake);

  const head = [
    `\`${inline(first.component).replaceAll("`", "")}\``,
    ...new Set(causes.map((f) => inline(f.id ?? f.source))),
    category,
    ...(first.rule === undefined ? [] : [`rule ${inline(first.rule)}`]),
    ...(amount === undefined ? [] : [`at stake ${amount}`]),
  ];

  const textsOf = (pick: (f: Finding) => string, label: string) => {
    const seen = new Set<string>();

    return causes.flatMap((f) => {
      const text = inline(pick(f));

      if (seen.has(text)) {
        return [];
      }

      seen.add(text);

      return [
        `   - ${multiRun && f.run !== undefined ? `Run ${f.run} ` : ""}${label}: ${text}`,
      ];
    });
  };

  return [
    `${index + 1}. ${head.join(" · ")}`,
    ...textsOf((f) => f.evidence, "Evidence"),
    ...textsOf((f) => f.impact, "Impact"),
    ...textsOf((f) => f.proposedFix, "Fix (unverified)"),
  ];
};

// SECTION: stages

const stageLines = ({ stages, summary }: ReportModel) => {
  if (stages.length === 0) {
    return [];
  }

  const { comparison } = summary;
  const medians = comparison.state === "compared" ? comparison.stages : [];

  const workedOf = ({ timeMs, userWaitMs }: (typeof stages)[number]) => {
    const time = measuredValue(timeMs);
    const wait = measuredValue(userWaitMs);

    return time === undefined || wait === undefined
      ? DASH
      : `${timeMs.state === "lowerBound" ? "≥" : ""}${formatDuration(time - wait)}`;
  };

  const measuredWait = stages.some(
    (s) => measuredValue(s.userWaitMs) !== undefined
  );

  return [
    ...table(stages, [
      ["Stage", (s) => namedStage(s.stage)],
      [
        "Cost",
        (s) =>
          `${costText(s.cost)}${s.share.state === "exact" ? ` ${s.share.value}%` : ""}`,
      ],
      [
        "Earlier median",
        (s) => {
          const earlier = medians.find((m) => m.stage === namedStage(s.stage));

          return earlier ? costText(earlier.cost) : DASH;
        },
      ],
      ["Main agent", (s) => costText(s.hostCost)],
      ["Subagents", (s) => costText(s.subagentCost)],
      ["Delegates", (s) => costText(s.delegateCost)],
      measuredWait ? ["Worked", workedOf] : ["Time", (s) => timeText(s.timeMs)],
      ["Waited", (s) => timeText(s.userWaitMs)],
      ["Turns", (s) => countText(s.llmTurns)],
      ["Tool calls", (s) => countText(s.toolCalls)],
    ]),
    ...(summary.runs > 1
      ? ["", "Times are summed over the runs, which can overlap."]
      : []),
  ];
};

// SECTION: agents

/** A driver without a label shares its name with every other, so its role names it. */
const spenderName = (spender: Spender, role: keyof typeof WORK_NAMES) => {
  if (spender.kind === "agent") {
    return agentNameText(spender.name);
  }

  if (spender.kind !== "unlabelled") {
    return spenderText(spender);
  }

  const name = `${spender.prefix}${WORK_NAMES[role]}`;

  return role === "host" ? name : `${name} (unlabelled)`;
};

/** One row per agent and stage. */
const agentRows = (data: ReportData, model: ReportModel) => {
  const spenders = data.drivers?.rows.map((r) => r.spender) ?? [];

  const entries = model.costDrivers.flatMap((driver, index) => {
    const spender = spenders[index];

    return spender === undefined
      ? []
      : driver.groups.map((group) => ({ group, spender }));
  });

  const merged = Map.groupBy(entries, ({ group, spender }) =>
    JSON.stringify([
      spenderName(spender, group.dispatchRole),
      namedStage(group.stage),
      group.agent,
    ])
  );

  return [...merged.values()].flatMap((own) => {
    const [first] = own;

    if (first === undefined) {
      return [];
    }

    const { spender, group } = first;
    const stage = namedStage(group.stage);
    const groups = own.map((entry) => entry.group);

    const responses = model.agents.responseRows.filter(
      (r) =>
        r.agent.state === "value" &&
        r.agent.value === group.agent &&
        namedStage(r.stage) === stage
    );

    const [response] = responses.length === 1 ? responses : [];
    const hit = response?.cacheHit ?? group.cacheHit;

    return [
      {
        name: spenderName(spender, group.dispatchRole),
        model:
          spender.kind === "delegate"
            ? ""
            : [
                ...new Set(
                  groups.map((g) => modelNameOf(g).replace(` ${DASH}`, ""))
                ),
              ].join(", "),
        stage,
        cost: sumCostValues(groups.map((g) => g.cost)),
        tokens: sum(groups.map((g) => measuredValue(g.tokens))) ?? 0,
        turns: countOf(groups.map((g) => measuredValue(g.llmTurns))),
        newContext:
          response?.newInputPerTurn.state === "exact"
            ? tokensText(response.newInputPerTurn.value)
            : DASH,
        cacheHit: hit.state === "exact" ? pct(hit.value) : DASH,
      },
    ];
  });
};

const agentLines = (data: ReportData, model: ReportModel) => {
  const rows = agentRows(data, model);

  if (rows.length === 0) {
    return [];
  }

  const total = midOrNone(model.summary.cost);
  const { kept, rest } = cutRows(rows, total, CUTS.agents);

  return [
    ...table(kept, [
      ["Agent", (a) => a.name],
      ["Model", (a) => a.model],
      ["Stage", (a) => a.stage],
      ["Cost", (a) => costText(a.cost)],
      ["Turns", (a) => countText(a.turns)],
      ["New context/turn", (a) => a.newContext],
      ["Cache hit", (a) => a.cacheHit],
    ]),
    ...restLine(rest, "agent row", total !== undefined),
  ];
};

// SECTION: context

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

const contextLines = ({ contextSources: sources }: ReportModel) => {
  if (sources.state !== "measured" || sources.rows.length === 0) {
    return [];
  }

  const { input, cacheWrite, cacheRead, output } = sources.costByClass;
  const main = sumCostValues([input, cacheWrite, cacheRead, output]);
  const total = midOrNone(main);
  const { kept, rest } = cutRows(sources.rows, total, CUTS.context);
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
          `Without a source: ${costText(unsourced)} (output generation, uncached input, advisor calls, rewrites of expired cache, what a compaction kept, and context held from before the run, such as the fixed prompt and tool definitions).`,
        ]),
  ];
};

// SECTION: reviewers and rounds

const reviewerName = (v: { platform: string; model: string; effort: string }) =>
  [v.platform, v.model, v.effort].filter((part) => part !== DASH).join(" ");

const reviewerLines = ({ reviewHealth }: ReportModel) => {
  const { yields, yieldTotal } = reviewHealth;

  if (yields.length === 0) {
    return [];
  }

  return [
    ...table(yields, [
      ["Reviewer", reviewerName],
      ["Rounds", (v) => String(v.rounds.value)],
      [
        "Raised M/S/C",
        (v) => `${v.raised.MUST}/${v.raised.SHOULD}/${v.raised.CONSIDER}`,
      ],
      ["Accepted", (v) => String(v.accepted)],
      ["Rejected", (v) => String(v.rejected)],
      ["Exclusive", (v) => String(v.exclusive)],
      ["Cost", (v) => partialText(v.cost, v.costPartial)],
      ["Time", (v) => timeText(v.runtimeMs)],
    ]),
    "",
    "M/S/C: findings of MUST, SHOULD and CONSIDER severity. Exclusive: distinct issues that only this reviewer raised, whatever the ruling.",
    ...yields.flatMap((v) =>
      v.subagentGap === undefined
        ? []
        : [
            "",
            `Cost is incomplete for ${inline(reviewerName(v))}: its subagent could not be identified (${v.subagentGap}).`,
          ]
    ),
    ...(yieldTotal.unresolvedDuplicates > 0
      ? [
          "",
          `${plural(yieldTotal.unresolvedDuplicates, "unresolved duplicate")}.`,
        ]
      : []),
  ];
};

/** The critical slot of a round and how far it ran past the next one. */
const slowestText = (slots: readonly RoundTimingRowValues[]) => {
  const slowest = slots.find((slot) => slot.critical);

  if (slowest === undefined) {
    return DASH;
  }

  const next = slots.filter((slot) => slot !== slowest);
  const slack = next.flatMap((slot) => measuredValue(slot.slackMs) ?? []);

  const ahead =
    slack.length > 0 ? ` (+${formatDuration(Math.min(...slack))})` : "";

  const name =
    slowest.model.state === "value" ? slowest.model.value : slowest.slot;

  return `${name}${ahead}${slowest.lowerBound ? " ≥" : ""}`;
};

const roundLines = ({
  reviewHealth,
  roundTiming,
  roundWorkload,
}: ReportModel) => {
  const { roundRows, pastCap, choices, kinds } = reviewHealth;
  const accepted = kinds.filter((k) => k.accepted > 0);
  const multiRun = new Set(roundRows.map((r) => r.run)).size > 1;

  const runText = (run: number) => (multiRun ? `run ${run} ` : "");

  const notes = [
    ...(accepted.length > 0
      ? [
          `- Accepted problems by kind: ${accepted.map((k) => `${k.kind} ${k.accepted}`).join(", ")}.`,
        ]
      : []),
    ...pastCap.map(
      (line) =>
        `- Past cap: ${runText(line.run)}${line.review} (cap ${line.cap}): ${line.rounds.map((r) => `R${r.round} ${r.cause}`).join(", ")}.`
    ),
    ...choices.map((choice) =>
      choice.kind === "fix"
        ? `- Fix choices: ${runText(choice.run)}${choice.review}: ${choice.proposed} proposed, ${choice.alternative} alternative.`
        : `- Step-backs: ${runText(choice.run)}${choice.review}: ${choice.steps.map((s) => `R${s.round} ${s.outcome}`).join(", ")}.`
    ),
  ];

  const longest = new Set(
    roundRows
      .toSorted(
        (a, b) =>
          (measuredValue(b.wallMs) ?? 0) - (measuredValue(a.wallMs) ?? 0)
      )
      .slice(0, CUTS.rounds)
  );

  const rest = roundRows.filter((r) => !longest.has(r));

  const slotsOf = (r: (typeof roundRows)[number]) =>
    roundTiming.filter(
      (s) => s.run === r.run && s.review === r.review && s.round === r.round
    );

  const body = [
    ...(roundRows.length === 0
      ? []
      : table(
          roundRows.filter((r) => longest.has(r)),
          [
            [
              "Round",
              (r) =>
                `${runText(r.run)}${r.review} ${r.round}${r.cap === undefined ? "" : ` (past cap ${r.cap})`}`,
            ],
            [
              "Raised M/S/C",
              (r) =>
                "state" in r.raised
                  ? DASH
                  : `${r.raised.MUST}/${r.raised.SHOULD}/${r.raised.CONSIDER}`,
            ],
            [
              "From fixes",
              (r) =>
                r.fromFixes.state === "exact" ? num(r.fromFixes.value) : "",
            ],
            ["Accepted", (r) => countText(r.accepted)],
            ["Time", (r) => timeText(r.wallMs)],
            [
              "Slowest reviewer (ahead of next)",
              (r) => slowestText(slotsOf(r)),
            ],
            [
              "Main turns",
              (r) => {
                const work = roundWorkload.find(
                  (w) =>
                    w.run === r.run &&
                    w.review === r.review &&
                    w.round === r.round
                );

                return work ? countText(work.hostTurns) : DASH;
              },
            ],
          ]
        )),
    ...(rest.length === 0
      ? []
      : ["", `${plural(rest.length, "more round")}: ${restTimeText(rest)}.`]),
    ...(notes.length > 0 && roundRows.length > 0 ? [""] : []),
    ...notes,
  ];

  const keys = [
    "reviewHealth.roundRows",
    ...(roundRows.some((r) => slotsOf(r).length > 0) ? ["roundTiming"] : []),
    ...(roundWorkload.length > 0 ? ["roundWorkload"] : []),
    ...(accepted.length > 0 ? ["reviewHealth.kinds"] : []),
    ...(pastCap.length > 0 ? ["reviewHealth.pastCap"] : []),
    ...(choices.length > 0 ? ["reviewHealth.choices"] : []),
  ];

  return section("Review rounds", keys.join(", "), body);
};

// SECTION: recovery, follow-ups, verification, actions and grounding

const recoveryLines = ({
  recovery,
  reviewHealth,
  reviewRecovery,
}: ReportModel) => {
  const counts = [
    ["extra launches", recovery.extraLaunches],
    ["superseded", recovery.reworkLaunches],
    ["nudges", recovery.nudges],
    ["wrap-ups", recovery.wrapUps],
    ["writer relaunches", recovery.writerRelaunches],
  ] as const;

  const other = counts.flatMap(([label, count]) =>
    (measuredValue(count) ?? 0) > 0 ? [`${label} ${countText(count)}`] : []
  );

  const failed = measuredValue(recovery.failedAttempts);
  const { quotaRefusals } = reviewHealth.yieldTotal;

  return [
    ...(failed !== undefined && failed > 0
      ? [
          `- ${countText(recovery.failedAttempts)} failed attempts, ${timeText(recovery.failedDriverMs)} of driver time`,
        ]
      : []),
    ...Object.entries(recovery.byCause).map(
      ([cause, { count, cost, partial, driverMs }]) =>
        `- ${cause}: ${plural(count, "launch")}, ${partialText(cost, partial)}, driver ${timeText(driverMs)}`
    ),
    ...(other.length > 0 ? [`- ${other.join(", ")}`] : []),
    ...(quotaRefusals > 0
      ? [
          `- ${plural(quotaRefusals, "quota refusal")} before any response, counted as $0`,
        ]
      : []),
    ...reviewRecovery.map(
      ({ round, generation, executions }) =>
        `- Explicit review recovery, code integration R${round} g${generation}: ${executions.map((e) => `reused ${countText(e.reused)}, launched ${countText(e.launched)}, unresolved ${countText(e.unresolved)}`).join("; ") || "execution not measured"}`
    ),
  ];
};

const followUpLines = ({ followUps, summary }: ReportModel) =>
  followUps.length === 0
    ? []
    : table(followUps, [
        [
          "Follow-up",
          (f) => `${summary.runs > 1 ? `run ${f.run} ` : ""}${f.followUp}`,
        ],
        ["State", (f) => f.state],
        ["Cost", (f) => costText(f.cost)],
        [
          "Share",
          (f) => (f.share.state === "exact" ? `${f.share.value}%` : DASH),
        ],
        ["Turns", (f) => countText(f.llmTurns)],
        [
          "Request to commit",
          ({ requestToCommitMs: span }) =>
            span.state === "notApplicable" ? "no commit" : timeText(span),
        ],
      ]);

const verificationLines = ({ verification }: ReportModel) => {
  if (verification.state === "unavailable") {
    return [];
  }

  const { cycles, durationMs, verifiers, untimed } = verification;

  return [
    `${plural(cycles, "cycle")}, ${formatDuration(durationMs)}, ${plural(verifiers, "report")} returned${untimed ? ` (${untimed} without a recorded start)` : ""}.`,
  ];
};

const actionLines = ({ phases, summary }: ReportModel) => {
  // `all phases` is the sum of the other rows of its run.
  const actions = phases.filter((p) => p.phase !== "all phases");
  const msOf = (p: (typeof actions)[number]) => measuredValue(p.wallMs) ?? 0;

  const slow = actions
    .filter((p) => msOf(p) > CUTS.actions.ms)
    .toSorted((a, b) => msOf(b) - msOf(a))
    .slice(0, CUTS.actions.rows);

  if (slow.length === 0) {
    return [];
  }

  const rest = actions.filter((p) => !slow.includes(p));

  return [
    ...slow.map(
      (p) =>
        `- ${summary.runs > 1 ? `run ${p.run} ` : ""}${inline(p.phase)}: ${timeText(p.wallMs)}, ${plainText(p.outcome)}`
    ),
    ...(rest.length === 0
      ? []
      : ["", `${plural(rest.length, "more action")}: ${restTimeText(rest)}.`]),
  ];
};

const groundingLines = ({ grounding, summary }: ReportModel) =>
  grounding.flatMap((g) => [
    `- ${summary.runs > 1 ? `run ${g.run} ` : ""}${inline(g.phase)}: ${inline(g.evidence)}`,
    `  - Assessment: ${inline(g.assessment)}`,
    `  - Proposed: ${inline(g.proposedChange)}`,
  ]);

/** The digest of one or more runs, and the whole model that `diagnostics.json` holds. */
export const renderDiagnostics = (
  input: readonly RunFacts[],
  pricer?: Pricer,
  comparison?: ComparisonValues
) => {
  const data = reportData(input, pricer, comparison);
  const model = reportModel(data);
  const multiRun = data.runs.length > 1;

  const warnings = warningLines(data);

  const summaryKeys = [
    "summary",
    "recovery",
    ...(model.contextSources.state === "measured" ? ["contextSources"] : []),
    ...(warnings.length > 0 ? ["warnings"] : []),
  ];

  const text = [
    ...headLines(data, model),
    ...configLines(model),
    "",
    ...section(
      "Summary",
      summaryKeys.join(", "),
      summaryLines(data, model, warnings)
    ),
    ...section(
      "Findings",
      "findings",
      data.findings.flatMap((f, i) => findingLines(f, i, multiRun))
    ),
    ...section("Stages", "stages", stageLines(model)),
    ...section(
      "Agents by stage",
      "costDrivers, agents.responseRows",
      agentLines(data, model)
    ),
    ...section(
      "Main agent context by source",
      "contextSources",
      contextLines(model)
    ),
    ...section("Reviewers", "reviewHealth.yields", reviewerLines(model)),
    ...roundLines(model),
    ...section(
      "Failed launches and retries",
      "recovery, reviewRecovery",
      recoveryLines(model)
    ),
    ...section("Follow-ups", "followUps", followUpLines(model)),
    ...section("Verification", "verification", verificationLines(model)),
    ...section("Slow toolkit actions", "phases", actionLines(model)),
    ...section("Grounding", "grounding", groundingLines(model)),
  ].join("\n");

  return { text, model };
};
