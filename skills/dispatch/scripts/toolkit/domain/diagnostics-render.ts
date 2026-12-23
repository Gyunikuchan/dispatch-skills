import { formatCost, sumCost } from "../../lib/pricing.ts";
import type { Cost, Pricer } from "../../lib/pricing.ts";
import { MAX_RESPONSE_AGENTS } from "../../lib/usage/rows.ts";
import { defined } from "./defined.ts";
import { measured } from "./diagnostics-gates.ts";
import { num, pct, sum } from "./diagnostics-heuristics.ts";
import {
  appendixPlatformOf,
  cappedText,
  configuredModelOf,
  costNotesOf,
  coverageRow,
  delegateCoverageOf,
  knownSourceNotes,
  omittedAtCap,
  rateNotes,
  timingSlotsOf,
  unique,
  totals,
  hasText,
  printedSourcesOf,
  costsOf,
  responseTableGroups,
  FOLD_ORDER,
  foldTable,
  appendixOutcomeCellOf,
  appendixPhaseOf,
  appendixModelOf,
  reportData,
  reportModel,
} from "./diagnostics-model.ts";
import type {
  copilotRowsOf,
  costDriversOf,
  efficiencyOf,
  UsageSample,
  Totals,
  Unit,
  Fold,
  PrintedFinding,
  Sections,
} from "./diagnostics-model.ts";
import {
  CATEGORIES,
  DASH,
  DIAGNOSTIC_LIMITS,
  formatDuration,
  NA,
  RETRO_REJECTIONS,
} from "./diagnostics-types.ts";
import type {
  PastCapRowValues,
  ReviewChoiceRowValues,
  ReviewYieldRowValues,
  ReviewYieldTotalValues,
  SeverityCounts,
  CountValue,
  CostValue,
  Finding,
  FindingSources,
  RatioValue,
  ReportModel,
  ReviewChurnValues,
  RoleCoverageValues,
  RunFacts,
  Stake,
  SourceRef,
  TextValue,
} from "./diagnostics-types.ts";
import { isArtifactReviewKind } from "./ids.ts";
import { foldDetails } from "./markdown-structure.ts";
import { plural } from "./sanitize.ts";

// Only a `<` that could open a tag, comment, or declaration is escaped, so `<1s` stays readable.
const md = (text: string) => text.replaceAll(/<(?=[A-Za-z/!?])/gu, "&lt;");
const cell = (text: string) => md(text).replaceAll("|", String.raw`\|`);
const row = (cells: readonly string[]) => `| ${cells.map(cell).join(" | ")} |`;

/** A collapsed block followed by one blank line; `foldDetails` adds the blank line before `</details>`, so trailing blanks of `body` are dropped. */
const folded = (summary: string, body: readonly string[]) => {
  const end = body.findLastIndex((line) => line !== "") + 1;

  return [...foldDetails(summary, body.slice(0, end)), ""];
};

const tableHeader = (columns: readonly string[]) => [
  row(columns.map((column) => column.replace(/^:/u, ""))),
  row(columns.map((column) => (column.startsWith(":") ? "---:" : "---"))),
];

const tokenCells = (t: Totals | undefined, prefix = "") =>
  [t?.input, t?.cacheRead, t?.cacheWrite, t?.output].map((n) =>
    n === undefined ? DASH : `${prefix}${num(n)}`
  );

/** The marker line of a bullet list at its cap; no line when the list is whole. */
const capMarkerLines = (prefix: string, omitted: number) =>
  omitted === 0 ? [] : [`${prefix} ${omittedAtCap(omitted)}`];

/** A blank line and the omitted-row note when a folded table kept fewer rows than it holds. */
const foldNote = (kept: number | undefined, total: number, label: string) =>
  kept !== undefined && kept < total
    ? ["", `${total - kept} ${label} omitted.`]
    : [];

const sourceOf = (f: Finding) =>
  f.source === "retro" ? `host retro \`${f.id ?? DASH}\`` : f.source;

export const countText = (count: CountValue, limited = false) => {
  if (count.state === "exact") {
    return `${num(count.value)}${limited ? " (limited)" : ""}`;
  }

  if (count.state === "lowerBound") {
    return `≥${num(count.value)} (${num(count.unmeasured)} unmeasured${limited ? ", limited" : ""})`;
  }

  if (count.state === "unavailable") {
    return DASH;
  }

  return NA;
};

/** The Source line's sources: each cited list, the record kind, and `omitted` unless it is an exact zero. */
const sourcesTextOf = (sources: FindingSources, multiRun: boolean) => {
  if (sources.state === "notRecorded") {
    return "not recorded";
  }

  const cited = (label: string, refs: readonly SourceRef[]) =>
    refs.length === 0
      ? []
      : [
          `${label} ${refs.map((ref) => (multiRun ? `run ${ref.run} ${ref.id}` : ref.id)).join(", ")}`,
        ];

  const parts = [
    ...cited("reviews", sources.reviews),
    ...cited("attempts", sources.attempts),
    ...cited("agents", sources.agents ?? []),
    ...(sources.recordKind === undefined ? [] : [sources.recordKind]),
    ...(sources.omitted.state === "exact" && sources.omitted.value === 0
      ? []
      : [`omitted ${countText(sources.omitted)}`]),
  ];

  return parts.length === 0 ? "none" : parts.join(" · ");
};

/** One side of a tool cell: a lower bound keeps its `≥`, every other state prints as `countText` does. */
const countSide = (count: CountValue) =>
  count.state === "lowerBound" ? `≥${num(count.value)}` : countText(count);

/** The unmeasured counts of a tool cell: one shared count, or `<calls> / <turns>` when the two lower bounds differ. */
const unmeasuredText = (calls: CountValue, turns: CountValue) => {
  const callsUnmeasured =
    calls.state === "lowerBound" ? calls.unmeasured : undefined;

  const turnsUnmeasured =
    turns.state === "lowerBound" ? turns.unmeasured : undefined;

  if (
    callsUnmeasured !== undefined &&
    turnsUnmeasured !== undefined &&
    callsUnmeasured !== turnsUnmeasured
  ) {
    return `${num(callsUnmeasured)} / ${num(turnsUnmeasured)} unmeasured`;
  }

  const shared = callsUnmeasured ?? turnsUnmeasured;

  return shared === undefined ? "" : `${num(shared)} unmeasured`;
};

/** `<calls> (<tool turns>)` with one suffix that states the unmeasured counts, then `limited`. */
export const toolCellOf = (
  calls: CountValue,
  turns: CountValue,
  limited = false
) => {
  if (calls.state === "unavailable" && turns.state === "unavailable") {
    return DASH;
  }

  const flags = [unmeasuredText(calls, turns), limited ? "limited" : ""].filter(
    (flag) => flag !== ""
  );

  return `${countSide(calls)} (${countSide(turns)})${flags.length ? ` (${flags.join(", ")})` : ""}`;
};

/** The printed form of a ratio cell: the rounded percentage, with `(partial)` when an unmeasured unit lies inside it. */
export const ratioText = (ratio: RatioValue) => {
  if (ratio.state === "unavailable") {
    return DASH;
  }

  if (ratio.state === "notApplicable") {
    return NA;
  }

  return `${pct(ratio.value)}${ratio.partial ? " (partial)" : ""}`;
};

const shareBar = (percent: number | typeof NA | null) => {
  if (percent === NA) {
    return NA;
  }

  if (percent === null) {
    return DASH;
  }

  const filled =
    percent >= 1 ? Math.min(10, Math.max(1, Math.round(percent / 10))) : 0;

  return `${"█".repeat(filled)}${"░".repeat(10 - filled)} ${percent}%`;
};

