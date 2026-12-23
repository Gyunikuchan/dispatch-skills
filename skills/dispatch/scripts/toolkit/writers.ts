import fs from "node:fs";
import path from "node:path";

import { samePath } from "../lib/fs-ext.ts";
import { SESSION_WORKTREES, statePath } from "../lib/session-paths.ts";
import { currentTree, isCleanTree } from "./evidence.ts";
import {
  changedPaths,
  diffPaths,
  gitOk,
  headCommit,
  isAncestor,
  listWorktrees,
  parentsOf,
} from "./git.ts";
import type { HandlerContext } from "./handler.ts";
import { readRequiredReason } from "./input.ts";
import { taskIntegrated } from "./integration-state.ts";
import { ensureIntegration } from "./integration.ts";
import { withPostFold } from "./ledger-append.ts";
import type { LedgerTransaction } from "./ledger-append.ts";
import { foldLedger } from "./ledger.ts";
import { present, textValue } from "./narrow.ts";
import { result, refuse, ToolError } from "./output.ts";
import { loadPlan, ownedPaths, taskSection } from "./plan-view.ts";
import { isKind, isPhase, rowsOf } from "./records.ts";
import type { Fold, LedgerRecord, PhaseOf } from "./records.ts";
import { abandonedRef, candidateRef } from "./refs.ts";

/** A stored `writer` record in phase `P`. */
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

/** The launches of `task`, oldest first. */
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
  /** Whether the launch left a report file. */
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
  liveness: "unknown";
}

export const writerStates = (
  fold: Fold,
  tasks: string[],
  observe: (path: string, task: string, launch: number) => Observation
) =>
  tasks.flatMap((task): WriterStatus[] => {
    const rows = launches(fold, task);

    if (!rows.length) {
      return [{ task, state: "unlaunched", liveness: "unknown" }];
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
        liveness: "unknown",
      };
    });
  });

/** Every writer launch of the session, task by task in first-launch order. */
export const writerLaunches = (fold: Fold) =>
  [...new Set(rowsOf(fold, "writer").map((r) => r.data.task))].flatMap((task) =>
    launches(fold, task)
  );

const plannedTask = (ctx: HandlerContext, id: string) => {
  const plan = loadPlan(foldLedger(ctx.session), ctx.manifest);
  const paths = ownedPaths(plan, id);

  const planned = present(
    plan.tasks.find((task) => task.id === id),
    "the planned task"
  );

  return {
    paths,
    section: taskSection(plan, id),
    prerequisites: planned.prerequisites,
    tier: planned.tier,
  };
};

/** One writer launch's report file, which `brief render` names for the writer. */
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

const isRegisteredWorktree = async (ctx: HandlerContext, cwd: string) => {
  const worktrees = await listWorktrees(ctx.deps, ctx.manifest.repositoryRoot);

  return worktrees.some((worktree) => samePath(worktree.path, cwd));
};

interface CreateInput {
  tx: LedgerTransaction;
  ctx: HandlerContext;
  id: string;
  section: string;
  rows: Launch[];
  previous: Launch | undefined;
  withBrief: boolean;
  /** The tier that a new launch record stores; none leaves the plan in charge. */
  tier: Launch["record"]["data"]["tier"];
  /** Whether `--tier` changes the effective tier of the open launch. */
  escalates: boolean;
}

// NOTE: a launch whose brief never rendered was not handed to a writer, so a briefed relaunch renders it instead of superseding it.
const relaunchable = (input: CreateInput, previous: Launch) =>
  !input.withBrief ||
  fs
    .statSync(writerBriefFile(input.ctx.session, input.id, previous.launch), {
      throwIfNoEntry: false,
    })
    ?.isFile() === true;

/** Appends the launch record that supersedes the open launch on the same worktree and base commit; returns its launch number. */
const supersede = async (input: CreateInput, previous: Launch) => {
  const { tx, id, section, rows, tier } = input;

  await tx.append({
    kind: "writer",
    by: "tool",
    data: {
      phase: "launched",
      task: id,
      path: previous.record.data.path,
      base: {
        ...previous.record.data.base,
        taskSection: section,
        seq: tx.fold.lastSeq,
      },
      ...(tier !== undefined && { tier }),
    },
  });

  return rows.length + 1;
};

const relaunch = async (input: CreateInput, previous: Launch) => {
  const { ctx, id } = input;
  const worktreePath = previous.record.data.path;
  const cwd = path.resolve(ctx.session, worktreePath);

  if (!fs.existsSync(cwd)) {
    refuse("missing-worktree");
  }

  if ((await headCommit(ctx.deps, cwd)) !== previous.record.data.base.commit) {
    refuse("submit-pending");
  }

  return {
    value: {
      task: id,
      launch: await supersede(input, previous),
      path: worktreePath,
      relaunch: true,
    },
  };
};

