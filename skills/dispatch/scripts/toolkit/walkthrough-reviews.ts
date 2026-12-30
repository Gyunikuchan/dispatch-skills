import { hasPartialCaptures } from "./domain/cost-coverage.ts";
import { UNRECORDED_NAME } from "./domain/diagnostic-events.ts";
import type {
  InvocationFacts,
  IssueCategory,
} from "./domain/diagnostics-facts.ts";
import type { ReportData } from "./domain/diagnostics-model.ts";
import { DASH } from "./domain/format.ts";
import { el } from "./domain/html.ts";
import type { HtmlElement, HtmlNode } from "./domain/html.ts";
import { yieldIdentityOf, yieldRowKey } from "./domain/launch-facts.ts";
import { costValueText, midOrNone, numberOf } from "./domain/report-values.ts";
import { plural } from "./domain/sanitize.ts";
import { SEVERITIES } from "./domain/severity.ts";
import { FINDINGS_ANCHOR, severityWord } from "./walkthrough-page.ts";
import {
  bar,
  costText,
  figure,
  gapMark,
  legendKey,
  measuredSection,
  segment,
  UNMEASURED,
} from "./walkthrough-parts.ts";

// The `Reviews` section of the walkthrough page.

type Sections = ReportData["sections"];

type Entry = Sections["yieldEntries"][number];

type Issue = Sections["distinctIssues"][number];

type Identity = ReturnType<typeof yieldIdentityOf>;

const KINDS_LISTED = 5;

const OTHER = "Other";

const KIND_NAMES: Readonly<Record<IssueCategory, string>> = {
  intent: "Spec mismatch",
  correctness: "Correctness",
  testing: "Testing",
  reliability: "Reliability",
  architecture: "Architecture",
  decomposition: "Task split",
  operability: "Operation",
  usability: "Usability",
  maintainability: "Maintainability",
  standards: "Project rules",
  security: "Security",
  performance: "Performance",
  compatibility: "Compatibility",
  adjacent: "Outside the change",
  uncategorized: OTHER,
};

const severityParts = (issues: readonly Issue[]) =>
  SEVERITIES.map((severity) => ({
    css: severity.toLowerCase(),
    label: severityWord(severity),
    count: issues.filter((issue) => issue.severity === severity).length,
  }));

type Part = ReturnType<typeof severityParts>[number];

// SECTION: rows

const hidden = (text: string) => el("span", { class: "vh" }, text);

/** One bar per row, each as wide as its share of the longest one. */
const chart = (
  title: string,
  rows: readonly {
    label: HtmlNode[];
    parts: readonly Part[];
    cells: HtmlNode[];
    counts?: HtmlElement;
  }[],
  list: Readonly<Record<string, string>> = {}
) => {
  const max = Math.max(
    0,
    ...rows.map(({ parts }) => parts.reduce((n, { count }) => n + count, 0))
  );

  // Every row has the same parts in the same order; the legend names those that a row shows, in that order.
  const keys = (rows[0]?.parts ?? []).flatMap(({ css, label }, index) =>
    rows.some(({ parts }) => (parts[index]?.count ?? 0) > 0)
      ? [legendKey(css, label)]
      : []
  );

  return [
    el("h3", {}, title),
    el(
      "ul",
      list,
      ...rows.map(({ label, parts, cells, counts }) => {
        const words = parts.flatMap(({ label: word, count }) =>
          count > 0 ? [`${count} ${word.toLowerCase()}`] : []
        );

        return el(
          "li",
          { class: "br" },
          el("b", {}, ...label),
          bar(
            "bar",
            parts.flatMap(({ css, count }) => segment(css, count, max))
          ),
          hidden(words.join(", ")),
          ...cells,
          ...(counts ? [counts] : [])
        );
      })
    ),
    ...(keys.length > 0 ? [el("p", { class: "legend" }, ...keys)] : []),
  ];
};

