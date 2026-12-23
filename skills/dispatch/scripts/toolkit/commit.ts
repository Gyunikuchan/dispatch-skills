import { errorMessage } from "../lib/fs-ext.ts";
import { isNonBlank } from "../lib/json.ts";
import {
  integrationLaneState,
  refuseNonCleanupPaths,
} from "./cleanup-checkpoint.ts";
import {
  CLEANUP_OBJECT_HINT,
  cleanupObject,
  deleteLaneState,
  resolveCleanup,
} from "./cleanup-lanes.ts";
import { cleanupScope, isCleanupOwned } from "./cleanup-scope.ts";
import { stableValue } from "./domain/stable-value.ts";
import { latestCleanup } from "./evidence.ts";
import { formatFixCommit, isFixFor, parseFixCommit } from "./fix-commit.ts";
import {
  changedPaths,
  diffPaths,
  gitOk,
  headCommit,
  headMessage,
  parentsOf,
  treeOf,
} from "./git.ts";
import type { HandlerContext } from "./handler.ts";
import { readJsonPayload, readRequiredReason } from "./input.ts";
import {
  ensureIntegration,
  refuseIntegrationPending,
  refuseSyncPending,
} from "./integration.ts";
import { withPostFold } from "./ledger.ts";
import type { LedgerTransaction } from "./ledger.ts";
import { present } from "./narrow.ts";
import { refuse, result, ToolError } from "./output.ts";
import { loadPlan } from "./plan-view.ts";
import { rowsOf, validateReviewFix } from "./records.ts";
import type { Fold, ReviewFix } from "./records.ts";

const readReviewFix = (ctx: HandlerContext) =>
  validateReviewFix(
    readJsonPayload(ctx, {
      fileFlag: "review-fix",
      inlineFlag: "review-fix-json",
      label: "review-fix",
      unreadableHint:
        "--review-fix expects a file path, so pass inline JSON with --review-fix-json",
    })
  );

const readTestCleanup = (ctx: HandlerContext) => {
  const value = readJsonPayload(ctx, {
    fileFlag: "test-cleanup",
    inlineFlag: "test-cleanup-json",
    label: "test-cleanup",
  });

  // The payload is one cleanup object or an array of lane report paths; the transaction decides which one the lane state allows.
  if (!Array.isArray(value) && !cleanupObject(value)) {
    throw new ToolError(1, "invalid-input", CLEANUP_OBJECT_HINT);
  }

  return value;
};

const readBoundPlan = (ctx: HandlerContext, fold: Fold) => {
  try {
    return loadPlan(fold, ctx.manifest);
  } catch (error) {
    const text = errorMessage(error);

    throw new ToolError(
      1,
      "invalid-input",
      `--helper-cleanup needs a readable bound plan: ${text.slice(0, 200)}`
    );
  }
};

/** The integration checkout that takes a commit: no task pick and no caller sync owns it. */
const openCommit = async (tx: LedgerTransaction, ctx: HandlerContext) => {
  refuseIntegrationPending(tx.fold);
  refuseSyncPending(tx.fold);

  const { path: cwd } = await ensureIntegration(tx, ctx);

  return {
    cwd,
    head: await headCommit(ctx.deps, cwd),
    changed: await changedPaths(ctx.deps, cwd, "HEAD"),
  };
};

/** Stage every change and commit with one `-m` paragraph per message; the hook point follows the commit, and the new HEAD returns. */
const commitAll = async (
  ctx: HandlerContext,
  cwd: string,
  messages: readonly string[]
) => {
  await gitOk(ctx.deps, cwd, ["add", "-A"]);
  await gitOk(ctx.deps, cwd, [
    "commit",
    ...messages.flatMap((message) => ["-m", message]),
  ]);
  await ctx.deps.hook?.("commit:after-commit");

  return await headCommit(ctx.deps, cwd);
};

/** A fix; a clean tree recovers the commit of an interrupted call from its message. */
const commitFix = async (
  ctx: HandlerContext,
  why: string,
  reviewFix: ReviewFix | undefined
) =>
  await withPostFold(ctx.session, ctx.deps, async (tx) => {
    const { cwd, head, changed } = await openCommit(tx, ctx);
    const session = ctx.manifest.safeSessionId;
    let commit = head;
    let recorded = reviewFix;

    if (changed.length > 0) {
      commit = await commitAll(
        ctx,
        cwd,
        formatFixCommit({ session, why, reviewFix })
      );
    } else {
      const made = parseFixCommit(await headMessage(ctx.deps, cwd));

      const known =
        rowsOf(tx.fold, "integrate", "fix").some(
          (row) => row.data.commit === head
        ) ||
        rowsOf(tx.fold, "integrate", "test-cleanup").some(
          (row) => row.data.to === head
        );

      if (
        known ||
        !isFixFor(made, session, why) ||
        made.cleanup !== undefined ||
        (reviewFix !== undefined &&
          (made.reviewFix === undefined ||
            stableValue(made.reviewFix) !== stableValue(reviewFix)))
      ) {
        refuse("no-changes");
      }

      recorded = made.reviewFix;
    }

    await tx.append({
      kind: "integrate",
      by: "tool",
      data: {
        phase: "fix",
        commit,
        reason: why,
        ...(recorded && { reviewFix: recorded }),
      },
    });

    return result({ commit, reason: why });
  });

