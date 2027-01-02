import { sumCost } from "../../lib/cost.ts";
import type { Cost } from "../../lib/cost.ts";
import type { OverridePricer, Pricer } from "../../lib/pricing.ts";
import { HOST_ROLES } from "../../lib/usage/store.ts";
import type { CallEvidence } from "../../lib/usage/store.ts";
import {
  delegateCoverageOf,
  knownSourceNotes,
  measuredText,
  rateNotes,
} from "./cost-coverage.ts";
import { byCost } from "./cost-drivers.ts";
import { defined, opt } from "./defined.ts";
import type {
  InvocationFacts,
  PhaseFacts,
  RoundWorkload,
  RunFacts,
  YieldIssueFacts,
  YieldRowFacts,
} from "./diagnostics-facts.ts";
import { DASH } from "./format.ts";
import {
  couldSpend,
  isFreeRefusal,
  measured,
  yieldRowKey,
  yieldRowOf,
} from "./launch-facts.ts";
import { phaseName, reviewSubjectKey } from "./phase-names.ts";
import { reviewRoundsOf } from "./recovery.ts";
import {
  NOT_APPLICABLE_COUNT,
  NOT_APPLICABLE_TEXT,
  costValueOf,
  countCell,
  countOf,
  reviewerCountOf,
  textOf,
} from "./report-values.ts";
import type { CostValue, CountValue } from "./report-values.ts";
import { ROLE_NAMES, configuredModelOf } from "./report-vocabulary.ts";
import type { ResponseEvidence } from "./response-rows.ts";
import { responseTableRows } from "./response-rows.ts";
import { roundSpanOf, timingSlotsOf } from "./round-timing.ts";
import type { RoundTiming } from "./round-timing.ts";
import { byRulingState, noSeverities } from "./severity.ts";
import type {
  DecisiveRuling,
  RulingState,
  SeverityCounts,
} from "./severity.ts";
import { isUnattributed, stageRank } from "./stages.ts";
import { billedTokens, sum, totals } from "./usage-math.ts";
import type { UsageSample } from "./usage-math.ts";
import {
  costsOf,
  hasPartialCost,
  unitGroupsOf,
  unrecordedOf,
  unitSamples,
} from "./usage-units.ts";
import type { Unit } from "./usage-units.ts";

const addSeverities = (total: SeverityCounts, counts: SeverityCounts) => {
  total.MUST += counts.MUST;
  total.SHOULD += counts.SHOULD;
  total.CONSIDER += counts.CONSIDER;
};

interface Ranked {
  units: readonly Unit[];
  tokens: number;
}

/** The row that sums the other phase rows of its run. */
export const ALL_PHASES = "all phases";

interface PhaseRow {
  units: readonly Unit[];
  run: number;
  phase: string;
  outcome?: string;
  wallMs: number | undefined;
  items: readonly InvocationFacts[];
}

const overviewPhase = (run: RunFacts, p: PhaseFacts) => {
  if (reviewSubjectKey(p.key) !== undefined) {
    return phaseName(run, p.key);
  }

  return p.key === p.name || p.key === p.name.replaceAll(" ", "-")
    ? p.name
    : `${p.name} · ${p.key}`;
};

export const costPerAcceptedValueOf = (
  accepted: number,
  totalCost: Cost
): CostValue | { state: "notApplicable" } => {
  if (accepted === 0) {
    return { state: "notApplicable" };
  }

  return totalCost.priced
    ? { low: totalCost.low / accepted, high: totalCost.high / accepted }
    : { state: "unavailable" };
};

/** One round row of the review-health table. `cap` is set only on a round past it. `wallMs` is the round's span from its first start to its critical end; `lowerBound` marks a span that excludes an unmeasured slot. */
interface RoundRow extends Record<RulingState, CountValue> {
  run: number;
  review: string;
  round: number;
  cap?: number;
  wallMs: CountValue;
  lowerBound: boolean;
  raised: SeverityCounts | { state: "unavailable" };
  /** `notApplicable` in round 1, which follows no fix. */
  fromFixes: CountValue;
}

