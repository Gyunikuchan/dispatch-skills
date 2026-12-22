import path from "node:path";

import { safeRelativePath } from "./domain/relative-path.ts";
import { inspectionRuling } from "./evidence.ts";
import type { CurrentTree } from "./evidence.ts";
import { gitOk, gitRaw, readOnlyEnv } from "./git.ts";
import type { GitDeps } from "./git.ts";
import { syncedRecords } from "./integration-state.ts";
import { stringList, textValue } from "./narrow.ts";
import type { Check, InspectPaths } from "./plan-view.ts";
import type { Fold } from "./records.ts";

const treeOfCommit = async (deps: GitDeps, cwd: string, commit: string) =>
  await gitOk(deps, cwd, ["rev-parse", `${commit}^{tree}`], readOnlyEnv());

/** Whether clean syncs alone lead from the ruled tree to the head tree: walking the syncs newest first, each merge must hold the tree that the later step left, with no hand-resolved path, so no fix, repair or other commit intervened. */
const syncsOnly = async (
  deps: GitDeps,
  cwd: string,
  syncs: ReturnType<typeof syncedRecords>,
  headTree: string,
  ruledTree: string
) => {
  let cursor = headTree;

  for (const sync of syncs.toReversed()) {
    if (cursor === ruledTree) {
      break;
    }

    if (
      Object.hasOwn(sync.data, "resolved") &&
      stringList(sync.data["resolved"]).length > 0
    ) {
      return false;
    }

    // oxlint-disable-next-line eslint/no-await-in-loop -- each step reads the tree that the newer step left.
    const [merged, before] = await Promise.all([
      treeOfCommit(deps, cwd, textValue(sync.data["merge"])),
      treeOfCommit(deps, cwd, textValue(sync.data["head"])),
    ]);

    if (merged !== cursor) {
      return false;
    }

    // A no-op sync leaves the cursor where it is.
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

/** Whether every named path lists the same bytes (modes, blob ids, names) in both trees, each path segment names an existing path and no path-shaped token that is unsafe or absent, and no other absent path-shaped token may hide a glued name. */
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
        await gitRaw(
          deps,
          cwd,
          ["ls-tree", "-r", "-z", tree, "--", ...paths],
          readOnlyEnv()
        )
    )
  );

  // Equal listings: a path in either tree is unchanged, so the ruled listing answers existence too.
  if (ruled === undefined || ruled !== current) {
    return false;
  }

  const files = ruled
    .split("\0")
    .map((row) => row.slice(row.indexOf("\t") + 1));

  const exists = (token: string) => {
    const named = normalizedPath(token);

    return (
      named !== undefined &&
      files.some((file) => file === named || file.startsWith(`${named}/`))
    );
  };

  const absentPath = (token: string) =>
    !exists(token) && PATH_SHAPE.test(token);

  return (
    segments.every(
      (segment) => segment.some(exists) && !segment.some(absentPath)
    ) && !others.some((token) => absentPath(token) && UNCOVERED.test(token))
  );
};

/** Whether a ruling on the ruled tree still holds for `check`: only clean syncs lead to the head tree, and every path that the criterion names is byte-identical in both. A failed Git read is no proof. */
const holds = async (
  deps: GitDeps,
  cwd: string,
  walk: (ruled: string) => Promise<boolean>,
  check: Check,
  trees: { ruled: string; head: string }
) => {
  const named = check.inspectPaths;

  // NOTE: a failed Git read keeps the refusal; the criterion needs a new inspection.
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

/** The `inspect` criteria whose latest `met` ruling, stamped on an earlier tree, still holds: only clean caller syncs separate that tree from the clean current one, and every named path is byte-identical in both. Any uncertainty leaves the criterion out so it needs a new inspection. */
export const preservedInspections = async (
  deps: GitDeps,
  cwd: string,
  fold: Fold,
  planChecks: readonly Check[],
  current: CurrentTree
): Promise<ReadonlySet<string>> => {
  const syncs = syncedRecords(fold);

  if (current.testedTree !== current.headTree || syncs.length === 0) {
    return new Set();
  }

  // One walk per ruled tree: criteria ruled on the same tree share it.
  const walks = new Map<string, Promise<boolean>>();

  const walk = async (ruled: string) => {
    const known =
      walks.get(ruled) ?? syncsOnly(deps, cwd, syncs, current.headTree, ruled);

    walks.set(ruled, known);

    return await known;
  };

  const kept = await Promise.all(
    planChecks.map(async (check) => {
      const inspection = inspectionRuling(fold, check, current);
      const ruled = inspection?.ruling.data["tree"];

      return inspection?.bound === false &&
        typeof ruled === "string" &&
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