/** The settled test cleanup of the integration. A clean tree recovers an interrupted commit from its message, or records HEAD as is for zero counts; `stated` is the caller's reason, and the counts name a cleanup without one. */
const commitTestCleanup = async (
  ctx: HandlerContext,
  stated: string | undefined,
  payload: unknown
) =>
  await withPostFold(ctx.session, ctx.deps, async (tx) => {
    const { cwd, head, changed } = await openCommit(tx, ctx);
    const session = ctx.manifest.safeSessionId;
    const dirty = changed.length > 0;

    const made = dirty
      ? undefined
      : parseFixCommit(await headMessage(ctx.deps, cwd));

    // A cleanup that covers HEAD is final; a late landing moves HEAD past it and allows a new record.
    if (latestCleanup(tx.fold)?.data.to === head) {
      refuse("test-cleanup-recorded");
    }

    const plan = loadPlan(tx.fold, ctx.manifest);

    const state = await integrationLaneState(
      ctx.session,
      tx.fold,
      ctx.deps,
      cwd,
      head
    );

    // NOTE: a clean retry after the commit reads the lane plan's head as HEAD^; every other commit starts from HEAD.
    const { counts, warnings } = resolveCleanup(
      ctx.session,
      state,
      payload,
      !dirty && state.kind === "committed" ? state.manifest.head : head
    );

    let reason =
      stated ??
      `test cleanup: deleted ${counts.deleted}, merged ${counts.merged}`;

    let from = head;
    let commit = head;

    if (dirty) {
      // A worker edit outside the cleanup scope never reaches the commit.
      refuseNonCleanupPaths(changed, cleanupScope(plan));

      commit = await commitAll(
        ctx,
        cwd,
        formatFixCommit({ session, why: reason, cleanup: counts })
      );
    } else if (made?.cleanup !== undefined || counts.deleted || counts.merged) {
      if (
        made?.session !== session ||
        made.cleanup !== stableValue(counts) ||
        (stated !== undefined && !isFixFor(made, session, stated))
      ) {
        refuse("no-changes");
      }

      // A commit made under a stated reason keeps the header form of that reason.
      reason = stated ?? made.reason;

      const [parent] = await parentsOf(ctx.deps, cwd, head);
      from = present(parent, "the parent of the cleanup commit");
    }

    await tx.append({
      kind: "integrate",
      by: "tool",
      data: {
        phase: "test-cleanup",
        from,
        fromTree: await treeOf(ctx.deps, cwd, from),
        to: commit,
        ...counts,
        reason,
      },
    });

    deleteLaneState(ctx.session);

    return result({
      commit,
      reason,
      from,
      ...counts,
      ...(warnings.length > 0 && { warnings }),
    });
  });

/** Deleted test helpers only. A crash after the commit leaves a clean tree, so a rerun refuses `no-changes` and no record exists; a late fix then reads as unaddressed. */
const commitHelperCleanup = async (ctx: HandlerContext, why: string) =>
  await withPostFold(ctx.session, ctx.deps, async (tx) => {
    const { cwd, changed } = await openCommit(tx, ctx);
    const scope = cleanupScope(readBoundPlan(ctx, tx.fold));

    if (changed.length === 0) {
      refuse("no-changes");
    }

    const removed = new Set(
      await diffPaths(ctx.deps, cwd, { from: "HEAD", filter: "D" })
    );

    const outside = changed.filter(
      (file) => !removed.has(file) || !isCleanupOwned(file, scope)
    );

    if (outside.length > 0) {
      const shown = outside.slice(0, 5).join(", ");
      const more = outside.length > 5 ? ` and ${outside.length - 5} more` : "";

      refuse(
        "helper-cleanup-out-of-scope",
        `Only deleted test paths qualify; found ${shown}${more}`
      );
    }

    const commit = await commitAll(
      ctx,
      cwd,
      formatFixCommit({ session: ctx.manifest.safeSessionId, why })
    );

    await tx.append({
      kind: "integrate",
      by: "tool",
      data: { phase: "helper-cleanup", commit, reason: why },
    });

    return result({ commit, reason: why });
  });

/** `worktree commit`: a fix, a test cleanup or a helper cleanup. */
export const commit = async (ctx: HandlerContext) => {
  if (ctx.args.length) {
    throw new ToolError(1, "invalid-input", "commit takes no task");
  }

  const hasReviewFix =
    ctx.values["review-fix"] !== undefined ||
    ctx.values["review-fix-json"] !== undefined;

  const hasTestCleanup =
    ctx.values["test-cleanup"] !== undefined ||
    ctx.values["test-cleanup-json"] !== undefined;

  if (hasReviewFix && hasTestCleanup) {
    throw new ToolError(
      1,
      "invalid-input",
      "--test-cleanup and --review-fix are mutually exclusive"
    );
  }

  if (ctx.values["helper-cleanup"] === true) {
    if (hasReviewFix || hasTestCleanup) {
      throw new ToolError(
        1,
        "invalid-input",
        "--helper-cleanup is mutually exclusive with --review-fix and --test-cleanup"
      );
    }

    return await commitHelperCleanup(ctx, readRequiredReason(ctx));
  }

  if (hasTestCleanup) {
    const payload = readTestCleanup(ctx);

    // The canonical payload describes a cleanup, so only the other commits must state why.
    const stated = isNonBlank(ctx.values["reason"])
      ? readRequiredReason(ctx)
      : undefined;

    return await commitTestCleanup(ctx, stated, payload);
  }

  const reviewFix = hasReviewFix ? readReviewFix(ctx) : undefined;

  return await commitFix(ctx, readRequiredReason(ctx), reviewFix);
};
