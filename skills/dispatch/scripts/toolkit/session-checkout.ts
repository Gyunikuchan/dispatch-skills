import { samePath } from "../lib/fs-ext.ts";
import { git, gitOk, isClean, listWorktrees } from "./git.ts";
import type { GitDeps } from "./git.ts";
import { refuse } from "./output.ts";

export const registeredPaths = async (deps: GitDeps, root: string) => {
  const worktrees = await listWorktrees(deps, root);

  return worktrees.map((worktree) => worktree.path);
};

export const isRegistered = (registered: readonly string[], cwd: string) =>
  registered.some((p) => samePath(p, cwd));

/** Checks out again the session worktree whose directory `cwd` is gone. */
export const restoreCheckout = async (
  deps: GitDeps,
  root: string,
  cwd: string,
  target: { branch: string } | { commit: string }
) => {
  // NOTE: `worktree prune` would also end the registration of a stranded recovery sibling; a refusal means that Git registers nothing here.
  await git(deps, root, ["worktree", "remove", "--force", cwd]);

  await gitOk(deps, root, [
    "worktree",
    "add",
    ...("branch" in target
      ? [cwd, target.branch]
      : ["--detach", cwd, target.commit]),
  ]);
};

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
