import fs from "node:fs";
import path from "node:path";

import { samePath } from "../lib/fs-ext.ts";
import { SESSION_WORKTREES } from "../lib/session-paths.ts";
import { currentTree, isCleanTree } from "./evidence.ts";
import {
  gitOk,
  headBranch,
  headCommit,
  isAncestor,
  listWorktrees,
  refCommit,
} from "./git.ts";
import type { CliDeps, HandlerContext } from "./handler.ts";
import {
  integrationClosed,
  integrationRecord,
  openingRows,
  pendingIntegration,
  pendingSync,
} from "./integration-state.ts";
import type { LedgerTransaction } from "./ledger-append.ts";
import { refuse, ToolError } from "./output.ts";
import { requireBoundPlan } from "./plan-view.ts";
import { rowsOf } from "./records.ts";
import type { Fold } from "./records.ts";
import { integrationBranch } from "./refs.ts";

/** Refuses while a task pick other than that of `task` owns the integration worktree. */
export const refuseIntegrationPending = (fold: Fold, task?: string) => {
  const active = pendingIntegration(fold)?.data.task;

  if (active !== undefined && active !== task) {
    refuse("integration-pending", active);
  }
};

// A pending caller sync owns the integration worktree until `worktree deliver` completes it.
export const refuseSyncPending = (fold: Fold) => {
  if (pendingSync(fold)) {
    refuse(
      "sync-pending",
      "A caller sync is pending in the integration worktree; run worktree deliver to complete it"
    );
  }
};

/** The absolute path of the integration checkout; the first call creates the checkout and records it, and a later one restores a missing directory. */
export const ensureIntegration = async (
  tx: LedgerTransaction,
  ctx: HandlerContext
) => {
  const { session, manifest, deps } = ctx;

  requireBoundPlan(tx.fold);

  const record = integrationRecord(tx.fold);

  const { path: relative, branch } = record?.data ?? {
    path: `${SESSION_WORKTREES}/integration`,
    branch: integrationBranch(manifest.safeSessionId),
  };

  const cwd = path.resolve(session, relative);
  const root = manifest.repositoryRoot;

  if (record) {
    if (!fs.existsSync(cwd)) {
      await gitOk(deps, root, ["worktree", "prune"]);
      await gitOk(deps, root, ["worktree", "add", cwd, branch]);
    }

    return cwd;
  }

  const caller = await headBranch(deps, root);

  if (caller === null) {
    throw new ToolError(4, "caller-detached", "Caller HEAD is detached");
  }

  const worktrees = await listWorktrees(deps, root);

  const adopted = worktrees.find(
    (worktree) => worktree.branch === `refs/heads/${branch}`
  );

  if (adopted && !samePath(adopted.path, cwd)) {
    throw new ToolError(
      2,
      "fault",
      "Integration branch is registered at another path"
    );
  }

  if (!adopted) {
    // NOTE: Git keeps the branch of a `worktree add -b` whose checkout failed, and `-b` refuses an existing branch.
    const kept = await refCommit(deps, root, `refs/heads/${branch}`);

    fs.mkdirSync(path.dirname(cwd), { recursive: true });
    await gitOk(deps, root, [
      "worktree",
      "add",
      ...(kept === undefined
        ? ["-b", branch, cwd, await headCommit(deps, root)]
        : [cwd, branch]),
    ]);
  }

  const base = await headCommit(deps, cwd);

  await tx.append({
    kind: "integrate",
    by: "tool",
    data: {
      phase: "opened",
      path: relative,
      branch,
      base,
      dest: { path: root, branch: caller },
    },
  });

  return cwd;
};

/** The caller HEAD and branch, with the latest opening, that the unused checkout at `cwd` lags; null when nothing moved or the checkout is in use. An unused checkout is open and holds no writer launch, sync, delivery or commit that the caller lacks, so it moves without losing work. */
export const checkoutLag = async (
  deps: CliDeps,
  root: string,
  fold: Fold,
  cwd: string
) => {
  const record = integrationRecord(fold);

  if (
    !record ||
    integrationClosed(fold) ||
    rowsOf(fold, "writer", "launched").length > 0 ||
    openingRows(fold, "sync-started", "synced", "deliver-started", "delivered")
      .length > 0
  ) {
    return null;
  }

  const { base, dest } = record.data;
  const branch = await headBranch(deps, root);
  const head = await headCommit(deps, root);

  if (head === base && branch === dest.branch) {
    return null;
  }

  const own = await headCommit(deps, cwd);

  return own === base || (await isAncestor(deps, root, own, head))
    ? { head, branch, opened: record.data }
    : null;
};

/** `ensureIntegration`, then moves an unused checkout to a moved caller HEAD and records it as a new opening. */
export const refreshIntegration = async (
  tx: LedgerTransaction,
  ctx: HandlerContext
) => {
  const { session, manifest, deps } = ctx;
  const root = manifest.repositoryRoot;
  const cwd = await ensureIntegration(tx, ctx);
  const lag = await checkoutLag(deps, root, tx.fold, cwd);

  if (!lag) {
    return cwd;
  }

  if (lag.branch === null) {
    throw new ToolError(4, "caller-detached", "Caller HEAD is detached");
  }

  if (!isCleanTree(await currentTree(deps, session, cwd))) {
    refuse(
      "integration-dirty",
      "The caller moved and the integration checkout holds uncommitted work; commit or discard it, then rerun"
    );
  }

  await gitOk(deps, cwd, ["reset", "--keep", lag.head]);
  await deps.hook?.("refresh:after-move");

  const { path: relative, branch } = lag.opened;

  // NOTE: the default key hashes the data, so a caller that returns to an earlier commit would dedupe to the old opening.
  await tx.append({
    kind: "integrate",
    by: "tool",
    key: `integrate:opened:${tx.fold.lastSeq}`,
    data: {
      phase: "opened",
      path: relative,
      branch,
      base: lag.head,
      dest: { path: root, branch: lag.branch },
    },
  });

  return cwd;
};
