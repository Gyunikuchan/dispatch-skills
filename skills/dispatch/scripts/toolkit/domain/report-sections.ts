import { sumCost } from "../../lib/pricing.ts";
import type { Cost, Pricer } from "../../lib/pricing.ts";
import { HOST_ROLES } from "../../lib/usage/rows.ts";
import type { CopilotEvidence, CoverageReason } from "../../lib/usage/rows.ts";
import {
  delegateCoverageOf,
  knownSourceNotes,
  measuredText,
  rateNotes,
} from "./cost-coverage.ts";
import { defined, opt } from "./defined.ts";
import { yieldRowKey } from "./diagnostics-facts.ts";
import type {
  InvocationFacts,
  PhaseFacts,
  RunFacts,
  SeverityCounts,
  YieldIssueFacts,
  YieldRowFacts,
} from "./diagnostics-facts.ts";
import { phaseName, reviewSubjectKey } from "./diagnostics-heuristics.ts";
import { LIST_CAPS } from "./diagnostics-types.ts";
import type {
  CountValue,
  GroundingRowValues,
  PastCapRowValues,
  PhaseRowValues,
  RetroObservation,
  ReviewHealthValues,
  ReviewRoundRowValues,
  ReviewYieldRowValues,
  ReviewYieldTotalValues,
  RoundTimingRowValues,
  RoundWorkloadRowValues,
  TokenPlatformRowValues,
  TokenStageRowValues,
} from "./diagnostics-types.ts";
import { DASH, NA } from "./format.ts";
import { reviewLabel, reviewRoundsOf } from "./recovery.ts";
import {
  NOT_APPLICABLE_TEXT,
  UNAVAILABLE_COUNT,
  UNAVAILABLE_TEXT,
  capList,
  costValueOf,
  countCell,
  countOf,
  reviewerCountOf,
} from "./report-values.ts";
import { ROLE_NAMES, stageRank } from "./report-vocabulary.ts";
import type { ResponseEvidence } from "./response-rows.ts";
import { responseTableGroups } from "./response-rows.ts";
import { roundSpanOf, timingSlotsOf } from "./round-timing.ts";
import { billedTokens, measured, sum, totals } from "./usage-math.ts";
import type { UsageSample } from "./usage-math.ts";
import {
  costsOf,
  invocationUnits,
  unitGroupsOf,
  unitSamples,
} from "./usage-units.ts";
import type { Unit, unitGroupOf } from "./usage-units.ts";

const addSeverities = (total: SeverityCounts, counts: SeverityCounts) => {
  total.MUST += counts.MUST;
  total.SHOULD += counts.SHOULD;
  total.CONSIDER += counts.CONSIDER;
};

interface Foldable {
  units: readonly Unit[];
  tokens: number;
  key: string;
}

export const FOLD_ORDER = [
  "responses",
  "timing",
  "workload",
  "copilot",
  "phase",
  "stage",
  "platform",
  "health",
  "yield",
  "tiers",
] as const;

export type FoldTable = (typeof FOLD_ORDER)[number];

export type Fold = Partial<Record<FoldTable, number>>;

/** Keeps the `keep` best-ranked rows (high cost, low cost, tokens, key; unpriced counts 0) in normal order and merges the rest into one trailing row. */
export const foldTable = <R extends Foldable>(
  rows: readonly R[],
  keep: number | undefined,
  merge: (rest: R[]) => R,
  pinned: (row: R) => boolean = () => false
) => {
  const free = rows.filter((r) => !pinned(r));

  if (keep === undefined || keep >= free.length) {
    return [...rows];
  }

  const best = free
    .map((r) => ({ r, c: sumCost(r.units.flatMap((u) => u.cost ?? [])) }))
    .toSorted(
      (a, b) =>
        b.c.high - a.c.high ||
        b.c.low - a.c.low ||
        b.r.tokens - a.r.tokens ||
        (a.r.key < b.r.key ? -1 : 1)
    );

  const kept = new Set(best.slice(0, keep).map(({ r }) => r));

  return [
    ...rows.filter((r) => pinned(r) || kept.has(r)),
    merge(free.filter((r) => !kept.has(r))),
  ];
};

