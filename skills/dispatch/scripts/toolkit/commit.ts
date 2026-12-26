import { sortedJson } from "../lib/json.ts";
import { formatFixCommit, isFixFor, parseFixCommit } from "./fix-commit.ts";
import {
  changedPaths,
  gitOk,
  headCommit,
  headMessage,
  isClean,
} from "./git.ts";
import type { HandlerContext } from "./handler.ts";
import { readJsonPayload, readRequiredReason } from "./input.ts";
import { ensureIntegration } from "./integration.ts";
import { withPostFold } from "./ledger-append.ts";
import type { LedgerTransaction } from "./ledger-append.ts";
import { refuse, result } from "./output.ts";
import {
  refuseIntegrationPending,
  refuseLanded,
  refuseMovePending,
  refuseSyncPending,
} from "./pending-guards.ts";
import { recordedHead, rowsOf, validateReviewFix } from "./records.ts";
import type { ReviewFix } from "./records.ts";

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

const openCommit = async (tx: LedgerTransaction, ctx: HandlerContext) => {
  refuseMovePending(tx.fold);
  refuseLanded(tx.fold);
  refuseIntegrationPending(tx.fold);
  refuseSyncPending(tx.fold);

  const cwd = await ensureIntegration(tx, ctx);

  return {
    cwd,
    head: await headCommit(ctx.deps, cwd),
    changed: await changedPaths(ctx.deps, cwd, "HEAD"),
  };
};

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

/** A clean tree recovers the commit of an interrupted call from its message. */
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

      const known = rowsOf(tx.fold, "integrate").some(
        (row) => recordedHead(row) === head
      );

      if (
        known ||
        !isFixFor(made, session, why) ||
        (reviewFix !== undefined &&
          (made.reviewFix === undefined ||
            sortedJson(made.reviewFix) !== sortedJson(reviewFix)))
      ) {
        refuse(
          "no-changes",
          (await isClean(ctx.deps, cwd))
            ? undefined
            : `The files match HEAD, but the index still holds staged changes; run git reset in ${cwd} to clear them`
        );
      }

      recorded = made.reviewFix;
    }

    await tx.event("integrate", {
      phase: "fix",
      commit,
      reason: why,
      ...(recorded && { reviewFix: recorded }),
    });

    return result({ commit, reason: why });
  });

export const commit = async (ctx: HandlerContext) => {
  const reviewFix =
    ctx.values["review-fix"] !== undefined ||
    ctx.values["review-fix-json"] !== undefined
      ? readReviewFix(ctx)
      : undefined;

  return await commitFix(ctx, readRequiredReason(ctx), reviewFix);
};
