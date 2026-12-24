import { requireGate } from "./gates.ts";
import {
  git,
  gitOk,
  gitRaw,
  headCommit,
  headMessage,
  pathsDigest,
  refCommit,
  unmergedPaths,
} from "./git.ts";
import type { HandlerContext } from "./handler.ts";
import { readRequiredReason } from "./input.ts";
import { pendingIntegration } from "./integration-state.ts";
import {
  ensureIntegration,
  refuseIntegrationPending,
  refuseSyncPending,
} from "./integration.ts";
import { withPostFold } from "./ledger-append.ts";
import type { LedgerTransaction } from "./ledger-append.ts";
import { currentHashes, foldLedger } from "./ledger.ts";
import { present } from "./narrow.ts";
import { refuse, result, ToolError } from "./output.ts";
import { loadPlan, taskSection } from "./plan-view.ts";
import { binding } from "./records.ts";
import type { Fold } from "./records.ts";
import { abandonedRef } from "./refs.ts";
import { requireClean, uncommittedMessage } from "./session-checkout.ts";
import { candidate, isStale } from "./writer-state.ts";

const plannedTask = (ctx: HandlerContext) => {
  const id = present(ctx.args[0], "the task ID argument");
  taskSection(loadPlan(foldLedger(ctx.session), ctx.manifest), id);

  return id;
};

const checkGate = (ctx: HandlerContext, fold: Fold) => {
  requireGate(
    fold,
    currentHashes(ctx.manifest.repositoryRoot, binding(fold)),
    ctx.phases["plan-review"]
  );
};

/** Refuses a cherry-pick in progress that Dispatch did not start for the task. */
const refuseForeignPick = (rerun: string): never =>
  refuse(
    "integration-dirty",
    `The integration worktree holds a cherry-pick that is not of this task; finish or abort it there, then rerun ${rerun}`
  );

/** The commit that a stopped cherry-pick applies; undefined with none in progress. */
const cherryHead = async (ctx: HandlerContext, cwd: string) =>
  await refCommit(ctx.deps, cwd, "CHERRY_PICK_HEAD");

/** The HEAD commit when it holds the pick of `hash`, by its `-x` line or by its patch. */
const pickedCommit = async (ctx: HandlerContext, cwd: string, hash: string) => {
  const head = await headCommit(ctx.deps, cwd);
  const message = await headMessage(ctx.deps, cwd);

  if (message.includes(`(cherry picked from commit ${hash})`)) {
    return head;
  }

  const patchId = async (commit: string) => {
    const patch = await gitOk(ctx.deps, cwd, [
      "show",
      "--format=",
      "--no-ext-diff",
      commit,
    ]);

    const value = await gitRaw(
      ctx.deps,
      cwd,
      ["patch-id", "--stable"],
      undefined,
      `${patch}\n`
    );

    return value.split(/\s/u)[0];
  };

  const expected = await patchId(hash);

  return expected !== undefined &&
    expected !== "" &&
    expected === (await patchId(head))
    ? head
    : undefined;
};

/** Where the started pick of `hash` stands: stopped in the checkout, replaced there by another pick, committed without its record, or not begun. */
const pickState = async (ctx: HandlerContext, cwd: string, hash: string) => {
  const cherry = await cherryHead(ctx, cwd);

  if (cherry !== undefined) {
    return {
      kind: cherry === hash ? ("picking" as const) : ("foreign" as const),
    };
  }

  const commit = await pickedCommit(ctx, cwd, hash);

  return commit === undefined
    ? { kind: "none" as const }
    : { kind: "committed" as const, commit };
};

const done = async (tx: LedgerTransaction, id: string, commit: string) => {
  await tx.append({
    kind: "integrate",
    by: "tool",
    data: { phase: "done", task: id, commit },
  });

  return result({ task: id, commit });
};

const conflicts = async (
  tx: LedgerTransaction,
  id: string,
  paths: readonly string[]
) => {
  // NOTE: the started seq and paths digest keep relaunch and rerun conflicts from hitting key-conflict.
  const attempt = present(
    pendingIntegration(tx.fold),
    "the started integration"
  );

  await tx.append({
    kind: "integrate",
    by: "tool",
    key: `integrate:conflict:${id}:${attempt.seq}:${pathsDigest(paths)}`,
    data: { phase: "conflict", task: id, paths },
  });

  return {
    ok: false as const,
    exit: 0,
    reason: "conflict",
    summary: JSON.stringify({ task: id, paths }),
    value: { task: id, paths, reason: "conflict" },
  };
};

