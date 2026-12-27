import type { Pricer } from "../lib/pricing.ts";
import { hostRecordsOf } from "./domain/cost-coverage.ts";
import { defined } from "./domain/defined.ts";
import type { RunFacts } from "./domain/diagnostics-facts.ts";
import { reportData } from "./domain/diagnostics-model.ts";
import { agentSpendsOf, isSharedRow } from "./domain/diagnostics-render.ts";
import type {
  CostValue,
  CountValue,
  FollowUpRowValues,
} from "./domain/diagnostics-types.ts";
import type { DispatchRole } from "./domain/dispatch-role.ts";
import { formatDuration } from "./domain/format.ts";
import { el } from "./domain/html.ts";
import type { HtmlElement, HtmlNode } from "./domain/html.ts";
import {
  costValueText,
  midOrNone,
  sumCostValues,
} from "./domain/report-values.ts";
import { WORK_NAMES } from "./domain/report-vocabulary.ts";
import { plural } from "./domain/sanitize.ts";
import { namedStage } from "./domain/stages.ts";

// The `Cost and time` section of the walkthrough page. Every figure comes from `reportData`, so the page and `diagnostics.json` cannot differ.

type Data = ReturnType<typeof reportData>;

type StageRow = Data["stageRows"][number]["value"];

type Summary = Data["summaryValues"];

export const UNMEASURED = "not measured";

/** The agents that the fold lists; one line sums the rest. */
const AGENTS_LISTED = 7;

const SPENDERS = [
  { id: "spend-0", label: "Everyone", css: "" },
  { id: "spend-1", label: "Main agent", css: "h", role: "host" },
  { id: "spend-2", label: "Agents it started", css: "a", role: "subagent" },
  { id: "spend-3", label: "Other platforms", css: "d", role: "delegate" },
] as const;

const KIND_NAMES: Readonly<Record<DispatchRole, string>> = {
  explorer: "Explorers",
  utility: "Utility agents",
  writer: "Writers",
  reviewer: "Reviewers",
  voice: "Voices",
  "child-orchestrator": "Child orchestrators",
  "verifier-lead": "Verifiers",
  "ad hoc": "Ad hoc helpers",
  unknown: "Unidentified helpers",
};

const FOLLOW_UP_WORDS: Readonly<Record<FollowUpRowValues["state"], string>> = {
  landed: "delivered",
  dropped: "dropped",
  open: "still open",
};

const UTC_TIME = new Intl.DateTimeFormat("en-GB", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "UTC",
});

// SECTION: values

export const numberOf = (count: CountValue) =>
  "value" in count ? count.value : undefined;

const countText = (
  count: CountValue,
  format: (value: number) => string = String
) => {
  if (!("value" in count)) {
    return UNMEASURED;
  }

  const text = format(count.value);

  return count.state === "lowerBound" ? `at least ${text}` : text;
};

const waitText = (ms: number) => (ms === 0 ? "none" : formatDuration(ms));

export const costText = (cost: CostValue) =>
  "low" in cost ? costValueText(cost) : UNMEASURED;

/** A part that no unit of its spender ran holds 0, which is measured and is no gap. */
const ranNothing = (cost: CostValue) => "low" in cost && cost.high === 0;

const partsOf = ({ hostCost, subagentCost, delegateCost }: StageRow) => [
  hostCost,
  subagentCost,
  delegateCost,
];

/** A stage that ran no unit has no unit to price, so its cost is `none`, not a gap. */
const stageCostText = (cost: CostValue, parts: readonly CostValue[]) =>
  !("low" in cost) && parts.every(ranNothing) ? "none" : costText(cost);

/** Where records are missing, a part that shows no work may have had some. */
const noneText = (lowerBound = false) =>
  lowerBound ? "none recorded" : "none";

const partText = (cost: CostValue, lowerBound?: boolean) =>
  ranNothing(cost) ? noneText(lowerBound) : costText(cost);

const percent = (share: number) => `${Math.round(share)}%`;

const widthOf = (value: number, max: number) =>
  `width:${Math.min(100, (100 * value) / max).toFixed(2)}%`;

export const segment = (css: string, value: number, max: number) =>
  value > 0 && max > 0
    ? [el("i", { class: css, style: widthOf(value, max) })]
    : [];

export const bar = (css: string, segments: readonly HtmlNode[]) =>
  el("span", { class: css, "aria-hidden": "true" }, ...segments);