const kindSection = (issues: readonly Issue[]) => {
  const ranked = [
    ...Map.groupBy(
      issues,
      ({ category = "uncategorized" }) => KIND_NAMES[category]
    ),
  ].toSorted(
    ([a, one], [b, two]) =>
      Number(a === OTHER) - Number(b === OTHER) ||
      two.length - one.length ||
      a.localeCompare(b)
  );

  const listed = ranked
    .slice(0, KINDS_LISTED)
    .filter(([name]) => name !== OTHER);

  const rest = ranked.slice(listed.length).flatMap(([, own]) => own);

  return chart(
    "What was raised",
    [
      ...listed,
      ...(rest.length > 0 ? [["Other kinds", rest] as const] : []),
    ].map(([name, own]) => ({
      label: [name],
      parts: severityParts(own),
      cells: [el("em", {}, String(own.length))],
    }))
  );
};

// SECTION: reviewers

const hasRun = (row: InvocationFacts) =>
  row.surface === "native" || row.launched;

/** A launch that never ran records no effort, and maybe no model. */
const covers = (other: Identity, row: InvocationFacts) => {
  const asked = yieldIdentityOf(row);

  return hasRun(row)
    ? yieldRowKey(other) === yieldRowKey(asked)
    : other.kind === asked.kind &&
        other.platform === asked.platform &&
        [other.model, UNRECORDED_NAME].includes(asked.model);
};

const vagueness = (row: InvocationFacts) =>
  (hasRun(row) ? 0 : 2) + Number(row.model === UNRECORDED_NAME);

/** The reviewers that a round asked and that never replied. */
const silentOf = (
  asked: readonly InvocationFacts[],
  replying: readonly Entry[]
) => {
  const silent: Identity[] = [];
  const replied = replying.map(({ row }) => row);

  // The fuller records come first, so that a vaguer one of the same reviewer adds no second name.
  for (const row of asked.toSorted((a, b) => vagueness(a) - vagueness(b))) {
    if (![...replied, ...silent].some((other) => covers(other, row))) {
      silent.push(yieldIdentityOf(row));
    }
  }

  return silent;
};

const platformOf = ({ kind, platform }: Identity) =>
  kind === "native" ? `${platform} subagent` : platform;

const isUnnamed = ({ model }: Identity) =>
  model === DASH || model === UNRECORDED_NAME;

const modelOf = (row: Identity) =>
  isUnnamed(row)
    ? "unnamed model"
    : row.model.slice(row.model.lastIndexOf("/") + 1);

/** The display name of each reviewer, by row key; effort and then platform tell equal names apart. */
const namesOf = (reviewers: readonly Identity[]) => {
  const rows = new Map(reviewers.map((row) => [yieldRowKey(row), row]));

  const shared = (row: Identity, nameOf: (other: Identity) => string) =>
    [...rows.values()].filter((other) => nameOf(other) === nameOf(row)).length >
    1;

  const withEffort = (row: Identity) =>
    shared(row, modelOf) && row.effort !== null
      ? `${modelOf(row)} ${row.effort}`
      : modelOf(row);

  const names = new Map(
    [...rows].map(([key, row]) => [
      key,
      isUnnamed(row) || shared(row, withEffort)
        ? `${withEffort(row)}, ${platformOf(row)}`
        : withEffort(row),
    ])
  );

  return (key: string) => names.get(key) ?? "";
};

const roundsOf = ({ value }: Entry) => numberOf(value.rounds) ?? 0;

/** `only` counts the accepted issues that this reviewer alone reported. */
type Reviewer = Entry & { name: string; only: number };

const claims = (
  reviewers: readonly Reviewer[],
  accepted: number,
  partly: boolean
) => {
  const parts: HtmlNode[] = [];
  const [first, second] = reviewers;

  const credited = reviewers.filter(({ value }) => value.accepted > 0);
  const [sole] = credited;

  if (accepted === 1 && sole && credited.length === 1) {
    parts.push(el("b", {}, sole.name), " found the only accepted issue.");
  } else if (first && second && first.value.accepted > second.value.accepted) {
    parts.push(
      el("b", {}, first.name),
      ` found the most: ${first.value.accepted} of the ${plural(accepted, "accepted issue")}, ${first.only} of them reported by no other reviewer.`
    );
  }

  const priced = credited
    .flatMap(({ value, name }) =>
      value.costPartial || !("low" in value.costPerAccepted)
        ? []
        : { name, cost: value.costPerAccepted }
    )
    .toSorted((a, b) => (midOrNone(a.cost) ?? 0) - (midOrNone(b.cost) ?? 0));

  const [cheapest, next] = priced;

  // The costs are in order, so an equal one can only be the next.
  if (
    !partly &&
    cheapest &&
    next &&
    costValueText(next.cost) !== costValueText(cheapest.cost)
  ) {
    parts.push(
      parts.length > 0 ? " " : "",
      priced.length < credited.length
        ? "Of the reviewers with a complete cost, "
        : "",
      el("b", {}, cheapest.name),
      ` cost the least, ${costValueText(cheapest.cost)} per accepted issue.`
    );
  }

  return parts.length > 0 ? [el("p", { class: "say" }, ...parts)] : [];
};

