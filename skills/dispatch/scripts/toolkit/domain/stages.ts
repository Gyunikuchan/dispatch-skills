import { DASH } from "./format.ts";
import { REVIEW_KINDS, reviewStageOf } from "./ids.ts";

export const STAGE_ORDER = [
  "spec",
  "design",
  "design review",
  "plan",
  "plan review",
  "implementation",
  "verification",
  "code review",
  "lite review",
  "walkthrough",
  "delivery",
  "delegate",
] as const;

export type HostStage = (typeof STAGE_ORDER)[number];

export const REVIEW_STAGES = STAGE_ORDER.filter((stage) =>
  REVIEW_KINDS.some((kind) => reviewStageOf(kind) === stage)
);

/** One phase for the cost of every dropped follow-up; its name is no stage, so the cost stays unattributed. */
export const DROPPED_PHASE = {
  key: "dropped-follow-ups",
  name: "dropped follow-ups",
} as const;

export const RESPONSE_STAGES = [...STAGE_ORDER, "unattributed"] as const;

export type ResponseStage = (typeof RESPONSE_STAGES)[number];

export interface Milestone {
  stage: HostStage;
  atMs: number;
}

export interface PhaseMilestone {
  phase: string;
  atMs: number;
}

export const stageAt = (stages: readonly Milestone[], ms: number) => {
  let [selected] = stages;

  for (const stage of stages) {
    if (
      stage.atMs <= ms &&
      (!selected || stage.atMs >= selected.atMs || selected.atMs > ms)
    ) {
      selected = stage;
    }
  }

  return selected?.stage ?? "spec";
};

type Span = Readonly<{ start: number; end: number }>;

/** The milliseconds of `span` that at least one of `spans` covers. */
export const coveredMs = (spans: readonly Span[], span: Span) => {
  let covered = 0;
  let until = span.start;

  for (const { start, end } of spans.toSorted((a, b) => a.start - b.start)) {
    const from = Math.max(start, until);
    const to = Math.min(end, span.end);

    if (to > from) {
      covered += to - from;
      until = to;
    }
  }

  return covered;
};

/** The milliseconds that the clock reads each stage from `start` to `end` outside `idle`; a stage that it never reads has no entry, and the entries sum to the span without `idle`. */
export const stageTimesOf = (
  clock: readonly Milestone[],
  { start, end }: Span,
  idle: readonly Span[] = []
) => {
  const cuts = [
    start,
    ...clock
      .flatMap(({ atMs }) => (atMs > start && atMs < end ? [atMs] : []))
      .toSorted((a, b) => a - b),
    end,
  ];

  const times: Partial<Record<HostStage, number>> = {};

  for (const [index, from] of cuts.slice(0, -1).entries()) {
    const to = cuts[index + 1] ?? end;
    const ms = to - from - coveredMs(idle, { start: from, end: to });

    if (ms > 0) {
      const stage = stageAt(clock, from);
      times[stage] = (times[stage] ?? 0) + ms;
    }
  }

  return times;
};

/** By the stage that lost the time, the milliseconds of its `intervals` that the clock read another stage, by that stage. A moment that several intervals of one stage hold counts once. */
export const stageOverlapsOf = (
  clock: readonly Milestone[],
  intervals: readonly (Span & { stage: HostStage })[],
  span: Span,
  idle: readonly Span[] = []
) => {
  const overlaps: Partial<
    Record<HostStage, Partial<Record<HostStage, number>>>
  > = {};

  for (const [stage, own] of Map.groupBy(intervals, (entry) => entry.stage)) {
    const lost: Partial<Record<HostStage, number>> = {};
    let until = span.start;

    for (const { start, end } of own.toSorted((a, b) => a.start - b.start)) {
      const from = Math.max(start, until);
      const to = Math.min(end, span.end);

      if (to <= from) {
        continue;
      }

      const times = stageTimesOf(clock, { start: from, end: to }, idle);

      for (const other of STAGE_ORDER) {
        const ms = times[other];

        if (other !== stage && ms !== undefined) {
          lost[other] = (lost[other] ?? 0) + ms;
        }
      }

      until = to;
    }

    if (Object.keys(lost).length > 0) {
      overlaps[stage] = lost;
    }
  }

  return overlaps;
};