const reopen = async (input: CreateInput, previous: Launch) => {
  const { ctx, id, withBrief, escalates } = input;
  const worktreePath = previous.record.data.path;
  const cwd = path.resolve(ctx.session, worktreePath);

  if (fs.existsSync(cwd)) {
    // A rerun after a render failure finds its own untouched worktree; any other directory may hold a writer's work.
    if (
      !withBrief ||
      !(await isRegisteredWorktree(ctx, cwd)) ||
      (await headCommit(ctx.deps, cwd)) !== previous.record.data.base.commit
    ) {
      refuse("writer-open");
    }

    const launch = escalates
      ? await supersede(input, previous)
      : previous.launch;

    return { value: { task: id, launch, path: worktreePath } };
  }

  if (withBrief) {
    refuse(
      "stale-worktree",
      `restore with worktree create ${id}, then rerun with --brief`
    );
  }

  await gitOk(ctx.deps, ctx.manifest.repositoryRoot, ["worktree", "prune"]);

  await gitOk(ctx.deps, ctx.manifest.repositoryRoot, [
    "worktree",
    "add",
    "--detach",
    cwd,
    previous.record.data.base.commit,
  ]);

  return {
    value: {
      task: id,
      launch: escalates ? await supersede(input, previous) : previous.launch,
      path: worktreePath,
      restored: true,
    },
  };
};

const launchFresh = async (
  input: CreateInput,
  prerequisites: readonly string[],
  integrationPath: string
) => {
  const { tx, ctx, id, section, rows, tier } = input;
  const n = rows.length + 1;
  const relative = `${SESSION_WORKTREES}/${id}-${n}`;
  const cwd = path.resolve(ctx.session, relative);

  let base: string;

  if (
    (await isRegisteredWorktree(ctx, cwd)) &&
    !rowsOf(tx.fold, "writer", "launched").some((r) => r.data.path === relative)
  ) {
    base = await headCommit(ctx.deps, cwd);

    for (const { data } of rowsOf(tx.fold, "integrate", "done")) {
      const { task: prerequisite, commit } = data;

      if (!prerequisites.includes(prerequisite)) {
        continue;
      }

      if (
        // oxlint-disable-next-line eslint/no-await-in-loop -- the first missing prerequisite refuses.
        !(await isAncestor(ctx.deps, cwd, commit, base))
      ) {
        refuse(
          "stale-worktree",
          `Unlaunched worktree ${relative} predates prerequisite ${
            prerequisite
          }. Preserve any untracked or ignored files it holds, remove it, then rerun worktree create ${
            id
          }.`
        );
      }
    }
  } else {
    base = await headCommit(ctx.deps, integrationPath);

    await gitOk(ctx.deps, ctx.manifest.repositoryRoot, [
      "worktree",
      "add",
      "--detach",
      cwd,
      base,
    ]);

    await ctx.deps.hook?.("create:after-add");
  }

  await tx.append({
    kind: "writer",
    by: "tool",
    data: {
      phase: "launched",
      task: id,
      path: relative,
      base: { commit: base, taskSection: section, seq: tx.fold.lastSeq },
      ...(tier !== undefined && { tier }),
    },
  });

  return { value: { task: id, launch: n, path: relative } };
};

/** `preflight` runs inside the create transaction before any worktree or record, so a refused `--brief` gate leaves nothing behind. */
export const create = async (
  ctx: HandlerContext,
  preflight?: (fold: Fold, task: string) => void
) => {
  const id = present(ctx.args[0], "the task ID argument");
  const { section, prerequisites, tier: planTier } = plannedTask(ctx, id);
  const withBrief = ctx.values["brief"] === true;
  const flag = ctx.values["tier"];

  if (flag !== undefined && flag !== "coding") {
    throw new ToolError(1, "invalid-input", "--tier takes only coding");
  }

  const { value, postFold } = await withPostFold(
    ctx.session,
    ctx.deps,
    async (tx) => {
      if (withBrief) {
        preflight?.(tx.fold, id);
      }

      const rows = launches(tx.fold, id);
      const previous = rows.at(-1);

      const input = {
        tx,
        ctx,
        id,
        section,
        rows,
        previous,
        withBrief,
        tier: flag ?? previous?.record.data.tier,
        escalates:
          flag !== undefined && flag !== effectiveTier(tx.fold, id, planTier),
      };

      const wantsRelaunch = ctx.values["relaunch"] === true;

      const open = previous?.state === "open" ? previous : undefined;

      if (wantsRelaunch && !open) {
        refuse(
          "no-open-launch",
          `No open launch for ${id} to relaunch; run \`worktree create ${id}\` without --relaunch to open a new launch`
        );
      }

      if (wantsRelaunch && open && relaunchable(input, open)) {
        return await relaunch(input, open);
      }

      if (!open) {
        const pending = prerequisites.filter(
          (task) => taskIntegrated(tx.fold, task) === undefined
        );

        if (pending.length) {
          refuse(
            "prerequisite-pending",
            `Prerequisites not integrated: ${pending.join(
              ", "
            )}. Integrate them, then rerun worktree create ${id}.`
          );
        }
      }

      const integration = await ensureIntegration(tx, ctx);

      if (previous?.state === "submitted") {
        refuse("candidate-pending");
      }

      return open
        ? await reopen(input, open)
        : await launchFresh(input, prerequisites, integration.path);
    }
  );

  return { ...result(value), postFold };
};

