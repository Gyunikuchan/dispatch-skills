import { statePath } from "../lib/session-paths.ts";
import { textValue } from "./narrow.ts";
import { isKind, isPhase, rowsOf } from "./records.ts";
import type { Fold, LedgerRecord, PhaseOf } from "./records.ts";

type WriterRow<P extends PhaseOf<"writer">> = Extract<
  LedgerRecord,
  { kind: "writer"; data: { phase: P } }
>;

/** One launch of a task and how far it got; an `integration-abandoned` launch had its candidate dropped by `worktree abort`. */
export type Launch = {
  task: string;
  launch: number;
  record: WriterRow<"launched">;
} & (
  | { state: "open" | "superseded" | "abandoned" }
  | {
      state: "submitted" | "integration-abandoned";
      finished: WriterRow<"finished">;
    }
  | { state: "integrated"; finished: WriterRow<"finished">; commit: string }
);

/** The state after `row` of a launch of the same task. */
const advance = (launch: Launch, row: LedgerRecord): Launch => {
  if (launch.state === "open") {
    if (isPhase(row, "writer", "launched")) {
      return { ...launch, state: "superseded" };
    }

    if (
      isPhase(row, "writer", "finished") &&
      row.data.launch === launch.launch
    ) {
      return { ...launch, state: "submitted", finished: row };
    }

    if (
      isPhase(row, "writer", "abandoned") &&
      row.data.launch === launch.launch
    ) {
      return { ...launch, state: "abandoned" };
    }
  }

  if (launch.state === "submitted") {
    if (isPhase(row, "integrate", "done")) {
      return { ...launch, state: "integrated", commit: row.data.commit };
    }

    if (
      isPhase(row, "integrate", "abandoned") &&
      row.data.candidate === launch.finished.data.candidate
    ) {
      return { ...launch, state: "integration-abandoned" };
    }
  }

  return launch;
};

export const latestFinishedLaunch = (fold: Fold, task: string) =>
  launches(fold, task).findLast((launch) => "finished" in launch);

export const launches = (fold: Fold, task: string) => {
  let rows: Launch[] = [];

  for (const row of fold.records) {
    if (
      (isKind(row, "writer") ||
        isPhase(row, "integrate", "done", "abandoned")) &&
      row.data.task === task
    ) {
      rows = rows.map((launch) => advance(launch, row));

      if (isPhase(row, "writer", "launched")) {
        rows.push({
          task,
          launch: rows.length + 1,
          record: row,
          state: "open",
        });
      }
    }
  }

  return rows;
};

/** The tier a writer launch of `task` runs on: the `--tier` flag, else the latest launch record, else the plan, else `coding`. */
export const effectiveTier = (
  fold: Fold,
  task: string,
  planTier: string | undefined,
  flag?: unknown
) =>
  textValue(
    flag ??
      launches(fold, task).at(-1)?.record.data.tier ??
      planTier ??
      "coding"
  );

/** The latest launch of the task when its candidate waits for integration. */
export const candidate = (fold: Fold, id: string) => {
  const launch = launches(fold, id).at(-1);

  return launch?.state === "submitted" ? launch : undefined;
};

export const isStale = (
  fold: Fold,
  { data: { base, task } }: WriterRow<"launched">,
  currentTaskSection: string
) =>
  base.taskSection !== currentTaskSection ||
  rowsOf(fold, "edit").some(
    (r) => r.seq > base.seq && r.data.affects.includes(task)
  );

interface Observation {
  exists: boolean;
  dirty: boolean;
  head: string;
  reported: boolean;
}

const SETTLED_STATES = {
  superseded: "launch-abandoned",
  abandoned: "launch-abandoned",
  submitted: "candidate-unintegrated",
  integrated: "integrated",
  "integration-abandoned": "integration-abandoned",
} as const;

/** What `status show` names a writer launch, or a task without one. */
export type WriterState =
  | (typeof SETTLED_STATES)[keyof typeof SETTLED_STATES]
  | "unlaunched"
  | "missing-worktree"
  | "ready-to-submit"
  | "no-progress";

export interface WriterStatus {
  task: string;
  state: WriterState;
  path?: string;
  launch?: number;
  candidate?: string;
  /** A `no-progress` launch that left no report either. */
  untouched?: true;
}

export const writerStates = (
  fold: Fold,
  tasks: string[],
  observe: (path: string, task: string, launch: number) => Observation
) =>
  tasks.flatMap((task): WriterStatus[] => {
    const rows = launches(fold, task);

    if (!rows.length) {
      return [{ task, state: "unlaunched" }];
    }

    return rows.map((launch) => {
      const { record } = launch;
      let state: WriterState;
      let untouched = false;

      if (launch.state === "open") {
        const observed = observe(record.data.path, task, launch.launch);

        if (!observed.exists) {
          state = "missing-worktree";
        } else if (
          observed.dirty ||
          observed.head !== record.data.base.commit
        ) {
          state = "ready-to-submit";
        } else {
          state = "no-progress";
          untouched = !observed.reported;
        }
      } else {
        state = SETTLED_STATES[launch.state];
      }

      return {
        task,
        state,
        path: record.data.path,
        launch: launch.launch,
        ...("finished" in launch && {
          candidate: launch.finished.data.candidate,
        }),
        ...(untouched && { untouched: true as const }),
      };
    });
  });

/** Every writer launch of the session, task by task in first-launch order. */
export const writerLaunches = (fold: Fold) =>
  [...new Set(rowsOf(fold, "writer").map((r) => r.data.task))].flatMap((task) =>
    launches(fold, task)
  );

export const writerReportFile = (
  session: string,
  task: string,
  launch: number | undefined
) => statePath(session, "briefs", `${task}-${launch}.report.md`);

/** The brief a writer launch renders; `worktree create --brief --relaunch` relaunches only a launch that already has one. */
export const writerBriefFile = (
  session: string,
  task: string,
  launch: number
) => statePath(session, "briefs", `${task}-${launch}.md`);
