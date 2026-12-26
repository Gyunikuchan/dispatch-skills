import { stageAt } from "../lib/usage/read.ts";
import type {
  HostStage,
  Milestone,
  PhaseMilestone,
} from "../lib/usage/rows.ts";
import type { StoredCapture } from "./capture-store.ts";
import { callStageOf, callKeyOf } from "./capture-store.ts";
import type { HostReads } from "./diagnostics-hosts.ts";
import type {
  ReviewedRound,
  SlotRunOf,
  placesOf,
} from "./diagnostics-rounds.ts";
import { opt } from "./domain/defined.ts";
import { reviewSubjectOf } from "./domain/diagnostic-events.ts";
import { completeDelegateResponses } from "./domain/diagnostics-facts.ts";
import type { RoundWorkload } from "./domain/diagnostics-facts.ts";
import { isLiteNoteKey } from "./domain/fix-review-lite.ts";
import {
  liteNoteKeyPrefix,
  REVIEW_SUBJECT,
  reviewSubjectPrefix,
} from "./domain/ids.ts";
import { isLaunchedCli } from "./domain/usage-math.ts";
import { followUpLandings } from "./integration-state.ts";
import { droppedSpans } from "./ledger.ts";
import type { Fold } from "./records.ts";
import { allRows, rowsOf, isPhase } from "./records.ts";
import { prefixFold, verificationCycles } from "./verification-state.ts";

const baseMilestones = (
  fold: Fold,
  captures: readonly StoredCapture[],
  startMs: number
): Milestone[] => {
  const finished = captures.flatMap((capture) =>
    capture.result
      ? [
          {
            stage: callStageOf(capture),
            start: capture.start,
            end: capture.result.end,
          },
        ]
      : []
  );

  const callsOf = (name: string) =>
    finished.filter(({ stage }) => stage === name);

  const [confirm] = rowsOf(fold, "confirm")
    .map((r) => Date.parse(r.at))
    .filter(Number.isFinite)
    .toSorted((a, b) => a - b);

  if (confirm === undefined) {
    const first = finished.find(
      ({ stage }) => stage === "delegate" || stage.endsWith(" review")
    );

    return [{ stage: first?.stage ?? "spec", atMs: startMs }];
  }

  const designs = callsOf("design review");
  const plans = callsOf("plan review");

  const stages: Milestone[] = [
    { stage: "spec", atMs: startMs },
    { stage: designs.length ? "design" : "plan", atMs: confirm },
  ];

  for (const name of ["design review", "plan review", "code review"] as const) {
    const [first] = callsOf(name);

    if (first) {
      stages.push({ stage: name, atMs: first.start });
    }
  }

  if (
    designs.length &&
    (plans.length ||
      rowsOf(fold, "bind").some((r) => r.data.plan !== undefined))
  ) {
    stages.push({
      stage: "plan",
      atMs: Math.max(...designs.map(({ end }) => end)),
    });
  }

  const [implementation] = fold.records
    .filter((r) => r.kind === "approval" || isPhase(r, "writer", "launched"))
    .map((r) => Date.parse(r.at))
    .filter(Number.isFinite)
    .toSorted((a, b) => a - b);

  if (implementation !== undefined) {
    stages.push({ stage: "implementation", atMs: implementation });
  }

  return stages.toSorted((a, b) => a.atMs - b.atMs);
};

// SECTION: follow-ups

export interface FollowUp {
  reopenedMs: number;
  state: "landed" | "dropped" | "open";
  landedMs?: number;
}

/** The follow-ups in time order; one's ordinal is its position plus 1. */
export const followUpsOf = (fold: Fold): FollowUp[] =>
  [
    ...followUpLandings(fold).map(({ row, landed }): FollowUp => {
      const reopenedMs = Date.parse(row.at);

      return landed
        ? {
            reopenedMs,
            state: "landed",
            // A no-op delivery writes no commit.
            landedMs: Date.parse((landed.committed ?? landed.record).at),
          }
        : { reopenedMs, state: "open" };
    }),
    ...droppedSpans(fold).map(({ startMs }): FollowUp => ({
      reopenedMs: startMs,
      state: "dropped",
    })),
  ].toSorted((a, b) => a.reopenedMs - b.reopenedMs);

// SECTION: stage overlay

interface StageInterval {
  stage: HostStage;
  start: number;
  end: number;
}

/** The interval takes the clock; at its end the stage below it resumes. */
const overlaid = (
  below: Milestone[],
  { stage, start, end }: StageInterval
): Milestone[] =>
  [
    ...below.filter(({ atMs }) => atMs < start || atMs > end),
    { stage, atMs: start },
    { stage: stageAt(below, end), atMs: end },
  ].toSorted((a, b) => a.atMs - b.atMs);