const isShortPhase = (r: Sections["phaseRows"][number]) =>
  !r.pinned &&
  r.outcome === "ok" &&
  r.timing[0] !== undefined &&
  r.timing[0] < 1000;

/** The phases of one run that ended `ok` in under 1 s share one row, which names each; `all phases` and `unattributed phase` are pinned. */
const foldShortPhases = (
  rows: Sections["phaseRows"],
  merge: Sections["mergePhases"]
) =>
  rows.flatMap<Sections["phaseRows"][number]>((r) => {
    if (!isShortPhase(r)) {
      return [r];
    }

    const short = rows.filter((o) => isShortPhase(o) && o.run === r.run);

    if (short.length === 1) {
      return [r];
    }

    return short[0] === r
      ? [
          {
            ...merge(short),
            label: r.label,
            phase: short.map((o) => o.phase).join(", "),
            outcome: "ok",
          },
        ]
      : [];
  });

const costText = (units: readonly { cost?: Cost | undefined }[]) =>
  formatCost(sumCost(costsOf(units)));

const USAGE_SOURCES = [
  "session",
  "stdout",
  "stdout fallback",
  "legacy source unknown",
  "unmeasured",
] as const;

const sourceCountsText = (counts: Readonly<Record<string, number>>) =>
  USAGE_SOURCES.flatMap((source) =>
    (counts[source] ?? 0) > 0 ? [`${num(counts[source])} ${source}`] : []
  );

// The Coverage cell's counts come from the row's `counts` field; notes text stays beside them.
const roleCoverageNotesOf = (
  runs: readonly RunFacts[],
  delegateReasons: readonly string[],
  {
    role,
    gaps,
    counts,
  }: { role?: string; gaps: ReadonlySet<string>; counts: RoleCoverageValues }
) => {
  const notes = [
    ...("state" in counts.sources
      ? []
      : [...sourceCountsText(counts.sources), ...delegateReasons]),
    ...(role === "delegate" ? [] : [...gaps]),
  ];

  if (counts.unpricedUnits > 0) {
    notes.push(`${plural(counts.unpricedUnits, "observed unit")} unpriced`);
  }

  if (counts.usageGroups.state === "exact" && counts.usageGroups.value > 0) {
    notes.unshift(`${num(counts.usageGroups.value)} usage groups`);
  }

  if (role === "host") {
    const unavailable = [
      ...new Set(
        runs.flatMap((run) =>
          (run.hostUsages ?? []).flatMap((host) => host.unavailable ?? [])
        )
      ),
    ].toSorted();

    notes.push(...unavailable);
  }

  return notes;
};

const captureSpanText = (span: CountValue) =>
  span.state === "exact" || span.state === "lowerBound"
    ? `${span.state === "lowerBound" ? "≥" : ""}${formatDuration(span.value)}`
    : DASH;

const liftedRateNote = (units: readonly Unit[]) => {
  const days = [
    ...new Set(
      units.flatMap((u) => {
        const b = u.cost?.rateBasis;

        return b && b.origin === "shipped" && b.match === "generic"
          ? [b.effectiveDay ?? "base fallback"]
          : [];
      })
    ),
  ].toSorted();

  const label = days.length > 4 ? `${days.length} days` : days.join(", ");

  return days.length > 0
    ? `Rate note: shipped generic rate (${label}).`
    : undefined;
};

const shareText = (share: number | typeof NA | null) =>
  typeof share === "number" ? `${share}%` : (share ?? DASH);

const listText = (values: readonly string[]) => values.join(", ") || NA;

const rebuildCellOf = (
  rebuilds: NonNullable<
    ReturnType<typeof costDriversOf>
  >["display"][number]["rebuilds"]
) => {
  if (rebuilds === undefined) {
    return DASH;
  }

  return rebuilds.count === 0
    ? "0"
    : `${formatCost(rebuilds.cost)} · ${num(rebuilds.count)} · ${formatDuration(rebuilds.longestWaitMs)}`;
};

/** Ranked `## Cost drivers` section: every driver of up to 10, else the rows to 80% cumulative share (5 to 12) and one remainder row with its cost per tier. */
const costDriverLines = (
  drivers: ReturnType<typeof costDriversOf>,
  units: readonly Unit[]
) => {
  if (!drivers) {
    return ["## Cost drivers", "", "No priced cost or tokens.", ""];
  }

  const note = liftedRateNote(units);
  const { more } = drivers;

  return [
    "## Cost drivers",
    "",
    ...tableHeader([
      "Agent",
      "Dispatch role",
      "Tier",
      "Platform",
      "Model and effort",
      "Stages",
      ":Cost",
      "Share",
      ":Cumulative",
      ":Uncached input",
      ":Cache write",
      ":Cache read",
      ":Output",
      ":Cache rebuilds",
      "Source and rate notes",
    ]),
    ...drivers.display.map((g, idx) =>
      row([
        g.agent,
        listText(g.dispatchRoles),
        listText(g.tiers),
        g.platform,
        listText(
          g.models.map(
            (m) =>
              `${configuredModelOf(m.model, m.configured, m.advisor)} ${m.effort}${g.models.length > 1 ? ` ${shareText(m.share)}` : ""}`
          )
        ),
        listText(g.stages.map((s) => `${s.stage} ${shareText(s.share)}`)),
        formatCost(g.cost),
        shareBar(drivers.shares[idx] ?? null),
        shareText(drivers.cumulative[idx] ?? null),
        ...(["input", "cacheWrite", "cacheRead", "output"] as const).map(
          (key) => {
            const part = g.cost.parts?.[key];

            return part ? costValueText(part) : DASH;
          }
        ),
        rebuildCellOf(g.rebuilds),
        [
          // NOTE: the remainder row is the last row; it names its cost per tier.
          ...(more !== undefined && idx === drivers.display.length - 1
            ? more.byTier.map((t) => `${t.tier} ${formatCost(t.cost)}`)
            : []),
          ...knownSourceNotes(g.units),
          ...rateNotes(g.units),
        ].join(", ") || "none",
      ])
    ),
    "",
    "Cache rebuilds: cost (write price minus read price) · count · longest wait, for calls that wrote again prompt content cached on the agent's previous call.",
    ...(note === undefined || note === "" ? [] : ["", note]),
    "",
  ];
};

const observedNumber = (n: number | null) => (n === null ? DASH : num(n));

const perTurnText = (value: number | null) =>
  value === null ? DASH : value.toFixed(2);

const responseCells = (
  entry: ReturnType<typeof responseTableGroups>[number]
) => [
  countText(entry.observed),
  entry.coverage === "unknown" ? "unavailable" : entry.coverage,
  observedNumber(entry.matchedObserved),
  observedNumber(entry.matchedUncachedInput),
  perTurnText(entry.newInputPerResponse),
  toolCellOf(entry.toolCalls, entry.toolTurns),
];

const sampleCells = (samples: UsageSample[]) => {
  const t = totals(samples);

  return [
    ...tokenCells(t),
    t?.reasoning === undefined ? DASH : num(t.reasoning),
  ];
};

/** The `<n> failed · <duration>` pair; empty when no attempt failed. */
const failedText = (recovery: ReturnType<typeof efficiencyOf>["recovery"]) => {
  const { failedAttempts, failedDriverMs } = recovery;

  return (failedAttempts.state === "exact" ||
    failedAttempts.state === "lowerBound") &&
    failedAttempts.value > 0
    ? ` · ${countText(failedAttempts)} failed · ${captureSpanText(failedDriverMs)}`
    : "";
};