const stageName = (stage: string) => {
  const name = namedStage(stage);

  return `${name.charAt(0).toUpperCase()}${name.slice(1)}`;
};

export const gapMark = (incomplete: boolean) =>
  incomplete ? [el("small", {}, " incomplete")] : [];

// SECTION: gaps

/** Why a figure that needs the host records is missing. */
const hostReason = (runs: readonly RunFacts[]) => {
  const records = runs.flatMap(hostRecordsOf);

  const read = records.filter(
    (record) => record !== undefined && record.unavailable === undefined
  ).length;

  if (read === 0) {
    return "the host's usage was not read";
  }

  return read < records.length ||
    runs.some((run) => (run.unreadHostSessions ?? 0) > 0)
    ? "the host's usage was read only in part"
    : "the host's records do not date the user's messages";
};

export const partlyRecorded = (runs: readonly RunFacts[]) =>
  runs.some((run) => run.collection.partial > 0);

const gapNotes = (
  runs: readonly RunFacts[],
  summary: Summary,
  agents: CountValue
) => {
  const { cost, costPartial, gaps, captureSpanMs, userWaitMs } = summary;
  const why = gaps.length > 0 ? gaps.join("; ") : "no usage was recorded";
  const notes: string[] = [];

  if (!("low" in cost)) {
    notes.push(`Cost was not measured: ${why}.`);
  } else if (costPartial) {
    notes.push(`Cost is incomplete, so the real cost can be higher: ${why}.`);
  }

  if (!("value" in captureSpanMs)) {
    notes.push("Time was not measured: no toolkit call was recorded.");
  } else if (partlyRecorded(runs)) {
    notes.push("Time is incomplete: some toolkit calls were not recorded.");
  } else if (captureSpanMs.state === "lowerBound") {
    notes.push("Time is a lower bound: a toolkit call has no recorded end.");
  }

  if (!("value" in userWaitMs)) {
    notes.push(`Waiting time was not measured: ${hostReason(runs)}.`);
  }

  if (!("value" in agents)) {
    notes.push(`Agents started were not measured: ${hostReason(runs)}.`);
  }

  return notes.length > 0
    ? notes.join(" ")
    : "Nothing was left unmeasured in this run.";
};

const latestOf = (values: readonly number[]) =>
  values.length > 0 ? UTC_TIME.format(Math.max(...values)) : undefined;

const countedUpTo = (runs: readonly RunFacts[], costMeasured: boolean) => {
  const time = latestOf(runs.flatMap((run) => run.captureSpan?.end ?? []));

  const cost = costMeasured
    ? latestOf(runs.flatMap((run) => run.usageUntil ?? []))
    : undefined;

  if (time !== undefined && cost !== undefined && time !== cost) {
    return ` Time counts up to ${time} UTC, cost up to ${cost} UTC.`;
  }

  const both = time ?? cost;

  return both === undefined ? "" : ` Counted up to ${both} UTC.`;
};

// SECTION: parts

/** The subagents of the host and the launches on other platforms. */
const agentsStarted = ({ summaryValues, cover }: Data): CountValue => {
  const { launched } = cover;
  const { subagents } = summaryValues;

  if ("value" in subagents) {
    return { ...subagents, value: subagents.value + launched };
  }

  return launched > 0
    ? { state: "lowerBound", value: launched, unmeasured: 1 }
    : subagents;
};

export const figure = (label: string, value: string, gap = false, note = "") =>
  el(
    "div",
    {},
    el("dt", {}, label),
    el(
      "dd",
      value === UNMEASURED ? { class: "gap" } : {},
      value,
      ...gapMark(gap),
      ...(note === "" ? [] : [el("small", {}, note)])
    )
  );

const figures = (
  runs: readonly RunFacts[],
  { cost, costPartial, captureSpanMs, userWaitMs }: Summary,
  agents: CountValue
) => {
  const partial = partlyRecorded(runs);

  return el(
    "dl",
    { class: "kpi" },
    figure("Estimated cost", costText(cost), costPartial),
    figure(
      "Total time",
      countText(captureSpanMs, formatDuration),
      partial && "value" in captureSpanMs
    ),
    figure(
      "Waiting for you",
      countText(userWaitMs, waitText),
      partial && "value" in userWaitMs
    ),
    figure("Agents started", countText(agents), partial && "value" in agents)
  );
};

