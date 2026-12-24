import { samePath } from "../lib/fs-ext.ts";
import { isClean, listWorktrees } from "./git.ts";
import type { GitDeps } from "./git.ts";
import { refuse } from "./output.ts";

export const registeredPaths = async (deps: GitDeps, root: string) => {
  const worktrees = await listWorktrees(deps, root);

  return worktrees.map((worktree) => worktree.path);
};

export const isRegistered = (registered: readonly string[], cwd: string) =>
  registered.some((p) => samePath(p, cwd));

export const uncommittedMessage = (rerun: string) =>
  `The integration worktree has uncommitted changes; commit or discard them, then rerun ${rerun}`;

/** Refuses while the integration checkout holds a staged, unstaged or untracked change; `message` names the next step. */
export const requireClean = async (
  deps: GitDeps,
  cwd: string,
  message: string
) => {
  if (!(await isClean(deps, cwd))) {
    refuse("integration-dirty", message);
  }
};
