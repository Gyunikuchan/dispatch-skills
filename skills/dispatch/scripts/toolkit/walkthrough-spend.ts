import { agentNameText } from "./domain/agent-names.ts";
import { spenderText } from "./domain/agent-spends.ts";
import { hasPartialCaptures, hostReasonOf } from "./domain/cost-coverage.ts";
import type { Spender } from "./domain/cost-drivers.ts";
import { defined } from "./domain/defined.ts";
import type { FollowUpState } from "./domain/diagnostic-events.ts";
import type { RunFacts } from "./domain/diagnostics-facts.ts";
import type { ReportData } from "./domain/diagnostics-model.ts";
import type { DispatchRole } from "./domain/dispatch-role.ts";
import { formatDuration } from "./domain/format.ts";
import { el } from "./domain/html.ts";
import {
  byCostValue,
  midOrNone,
  numberOf,
  sumCostValues,
} from "./domain/report-values.ts";
import type { CostValue, CountValue } from "./domain/report-values.ts";
import { plural } from "./domain/sanitize.ts";
import { countedIn, isUnattributed, namedStage } from "./domain/stages.ts";
import {
  UNMEASURED,
  bar,
  collapsible,
  costText,
  countText,
  figure,
  gapMark,
  legendKey,
  markedCost,
  measuredSection,
  segment,
} from "./walkthrough-parts.ts";

// The `Cost and time` section of the walkthrough page.

type StageRow = ReportData["stageRows"][number];

type StageValues = StageRow["value"];

type Summary = ReportData["summaryValues"];

/** The follow-ups that the page lists; one line counts the rest. */
const FOLLOW_UPS_LISTED = 20;

/** The agents that the fold lists; one line sums the rest. */
const AGENTS_LISTED = 7;

/** The agents behind each part of a cost; `view` is the class of its figures in the filter. */
const SPENDERS = [
  { id: "spend-1", view: "v1", label: "Main agent", css: "h", role: "host" },
  {
    id: "spend-2",
    view: "v2",
    label: "Agents it started",
    css: "a",
    role: "subagent",
  },
  {
    id: "spend-3",
    view: "v3",
    label: "Other platforms",
    css: "d",
    role: "delegate",
  },
] as const;

const KIND_NAMES: Readonly<Record<DispatchRole, string>> = {
  explorer: "Explorers",
  utility: "Utility agents",
  writer: "Writers",
  reviewer: "Reviewers",
  voice: "Voices",
  "verifier-lead": "Verifiers",
  verifier: "Coding verifiers",
  "ad hoc": "Ad hoc helpers",
  unknown: "Unidentified helpers",
};

const FOLLOW_UP_WORDS: Readonly<Record<FollowUpState, string>> = {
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

const waitText = (ms: number) => (ms === 0 ? "none" : formatDuration(ms));

/** A part of which no unit ran holds 0, which is measured and is no gap. */
const ranNothing = (cost: CostValue) => "low" in cost && cost.high === 0;

const partsOf = ({ value, lowerBound }: StageRow) =>
  SPENDERS.map(({ role, view, css }) => ({
    view,
    css,
    cost: value[`${role}Cost`],
    lowerBound: lowerBound?.[role] === true,
  }));

type Part = ReturnType<typeof partsOf>[number];

const isIdle = ({ cost }: Part) => ranNothing(cost);

/** Where records are missing, a part that shows no work may have had some. */
const noneText = (lowerBound = false) =>
  lowerBound ? "none recorded" : "none";

/** A stage that ran no unit has no unit to price, so its cost is `none`, not a gap. */
const stageCostText = (cost: CostValue, parts: readonly Part[]) =>
  !("low" in cost) && parts.every(isIdle)
    ? ["none"]
    : markedCost(
        cost,
        parts.some(({ lowerBound }) => lowerBound)
      );

const percent = (share: number) => `${Math.round(share)}%`;

const stageName = (stage: string) => {
  const name = namedStage(stage);

  return `${name.charAt(0).toUpperCase()}${name.slice(1)}`;
};

/** The time less a wait that was measured in full; any other wait stays inside it. */
const lessWait = (time: CountValue, wait: CountValue): CountValue =>
  "value" in time && wait.state === "exact"
    ? { ...time, value: Math.max(0, time.value - wait.value) }
    : time;

/** A stage's time with its overlaps, as the page states and ranks it. */
const shownTimeOf = ({ elapsedMs, userWaitMs }: StageValues) =>
  lessWait(elapsedMs, userWaitMs);

/** The time of the whole section. The span of several runs also holds the time between them, so no wait comes off it. */
const runTimeOf = (
  runs: readonly RunFacts[],
  { captureSpanMs, userWaitMs }: Summary
) => {
  const working = runs.length === 1 && userWaitMs.state === "exact";

  return {
    working,
    time: working ? lessWait(captureSpanMs, userWaitMs) : captureSpanMs,
  };
};

// SECTION: gaps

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
  } else if (hasPartialCaptures(runs)) {
    notes.push("Time is incomplete: some toolkit calls were not recorded.");
  } else if (captureSpanMs.state === "lowerBound") {
    notes.push("Time is a lower bound: a toolkit call has no recorded end.");
  }

  if (runs.length > 1 && "value" in captureSpanMs) {
    notes.push("Total time also counts the time between the runs.");
  }

  if (!("value" in userWaitMs)) {
    notes.push(`Waiting time was not measured: ${hostReasonOf(runs)}.`);
  } else if (userWaitMs.state === "lowerBound") {
    notes.push(
      `Waiting time was measured only in part: ${hostReasonOf(runs)}.`
    );
  }

  if (!("value" in agents)) {
    notes.push(`Agents started were not measured: ${hostReasonOf(runs)}.`);
  }

  return notes;
};

