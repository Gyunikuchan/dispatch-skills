import path from "node:path";

import { atOrBelow } from "./domain/plan-paths.ts";
import { safeRelativePath } from "./domain/relative-path.ts";
import {
  criterionStatuses,
  inspectionRuling,
  isCleanTree,
} from "./evidence.ts";
import type { CurrentTree } from "./evidence.ts";
import { gitRaw, treeOf } from "./git.ts";
import type { GitDeps } from "./git.ts";
import { baseMoves } from "./integration-state.ts";
import type { Check, InspectPaths } from "./plan-view.ts";
import type { Fold } from "./records.ts";

/** Whether clean syncs and reopenings alone lead from the ruled tree to the head tree. */
const cleanMovesOnly = async (
  deps: GitDeps,
  cwd: string,
  moves: ReturnType<typeof baseMoves>,
  headTree: string,
  ruledTree: string
) => {
  let cursor = headTree;

  for (const { data } of moves.toReversed()) {
    if (cursor === ruledTree) {
      break;
    }

    if (data.phase === "synced" && (data.resolved ?? []).length > 0) {
      return false;
    }

    // oxlint-disable-next-line eslint/no-await-in-loop -- each step reads the tree that the newer step left.
    const [merged, before] = await Promise.all([
      treeOf(deps, cwd, data.merge),
      treeOf(deps, cwd, data.head),
    ]);

    if (merged !== cursor) {
      return false;
    }

    cursor = before;
  }

  return cursor === ruledTree;
};

const PATH_SHAPE = /\/|\.[^/.]+$/u;

// A character outside a plain path name, or a trailing `-`, means that a name may be glued to other text.
const UNCOVERED = /[^\w./-]|-$/u;

const normalizedPath = (token: string) =>
  safeRelativePath(token)
    ? path.posix.normalize(token).replace(/\/$/u, "")
    : undefined;

/** Whether every named path lists the same bytes in both trees; a token that may hide a path name fails it. */
const namedPathsHold = async (
  deps: GitDeps,
  cwd: string,
  trees: readonly [string, string],
  { segments, others }: InspectPaths
) => {
  const paths = new Set(
    [...segments.flat(), ...others].flatMap(
      (token) => normalizedPath(token) ?? []
    )
  );

  const [ruled, current] = await Promise.all(
    trees.map(
      async (tree) =>
        await gitRaw(deps, cwd, ["ls-tree", "-r", "-z", tree, "--", ...paths])
    )
  );

  if (ruled === undefined || ruled !== current) {
    return false;
  }

  const files = ruled
    .split("\0")
    .map((row) => row.slice(row.indexOf("\t") + 1));

  const exists = (token: string) => {
    const named = normalizedPath(token);

    return named !== undefined && files.some((file) => atOrBelow(file, named));
  };

  const absentPath = (token: string) =>
    !exists(token) && PATH_SHAPE.test(token);

  return (
    segments.every(
      (segment) => segment.some(exists) && !segment.some(absentPath)
    ) && !others.some((token) => absentPath(token) && UNCOVERED.test(token))
  );
};

const holds = async (
  deps: GitDeps,
  cwd: string,
  walk: (ruled: string) => Promise<boolean>,
  check: Check,
  trees: { ruled: string; head: string }
) => {
  const named = check.inspectPaths;

  try {
    return (
      !!named &&
      (await walk(trees.ruled)) &&
      (await namedPathsHold(deps, cwd, [trees.ruled, trees.head], named))
    );
  } catch {
    return false;
  }
};

/** The criteria whose ruling on an earlier tree still holds; any uncertainty leaves a criterion out, so it needs a new inspection. */
export const preservedInspections = async (
  deps: GitDeps,
  cwd: string,
  fold: Fold,
  planChecks: readonly Check[],
  current: CurrentTree
): Promise<ReadonlySet<string>> => {
  const moves = baseMoves(fold);

  if (!isCleanTree(current) || moves.length === 0) {
    return new Set();
  }

  const walks = new Map<string, Promise<boolean>>();

  const walk = async (ruled: string) => {
    const known =
      walks.get(ruled) ??
      cleanMovesOnly(deps, cwd, moves, current.headTree, ruled);

    walks.set(ruled, known);

    return await known;
  };

  const kept = await Promise.all(
    planChecks.map(async (check) => {
      const inspection = inspectionRuling(fold, check, current);
      const ruled = inspection?.ruling.data.tree;

      return inspection?.bound === false &&
        ruled !== undefined &&
        (await holds(deps, cwd, walk, check, {
          ruled,
          head: current.headTree,
        }))
        ? [check.criterion]
        : [];
    })
  );

  return new Set(kept.flat());
};

/** The criterion states on the checkout `cwd`, whose trees are `tree`. */
export const criteriaOn = async (
  deps: GitDeps,
  cwd: string,
  fold: Fold,
  planChecks: readonly Check[],
  tree: CurrentTree
) =>
  criterionStatuses(
    fold,
    planChecks,
    tree,
    await preservedInspections(deps, cwd, fold, planChecks, tree)
  );
