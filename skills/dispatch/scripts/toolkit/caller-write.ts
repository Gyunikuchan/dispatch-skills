// The caller checkout as Dispatch writes it: one writer at a time, on the recorded branch, over no path that holds other work.
import path from "node:path";

import {
  dirtyPaths,
  moveTree,
  pathsEqualTo,
  strayStaged,
} from "./caller-tree.ts";
import type { CallerTree } from "./caller-tree.ts";
import { atOrBelow } from "./domain/plan-paths.ts";
import {
  diffPaths,
  entriesBetween,
  gitCommonDir,
  isAncestor,
  isSparseCheckout,
  refCommit,
} from "./git.ts";
import type { TreeEntry } from "./git.ts";
import type { CliDeps } from "./handler.ts";
import type { IntegrateRow } from "./integration-state.ts";
import type { LedgerTransaction } from "./ledger-append.ts";
import { withLockFile } from "./lock.ts";
import { refuse } from "./output.ts";

const DELIVER_LOCK_WAIT_MS = 10_000;

/** Holds the one lock of every Dispatch session that delivers into the repository at `root`. */
export const withDeliveryLock = async <T>(
  deps: CliDeps,
  root: string,
  fn: () => Promise<T>
) =>
  await withLockFile(
    path.join(await gitCommonDir(deps, root), "dispatch-deliver.lock"),
    deps,
    DELIVER_LOCK_WAIT_MS,
    fn
  );

/** The caller checkout at the commit that a write starts from. */
export interface CallerBase {
  caller: CallerTree;
  dest: IntegrateRow<"opened">["data"]["dest"];
  from: string;
  /** Keeps the delivered source when the integration branch is gone. */
  ref: string;
}

export interface TreeWrite {
  source: string;
  paths: string[];
  /** The entries of `paths`, relative to the commit that the caller is at. */
  entries: TreeEntry[];
}

const overlaps = (p: string, q: string) => atOrBelow(p, q) || atOrBelow(q, p);

export const blockedRecovery = (message: string): never =>
  refuse(
    "recovery-blocked",
    `${
      message
    }; preserve session refs and worktrees and inspect the recovery evidence`
  );

/** Null when the caller is on the recorded branch. `why` ends before "on branch", and `action` names the worktree command to rerun. */
export const offBranch = (
  { branch }: { branch: string | null },
  recorded: string,
  why: string,
  action: "deliver" | "drop" | "reopen" | "squash"
) =>
  branch === recorded
    ? null
    : `Caller is ${branch === null ? "detached" : `on ${branch}`}; ${why} on branch ${recorded}; ask the user to run git switch ${recorded}, then rerun worktree ${action}`;

/** The commit that `ref` keeps, all zeros for none; the ref follows `source` to a descendant only, because any other move would drop the preserved copy. */
export const retainedAt = async (
  deps: CliDeps,
  cwd: string,
  ref: string,
  source: string
) => {
  const retained = await refCommit(deps, cwd, ref);

  if (retained === undefined) {
    return "0".repeat(source.length);
  }

  if (retained !== source && !(await isAncestor(deps, cwd, retained, source))) {
    blockedRecovery(
      `${ref} keeps ${retained}, which the integration commit ${source} does not descend from`
    );
  }

  return retained;
};

/** An unlanded write of another source or base, whose own paths return to the caller HEAD before anything else is written. */
interface StaleWrite extends TreeWrite {
  from: string;
}

export const staleWrite = async (
  { caller: { deps, root }, from }: Pick<CallerBase, "caller" | "from">,
  { data }: IntegrateRow<"deliver-started" | "delivered">
): Promise<StaleWrite> => {
  const paths = await diffPaths(deps, root, {
    from: data.from,
    to: data.source,
  });

  const entries = await entriesBetween(deps, root, from, data.source);

  return {
    from: data.from,
    source: data.source,
    paths,
    entries: entries.filter((e) => paths.includes(e.path)),
  };
};

/** Refuses unless the paths of `delivery` and `stale` hold no other work. An earlier attempt may have written some of them when `resumed` or with a `stale` write, so a path that still holds one of their trees is ours. */
export const requireCallerFree = async (
  { caller, from, ref }: Pick<CallerBase, "caller" | "from" | "ref">,
  {
    delivery,
    resumed = false,
    written = resumed,
    stale,
  }: {
    delivery?: TreeWrite;
    resumed?: boolean;
    /** Whether an earlier attempt can have written the paths of `delivery`. */
    written?: boolean;
    stale?: StaleWrite | undefined;
  }
) => {
  const { source = from, paths = [], entries = [] } = delivery ?? {};

  const [sparse, stray] = await Promise.all([
    isSparseCheckout(caller.deps, caller.root),
    strayStaged(caller, source, paths),
  ]);

  if (sparse) {
    refuse("unsupported-sparse");
  }

  if (entries.some((e) => e.modes.includes("160000"))) {
    refuse("unsupported-entry");
  }

  if (stray.length) {
    refuse(
      "caller-dirty",
      `Staged changes overlap the delivery: ${stray.join(
        ", "
      )}; unstage or commit them first`
    );
  }

  const touched = [...paths, ...(stale?.paths ?? [])];
  const changed = await dirtyPaths(caller);
  const dirty = changed.filter((p) => touched.some((q) => overlaps(p, q)));

  // Only these can hold an earlier write: restoring any other path would drop the user's own edit.
  const restorable = new Set([
    ...(written ? paths : []),
    ...(stale?.paths ?? []),
  ]);

  const refuseOthers = (ours: ReadonlySet<string>) => {
    const blocked = dirty.filter((p) => !ours.has(p));

    if (blocked.length) {
      const earlier = blocked.filter((p) => restorable.has(p));
      const own = blocked.filter((p) => !restorable.has(p));

      const advice = [
        ...(earlier.length
          ? [
              `restore ${own.length ? `${earlier.join(", ")} ` : ""}with git restore --source=${ref} -- <path>, or move or discard them`,
            ]
          : []),
        ...(own.length
          ? [
              `commit, stash or move ${earlier.length ? own.join(", ") : "them"}`,
            ]
          : []),
      ];

      refuse(
        "caller-dirty",
        `Caller paths overlap delivered paths: ${blocked.join(", ")}; ${advice.join("; ")}`
      );
    }
  };

  refuseOthers(new Set(resumed || stale ? touched : []));

  const alreadyAtSource = delivery
    ? await pathsEqualTo(caller, source, dirty)
    : new Set<string>();

  refuseOthers(
    new Set([
      ...(await pathsEqualTo(caller, from, dirty)),
      ...alreadyAtSource,
      ...(stale ? await pathsEqualTo(caller, stale.source, dirty) : []),
    ])
  );

  return alreadyAtSource;
};

export const withdraw = async (
  tx: LedgerTransaction,
  { caller, dest, from }: Pick<CallerBase, "caller" | "dest" | "from">,
  stale: StaleWrite
) => {
  const written = await pathsEqualTo(caller, stale.source, stale.paths);
  const restore = stale.entries.filter((entry) => written.has(entry.path));

  if (restore.length) {
    await moveTree(caller, from, from, restore);
  }

  const restored = await pathsEqualTo(caller, from, stale.paths);

  if (restored.size !== stale.paths.length) {
    refuse("caller-dirty");
  }

  await tx.event("integrate", {
    phase: "withdrawn",
    dest,
    from: stale.from,
    source: stale.source,
  });
};