/** Costliest first, the longest first where no cost tells them apart, and the unattributed work last. */
const rankStages = ({ stageRows }: Data) =>
  stageRows
    // A stage with no clock time in which nothing ran has nothing to show.
    .filter(
      ({ value }) =>
        "value" in value.timeMs || !partsOf(value).every(ranNothing)
    )
    .toSorted(
      ({ value: a }, { value: b }) =>
        Number(namedStage(a.stage) === "unattributed") -
          Number(namedStage(b.stage) === "unattributed") ||
        (midOrNone(b.cost) ?? -1) - (midOrNone(a.cost) ?? -1) ||
        (numberOf(b.timeMs) ?? -1) - (numberOf(a.timeMs) ?? -1)
    );

const takeaway = (top: StageRow | undefined, summary: Summary) => {
  if (top === undefined) {
    return [];
  }

  const shares: string[] = [];

  if ("low" in top.cost && "value" in top.share) {
    const measured = summary.costPartial ? "measured " : "";

    shares.push(`${percent(top.share.value)} of the ${measured}cost`);
  }

  const time = numberOf(top.timeMs);
  const total = numberOf(summary.captureSpanMs);

  if (time !== undefined && total !== undefined && total > 0) {
    shares.push(`${percent((100 * time) / total)} of the time`);
  }

  return shares.length > 0
    ? [
        el(
          "p",
          { class: "say" },
          `${stageName(top.stage)} took ${shares.join(" and ")}.`
        ),
      ]
    : [];
};

const filterAmounts = ({ roleRows, stageRows, summaryValues }: Data) =>
  SPENDERS.map((spender) => {
    if (!("role" in spender)) {
      const { cost, costPartial } = summaryValues;

      return [costText(cost), ...gapMark(costPartial)];
    }

    const roleRow = defined(
      roleRows.find((row) => row.value.role === spender.role)
    );

    const amount = roleRow.value.cost;

    const column = `${spender.role}Cost` as const;

    const none =
      "low" in summaryValues.cost &&
      stageRows.every(({ value }) => ranNothing(value[column]));

    return !("low" in amount) && none
      ? [noneText(roleRow.lowerBound)]
      : [
          costText(amount),
          ...gapMark("low" in amount && roleRow.lowerBound === true),
        ];
  });

const filter = (data: Data) => {
  const amounts = filterAmounts(data);

  return [
    ...SPENDERS.map(({ id }, index) =>
      el("input", {
        type: "radio",
        name: "spend",
        id,
        ...(index === 0 && { checked: true as const }),
      })
    ),
    el(
      "div",
      { class: "tabs" },
      ...SPENDERS.map(({ id, label, css }, index) =>
        el(
          "label",
          { for: id },
          ...(css === ""
            ? []
            : [el("i", { class: css, "aria-hidden": "true" })]),
          `${label} `,
          el("b", {}, ...defined(amounts[index]))
        )
      )
    ),
  ];
};

const stageCost = (
  row: StageRow,
  lowerBounds: readonly boolean[],
  max: number
) => {
  const parts = partsOf(row);
  const all = stageCostText(row.cost, parts);
  const incomplete = "low" in row.cost && lowerBounds.includes(true);

  return el(
    "span",
    { class: "left" },
    el("em", { class: "v0" }, all, ...gapMark(incomplete)),
    ...parts.map((part, index) =>
      el(
        "em",
        { class: `v${index + 1}` },
        partText(part, lowerBounds[index]),
        ...gapMark(
          "low" in part && !ranNothing(part) && lowerBounds[index] === true
        )
      )
    ),
    ...("low" in row.cost
      ? [
          bar(
            "bar rev",
            parts.flatMap((part, index) =>
              segment(
                defined(SPENDERS[index + 1]).css,
                midOrNone(part) ?? 0,
                max
              )
            )
          ),
        ]
      : [])
  );
};

const stageTime = (row: StageRow, max: number, totalMeasured: boolean) => {
  const time = numberOf(row.timeMs);

  if (time === undefined) {
    return el(
      "span",
      { class: "right" },
      el(
        "em",
        {},
        row.stage === "walkthrough" && totalMeasured
          ? "inside the others"
          : `time ${UNMEASURED}`
      )
    );
  }

  const wait = numberOf(row.userWaitMs);
  let waitNote: string | undefined;

  if (wait === undefined) {
    waitNote = `wait ${UNMEASURED}`;
  } else if (wait > 0) {
    waitNote = `${countText(row.userWaitMs, formatDuration)} waiting`;
  }

  return el(
    "span",
    { class: "right" },
    bar(
      "bar",
      wait === undefined
        ? segment("nw", time, max)
        : [...segment("t", time - wait, max), ...segment("wait", wait, max)]
    ),
    el(
      "em",
      {},
      countText(row.timeMs, formatDuration),
      ...(waitNote === undefined ? [] : [el("small", {}, waitNote)])
    )
  );
};