export const smaller = (rest: readonly unknown[]) =>
  `${rest.length} smaller rows`;

type PhaseRow = Foldable & {
  run: number;
  label: string;
  phase: string;
  outcome?: string;
  wallMs: number | undefined;
  items: readonly InvocationFacts[];
  pinned: boolean;
};

const overviewPhase = (p: PhaseFacts) => {
  if (reviewSubjectKey(p.key) !== undefined) {
    return `${p.name} · ${p.key}`;
  }

  return p.key === p.name || p.key === p.name.replaceAll(" ", "-")
    ? p.name
    : `${p.name} · ${p.key}`;
};

/** A row's runtime: the summed span of its launches, a lower bound when some launch has none, unavailable when none has. */
const yieldRuntimeOf = (
  launches: number,
  untimed: number,
  ms: number
): CountValue => {
  if (untimed === launches) {
    return UNAVAILABLE_COUNT;
  }

  return untimed
    ? { state: "lowerBound", value: ms, unmeasured: untimed }
    : { state: "exact", value: ms };
};

/** The value of the `Cost / accepted` cell: no meaning on a tool row or with no accepted finding. */
const costPerAcceptedValueOf = (
  accepted: number,
  isToolRow: boolean,
  totalCost: Cost
): ReviewYieldRowValues["costPerAccepted"] => {
  if (isToolRow || accepted === 0) {
    return { state: "notApplicable" };
  }

  return totalCost.priced
    ? { low: totalCost.low / accepted, high: totalCost.high / accepted }
    : { state: "unavailable" };
};

/** A usage group of the stage token table; a merged row carries its own coverage text. */
const tokenRowOf = (g: ReturnType<typeof unitGroupOf>) => ({
  ...g,
  samples: unitSamples(g.units),
  measured: g.units.filter((u) => u.usage).length,
  launched: g.units.length,
  coverageReasons: new Set(g.units.flatMap((u) => u.coverage ?? [])),
  costNotes: new Set<string>(
    g.units.flatMap((u) => [...(u.cost?.reasons ?? [])])
  ),
});

export type TokenRow = ReturnType<typeof tokenRowOf> & { coverage?: string };

type PlatformRow = Foldable & {
  platform: string;
  samples: UsageSample[];
  segments: string[];
  costNotes: string[];
};

export const configuredModelOf = (
  model: string,
  configured: boolean | undefined,
  advisor?: boolean
) => {
  if (model === DASH) {
    return DASH;
  }

  const label = configured === true ? `${model} (configured)` : model;

  return advisor === true ? `${label} (advisor)` : label;
};

export const coverageRow = (r: TokenRow) =>
  [
    r.coverage ??
      (r.role === "delegate"
        ? measuredText(r.measured, r.launched, r.coverageReasons)
        : DASH),
    ...knownSourceNotes(r.units),
  ].join(" · ");

export const costNotesOf = (r: TokenRow) => [
  ...r.costNotes,
  ...rateNotes(r.units),
];

/** The token classes of a row's usage samples; a class the samples lack is unavailable. */
const tokenClassesOf = (samples: UsageSample[]) => {
  const t = totals(samples);

  return {
    input: countCell(t?.input),
    cacheRead: countCell(t?.cacheRead),
    cacheWrite: countCell(t?.cacheWrite),
    output: countCell(t?.output),
    reasoning: countCell(t?.reasoning),
  };
};