const costCell = ({ value }: Entry) => {
  const total = value.accepted === 0;
  const cost = total ? value.cost : value.costPerAccepted;

  return "low" in cost
    ? [
        `${costValueText(cost)} ${total ? "total" : "each"}`,
        ...gapMark(value.costPartial),
      ]
    : [UNMEASURED];
};

/** The issues of one reviewer by severity, then how many of them were rejected. */
const countsLine = (issues: readonly Issue[], rejected: number) =>
  el(
    "span",
    { class: "sv" },
    ...severityParts(issues).flatMap(({ css, label, count }) =>
      count > 0
        ? [
            el(
              "span",
              {},
              el("i", { class: css }),
              el("b", {}, String(count)),
              ` ${label.toLowerCase()}`
            ),
          ]
        : []
    ),
    el(
      "span",
      { class: rejected > 0 ? "rej" : "rej none" },
      el("b", {}, String(rejected)),
      " rejected"
    )
  );

const reviewerSection = (
  reviewers: readonly Reviewer[],
  issues: readonly Issue[]
) => {
  const alone = reviewers.length === 1;
  const differ = new Set(reviewers.map(roundsOf)).size > 1;

  return chart(
    "Who found it",
    reviewers.map((reviewer) => {
      const { name, only, value } = reviewer;
      const { accepted, rejected, unique } = value;
      const key = yieldRowKey(reviewer.row);
      const own = issues.filter((issue) => issue.reviewers.includes(key));

      return {
        label: [
          name,
          ...(differ
            ? [el("small", {}, plural(roundsOf(reviewer), "round"))]
            : []),
        ],
        parts: [
          {
            css: "so",
            label: alone ? "Accepted" : "Only this reviewer",
            count: alone ? accepted : only,
          },
          {
            css: "sh",
            label: "Others found it too",
            count: alone ? 0 : accepted - only,
          },
          { css: "nw", label: "Not accepted", count: unique - accepted },
        ],
        cells: [
          el("em", {}, String(unique), hidden(" found")),
          el("em", {}, ...costCell(reviewer)),
        ],
        ...(own.length > 0 && { counts: countsLine(own, rejected) }),
      };
    }),
    { class: "who" }
  );
};

// SECTION: section

const figures = (
  sections: Sections,
  partly: boolean,
  solo: number | undefined
): HtmlElement => {
  const { distinctIssues: issues, yieldTotal } = sections;
  const replaced = issues.filter((issue) => issue.replaced).length;
  const open = issues.length - yieldTotal.accepted - yieldTotal.rejected;

  return el(
    "dl",
    { class: "kpi" },
    figure("Issues raised", String(issues.length)),
    figure(
      "Accepted",
      String(yieldTotal.accepted),
      false,
      [
        yieldTotal.rejected && `${yieldTotal.rejected} rejected`,
        open - replaced && `${open - replaced} open or deferred`,
        replaced && `${replaced} replaced by a new review`,
      ]
        .filter(Boolean)
        .join(", ")
    ),
    ...(solo === undefined ? [] : [figure("Found by only one", String(solo))]),
    figure(
      "Cost of reviews",
      costText(yieldTotal.cost),
      "low" in yieldTotal.cost && (yieldTotal.costPartial || partly)
    )
  );
};

const costGap = (
  { cost, costPartial }: Sections["yieldTotal"],
  partly: boolean
) => {
  if (!("low" in cost)) {
    return "Cost was not measured: no priced usage was recorded.";
  }

  if (partly) {
    return "Some toolkit calls were not recorded, so the real cost of the reviews can be higher.";
  }

  return costPartial
    ? "Some reviewer runs have no complete usage record, so the real cost can be higher."
    : "";
};