export const costValueText = (cost: CostValue) =>
  "low" in cost
    ? formatCost({
        low: cost.low,
        high: cost.high,
        priced: true,
        reasons: new Set(),
      })
    : DASH;

/** The review-churn text shared by the Summary and the recovery block; empty with no churn round. */
const churnText = (churn: ReviewChurnValues) =>
  churn.rounds === 0
    ? ""
    : `${plural(churn.rounds, "round")} · ${costValueText(churn.cost)}${churn.partial ? " (partial)" : ""} · share ${ratioText(churn.share)}`;

const churnLines = (churn: ReviewChurnValues) =>
  churn.rounds === 0 && churn.unattributedReviewLaunches === 0
    ? []
    : [
        `- Review churn: ${churnText(churn) || "no churn round"}${churn.unattributedReviewLaunches > 0 ? ` · ${plural(churn.unattributedReviewLaunches, "unattributed review launch")}` : ""}`,
      ];

const labelled = (label: string, value: TextValue) =>
  value.state === "value" ? [`${label}: ${value.value}`] : [];

/** The critical cell of a measured slot; a lower bound names that the slot is the latest of the measured ones only. */
const criticalMarkOf = (slot: { critical: boolean; lowerBound: boolean }) => {
  if (!slot.critical) {
    return DASH;
  }

  return slot.lowerBound ? "✓ (lower bound)" : "✓";
};

const roundTimingLines = (
  rounds: NonNullable<RunFacts["roundTiming"]>,
  limit: number | undefined
) => {
  const kept = rounds.slice(0, limit ?? rounds.length);

  const lines = [
    "### Review round timing",
    "",
    ...tableHeader([
      "Review",
      ":Round",
      "Slot",
      ":Start",
      ":Wall",
      ":Slack",
      "Critical path",
    ]),
  ];

  for (const round of kept) {
    for (const slot of timingSlotsOf(round)) {
      lines.push(
        row([
          round.review,
          String(round.round),
          slot.slot,
          formatDuration(slot.startOffsetMs),
          formatDuration(slot.wallMs),
          formatDuration(slot.slackMs),
          slot.unmeasured ?? criticalMarkOf(slot),
        ])
      );
    }
  }

  if (kept.length < rounds.length) {
    lines.push(
      "",
      `${rounds.length - kept.length} review timing rounds omitted`
    );
  }

  lines.push("");

  return lines;
};

/** A yield cost cell: the priced range with its `partial` suffix, `—` when unavailable, `n/a` when not applicable. */
export const yieldCostText = (
  value: ReviewYieldRowValues["cost"],
  partial: boolean
) => {
  if ("low" in value) {
    return `${formatCost({ low: value.low, high: value.high, priced: true, reasons: new Set() })}${partial ? " partial" : ""}`;
  }

  return value.state === "unavailable" ? DASH : NA;
};

/** The `Cost / accepted` cell: `0 accepted` for a row with no accepted finding, else the cost cell's form of the value. */
export const costPerAcceptedText = (
  yieldValue: Pick<
    ReviewYieldRowValues,
    "accepted" | "costPartial" | "costPerAccepted"
  >
) =>
  yieldValue.accepted === 0 &&
  "state" in yieldValue.costPerAccepted &&
  yieldValue.costPerAccepted.state === "notApplicable"
    ? "0 accepted"
    : yieldCostText(yieldValue.costPerAccepted, yieldValue.costPartial);

/** A round's wall-span cell; `(lower bound)` marks a span that excludes an unmeasured slot. */
const spanTextOf = (wallMs: CountValue, lowerBound: boolean) =>
  wallMs.state === "exact"
    ? `${formatDuration(wallMs.value)}${lowerBound ? " (lower bound)" : ""}`
    : DASH;

const TIMING_COLS = ["Wall", "Driver", "Host", "User wait"] as const;

const tokenColumns = [
  ":Uncached input",
  ":Cache read",
  ":Cache write",
  ":Output",
  ":Reasoning",
  "Coverage",
  "Cost notes",
  ":Cost",
];

const responseColumns = [
  "Event basis",
  ":Observed turns",
  "Coverage",
  ":Matched turns",
  ":Matched uncached input",
  ":New input / turn",
  ":Tool calls (tool turns)",
];

/** A yield runtime cell: the summed span, `≥` when a launch has no span, `—` when none has, `n/a` on a tool row. */
const runtimeText = (value: CountValue) => {
  if (value.state === "exact") {
    return formatDuration(value.value);
  }

  if (value.state === "lowerBound") {
    return `≥${formatDuration(value.value)}`;
  }

  return value.state === "unavailable" ? DASH : NA;
};

const raisedText = ({ MUST, SHOULD, CONSIDER }: SeverityCounts) =>
  `${MUST + SHOULD + CONSIDER} (${MUST}/${SHOULD}/${CONSIDER})`;

const yieldLineOf = ({
  units,
  totalCost,
  value,
}: Sections["yieldEntries"][number]) => {
  const models = [
    ...new Set(
      units
        .filter(
          (u) => u.usage !== undefined && u.model !== DASH && !u.configured
        )
        .map((u) => u.model)
    ),
  ];

  const costNotes =
    [
      ...totalCost.reasons,
      ...rateNotes(units),
      ...knownSourceNotes(units),
      ...(models.length && models.some((m) => m !== value.model)
        ? [`reported: ${models.join(", ")}`]
        : []),
    ].join(", ") || "none";

  return row([
    value.platform,
    value.model,
    value.effort,
    "value" in value.rounds ? String(value.rounds.value) : NA,
    "state" in value.raised ? NA : raisedText(value.raised),
    String(value.unique),
    String(value.exclusive),
    String(value.shared),
    String(value.accepted),
    String(value.rejected),
    runtimeText(value.runtimeMs),
    yieldCostText(value.cost, value.costPartial),
    costPerAcceptedText(value),
    costNotes,
  ]);
};

/** The Total row sums Raised and counts each distinct issue once; its Rounds, Exclusive, Shared, Runtime and cost cells have no total. */
const yieldTotalLineOf = (total: ReviewYieldTotalValues) =>
  row([
    "Total",
    DASH,
    DASH,
    DASH,
    raisedText(total.raised),
    String(total.unique),
    DASH,
    DASH,
    String(total.accepted),
    String(total.rejected),
    DASH,
    DASH,
    DASH,
    total.unresolvedDuplicates > 0
      ? plural(total.unresolvedDuplicates, "unresolved duplicate")
      : "none",
  ]);

