import type { Manifest } from "../lib/session.ts";
import type { StoredCapture } from "./capture-store.ts";
import { callStageOf, isCall } from "./capture-store.ts";
import type { HostReads } from "./diagnostics-hosts.ts";
import type {
  ReviewedRound,
  SlotRunOf,
  placesOf,
} from "./diagnostics-rounds.ts";
import { opt } from "./domain/defined.ts";
import { reviewSubjectOf } from "./domain/diagnostic-events.ts";
import type { FollowUpState } from "./domain/diagnostic-events.ts";
import type { RoundWorkload } from "./domain/diagnostics-facts.ts";
import { isLiteNoteKey, parseLiteNote } from "./domain/fix-review-lite.ts";
import {
  liteNoteKeyPrefix,
  REVIEW_SUBJECT,
  reviewSubjectPrefix,
} from "./domain/ids.ts";
import { couldSpend } from "./domain/launch-facts.ts";
import { REVIEW_STAGES, stageAt } from "./domain/stages.ts";
import type { HostStage, Milestone, PhaseMilestone } from "./domain/stages.ts";
import { launchActivityOf } from "./domain/usage-units.ts";
import {
  followUpLandings,
  landedUpdates,
  takesFollowUp,
} from "./integration-state.ts";
import { droppedSpans } from "./ledger.ts";
import type { Fold } from "./records.ts";
import { allRows, rowsOf, isPhase } from "./records.ts";
import { prefixFold, verificationCycles } from "./verification-state.ts";

interface StageInterval {
  stage: HostStage;
  start: number;
  end: number;
}

const timesOf = (rows: readonly { at: string }[]) =>
  rows.flatMap((row) => {
    const at = Date.parse(row.at);

    return Number.isFinite(at) ? [at] : [];
  });