/**
 * The times within `span` that the run waited for the user, and the idle times, whose message arrived in a `delivered` period.
 * A wait runs to a message from the end of the work that had started before it. There is none while that work still runs, or after an earlier message of the same gap, except that an idle time then runs from that earlier message.
 */
export const userWaitSpansOf = (
  span: Span,
  messages: readonly number[],
  work: readonly Span[],
  delivered: readonly Span[] = []
) => {
  const waits: Span[] = [];
  const idle: Span[] = [];
  let previous = -Infinity;

  for (const atMs of messages.toSorted((a, b) => a - b)) {
    let workEnd = -Infinity;

    for (const { start, end } of work) {
      if (start < atMs && end > workEnd) {
        workEnd = end;
      }
    }

    const isIdle = delivered.some(
      ({ start, end }) => atMs > start && atMs <= end
    );

    if (previous < workEnd || isIdle) {
      const start = Math.max(previous, workEnd, span.start);
      const end = Math.min(atMs, span.end);

      if (end > start) {
        (isIdle ? idle : waits).push({ start, end });
      }
    }

    previous = atMs;
  }

  return { waits, idle };
};

/** The milliseconds of the `spans` of waits, by the stage that the clock reads. */
export const userWaitsOf = (
  clock: readonly Milestone[],
  spans: readonly Span[]
) => {
  const waits: Partial<Record<HostStage, number>> = {};

  for (const wait of spans) {
    const times = stageTimesOf(clock, wait);

    for (const stage of STAGE_ORDER) {
      const ms = times[stage];

      if (ms !== undefined) {
        waits[stage] = (waits[stage] ?? 0) + ms;
      }
    }
  }

  return waits;
};

/** The time of `span` without the waits, split in this order: an agent ran, else a toolkit call ran, else the main agent alone. */
export const workingTimeOf = (
  span: Span,
  waits: readonly Span[],
  agents: readonly Span[],
  calls: readonly Span[]
) => {
  const waited = coveredMs(waits, span);
  const delegated = coveredMs([...waits, ...agents], span);
  const busy = coveredMs([...waits, ...agents, ...calls], span);

  return {
    agentsMs: delegated - waited,
    toolkitMs: busy - delegated,
    mainMs: span.end - span.start - busy,
  };
};

export const phaseAt = (phases: readonly PhaseMilestone[], ms: number) => {
  let selected: PhaseMilestone | undefined;

  for (const phase of phases) {
    if (phase.atMs <= ms && (!selected || phase.atMs >= selected.atMs)) {
      selected = phase;
    }
  }

  return selected?.phase;
};

/** The ordinal of the last follow-up that started at or before `atMs`; undefined before the first. */
export const followUpAt = (starts: readonly number[], atMs: number) =>
  starts.findLastIndex((startMs) => startMs <= atMs) + 1 || undefined;

export const STAGE_NAMES: readonly string[] = STAGE_ORDER;

/** Response and follow-up rows name a missing stage; the other tables print a dash for it, and stored reports hold both forms. */
export const namedStage = (stage: string) =>
  stage === DASH ? "unattributed" : stage;

/** Where the main agent's cost of an overlapped stage with none of its own is. */
export const countedIn = (overlaps: readonly { stage: HostStage }[]) =>
  `counted in ${overlaps.map(({ stage }) => stage).join(" and ")}`;

export const isUnattributed = (stage: string) =>
  namedStage(stage) === "unattributed";

export const stageRank = (stage: string) => {
  const rank = STAGE_NAMES.indexOf(stage);

  return rank === -1 ? 99 : rank;
};