/** The sections below the Summary, formatted from `sectionsOf` per fold. */
// oxlint-disable-next-line eslint/complexity -- section text branches per run count, fault presence, and fold state.
const sectionText = (
  runs: readonly RunFacts[],
  efficiency: ReturnType<typeof efficiencyOf>,
  s: Sections,
  metadataLines: readonly string[]
) => {
  const singleRun = runs.length === 1;

  const notes = runs.flatMap((run, index) =>
    run.fault
      ? [
          `- Run ${index + 1} fault: \`${run.fault.cls}\`${run.fault.effectId === undefined || run.fault.effectId === "" ? "" : ` in \`${run.fault.effectId}\``}; ${run.fault.waitBy === "user" ? "user" : "host"} wait ${formatDuration(run.fault.hostWaitMs)}; driver ${formatDuration(run.fault.driverMs)}.`,
        ]
      : []
  );

  const showTiming = TIMING_COLS.map((_, idx) =>
    s.phaseRows.some((r) => r.timing[idx] !== undefined)
  );

  const yieldLines = s.yieldEntries.map(yieldLineOf);

  const pastCapLineOf = (line: PastCapRowValues) =>
    `- Rounds past cap: ${singleRun ? "" : `run ${line.run} `}${line.review} (cap ${line.cap}): ${cappedText({ kept: line.rounds.map((r) => `R${r.round} ${r.cause}`), omitted: line.omittedEntries })}`;

  const choiceLineOf = (choice: ReviewChoiceRowValues) => {
    const label = `${singleRun ? "" : `run ${choice.run} `}${choice.review}`;

    return choice.kind === "fix"
      ? `- Fix choices: ${label}: ${choice.proposed} proposed, ${choice.alternative} alternative`
      : `- Step-backs: ${label}: ${cappedText({ kept: choice.steps.map((st) => `R${st.round} ${st.outcome}`), omitted: choice.omittedEntries })}`;
  };

  const choiceBullets = [
    ...s.choiceLines.flatMap((line) =>
      s.keptChoices.has(line) ? [choiceLineOf(line.row)] : []
    ),
    ...capMarkerLines("- Fix choices:", s.omitted.fixChoiceLines),
    ...capMarkerLines("- Step-backs:", s.omitted.stepBackLines),
  ];

  const healthRows = s.roundRows.map((v) =>
    row([
      ...(singleRun ? [] : [String(v.run)]),
      v.review,
      `${v.round}/${v.totalRounds}`,
      spanTextOf(v.wallMs, v.lowerBound),
      countText(v.hostTurns),
      countText(v.reviewerTurns),
      countText(v.accepted),
      countText(v.rejected),
      countText(v.recurring),
    ])
  );

  const reviewHealth = (fold: Fold) => {
    if (!s.hasReviewHealth) {
      return [];
    }

    const out: string[] = ["## Review health", ""];

    if (s.roundRows.length) {
      const { reviewHeader } = s;
      out.push(
        `- ${plural(reviewHeader.reviews, "review")} · ${plural(reviewHeader.rounds, "round")} · Host turns ${countText(reviewHeader.hostTurns)} · Reviewer turns ${countText(reviewHeader.reviewerTurns)}`,
        ...s.pastCapCut.kept.map(pastCapLineOf),
        ...capMarkerLines("- Rounds past cap:", s.pastCapCut.omitted),
        ...choiceBullets,
        "",
        ...tableHeader([
          ...(singleRun ? [] : ["Run"]),
          "Review",
          ":Round",
          ":Wall span",
          ":Host turns",
          ":Reviewer turns",
          ":Accepted",
          ":Rejected",
          ":Recurring",
        ]),
        ...healthRows.slice(0, fold.health),
        ...foldNote(fold.health, healthRows.length, "review round rows"),
        ""
      );
    }

    if (!s.roundRows.length && choiceBullets.length) {
      out.push(...choiceBullets, "");
    }

    if (yieldLines.length) {
      out.push(
        "### Responder yield",
        "",
        "Raised: every finding in the row's own replies, across all rounds and generations, at the severity that reviewer gave; repeats, duplicates, shared and rejected findings all count. Rounds: review rounds in which the row gave a completed reply. Unique: distinct issues the row raised; Unique = Exclusive + Shared. Exclusive: unique issues that no other row raised. Shared: unique issues that another row also raised. Accepted and Rejected: unique issues that the orchestrator accepted or rejected.",
        "",
        ...tableHeader([
          "Platform",
          "Model",
          "Effort",
          ":Rounds",
          "Raised (M/S/C)",
          ":Unique",
          ":Exclusive",
          ":Shared",
          ":Accepted",
          ":Rejected",
          ":Runtime",
          ":Cost",
          ":Cost / accepted",
          "Notes",
        ]),
        ...yieldLines.slice(0, fold.yield),
        yieldTotalLineOf(s.yieldTotal),
        ...foldNote(fold.yield, yieldLines.length, "yield rows"),
        ""
      );
    }

    return out;
  };

  const groundingLines = () => {
    if (!s.groundingCut.kept.length) {
      return [];
    }

    return [
      "### Grounding",
      "",
      ...tableHeader([
        ...(singleRun ? [] : ["Run"]),
        "Phase",
        "Evidence",
        "Assessment",
        "Proposed change",
      ]),
      ...s.groundingCut.kept.map((g) =>
        row([
          ...(singleRun ? [] : [String(g.run)]),
          g.id.slice("grounding-".length),
          g.evidence,
          g.impact,
          g.proposedFix,
        ])
      ),
      ...(s.groundingCut.omitted === 0
        ? []
        : ["", omittedAtCap(s.groundingCut.omitted)]),
      "",
    ];
  };

  const tier2Cost = (fold: Fold) =>
    folded("Cost & token breakdown (platform, stage, model, and metadata)", [
      ...metadataLines,
      "",
      "### Tokens by platform",
      "",
      ...tableHeader(["Platform", ...tokenColumns]),
      ...(s.platformRows.length
        ? foldTable(s.platformRows, fold.platform, s.mergePlatforms).map((r) =>
            row([
              r.platform,
              ...sampleCells(r.samples),
              [...r.segments, ...knownSourceNotes(r.units)].join(" · ") || DASH,
              [...r.costNotes, ...rateNotes(r.units)].join(", ") || DASH,
              costText(r.units),
            ])
          )
        : [row(new Array<string>(9).fill(DASH))]),
      "",
      "### Tokens by stage",
      "",
      "Host/subagent stages are time-derived; delegates recorded.",
      "",
      ...tableHeader([
        "Stage",
        "Platform",
        "Role",
        "Model",
        "Effort",
        ...tokenColumns,
      ]),
      ...(s.tokenRows.length
        ? foldTable(s.tokenRows, fold.stage, s.mergeStages).map((entry) =>
            row([
              entry.stage,
              entry.platform,
              entry.role,
              configuredModelOf(entry.model, entry.configured, entry.advisor),
              entry.effort,
              ...sampleCells(entry.samples),
              coverageRow(entry),
              costNotesOf(entry).join(", ") || DASH,
              costText(entry.units),
            ])
          )
        : [row(new Array<string>(13).fill(DASH))]),
    ]);

  const tier2Efficiency = (fold: Fold) => {
    const { recovery } = efficiency;
    const kept = s.responseAgentRows.slice(0, fold.responses);
    const showRecovery = fold.responses === undefined || fold.responses > 0;

    return folded("Turn & context efficiency (by stage, role, and agent)", [
      ...(showRecovery
        ? [
            `- CLI recovery: ${recovery.coverage}${failedText(recovery)}`,
            ...Object.entries(recovery.byCause).map(
              ([cause, { count, cost }]) =>
                `  - ${cause} · ${count} launches · ${cost ? formatCost({ ...cost, priced: true, reasons: new Set() }) + (cost.partial ? " (partial)" : "") : DASH} · driver ${captureSpanText(defined(recovery.causeDriverMs[cause]))}`
            ),
            ...churnLines(recovery.reviewChurn),
            "",
          ]
        : []),
      "### Context efficiency by stage and role",
      "",
      ...tableHeader(["Stage", "Role", ...responseColumns]),
      ...responseTableGroups(efficiency.responses, false).map((entry) =>
        row([entry.stage, entry.role, entry.basis, ...responseCells(entry)])
      ),
      "",
      "### Turns & context efficiency by agent",
      "",
      ...tableHeader([
        "Stage",
        "Role",
        "Agent",
        "Dispatch role",
        "Model",
        ":Cost",
        ...responseColumns,
        ":Tokens (all classes)",
        ":Cache hit",
        ":LLM turns",
      ]),
      ...kept.map((entry) =>
        row([
          entry.stage,
          entry.role,
          entry.agent ?? DASH,
          entry.dispatchRole,
          entry.model.state === "value" ? entry.model.value : DASH,
          formatCost(entry.cost),
          entry.basis,
          ...responseCells(entry),
          countText(entry.tokens),
          ratioText(entry.cacheHit),
          countText(entry.llmTurns),
        ])
      ),
      ...(kept.length < s.responseAgentRows.length
        ? [
            "",
            `${s.responseAgentRows.length - kept.length} response detail rows omitted. Stage totals include them.`,
          ]
        : []),
      "",
      `Agents with no label: ${countText(efficiency.agents.noLabel)}.`,
    ]);
  };

  const tier2Execution = (fold: Fold) => {
    const { timing, workload } = s;

    const out: string[] = [
      "### Phases",
      "",
      "Delegate and toolkit phases only: coverage and cost cover the delegates of each recorded phase. Host and subagent spend is in Spend & Turns by Stage.",
      "",
      ...tableHeader([
        ...(singleRun ? [] : ["Run"]),
        "Phase",
        "Outcome",
        ...TIMING_COLS.flatMap((column, index) =>
          showTiming[index] === true ? [`:${column}`] : []
        ),
        ":Launches",
        ":Coverage",
        ":Cost",
      ]),
      ...foldShortPhases(
        foldTable(s.phaseRows, fold.phase, s.mergePhases, (r) => r.pinned),
        s.mergePhases
      ).map((r) =>
        row([
          ...(singleRun ? [] : [r.label]),
          r.phase,
          r.outcome ?? DASH,
          ...r.timing
            .filter((_, idx) => showTiming[idx] === true)
            .map(formatDuration),
          String(r.items.length),
          delegateCoverageOf(r.items),
          costText(r.units),
        ])
      ),
      ...(notes.length ? ["", ...notes] : []),
      "",
    ];

    if (timing.length) {
      out.push(...roundTimingLines(timing, fold.timing));
    }

    if (workload.length) {
      const storageFailed =
        sum(runs.map((run) => run.collection?.storageFailed)) ?? 0;

      const eligible = workload.filter((round) =>
        isArtifactReviewKind(round.kind)
      );

      const over = eligible.filter(
        (round) => (round.calls?.total ?? 0) > 10 || (round.hostTurns ?? 0) > 25
      );

      let overText = "";

      if (fold.workload === undefined) {
        overText = over
          .map((round) => `${round.review} round ${round.round}`)
          .join(", ");
      } else if (over.length > 0) {
        overText = plural(over.length, "round");
      }

      out.push(
        "### Review round workload",
        "",
        ...tableHeader(["Review", ":Round", "Toolkit calls", ":Host tokens"]),
        ...workload
          .slice(0, fold.workload)
          .map((round) =>
            row([
              round.review,
              String(round.round),
              round.calls
                ? `${num(round.calls.total)}${round.calls.phases.length ? `: ${round.calls.phases.map((p) => `${p.key} ${num(p.count)}`).join(" · ")}` : ""}`
                : DASH,
              round.calls && round.hostTokens !== undefined
                ? num(round.hostTokens)
                : DASH,
            ])
          ),
        "",
        "Observed toolkit calls only (`report`, `diagnostics`, and outside-window work excluded).",
        ...(fold.workload !== undefined && fold.workload < workload.length
          ? [`${workload.length - fold.workload} workload rows omitted.`]
          : []),
        ...(eligible.length
          ? [
              `Advisory budget (lightweight fix review): <=10 toolkit calls, <=25 host turns; over: ${
                overText === "" ? "none" : overText
              }`,
            ]
          : []),
        ...(storageFailed
          ? [
              `${plural(storageFailed, "capture storage failure")}: calls from failed updates may be missing from the counts above.`,
            ]
          : []),
        ""
      );
    }

    return folded(
      "Execution & review detail (phases, per-slot timing, and workload)",
      out
    );
  };

  return {
    reviewHealth,
    groundingLines,
    tier2Cost,
    tier2Efficiency,
    tier2Execution,
  };
};

// oxlint-disable-next-line eslint/complexity -- appendix branches per invocation usage, reasoning presence, and provenance snapshot.
const appendix = (runs: readonly RunFacts[]) => {
  const singleRun = runs.length === 1;

  const configured = runs.some((run) =>
    run.invocations.some((i) => hasText(i.configuredEffort))
  );

  const lines = [
    ...tableHeader([
      ...(singleRun ? [] : ["Run"]),
      "Phase",
      "Attempt id",
      "Platform",
      "Model",
      "Effort",
      ...(configured ? ["Configured effort"] : []),
      ":Duration",
      ":Input",
      ":Cache read",
      ":Cache write",
      ":Output",
      ":Reasoning",
      ":Total",
      "Outcome",
    ]),
  ];

  for (const [index, run] of runs.entries()) {
    for (const [attemptIndex, i] of run.invocations.entries()) {
      const launched = measured(i);

      const usage = launched
        ? totals([
            {
              usage: launched,
              reasoningInOutput: i.usage?.reasoningInOutput,
            },
          ])
        : undefined;

      const apart = usage
        ? usage.all -
          usage.input -
          (usage.cacheRead ?? 0) -
          (usage.cacheWrite ?? 0) -
          usage.output
        : 0;

      let reasoningCell = DASH;

      if (usage?.reasoning !== undefined) {
        reasoningCell =
          apart > 0 ? num(apart) : `${num(usage.reasoning)} (in output)`;
      }

      lines.push(
        row([
          ...(singleRun ? [] : [String(index + 1)]),
          appendixPhaseOf(run, i),
          String(attemptIndex + 1),
          appendixPlatformOf(i),
          appendixModelOf(i),
          i.surface === "native" && hasText(i.effort)
            ? `${i.effort} (configured)`
            : (i.effort ?? DASH),
          ...(configured ? [i.configuredEffort ?? DASH] : []),
          formatDuration(i.durationMs),
          ...tokenCells(usage),
          reasoningCell,
          usage ? num(usage.all) : DASH,
          appendixOutcomeCellOf(i),
        ])
      );
    }
  }

  lines.push("");

  for (const [index, run] of runs.entries()) {
    lines.push(
      `Run ${index + 1}: ${run.verb ?? DASH} · ${run.level ?? DASH} · pins ${run.pins ?? DASH} · ${run.outcome ?? DASH}.`,
      ""
    );

    for (const snapshot of run.provenance ?? [
      { version: run.version, build: run.build, config: run.config },
    ]) {
      if (
        !hasText(snapshot.version) &&
        !hasText(snapshot.build) &&
        snapshot.config === undefined
      ) {
        lines.push(
          "Provenance: unknown historical implementation and configuration.",
          ""
        );
      }

      lines.push(
        `Provenance: dispatch ${snapshot.version ?? DASH} · build ${snapshot.build ?? DASH}.`,
        ""
      );

      if (snapshot.config && Object.keys(snapshot.config).length) {
        lines.push(
          "```json",
          JSON.stringify(snapshot.config, null, 2),
          "```",
          ""
        );
      }
    }
  }

  return folded("Invocations, provenance, and configuration", lines);
};

