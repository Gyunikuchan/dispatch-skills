import { sumCost } from "../lib/cost.ts";
import { hasPartialCaptures } from "./domain/cost-coverage.ts";
import { defined } from "./domain/defined.ts";
import { UNRECORDED_NAME } from "./domain/diagnostic-events.ts";
import type { InvocationFacts } from "./domain/diagnostics-facts.ts";
import type { ReportData } from "./domain/diagnostics-model.ts";
import { DASH, formatDuration } from "./domain/format.ts";
import { el } from "./domain/html.ts";
import type { HtmlElement, HtmlNode } from "./domain/html.ts";
import { yieldIdentityOf, yieldRowKey } from "./domain/launch-facts.ts";
import { costPerAcceptedValueOf } from "./domain/report-sections.ts";
import {
  costValueOf,
  costValueText,
  midOrNone,
  numberOf,
  sumCountValues,
} from "./domain/report-values.ts";
import type { CostValue, CountValue } from "./domain/report-values.ts";
import { plural } from "./domain/sanitize.ts";
import { SEVERITIES } from "./domain/severity.ts";
import {
  FINDINGS_ANCHOR,
  KIND_NAMES,
  OTHER_KIND,
  severityWord,
} from "./walkthrough-page.ts";
import {
  bar,
  costText,
  countText,
  figure,
  hidden,
  legendKey,
  markedCost,
  measuredSection,
  segment,
} from "./walkthrough-parts.ts";

// The `Reviews` section of the walkthrough page.

type Sections = ReportData["sections"];

type Entry = Sections["yieldEntries"][number];

type Issue = Sections["distinctIssues"][number];

type Identity = ReturnType<typeof yieldIdentityOf>;

const KINDS_LISTED = 5;

// The least length of a full bar, so that a single issue does not look like a large count.
const SCALE_FLOOR = 5;

const severityParts = (issues: readonly Issue[]) =>
  SEVERITIES.map((severity) => ({
    css: severity.toLowerCase(),
    label: severityWord(severity),
    count: issues.filter((issue) => issue.severity === severity).length,
  }));

type Part = ReturnType<typeof severityParts>[number];

// SECTION: rows

interface Stack {
  parts: readonly Part[];
}

/** The longest bar, no shorter than the scale floor. */
const scaleOf = (rows: readonly Stack[]) =>
  Math.max(
    SCALE_FLOOR,
    ...rows.map(({ parts }) => parts.reduce((n, { count }) => n + count, 0))
  );

/** A bar and its parts in words. */
const stackedBar = (parts: readonly Part[], max: number) => [
  bar(
    "bar",
    parts.flatMap(({ css, count }) => segment(css, count, max))
  ),
  hidden(
    parts
      .flatMap(({ label, count }) =>
        count > 0 ? [`${count} ${label.toLowerCase()}`] : []
      )
      .join(", ")
  ),
];

/** Every row has the same parts in the same order; the legend names those that a row shows, in that order. */
const legendOf = (rows: readonly Stack[]) => {
  const keys = (rows[0]?.parts ?? []).flatMap(({ css, label }, index) =>
    rows.some(({ parts }) => (parts[index]?.count ?? 0) > 0)
      ? [legendKey(css, label)]
      : []
  );

  return keys.length > 0 ? [el("p", { class: "legend" }, ...keys)] : [];
};