/** What the times leave out, or can hold, of the time while the work was delivered. */
const idleNote = (runs: readonly RunFacts[]) => {
  const idleMs = runs.reduce((total, run) => total + (run.idleMs ?? 0), 0);

  if (idleMs > 0) {
    return ` The times leave out ${formatDuration(idleMs)} in which the work was delivered and nothing ran.`;
  }

  return runs.some(
    (run) => run.followUps !== undefined && run.userWaits === undefined
  )
    ? " The total time can include idle time after a delivery."
    : "";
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
const agentsStarted = ({ summaryValues, cover }: ReportData): CountValue => {
  const { launched } = cover;
  const { subagents } = summaryValues;

  if ("value" in subagents) {
    return { ...subagents, value: subagents.value + launched };
  }

  return launched > 0
    ? { state: "lowerBound", value: launched, unmeasured: 1 }
    : subagents;
};

const figures = (
  runs: readonly RunFacts[],
  summary: Summary,
  agents: CountValue
) => {
  const { cost, costPartial, userWaitMs } = summary;
  const { working, time } = runTimeOf(runs, summary);
  const partial = hasPartialCaptures(runs);

  return el(
    "dl",
    { class: "kpi" },
    figure("Estimated cost", costText(cost), costPartial),
    figure(
      working ? "Working time" : "Total time",
      countText(time, formatDuration),
      partial && "value" in time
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
const rankStages = ({ stageRows }: ReportData) =>
  stageRows
    // A stage with no clock time in which nothing ran has nothing to show.
    .filter((row) => "value" in row.value.timeMs || !partsOf(row).every(isIdle))
    .toSorted(
      ({ value: a }, { value: b }) =>
        Number(isUnattributed(a.stage)) - Number(isUnattributed(b.stage)) ||
        byCostValue(a, b) ||
        (numberOf(shownTimeOf(b)) ?? -1) - (numberOf(shownTimeOf(a)) ?? -1)
    );

const takeaway = (
  top: StageValues | undefined,
  runs: readonly RunFacts[],
  summary: Summary
) => {
  if (top === undefined) {
    return [];
  }

  const shares: string[] = [];

  if ("low" in top.cost && "value" in top.share) {
    const measured = summary.costPartial ? "measured " : "";

    shares.push(`${percent(top.share.value)} of the ${measured}cost`);
  }

  const { working, time: runTime } = runTimeOf(runs, summary);
  const time = numberOf(shownTimeOf(top));
  const total = runs.length === 1 ? numberOf(runTime) : undefined;

  if (time !== undefined && total !== undefined && total > 0) {
    shares.push(
      `${percent((100 * time) / total)} of the ${working ? "working " : ""}time`
    );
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

const spenderAmount = (
  { roleRows, stageRows, summaryValues }: ReportData,
  role: (typeof SPENDERS)[number]["role"]
) => {
  const { value, lowerBound } = defined(
    roleRows.find((row) => row.value.role === role)
  );

  const none =
    "low" in summaryValues.cost &&
    stageRows.every((row) => ranNothing(row.value[`${role}Cost`]));

  return !("low" in value.cost) && none
    ? [noneText(lowerBound)]
    : markedCost(value.cost, lowerBound === true);
};

const filter = (data: ReportData) => {
  const { cost, costPartial } = data.summaryValues;

  const tabs = [
    {
      id: "spend-0",
      label: "Everyone",
      key: [],
      amount: [costText(cost), ...gapMark(costPartial)],
    },
    ...SPENDERS.map(({ id, label, css, role }) => ({
      id,
      label,
      key: [el("i", { class: css, "aria-hidden": "true" })],
      amount: spenderAmount(data, role),
    })),
  ];

  return [
    ...tabs.map(({ id }, index) =>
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
      ...tabs.map(({ id, label, key, amount }) =>
        el("label", { for: id }, ...key, `${label} `, el("b", {}, ...amount))
      )
    ),
  ];
};

const stageCost = (row: StageRow, max: number) => {
  const { cost, overlaps } = row.value;
  const parts = partsOf(row);

  return el(
    "span",
    { class: "left" },
    el("em", { class: "v0" }, ...stageCostText(cost, parts)),
    ...parts.map((part) =>
      el(
        "em",
        { class: part.view },
        ...(isIdle(part)
          ? [
              part.view === "v1" && overlaps.length > 0
                ? countedIn(overlaps)
                : noneText(part.lowerBound),
            ]
          : markedCost(part.cost, part.lowerBound))
      )
    ),
    ...("low" in cost
      ? [
          bar(
            "bar rev",
            parts.flatMap((part) =>
              segment(part.css, midOrNone(part.cost) ?? 0, max)
            )
          ),
        ]
      : [])
  );
};

/** The bar of a stage with a clock time: its own time, then what ran alongside another stage. */
const timeParts = (row: StageValues) => {
  const own = numberOf(lessWait(row.timeMs, row.userWaitMs));
  const total = numberOf(shownTimeOf(row));

  return own === undefined || total === undefined
    ? []
    : [
        { css: row.userWaitMs.state === "exact" ? "t" : "nw", ms: own },
        { css: "lap", ms: total - own },
      ];
};

/** The time cell, then the notes of the stage on a line of their own. */
const stageTime = (row: StageValues, max: number, totalMeasured: boolean) => {
  if (!("value" in row.timeMs)) {
    return [
      el(
        "span",
        { class: "right" },
        el(
          "em",
          {},
          row.stage === "walkthrough" && totalMeasured
            ? "inside the others"
            : `time ${UNMEASURED}`
        )
      ),
    ];
  }

  const wait = numberOf(row.userWaitMs);
  const notes: string[] = [];

  if (row.overlaps.length > 0) {
    notes.push(
      row.overlaps
        .map(
          ({ stage, timeMs }, index) =>
            `${formatDuration(timeMs)}${index === 0 ? " of it" : ""} alongside ${stage}`
        )
        .join(", ")
    );
  }

  if (wait === undefined || (wait === 0 && row.userWaitMs.state !== "exact")) {
    notes.push(`wait ${UNMEASURED}`);
  } else if (wait > 0) {
    notes.push(
      row.userWaitMs.state === "exact"
        ? `plus ${formatDuration(wait)} waiting for you`
        : `${countText(row.userWaitMs, formatDuration)} of it waiting for you`
    );
  }

  return [
    el(
      "span",
      { class: "right" },
      bar(
        "bar",
        timeParts(row).flatMap(({ css, ms }) => segment(css, ms, max))
      ),
      el("em", {}, countText(shownTimeOf(row), formatDuration))
    ),
    ...(notes.length > 0
      ? [el("small", { class: "note" }, notes.join(" · "))]
      : []),
  ];
};

const TIME_STYLES = [
  ["t", "Working"],
  ["nw", "Wait not measured"],
  ["lap", "Alongside another stage"],
] as const;

/** The legend names only the styles that a bar shows. */
const legend = (rows: readonly StageValues[]) => {
  const drawn = new Set(
    rows.flatMap(timeParts).flatMap(({ css, ms }) => (ms > 0 ? [css] : []))
  );

  const keys = TIME_STYLES.flatMap(([css, label]) =>
    drawn.has(css) ? [legendKey(css, label)] : []
  );

  return keys.length > 0 ? [el("p", { class: "legend" }, ...keys)] : [];
};

const stageList = (stageRows: ReportData["stageRows"], summary: Summary) => {
  const rows = stageRows.map(({ value }) => value);
  const maxCost = Math.max(0, ...rows.map((row) => midOrNone(row.cost) ?? 0));

  const maxTime = Math.max(
    0,
    ...rows.map((row) => numberOf(shownTimeOf(row)) ?? 0)
  );

  const totalMeasured = "value" in summary.captureSpanMs;

  return [
    el(
      "div",
      { class: "fly hd", "aria-hidden": "true" },
      el("span", { class: "left" }, "Cost"),
      el(
        "span",
        { class: "right" },
        summary.userWaitMs.state === "exact" ? "Working time" : "Time"
      )
    ),
    el(
      "ul",
      { class: "stages" },
      // The name comes first for a screen reader; the style puts it in the middle.
      ...stageRows.map((row) =>
        el(
          "li",
          { class: "fly" },
          el("b", {}, stageName(row.value.stage)),
          stageCost(row, maxCost),
          ...stageTime(row.value, maxTime, totalMeasured)
        )
      )
    ),
    ...legend(rows),
  ];
};

const followUps = ({ followUps: all }: ReportData) => {
  if (all.length === 0) {
    return [];
  }

  const omitted = all.length - FOLLOW_UPS_LISTED;

  const lines = all
    .slice(0, FOLLOW_UPS_LISTED)
    .map(({ value: { followUp, state, cost, workedMs }, lowerBound }) => {
      let span = "no commit";

      if (workedMs.state !== "notApplicable") {
        span =
          "value" in workedMs
            ? `${countText(workedMs, formatDuration)} of work`
            : "time not measured";
      }

      return el(
        "li",
        {},
        `Change ${followUp}, ${FOLLOW_UP_WORDS[state]}: cost `,
        ...markedCost(cost, lowerBound),
        `, ${span}`
      );
    });

  return [
    el("h3", {}, "Changes after delivery"),
    el("ul", {}, ...lines),
    ...(omitted > 0
      ? [el("p", {}, `${plural(omitted, "more change")} not listed.`)]
      : []),
  ];
};

const kindLine = ({ drivers }: ReportData) => {
  const groups = drivers.flatMap(({ value, lowerBound }) =>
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
      cost: sumCostValues(own.map((group) => group.cost)),
      lowerBound: own.some((group) => group.lowerBound),
    }))
    .toSorted(byCostValue);

  return el(
    "ul",
    { class: "split" },
    ...ranked.map(({ name, cost, lowerBound }) =>
      el("li", {}, `${name} `, el("b", {}, ...markedCost(cost, lowerBound)))
    )
  );
};

const cssOf = (role: string | undefined) =>
  SPENDERS.find((spender) => spender.role === role)?.css ?? "rest";

const agentLine = (
  css: string,
  name: string,
  detail: string,
  cost: CostValue,
  lowerBound: boolean,
  max: number
) =>
  el(
    "li",
    { class: "ag" },
    el("b", {}, name),
    el("small", {}, detail),
    bar("bar", segment(css, midOrNone(cost) ?? 0, max)),
    el("em", {}, ...markedCost(cost, lowerBound))
  );

/** The detail column of a delegate names its model. */
const spenderName = (spender: Spender) => {
  if (spender.kind === "agent") {
    return agentNameText(spender.name, "Main agent");
  }

  return spender.kind === "delegate"
    ? `${spender.work} on ${spender.platform}, ${plural(spender.launches, "delegate launch")}`
    : spenderText(spender);
};

const agentFold = (data: ReportData) => {
  if (data.drivers.length === 0) {
    return [];
  }

  const { shared } = data.agentSpends;

  const named = data.agentSpends.named.toSorted(byCostValue);

  const listed = named.slice(0, AGENTS_LISTED);
  const rest = [...named.slice(AGENTS_LISTED), ...shared];
  const max = Math.max(0, ...listed.map(({ cost }) => midOrNone(cost) ?? 0));

  return [
    collapsible(
      { class: "more" },
      ["Costliest agents"],
      kindLine(data),
      el(
        "ul",
        { class: "agents" },
        ...listed.map((spend) =>
          agentLine(
            cssOf(spend.role),
            spenderName(spend.spender),
            `${spend.model} · ${
              "value" in spend.turns
                ? countText(spend.turns, (n) => plural(n, "model response"))
                : `model responses ${UNMEASURED}`
            }`,
            spend.cost,
            spend.lowerBound,
            max
          )
        ),
        ...(rest.length > 0
          ? [
              agentLine(
                "rest",
                "The rest",
                shared.length > 0
                  ? "Smaller and unnamed agents"
                  : plural(rest.length, "smaller agent"),
                sumCostValues(rest.map(({ cost }) => cost)),
                rest.some(({ lowerBound }) => lowerBound),
                max
              ),
            ]
          : [])
      )
    ),
  ];
};

// SECTION: section

const TITLE = "Cost and time";

export const unmeasuredSpend = (reason: string) =>
  measuredSection(TITLE, [
    el("p", {}, `Cost and time were not measured: ${reason}.`),
  ]);

export const spendSection = (data: ReportData) => {
  const { runs, summaryValues: summary } = data;
  const agents = agentsStarted(data);
  const stages = rankStages(data);

  return measuredSection(TITLE, [
    figures(runs, summary, agents),
    ...takeaway(stages[0]?.value, runs, summary),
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
      [
        `${data.provenance.rateBasis.originCounts.billing > 0 ? "Costs use Copilot billing telemetry ($0.01/AIU) or list-price estimates." : "Cost is an estimate at list price; a subscription may bill less."}${countedUpTo(runs, "low" in summary.cost)}${idleNote(runs)}`,
        ...gapNotes(runs, summary, agents),
      ].join(" ")
    ),
  ]);
};