const recoveryCount = (n: number | undefined) =>
  n === undefined ? "uncollected" : num(n);

const recoveryLines = (runs: readonly RunFacts[]) => {
  const selections = runs
    .flatMap((run) => run.recoverySelections ?? [])
    .toSorted(
      (a, b) =>
        a.round - b.round ||
        a.generation - b.generation ||
        a.ref.localeCompare(b.ref)
    );

  if (!selections.length) {
    return [];
  }

  const executions = runs.flatMap((run) => run.recoveryExecutions ?? []);

  const lines = selections.slice(0, 5).map(({ ref, round, generation }) => {
    const observed = executions.filter((execution) => execution.ref === ref);

    const details = observed
      .slice(0, 3)
      .map(
        ({ reused, launched, unresolved }) =>
          `reused ${recoveryCount(reused)}, launched ${recoveryCount(launched)}, unresolved ${recoveryCount(unresolved)}`
      )
      .join(" · ");

    return `  - Code integration R${round} g${generation} (${ref}) · ${details || "Execution uncollected"}${observed.length > 3 ? ` · ${observed.length - 3} more calls` : ""}`;
  });

  if (selections.length > 5) {
    lines.push(`  - ${selections.length - 5} more selections`);
  }

  return ["- Explicit review recovery (logical slots per call)", ...lines];
};