export const legendKey = (css: string, label: string) =>
  el("span", {}, el("i", { class: css }), label);

/** The legend names only the bars that a row shows. */
const legend = (rows: readonly StageRow[]) => {
  const waits = rows.flatMap((row) =>
    "value" in row.timeMs ? [numberOf(row.userWaitMs)] : []
  );

  const keys = [
    ...(waits.some((wait) => wait !== undefined)
      ? [legendKey("t", "Working")]
      : []),
    ...(waits.some((wait) => wait !== undefined && wait > 0)
      ? [legendKey("wait", "Waiting for you")]
      : []),
    ...(waits.includes(undefined)
      ? [legendKey("nw", "Wait not measured")]
      : []),
  ];

  return keys.length > 0 ? [el("p", { class: "legend" }, ...keys)] : [];
};

const stageList = (stageRows: Data["stageRows"], summary: Summary) => {
  const rows = stageRows.map(({ value }) => value);
  const maxCost = Math.max(0, ...rows.map((row) => midOrNone(row.cost) ?? 0));
  const maxTime = Math.max(0, ...rows.map((row) => numberOf(row.timeMs) ?? 0));
  const totalMeasured = "value" in summary.captureSpanMs;

  return [
    el(
      "div",
      { class: "fly hd", "aria-hidden": "true" },
      el("span", { class: "left" }, "Cost"),
      el("span", { class: "right" }, "Time")
    ),
    el(
      "ul",
      { class: "stages" },
      // The name comes first for a screen reader; the style puts it in the middle.
      ...stageRows.map(({ value: row, lowerBound }) =>
        el(
          "li",
          { class: "fly" },
          el("b", {}, stageName(row.stage)),
          stageCost(row, lowerBound ?? [], maxCost),
          stageTime(row, maxTime, totalMeasured)
        )
      )
    ),
    ...legend(rows),
  ];
};

const followUps = ({ followUpCut, followUpLowerBounds }: Data) => {
  if (followUpCut.kept.length === 0) {
    return [];
  }

  const lines = followUpCut.kept.map(
    ({ followUp, state, cost, requestToCommitMs }, index) => {
      const span =
        requestToCommitMs.state === "notApplicable"
          ? "no commit"
          : `${countText(requestToCommitMs, formatDuration)} from request to commit`;

      return el(
        "li",
        {},
        `Change ${followUp}, ${FOLLOW_UP_WORDS[state]}: cost ${costText(cost)}`,
        ...gapMark("low" in cost && followUpLowerBounds[index] === true),
        `, ${span}`
      );
    }
  );

  return [
    el("h3", {}, "Changes after delivery"),
    el("ul", {}, ...lines),
    ...(followUpCut.omitted > 0
      ? [
          el(
            "p",
            {},
            `${plural(followUpCut.omitted, "more change")} not listed.`
          ),
        ]
      : []),
  ];
};

const sumCell = (costs: readonly CostValue[], lowerBound: boolean) => {
  const cost = sumCostValues(costs);

  return [costText(cost), ...gapMark("low" in cost && lowerBound)];
};

const kindLine = ({ drivers }: Data) => {
  const groups = (drivers?.rows ?? []).flatMap(({ value, lowerBound }) =>
    value.groups.map((group) => ({ ...group, lowerBound }))
  );

  const kinds = Map.groupBy(groups, ({ role, dispatchRole }) => {
    if (role === "delegate") {
      return "Platform delegates";
    }

    return dispatchRole === "host" ? "Main agent" : KIND_NAMES[dispatchRole];
  });

  const ranked = [...kinds]
    .map(([name, own]) => ({
      name,
      costs: own.map((group) => group.cost),
      lowerBound: own.some((group) => group.lowerBound),
    }))
    .toSorted(
      (a, b) =>
        (midOrNone(sumCostValues(b.costs)) ?? -1) -
        (midOrNone(sumCostValues(a.costs)) ?? -1)
    );

  return el(
    "ul",
    { class: "split" },
    ...ranked.map(({ name, costs, lowerBound }) =>
      el("li", {}, `${name} `, el("b", {}, ...sumCell(costs, lowerBound)))
    )
  );
};