/** `reviews` holds the full review intervals; only calls before `deliveryMs` set a review stage, so a later one returns to the stage below it. */
const baseMilestones = (
  fold: Fold,
  captures: readonly StoredCapture[],
  startMs: number,
  { reviews, deliveryMs }: { reviews: StageInterval[]; deliveryMs: number }
): Milestone[] => {
  const finished = captures.flatMap((capture) =>
    capture.result &&
    (capture.start < deliveryMs ||
      !REVIEW_STAGES.includes(callStageOf(capture)))
      ? [
          {
            stage: callStageOf(capture),
            start: capture.start,
            end: capture.result.end,
          },
        ]
      : []
  );

  const callsOf = (name: HostStage) =>
    finished.filter(({ stage }) => stage === name);

  const [confirm] = timesOf(rowsOf(fold, "confirm")).toSorted((a, b) => a - b);

  if (confirm === undefined) {
    const first = finished.find(
      ({ stage }) => stage === "delegate" || REVIEW_STAGES.includes(stage)
    );

    return [{ stage: first?.stage ?? "spec", atMs: startMs }];
  }

  const designs = callsOf("design review");
  const plans = callsOf("plan review");

  const stages: Milestone[] = [
    { stage: "spec", atMs: startMs },
    { stage: designs.length ? "design" : "plan", atMs: confirm },
  ];

  for (const name of REVIEW_STAGES) {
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

  const launched = timesOf(
    fold.records.filter((r) => isPhase(r, "writer", "launched"))
  );

  const writerMs = Math.min(...launched);

  const implementationMs = Math.min(
    writerMs,
    ...timesOf(rowsOf(fold, "approval"))
  );

  if (Number.isFinite(implementationMs)) {
    // An approval can precede the end of the plan review; implementation waits for its last ruling.
    const planEnds = reviews.flatMap(({ stage, start, end }) =>
      stage === "plan review" && start < Math.min(writerMs, deliveryMs)
        ? [end]
        : []
    );

    stages.push({
      stage: "implementation",
      atMs: Math.max(implementationMs, ...planEnds),
    });
  }

  return stages.toSorted((a, b) => a.atMs - b.atMs);
};

// SECTION: delivery

/** The clock reads `delivery` from each delivery start; a writer launch or check of a delivery that did not finish takes it back. */
const deliveryMilestones = (
  fold: Fold,
  captures: readonly StoredCapture[],
  started: readonly number[]
): Milestone[] => {
  const delivered = timesOf(rowsOf(fold, "integrate", "delivered"));

  const unfinished = (atMs: number) => {
    const open = started.findLast((ms) => ms <= atMs);

    return (
      open !== undefined && !delivered.some((ms) => ms >= open && ms <= atMs)
    );
  };

  const repairs = [
    ...timesOf(
      fold.records.filter((row) => isPhase(row, "writer", "launched"))
    ),
    ...captures.flatMap((capture) =>
      isCall(capture, "check run") ? [capture.start] : []
    ),
  ];

  return [
    ...started.map((atMs): Milestone => ({ stage: "delivery", atMs })),
    ...repairs.flatMap((atMs): Milestone[] =>
      unfinished(atMs) ? [{ stage: "implementation", atMs }] : []
    ),
  ];
};

// SECTION: follow-ups

interface FollowUp {
  reopenedMs: number;
  /** The end of the landing or drop before it. */
  deliveredMs?: number;
  state: FollowUpState;
  landedMs?: number;
}

/** A commit record dates a landing, else its delivery record does; from each of these times and each drop, the work is delivered. */
const deliveredFromOf = (fold: Fold) => [
  ...landedUpdates(fold).map(({ record, committed }) =>
    Date.parse((committed ?? record).at)
  ),
  ...droppedSpans(fold).map(({ endMs }) => endMs),
];

/** The follow-ups in time order; one's ordinal is its position plus 1. */
export const followUpsOf = (fold: Fold): FollowUp[] => {
  const deliveredFrom = deliveredFromOf(fold);

  return [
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
  ]
    .toSorted((a, b) => a.reopenedMs - b.reopenedMs)
    .map((followUp) => {
      const before = deliveredFrom.filter((ms) => ms <= followUp.reopenedMs);

      return {
        ...followUp,
        ...(before.length > 0 && { deliveredMs: Math.max(...before) }),
      };
    });
};

/** From each landing or drop to the next reopening, else open-ended; none for a session that takes no follow-up. */
export const deliveredPeriodsOf = (
  fold: Fold,
  manifest: Pick<Manifest, "increment">
) => {
  if (!takesFollowUp(fold, manifest)) {
    return [];
  }

  const reopened = followUpsOf(fold).map(({ reopenedMs }) => reopenedMs);

  return deliveredFromOf(fold).map((start) => ({
    start,
    end: Math.min(...reopened.filter((ms) => ms >= start), Infinity),
  }));
};

// SECTION: stage overlay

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

/** A review lasts while its findings are ruled, and while native reviewers are out; a delivery that starts after it ends it. */
const fullReviewIntervals = (
  fold: Fold,
  captures: readonly StoredCapture[],
  deliveries: readonly number[]
): StageInterval[] => {
  const runs = captures.filter((capture) => isCall(capture, "review run"));

  const rulings = allRows(fold).flatMap((row) =>
    row.kind === "ruling" && REVIEW_SUBJECT.has(row.data.subject)
      ? [Date.parse(row.at)]
      : []
  );

  return runs.flatMap((run, index) => {
    const { start, result } = run;

    if (!result) {
      return [];
    }

    const following = runs[index + 1];
    const next = following?.start;

    const answers = rulings.filter(
      (at) => at >= start && at < (next ?? Infinity)
    );

    // The run that collects the native results is of the same review kind.
    if (
      result.outcome === "native-pending" &&
      following &&
      callStageOf(following) === callStageOf(run)
    ) {
      answers.push(following.start);
    }

    return [
      {
        stage: callStageOf(run),
        start,
        end: Math.min(
          Math.max(result.end, ...answers),
          deliveries.find((at) => at > start) ?? Infinity
        ),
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

export const isLiteBriefCall = (capture: StoredCapture) =>
  isCall(capture, "brief fix-review-lite") || isCall(capture, "lint run");

/** From each rendered lite-review brief to the note that ends that review. */
const liteReviewIntervals = (
  fold: Fold,
  captures: readonly StoredCapture[]
): StageInterval[] => {
  // Only a call that rendered a brief holds a launch record.
  const briefs = captures.flatMap((capture) =>
    isLiteBriefCall(capture) &&
    capture.launches !== undefined &&
    capture.launches.length > 0
      ? [capture.start]
      : []
  );

  return allRows(fold).flatMap((row) => {
    if (
      row.kind !== "note" ||
      !isLiteNoteKey(row.key) ||
      parseLiteNote(row.data.text)?.mode === "skipped"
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

const deliveryStarts = (fold: Fold) =>
  timesOf(rowsOf(fold, "integrate", "deliver-started"));

/** The recorded intervals of the stages, in the order in which a later one takes the clock. */
export const stageIntervals = (
  fold: Fold,
  captures: readonly StoredCapture[],
  reviews = fullReviewIntervals(fold, captures, deliveryStarts(fold))
): StageInterval[] => [
  ...earlierVerificationIntervals(fold),
  ...verificationIntervals(fold),
  ...droppedVerificationIntervals(fold),
  ...reviews,
  ...liteReviewIntervals(fold, captures),
];

export const stageMilestones = (
  fold: Fold,
  captures: readonly StoredCapture[],
  startMs: number,
  followUps: readonly FollowUp[]
): Milestone[] => {
  const deliveries = deliveryStarts(fold);
  const reviews = fullReviewIntervals(fold, captures, deliveries);

  const base = baseMilestones(fold, captures, startMs, {
    reviews,
    deliveryMs: Math.min(...deliveries),
  });

  const fromMs = followUps[0]?.reopenedMs ?? Infinity;
  const delivery = deliveryMilestones(fold, captures, deliveries);

  // From the first follow-up on, the clock reads implementation wherever no delivery or interval covers it.
  let milestones: Milestone[] = [
    ...base.filter(({ atMs }) => atMs < fromMs),
    ...followUps.map(({ reopenedMs }): Milestone => ({
      stage: "implementation",
      atMs: reopenedMs,
    })),
    ...delivery,
  ].toSorted((a, b) => a.atMs - b.atMs);

  // A later interval wins over an earlier one.
  for (const interval of stageIntervals(fold, captures, reviews)) {
    milestones = overlaid(milestones, interval);
  }

  // An interval over its own stage adds no change.
  return milestones.filter(
    ({ stage }, index) => stage !== milestones[index - 1]?.stage
  );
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
  const runs = captures.flatMap((capture) => {
    if (!isCall(capture, "review run")) {
      return [];
    }

    const { start, result, invocations } = capture;

    return [
      {
        start,
        end: result?.end ?? start,
        launches: invocations.flatMap(({ subject, endMs }) => {
          const round = places.get(subject ?? "")?.round;

          return round ? [{ round, end: endMs ?? start }] : [];
        }),
      },
    ];
  });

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

/** The turns of one subagent; `undefined` without a label or when a row states none. */
const subagentTurnsOf = (
  agent: string | undefined,
  usages: HostReads["usages"]
) => {
  const own = usages
    .flatMap((usage) => usage.rows)
    .filter((row) => agent !== undefined && row.agent === agent);

  return own.length > 0 && own.every((row) => row.turns !== undefined)
    ? own.reduce((sum, row) => sum + (row.turns ?? 0), 0)
    : undefined;
};

const reviewerTurnsOf = (
  round: ReviewedRound,
  runOf: SlotRunOf,
  usages: HostReads["usages"]
) => {
  const measured: number[] = [];
  const subagents = new Set<string>();
  let unmeasured = 0;

  for (const { slot, native } of round.roster.filter(
    (entry) => entry.reserve !== true
  )) {
    const run = runOf(round, round.current, slot);

    // A native slot is one reviewer run that its host subagent measures; each CLI launch is one more run.
    if (native === true || run.ranNative) {
      const agent = run.launches.find(
        (launch) => launch.surface === "native"
      )?.hostAgent;

      if (agent === undefined || !subagents.has(agent)) {
        const turns = subagentTurnsOf(agent, usages);

        if (turns === undefined) {
          unmeasured += 1;
        } else {
          measured.push(turns);
        }
      }

      if (agent !== undefined) {
        subagents.add(agent);
      }
    }

    for (const launch of run.launches) {
      if (!couldSpend(launch)) {
        continue;
      }

      const { turns } = launchActivityOf(launch);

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
      ...reviewerTurnsOf(round, runOf, hosts.usages),
      ...(window && {
        calls: window.captures.filter(
          ({ result, invocations }) =>
            result !== undefined || invocations.length > 0
        ).length,
        ...hosts.tokensOf(window.captures, roundPhase(round)),
      }),
    };
  });