/** Picks the finished candidate of `id` onto the integration branch. A rerun records a pick that committed before its record, and a conflict returns its paths. */
export const integrate = async (ctx: HandlerContext, id: string) =>
  await withPostFold(ctx.session, ctx.deps, async (tx) => {
    checkGate(ctx, tx.fold);
    refuseIntegrationPending(tx.fold, id);
    refuseSyncPending(tx.fold);

    const launch = candidate(tx.fold, id);

    if (!launch) {
      refuse("no-candidate");
    }

    const hash = launch.finished.data.candidate;

    const rerun = `worktree land ${id}`;
    const active = pendingIntegration(tx.fold);
    const cwd = await ensureIntegration(tx, ctx);

    if (active) {
      const pick = await pickState(ctx, cwd, hash);

      if (pick.kind === "picking") {
        return await conflicts(tx, id, await unmergedPaths(ctx.deps, cwd));
      }

      if (pick.kind === "foreign") {
        refuseForeignPick(rerun);
      }

      if (pick.kind === "committed") {
        return await done(tx, id, pick.commit);
      }
    } else if ((await cherryHead(ctx, cwd)) !== undefined) {
      refuseForeignPick(rerun);
    }

    await requireClean(ctx.deps, cwd, uncommittedMessage(rerun));

    if (
      isStale(
        tx.fold,
        launch.record,
        taskSection(loadPlan(tx.fold, ctx.manifest), id)
      )
    ) {
      const ack = ctx.values["ack-stale"];

      if (typeof ack !== "string" || !ack.trim()) {
        refuse("stale-candidate");
      }

      await tx.append({
        kind: "ruling",
        by: "orchestrator",
        key: `ack-stale:${hash}`,
        data: {
          subject: `stale-candidate ${id} ${hash}`,
          ruling: "accepted",
          rationale: ack,
        },
      });
    }

    if (!active) {
      await tx.append({
        kind: "integrate",
        by: "tool",
        key: `integrate-started:${id}:${launch.launch}:${hash}`,
        data: { phase: "started", task: id, candidate: hash },
      });
    }

    const picked = await git(ctx.deps, cwd, ["cherry-pick", "-x", hash]);

    if (picked.exit) {
      const unmerged = await unmergedPaths(ctx.deps, cwd);

      if (unmerged.length > 0) {
        return await conflicts(tx, id, unmerged);
      }

      throw new ToolError("fault", picked.stderr || picked.stdout);
    }

    await ctx.deps.hook?.("integrate:after-pick");

    return await done(tx, id, await headCommit(ctx.deps, cwd));
  });

export const continueIntegration = async (ctx: HandlerContext) => {
  const id = plannedTask(ctx);

  return await withPostFold(ctx.session, ctx.deps, async (tx) => {
    checkGate(ctx, tx.fold);
    const active = pendingIntegration(tx.fold);
    const cwd = await ensureIntegration(tx, ctx);

    if (active?.data.task !== id) {
      return refuse(
        (await cherryHead(ctx, cwd)) === undefined
          ? "no-pending-integration"
          : "wrong-task"
      );
    }

    const pick = await pickState(ctx, cwd, active.data.candidate);

    if (pick.kind === "committed") {
      return await done(tx, id, pick.commit);
    }

    if (pick.kind !== "picking") {
      return refuse(
        pick.kind === "foreign" ? "wrong-task" : "no-pending-integration"
      );
    }

    const unmerged = await unmergedPaths(ctx.deps, cwd);

    if (unmerged.length > 0) {
      refuse("unresolved-conflict");
    }

    await gitOk(ctx.deps, cwd, ["add", "-A"]);
    await gitOk(
      ctx.deps,
      cwd,
      ["-c", "core.editor=true", "cherry-pick", "--continue"],
      { GIT_EDITOR: "true" }
    );
    await ctx.deps.hook?.("continue:after-commit");

    return await done(tx, id, await headCommit(ctx.deps, cwd));
  });
};

export const abort = async (ctx: HandlerContext) => {
  const id = plannedTask(ctx);
  const why = readRequiredReason(ctx);

  return await withPostFold(ctx.session, ctx.deps, async (tx) => {
    const owned = pendingIntegration(tx.fold)?.data.task === id;
    const launch = candidate(tx.fold, id);
    const cwd = await ensureIntegration(tx, ctx);

    if (!owned && (await cherryHead(ctx, cwd)) !== undefined) {
      refuse("wrong-task");
    }

    if (!launch) {
      refuse("no-candidate");
    }

    const hash = launch.finished.data.candidate;

    if (owned) {
      const pick = await pickState(ctx, cwd, hash);

      if (pick.kind === "foreign") {
        refuse("wrong-task");
      }

      if (pick.kind === "committed") {
        await done(tx, id, pick.commit);
        refuse("already-integrated");
      }

      if (pick.kind === "picking") {
        await gitOk(ctx.deps, cwd, ["cherry-pick", "--abort"]);
      }
    }

    await gitOk(ctx.deps, cwd, [
      "update-ref",
      abandonedRef(ctx.manifest.safeSessionId, id, launch.launch),
      hash,
    ]);
    await tx.append({
      kind: "integrate",
      by: "tool",
      key: `integrate-abandoned:${id}:${launch.launch}:${hash}`,
      data: { phase: "abandoned", task: id, candidate: hash, reason: why },
    });

    return result({ task: id, candidate: hash, abandoned: true });
  });
};