interface PastCapRow {
  run: number;
  review: string;
  cap: number;
  rounds: { round: number; cause: string }[];
}

type ReviewChoiceRow =
  | {
      kind: "fix";
      run: number;
      review: string;
      proposed: number;
      alternative: number;
    }
  | {
      kind: "step-backs";
      run: number;
      review: string;
      steps: { round: number; outcome: string }[];
    };

interface YieldBucket {
  row: YieldRowFacts;
  units: Unit[];
  held: Set<string>;
  spans: (number | undefined)[];
  rounds: number;
  raised: SeverityCounts;
  /** A launch without usage, or a native slot run without a subagent. */
  lacksUsage: boolean;
  /** Why each native slot run without a subagent has none. */
  gaps: string[];
}

const wallMsOf = ({ startMs, endMs }: InvocationFacts) =>
  startMs === undefined || endMs === undefined || endMs < startMs
    ? undefined
    : endMs - startMs;

/** What one run knows about the subagents of its native slot runs. */
interface RunSubagents {
  unitsByAgent: ReadonlyMap<string | undefined, readonly Unit[]>;
  /** The rows that name each subagent label. */
  claims: ReadonlyMap<string, ReadonlySet<string>>;
  /** The subagents that the row already counts. */
  counted: Set<string>;
}

/** A native slot run reads the units of its subagent; two rows that name one subagent both leave it out. */
const addNativeRun = (
  bucket: YieldBucket,
  attempt: InvocationFacts,
  { unitsByAgent, claims, counted }: RunSubagents
) => {
  const { hostAgent } = attempt;

  const shared =
    hostAgent !== undefined && (claims.get(hostAgent)?.size ?? 0) > 1;

  const agent = shared ? undefined : hostAgent;

  // Two slot runs that name one subagent count it once.
  if (agent !== undefined && counted.has(agent)) {
    return;
  }

  const own = agent === undefined ? [] : (unitsByAgent.get(agent) ?? []);

  if (agent !== undefined) {
    counted.add(agent);
  }

  if (own.length === 0) {
    bucket.lacksUsage = true;
    bucket.gaps.push(
      shared ? "shared subagent" : (attempt.hostAgentGap ?? "no label")
    );
  }

  bucket.units.push(...own);
  bucket.spans.push(shared ? undefined : wallMsOf(attempt));
};

const byUnitCost = (a: Ranked, b: Ranked) =>
  byCost(
    { cost: sumCost(costsOf(a.units)), tokens: a.tokens },
    { cost: sumCost(costsOf(b.units)), tokens: b.tokens }
  );

const tokenRowOf = (g: ReturnType<typeof unitGroupsOf>[number]) => ({
  ...g,
  samples: unitSamples(g.units),
  measured: g.units.filter((u) => u.usage).length,
  launched: g.units.length,
  coverageReasons: new Set(g.units.flatMap((u) => u.coverage ?? [])),
  costNotes: new Set<string>(
    g.units.flatMap((u) => [...(u.cost?.reasons ?? [])])
  ),
});

type TokenRow = ReturnType<typeof tokenRowOf>;

type PlatformRow = Ranked & {
  platform: string;
  samples: UsageSample[];
  segments: string[];
  costNotes: string[];
};

const coverageRow = (r: TokenRow) =>
  [
    r.role === "delegate"
      ? measuredText(r.measured, r.launched, r.coverageReasons)
      : DASH,
    ...knownSourceNotes(r.units),
  ].join(" · ");

const costNotesOf = (r: TokenRow) => [...r.costNotes, ...rateNotes(r.units)];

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

/** The token cells of a toolkit phase cover its delegate invocations only. */
const phaseValuesOf = (r: PhaseRow) => {
  const t = tokenClassesOf(unitSamples(r.units));

  return {
    run: r.run,
    phase: r.phase,
    outcome: textOf(r.outcome),
    wallMs: countCell(r.wallMs),
    invocations: r.items.length,
    input: t.input,
    cacheRead: t.cacheRead,
    cacheWrite: t.cacheWrite,
    output: t.output,
    coverage: delegateCoverageOf(r.items),
    cost: costValueOf(sumCost(costsOf(r.units))),
  };
};

