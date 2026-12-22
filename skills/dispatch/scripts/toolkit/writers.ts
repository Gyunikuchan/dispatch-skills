import fs from "node:fs";
import path from "node:path";

import { samePath } from "../lib/fs-ext.ts";
import { isRecord } from "../lib/json.ts";
import { SESSION_WORKTREES, statePath } from "../lib/session-paths.ts";
import {
  gitOk,
  gitPaths,
  changedPaths,
  testedTree,
  headTree,
  listWorktrees,
} from "./git.ts";
import type { HandlerContext } from "./handler.ts";
import {
  integrationClosed,
  integrationEnded,
  integrationRecord,
  landedDelivery,
  taskIntegrated,
} from "./integration-state.ts";
import { ensureIntegration } from "./integration.ts";
import { foldLedger, withPostFold } from "./ledger.ts";
import type { LedgerTransaction } from "./ledger.ts";
import { present, textValue } from "./narrow.ts";
import { result, refuse, ToolError } from "./output.ts";
import { loadPlan, ownedPaths, taskSection } from "./plan-view.ts";
import type { Fold, LedgerRecord } from "./records.ts";

interface Launch {
  launch: number;
  record: LedgerRecord;
  finished?: LedgerRecord;
  abandoned?: LedgerRecord;
  superseded: boolean;
}

