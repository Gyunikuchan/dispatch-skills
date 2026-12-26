import { formatCost } from "../../lib/cost.ts";
import { hasText } from "../../lib/json.ts";
import type { Pricer } from "../../lib/pricing.ts";
import { MAX_RESPONSE_AGENTS } from "../../lib/usage/folds.ts";
import { knownSourceNotes, rateNotes, basesOf } from "./cost-coverage.ts";
import type { costDriversOf, DriverRow } from "./cost-drivers.ts";
import type { RunFacts } from "./diagnostics-facts.ts";
import { compactedView, reportData, reportModel } from "./diagnostics-model.ts";
import type { CompactedView, Shown } from "./diagnostics-model.ts";
import { CATEGORIES, DIAGNOSTIC_LIMITS } from "./diagnostics-types.ts";
import type {
  PastCapRowValues,
  ReviewChoiceRowValues,
  ReviewYieldRowValues,
  ReviewYieldTotalValues,
  CostValue,
  CountValue,
  Finding,
  FindingSources,
  RatioValue,
  RebuildValues,
  RecordKind,
  ReportModel,
  ReviewChurnValues,
  Stake,
  SourceRef,
  TextValue,
  RecoveryValues,
  ReviewRoundRowValues,
  TokenPlatformRowValues,
  TokenStageRowValues,
  TurnRowValues,
} from "./diagnostics-types.ts";
import { num, pct, DASH, formatDuration, NA } from "./format.ts";
import { invocationRowsOf } from "./invocation-rows.ts";
import { foldDetails } from "./markdown-structure.ts";
import type { PrintedFinding } from "./report-findings.ts";
import {
  ADVISORY_BUDGET,
  configuredModelOf,
  FOLD_ORDER,
  mergePhases,
  phaseValuesOf,
} from "./report-sections.ts";
import type {
  accountingRowsOf,
  Sections,
  PhaseRow,
} from "./report-sections.ts";
import {
  cappedText,
  omittedAtCap,
  costValueText,
  plainText,
  unique,
} from "./report-values.ts";
import { DISPATCH_ROLES } from "./report-vocabulary.ts";
import { collectionCountsText, warningLines } from "./report-warnings.ts";
import { responseTableRows } from "./response-rows.ts";
import type { ResponseRow } from "./response-rows.ts";
import { RETRO_REJECTIONS } from "./retro-notes.ts";
import { plural } from "./sanitize.ts";
import { RULING_STATES } from "./severity.ts";
import type { SeverityCounts } from "./severity.ts";
import { measured, sum, totals } from "./usage-math.ts";
import type { Totals } from "./usage-math.ts";
import type { sourceOfUsage, Unit } from "./usage-units.ts";

// Only a `<` that could open a tag, comment, or declaration is escaped, so `<1s` stays readable.
const md = (text: string) => text.replaceAll(/<(?=[A-Za-z/!?])/gu, "&lt;");
const cell = (text: string) => md(text).replaceAll("|", String.raw`\|`);
const row = (cells: readonly string[]) => `| ${cells.map(cell).join(" | ")} |`;

/** `foldDetails` adds the blank line before `</details>`, so trailing blanks of `body` are dropped. */
const folded = (summary: string, body: readonly string[]) => {
  const end = body.findLastIndex((line) => line !== "") + 1;

  return [...foldDetails(summary, body.slice(0, end)), ""];
};

const tableHeader = (columns: readonly string[]) => [
  row(columns.map((column) => column.replace(/^:/u, ""))),
  row(columns.map((column) => (column.startsWith(":") ? "---:" : "---"))),
];

/** A `:` before the head aligns the column right. */
type Column<R> = readonly [head: string, cellOf: (value: R) => string];

/** A `false` column is left out; `empty` fills the one row of a table that has none. */
const tableLines = <R>(
  rows: readonly R[],
  optionalColumns: readonly (Column<R> | false)[],
  empty?: string
) => {
  const columns = optionalColumns.filter((column) => column !== false);

  return [
    ...tableHeader(columns.map(([head]) => head)),
    ...(rows.length === 0 && empty !== undefined
      ? [row(columns.map(() => empty))]
      : rows.map((value) => row(columns.map(([, cellOf]) => cellOf(value))))),
  ];
};

const optionalNumber = (n: number | undefined) =>
  n === undefined ? DASH : num(n);

const capMarkerLines = (prefix: string, omitted: number) =>
  omitted === 0 ? [] : [`${prefix} ${omittedAtCap(omitted)}`];

const foldNote = (omitted: number | undefined, label: string) =>
  omitted !== undefined && omitted > 0
    ? ["", `${omitted} ${label} omitted.`]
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

const shareText = (share: CountValue) =>
  share.state === "exact" ? `${share.value}%` : countText(share);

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

const countSide = (count: CountValue) =>
  count.state === "lowerBound" ? `≥${num(count.value)}` : countText(count);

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

export const ratioText = (ratio: RatioValue) => {
  if (ratio.state === "unavailable") {
    return DASH;
  }

  if (ratio.state === "notApplicable") {
    return NA;
  }

  return `${pct(ratio.value)}${ratio.partial ? " (partial)" : ""}`;
};

const shareBar = (share: CountValue) => {
  if (share.state !== "exact") {
    return countText(share);
  }

  const percent = share.value;

  const filled =
    percent >= 1 ? Math.min(10, Math.max(1, Math.round(percent / 10))) : 0;

  return `${"█".repeat(filled)}${"░".repeat(10 - filled)} ${percent}%`;
};

const isShortPhase = (r: PhaseRow) =>
  !r.pinned && r.outcome === "ok" && r.wallMs !== undefined && r.wallMs < 1000;