const timingValuesOf = (round: RoundTiming, run: number, review: string) =>
  timingSlotsOf(round).map((slot) => ({
    run,
    review,
    round: round.round,
    slot: slot.slot,
    model: textOf(slot.model),
    startOffsetMs: countCell(slot.startOffsetMs),
    wallMs: countCell(slot.wallMs),
    slackMs: countCell(slot.slackMs),
    critical: slot.critical,
    /** The critical slot of a round with an unmeasured slot: the round's true critical slot may be an unmeasured one. */
    lowerBound: slot.lowerBound,
    unmeasured:
      slot.unmeasured === undefined
        ? NOT_APPLICABLE_TEXT
        : textOf(slot.unmeasured),
  }));

export type RoundTimingRow = ReturnType<typeof timingValuesOf>[number];

const workloadRowOf = (round: RoundWorkload, run: number, review: string) => ({
  run,
  review,
  round: round.round,
  kind: round.kind ?? DASH,
  callsTotal: countCell(round.calls),
  hostTokens: countCell(
    round.calls === undefined ? undefined : round.hostTokens
  ),
  hostTurns: countCell(round.hostTurns),
  reviewerTurns: reviewerCountOf([round]),
});

// oxlint-disable-next-line eslint/complexity -- section rows branch per run phase shape, review record presence, and unit-row coverage.
export const sectionsOf = (
  runs: readonly RunFacts[],
  responses: readonly ResponseEvidence[],
  runUnits: readonly (readonly Unit[])[],
  pricer?: Pricer,
  overridePricer?: OverridePricer
) => {
  const allUnits = runUnits.flat();
  const phaseRows: PhaseRow[] = [];

  for (const [index, run] of runs.entries()) {
    // A phase row holds delegate units only: host and subagent spend has no recorded phase, so the Stage table carries it.
    const units = defined(runUnits[index]).filter((u) => u.role === "delegate");

    const mkRow = (
      phase: string,
      outcome: string | undefined,
      wallMs: number | undefined,
      items: readonly InvocationFacts[],
      own: readonly Unit[]
    ) => ({
      run: index + 1,
      phase,
      ...opt("outcome", outcome),
      wallMs,
      items,
      units: own,
    });

    phaseRows.push(
      ...run.phases.map((p) =>
        mkRow(
          overviewPhase(run, p),
          p.outcome,
          p.wallMs,
          run.invocations.filter((i) => i.phase === p.key),
          units.filter((u) => u.launch?.phase === p.key)
        )
      )
    );

    const known = (phase: string | undefined) =>
      run.phases.some((p) => p.key === phase);

    const unmatched = run.invocations.filter((i) => !known(i.phase));
    const before = units.filter((u) => !known(u.launch?.phase));

    if (before.length) {
      phaseRows.push(
        mkRow("unattributed phase", undefined, undefined, unmatched, before)
      );
    }

    if (run.phases.length !== 1 || unmatched.length || before.length) {
      phaseRows.push(
        mkRow(
          ALL_PHASES,
          run.outcome,
          sum(run.phases.map((p) => p.wallMs)),
          run.invocations,
          units
        )
      );
    }
  }

  const tokenRows: TokenRow[] = unitGroupsOf(allUnits)
    .map(tokenRowOf)
    .toSorted(
      (a, b) =>
        stageRank(a.stage) - stageRank(b.stage) ||
        a.platform.localeCompare(b.platform) ||
        ROLE_NAMES.indexOf(a.role) - ROLE_NAMES.indexOf(b.role) ||
        a.model.localeCompare(b.model) ||
        a.effort.localeCompare(b.effort)
    )
    .toSorted(
      (a, b) =>
        Number(isUnattributed(a.stage)) - Number(isUnattributed(b.stage)) ||
        byUnitCost(a, b)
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
      .filter((i) => i.platform === platform && couldSpend(i));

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
        (n, s) => n + billedTokens(s.usage, s.platform),
        0
      ),
    });
  }

  platformRows.sort(byUnitCost);

  // Review health data: issue keys are run-unique, so the runs' yield facts merge by union.
  const yieldBuckets = new Map<string, YieldBucket>();

  const yieldIssues = new Map<string, YieldIssueFacts>();
  /** The reviewers of each finding, by row key. */
  const findingReviewers = new Map<string, readonly string[]>();

  for (const [runIndex, run] of runs.entries()) {
    const attemptsByRow = Map.groupBy(run.invocations, (i) => {
      const row = yieldRowOf(i);

      return row && yieldRowKey(row);
    });

    const ownUnits = defined(runUnits[runIndex]);

    // These units are read here and counted in the run total once, as subagent units.
    const unitsByAgent = Map.groupBy(
      ownUnits.filter((u) => u.role === "subagent"),
      (u) => u.agent
    );

    const claims = new Map<string, Set<string>>();

    for (const [key, attempts] of attemptsByRow) {
      for (const { hostAgent } of attempts) {
        if (key !== undefined && hostAgent !== undefined) {
          claims.set(hostAgent, (claims.get(hostAgent) ?? new Set()).add(key));
        }
      }
    }

    const buckets = (run.reviewYield?.rows ?? []).map((row) => {
      const key = yieldRowKey(row);

      const bucket = yieldBuckets.get(key) ?? {
        row,
        units: [],
        held: new Set<string>(),
        spans: [],
        rounds: 0,
        raised: noSeverities(),
        lacksUsage: false,
        gaps: [],
      };

      yieldBuckets.set(key, bucket);
      bucket.rounds += row.rounds;
      addSeverities(bucket.raised, row.raised);

      const counted = new Set<string>();

      for (const attempt of attemptsByRow.get(key) ?? []) {
        if (attempt.surface === "native") {
          addNativeRun(bucket, attempt, {
            unitsByAgent,
            claims,
            counted,
          });
        } else {
          bucket.lacksUsage ||= attempt.usage === undefined;
          bucket.units.push(...ownUnits.filter((u) => u.launch === attempt));
          bucket.spans.push(wallMsOf(attempt));
        }
      }

      return bucket;
    });

    for (const issue of run.reviewYield?.issues ?? []) {
      yieldIssues.set(issue.canonical, issue);
      findingReviewers.set(
        issue.key,
        issue.rows.map((index) => yieldRowKey(defined(buckets[index]).row))
      );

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

  const rulingCount = (keys: Iterable<string>, ruling: DecisiveRuling) =>
    [...keys].filter((key) => yieldIssues.get(key)?.ruling === ruling).length;

  const yieldEntries = [...yieldBuckets.values()]
    .map((bucket) => {
      const { row, units, held, spans, lacksUsage, gaps } = bucket;
      const totalCost = sumCost(units.flatMap((u) => u.cost ?? []));
      const accepted = rulingCount(held, "accepted");
      const exclusive = [...held].filter((key) => holders.get(key) === 1);

      const costPartial = lacksUsage || units.some(hasPartialCost);
      const unmeasured = gaps.length;

      const value = {
        platform:
          row.kind === "native" ? `${row.platform} (native)` : row.platform,
        model: row.model,
        effort: row.effort ?? DASH,
        unique: held.size,
        exclusive: exclusive.length,
        shared: held.size - exclusive.length,
        rounds: { state: "exact" as const, value: bucket.rounds },
        raised: bucket.raised,
        accepted,
        rejected: rulingCount(held, "rejected"),
        /** The summed wall time of the row's launches; a lower bound when a launch has no span. */
        runtimeMs: countOf(spans),
        /** A lower bound when a native slot run has no subagent, as are `turns`, `runtimeMs` and the costs. */
        tokens: countOf(
          units.map((u) =>
            u.usage ? billedTokens(u.usage, u.platform) : undefined
          ),
          unmeasured
        ),
        turns: countOf(
          units.map((u) => u.usage?.turns),
          unrecordedOf(units) + unmeasured
        ),
        /** Why native slot runs of the row have no subagent; absent when each has one. */
        ...(unmeasured > 0 && {
          subagentGap: [...new Set(gaps)].toSorted().join(", "),
        }),
        cost: costValueOf(totalCost),
        /** Whether `cost` and `costPerAccepted` omit a gap; set only on a priced row. */
        costPartial: totalCost.priced && costPartial,
        costPerAccepted: costPerAcceptedValueOf(accepted, totalCost),
      };

      return { units, totalCost, value, row, held };
    })
    .toSorted(
      (a, b) =>
        b.value.unique - a.value.unique ||
        b.value.accepted - a.value.accepted ||
        a.value.platform.localeCompare(b.value.platform) ||
        a.value.model.localeCompare(b.value.model) ||
        a.value.effort.localeCompare(b.value.effort)
    );

  // The issue fact of a canonical key names one finding's reviewers only, so the reviewers come from the rows that hold it.
  const distinctIssues = [...holders.keys()].map((key) => ({
    ...defined(yieldIssues.get(key)),
    reviewers: yieldEntries.flatMap(({ row, held }) =>
      held.has(key) ? yieldRowKey(row) : []
    ),
  }));

  const raisedTotal = noSeverities();

  for (const bucket of yieldBuckets.values()) {
    addSeverities(raisedTotal, bucket.raised);
  }

  // Each unit sits in one row, so the sums count no spend twice.
  const reviewerCost = sumCost(
    yieldEntries.flatMap((entry) => costsOf(entry.units))
  );

  const yieldTotal = {
    cost: costValueOf(reviewerCost),
    costPartial:
      reviewerCost.priced &&
      yieldEntries.some(
        ({ value }) => value.costPartial || !("low" in value.cost)
      ),
    runtimeMs: countOf(
      [...yieldBuckets.values()].flatMap((bucket) => bucket.spans)
    ),
    quotaRefusals: runs.flatMap((run) => run.invocations).filter(isFreeRefusal)
      .length,
    unique: holders.size,
    raised: raisedTotal,
    accepted: rulingCount(holders.keys(), "accepted"),
    rejected: rulingCount(holders.keys(), "rejected"),
    unresolvedDuplicates: runs.reduce(
      (n, run) => n + (run.yieldIssues?.unresolved ?? 0),
      0
    ),
  };

  const timing: RoundTimingRow[][] = [];
  const workload: ReturnType<typeof workloadRowOf>[] = [];
  const pastCapRows: PastCapRow[] = [];
  const reviewKeys = new Set<string>();

  const roundRows: RoundRow[] = [];
  const roundWorkloads: (RoundWorkload | undefined)[] = [];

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
      const review = phaseName(run, rk);

      const pastCap = roundNums.filter((rn) => cap !== undefined && rn > cap);

      if (cap !== undefined && pastCap.length) {
        pastCapRows.push({
          run: runIndex + 1,
          review,
          cap,
          rounds: pastCap.map((rn) => ({
            round: rn,
            cause: rList.find((r) => r.round === rn)?.cause ?? "unrecorded",
          })),
        });
      }

      for (const rn of roundNums) {
        const rev = rList.find((r) => r.round === rn);
        const wl = wList.find((w) => w.round === rn);
        const tm = tList.find((t) => t.round === rn);
        const span = tm && roundSpanOf(tm);

        if (tm) {
          timing.push(timingValuesOf(tm, runIndex + 1, review));
        }

        if (wl) {
          workload.push(workloadRowOf(wl, runIndex + 1, review));
        }

        roundWorkloads.push(wl);
        roundRows.push({
          run: runIndex + 1,
          review,
          round: rn,
          ...(cap !== undefined && rn > cap && { cap }),
          wallMs: countOf([span?.wallMs]),
          lowerBound: span?.lowerBound ?? false,
          raised: rev?.raised ?? { state: "unavailable" },
          fromFixes:
            rn === 1
              ? NOT_APPLICABLE_COUNT
              : countOf([rev && (rev.fixInduced ?? 0)]),
          ...byRulingState((state) => countOf([rev?.[state]])),
        });
      }
    }
  }

  const choiceLines = runs.flatMap((run, runIndex) =>
    (run.reviewChoices ?? []).flatMap((choice): ReviewChoiceRow[] => {
      const at = { run: runIndex + 1, review: phaseName(run, choice.phase) };

      return [
        ...(choice.proposed || choice.alternative
          ? [
              {
                kind: "fix" as const,
                ...at,
                proposed: choice.proposed,
                alternative: choice.alternative,
              },
            ]
          : []),
        ...(choice.stepBacks.length
          ? [
              {
                kind: "step-backs" as const,
                ...at,
                steps: choice.stepBacks.map((s) => ({
                  round: s.round,
                  outcome: s.outcome,
                })),
              },
            ]
          : []),
      ];
    })
  );

  const kinds = [
    ...Map.groupBy(
      distinctIssues,
      ({ category = "uncategorized" }) => category
    ),
  ]
    .map(([kind, own]) => ({
      kind,
      raised: own.length,
      accepted: own.filter((issue) => issue.ruling === "accepted").length,
    }))
    .toSorted((a, b) => b.raised - a.raised || a.kind.localeCompare(b.kind));

  const reviewHeader = {
    kinds,
    reviews: reviewKeys.size,
    rounds: roundRows.length,
    hostTurns: countOf(roundWorkloads.map((w) => w?.hostTurns)),
    reviewerTurns: reviewerCountOf(roundWorkloads.map((w) => w ?? {})),
  };

  return {
    yieldEntries,
    yieldTotal,
    distinctIssues,
    findingReviewers,
    timing,
    workload,
    reviewHeader,
    pastCap: pastCapRows,
    choices: choiceLines,
    rows: {
      responses: responseTableRows(responses, {
        pricer,
        overridePricer,
        units: allUnits,
        runCount: runs.length,
      }),
      health: roundRows,
      phase: phaseRows.map(phaseValuesOf),
      platform: platformRows.map((r) => ({
        platform: r.platform,
        ...tokenClassesOf(r.samples),
        coverage:
          [...r.segments, ...knownSourceNotes(r.units)].join(" · ") || DASH,
        costNotes: [...r.costNotes, ...rateNotes(r.units)],
        cost: costValueOf(sumCost(costsOf(r.units))),
      })),
      stage: tokenRows.map((r) => ({
        stage: r.stage,
        platform: r.platform,
        role: r.role,
        model: configuredModelOf(r.model, r.configured, r.advisor),
        effort: textOf(r.effort === DASH ? undefined : r.effort),
        ...tokenClassesOf(r.samples),
        coverage: coverageRow(r),
        costNotes: costNotesOf(r),
        cost: costValueOf(sumCost(costsOf(r.units))),
      })),
    },
  };
};

interface AccountingRow {
  stage: string;
  role: string;
  agent?: string | undefined;
  model: string;
  effort?: string | null | undefined;
  depth?: number | undefined;
  evidence: CallEvidence;
}

/** The rows whose store states what it billed: host rows, then the actors of each measured invocation. */
export const accountingRowsOf = (runs: readonly RunFacts[]) =>
  runs.flatMap((run): AccountingRow[] => [
    ...(run.hostUsages ?? []).flatMap(({ rows }) =>
      rows.flatMap(({ evidence, maxDepth, ...r }) =>
        evidence ? { ...r, evidence, depth: maxDepth } : []
      )
    ),
    ...run.invocations.filter(measured).flatMap((i): AccountingRow[] => {
      const stage = phaseName(run, i.phase);
      const { evidence, actors } = i.usage ?? {};

      if (actors) {
        return actors.map((a) => ({ ...a, stage }));
      }

      return evidence
        ? [
            {
              stage,
              role: "delegate",
              model: i.model,
              effort: i.effort,
              evidence,
            },
          ]
        : [];
    }),
  ]);
