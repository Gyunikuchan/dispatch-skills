import type { OverridePricer, Pricer } from "../../lib/pricing.ts";
import { runPrefixOf } from "./agent-names.ts";
import { spenderText } from "./agent-spends.ts";
import type { Spender } from "./cost-drivers.ts";
import type { RunFacts } from "./diagnostics-facts.ts";
import { reportData, reportModel } from "./diagnostics-model.ts";
import type { ReportData, ReportModel } from "./diagnostics-model.ts";
import {
  costText,
  countText,
  cutRows,
  inline,
  partialText,
  restLine,
  table,
  timeText,
  tokensText,
} from "./digest-cells.ts";
import { DASH, formatDuration, num, pct } from "./format.ts";
import { medianText } from "./report-comparison.ts";
import type { ComparisonValues } from "./report-comparison.ts";
import { contextLines, contextSummaryLines } from "./report-context.ts";
import { deliveredLines } from "./report-delivery.ts";
import type { Finding, PrintedFinding, Stake } from "./report-findings.ts";
import { followUpLines } from "./report-follow-ups.ts";
import { groundingLines } from "./report-grounding.ts";
import { ALL_PHASES } from "./report-sections.ts";
import type { RoundTimingRow } from "./report-sections.ts";
import { slotRecoveryLines } from "./report-slot-recovery.ts";
import {
  countOf,
  midOrNone,
  numberOf,
  plainText,
  sumCostValues,
} from "./report-values.ts";
import type { CountValue } from "./report-values.ts";
import { verificationLines } from "./report-verification.ts";
import { WORK_NAMES, modelNameOf } from "./report-vocabulary.ts";
import { warningsOf } from "./report-warnings.ts";
import { workingTimeLines } from "./report-working-time.ts";
import { plural } from "./sanitize.ts";
import { countedIn, namedStage } from "./stages.ts";
import { sum } from "./usage-math.ts";

// The digest of the report model for an agent: each fact once, small rows cut, and every section names the JSON key that holds all rows.

/** The rows that a section prints at most, and the share of its total that a row needs. */
const CUTS = {
  agents: { rows: 15, share: 0.02 },
  rounds: 20,
  actions: { rows: 10, ms: 60_000 },
} as const;

const section = (title: string, keys: string, body: readonly string[]) =>
  body.length === 0 ? [] : [`## ${title} [${keys}]`, "", ...body, ""];

/** The total time of the rows that a cut leaves out; an unmeasured row makes it a lower bound. */
const restTimeText = (rows: readonly { wallMs: CountValue }[]) =>
  timeText(countOf(rows.map(({ wallMs }) => numberOf(wallMs))));

// SECTION: head and summary