const fitsReport = (text: string, limit: number) =>
  Buffer.byteLength(text) <= limit;

// NOTE: The byte cut keeps 256 bytes for its closing line, so a smaller limit cannot hold a cut report.
const MIN_REPORT_BYTES = 4096;

/** One aggregate line across runs; the stage table carries the verification tokens and cost. */
const verificationLine = (runs: readonly RunFacts[]) => {
  const parts = runs.flatMap((run) =>
    run.verification ? [run.verification] : []
  );

  if (!parts.length) {
    return [];
  }

  const total = (pick: (part: (typeof parts)[number]) => number) =>
    parts.reduce((n, part) => n + pick(part), 0);

  const untimed = total((part) => part.untimed ?? 0);

  return [
    `- Verification: ${plural(
      total((part) => part.cycles),
      "cycle"
    )} · ${formatDuration(total((part) => part.durationMs))} · ${plural(
      total((part) => part.verifiers),
      "report"
    )} returned${untimed ? ` (${untimed} without a recorded start)` : ""}`,
    "",
  ];
};

const stakeText = (stake: Stake) =>
  "ms" in stake ? formatDuration(stake.ms) : costValueText(stake);

const CAUSE_TEXTS = [
  ["Evidence", (f: Finding) => f.evidence],
  ["Impact", (f: Finding) => f.impact],
  ["Proposed fix (unverified)", (f: Finding) => f.proposedFix],
] as const;

/** The block of one printed finding: its stake, the texts all causes share, then each cause's source and own texts. */
const findingDetailLines = (
  { category, stake, causes }: PrintedFinding,
  number: number,
  sourceLine: (f: Finding) => string
) => {
  const [first] = causes;

  const shared =
    causes.length > 1
      ? CAUSE_TEXTS.filter(([, textOf]) =>
          causes.every((f) => textOf(f) === textOf(first))
        )
      : [];

  const lineOf = (f: Finding, [label, textOf]: (typeof CAUSE_TEXTS)[number]) =>
    `- ${label}: ${md(textOf(f))}`;

  return [
    `### ${number}. ${CATEGORIES[category]} · \`${first.component}\``,
    "",
    `- At stake: ${stakeText(stake)}`,
    ...shared.map((text) => lineOf(first, text)),
    ...causes.flatMap((f) => [
      sourceLine(f),
      ...CAUSE_TEXTS.flatMap((text) =>
        shared.includes(text) ? [] : [lineOf(f, text)]
      ),
    ]),
    "",
  ];
};

