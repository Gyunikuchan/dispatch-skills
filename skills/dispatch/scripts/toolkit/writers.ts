import fs from "node:fs";
import path from "node:path";

import { SESSION_WORKTREES } from "../lib/session-paths.ts";
import { currentTree, isCleanTree } from "./evidence.ts";
import {
  changedPaths,
  diffPaths,
  gitOk,
  headCommit,
  isAncestor,
  parentsOf,
} from "./git.ts";
import type { HandlerContext } from "./handler.ts";
import { readRequiredReason } from "./input.ts";
import { integratedTasks } from "./integration-state.ts";
import { refreshIntegration } from "./integration.ts";
import { withPostFold } from "./ledger-append.ts";
import type { LedgerTransaction } from "./ledger-append.ts";
import { foldLedger } from "./ledger.ts";
import { present } from "./narrow.ts";
import { result, refuse, ToolError } from "./output.ts";
import { loadPlan, ownedPaths, taskSection } from "./plan-view.ts";
import { rowsOf } from "./records.ts";
import type { Fold } from "./records.ts";
import { abandonedRef, candidateRef } from "./refs.ts";
import {
  isRegistered,
  registeredPaths,
  restoreCheckout,
} from "./session-checkout.ts";
import { effectiveTier, launches, writerBriefFile } from "./writer-state.ts";
import type { Launch } from "./writer-state.ts";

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

const isRegisteredWorktree = async (
  { deps, manifest }: HandlerContext,
  cwd: string
) => isRegistered(await registeredPaths(deps, manifest.repositoryRoot), cwd);

interface CreateInput {
  tx: LedgerTransaction;
  ctx: HandlerContext;
  id: string;
  section: string;
  rows: Launch[];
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

  await restoreCheckout(ctx.deps, ctx.manifest.repositoryRoot, cwd, {
    commit: previous.record.data.base.commit,
  });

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

/** `preflight` runs inside the create transaction before any worktree or record, so a refused gate leaves nothing behind. */
export const create = async (
  ctx: HandlerContext,
  preflight?: (fold: Fold, task: string) => void
) => {
  const id = present(ctx.args[0], "the task ID argument");
  const { section, prerequisites, tier: planTier } = plannedTask(ctx, id);
  const withBrief = ctx.values["brief"] === true;
  const flag = ctx.values["tier"];

  if (flag !== undefined && flag !== "coding") {
    throw new ToolError("invalid-input", "--tier takes only coding");
  }

  const { value, postFold } = await withPostFold(
    ctx.session,
    ctx.deps,
    async (tx) => {
      preflight?.(tx.fold, id);

      const rows = launches(tx.fold, id);
      const previous = rows.at(-1);

      const input = {
        tx,
        ctx,
        id,
        section,
        rows,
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
        const integrated = integratedTasks(tx.fold);

        const pending = prerequisites.filter(
          (task) => !integrated.includes(task)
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

      const integrationPath = await refreshIntegration(tx, ctx);

      if (previous?.state === "submitted") {
        refuse("candidate-pending");
      }

      return open
        ? await reopen(input, open)
        : await launchFresh(input, prerequisites, integrationPath);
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