const foldShortPhases = (rows: readonly PhaseRow[]) =>
  rows.flatMap<PhaseRow>((r) => {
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
            ...mergePhases(short),
            label: r.label,
            phase: short.map((o) => o.phase).join(", "),
            outcome: "ok",
          },
        ]
      : [];
  });

const spanText = (span: CountValue) =>
  span.state === "exact" || span.state === "lowerBound"
    ? `${span.state === "lowerBound" ? "≥" : ""}${formatDuration(span.value)}`
    : DASH;

const liftedRateNote = (units: readonly Unit[]) => {
  const days = [
    ...new Set(
      basesOf(units).flatMap((b) =>
        b.origin === "shipped" && b.match === "generic"
          ? [b.effectiveDay ?? "base fallback"]
          : []
      )
    ),
  ].toSorted();

  const label = days.length > 4 ? `${days.length} days` : days.join(", ");

  return days.length > 0
    ? `Rate note: shipped generic rate (${label}).`
    : undefined;
};

const listText = (values: readonly string[]) => values.join(", ") || NA;

const rebuildCellOf = ({ cost, count, longestWaitMs }: RebuildValues) => {
  if (count.state !== "exact") {
    return DASH;
  }

  return count.value === 0
    ? "0"
    : `${costValueText(cost)} · ${num(count.value)} · ${spanText(longestWaitMs)}`;
};

const driverColumns: readonly Column<DriverRow>[] = [
  ["Agent", ({ value }) => value.agent],
  ["Dispatch role", ({ value }) => listText(value.dispatchRoles)],
  ["Tier", ({ value }) => listText(value.tiers)],
  ["Platform", ({ value }) => value.platform],
  [
    "Model and effort",
    ({ value: { models } }) =>
      listText(
        models.map(
          (m) =>
            `${configuredModelOf(m.model, m.configured, m.advisor)} ${m.effort}${models.length > 1 ? ` ${shareText(m.share)}` : ""}`
        )
      ),
  ],
  [
    "Stages",
    ({ value }) =>
      listText(value.stages.map((s) => `${s.stage} ${shareText(s.share)}`)),
  ],
  [":Cost", ({ value }) => costValueText(value.cost)],
  ["Share", ({ value }) => shareBar(value.share)],
  [":Cumulative", ({ value }) => shareText(value.cumulativeShare)],
  [":Uncached input", ({ value }) => costValueText(value.parts.input)],
  [":Cache write", ({ value }) => costValueText(value.parts.cacheWrite)],
  [":Cache read", ({ value }) => costValueText(value.parts.cacheRead)],
  [":Output", ({ value }) => costValueText(value.parts.output)],
  [":Cache rebuilds", ({ value }) => rebuildCellOf(value.rebuilds)],
  ["Source and rate notes", ({ notes }) => notes.join(", ") || "none"],
];

const costDriverLines = (
  drivers: ReturnType<typeof costDriversOf>,
  units: readonly Unit[]
) => {
  if (!drivers) {
    return ["## Cost drivers", "", "No priced cost or tokens.", ""];
  }

  const note = liftedRateNote(units);

  return [
    "## Cost drivers",
    "",
    ...tableLines(drivers.printed, driverColumns),
    "",
    "Cache rebuilds: cost (write price minus read price) · count · longest wait, for calls that wrote again prompt content cached on the agent's previous call.",
    ...(note === undefined || note === "" ? [] : ["", note]),
    "",
  ];
};

const failedText = (recovery: RecoveryValues) => {
  const { failedAttempts, failedDriverMs } = recovery;

  return (failedAttempts.state === "exact" ||
    failedAttempts.state === "lowerBound") &&
    failedAttempts.value > 0
    ? ` · ${countText(failedAttempts)} failed · ${spanText(failedDriverMs)}`
    : "";
};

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
  rounds: Sections["timing"],
  omitted: number,
  multiRun: boolean
) => [
  "### Review round timing",
  "",
  ...tableLines(rounds.flat(), [
    multiRun && ["Run", (slot) => String(slot.run)],
    ["Review", (slot) => slot.review],
    [":Round", (slot) => String(slot.round)],
    ["Slot", (slot) => slot.slot],
    [":Start", (slot) => spanText(slot.startOffsetMs)],
    [":Wall", (slot) => spanText(slot.wallMs)],
    [":Slack", (slot) => spanText(slot.slackMs)],
    [
      "Critical path",
      (slot) =>
        slot.unmeasured.state === "value"
          ? slot.unmeasured.value
          : criticalMarkOf(slot),
    ],
  ]),
  ...(omitted > 0 ? ["", `${omitted} review timing rounds omitted`] : []),
  "",
];

export const yieldCostText = (value: CostValue, partial: boolean) =>
  `${costValueText(value)}${"low" in value && partial ? " partial" : ""}`;

export const costPerAcceptedText = ({
  costPerAccepted: cost,
  costPartial,
}: Pick<ReviewYieldRowValues, "costPartial" | "costPerAccepted">) =>
  "state" in cost && cost.state === "notApplicable"
    ? "0 accepted"
    : yieldCostText(cost, costPartial);

const spanTextOf = (wallMs: CountValue, lowerBound: boolean) =>
  wallMs.state === "exact"
    ? `${formatDuration(wallMs.value)}${lowerBound ? " (lower bound)" : ""}`
    : DASH;

const tokenColumns: readonly Column<
  TokenPlatformRowValues | TokenStageRowValues
>[] = [
  [":Uncached input", (r) => countText(r.input)],
  [":Cache read", (r) => countText(r.cacheRead)],
  [":Cache write", (r) => countText(r.cacheWrite)],
  [":Output", (r) => countText(r.output)],
  [":Reasoning", (r) => countText(r.reasoning)],
  ["Coverage", (r) => r.coverage],
  ["Cost notes", (r) => r.costNotes.join(", ") || DASH],
  [":Cost", (r) => costValueText(r.cost)],
];