/** Commits the open launch of `id` as its candidate; a rerun records a commit made before its record. */
export const submit = async (ctx: HandlerContext, id: string) => {
  const { paths } = plannedTask(ctx, id);

  return await withPostFold(ctx.session, ctx.deps, async (tx) => {
    const launch = launches(tx.fold, id).at(-1);

    if (launch?.state !== "open") {
      return refuse("no-open-launch");
    }

    const cwd = path.resolve(ctx.session, launch.record.data.path);

    const base = launch.record.data.base.commit;
    let head = await headCommit(ctx.deps, cwd);

    if (head === base) {
      const changed = await changedPaths(ctx.deps, cwd, base);
      const outside = changed.filter((p) => !paths.includes(p));

      if (outside.length) {
        refuse("out-of-scope", JSON.stringify({ paths: outside }));
      }

      if (!changed.length) {
        refuse("no-changes");
      }

      await gitOk(ctx.deps, cwd, ["add", "-A"]);
      // NOTE: plumbing skips host hooks, which may stage unowned generated files; integration commits still run them.
      head = await gitOk(ctx.deps, cwd, [
        "commit-tree",
        await gitOk(ctx.deps, cwd, ["write-tree"]),
        "-p",
        base,
        "-m",
        `chore(dispatch): ${id} launch ${launch.launch}`,
      ]);
      await gitOk(ctx.deps, cwd, ["reset", "--soft", head]);
      await ctx.deps.hook?.("submit:after-commit");
    } else {
      const [parent] = await parentsOf(ctx.deps, cwd, head);

      if (parent !== base) {
        refuse(
          "submit-pending",
          "Writer HEAD is not one commit beyond its base"
        );
      }

      const diff = await diffPaths(ctx.deps, cwd, { from: base, to: head });

      const outside = diff.filter((p) => !paths.includes(p));

      if (outside.length) {
        await gitOk(ctx.deps, cwd, ["reset", "--soft", base]);
        refuse("out-of-scope", JSON.stringify({ paths: outside }));
      }
    }

    await gitOk(ctx.deps, cwd, [
      "update-ref",
      candidateRef(ctx.manifest.safeSessionId, id, launch.launch),
      head,
    ]);
    await tx.append({
      kind: "writer",
      by: "tool",
      data: {
        phase: "finished",
        task: id,
        launch: launch.launch,
        candidate: head,
      },
    });

    return result({
      task: id,
      launch: launch.launch,
      candidate: head,
      uncommitted: await changedPaths(ctx.deps, cwd, head),
    });
  });
};

export const abandon = async (ctx: HandlerContext) => {
  const id = present(ctx.args[0], "the task ID argument");
  plannedTask(ctx, id);
  const reason = readRequiredReason(ctx);

  return await withPostFold(ctx.session, ctx.deps, async (tx) => {
    const launch = launches(tx.fold, id).at(-1);

    if (launch?.state !== "open") {
      return refuse("no-open-launch");
    }

    const worktreePath = launch.record.data.path;
    const cwd = path.resolve(ctx.session, worktreePath);
    const head = await headCommit(ctx.deps, cwd);

    const current = await currentTree(ctx.deps, ctx.session, cwd);

    const snapshot = isCleanTree(current)
      ? head
      : await gitOk(ctx.deps, cwd, [
          "commit-tree",
          current.testedTree,
          "-p",
          head,
          "-m",
          `dispatch abandoned: ${id}`,
        ]);

    if (snapshot !== launch.record.data.base.commit) {
      await gitOk(ctx.deps, cwd, [
        "update-ref",
        abandonedRef(ctx.manifest.safeSessionId, id, launch.launch),
        snapshot,
      ]);
    }

    await tx.append({
      kind: "writer",
      by: "tool",
      data: { phase: "abandoned", task: id, launch: launch.launch, reason },
    });

    return result({
      task: id,
      launch: launch.launch,
      path: worktreePath,
      abandoned: true,
    });
  });
};