const cssOf = (role: string | undefined) =>
  SPENDERS.find((spender) => "role" in spender && spender.role === role)?.css ??
  "rest";

const agentLine = (
  css: string,
  name: string,
  detail: string,
  costs: readonly CostValue[],
  lowerBound: boolean,
  max: number
) =>
  el(
    "li",
    { class: "ag" },
    el("b", {}, name),
    el("small", {}, detail),
    bar("bar", segment(css, midOrNone(sumCostValues(costs)) ?? 0, max)),
    el("em", {}, ...sumCell(costs, lowerBound))
  );

const agentFold = (data: Data) => {
  const { drivers, agentNames } = data;

  if (!drivers) {
    return [];
  }

  const spendsOf = (rows: typeof drivers.rows) =>
    agentSpendsOf(
      rows.map(({ value }) => value),
      (label) => agentNames.get(label)
    );

  const spends = spendsOf(drivers.rows).toSorted(
    (a, b) => (midOrNone(b.cost) ?? -1) - (midOrNone(a.cost) ?? -1)
  );

  const lowerBounds = new Set(
    spendsOf(drivers.rows.filter((row) => row.lowerBound)).map(
      ({ name }) => name
    )
  );

  const named = spends.filter((spend) => !isSharedRow(spend));
  const listed = named.slice(0, AGENTS_LISTED);
  const rest = [...named.slice(AGENTS_LISTED), ...spends.filter(isSharedRow)];
  const max = Math.max(0, ...listed.map(({ cost }) => midOrNone(cost) ?? 0));

  return [
    el(
      "details",
      { class: "more" },
      el("summary", {}, "Costliest agents"),
      kindLine(data),
      el(
        "ul",
        { class: "agents" },
        ...listed.map((spend) =>
          agentLine(
            cssOf(spend.role),
            // The name of a delegate also holds the model of the next column.
            spend.name
              .replace(WORK_NAMES.host, "Main agent")
              .replace(`, ${spend.model}`, ""),
            `${spend.model} · ${
              "value" in spend.turns
                ? countText(spend.turns, (n) => plural(n, "model response"))
                : `model responses ${UNMEASURED}`
            }`,
            [spend.cost],
            lowerBounds.has(spend.name),
            max
          )
        ),
        ...(rest.length > 0
          ? [
              agentLine(
                "rest",
                "The rest",
                rest.some(isSharedRow)
                  ? "Smaller and unnamed agents"
                  : plural(rest.length, "smaller agent"),
                rest.map(({ cost }) => cost),
                rest.some(({ name }) => lowerBounds.has(name)),
                max
              ),
            ]
          : [])
      )
    ),
  ];
};

// SECTION: section

const section = (...children: HtmlNode[]) => [
  el("section", { class: "spend" }, el("h2", {}, "Cost and time"), ...children),
];

const nothingMeasured = (reason: string) =>
  section(el("p", {}, `Cost and time were not measured: ${reason}.`));

/** Without `runs` the measurement failed. */
export const walkthroughSpend = (
  runs?: readonly RunFacts[],
  pricer?: Pricer
): HtmlElement[] => {
  if (runs === undefined) {
    return nothingMeasured("the calculation failed");
  }

  if (
    runs.every(
      ({ collection }) => collection.completed + collection.incomplete === 0
    )
  ) {
    return nothingMeasured(
      partlyRecorded(runs)
        ? "the toolkit call records are missing or unreadable"
        : "no toolkit call was recorded"
    );
  }

  const data = reportData(runs, pricer);
  const summary = data.summaryValues;
  const agents = agentsStarted(data);
  const stages = rankStages(data);

  return section(
    figures(data.runs, summary, agents),
    ...takeaway(stages[0]?.value, summary),
    el(
      "div",
      { class: "views", role: "group", "aria-label": "Who spent it" },
      ...filter(data),
      ...stageList(stages, summary),
      ...followUps(data),
      ...agentFold(data)
    ),
    el(
      "p",
      { class: "meta" },
      `Cost is an estimate at list price; a subscription may bill less.${countedUpTo(data.runs, "low" in summary.cost)} ${gapNotes(data.runs, summary, agents)}`
    )
  );
};