const responseColumns: readonly Column<ResponseRow>[] = [
  ["Event basis", ({ value }) => value.basis],
  [":Observed turns", ({ value }) => countText(value.observed)],
  [
    "Coverage",
    ({ value }) =>
      value.coverage === "unknown" ? "unavailable" : value.coverage,
  ],
  [":Matched turns", ({ value }) => countText(value.matchedObserved)],
  [
    ":Matched uncached input",
    ({ value }) => countText(value.matchedUncachedInput),
  ],
  [
    ":New input / turn",
    ({ value: { newInputPerTurn } }) =>
      newInputPerTurn.state === "exact"
        ? newInputPerTurn.value.toFixed(2)
        : DASH,
  ],
  [
    ":Tool calls (tool turns)",
    ({ value }) => toolCellOf(value.toolCalls, value.toolTurns),
  ],
];

interface SpendLine {
  label: string;
  value: TurnRowValues;
  coverage: string;
  limited?: boolean;
}

const spendColumns: readonly Column<SpendLine>[] = [
  ["Share", ({ value }) => shareBar(value.share)],
  [":Cost", ({ value }) => costValueText(value.cost)],
  [":Tokens (all classes)", ({ value }) => countText(value.tokens)],
  [":Cache hit", ({ value }) => ratioText(value.cacheHit)],
  [":User turns", ({ value }) => countText(value.userTurns)],
  [":LLM turns", ({ value, limited }) => countText(value.llmTurns, limited)],
  [
    ":Tool calls (tool turns)",
    ({ value, limited }) =>
      toolCellOf(value.toolCalls, value.toolTurns, limited),
  ],
  ["Coverage", ({ coverage }) => coverage],
];

const spendTable = (head: string, rows: readonly SpendLine[], empty?: string) =>
  tableLines(rows, [[head, ({ label }) => label], ...spendColumns], empty);

const raisedText = ({ MUST, SHOULD, CONSIDER }: SeverityCounts) =>
  `${MUST + SHOULD + CONSIDER} (${MUST}/${SHOULD}/${CONSIDER})`;

type YieldEntry = Sections["yieldEntries"][number];

const yieldNotesOf = ({ units, totalCost, value }: YieldEntry) => {
  const models = [
    ...new Set(
      units
        .filter(
          (u) => u.usage !== undefined && u.model !== DASH && !u.configured
        )
        .map((u) => u.model)
    ),
  ];

  return (
    [
      ...totalCost.reasons,
      ...rateNotes(units),
      ...knownSourceNotes(units),
      ...(models.length && models.some((m) => m !== value.model)
        ? [`reported: ${models.join(", ")}`]
        : []),
    ].join(", ") || "none"
  );
};

const noTotal = () => DASH;

const yieldColumns: readonly (readonly [
  column: Column<YieldEntry>,
  totalOf: (total: ReviewYieldTotalValues) => string,
])[] = [
  [["Platform", ({ value }) => value.platform], () => "Total"],
  [["Model", ({ value }) => value.model], noTotal],
  [["Effort", ({ value }) => value.effort], noTotal],
  [[":Rounds", ({ value }) => String(value.rounds.value)], noTotal],
  [
    ["Raised (M/S/C)", ({ value }) => raisedText(value.raised)],
    (total) => raisedText(total.raised),
  ],
  [
    [":Unique", ({ value }) => String(value.unique)],
    (total) => String(total.unique),
  ],
  [[":Exclusive", ({ value }) => String(value.exclusive)], noTotal],
  [[":Shared", ({ value }) => String(value.shared)], noTotal],
  [
    [":Accepted", ({ value }) => String(value.accepted)],
    (total) => String(total.accepted),
  ],
  [
    [":Rejected", ({ value }) => String(value.rejected)],
    (total) => String(total.rejected),
  ],
  [[":Runtime", ({ value }) => spanText(value.runtimeMs)], noTotal],
  [
    [":Cost", ({ value }) => yieldCostText(value.cost, value.costPartial)],
    noTotal,
  ],
  [[":Cost / accepted", ({ value }) => costPerAcceptedText(value)], noTotal],
  [
    ["Notes", yieldNotesOf],
    ({ unresolvedDuplicates }) =>
      unresolvedDuplicates > 0
        ? plural(unresolvedDuplicates, "unresolved duplicate")
        : "none",
  ],
];

const raisedCellOf = (raised: ReviewRoundRowValues["raised"]) => {
  if ("state" in raised) {
    return DASH;
  }

  return raised.MUST + raised.SHOULD + raised.CONSIDER === 0
    ? "0"
    : raisedText(raised);
};