/** One bar per row, each as wide as its share of the longest one or of the scale floor. */
const chart = (
  title: string,
  rows: readonly (Stack & { label: string; count: number })[]
) => {
  const max = scaleOf(rows);

  return [
    el("h3", {}, title),
    el(
      "ul",
      {},
      ...rows.map(({ label, parts, count }) =>
        el(
          "li",
          { class: "br" },
          el("b", {}, label),
          ...stackedBar(parts, max),
          el("em", {}, String(count))
        )
      )
    ),
    ...legendOf(rows),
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
      Number(a === OTHER_KIND) - Number(b === OTHER_KIND) ||
      two.length - one.length ||
      a.localeCompare(b)
  );

  const listed = ranked
    .slice(0, KINDS_LISTED)
    .filter(([name]) => name !== OTHER_KIND);

  const rest = ranked.slice(listed.length).flatMap(([, own]) => own);

  return chart(
    "What was raised",
    [
      ...listed,
      ...(rest.length > 0 ? [["Other kinds", rest] as const] : []),
    ].map(([name, own]) => ({
      label: name,
      parts: severityParts(own),
      count: own.length,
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

// SECTION: free and paid versions

const FREE_SUFFIX = /[-:]free$/u;

const isFree = ({ model }: Identity) => FREE_SUFFIX.test(model);

const baseOf = ({ model }: Identity) =>
  model.slice(model.lastIndexOf("/") + 1).replace(FREE_SUFFIX, "");

/** The identity under which a reviewer is listed: a free version is listed under its paid one. */
const joinerOf = (
  identities: readonly Identity[],
  replied: ReadonlySet<string>
) => {
  const paid = identities.filter((row) => !isFree(row));

  return (row: Identity): Identity => {
    if (!isFree(row)) {
      return row;
    }

    // A free launch that never replied may record no effort.
    const anyEffort = row.effort === null && !replied.has(yieldRowKey(row));

    return (
      paid.find(
        (other) =>
          other.kind === row.kind &&
          other.platform === row.platform &&
          (anyEffort || other.effort === row.effort) &&
          baseOf(other) === baseOf(row)
      ) ?? row
    );
  };
};

interface Reviewer {
  row: Identity;
  name: string;
  rounds: number;
  time: CountValue;
  cost: CostValue;
  costPartial: boolean;
  costPerAccepted: ReturnType<typeof costPerAcceptedValueOf>;
  issues: readonly Issue[];
  accepted: number;
  /** The accepted issues that this reviewer alone reported. */
  only: number;
}

/** One reviewer from its entries, and from the distinct issues that name it. */
const reviewerOf = (
  row: Identity,
  name: string,
  entries: readonly Entry[],
  issues: readonly Issue[]
): Reviewer => {
  const key = yieldRowKey(row);
  const own = issues.filter((issue) => issue.reviewers.includes(key));
  const accepted = own.filter((issue) => issue.ruling === "accepted");

  const totalCost = sumCost(
    entries.flatMap(({ units }) => units.flatMap((u) => u.cost ?? []))
  );

  return {
    row,
    name,
    rounds: entries.reduce((n, entry) => n + roundsOf(entry), 0),
    time: sumCountValues(entries.map(({ value }) => value.runtimeMs)),
    cost: costValueOf(totalCost),
    costPartial:
      totalCost.priced &&
      entries.some(({ value }) => value.costPartial || !("low" in value.cost)),
    costPerAccepted: costPerAcceptedValueOf(accepted.length, totalCost),
    issues: own,
    accepted: accepted.length,
    only: accepted.filter((issue) => issue.reviewers.length === 1).length,
  };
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
    ...(rejected > 0
      ? [
          el(
            "span",
            { class: "rej" },
            el("b", {}, String(rejected)),
            " rejected"
          ),
        ]
      : [])
  );

/** One table row per reviewer, with the legend of its bars under the table. */
const reviewerSection = (reviewers: readonly Reviewer[]) => {
  const alone = reviewers.length === 1;
  const differ = new Set(reviewers.map(({ rounds }) => rounds)).size > 1;

  // The platform tells apart only the reviewers whose model and effort are the same.
  const detailsOf = ({ row, rounds }: Reviewer) => {
    const { effort } = row;
    const model = modelOf(row);

    const tied =
      reviewers.filter(
        (other) => modelOf(other.row) === model && other.row.effort === effort
      ).length > 1;

    return [
      ...(effort === null ? [] : [`${effort} effort`]),
      ...(differ ? [plural(rounds, "round")] : []),
      ...(tied ? [platformOf(row)] : []),
    ];
  };

  const rows = reviewers.map((reviewer) => {
    const { issues, accepted, only } = reviewer;

    return {
      reviewer,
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
        {
          css: "nw",
          label: "Not accepted",
          count: issues.length - accepted,
        },
      ],
    };
  });

  const max = scaleOf(rows);

  return [
    el("h3", {}, "Who found it"),
    el(
      "table",
      { class: "rv" },
      el(
        "thead",
        {},
        el(
          "tr",
          {},
          ...["Reviewer", "Issues", "Time", "Cost"].map((heading) =>
            el("th", { scope: "col" }, heading)
          )
        )
      ),
      el(
        "tbody",
        {},
        ...rows.map(({ reviewer, parts }) => {
          const { row, issues, accepted, time, cost, costPerAccepted } =
            reviewer;

          const details = detailsOf(reviewer);

          const rejected = issues.filter(
            (issue) => issue.ruling === "rejected"
          ).length;

          return el(
            "tr",
            {},
            el(
              "th",
              { scope: "row" },
              modelOf(row),
              ...(details.length > 0
                ? [el("small", {}, details.join(" · "))]
                : [])
            ),
            el(
              "td",
              {},
              ...(issues.length > 0
                ? [
                    el(
                      "div",
                      { class: "cell" },
                      ...stackedBar(parts, max),
                      el("em", {}, String(issues.length))
                    ),
                    countsLine(issues, rejected),
                  ]
                : ["Found nothing"])
            ),
            el("td", {}, countText(time, formatDuration)),
            el(
              "td",
              {},
              ...markedCost(cost, reviewer.costPartial),
              ...(accepted > 0 && "low" in costPerAccepted
                ? [
                    el(
                      "small",
                      {},
                      `${costValueText(costPerAccepted)} per accepted`
                    ),
                  ]
                : [])
            )
          );
        })
      )
    ),
    ...legendOf(rows),
  ];
};

// SECTION: section

/** How the raised issues were ruled, as the small line under their number. */
const rulingsOf = ({ distinctIssues: issues, yieldTotal }: Sections) => {
  const { accepted, rejected } = yieldTotal;

  if (issues.length === 0) {
    return "";
  }

  if (accepted === issues.length) {
    return "all accepted";
  }

  const replaced = issues.filter((issue) => issue.replaced).length;
  const open = issues.length - accepted - rejected - replaced;

  return [
    accepted && `${accepted} accepted`,
    rejected && `${rejected} rejected`,
    open && `${open} open or deferred`,
    replaced && `${replaced} replaced by a new review`,
  ]
    .filter(Boolean)
    .join(", ");
};

const figures = (
  sections: Sections,
  partly: boolean,
  solo: number | undefined
): HtmlElement => {
  const { distinctIssues: issues, yieldTotal, rows } = sections;

  // Reviewers of one round run side by side, so the rounds are added, not the launches.
  const inReview = sumCountValues(
    rows.health.map(({ wallMs, lowerBound }) =>
      lowerBound && "value" in wallMs
        ? { state: "lowerBound", value: wallMs.value, unmeasured: 1 }
        : wallMs
    )
  );

  return el(
    "dl",
    { class: "kpi" },
    figure("Issues raised", String(issues.length), false, rulingsOf(sections)),
    ...(solo === undefined
      ? []
      : [
          figure(
            "Found by only one",
            String(solo),
            false,
            yieldTotal.accepted === issues.length
              ? ""
              : `of ${yieldTotal.accepted} accepted`
          ),
        ]),
    figure("Time in review", countText(inReview, formatDuration)),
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

const quotaNote = (names: readonly string[]) => {
  if (names.length === 0) {
    return "";
  }

  const list = new Intl.ListFormat("en").format(names);

  return names.length === 1
    ? `The free version of ${list} ran out of quota, so its paid version took over.`
    : `The free versions of ${list} ran out of quota, so their paid versions took over.`;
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
  const replied = new Set(replying.map(({ row }) => yieldRowKey(row)));

  const join = joinerOf(
    [...yieldEntries.map(({ row }) => row), ...silent],
    replied
  );

  const joinedKeys = new Map(
    yieldEntries.map(({ row }) => [yieldRowKey(row), yieldRowKey(join(row))])
  );

  const joinedKey = (key: string) => joinedKeys.get(key) ?? key;

  const nameOfKey = namesOf(
    [...yieldEntries.map(({ row }) => row), ...silent].map(join)
  );

  const issues = distinctIssues.map((issue) => ({
    ...issue,
    reviewers: [...new Set(issue.reviewers.map(joinedKey))],
  }));

  // The versions join before the filter on replies, so a version without one still adds its time and cost.
  const reviewers = [
    ...Map.groupBy(yieldEntries, ({ row }) => yieldRowKey(join(row))),
  ]
    .flatMap(([key, entries]) =>
      entries.some((entry) => roundsOf(entry) > 0)
        ? [
            reviewerOf(
              join(defined(entries[0]).row),
              nameOfKey(key),
              entries,
              issues
            ),
          ]
        : []
    )
    .toSorted(
      (a, b) =>
        b.accepted - a.accepted ||
        b.only - a.only ||
        a.name.localeCompare(b.name)
    );

  const listed = new Set(reviewers.map(({ row }) => yieldRowKey(row)));

  const silentNames = [
    ...new Set(silent.map((row) => yieldRowKey(join(row)))),
  ].flatMap((key) => (listed.has(key) ? [] : [nameOfKey(key)]));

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

  const exhausted = asked.flatMap((launch) => {
    const version = yieldIdentityOf(launch);
    const paid = join(version);

    return launch.outcome === "quota" &&
      isFree(version) &&
      !isFree(paid) &&
      replied.has(yieldRowKey(paid))
      ? [nameOfKey(yieldRowKey(paid))]
      : [];
  });

  const freeCosts = yieldEntries.some(
    ({ row, value }) => isFree(row) && (midOrNone(value.cost) ?? 0) > 0
  );

  const solo = issues.filter(
    (issue) => issue.ruling === "accepted" && issue.reviewers.length === 1
  ).length;

  const partly = hasPartialCaptures(runs);

  return result(
    [
      figures(sections, partly, reviewers[1] && solo),
      ...(issues.length > 0
        ? kindSection(issues)
        : [el("p", { class: "say" }, "The reviewers raised no issue.")]),
      ...reviewerSection(reviewers),
      ...noReply,
      el(
        "p",
        { class: "meta" },
        [
          issues.some((issue) => issue.reviewers.length > 1)
            ? "An issue that several reviewers reported counts once."
            : "",
          quotaNote([...new Set(exhausted)].toSorted()),
          reviewerCostBasis(yieldEntries),
          freeCosts ? "Free versions are priced as paid ones." : "",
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
      [...findingReviewers].map(([issue, keys]) => [
        issue,
        [...new Set(keys.map((key) => nameOfKey(joinedKey(key))))],
      ])
    )
  );
};