const headLines = (data: ReportData, model: ReportModel) => {
  let costBasis = data.pricer ? "Costs are list-price estimates. " : "";

  if (data.provenance.rateBasis.originCounts.billing > 0) {
    costBasis =
      "Costs use Copilot billing telemetry ($0.01/AIU) or list-price estimates. ";
  }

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
    `${origin.join(" · ")}. ${costBasis}\`—\` not measured, \`≥\` lower bound. Component paths are below the shipped \`dispatch\` skill folder. All rows: \`diagnostics.json\`, under the key in [brackets]; ask for it if it was not shared. This report holds no project content.`,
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

const clockText = ({
  runs,
  captureSpanMs,
  userWaitMs,
}: ReportModel["summary"]) => {
  const span = numberOf(captureSpanMs);

  if (span === undefined) {
    return "time not measured";
  }

  const bound = captureSpanMs.state === "lowerBound" ? "≥" : "";
  const waited = numberOf(userWaitMs);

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
  const rebuilds = numberOf(count);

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
    .filter(({ detail }) => !detail)
    .map(({ line }) => line);

const summaryLines = (model: ReportModel, warnings: readonly string[]) => {
  const { summary, contextSources } = model;
  const { delivered, workingTime, cacheHit, llmTurns, gaps } = summary;

  const cost =
    "low" in summary.cost
      ? `${partialText(summary.cost, summary.costPartial)}${medianText(summary.comparison, plainText(summary.verb))}`
      : "not estimated";

  const hit =
    cacheHit.state === "exact"
      ? ` · cache hit ${pct(cacheHit.value)}${cacheHit.partial ? " (partial)" : ""}`
      : "";

  return [
    `- Cost ${cost} · ${clockText(summary)} · ${countText(llmTurns)} turns${hit}`,
    ...deliveredLines(delivered),
    ...contextSummaryLines(contextSources),
    ...workingTimeLines(workingTime),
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
    const time = numberOf(timeMs);
    const wait = numberOf(userWaitMs);

    return time === undefined || wait === undefined
      ? DASH
      : `${timeMs.state === "lowerBound" ? "≥" : ""}${formatDuration(time - wait)}`;
  };

  const elapsedOf = ({ elapsedMs, overlaps }: (typeof stages)[number]) =>
    overlaps.length === 0
      ? ""
      : `${timeText(elapsedMs)} (${overlaps.map(({ stage, timeMs }) => `${formatDuration(timeMs)} alongside ${stage}`).join(", ")})`;

  const mainAgentOf = ({ hostCost, overlaps }: (typeof stages)[number]) =>
    overlaps.length > 0 && "low" in hostCost && hostCost.high === 0
      ? countedIn(overlaps)
      : costText(hostCost);

  const measuredWait = stages.some((s) => numberOf(s.userWaitMs) !== undefined);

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
      ["Main agent", mainAgentOf],
      ["Subagents", (s) => costText(s.subagentCost)],
      ["Delegates", (s) => costText(s.delegateCost)],
      measuredWait ? ["Worked", workedOf] : ["Time", (s) => timeText(s.timeMs)],
      ["Elapsed", elapsedOf],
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
  if (spender.kind !== "unlabelled") {
    return spenderText(spender);
  }

  const name = `${spender.prefix}${WORK_NAMES[role]}`;

  return role === "host" ? name : `${name} (unlabelled)`;
};

/** One row per agent and stage. */
const agentRows = (data: ReportData, model: ReportModel) => {
  const entries = data.drivers.flatMap(({ value, spender }) =>
    value.groups.map((group) => ({ group, spender }))
  );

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
        tokens: sum(groups.map((g) => numberOf(g.tokens))) ?? 0,
        turns: countOf(groups.map((g) => numberOf(g.llmTurns))),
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
const slowestText = (slots: readonly RoundTimingRow[]) => {
  const slowest = slots.find((slot) => slot.critical);

  if (slowest === undefined) {
    return DASH;
  }

  const next = slots.filter((slot) => slot !== slowest);
  const slack = next.flatMap((slot) => numberOf(slot.slackMs) ?? []);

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
  summary,
}: ReportModel) => {
  const { roundRows, pastCap, choices, kinds } = reviewHealth;
  const accepted = kinds.filter((k) => k.accepted > 0);
  const runText = (run: number) => runPrefixOf(run, summary.runs);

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
      .toSorted((a, b) => (numberOf(b.wallMs) ?? 0) - (numberOf(a.wallMs) ?? 0))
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

// SECTION: recovery and slow actions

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
    (numberOf(count) ?? 0) > 0 ? [`${label} ${countText(count)}`] : []
  );

  const failed = numberOf(recovery.failedAttempts);
  const { quotaRefusals } = reviewHealth.yieldTotal;

  return [
    ...(failed !== undefined && failed > 0
      ? [
          `- ${countText(recovery.failedAttempts)} failed attempts, ${timeText(recovery.failedDriverMs)} of driver time`,
        ]
      : []),
    ...Object.entries(recovery.byCause).map(
      ([cause, { count, cost, partial, driverMs }]) =>
        `- ${cause}: ${plural(count, "launch")} (accepted ones included), ${partialText(cost, partial)}, driver ${timeText(driverMs)}`
    ),
    ...(other.length > 0 ? [`- ${other.join(", ")}`] : []),
    ...(quotaRefusals > 0
      ? [
          `- ${plural(quotaRefusals, "refusal")} before any response, counted as $0`,
        ]
      : []),
    ...slotRecoveryLines(reviewRecovery),
  ];
};

const actionLines = ({ phases, summary }: ReportModel) => {
  const actions = phases.filter((p) => p.phase !== ALL_PHASES);
  const msOf = (p: (typeof actions)[number]) => numberOf(p.wallMs) ?? 0;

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
        `- ${runPrefixOf(p.run, summary.runs)}${inline(p.phase)}: ${timeText(p.wallMs)}, ${plainText(p.outcome)}`
    ),
    ...(rest.length === 0
      ? []
      : ["", `${plural(rest.length, "more action")}: ${restTimeText(rest)}.`]),
  ];
};

/** The digest of one or more runs, and the whole model that `diagnostics.json` holds. */
export const renderDiagnostics = (
  input: readonly RunFacts[],
  pricer?: Pricer,
  comparison?: ComparisonValues,
  overridePricer?: OverridePricer
) => {
  const data = reportData(input, pricer, comparison, overridePricer);
  const model = reportModel(data);
  const runCount = data.runs.length;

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
      summaryLines(model, warnings)
    ),
    ...section(
      "Findings",
      "findings",
      data.findings.flatMap((f, i) => findingLines(f, i, runCount > 1))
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
      contextLines(model.contextSources)
    ),
    ...section("Reviewers", "reviewHealth.yields", reviewerLines(model)),
    ...roundLines(model),
    ...section(
      "Failed launches and retries",
      "recovery, reviewRecovery",
      recoveryLines(model)
    ),
    ...section(
      "Follow-ups",
      "followUps",
      followUpLines(model.followUps, runCount)
    ),
    ...section(
      "Verification",
      "verification",
      verificationLines(model.verification)
    ),
    ...section("Slow toolkit actions", "phases", actionLines(model)),
    ...section(
      "Grounding",
      "grounding",
      groundingLines(model.grounding, runCount)
    ),
  ].join("\n");

  return { text, model };
};