/** A review of a follow-up lasts while its findings are ruled, and while native reviewers are out. */
const fullReviewIntervals = (
  fold: Fold,
  captures: readonly StoredCapture[],
  fromMs: number
): StageInterval[] => {
  const runs = captures.filter(
    ({ tool, action }) => tool === "review" && action === "run"
  );

  const rulings = allRows(fold).flatMap((row) =>
    row.kind === "ruling" && REVIEW_SUBJECT.has(row.data.subject)
      ? [Date.parse(row.at)]
      : []
  );

  return runs.flatMap((run, index) => {
    const { start, result } = run;

    if (!result || start < fromMs) {
      return [];
    }

    const next = runs[index + 1]?.start;

    const answers = rulings.filter(
      (at) => at >= start && at < (next ?? Infinity)
    );

    if (result.outcome === "native-pending" && next !== undefined) {
      answers.push(next);
    }

    return [
      {
        stage: callStageOf(run),
        start,
        end: Math.max(result.end, ...answers),
      },
    ];
  });
};

const verificationIntervals = (fold: Fold): StageInterval[] =>
  verificationCycles(fold).flatMap(({ start, record, span }) =>
    typeof span === "object" && span.ms > 0 && start && record
      ? [
          {
            stage: "verification",
            start: Date.parse(start.at),
            end: Date.parse(record.at),
          },
        ]
      : []
  );

/** A re-check in a follow-up reopens its cycle, so each earlier delivery is read as it stood. */
const earlierVerificationIntervals = (fold: Fold) =>
  followUpLandings(fold).flatMap(({ row }) =>
    verificationIntervals(prefixFold(fold, row.seq - 1))
  );

/** A cycle number can repeat after a drop, so each dropped follow-up is read alone. */
const droppedVerificationIntervals = (fold: Fold) =>
  droppedSpans(fold).flatMap((span) =>
    verificationIntervals({
      records: (fold.dropped ?? []).filter((row) => {
        const at = Date.parse(row.at);

        return at >= span.startMs && at <= span.endMs;
      }),
      lastSeq: fold.lastSeq,
    })
  );

/** From each rendered lite-review brief to the note that ends that review. */
const liteReviewIntervals = (
  fold: Fold,
  captures: readonly StoredCapture[]
): StageInterval[] => {
  // Only a call that rendered a brief holds a launch record.
  const briefs = captures.flatMap(({ tool, action, start, launches }) =>
    ((tool === "brief" && action === "fix-review-lite") ||
      (tool === "lint" && action === "run")) &&
    launches !== undefined &&
    launches.length > 0
      ? [start]
      : []
  );

  return allRows(fold).flatMap((row) => {
    const text = row.kind === "note" ? row.data.text : undefined;

    if (
      !isLiteNoteKey(row.key) ||
      typeof text !== "string" ||
      text.startsWith("mode=skipped")
    ) {
      return [];
    }

    const end = Date.parse(row.at);
    const index = briefs.findLastIndex((start) => start <= end);

    return index === -1
      ? []
      : briefs
          .splice(index, 1)
          .map((start) => ({ stage: "lite review", start, end }));
  });
};

export const stageMilestones = (
  fold: Fold,
  captures: readonly StoredCapture[],
  startMs: number,
  followUps: readonly FollowUp[]
): Milestone[] => {
  const base = baseMilestones(fold, captures, startMs);
  const fromMs = followUps[0]?.reopenedMs ?? Infinity;

  // From the first follow-up on, the clock reads implementation wherever no interval covers it.
  let milestones: Milestone[] = [
    ...base.filter(({ atMs }) => atMs < fromMs),
    ...followUps.map(({ reopenedMs }): Milestone => ({
      stage: "implementation",
      atMs: reopenedMs,
    })),
  ];

  // A later interval wins over an earlier one.
  for (const interval of [
    ...fullReviewIntervals(fold, captures, fromMs),
    ...earlierVerificationIntervals(fold),
    ...verificationIntervals(fold),
    ...droppedVerificationIntervals(fold),
    ...liteReviewIntervals(fold, captures),
  ]) {
    milestones = overlaid(milestones, interval);
  }

  return milestones;
};

// SECTION: round windows

interface RoundWindow {
  round: ReviewedRound;
  start: number;
  close: number;
  captures: StoredCapture[];
}

/** The review hash keeps the name within the phase key gate. */
const roundPhase = ({ key, round }: ReviewedRound) =>
  `round-${reviewSubjectOf(key)}-${round}`;

export const roundMilestones = (
  windows: readonly RoundWindow[]
): PhaseMilestone[] =>
  windows.flatMap(({ round, start, close }) => [
    { phase: roundPhase(round), atMs: start },
    { phase: "outside", atMs: close + 1 },
  ]);

