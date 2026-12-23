import { stageAt } from "../lib/usage/read.ts";
import { STAGE_ORDER } from "../lib/usage/rows.ts";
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
import { completeDelegateResponses } from "./domain/diagnostics-facts.ts";
import type { RoundWorkload } from "./domain/diagnostics-facts.ts";
import { reviewSubjectPrefix, liteNoteKeyPrefix } from "./domain/ids.ts";
import { isLaunchedCli } from "./domain/usage-math.ts";
import { verificationCycles } from "./integration-state.ts";
import type { Fold } from "./records.ts";
import { rowsOf, isPhase } from "./records.ts";

const REVIEW_STAGES = STAGE_ORDER.filter(
  (stage) => stage === "delegate" || stage.endsWith(" review")
);

const isReviewStage = (name: string): name is HostStage =>
  REVIEW_STAGES.some((stage) => stage === name);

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
    const first = finished.find(({ stage }) => isReviewStage(stage));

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

/** Cycle intervals [brief, record] in ms, with overlapping or touching ones merged so `stageAt` sees one run. */
const verificationIntervals = (fold: Fold) => {
  const spans = verificationCycles(fold).flatMap((entry) => {
    const start = entry.start && Date.parse(entry.start.at);
    const end = entry.record && Date.parse(entry.record.at);

    return typeof entry.span === "object" &&
      entry.span.ms > 0 &&
      start !== undefined &&
      end !== undefined
      ? [{ start, end }]
      : [];
  });

  const merged: { start: number; end: number }[] = [];

  for (const span of spans.toSorted((a, b) => a.start - b.start)) {
    const last = merged.at(-1);

    if (last && span.start <= last.end) {
      last.end = Math.max(last.end, span.end);
    } else {
      merged.push({ ...span });
    }
  }

  return merged;
};

// SECTION: stage overlay
/** Verification intervals replace the base stage between their brief and record; the end milestone resumes the base stage. */
export const stageMilestones = (
  fold: Fold,
  captures: readonly StoredCapture[],
  startMs: number
): Milestone[] => {
  const base = baseMilestones(fold, captures, startMs);
  const intervals = verificationIntervals(fold);

  if (!intervals.length) {
    return base;
  }

  return [
    ...base.filter(
      (m) => !intervals.some((i) => i.start <= m.atMs && m.atMs <= i.end)
    ),
    ...intervals.flatMap((i): Milestone[] => [
      { stage: "verification", atMs: i.start },
      { stage: stageAt(base, i.end), atMs: i.end },
    ]),
  ].toSorted((a, b) => a.atMs - b.atMs);
};

// SECTION: round windows

/** The span one review round held, with the calls that started in it. */
export interface RoundWindow {
  round: ReviewedRound;
  start: number;
  close: number;
  captures: StoredCapture[];
}

/** Host milestone name for a round; the review hash keeps it within the phase key gate. */
export const roundPhase = ({ key, round }: ReviewedRound) =>
  `round-${key.slice(7)}-${round}`;

/** The host milestones of the windows: each round, then the time outside every round. */
export const roundMilestones = (
  windows: readonly RoundWindow[]
): PhaseMilestone[] =>
  windows.flatMap(({ round, start, close }) => [
    { phase: roundPhase(round), atMs: start },
    { phase: "outside", atMs: close + 1 },
  ]);

/**
 * The window of each round that a review call started, in start order.
 * Each window closes at its last run, ruling or fix-review-lite note, before the next round starts.
 * A capture belongs to the window holding its start, so closed windows never change on a later render.
 */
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

/** The reviewer turns of a round, and how many reviewer runs have no complete turn count. */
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

/** Per round, its reviewer turns, and for a round with a window its calls and host tokens. */
export const roundWorkloadOf = (
  rounds: readonly ReviewedRound[],
  windows: readonly RoundWindow[],
  runOf: SlotRunOf,
  hosts: HostReads | undefined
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
        ...hosts?.tokensOf(window.captures, roundPhase(round)),
      }),
    };
  });