const result = (
  children: readonly HtmlNode[],
  reviewers: ReadonlyMap<string, readonly string[]> = new Map()
) => ({
  section: measuredSection("Reviews", children, "reviews"),
  reviewers,
});

export const unmeasuredReviews = (reason: string) =>
  result([el("p", {}, `Reviews were not measured: ${reason}.`)]);

const reviewerCostBasis = (entries: readonly Entry[]) => {
  const origins = new Set(
    entries.flatMap(({ units }) =>
      units.map(({ cost }) =>
        cost?.priced === true ? cost.rateBasis?.origin : undefined
      )
    )
  );

  const sources = [
    origins.has("billing") ? "Copilot billing telemetry ($0.01/AIU)" : "",
    origins.has("override") ? "configured pricing overrides" : "",
    origins.has("shipped") ? "list-price estimates" : "",
  ].filter(Boolean);

  if (sources.length === 1 && origins.has("shipped")) {
    return "Cost is an estimate at list price.";
  }

  return sources.length ? `Costs use ${sources.join(" or ")}.` : "";
};

/** The section, and the reviewer names of each finding by its issue key. */
export const reviewsSection = ({ sections, runs }: ReportData) => {
  const { yieldEntries, distinctIssues, findingReviewers } = sections;
  const replying = yieldEntries.filter((entry) => roundsOf(entry) > 0);
  const faults = runs.some((run) => (run.reviewRecordFaults ?? 0) > 0);

  const asked = runs
    .flatMap((run) => run.invocations)
    .filter((row) => row.reviewRound !== undefined);

  if (replying.length === 0 && (faults || asked.length === 0)) {
    return faults
      ? unmeasuredReviews("the review records cannot be read")
      : result([el("p", {}, "No review ran.")]);
  }

  const silent = silentOf(asked, replying);
  const nameOfKey = namesOf([...yieldEntries.map(({ row }) => row), ...silent]);

  const silentNames = silent.map((row) => nameOfKey(yieldRowKey(row)));

  const noReply =
    silentNames.length > 0
      ? [
          el(
            "p",
            { class: "meta" },
            `No reply from: ${silentNames.toSorted().join(", ")}.`
          ),
        ]
      : [];

  if (replying.length === 0) {
    return result([el("p", {}, "No reviewer replied."), ...noReply]);
  }

  // The reviewer of each accepted issue that one reviewer alone reported.
  const solo = distinctIssues.flatMap((issue) =>
    issue.ruling === "accepted" && issue.reviewers.length === 1
      ? issue.reviewers
      : []
  );

  const reviewers = replying
    .map((entry): Reviewer => {
      const key = yieldRowKey(entry.row);
      const only = solo.filter((reviewer) => reviewer === key).length;

      return { ...entry, name: nameOfKey(key), only };
    })
    .toSorted(
      (a, b) =>
        b.value.accepted - a.value.accepted ||
        b.only - a.only ||
        a.name.localeCompare(b.name)
    );

  const partly = hasPartialCaptures(runs);

  return result(
    [
      figures(sections, partly, reviewers[1] && solo.length),
      ...(distinctIssues.length > 0
        ? [
            ...claims(reviewers, sections.yieldTotal.accepted, partly),
            ...kindSection(distinctIssues),
          ]
        : [el("p", { class: "say" }, "The reviewers raised no issue.")]),
      ...reviewerSection(reviewers, distinctIssues),
      ...noReply,
      el(
        "p",
        { class: "meta" },
        [
          "An issue that several reviewers reported counts once.",
          reviewerCostBasis(yieldEntries),
          faults
            ? "Some review records could not be read, so the figures may be incomplete."
            : "",
          costGap(sections.yieldTotal, partly),
        ]
          .filter(Boolean)
          .join(" "),
        " ",
        el("a", { href: `#${FINDINGS_ANCHOR}` }, "All findings")
      ),
    ],
    new Map(
      [...findingReviewers].map(([issue, keys]) => [issue, keys.map(nameOfKey)])
    )
  );
};
