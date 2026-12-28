import { sha256 } from "../lib/hash.ts";
import { planGate, requireGate } from "./gates.ts";
import {
  git,
  gitFault,
  gitOk,
  gitRaw,
  headCommit,
  headMessage,
  refCommit,
  unmergedPaths,
} from "./git.ts";
import type { HandlerContext } from "./handler.ts";
import { conflictKey, pendingIntegration } from "./integration-state.ts";
import { ensureIntegration } from "./integration.ts";
import { withPostFold } from "./ledger-append.ts";
import type { LedgerTransaction } from "./ledger-append.ts";
import { foldLedger } from "./ledger.ts";
import { present } from "./narrow.ts";
import { refuse, result } from "./output.ts";
import { refuseHeld, stopsEveryTask } from "./pending-guards.ts";
import { loadPlan, taskSection } from "./plan-view.ts";
import { abandonedRef } from "./refs.ts";
import { requireClean, uncommittedMessage } from "./session-checkout.ts";
import { candidate, isStale } from "./writer-state.ts";

const plannedTask = (ctx: HandlerContext) => {
  const id = present(ctx.args[0], "the task ID argument");
  taskSection(loadPlan(foldLedger(ctx.session), ctx.manifest), id);

  return id;
};

const refuseForeignPick = (rerun: string): never =>
  refuse(
    "integration-dirty",
    `The integration worktree holds a cherry-pick that is not of this task; finish or abort it there, then rerun ${rerun}`
  );

const cherryHead = async (ctx: HandlerContext, cwd: string) =>
  await refCommit(ctx.deps, cwd, "CHERRY_PICK_HEAD");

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
  await tx.event("integrate", { phase: "done", task: id, commit });

  return result({ task: id, commit });
};

const conflicts = async (
  tx: LedgerTransaction,
  id: string,
  paths: string[]
) => {
  const attempt = present(
    pendingIntegration(tx.fold),
    "the started integration"
  );

  await tx.event(
    "integrate",
    { phase: "conflict", task: id, paths },
    conflictKey(attempt, paths)
  );

  return {
    ok: false as const,
    reason: "conflict" as const,
    summary: `task ${id}; ${paths.length} paths`,
    value: { task: id, paths, reason: "conflict" },
  };
};

// NOTE: `cherry-pick --continue` stops again on a pick that changes nothing, so `commit` ends every stopped pick.
const finishPick = async (
  ctx: HandlerContext,
  tx: LedgerTransaction,
  id: string,
  cwd: string
) => {
  await gitOk(ctx.deps, cwd, ["add", "-A"]);
  await gitOk(ctx.deps, cwd, [
    "commit",
    "--allow-empty",
    "--no-edit",
    "--cleanup=strip",
  ]);
  await ctx.deps.hook?.("continue:after-commit");

  return await done(tx, id, await headCommit(ctx.deps, cwd));
};

/** A rerun records a pick that committed before its record. */
export const integrate = async (ctx: HandlerContext, id: string) =>
  await withPostFold(ctx.session, ctx.deps, async (tx) => {
    requireGate(planGate(ctx, tx.fold));
    refuseHeld(tx.fold, (hold) => hold.state !== "pick" || hold.task !== id);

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
        const unmerged = await unmergedPaths(ctx.deps, cwd);

        return unmerged.length > 0
          ? await conflicts(tx, id, unmerged)
          : await finishPick(ctx, tx, id, cwd);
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

      if (ack === undefined) {
        refuse("stale-candidate");
      }

      await tx.append({
        kind: "ruling",
        by: "orchestrator",
        key: `ack-stale:${hash}:${sha256(ack).slice(0, 16)}`,
        data: {
          subject: `stale-candidate ${id} ${hash}`,
          ruling: "accepted",
          rationale: ack,
        },
      });
    }

    if (!active) {
      await tx.event("integrate", {
        phase: "started",
        task: id,
        candidate: hash,
      });
    }

    const args = ["cherry-pick", "-x", "--keep-redundant-commits", hash];
    const picked = await git(ctx.deps, cwd, args);

    if (picked.exit) {
      const unmerged = await unmergedPaths(ctx.deps, cwd);

      if (unmerged.length > 0) {
        return await conflicts(tx, id, unmerged);
      }

      throw gitFault(args, cwd, picked);
    }

    await ctx.deps.hook?.("integrate:after-pick");

    return await done(tx, id, await headCommit(ctx.deps, cwd));
  });

export const continueIntegration = async (ctx: HandlerContext) => {
  const id = plannedTask(ctx);

  return await withPostFold(ctx.session, ctx.deps, async (tx) => {
    requireGate(planGate(ctx, tx.fold));
    refuseHeld(tx.fold, stopsEveryTask);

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
      refuse(
        "unresolved-conflict",
        `Resolve and stage each path in the integration worktree, then rerun: ${JSON.stringify({ paths: unmerged })}`
      );
    }

    return await finishPick(ctx, tx, id, cwd);
  });
};

export const abort = async (ctx: HandlerContext) => {
  const id = plannedTask(ctx);
  const why = present(ctx.values.reason, "--reason");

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
    await tx.event("integrate", {
      phase: "abandoned",
      task: id,
      candidate: hash,
      reason: why,
    });

    return result({ task: id, candidate: hash, abandoned: true });
  });
};