/** The rows and list cuts of the sections below the Summary; `diagnostics-render.ts` formats them per fold. */
// oxlint-disable-next-line eslint/complexity -- section rows branch per run phase shape, review record presence, and unit-row coverage.
export const sectionsOf = (
  runs: readonly RunFacts[],
  responses: readonly ResponseEvidence[],
  grounding: readonly (RetroObservation & { run: number })[],
  runUnits: readonly (readonly Unit[])[],
  pricer?: Pricer
) => {
  const allUnits = runUnits.flat();
  const phaseRows: PhaseRow[] = [];

  for (const [index, run] of runs.entries()) {
    const label = `${index + 1} · ${run.verb ?? DASH} · ${run.level ?? DASH}`;
    // A phase row holds delegate units only: host and subagent spend has no recorded phase, so the Stage table carries it.
    const units = defined(runUnits[index]).filter((u) => u.role === "delegate");

    const mkRow = (
      phase: string,
      outcome: string | undefined,
      wallMs: number | undefined,
      items: readonly InvocationFacts[],
      own: readonly Unit[],
      key?: string
    ) => ({
      run: index + 1,
      label,
      phase,
      ...opt("outcome", outcome),
      wallMs,
      items,
      units: own,
      tokens: totals(unitSamples(own))?.all ?? 0,
      key: `${index}\0${key ?? ""}`,
      pinned: key === undefined,
    });

    phaseRows.push(
      ...run.phases.map((p) =>
        mkRow(
          overviewPhase(p),
          p.outcome,
          p.wallMs,
          run.invocations.filter((i) => i.phase === p.key),
          units.filter((u) => u.phase === p.key),
          p.key
        )
      )
    );

    const known = (phase: string | undefined) =>
      run.phases.some((p) => p.key === phase);

    const unmatched = run.invocations.filter((i) => !known(i.phase));
    const before = units.filter((u) => !known(u.phase));

    if (before.length) {
      phaseRows.push(
        mkRow("unattributed phase", undefined, undefined, unmatched, before)
      );
    }

    if (run.phases.length !== 1 || unmatched.length || before.length) {
      phaseRows.push(
        mkRow(
          "all phases",
          run.outcome,
          sum(run.phases.map((p) => p.wallMs)),
          run.invocations,
          units
        )
      );
    }
  }

  const mergePhases = (rest: PhaseRow[]) => ({
    run: rest[0]?.run ?? 0,
    label: DASH,
    phase: smaller(rest),
    wallMs: sum(rest.map((r) => r.wallMs)),
    items: rest.flatMap((r) => r.items),
    units: rest.flatMap((r) => r.units),
    tokens: 0,
    key: "",
    pinned: false,
  });

  const tokenRows: TokenRow[] = unitGroupsOf(allUnits)
    .map(tokenRowOf)
    .toSorted(
      (a, b) =>
        stageRank(a.stage) - stageRank(b.stage) ||
        a.platform.localeCompare(b.platform) ||
        ROLE_NAMES.indexOf(a.role) - ROLE_NAMES.indexOf(b.role) ||
        a.model.localeCompare(b.model) ||
        a.effort.localeCompare(b.effort)
    );

  const platforms = new Set([
    ...tokenRows.map((r) => r.platform),
    ...runs.flatMap((r) => (r.hostUsages ?? []).map((h) => h.platform ?? DASH)),
    ...allUnits.map((u) => u.platform),
  ]);

  const platformRows: PlatformRow[] = [];

  for (const platform of [...platforms].toSorted()) {
    const selected = tokenRows.filter((r) => r.platform === platform);

    const hosts = runs.flatMap((r) =>
      (r.hostUsages ?? []).filter((h) => (h.platform ?? DASH) === platform)
    );

    const segments: string[] = [];

    for (const role of HOST_ROLES) {
      const roleRows = selected.filter((r) => r.role === role);

      const roleNotes = hosts.flatMap((h) =>
        Object.entries(h.notes?.[role] ?? {})
      );

      const aggregated = new Map<string, number>();

      for (const [key, n] of roleNotes) {
        aggregated.set(key, (aggregated.get(key) ?? 0) + n);
      }

      const noteText = aggregated.size
        ? ` (${[...aggregated].map(([key, n]) => `${key} ${n}`).join(", ")})`
        : "";

      if (role === "host" && hosts.length) {
        const reasons = [
          ...new Set(
            hosts.flatMap((h) => (h.unavailable ? [h.unavailable] : []))
          ),
        ];

        if (roleRows.length) {
          segments.push(`host measured${noteText}`);
        }

        if (reasons.length) {
          segments.push(
            `host unavailable: ${reasons.join(", ")}${roleRows.length ? "" : noteText}`
          );
        } else if (!roleRows.length) {
          segments.push(`host unavailable: no usage records${noteText}`);
        }
      }

      if (role === "subagent" && (roleRows.length || aggregated.size)) {
        segments.push(
          `${roleRows.length ? "subagents measured" : "subagents not measured"}${noteText}`
        );
      }
    }

    const delegates = runs
      .flatMap((r) => r.invocations)
      .filter(
        (i) => i.platform === platform && i.surface === "cli" && i.launched
      );

    if (delegates.length) {
      segments.push(`delegates ${delegateCoverageOf(delegates)}`);
    }

    const mine = allUnits.filter((u) => u.platform === platform);

    const costNotes = [
      ...new Set(mine.flatMap((u) => [...(u.cost?.reasons ?? [])])),
    ];

    const samples = selected.flatMap((r) => r.samples);
    platformRows.push({
      platform,
      samples,
      segments,
      costNotes,
      units: mine,
      tokens: samples.reduce(
        (n, s) => n + billedTokens(s.usage, s.reasoningInOutput),
        0
      ),
      key: platform,
    });
  }

  const mergePlatforms = (rest: PlatformRow[]) => ({
    platform: smaller(rest),
    samples: rest.flatMap((r) => r.samples),
    segments: [...new Set(rest.flatMap((r) => r.segments))],
    costNotes: [...new Set(rest.flatMap((r) => r.costNotes))],
    units: rest.flatMap((r) => r.units),
    tokens: 0,
    key: "",
  });

  const mergeStages = (rest: TokenRow[]): TokenRow => {
    const delegates = rest.filter((r) => r.role === "delegate");

    const covReasons = new Set(rest.flatMap((r) => [...r.coverageReasons]));

    return {
      stage: smaller(rest),
      platform: DASH,
      role: DASH,
      model: DASH,
      effort: DASH,
      configured: false,
      advisor: false,
      samples: rest.flatMap((r) => r.samples),
      measured: 0,
      launched: 0,
      coverageReasons: new Set<CoverageReason>(),
      costNotes: new Set(rest.flatMap((r) => [...r.costNotes])),
      units: rest.flatMap((r) => r.units),
      tokens: 0,
      key: "",
      coverage: delegates.length
        ? measuredText(
            delegates.reduce((n, r) => n + r.measured, 0),
            delegates.reduce((n, r) => n + r.launched, 0),
            covReasons
          )
        : [...covReasons].join(", ") || DASH,
    };
  };

  // Review health data: issue keys are run-unique, so the runs' yield facts merge by union.
  const yieldBuckets = new Map<
    string,
    {
      row: YieldRowFacts;
      units: Unit[];
      held: Set<string>;
      runtimeMs: number;
      untimed: number;
      rounds: number;
      raised: SeverityCounts;
      attempts: YieldRowFacts["attempts"][number][];
    }
  >();

  const yieldIssues = new Map<string, YieldIssueFacts>();

  for (const run of runs) {
    const buckets = (run.reviewYield?.rows ?? []).map((row) => {
      const key = yieldRowKey(row);

      const bucket = yieldBuckets.get(key) ?? {
        row,
        units: [],
        held: new Set<string>(),
        runtimeMs: 0,
        untimed: 0,
        rounds: 0,
        raised: { MUST: 0, SHOULD: 0, CONSIDER: 0 },
        attempts: [],
      };

      yieldBuckets.set(key, bucket);
      bucket.attempts.push(...row.attempts);
      bucket.rounds += row.rounds;
      addSeverities(bucket.raised, row.raised);

      for (const attempt of row.attempts) {
        bucket.units.push(
          ...invocationUnits(
            {
              ...attempt,
              platform: row.platform,
              model: row.model ?? DASH,
              effort: row.effort,
            },
            "code review",
            undefined,
            pricer,
            run.startedAt
          )
        );

        const span =
          attempt.startMs === undefined || attempt.endMs === undefined
            ? -1
            : attempt.endMs - attempt.startMs;

        if (span < 0) {
          bucket.untimed += 1;
        } else {
          bucket.runtimeMs += span;
        }
      }

      return bucket;
    });

    for (const issue of run.reviewYield?.issues ?? []) {
      yieldIssues.set(issue.canonical, issue);

      for (const index of issue.rows) {
        buckets[index]?.held.add(issue.canonical);
      }
    }
  }

  const holders = new Map<string, number>();

  for (const { held } of yieldBuckets.values()) {
    for (const key of held) {
      holders.set(key, (holders.get(key) ?? 0) + 1);
    }
  }

  const rulingCount = (
    keys: Iterable<string>,
    ruling: "accepted" | "rejected"
  ) =>
    [...keys].filter((key) => yieldIssues.get(key)?.ruling === ruling).length;

  const yieldEntries = [...yieldBuckets.values()]
    .map((bucket) => {
      const { row, units, held, runtimeMs, untimed, attempts } = bucket;
      const isToolRow = row.kind === "tool";
      const totalCost = sumCost(units.flatMap((u) => u.cost ?? []));
      const accepted = rulingCount(held, "accepted");
      const exclusive = [...held].filter((key) => holders.get(key) === 1);

      const costPartial =
        attempts.some((a) => a.usage === undefined) ||
        units.some((u) => (u.coverage?.length ?? 0) > 0) ||
        units.some((u) => u.cost !== undefined && !u.cost.priced);

      const value: ReviewYieldRowValues = {
        platform:
          row.kind === "native" ? `${row.platform} (native)` : row.platform,
        model: isToolRow ? NA : (row.model ?? DASH),
        effort: row.effort ?? (isToolRow ? NA : DASH),
        unique: held.size,
        exclusive: exclusive.length,
        shared: held.size - exclusive.length,
        rounds: isToolRow
          ? { state: "notApplicable" }
          : { state: "exact", value: bucket.rounds },
        raised: isToolRow ? { state: "notApplicable" } : bucket.raised,
        accepted,
        rejected: rulingCount(held, "rejected"),
        runtimeMs: isToolRow
          ? { state: "notApplicable" }
          : yieldRuntimeOf(attempts.length, untimed, runtimeMs),
        cost: isToolRow ? { state: "notApplicable" } : costValueOf(totalCost),
        costPartial: totalCost.priced && costPartial,
        costPerAccepted: costPerAcceptedValueOf(accepted, isToolRow, totalCost),
      };

      return { units, totalCost, value };
    })
    .toSorted(
      (a, b) =>
        b.value.unique - a.value.unique ||
        b.value.accepted - a.value.accepted ||
        a.value.platform.localeCompare(b.value.platform) ||
        a.value.model.localeCompare(b.value.model) ||
        a.value.effort.localeCompare(b.value.effort)
    );

  const raisedTotal = { MUST: 0, SHOULD: 0, CONSIDER: 0 };

  for (const bucket of yieldBuckets.values()) {
    addSeverities(raisedTotal, bucket.raised);
  }

  const yieldTotal: ReviewYieldTotalValues = {
    unique: holders.size,
    raised: raisedTotal,
    accepted: rulingCount(holders.keys(), "accepted"),
    rejected: rulingCount(holders.keys(), "rejected"),
    unresolvedDuplicates: runs.reduce(
      (n, run) => n + (run.yieldIssues?.unresolved ?? 0),
      0
    ),
  };

  const timing = runs.flatMap((run, idx) =>
    (run.roundTiming ?? []).map((t) => ({ ...t, run: idx + 1 }))
  );

  const workload = runs.flatMap((run, idx) =>
    (run.roundWorkload ?? []).map((w) => ({ ...w, run: idx + 1 }))
  );

  const reviews = runs.flatMap((run) => run.reviews);

  const hasReviewHealth =
    reviews.length > 0 ||
    timing.length > 0 ||
    workload.length > 0 ||
    yieldEntries.length > 0 ||
    runs.some((run) => (run.reviewChoices?.length ?? 0) > 0);

  const pastCapRows: PastCapRowValues[] = [];
  const reviewKeys = new Set<string>();

  const roundEntries: {
    run: number;
    review: string;
    round: number;
    totalRounds: number;
    wallMs: number | undefined;
    lowerBound: boolean;
    hostTurns?: number;
    reviewerTurns?: number;
    reviewerTurnsUnmeasured?: number;
    accepted?: number;
    rejected?: number;
    recurring?: number;
  }[] = [];

  for (const [runIndex, run] of runs.entries()) {
    for (const {
      key: rk,
      reviews: rList,
      timed: tList,
      worked: wList,
      rounds: roundNums,
      cap,
    } of reviewRoundsOf(run)) {
      reviewKeys.add(`${runIndex}\0${rk}`);
      const totalRounds = Math.max(...roundNums);
      const review = reviewLabel(run, rk);

      const pastCap = roundNums.filter((rn) => cap !== undefined && rn > cap);

      if (cap !== undefined && pastCap.length) {
        const causes = capList(
          pastCap.map((rn) => ({
            round: rn,
            cause: rList.find((r) => r.round === rn)?.cause ?? "unrecorded",
          })),
          LIST_CAPS.entriesPerLine
        );

        pastCapRows.push({
          run: runIndex + 1,
          review,
          cap,
          rounds: causes.kept,
          omittedEntries: causes.omitted,
        });
      }

      for (const rn of roundNums) {
        const rev = rList.find((r) => r.round === rn);
        const wl = wList.find((w) => w.round === rn);
        const tm = tList.find((t) => t.round === rn);
        const span = tm && roundSpanOf(tm);

        roundEntries.push({
          run: runIndex + 1,
          review,
          round: rn,
          totalRounds,
          wallMs: span?.wallMs,
          lowerBound: span?.lowerBound ?? false,
          ...opt("hostTurns", wl?.hostTurns),
          ...opt("reviewerTurns", wl?.reviewerTurns),
          ...opt("reviewerTurnsUnmeasured", wl?.reviewerTurnsUnmeasured),
          ...opt("accepted", rev?.accepted),
          ...opt("rejected", rev?.rejected),
          ...opt("recurring", rev?.recurring),
        });
      }
    }
  }

  const pastCapCut = capList(pastCapRows, LIST_CAPS.roundsPastCapLines);

  // Fix choices and Step-backs lines interleave in print order; each kind keeps its own line cap.
  const choiceLines = runs.flatMap((run, runIndex) =>
    (run.reviewChoices ?? []).flatMap((choice) => {
      const review = reviewLabel(run, choice.phase);

      const steps = capList(
        choice.stepBacks.map((s) => ({ round: s.round, outcome: s.outcome })),
        LIST_CAPS.entriesPerLine
      );

      return [
        ...(choice.proposed || choice.alternative
          ? [
              {
                kind: "fix" as const,
                row: {
                  kind: "fix" as const,
                  run: runIndex + 1,
                  review,
                  proposed: choice.proposed,
                  alternative: choice.alternative,
                },
              },
            ]
          : []),
        ...(choice.stepBacks.length
          ? [
              {
                kind: "step-backs" as const,
                row: {
                  kind: "step-backs" as const,
                  run: runIndex + 1,
                  review,
                  steps: steps.kept,
                  omittedEntries: steps.omitted,
                },
              },
            ]
          : []),
      ];
    })
  );

  const fixCut = capList(
    choiceLines.filter((line) => line.kind === "fix"),
    LIST_CAPS.fixChoiceLines
  );

  const stepBackCut = capList(
    choiceLines.filter((line) => line.kind === "step-backs"),
    LIST_CAPS.stepBackLines
  );

  // Line objects are compared by identity: each kept line is one object of `choiceLines`.
  const keptChoices = new Set([...fixCut.kept, ...stepBackCut.kept]);

  const roundRows = roundEntries.map((e): ReviewRoundRowValues => ({
    run: e.run,
    review: e.review,
    round: e.round,
    totalRounds: e.totalRounds,
    wallMs: countOf([e.wallMs]),
    lowerBound: e.lowerBound,
    hostTurns: countOf([e.hostTurns]),
    reviewerTurns: reviewerCountOf([e]),
    accepted: countOf([e.accepted]),
    rejected: countOf([e.rejected]),
    recurring: countOf([e.recurring]),
  }));

  // The header counts of the Review health section, shared by its text and its JSON.
  const reviewHeader = {
    reviews: reviewKeys.size,
    rounds: roundEntries.length,
    hostTurns: countOf(roundEntries.map((e) => e.hostTurns)),
    reviewerTurns: reviewerCountOf(roundEntries),
  };

  const groundingCut = capList(grounding, LIST_CAPS.groundingRows);

  const responseAgentRows = responseTableGroups(
    responses,
    true,
    pricer,
    runUnits.flat()
  );

  return {
    phaseRows,
    mergePhases,
    tokenRows,
    mergeStages,
    platformRows,
    mergePlatforms,
    yieldEntries,
    yieldTotal,
    timing,
    workload,
    hasReviewHealth,
    pastCapCut,
    choiceLines,
    keptChoices,
    roundRows,
    reviewHeader,
    reviewHealthValues: (fold: Fold): ReviewHealthValues => ({
      ...reviewHeader,
      roundRows: roundRows.slice(0, fold.health),
      yields: yieldEntries.slice(0, fold.yield).map((y) => y.value),
      yieldTotal,
      pastCap: pastCapCut.kept,
      choices: choiceLines.flatMap((line) =>
        keptChoices.has(line) ? [line.row] : []
      ),
    }),
    groundingCut,
    groundingValues: groundingCut.kept.map((g): GroundingRowValues => ({
      run: g.run,
      phase: g.id.slice("grounding-".length),
      evidence: g.evidence,
      assessment: g.impact,
      proposedChange: g.proposedFix,
    })),
    platformValues: (fold: Fold): TokenPlatformRowValues[] =>
      foldTable(platformRows, fold.platform, mergePlatforms).map((r) => ({
        platform: r.platform,
        ...tokenClassesOf(r.samples),
        coverage:
          [...r.segments, ...knownSourceNotes(r.units)].join(" · ") || DASH,
        costNotes: [...r.costNotes, ...rateNotes(r.units)],
        cost: costValueOf(sumCost(costsOf(r.units))),
      })),
    stageValues: (fold: Fold): TokenStageRowValues[] =>
      foldTable(tokenRows, fold.stage, mergeStages).map((r) => ({
        stage: r.stage,
        platform: r.platform,
        role: r.role,
        model: configuredModelOf(r.model, r.configured, r.advisor),
        effort:
          r.effort === DASH
            ? UNAVAILABLE_TEXT
            : { state: "value", value: r.effort },
        ...tokenClassesOf(r.samples),
        coverage: coverageRow(r),
        costNotes: costNotesOf(r),
        cost: costValueOf(sumCost(costsOf(r.units))),
      })),
    phaseValues: (fold: Fold): PhaseRowValues[] =>
      foldTable(phaseRows, fold.phase, mergePhases, (r) => r.pinned).map(
        (r) => {
          const t = tokenClassesOf(unitSamples(r.units));

          return {
            run: r.run,
            phase: r.phase,
            outcome:
              r.outcome === undefined
                ? UNAVAILABLE_TEXT
                : { state: "value", value: r.outcome },
            wallMs: countCell(r.wallMs),
            // NOTE: schema version 5 names these three times, which no capture records.
            driverMs: UNAVAILABLE_COUNT,
            hostMs: UNAVAILABLE_COUNT,
            userMs: UNAVAILABLE_COUNT,
            invocations: r.items.length,
            input: t.input,
            cacheRead: t.cacheRead,
            cacheWrite: t.cacheWrite,
            output: t.output,
            coverage: delegateCoverageOf(r.items),
            cost: costValueOf(sumCost(costsOf(r.units))),
          };
        }
      ),
    timingValues: (fold: Fold): RoundTimingRowValues[] =>
      timing.slice(0, fold.timing).flatMap((round) =>
        timingSlotsOf(round).map((slot) => ({
          run: round.run,
          review: round.review,
          round: round.round,
          slot: slot.slot,
          startOffsetMs: countCell(slot.startOffsetMs),
          wallMs: countCell(slot.wallMs),
          slackMs: countCell(slot.slackMs),
          critical: slot.critical,
          lowerBound: slot.lowerBound,
          unmeasured: slot.unmeasured
            ? { state: "value", value: slot.unmeasured }
            : NOT_APPLICABLE_TEXT,
        }))
      ),
    workloadValues: (fold: Fold): RoundWorkloadRowValues[] =>
      workload.slice(0, fold.workload).map((round) => ({
        run: round.run,
        review: round.review,
        round: round.round,
        kind: round.kind ?? DASH,
        callsTotal: countCell(round.calls?.total),
        hostTokens: countCell(round.calls ? round.hostTokens : undefined),
        hostTurns: countCell(round.hostTurns),
        reviewerTurns: reviewerCountOf([round]),
      })),
    responseAgentRows,
    omitted: {
      groundingRows: groundingCut.omitted,
      roundsPastCapLines: pastCapCut.omitted,
      fixChoiceLines: fixCut.omitted,
      stepBackLines: stepBackCut.omitted,
    },
    counts: {
      responses: responseAgentRows.length,
      timing: timing.length,
      workload: workload.length,
      health: roundRows.length,
      yield: yieldEntries.length,
      stage: tokenRows.length,
      phase: phaseRows.filter((r) => !r.pinned).length,
      platform: platformRows.length,
    },
  };
};

export type Sections = ReturnType<typeof sectionsOf>;

/** Copilot accounting rows: host rows of Copilot runs, then the actors of each measured Copilot invocation. */
export const copilotRowsOf = (runs: readonly RunFacts[]) => {
  const values: {
    stage: string;
    role: string;
    agent?: string | undefined;
    model: string;
    effort?: string | null | undefined;
    depth?: number | undefined;
    copilot?: CopilotEvidence | undefined;
  }[] = [];

  for (const run of runs) {
    for (const record of run.hostUsages ?? []) {
      if (record.platform === "copilot") {
        for (const r of record.rows) {
          values.push({ ...r, depth: r.maxDepth });
        }
      }
    }

    for (const i of run.invocations) {
      if (i.platform === "copilot" && measured(i)) {
        const actors = i.usage?.actors ?? [];

        if (actors.length > 0) {
          for (const a of actors) {
            values.push({ ...a, stage: phaseName(run, i.phase) });
          }
        } else {
          values.push({
            stage: phaseName(run, i.phase),
            role: "delegate",
            model: i.model,
            effort: i.effort,
            copilot: i.usage?.copilot,
          });
        }
      }
    }
  }

  return values;
};