export const launches = (fold: Fold, task: string) => {
  const rows: Launch[] = [];

  for (const record of fold.records) {
    if (record.kind !== "writer" || record.data["task"] !== task) {
      continue;
    }

    if (record.data.phase === "launched") {
      const previous = rows.at(-1);

      if (previous && !previous.finished && !previous.abandoned) {
        previous.superseded = true;
      }

      rows.push({ launch: rows.length + 1, record, superseded: false });
    } else {
      const launch = rows.find((r) => r.launch === record.data["launch"]);

      if (launch && record.data.phase === "finished") {
        launch.finished = record;
      }

      if (launch && record.data.phase === "abandoned") {
        launch.abandoned = record;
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
      launches(fold, task).at(-1)?.record.data["tier"] ??
      planTier ??
      "coding"
  );

export const candidate = (fold: Fold, id: string) => {
  const launch = launches(fold, id).at(-1);

  if (!launch?.finished) {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the unfinished and launch branches.
    return undefined;
  }

  if (integrationEnded(fold, id, launch.finished.seq)) {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the ended and launch branches.
    return undefined;
  }

  return launch;
};

/** The commit, task section and seq a writer launch recorded. */
export const launchBase = (record: LedgerRecord) => {
  const base: unknown = record.data["base"];

  if (!isRecord(base)) {
    throw new TypeError("Missing the writer launch base");
  }

  return base;
};

export const isStale = (
  fold: Fold,
  launch: LedgerRecord,
  currentTaskSection: string
) =>
  launchBase(launch)["taskSection"] !== currentTaskSection ||
  fold.records.some((r) => {
    if (r.kind !== "edit" || r.seq <= Number(launchBase(launch)["seq"])) {
      return false;
    }

    const affects: unknown = r.data["affects"];

    return Array.isArray(affects) && affects.includes(launch.data["task"]);
  });

const open = (launch: Launch | undefined): launch is Launch =>
  !!launch && !launch.finished && !launch.abandoned && !launch.superseded;

export const completion = (fold: Fold, launch: Launch) => {
  const { finished } = launch;

  return (
    finished &&
    fold.records.findLast(
      (r) =>
        r.kind === "integrate" &&
        r.seq > finished.seq &&
        r.data["task"] === launch.record.data["task"] &&
        (r.data.phase === "done" ||
          (r.data.phase === "abandoned" &&
            r.data["candidate"] === finished.data["candidate"]))
    )
  );
};

interface Observation {
  exists: boolean;
  dirty: boolean;
  head: string;
  /** Whether the launch left a report file. */
  reported: boolean;
}

export const writerStates = (
  fold: Fold,
  tasks: string[],
  observe: (path: string, task: string, launch: number) => Observation
) =>
  tasks.flatMap((task) => {
    const rows = launches(fold, task);

    if (!rows.length) {
      return [{ task, state: "unlaunched", liveness: "unknown" }];
    }

    return rows.map((launch) => {
      const { record, finished } = launch;
      const done = completion(fold, launch);
      let state: string;
      let untouched = false;

      if (launch.abandoned || launch.superseded) {
        state = "launch-abandoned";
      } else if (done) {
        state =
          done.data.phase === "done" ? "integrated" : "integration-abandoned";
      } else if (finished) {
        state = "candidate-unintegrated";
      } else {
        const observed = observe(
          textValue(record.data["path"]),
          task,
          launch.launch
        );

        if (!observed.exists) {
          state = "missing-worktree";
        } else if (
          observed.dirty ||
          observed.head !== launchBase(record)["commit"]
        ) {
          state = "ready-to-submit";
        } else {
          state = "no-progress";
          untouched = !observed.reported;
        }
      }

      return {
        task,
        state,
        path: textValue(record.data["path"]),
        launch: launch.launch,
        ...(finished && { candidate: textValue(finished.data["candidate"]) }),
        ...(untouched && { untouched: true as const }),
        liveness: "unknown",
      };
    });
  });

/** Every writer launch of the session, task by task in first-launch order. */
export const writerLaunches = (fold: Fold) =>
  [
    ...new Set(
      fold.records
        .filter((r) => r.kind === "writer")
        .map((r) => textValue(r.data["task"]))
    ),
  ].flatMap((task) => launches(fold, task));

/**
 * What makes the integration worktree terminal. `closed`: a `closed` record follows the opening. `source`: no launch is open, every finished launch has a `done` record or an `abandoned` record of its candidate, and a delivery landed, so the checkout is terminal once it holds this delivered source. Undefined: not terminal.
 * An abandoned candidate counts as settled because `worktree submit` keeps it at `candidateRef` and `integrate abandon` at `abandonedRef`; cleanup releases neither ref for it, so removing the checkout loses no candidate.
 */
export const integrationTerminal = (
  fold: Fold,
  all: readonly Launch[]
): { closed: true } | { source: string } | undefined => {
  if (integrationClosed(fold)) {
    return { closed: true };
  }

  const delivered = landedDelivery(fold)?.record;

  if (
    !delivered ||
    all.some(open) ||
    all.some((r) => r.finished !== undefined && !completion(fold, r))
  ) {
    return undefined;
  }

  return { source: textValue(delivered.data["source"]) };
};

export const terminalWorktrees = (
  fold: Fold,
  observed: Record<string, { head: string }>
) => {
  const all = writerLaunches(fold);
  const paths = [...new Set(all.map((r) => textValue(r.record.data["path"])))];

  const terminal = paths.filter((p) => {
    const launch = present(
      all.findLast((r) => r.record.data["path"] === p),
      "the launch of a writer worktree"
    );

    return !!launch.abandoned || !!completion(fold, launch);
  });

  const integration = integrationRecord(fold);

  if (integration) {
    const integrationPath = textValue(integration.data["path"]);
    const settled = integrationTerminal(fold, all);

    if (
      settled !== undefined &&
      ("closed" in settled ||
        observed[integrationPath]?.head === settled.source)
    ) {
      terminal.push(integrationPath);
    }
  }

  return terminal;
};

export const taskId = (ctx: HandlerContext) => {
  if (ctx.args.length !== 1) {
    throw new ToolError(1, "invalid-input", "One task ID is required");
  }

  const id = present(ctx.args[0], "the task ID argument");
  const plan = loadPlan(foldLedger(ctx.session), ctx.manifest);
  const paths = ownedPaths(plan, id);

  const planned = present(
    plan.tasks.find((task) => task.id === id),
    "the planned task"
  );

  return {
    id,
    paths,
    section: taskSection(plan, id),
    prerequisites: planned.prerequisites,
    tier: planned.tier,
  };
};

export const candidateRef = (sid: string, task: string, launch: number) =>
  `refs/dispatch/${sid}/candidates/${task}-${launch}`;

export const abandonedRef = (sid: string, task: string, launch: number) =>
  `refs/dispatch/${sid}/abandoned/${task}-${launch}`;

export const deliveredSourceRef = (session: string) =>
  `refs/dispatch/${session}/delivered-source`;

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
  tier: unknown;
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
      path: textValue(previous.record.data["path"]),
      base: {
        ...launchBase(previous.record),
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
  const worktreePath = textValue(previous.record.data["path"]);
  const cwd = path.resolve(ctx.session, worktreePath);

  if (!fs.existsSync(cwd)) {
    refuse("missing-worktree");
  }

  if (
    (await gitOk(ctx.deps, cwd, ["rev-parse", "HEAD"])) !==
    launchBase(previous.record)["commit"]
  ) {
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
  const worktreePath = textValue(previous.record.data["path"]);
  const cwd = path.resolve(ctx.session, worktreePath);

  if (fs.existsSync(cwd)) {
    // A rerun after a render failure finds its own untouched worktree; any other directory may hold a writer's work.
    if (
      !withBrief ||
      !(await isRegisteredWorktree(ctx, cwd)) ||
      (await gitOk(ctx.deps, cwd, ["rev-parse", "HEAD"])) !==
        launchBase(previous.record)["commit"]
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
    textValue(launchBase(previous.record)["commit"]),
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
    !tx.fold.records.some(
      (r) => r.kind === "writer" && r.data["path"] === relative
    )
  ) {
    base = await gitOk(ctx.deps, cwd, ["rev-parse", "HEAD"]);

    for (const r of tx.fold.records) {
      if (r.kind !== "integrate" || r.data.phase !== "done") {
        continue;
      }

      const prerequisite = textValue(r.data["task"]);

      if (!prerequisites.includes(prerequisite)) {
        continue;
      }

      const commit = textValue(r.data["commit"]);

      if (
        // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
        (await gitOk(ctx.deps, cwd, ["merge-base", commit, base])) !== commit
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
    base = await gitOk(ctx.deps, integrationPath, ["rev-parse", "HEAD"]);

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
  const { id, section, prerequisites, tier: planTier } = taskId(ctx);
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
        tier: flag ?? previous?.record.data["tier"],
        escalates:
          flag !== undefined && flag !== effectiveTier(tx.fold, id, planTier),
      };

      const wantsRelaunch = ctx.values["relaunch"] === true;

      if (wantsRelaunch && !open(previous)) {
        refuse(
          "no-open-launch",
          `No open launch for ${id} to relaunch; run \`worktree create ${id}\` without --relaunch to open a new launch`
        );
      }

      if (wantsRelaunch && open(previous) && relaunchable(input, previous)) {
        return await relaunch(input, previous);
      }

      if (!open(previous)) {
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

      if (previous?.finished && !completion(tx.fold, previous)) {
        refuse("candidate-pending");
      }

      return open(previous)
        ? await reopen(input, previous)
        : await launchFresh(input, prerequisites, integration.path);
    }
  );

  return { ...result(value), postFold };
};

export const submit = async (ctx: HandlerContext) => {
  const { id, paths } = taskId(ctx);

  return await withPostFold(ctx.session, ctx.deps, async (tx) => {
    const launch = launches(tx.fold, id).at(-1);

    if (!open(launch)) {
      refuse("no-open-launch");
    }

    const cwd = path.resolve(
      ctx.session,
      textValue(launch.record.data["path"])
    );

    const base = textValue(launchBase(launch.record)["commit"]);
    let head = await gitOk(ctx.deps, cwd, ["rev-parse", "HEAD"]);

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
      const parent = await gitOk(ctx.deps, cwd, ["rev-parse", "HEAD^"]);

      if (parent !== base) {
        refuse(
          "submit-pending",
          "Writer HEAD is not one commit beyond its base"
        );
      }

      const diff = await gitPaths(ctx.deps, cwd, [
        "diff",
        "--name-only",
        "--no-renames",
        "-z",
        base,
        head,
        "--",
      ]);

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
  const { id } = taskId(ctx);
  const { reason } = ctx.values;

  if (typeof reason !== "string" || !reason.trim()) {
    throw new ToolError(1, "invalid-input", "A non-blank --reason is required");
  }

  return await withPostFold(ctx.session, ctx.deps, async (tx) => {
    const launch = launches(tx.fold, id).at(-1);

    if (!open(launch)) {
      refuse("no-open-launch");
    }

    const worktreePath = textValue(launch.record.data["path"]);
    const cwd = path.resolve(ctx.session, worktreePath);
    const head = await gitOk(ctx.deps, cwd, ["rev-parse", "HEAD"]);

    const tree = await testedTree(ctx.deps, ctx.session, cwd);

    const snapshot =
      tree === (await headTree(ctx.deps, cwd))
        ? head
        : await gitOk(ctx.deps, cwd, [
            "commit-tree",
            tree,
            "-p",
            head,
            "-m",
            `dispatch abandoned: ${id}`,
          ]);

    if (snapshot !== launchBase(launch.record)["commit"]) {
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