/** A capture belongs to the window holding its start, and a window closes before the next round starts, so closed windows never change on a later render. */
export const roundWindows = (
  captures: readonly StoredCapture[],
  places: ReturnType<typeof placesOf>,
  records: Fold["records"]
): RoundWindow[] => {
  const runs = captures.flatMap(
    ({ tool, action, start, result, invocations }) =>
      tool === "review" && action === "run"
        ? [
            {
              start,
              end: result?.end ?? start,
              launches: invocations.flatMap(({ subject, endMs }) => {
                const round = places.get(subject ?? "")?.round;

                return round ? [{ round, end: endMs ?? start }] : [];
              }),
            },
          ]
        : []
  );

  const starts = new Map<ReviewedRound, number>();

  for (const { start, launches } of runs) {
    for (const { round } of launches) {
      starts.set(round, Math.min(starts.get(round) ?? Infinity, start));
    }
  }

  const windows = [...starts]
    .toSorted(
      ([a, aStart], [b, bStart]) =>
        aStart - bStart || a.key.localeCompare(b.key) || a.round - b.round
    )
    .map(([round, start], index, all): RoundWindow => {
      const nextStart = all[index + 1]?.[1] ?? Infinity;
      const within = (at: number) => at >= start && at < nextStart;

      const ends = runs.flatMap((run) => {
        const mine = run.launches.filter((launch) => launch.round === round);

        return within(run.start) && mine.length > 0
          ? [run.end, ...mine.map(({ end }) => end)]
          : [];
      });

      const answers = records.flatMap((record) => {
        const at = Date.parse(record.at);

        const answersRound =
          (record.kind === "ruling" &&
            record.data.subject.startsWith(
              reviewSubjectPrefix(round.review)
            )) ||
          (record.kind === "note" &&
            record.key.startsWith(
              liteNoteKeyPrefix(round.review, round.round)
            ));

        return answersRound && within(at) ? [at] : [];
      });

      return {
        round,
        start,
        close: Math.min(Math.max(start, ...ends, ...answers), nextStart - 1),
        captures: [],
      };
    });

  for (const capture of captures) {
    const window = windows.findLast(({ start }) => start <= capture.start);

    if (window && capture.start <= window.close) {
      window.captures.push(capture);
    }
  }

  return windows;
};

// SECTION: round workload

const reviewerTurnsOf = (round: ReviewedRound, runOf: SlotRunOf) => {
  const measured: number[] = [];
  let unmeasured = 0;

  for (const { slot, native } of round.roster.filter(
    (entry) => entry.reserve !== true
  )) {
    const run = runOf(round, round.current, slot);

    // A native slot is one reviewer run that no capture measures; each CLI launch is one more run.
    if (native === true || run.ranNative) {
      unmeasured += 1;
    }

    for (const launch of run.launches) {
      if (!isLaunchedCli(launch)) {
        continue;
      }

      const turns =
        launch.usage?.turns ??
        completeDelegateResponses(launch)?.reduce(
          (sum, response) => sum + response.observed,
          0
        );

      if (turns !== undefined) {
        measured.push(turns);
      }

      // An unrecorded step leaves the launch's measured turns a lower bound.
      if (
        turns === undefined ||
        launch.coverage?.includes("unrecorded steps") === true
      ) {
        unmeasured += 1;
      }
    }
  }

  return {
    ...(measured.length > 0 && {
      reviewerTurns: measured.reduce((sum, turns) => sum + turns, 0),
    }),
    ...(unmeasured > 0 && { reviewerTurnsUnmeasured: unmeasured }),
  };
};

const callsOf = (captures: readonly StoredCapture[]) => {
  const counts = new Map<string, number>();

  for (const capture of captures) {
    // A killed call counts only when it launched something.
    if (capture.result || capture.invocations.length > 0) {
      const key = callKeyOf(capture);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }

  const phases = [...counts]
    .map(([key, count]) => ({ key, count }))
    .toSorted((a, b) => b.count - a.count || a.key.localeCompare(b.key));

  return { total: phases.reduce((sum, p) => sum + p.count, 0), phases };
};

export const roundWorkloadOf = (
  rounds: readonly ReviewedRound[],
  windows: readonly RoundWindow[],
  runOf: SlotRunOf,
  hosts: HostReads
): RoundWorkload[] =>
  rounds.map((round) => {
    const window = windows.find((candidate) => candidate.round === round);

    return {
      review: round.key,
      ...opt("kind", round.kind),
      round: round.round,
      ...reviewerTurnsOf(round, runOf),
      ...(window && {
        calls: callsOf(window.captures),
        ...hosts.tokensOf(window.captures, roundPhase(round)),
      }),
    };
  });
