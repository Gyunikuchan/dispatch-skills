import { sumCost, costRangeOf } from "../../lib/cost.ts";
import type { Cost } from "../../lib/cost.ts";
import type { Pricer } from "../../lib/pricing.ts";
import type { CoverageReason } from "../../lib/usage/launch-usage.ts";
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
import { yieldRowKey, yieldRowOf } from "./diagnostics-facts.ts";
import type {
  InvocationFacts,
  PhaseFacts,
  RoundWorkload,
  RunFacts,
  YieldIssueFacts,
  YieldRowFacts,
} from "./diagnostics-facts.ts";
import { LIST_CAPS } from "./diagnostics-types.ts";
import type {
  GroundingRowValues,
  PastCapRowValues,
  PhaseRowValues,
  ReviewChoiceRowValues,
  ReviewRoundRowValues,
  ReviewYieldRowValues,
  ReviewYieldTotalValues,
  RoundTimingRowValues,
  RoundWorkloadRowValues,
  TokenPlatformRowValues,
  TokenStageRowValues,
} from "./diagnostics-types.ts";
import { DASH } from "./format.ts";
import { isArtifactReviewKind } from "./ids.ts";
import { phaseName, reviewSubjectKey } from "./phase-names.ts";
import { reviewRoundsOf } from "./recovery.ts";
import {
  NOT_APPLICABLE_COUNT,
  NOT_APPLICABLE_TEXT,
  UNAVAILABLE_TEXT,
  capList,
  costValueOf,
  countCell,
  countOf,
  reviewerCountOf,
} from "./report-values.ts";
import { ROLE_NAMES } from "./report-vocabulary.ts";
import type { ResponseEvidence } from "./response-rows.ts";
import { responseTableRows } from "./response-rows.ts";
import { roundSpanOf, timingSlotsOf } from "./round-timing.ts";
import type { RoundTiming } from "./round-timing.ts";
import { byRulingState, noSeverities } from "./severity.ts";
import type { DecisiveRuling, SeverityCounts } from "./severity.ts";
import { isUnattributed, stageRank } from "./stages.ts";
import {
  billedTokens,
  measured,
  sum,
  totals,
  isLaunchedCli,
  isQuotaRefusal,
} from "./usage-math.ts";
import type { UsageSample } from "./usage-math.ts";
import {
  costsOf,
  hasPartialCost,
  invocationUnits,
  runPrefixOf,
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

interface Foldable {
  units: readonly Unit[];
  tokens: number;
  key: string;
}

export const FOLD_ORDER = [
  "responses",
  "timing",
  "workload",
  "accounting",
  "phase",
  "stage",
  "platform",
  "health",
  "yield",
  "tiers",
] as const;

export type FoldTable = (typeof FOLD_ORDER)[number];

/** The rows that each folded table keeps, or the rows it omits. */
export type Fold = Partial<Record<FoldTable, number>>;

/** A table that compaction can shorten: `at` gives its rows when `keep` of its `count` rows stay, and all of them without `keep`. */
export interface FoldableTable<R> {
  count: number;
  at: (keep: number | undefined) => R[];
}

export const cutTable = <R>(
  rows: readonly R[],
  cap = rows.length
): FoldableTable<R> => {
  const count = Math.min(rows.length, cap);

  return { count, at: (keep = count) => rows.slice(0, keep) };
};

/** Keeps the `keep` best-ranked rows in normal order and merges the rest into one trailing row. */
const mergeTable = <R extends Foldable, V>(
  rows: readonly R[],
  merge: (rest: R[]) => R,
  valueOf: (row: R) => V,
  pinned: (row: R) => boolean = () => false
): FoldableTable<V> => {
  const free = rows.filter((r) => !pinned(r));

  const foldedTo = (keep: number) => {
    const best = free
      .map((r) => ({ r, c: costRangeOf(sumCost(costsOf(r.units))) }))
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

  return {
    count: free.length,
    at: (keep) =>
      (keep === undefined || keep >= free.length ? rows : foldedTo(keep)).map(
        (r) => valueOf(r)
      ),
  };
};

const smaller = (rest: readonly unknown[]) => `${rest.length} smaller rows`;

export type PhaseRow = Foldable & {
  run: number;
  label: string;
  phase: string;
  outcome?: string;
  wallMs: number | undefined;
  items: readonly InvocationFacts[];
  pinned: boolean;
};

const overviewPhase = (run: RunFacts, p: PhaseFacts) => {
  if (reviewSubjectKey(p.key) !== undefined) {
    return phaseName(run, p.key);
  }

  return p.key === p.name || p.key === p.name.replaceAll(" ", "-")
    ? p.name
    : `${p.name} · ${p.key}`;
};

const costPerAcceptedValueOf = (
  accepted: number,
  totalCost: Cost
): ReviewYieldRowValues["costPerAccepted"] => {
  if (accepted === 0) {
    return { state: "notApplicable" };
  }

  return totalCost.priced
    ? { low: totalCost.low / accepted, high: totalCost.high / accepted }
    : { state: "unavailable" };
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
  prefix: string;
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
  { prefix, unitsByAgent, claims, counted }: RunSubagents
) => {
  const { hostAgent } = attempt;

  const shared =
    hostAgent !== undefined && (claims.get(hostAgent)?.size ?? 0) > 1;

  const agent =
    hostAgent === undefined || shared ? undefined : `${prefix}${hostAgent}`;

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

const byUnitCost = (a: Foldable, b: Foldable) =>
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

type TokenRow = ReturnType<typeof tokenRowOf> & { coverage?: string };

export const mergePhases = (rest: PhaseRow[]): PhaseRow => ({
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

const coverageRow = (r: TokenRow) =>
  [
    r.coverage ??
      (r.role === "delegate"
        ? measuredText(r.measured, r.launched, r.coverageReasons)
        : DASH),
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

export const phaseValuesOf = (r: PhaseRow): PhaseRowValues => {
  const t = tokenClassesOf(unitSamples(r.units));

  return {
    run: r.run,
    phase: r.phase,
    outcome:
      r.outcome === undefined
        ? UNAVAILABLE_TEXT
        : { state: "value", value: r.outcome },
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

const timingValuesOf = (
  round: RoundTiming,
  run: number,
  review: string
): RoundTimingRowValues[] =>
  timingSlotsOf(round).map((slot) => ({
    run,
    review,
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
  }));

/** The calls and host turns a lightweight fix review should stay within. */
export const ADVISORY_BUDGET = { calls: 10, hostTurns: 25 } as const;

const workloadRowOf = (round: RoundWorkload, run: number, review: string) => ({
  value: {
    run,
    review,
    round: round.round,
    kind: round.kind ?? DASH,
    callsTotal: countCell(round.calls?.total),
    hostTokens: countCell(round.calls ? round.hostTokens : undefined),
    hostTurns: countCell(round.hostTurns),
    reviewerTurns: reviewerCountOf([round]),
  } satisfies RoundWorkloadRowValues,
  callsByPhase: round.calls?.phases ?? [],
  budgeted: isArtifactReviewKind(round.kind),
  overBudget:
    (round.calls?.total ?? 0) > ADVISORY_BUDGET.calls ||
    (round.hostTurns ?? 0) > ADVISORY_BUDGET.hostTurns,
});

// oxlint-disable-next-line eslint/complexity -- section rows branch per run phase shape, review record presence, and unit-row coverage.
export const sectionsOf = (
  runs: readonly RunFacts[],
  responses: readonly ResponseEvidence[],
  grounding: readonly GroundingRowValues[],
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
          overviewPhase(run, p),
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
      .filter(
        (i) => i.platform === platform && isLaunchedCli(i) && !isQuotaRefusal(i)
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
        (n, s) => n + billedTokens(s.usage, s.platform),
        0
      ),
      key: platform,
    });
  }

  platformRows.sort(byUnitCost);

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
  const yieldBuckets = new Map<string, YieldBucket>();

  const yieldIssues = new Map<string, YieldIssueFacts>();
  /** The reviewers of each finding, by row key. */
  const findingReviewers = new Map<string, readonly string[]>();

  for (const [runIndex, run] of runs.entries()) {
    const attemptsByRow = Map.groupBy(run.invocations, (i) => {
      const row = yieldRowOf(i);

      return row && yieldRowKey(row);
    });

    const prefix = runPrefixOf(runIndex, runs.length);

    // These units are read here and counted in the run total once, as subagent units.
    const unitsByAgent = Map.groupBy(
      defined(runUnits[runIndex]).filter((u) => u.role === "subagent"),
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
            prefix,
            unitsByAgent,
            claims,
            counted,
          });
        } else {
          bucket.lacksUsage ||= attempt.usage === undefined;
          bucket.units.push(
            ...invocationUnits(attempt, "code review", pricer, run.startedAt)
          );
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

      const value: ReviewYieldRowValues = {
        platform:
          row.kind === "native" ? `${row.platform} (native)` : row.platform,
        model: row.model,
        effort: row.effort ?? DASH,
        unique: held.size,
        exclusive: exclusive.length,
        shared: held.size - exclusive.length,
        rounds: { state: "exact", value: bucket.rounds },
        raised: bucket.raised,
        accepted,
        rejected: rulingCount(held, "rejected"),
        runtimeMs: countOf(spans),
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
        ...(unmeasured > 0 && {
          subagentGap: [...new Set(gaps)].toSorted().join(", "),
        }),
        cost: costValueOf(totalCost),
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

  const yieldTotal: ReviewYieldTotalValues = {
    cost: costValueOf(reviewerCost),
    costPartial:
      reviewerCost.priced &&
      yieldEntries.some(
        ({ value }) => value.costPartial || !("low" in value.cost)
      ),
    runtimeMs: countOf(
      [...yieldBuckets.values()].flatMap((bucket) => bucket.spans)
    ),
    quotaRefusals: runs.flatMap((run) => run.invocations).filter(isQuotaRefusal)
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

  const timing: RoundTimingRowValues[][] = [];
  const workload: ReturnType<typeof workloadRowOf>[] = [];
  const pastCapRows: PastCapRowValues[] = [];
  const reviewKeys = new Set<string>();

  const roundRows: ReviewRoundRowValues[] = [];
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

  const hasReviewHealth =
    runs.some((run) => run.reviews.length > 0) ||
    timing.length > 0 ||
    workload.length > 0 ||
    yieldEntries.length > 0 ||
    runs.some((run) => (run.reviewChoices?.length ?? 0) > 0);

  const pastCapCut = capList(pastCapRows, LIST_CAPS.roundsPastCapLines);

  const choiceLines = runs.flatMap((run, runIndex) =>
    (run.reviewChoices ?? []).flatMap((choice) => {
      const at = { run: runIndex + 1, review: phaseName(run, choice.phase) };

      const steps = capList(
        choice.stepBacks.map((s) => ({ round: s.round, outcome: s.outcome })),
        LIST_CAPS.entriesPerLine
      );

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
                steps: steps.kept,
                omittedEntries: steps.omitted,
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

  const keptChoices = new Set<ReviewChoiceRowValues>([
    ...fixCut.kept,
    ...stepBackCut.kept,
  ]);

  const reviewHeader = {
    reviews: reviewKeys.size,
    rounds: roundRows.length,
    hostTurns: countOf(roundWorkloads.map((w) => w?.hostTurns)),
    reviewerTurns: reviewerCountOf(roundWorkloads.map((w) => w ?? {})),
  };

  const groundingCut = capList(grounding, LIST_CAPS.groundingRows);

  const responseAgentRows = responseTableRows(
    responses,
    true,
    pricer,
    allUnits
  );

  return {
    yieldEntries,
    yieldTotal,
    distinctIssues,
    findingReviewers,
    timing,
    workload,
    hasReviewHealth,
    reviewHeader,
    pastCap: pastCapCut.kept,
    choices: choiceLines.filter((line) => keptChoices.has(line)),
    groundingValues: groundingCut.kept,
    omitted: {
      groundingRows: groundingCut.omitted,
      roundsPastCapLines: pastCapCut.omitted,
      fixChoiceLines: fixCut.omitted,
      stepBackLines: stepBackCut.omitted,
    },
    tables: {
      responses: cutTable(responseAgentRows),
      timing: cutTable(timing),
      workload: cutTable(workload),
      health: cutTable(roundRows),
      yield: cutTable(yieldEntries),
      phase: mergeTable(
        phaseRows,
        mergePhases,
        (r) => r,
        (r) => r.pinned
      ),
      platform: mergeTable(
        platformRows,
        mergePlatforms,
        (r): TokenPlatformRowValues => ({
          platform: r.platform,
          ...tokenClassesOf(r.samples),
          coverage:
            [...r.segments, ...knownSourceNotes(r.units)].join(" · ") || DASH,
          costNotes: [...r.costNotes, ...rateNotes(r.units)],
          cost: costValueOf(sumCost(costsOf(r.units))),
        })
      ),
      stage: mergeTable(tokenRows, mergeStages, (r): TokenStageRowValues => ({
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
    },
  };
};

export type Sections = ReturnType<typeof sectionsOf>;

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
