import { atOrBelow } from "./domain/plan-paths.ts";
import {
  diffPaths,
  git,
  gitFault,
  gitPaths,
  gitRaw,
  withSessionIndex,
} from "./git.ts";
import type { TreeEntry } from "./git.ts";
import type { CliDeps } from "./handler.ts";
import { refuse } from "./output.ts";

/** The checkout a session delivers into; Git judges its content through temporary indexes in `session`. */
export interface CallerTree {
  deps: CliDeps;
  session: string;
  root: string;
}

// SECTION: reads

export const pathsEqualTo = async (
  { deps, session, root }: CallerTree,
  tree: string,
  subset: readonly string[]
) => {
  if (!subset.length) {
    return new Set<string>();
  }

  return await withSessionIndex(session, async (env) => {
    await gitRaw(deps, root, ["read-tree", tree], env);
    await gitRaw(deps, root, ["update-index", "-q", "--refresh"], env);

    const differing = new Set(
      await gitPaths(deps, root, ["diff-files", "--name-only", "-z"], env)
    );

    const others = await gitPaths(
      deps,
      root,
      ["ls-files", "--others", "-z"],
      env
    );

    return new Set(
      subset.filter(
        (p) => !differing.has(p) && !others.some((o) => atOrBelow(o, p))
      )
    );
  });
};

export const dirtyPaths = async ({ deps, root }: CallerTree) => {
  const [tracked, others] = await Promise.all([
    diffPaths(deps, root, { from: "HEAD" }),
    // Without exclude rules, Git lists the untracked and the ignored paths together.
    gitPaths(deps, root, ["ls-files", "--others", "-z"]),
  ]);

  return [...new Set([...tracked, ...others])];
};

/** The staged paths that `source` does not already hold as one of its `delivered` paths. */
export const strayStaged = async (
  { deps, root }: CallerTree,
  source: string,
  delivered: readonly string[]
) => {
  const stagedAgainst = async (tree: string) =>
    await gitPaths(deps, root, [
      "diff",
      "--cached",
      "--ita-visible-in-index",
      "--name-only",
      "--no-renames",
      "-z",
      tree,
      "--",
    ]);

  const staged = await stagedAgainst("HEAD");

  if (!staged.length) {
    return [];
  }

  const known = new Set(delivered);
  const differing = new Set(await stagedAgainst(source));

  return staged.filter((p) => !known.has(p) || differing.has(p));
};

// SECTION: write

/**
 * Moves the checkout to tree `target` through Git's two-tree merge, so bytes, modes, symlinks, deletions and dir/file swaps are Git's own.
 * The checkout holds tree `base` except at the `held` entries, which it already shows; without them Git would refuse those paths as locally modified.
 */
export const moveTree = async (
  { deps, session, root }: CallerTree,
  base: string,
  target: string,
  held: readonly TreeEntry[]
) => {
  await withSessionIndex(session, async (env) => {
    const write = async (args: string[], stdin?: string) =>
      await gitRaw(deps, root, args, env, stdin);

    await write(["read-tree", base]);
    let mergeBase = base;

    if (held.length) {
      const info = held.map(({ path, modes: [, mode], oid }) =>
        /^0+$/u.test(oid) ? `0 ${oid}\t${path}\0` : `${mode} ${oid}\t${path}\0`
      );

      await write(["update-index", "-z", "--index-info"], info.join(""));

      // Git checks directory/file conflicts against the merge base as well as the index.
      const tree = await write(["write-tree"]);

      mergeBase = tree.trim();
    }

    await write(["update-index", "-q", "--refresh"]);

    const args = ["read-tree", "-m", "-u", mergeBase, target];
    // The refusal below matches Git's English text.
    const merged = await git(deps, root, args, { ...env, LC_ALL: "C" });

    if (merged.exit) {
      if (/overwritten|not uptodate|untracked|Entry '/iu.test(merged.stderr)) {
        refuse("caller-dirty");
      }

      throw gitFault(args, root, merged);
    }
  });
};