const rulingsCellOf = (v: ReviewRoundRowValues) => {
  if (!("value" in v.accepted)) {
    return DASH;
  }

  const parts = RULING_STATES.flatMap((ruling) => {
    const count = v[ruling];

    return "value" in count && count.value > 0
      ? [`${num(count.value)} ${ruling}`]
      : [];
  });

  return parts.join(" · ") || "none";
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

const sectionText = (
  {
    runs,
    responses,
    noLabel,
    recovery: { values: recovery },
    sections: s,
  }: ReturnType<typeof reportData>,
  metadataLines: readonly string[]
) => {
  const multiRun = runs.length !== 1;

  const showWall = runs.some((run) =>
    run.phases.some((p) => p.wallMs !== undefined)
  );

  const pastCapLineOf = (line: PastCapRowValues) =>
    `- Rounds past cap: ${multiRun ? `run ${line.run} ` : ""}${line.review} (cap ${line.cap}): ${cappedText({ kept: line.rounds.map((r) => `R${r.round} ${r.cause}`), omitted: line.omittedEntries })}`;

  const choiceLineOf = (choice: ReviewChoiceRowValues) => {
    const label = `${multiRun ? `run ${choice.run} ` : ""}${choice.review}`;

    return choice.kind === "fix"
      ? `- Fix choices: ${label}: ${choice.proposed} proposed, ${choice.alternative} alternative`
      : `- Step-backs: ${label}: ${cappedText({ kept: choice.steps.map((st) => `R${st.round} ${st.outcome}`), omitted: choice.omittedEntries })}`;
  };

  const choices = [
    ...s.choices.map(choiceLineOf),
    ...capMarkerLines("- Fix choices:", s.omitted.fixChoiceLines),
    ...capMarkerLines("- Step-backs:", s.omitted.stepBackLines),
  ];

  const reviewHealth = ({ rows, omittedRows }: CompactedView) => {
    if (!s.hasReviewHealth) {
      return [];
    }

    const health = s.reviewHeader;
    const out: string[] = ["## Review health", ""];

    if (health.rounds > 0) {
      out.push(
        `- ${plural(health.reviews, "review")} · ${plural(health.rounds, "round")} · Host turns ${countText(health.hostTurns)} · Reviewer turns ${countText(health.reviewerTurns)}`,
        ...s.pastCap.map(pastCapLineOf),
        ...capMarkerLines("- Rounds past cap:", s.omitted.roundsPastCapLines),
        ...choices,
        "",
        ...tableLines(rows.health, [
          multiRun && ["Run", (v) => String(v.run)],
          ["Review", (v) => v.review],
          [
            ":Round",
            (v) =>
              v.cap === undefined
                ? String(v.round)
                : `${v.round} (past cap ${v.cap})`,
          ],
          [":Time", (v) => spanTextOf(v.wallMs, v.lowerBound)],
          [":Raised (M/S/C)", (v) => raisedCellOf(v.raised)],
          [
            ":From fixes",
            ({ fromFixes }) =>
              "value" in fromFixes ? num(fromFixes.value) : DASH,
          ],
          ["Rulings", rulingsCellOf],
        ]),
        ...foldNote(omittedRows.health, "review round rows"),
        ""
      );
    }

    if (health.rounds === 0 && choices.length > 0) {
      out.push(...choices, "");
    }

    if (s.yieldEntries.length) {
      out.push(
        "### Responder yield",
        "",
        ...tableLines(
          rows.yield,
          yieldColumns.map(([column]) => column)
        ),
        row(yieldColumns.map(([, totalOf]) => totalOf(s.yieldTotal))),
        ...foldNote(omittedRows.yield, "yield rows"),
        ""
      );
    }

    return out;
  };

  const groundingLines = () => {
    if (s.groundingValues.length === 0) {
      return [];
    }

    return [
      "### Grounding",
      "",
      ...tableLines(s.groundingValues, [
        multiRun && ["Run", (g) => String(g.run)],
        ["Phase", (g) => g.phase],
        ["Evidence", (g) => g.evidence],
        ["Assessment", (g) => g.assessment],
        ["Proposed change", (g) => g.proposedChange],
      ]),
      ...(s.omitted.groundingRows === 0
        ? []
        : ["", omittedAtCap(s.omitted.groundingRows)]),
      "",
    ];
  };

  const tier2Cost = ({ rows }: CompactedView) =>
    folded("Cost & token breakdown (platform, stage, model, and metadata)", [
      ...metadataLines,
      "",
      "### Tokens by platform",
      "",
      ...tableLines(
        rows.platform,
        [["Platform", (r) => r.platform], ...tokenColumns],
        DASH
      ),
      "",
      "### Tokens by stage",
      "",
      "Host/subagent stages are time-derived, except verifier-lead and walkthrough rows; delegates recorded.",
      "",
      ...tableLines(
        rows.stage,
        [
          ["Stage", (r) => r.stage],
          ["Platform", (r) => r.platform],
          ["Role", (r) => r.role],
          ["Model", (r) => r.model],
          ["Effort", (r) => plainText(r.effort)],
          ...tokenColumns,
        ],
        DASH
      ),
    ]);

  const tier2Efficiency = ({ rows, omittedRows }: CompactedView) => {
    const omitted = omittedRows.responses ?? 0;
    const showRecovery = omitted === 0 || rows.responses.length > 0;

    return folded("Turn & context efficiency (by stage, role, and agent)", [
      ...(showRecovery
        ? [
            `- CLI recovery: ${recovery.coverage}${failedText(recovery)}`,
            ...Object.entries(recovery.byCause).map(
              ([cause, { count, cost, partial, driverMs }]) =>
                `  - ${cause} · ${count} launches · ${costValueText(cost)}${partial ? " (partial)" : ""} · driver ${spanText(driverMs)}`
            ),
            ...churnLines(recovery.reviewChurn),
            "",
          ]
        : []),
      "### Context efficiency by stage and role",
      "",
      ...tableLines(responseTableRows(responses, false), [
        ["Stage", ({ value }) => value.stage],
        ["Role", ({ value }) => value.role],
        ...responseColumns,
      ]),
      "",
      "### Turns & context efficiency by agent",
      "",
      ...tableLines(rows.responses, [
        ["Stage", ({ value }) => value.stage],
        ["Role", ({ value }) => value.role],
        [
          "Agent",
          ({ value: { agent } }) =>
            agent.state === "value" ? agent.value : "Unnamed or folded",
        ],
        ["Dispatch role", ({ value }) => value.dispatchRole],
        ["Model", ({ value }) => plainText(value.model)],
        [":Cost", ({ value }) => costValueText(value.cost)],
        ...responseColumns,
        [":Tokens (all classes)", ({ value }) => countText(value.tokens)],
        [":Cache hit", ({ value }) => ratioText(value.cacheHit)],
        [":LLM turns", ({ value }) => countText(value.llmTurns)],
      ]),
      ...(omitted > 0
        ? [
            "",
            `${omitted} response detail rows omitted. Stage totals include them.`,
          ]
        : []),
      "",
      `Agents with no label: ${countText(noLabel)}.`,
    ]);
  };

  const tier2Execution = ({ rows, omittedRows }: CompactedView) => {
    const recovered = recoveryLines(runs);

    const out: string[] = [
      ...recovered,
      ...(recovered.length ? [""] : []),
      "### Phases",
      "",
      "Delegate and toolkit phases only: coverage and cost cover the delegates of each recorded phase. Host and subagent spend is in Spend & Turns by Stage.",
      "",
      ...tableLines(
        foldShortPhases(rows.phase).map((r) => ({
          label: r.label,
          value: phaseValuesOf(r),
        })),
        [
          multiRun && ["Run", ({ label }) => label],
          ["Phase", ({ value }) => value.phase],
          ["Outcome", ({ value }) => plainText(value.outcome)],
          showWall && [":Wall", ({ value }) => spanText(value.wallMs)],
          [":Launches", ({ value }) => String(value.invocations)],
          [":Coverage", ({ value }) => value.coverage],
          [":Cost", ({ value }) => costValueText(value.cost)],
        ]
      ),
      "",
    ];

    if (s.timing.length) {
      out.push(
        ...roundTimingLines(rows.timing, omittedRows.timing ?? 0, multiRun)
      );
    }

    if (s.workload.length) {
      const storageFailed =
        sum(runs.map((run) => run.collection.storageFailed)) ?? 0;

      const eligible = s.workload.filter((round) => round.budgeted);
      const over = eligible.filter((round) => round.overBudget);

      let overText = "";

      if (omittedRows.workload === undefined) {
        overText = over
          .map(
            ({ value }) =>
              `${multiRun ? `run ${value.run} ` : ""}${value.review} round ${value.round}`
          )
          .join(", ");
      } else if (over.length > 0) {
        overText = plural(over.length, "round");
      }

      out.push(
        "### Review round workload",
        "",
        ...tableLines(rows.workload, [
          multiRun && ["Run", ({ value }) => String(value.run)],
          ["Review", ({ value }) => value.review],
          [":Round", ({ value }) => String(value.round)],
          [
            "Toolkit calls",
            ({ value, callsByPhase }) =>
              `${countText(value.callsTotal)}${callsByPhase.length ? `: ${callsByPhase.map((p) => `${p.key} ${num(p.count)}`).join(" · ")}` : ""}`,
          ],
          [":Host tokens", ({ value }) => countText(value.hostTokens)],
          [":Host turns", ({ value }) => countText(value.hostTurns)],
          [":Reviewer turns", ({ value }) => countText(value.reviewerTurns)],
        ]),
        "",
        "Observed toolkit calls only (`report`, `diagnostics`, and outside-window work excluded).",
        ...((omittedRows.workload ?? 0) > 0
          ? [`${omittedRows.workload} workload rows omitted.`]
          : []),
        ...(eligible.length
          ? [
              `Advisory budget (lightweight fix review): <=${ADVISORY_BUDGET.calls} toolkit calls, <=${ADVISORY_BUDGET.hostTurns} host turns; over: ${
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

/** Reasoning tokens are part of the output on some platforms and billed apart on others. */
const reasoningCellOf = (usage: Totals | undefined) => {
  if (usage?.reasoning === undefined) {
    return DASH;
  }

  const apart =
    usage.all -
    usage.input -
    (usage.cacheRead ?? 0) -
    (usage.cacheWrite ?? 0) -
    usage.output;

  return apart > 0 ? num(apart) : `${num(usage.reasoning)} (in output)`;
};

const appendix = (runs: readonly RunFacts[]) => {
  const configured = runs.some((run) =>
    run.invocations.some((i) => hasText(i.configuredEffort))
  );

  const rows = invocationRowsOf(runs).map(({ invocation, value }) => {
    const usage = measured(invocation);

    return {
      invocation,
      value,
      usage: usage && totals([{ usage, platform: invocation.platform }]),
    };
  });

  const lines = [
    ...tableLines(rows, [
      runs.length !== 1 && ["Run", ({ value }) => String(value.run)],
      ["Phase", ({ value }) => value.phase],
      ["Attempt id", ({ value }) => value.id],
      ["Platform", ({ value }) => value.platform],
      ["Model", ({ value }) => value.model],
      [
        "Effort",
        ({ value: { effort }, invocation }) =>
          effort.state === "value"
            ? `${effort.value}${invocation.surface === "native" ? " (configured)" : ""}`
            : DASH,
      ],
      configured && [
        "Configured effort",
        ({ invocation }) => invocation.configuredEffort ?? DASH,
      ],
      [":Duration", ({ value }) => spanText(value.durationMs)],
      [":Input", ({ usage }) => optionalNumber(usage?.input)],
      [":Cache read", ({ usage }) => optionalNumber(usage?.cacheRead)],
      [":Cache write", ({ usage }) => optionalNumber(usage?.cacheWrite)],
      [":Output", ({ usage }) => optionalNumber(usage?.output)],
      [":Reasoning", ({ usage }) => reasoningCellOf(usage)],
      [":Total", ({ usage }) => optionalNumber(usage?.all)],
      ["Outcome", ({ value }) => value.outcome],
    ]),
    "",
  ];

  for (const [index, run] of runs.entries()) {
    lines.push(
      `Run ${index + 1}: ${run.verb ?? DASH} · ${run.level ?? DASH} · pins ${DASH} · ${run.outcome}.`,
      ""
    );

    for (const snapshot of run.provenance) {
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

const followUpLines = (
  { kept, omitted }: ReturnType<typeof reportData>["followUpCut"],
  multiRun: boolean
) => {
  if (kept.length === 0) {
    return [];
  }

  return [
    "### Follow-ups",
    "",
    ...tableLines(kept, [
      multiRun && ["Run", (f) => String(f.run)],
      ["Follow-up", (f) => String(f.followUp)],
      ["State", (f) => f.state],
      [":Cost", (f) => costValueText(f.cost)],
      ["Share", (f) => shareBar(f.share)],
      [":Tokens (all classes)", (f) => countText(f.tokens)],
      [":LLM turns", (f) => countText(f.llmTurns)],
      [":User turns", (f) => countText(f.userTurns)],
      [
        ":Request to commit",
        ({ requestToCommitMs: span }) =>
          span.state === "notApplicable" ? NA : spanText(span),
      ],
      [
        "Cost by stage",
        (f) =>
          f.stages
            .map(
              ({ stage, cost: stageCost, tokens }) =>
                `${stage} ${"low" in stageCost ? formatCost(stageCost) : `${countText(tokens)} tokens`}`
            )
            .join(" · ") || NA,
      ],
    ]),
    ...(omitted === 0 ? [] : ["", omittedAtCap(omitted)]),
    "",
  ];
};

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
    ...("state" in stake ? [] : [`- At stake: ${stakeText(stake)}`]),
    ...shared.map((text) => lineOf(first, text)),
    ...causes.flatMap((f) => [
      sourceLine(f),
      ...CAUSE_TEXTS.flatMap((text) => [
        ...(shared.includes(text) ? [] : [lineOf(f, text)]),
        ...(text[0] === "Evidence" && f.rule !== undefined
          ? [`- Rule: ${f.rule === "none" ? f.rule : `\`${f.rule}\``}`]
          : []),
      ]),
    ]),
    "",
  ];
};

const USAGE_SOURCE_TEXTS = {
  session: "transcript",
  stdout: "delegate output",
  "stdout fallback":
    "stdout used when the transcript was unavailable or held only unrecorded steps",
  unmeasured: "no usage",
} as const satisfies Record<ReturnType<typeof sourceOfUsage>, string>;

const RECORD_KIND_TEXTS = {
  "toolkit refusals": "H8 reads rejected toolkit operations",
  "writer launches": "H9 reads writer relaunches",
  "host usage": "H11 and H13 read recorded host-session usage",
} as const satisfies Record<RecordKind, string>;

/** Compaction drops the appendix, then the lowest-ranked findings, then folds the tables in `FOLD_ORDER`. */
export const renderDiagnostics = (
  input: readonly RunFacts[],
  pricer?: Pricer,
  reportBytes: number = DIAGNOSTIC_LIMITS.reportBytes
) => {
  const fits = (text: string) => Buffer.byteLength(text) <= reportBytes;
  const data = reportData(input, pricer);
  const { runs, retro, summaryValues } = data;
  const recovery = data.recovery.values;
  const collected = retro.filter((r) => r !== undefined);

  const retroRejections = RETRO_REJECTIONS.flatMap((reason) => {
    const count = sum(collected.map((r) => r.rejectedBy[reason])) ?? 0;

    return count > 0 ? [`${reason} ${count}`] : [];
  });

  const { collection, rateBasis, retroState } = data.provenance;
  const hostsText = cappedText(data.hostCut);
  const osText = cappedText(data.osCut);

  const hasHostRows = runs.some((run) =>
    (run.hostUsages ?? []).some((host) => host.rows.length > 0)
  );

  const metadataLines = [
    `- Build: ${unique(runs.flatMap((run) => run.provenance.map((p) => `dispatch ${p.version ?? DASH} · build ${p.build ?? DASH}`)))}`,
    `- Host: ${hostsText} · OS: ${osText}`,
    ...(pricer
      ? [
          `- Rate basis: table ${plainText(rateBasis.tableAsOf)} · UTC day ${plainText(rateBasis.effectiveDay)} · ${rateBasis.originCounts.shipped} shipped, ${rateBasis.originCounts.override} override · ${rateBasis.matchCounts.qualified} qualified, ${rateBasis.matchCounts.wildcard} wildcard, ${rateBasis.matchCounts.generic} generic`,
        ]
      : []),
    `- Timing scope: summed tool-call durations (overlap possible); host reasoning, user wait, ${hasHostRows ? "native/writer timing" : "native/writer usage"}, pre-enablement work unavailable.`,
    hasHostRows
      ? "- Full conversation totals: host/subagent rows cover recorded host sessions in their windows; full collection and storage loss are unobservable."
      : "- Full conversation totals unavailable: CLI launches only; full collection and storage loss are unobservable.",
    `- Host retro: ${plainText(retroState)} · ${sum(collected.map((r) => r.values.length)) ?? 0} accepted · ${sum(collected.map((r) => r.rejected)) ?? 0} rejected${retroRejections.length ? ` (${retroRejections.join(", ")})` : ""}`,
    `- Collection health: ${collection.state} · ${collectionCountsText(collection)}`,
  ];

  const toolkitCallsText = `Captured toolkit calls ${countText(summaryValues.toolkitCalls)}${collection.state === "partial" ? " (partial)" : ""} (excl. report/diagnostics)`;

  const { waste } = summaryValues;

  const wasteText = `${costValueText(waste.cost)}${waste.costPartial ? " (partial)" : ""} · share ${ratioText(waste.share)}`;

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
      `Capture span: ${spanText(summaryValues.captureSpanMs)}`,
      `Toolkit time: ${spanText(summaryValues.toolkitMs)}`,
    ].join(" · ")}`,
    `- Estimated cost ${pricer ? costValueText(summaryValues.cost) : "not estimated (rate table unavailable)"}${summaryValues.costPartial ? " (partial)" : ""} · priced ${summaryValues.priced} · unpriced ${summaryValues.unpriced} · Cache hit: ${ratioText(summaryValues.cacheHit)}`,
    "- Cost is a list-price equivalent: a subscription or free-tier launch shows a cost that was not billed.",
    `- Cache rebuilds (host and subagents): ${rebuildsText()}`,
    `- Turns: User ${countText(summaryValues.userTurns)} · LLM ${countText(summaryValues.llmTurns, summaryValues.limited)} · Tool calls ${toolCellOf(summaryValues.toolCalls, summaryValues.toolTurns, summaryValues.limited)} · ${toolkitCallsText}`,
    `- Subagents: ${countText(summaryValues.subagents)} · max depth ${countText(summaryValues.maxSubagentDepth)}`,
  ];

  const glossaryLines = folded("Glossary & metric definitions", [
    "- Responder yield: Raised: every finding in the row's own replies, across all rounds and generations, at the severity that reviewer gave; repeats, duplicates, shared and rejected findings all count. Rounds: review rounds in which the row gave a completed reply. Unique: distinct issues the row raised; Unique = Exclusive + Shared. Exclusive: unique issues that no other row raised. Shared: unique issues that another row also raised. Accepted and Rejected: unique issues that the orchestrator accepted or rejected.",
    "- Follow-up: the work after a delivered session was reopened. It starts at the user's last message before the reopening in the host session that ran it, else at the reopening, and ends where the next follow-up starts or the capture ends.",
    "- Capture span: earliest capture start to latest recorded end, across runs; it includes the time between toolkit calls. `≥` marks a capture with no recorded end. Toolkit time: the sum of phase wall times, so overlapping phases add up.",
    "- Tokens (all classes): input, output, cache-read and cache-write tokens, plus reasoning tokens where the platform bills them apart. Cache hit: cache-read tokens ÷ (input + cache-read + cache-write) of the units that report cache counters.",
    "- Tool calls: tool invocations. Tool turns: LLM turns with at least one tool call.",
    "- Usage group: one folded host or subagent usage row for a stage, model and effort; not an agent or a message.",
    `- Delegate usage sources: ${Object.entries(USAGE_SOURCE_TEXTS)
      .map(([source, text]) => `\`${source}\` (${text})`)
      .join(", ")}.`,
    "- At stake: what a finding's causes cost: an estimated cost, else driver time, else `—`. Retro notes print first, by category; the other findings follow, ranked by it.",
    "- Rule: the shipped Dispatch rule that a retro note names; `none` when no rule covers its case.",
    "- From fixes: the findings of a review round that an earlier fix caused.",
    "- `none`: a notes cell with no source or rate note, or a finding whose Source line cites no row.",
    "- Source: a finding's heuristic or retro id and run, then the rows it cites: `reviews` (review names), `attempts` (attempt ids), or a record kind. `omitted N`: cited rows not printed. `not recorded`: a retro finding (no recorded sources).",
    `- ${Object.entries(RECORD_KIND_TEXTS)
      .map(([kind, text]) => `\`${kind}\`: ${text}`)
      .join("; ")}. A record kind names no row.`,
    "- Attempt id: the ordinal of an invocation row in the appendix, per run, in print order.",
    "- Launch: the attempt ordinal Dispatch stored for a launch; the appendix shows it as `launch`.",
    "- Review name: the kind of a review, numbered from the second review of that kind in a run (`code review 2`).",
    "- `partial`: the run has a measured gap. The Summary Coverage warning and the Role table Coverage column name each reason. A cost or share marked `partial` omits that gap. `limited`: a Codex turn count taken from token-count events. Unmeasured unit: a lower-bound count states the number of its unmeasured units; one missing host or subagent read, or one platform delegate launch with session usage and an unrecorded step, counts in each row it can lower; a lower-bound capture span states no count.",
    `- Dispatch role: the role Dispatch launched the agent under (${DISPATCH_ROLES.filter(
      (role) => role !== "unknown"
    )
      .map((role) => `\`${role}\``)
      .join(
        ", "
      )}; \`voice\` marks an agent of \`delegate run\`); \`unknown\` when no launch record matches, or the records of one agent disagree.`,
    "- Agents with no label: identities past the label cap of a run; `≥` marks records that may hold more.",
    "- `+N omitted at the list cap`: a list stopped at its cap; N values not printed.",
  ]);

  const churn = churnText(recovery.reviewChurn);

  const tierLines = ({ rows, omittedRows }: CompactedView) =>
    data.tables.tiers.count === 0
      ? []
      : [
          "### Spend & Turns by Tier",
          "",
          ...spendTable(
            "Tier",
            rows.tiers.map(({ value, notes }) => ({
              label: value.label,
              value,
              coverage: [value.roles.join(" / "), notes.join(", ")]
                .filter((part) => part !== "")
                .join(" · "),
            }))
          ),
          ...foldNote(omittedRows.tiers, "tier rows"),
          "",
        ];

  const findingLines = ({ findings: kept, omittedFindings }: CompactedView) => {
    if (!data.findings.length) {
      return ["## Findings", "", "No findings.", ""];
    }

    const lines = ["## Findings", ""];

    if (kept.length > 0) {
      lines.push(
        ...tableLines(
          kept.map((finding, i) => ({ ...finding, number: i + 1 })),
          [
            ["#", ({ number }) => String(number)],
            ["Component", ({ causes }) => `\`${causes[0].component}\``],
            [
              "Finding",
              ({ causes }) =>
                `${causes[0].evidence}${causes.length > 1 ? ` (+${plural(causes.length - 1, "more cause")})` : ""}`,
            ],
            ["Proposed fix", ({ causes }) => causes[0].proposedFix],
            [":At stake", ({ stake }) => stakeText(stake)],
          ]
        ),
        "",
        ...folded(
          `Finding details (${kept.length})`,
          kept.flatMap((finding, i) =>
            findingDetailLines(finding, i + 1, (f) => {
              const sources = sourcesTextOf(f.sources, runs.length > 1);

              return `- Source: ${sourceOf(f)} · run ${f.run ?? DASH} · ${sources}`;
            })
          )
        )
      );
    }

    if (omittedFindings > 0) {
      lines.push(
        `${plural(omittedFindings, "lower-ranked finding")} omitted at the report size limit.`,
        ""
      );
    }

    return lines;
  };

  const leadTail = (view: CompactedView) => [
    `- Waste / recovery: ${wasteText} · extra ${countText(recovery.extraLaunches)} · superseded ${countText(recovery.reworkLaunches)} · nudge ${countText(recovery.nudges)} · wrap-up ${countText(recovery.wrapUps)} · writer relaunches ${countText(recovery.writerRelaunches)}${failedText(recovery)}${churn ? ` · review churn ${churn}` : ""}`,
    ...warningLines(data),
    "",
    ...findingLines(view),
    "### Spend & Turns by Role",
    "",
    ...spendTable(
      "Role",
      data.roleRows.map(({ value, notes }) => ({
        label: value.label,
        value,
        coverage: notes.join(", ") || "no recorded launches",
      }))
    ),
    "",
    ...tierLines(view),
    "### Spend & Turns by Stage",
    "",
    ...(data.hostTurnsComplete
      ? []
      : [
          "Stage totals use measured usage groups. The Summary flags missing host or subagent data.",
          "",
        ]),
    ...spendTable(
      "Stage",
      data.stageRows.map(({ value, notes }) => ({
        label: value.stage,
        value,
        coverage: notes.join(", ") || "none",
        limited: value.limited,
      })),
      NA
    ),
    "",
    ...verificationLine(runs),
    ...followUpLines(data.followUpCut, runs.length > 1),
    ...costDriverLines(data.drivers, data.allUnits),
  ];

  const sections = sectionText(data, metadataLines);

  const tail = appendix(runs);

  const assemble = (next: Shown) => {
    const view = compactedView(data, next);

    return [
      ...leadHead,
      ...leadTail(view),
      ...sections.reviewHealth(view),
      ...sections.groundingLines(),
      ...glossaryLines,
      ...sections.tier2Cost(view),
      ...sections.tier2Efficiency(view),
      ...sections.tier2Execution(view),
      ...accountingLines(
        view.rows.accounting,
        view.omittedRows.accounting ?? 0,
        data.accountingRows.length
      ),
      ...(next.appendixPrinted
        ? tail
        : folded("Invocations, provenance, and configuration", [
            "Omitted at the report size limit.",
          ])),
    ].join("\n");
  };

  let shown: Shown = {
    appendixPrinted: true,
    keep: data.findings.length,
    fold: {},
  };

  let text = assemble(shown);

  const show = (next: Partial<Shown>) => {
    shown = { ...shown, ...next };
    text = assemble(shown);
  };

  if (!fits(text)) {
    show({ appendixPrinted: false });
  }

  const showMostThatFits = (
    count: number,
    at: (n: number) => Partial<Shown>
  ) => {
    if (fits(text) || count === 0) {
      return;
    }

    const before = shown;
    const fitsAt = (n: number) => fits(assemble({ ...before, ...at(n) }));

    let lo = 0;

    for (let hi = fitsAt(0) ? count - 1 : 0; lo < hi;) {
      const mid = Math.floor((lo + hi + 1) / 2);

      if (fitsAt(mid)) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }

    show(at(lo));
  };

  showMostThatFits(data.findings.length, (keep) => ({ keep }));

  for (const table of FOLD_ORDER) {
    const { fold } = shown;

    showMostThatFits(data.tables[table].count, (n) => ({
      fold: { ...fold, [table]: n },
    }));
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
    : reportModel(compactedView(data, shown));

  return { text, model };
};

const accountingLines = (
  rows: ReturnType<typeof accountingRowsOf>,
  foldedRows: number,
  total: number
) => {
  if (total === 0) {
    return [];
  }

  const beyondCap = total - rows.length - foldedRows;

  const reasons = [
    ...(beyondCap > 0
      ? [`${beyondCap} beyond the ${MAX_RESPONSE_AGENTS}-row detail cap`]
      : []),
    ...(foldedRows > 0
      ? [`${foldedRows} additional rows omitted at the report size limit`]
      : []),
  ];

  return folded("Accounting evidence", [
    "Supported local records only; unknown formats and unresolved nesting limit coverage. Reported nano-AI units and premium-request multipliers are not USD or final charges. Token-priced costs are USD estimates.",
    "",
    ...tableLines(rows, [
      ["Stage", (v) => v.stage],
      ["Role", (v) => v.role],
      ["Actor", (v) => v.agent ?? "Other or unknown actors"],
      ["Model (observed)", (v) => v.model || DASH],
      ["Effort (observed)", (v) => v.effort ?? DASH],
      [":Depth", (v) => (v.depth === undefined ? DASH : String(v.depth))],
      [
        "Tokens / lineage / actors",
        ({ evidence }) =>
          `${evidence.tokens} / ${evidence.lineage} / ${evidence.actor}`,
      ],
      [
        ":Reported nano-AI units",
        ({ evidence: { billing } }) =>
          billing.totalNanoAiu === undefined
            ? DASH
            : String(billing.totalNanoAiu),
      ],
      [
        "Multiplier",
        ({ evidence }) => evidence.billing.multipliers?.join(", ") ?? DASH,
      ],
      [
        "Billing state / coverage",
        ({ evidence: { billing } }) =>
          `${billing.statuses?.join(", ") ?? DASH} / ${billing.coverage}`,
      ],
    ]),
    ...(rows.length < total
      ? [
          "",
          `Detail coverage partial: ${total - rows.length} accounting rows omitted (${reasons.join("; ")}); measured token and cost rollups retain all rows.`,
        ]
      : []),
  ]);
};