/** Renders the session report from every run's facts; compaction drops the Appendix, then lower-ranked findings, then folds Tier-2 details before Tier-1 yield. */
// oxlint-disable-next-line eslint/complexity -- report assembly branches per host/provenance presence and compaction tier.
export const renderDiagnostics = (
  input: readonly RunFacts[],
  pricer?: Pricer,
  reportBytes: number = DIAGNOSTIC_LIMITS.reportBytes
) => {
  if (reportBytes < MIN_REPORT_BYTES) {
    throw new RangeError(`reportBytes must be at least ${MIN_REPORT_BYTES}`);
  }

  const fits = (text: string) => fitsReport(text, reportBytes);
  const data = reportData(input, pricer);
  const { runs, retro, findings, cover, summaryValues } = data;
  const { total, rateBasis } = cover;
  const { recovery } = data.efficiency;
  const collected = retro.filter((r) => r !== undefined);

  const retroRejections = RETRO_REJECTIONS.flatMap((reason) => {
    const count = sum(collected.map((r) => r.rejectedBy[reason])) ?? 0;

    return count > 0 ? [`${reason} ${count}`] : [];
  });

  const {
    hostsText,
    osText,
    collectionPartial,
    collectionState,
    collectionCounts,
    retroStates,
    warnings,
  } = data;

  const hasHostRows = runs.some((run) =>
    (run.hostUsages ?? []).some((host) => host.rows.length > 0)
  );

  const metadataLines = [
    `- Build: ${unique(runs.flatMap((run) => (run.provenance ?? [{ version: run.version, build: run.build }]).map((p) => `dispatch ${p.version ?? DASH} · build ${p.build ?? DASH}`)))}`,
    `- Host: ${hostsText} · OS: ${osText}`,
    ...(pricer
      ? [
          `- Rate basis: table ${rateBasis.tableAsOf} · UTC day ${data.dayText ?? DASH} · ${rateBasis.originCounts.shipped} shipped, ${rateBasis.originCounts.override} override · ${rateBasis.matchCounts.qualified} qualified, ${rateBasis.matchCounts.wildcard} wildcard, ${rateBasis.matchCounts.generic} generic`,
        ]
      : []),
    ...(runs.some((run) => run.timingScope === "tool-calls")
      ? [
          `- Timing scope: summed tool-call durations (overlap possible); host reasoning, user wait, ${hasHostRows ? "native/writer timing" : "native/writer usage"}, pre-enablement work unavailable.`,
        ]
      : []),
    hasHostRows
      ? "- Full conversation totals: host/subagent rows cover recorded host sessions in their windows; full collection and storage loss are unobservable."
      : "- Full conversation totals unavailable: CLI launches only; full collection and storage loss are unobservable.",
    `- Host retro: ${retroStates} · ${sum(collected.map((r) => r.values.length)) ?? 0} accepted · ${sum(collected.map((r) => r.rejected)) ?? 0} rejected${retroRejections.length ? ` (${retroRejections.join(", ")})` : ""}`,
    `- Collection health: ${collectionState} · ${collectionCounts}`,
  ];

  let toolkitCallsText = `Captured toolkit calls ${DASH}`;

  if (data.allHaveCollection) {
    toolkitCallsText = `Captured toolkit calls ${countText(summaryValues.toolkitCalls)}${collectionPartial ? " (partial)" : ""} (excl. report/diagnostics)`;
  } else if (data.workloadCalls.length > 0) {
    toolkitCallsText = `Review-window toolkit calls ${countText(summaryValues.toolkitCalls)} (excl. report/diagnostics)`;
  }

  const wasteCostText = recovery.wasteCost
    ? `${formatCost({ ...recovery.wasteCost, priced: true, reasons: new Set() })}${recovery.wasteCost.partial ? " (partial)" : ""}`
    : DASH;

  const noShareText = data.zeroWasteShare ? NA : DASH;

  const wasteShareText =
    recovery.wasteShare === null
      ? noShareText
      : `${pct(recovery.wasteShare)}${recovery.wastePartial ? " (partial)" : ""}`;

  // The columns after the first of the Role, Tier and Stage tables.
  const spendColumns = [
    "Share",
    ":Cost",
    ":Tokens (all classes)",
    ":Cache hit",
    ":User turns",
    ":LLM turns",
    ":Tool calls (tool turns)",
    "Coverage",
  ];

  const spendRow = (
    label: string,
    share: Parameters<typeof shareBar>[0],
    g:
      | (typeof data.roleGroups)[number]
      | (typeof data.tierGroups)[number]
      | (typeof data.stageGroups)[number],
    coverage: string,
    limited?: boolean
  ) =>
    row([
      label,
      shareBar(share),
      formatCost(g.cost),
      g.hasUsage ? num(g.tokens) : DASH,
      ratioText(g.cacheHit),
      countText(g.userTurns),
      countText(g.llmTurns, limited),
      toolCellOf(g.toolCalls, g.toolTurns, limited),
      coverage,
    ]);

  const rebuildsText = () => {
    const { count, cost, longestWaitMs, share, partial } =
      summaryValues.cacheRebuilds;

    if (count.state !== "exact") {
      return DASH;
    }

    const ofCost =
      share.state === "exact" ? ` (${pct(share.value)} of cost)` : "";

    const text =
      count.value === 0 || longestWaitMs.state !== "exact"
        ? "none"
        : `${costValueText(cost)}${ofCost} · ${plural(count.value, "rebuild")} · longest wait ${formatDuration(longestWaitMs.value)}`;

    return `${text}${partial ? " (partial)" : ""}`;
  };

  const leadHead = [
    "# Dispatch diagnostics",
    "",
    "Review before sharing: dispatch-owned data only (no source, objective, paths, identities); fixes unverified.",
    "",
    "`—` unavailable · `n/a` not applicable · `≥` lower bound · `~` USD estimate · bars show cost-midpoint share (or tokens if unpriced).",
    "",
    "## Summary",
    "",
    `- ${[
      `Runs: ${summaryValues.runs}`,
      ...labelled("Verb", summaryValues.verb),
      ...labelled("Level", summaryValues.level),
      `Host: ${hostsText}`,
      `OS: ${osText}`,
      `Capture span: ${captureSpanText(summaryValues.captureSpanMs)}`,
      `Toolkit time: ${captureSpanText(summaryValues.toolkitMs)}`,
    ].join(" · ")}`,
    `- Estimated cost ${pricer ? formatCost(total) : "not estimated (rate table unavailable)"}${summaryValues.costPartial ? " (partial)" : ""} · priced ${summaryValues.priced} · unpriced ${summaryValues.unpriced} · Cache hit: ${ratioText(summaryValues.cacheHit)}`,
    "- Cost is a list-price equivalent: a subscription or free-tier launch shows a cost that was not billed.",
    `- Cache rebuilds (host and subagents): ${rebuildsText()}`,
    `- Turns: User ${countText(summaryValues.userTurns)} · LLM ${countText(summaryValues.llmTurns, summaryValues.limited)} · Tool calls ${toolCellOf(summaryValues.toolCalls, summaryValues.toolTurns, summaryValues.limited)} · ${toolkitCallsText}`,
    `- Subagents: ${countText(summaryValues.subagents)} · max depth ${countText(summaryValues.maxSubagentDepth)}`,
  ];

  const glossaryLines = folded("Glossary & metric definitions", [
    "- Capture span: earliest capture start to latest recorded end, across runs; it includes the time between toolkit calls. `≥` marks a capture with no recorded end. Toolkit time: the sum of phase wall times, so overlapping phases add up.",
    "- Tokens (all classes): input, output, cache-read and cache-write tokens, plus reasoning tokens where the platform bills them apart. Cache hit: cache-read tokens ÷ (input + cache-read + cache-write) of the units that report cache counters.",
    "- Tool calls: tool invocations. Tool turns: LLM turns with at least one tool call.",
    "- Usage group: one folded host or subagent usage row for a stage, model and effort; not an agent or a message.",
    "- Delegate usage sources: `session` (transcript), `stdout` (delegate output), `stdout fallback` (stdout used when the transcript was unavailable or held only unrecorded steps), `legacy source unknown` (usage without a recorded source), `unmeasured` (no usage).",
    "- At stake: what a finding's causes cost: an estimated cost, else driver time, else `—`. Findings rank by it.",
    "- `none`: a notes cell with no source or rate note, or a finding whose Source line cites no row.",
    "- Source: a finding's heuristic or retro id and run, then the rows it cites: `reviews` (review subject keys), `attempts` (attempt ids), or a record kind. `omitted N`: cited rows not printed. `not recorded`: a retro finding (no recorded sources).",
    "- `toolkit refusals`: H8 reads rejected toolkit operations; `writer launches`: H9 reads writer relaunches. Neither cites a row.",
    "- Attempt id: the ordinal of an invocation row in the appendix, per run, in print order.",
    "- Launch: the attempt ordinal Dispatch stored for a launch; the appendix shows it as `launch`.",
    "- Review subject key: the `review-<16 hex>` key of a review, which its round rows print.",
    "- `partial`: the run has a measured gap. The Summary Coverage warning and the Role table Coverage column name each reason. A cost or share marked `partial` omits that gap. `limited`: a Codex turn count taken from token-count events. Unmeasured unit: a lower-bound count states the number of its unmeasured units; one missing host or subagent read, or one platform delegate launch with session usage and an unrecorded step, counts in each row it can lower; a lower-bound capture span states no count.",
    "- Dispatch role: the role Dispatch launched the agent under (`explorer`, `utility`, `writer`, `reviewer`, `child-orchestrator`, `verifier-lead`); `unknown` when no launch record matches, or the records of one agent disagree.",
    "- Agents with no label: identities past the label cap of a run; `≥` marks records that may hold more.",
    "- `+N omitted at the list cap`: a list stopped at its cap; N values not printed.",
  ]);

  const churn = churnText(recovery.reviewChurn);

  const tierLines = (fold: Fold) =>
    data.tierGroups.length === 0
      ? []
      : [
          "### Spend & Turns by Tier",
          "",
          ...tableHeader(["Tier", ...spendColumns]),
          ...data.tierGroups.slice(0, fold.tiers).map((g, i) => {
            const notes = [
              ...roleCoverageNotesOf(runs, g.reasons, {
                role: g.tier,
                gaps: g.gaps,
                counts: g.counts,
              }),
              ...(g.limited ? ["limited"] : []),
            ];

            return spendRow(
              g.label,
              data.tierShares[i] ?? null,
              g,
              [
                g.roles.join(" / "),
                ...(notes.length ? [notes.join(", ")] : []),
              ].join(" · ")
            );
          }),
          ...foldNote(fold.tiers, data.tierGroups.length, "tier rows"),
          "",
        ];

  // `keep` is the number of printed findings that the report keeps.
  const findingLines = (keep: number, appendixPrinted: boolean) => {
    if (!findings.length) {
      return ["## Findings", "", "No findings.", ""];
    }

    const lines = ["## Findings", ""];
    const kept = findings.slice(0, keep);

    if (kept.length > 0) {
      lines.push(
        ...tableHeader(["#", ":At stake", "Component", "Finding"]),
        ...kept.map(({ stake, causes }, i) => {
          const more =
            causes.length > 1
              ? ` (+${plural(causes.length - 1, "more cause")})`
              : "";

          return row([
            String(i + 1),
            stakeText(stake),
            `\`${causes[0].component}\``,
            `${causes[0].evidence}${more}`,
          ]);
        }),
        "",
        ...folded(
          `Finding details (${kept.length})`,
          kept.flatMap((finding, i) =>
            findingDetailLines(finding, i + 1, (f) => {
              const sources = sourcesTextOf(
                printedSourcesOf(f.sources, appendixPrinted),
                runs.length > 1
              );

              return `- Source: ${sourceOf(f)} · run ${f.run ?? DASH} · ${sources}`;
            })
          )
        )
      );
    }

    if (keep < findings.length) {
      lines.push(
        `${plural(
          findings.slice(keep).reduce((n, f) => n + f.causes.length, 0),
          "lower-ranked finding"
        )} omitted at the report size limit.`,
        ""
      );
    }

    return lines;
  };

  const leadTail = (fold: Fold, keep: number, appendixPrinted: boolean) => [
    ...recoveryLines(runs),
    `- Waste / recovery: ${wasteCostText} · share ${wasteShareText} · extra ${countText(summaryValues.recovery.extraLaunches)} · superseded ${countText(summaryValues.recovery.supersededLaunches)} · nudge ${countText(summaryValues.recovery.nudges)} · wrap-up ${countText(summaryValues.recovery.wrapUps)} · writer relaunches ${countText(summaryValues.recovery.writerRelaunches)}${failedText(recovery)}${churn ? ` · review churn ${churn}` : ""}`,
    ...warnings,
    "",
    ...findingLines(keep, appendixPrinted),
    "### Spend & Turns by Role",
    "",
    ...tableHeader(["Role", ...spendColumns]),
    ...data.roleGroups.map((g, i) =>
      spendRow(
        g.label,
        data.roleShares[i] ?? null,
        g,
        [
          ...roleCoverageNotesOf(runs, cover.delegateReasons, g),
          ...(g.limited ? ["limited"] : []),
        ].join(", ") || "no recorded launches"
      )
    ),
    "",
    ...tierLines(fold),
    "### Spend & Turns by Stage",
    "",
    ...(data.hostTurnsComplete
      ? []
      : [
          "Stage totals use measured usage groups. The Summary flags missing host or subagent data.",
          "",
        ]),
    ...tableHeader(["Stage", ...spendColumns]),
    ...(data.stageGroups.length
      ? data.stageGroups.map((g, i) =>
          spendRow(
            g.stage,
            data.stageShares[i] ?? null,
            g,
            roleCoverageNotesOf(runs, g.reasons, {
              gaps: g.gaps,
              counts: g.counts,
            }).join(", ") || "none",
            g.limited
          )
        )
      : [row(new Array<string>(spendColumns.length + 1).fill(NA))]),
    "",
    ...verificationLine(runs),
    ...costDriverLines(data.drivers, data.allUnits),
  ];

  const sections = sectionText(
    runs,
    data.efficiency,
    data.sections,
    metadataLines
  );

  const tail = appendix(runs);
  const { counts } = data;

  const assemble = (withAppendix: boolean, keep: number, fold: Fold = {}) =>
    [
      ...leadHead,
      ...leadTail(fold, keep, withAppendix),
      ...sections.reviewHealth(fold),
      ...sections.groundingLines(),
      ...glossaryLines,
      ...sections.tier2Cost(fold),
      ...sections.tier2Efficiency(fold),
      ...sections.tier2Execution(fold),
      ...copilotLines(data.copilotRows, counts.copilot, fold.copilot),
      ...(withAppendix
        ? tail
        : folded("Invocations, provenance, and configuration", [
            "Omitted at the report size limit.",
          ])),
    ].join("\n");

  // The printed state of the text: whether the appendix prints and how many findings it keeps; the model holds the same.
  let shown = { appendixPrinted: true, keep: findings.length };
  let text = assemble(true, findings.length);

  if (!fits(text)) {
    shown = { appendixPrinted: false, keep: findings.length };
    text = assemble(false, findings.length);
  }

  for (let keep = findings.length - 1; !fits(text) && keep >= 0; keep -= 1) {
    shown = { appendixPrinted: false, keep };
    text = assemble(false, keep);
  }

  const fold: Fold = {};

  for (const table of FOLD_ORDER) {
    if (fits(text)) {
      break;
    }

    if (!counts[table]) {
      continue;
    }

    const render = (n: number) => assemble(false, 0, { ...fold, [table]: n });
    let lo = 0;

    for (let hi = fits(render(0)) ? counts[table] - 1 : 0; lo < hi;) {
      const mid = Math.floor((lo + hi + 1) / 2);

      if (fits(render(mid))) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }

    fold[table] = lo;
    text = render(lo);
    shown = { appendixPrinted: false, keep: 0 };
  }

  const truncated = !fits(text);

  if (truncated) {
    const cut = Buffer.from(text)
      .subarray(0, reportBytes - 256)
      .toString();

    text = `${cut.slice(0, cut.lastIndexOf("\n"))}\n\nTruncated at the report size limit.\n`;
  }

  const model: ReportModel = truncated
    ? { truncated: true }
    : reportModel(data, shown, fold);

  return {
    text,
    findings: findings.reduce((n, f) => n + f.causes.length, 0),
    model,
  };
};

