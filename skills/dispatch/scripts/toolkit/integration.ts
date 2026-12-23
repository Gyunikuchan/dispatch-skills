import fs from "node:fs";
import path from "node:path";

import { samePath } from "../lib/fs-ext.ts";
import { SESSION_WORKTREES } from "../lib/session-paths.ts";
import { gitOk, headBranch, listWorktrees } from "./git.ts";
import type { HandlerContext } from "./handler.ts";
import { integrationRecord } from "./integration-state.ts";
import type { LedgerTransaction } from "./ledger-append.ts";
import { present, textValue } from "./narrow.ts";
import { ToolError } from "./output.ts";
import { requireBoundPlan } from "./plan-view.ts";

export const ensureIntegration = async (
  tx: LedgerTransaction,
  ctx: HandlerContext
) => {
  const { session, manifest, deps } = ctx;

  requireBoundPlan(tx.fold);

  const record = integrationRecord(tx.fold);

  const relative = textValue(
    record?.data.path ?? `${SESSION_WORKTREES}/integration`
  );

  const cwd = path.resolve(session, relative);

  const branch = textValue(
    record?.data.branch ?? `dispatch/${manifest.safeSessionId}/integration`
  );

  const root = manifest.repositoryRoot;

  if (record) {
    if (!fs.existsSync(cwd)) {
      await gitOk(deps, root, ["worktree", "prune"]);
      await gitOk(deps, root, ["worktree", "add", cwd, branch]);
    }

    return { path: cwd, branch, record };
  }

  const caller = await headBranch(deps, root);

  if (caller === null) {
    throw new ToolError(4, "caller-detached", "Caller HEAD is detached");
  }

  const worktrees = await listWorktrees(deps, root);

  const adopted = worktrees.find(
    (worktree) => worktree.branch === `refs/heads/${branch}`
  );

  let base: string;

  if (adopted) {
    if (!samePath(adopted.path, cwd)) {
      throw new ToolError(
        2,
        "fault",
        "Integration branch is registered at another path"
      );
    }

    base = await gitOk(deps, cwd, ["rev-parse", "HEAD"]);
  } else {
    base = await gitOk(deps, root, ["rev-parse", "HEAD"]);
    fs.mkdirSync(path.dirname(cwd), { recursive: true });
    await gitOk(deps, root, ["worktree", "add", "-b", branch, cwd, base]);
  }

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

  return {
    path: cwd,
    branch,
    record: present(
      integrationRecord(tx.fold),
      "the opened integration record"
    ),
  };
};
