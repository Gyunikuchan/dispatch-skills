import { inspectionRuling } from "./evidence.ts";
import type { CurrentTree } from "./evidence.ts";
import { gitOk, gitRaw, readOnlyEnv } from "./git.ts";
import type { GitDeps } from "./git.ts";
import { syncedRecords } from "./integration-state.ts";
import { stringList, textValue } from "./narrow.ts";
import type { Check } from "./plan-view.ts";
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

/** Whether every path lists the same bytes (modes, blob ids, names) in both trees; `required` also needs at least one entry, so a path absent from both trees is the same only when it is not required. */
const sameBytes = async (
  deps: GitDeps,
  cwd: string,
  trees: readonly [string, string],
  paths: readonly string[],
  required: boolean
) => {
  const same = await Promise.all(
    paths.map(async (file) => {
      const [ruled, current] = await Promise.all(
        trees.map(
          async (tree) =>
            await gitRaw(
              deps,
              cwd,
              ["ls-tree", "-r", "-z", tree, "--", file],
              readOnlyEnv()
            )
        )
      );

      return (!required || ruled !== "") && ruled === current;
    })
  );

  return same.every(Boolean);
};

/** Whether a ruling on the ruled tree still holds for `check`: only clean syncs lead to the head tree, every `Review:` path exists and is byte-identical in both, and so is every file of the owning task, a path absent from both included. A failed Git read is no proof. */
const holds = async (
  deps: GitDeps,
  cwd: string,
  walk: (ruled: string) => Promise<boolean>,
  check: Check,
  trees: { ruled: string; head: string }
) => {
  const paths = check.inspectPaths ?? [];
  const both = [trees.ruled, trees.head] as const;

  // NOTE: a failed Git read keeps the refusal; the criterion needs a new inspection.
  try {
    return (
      paths.length > 0 &&
      (await walk(trees.ruled)) &&
      (await sameBytes(deps, cwd, both, paths, true)) &&
      (await sameBytes(deps, cwd, both, check.taskPaths ?? [], false))
    );
  } catch {
    return false;
  }
};

/** The `inspect` criteria whose latest `met` ruling, stamped on an earlier tree, still holds: only clean caller syncs separate that tree from the clean current one, and every inspected path is byte-identical in both. Any uncertainty leaves the criterion out so it needs a new inspection. */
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