/** The Copilot accounting appendix; `keep` rows print, past the detail cap or a fold the rest are counted. */
const copilotLines = (
  values: ReturnType<typeof copilotRowsOf>,
  count: number,
  keep = count
) => {
  if (!values.length) {
    return [];
  }

  const reasons = [
    ...(values.length > count
      ? [
          `${values.length - count} beyond the ${MAX_RESPONSE_AGENTS}-row detail cap`,
        ]
      : []),
    ...(keep < count
      ? [`${count - keep} additional rows omitted at the report size limit`]
      : []),
  ];

  return folded("Copilot accounting evidence", [
    "Supported local records only; unknown formats and unresolved nesting limit coverage. Reported nano-AI units and premium-request multipliers are not USD or final charges. Token-priced costs are USD estimates.",
    "",
    ...tableHeader([
      "Stage",
      "Role",
      "Actor",
      "Model (observed)",
      "Effort (observed)",
      ":Depth",
      "Tokens / lineage / actors",
      ":Reported nano-AI units",
      "Multiplier",
      "Billing state / coverage",
    ]),
    ...values
      .slice(0, keep)
      .map((v) =>
        row([
          v.stage,
          v.role,
          v.agent ?? "Other or unknown actors",
          v.model || DASH,
          v.effort ?? DASH,
          v.depth === undefined ? DASH : String(v.depth),
          v.copilot
            ? `${v.copilot.tokenCoverage} / ${v.copilot.lineageCoverage} / ${v.copilot.actorCoverage}`
            : "unknown",
          v.copilot?.billing.totalNanoAiu === undefined
            ? DASH
            : String(v.copilot.billing.totalNanoAiu),
          v.copilot?.billing.multipliers?.join(", ") ?? DASH,
          `${v.copilot?.billing.statuses?.join(", ") ?? DASH} / ${v.copilot?.billing.coverage ?? "unknown"}`,
        ])
      ),
    ...(keep < values.length
      ? [
          "",
          `Detail coverage partial: ${values.length - keep} accounting rows omitted (${reasons.join("; ")}); measured token and cost rollups retain all rows.`,
        ]
      : []),
  ]);
};
