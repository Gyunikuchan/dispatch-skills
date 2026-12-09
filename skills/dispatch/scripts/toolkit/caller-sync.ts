import {
  changedPaths,
  git,
  gitFault,
  gitOk,
  gitPaths,
  isAncestor,
  pathsDigest,
  readOnlyEnv,
} from "./git.ts";
import type { GitDeps } from "./git.ts";
import type { CliDeps } from "./handler.ts";
import { pendingSync } from "./integration-state.ts";
import type { LedgerTransaction } from "./ledger.ts";
import { present, stringList, textValue } from "./narrow.ts";
import { capSummary, refuse } from "./output.ts";
import { isPhase } from "./records.ts";

type SyncDeps = GitDeps & Pick<CliDeps, "hook">;

// `git merge-tree --write-tree` needs this Git.
const MINIMUM_GIT: [number, number] = [2, 38];

const blocked = (message: string, action: string): never =>
  refuse("recovery-blocked", `${message}; ${action}`);

const RERUN = "rerun worktree deliver";

// SECTION: Git state of the integration worktree
const observe = async (deps: SyncDeps, cwd: string) => {
  const [head, mergeHead, unmerged] = await Promise.all([
    gitOk(deps, cwd, ["rev-parse", "HEAD"], readOnlyEnv()),
    git(
      deps,
      cwd,
      ["rev-parse", "--quiet", "--verify", "MERGE_HEAD"],
      readOnlyEnv()
    ),
    gitPaths(
      deps,
      cwd,
      ["diff", "--name-only", "--diff-filter=U", "-z"],
      readOnlyEnv()
    ),
  ]);

  return {
    head,
    mergeHead: mergeHead.exit ? undefined : mergeHead.stdout.trim(),
    unmerged,
  };
};

const requireSupportedGit = async (deps: SyncDeps, cwd: string) => {
  const args = ["--version"];
  const out = await git(deps, cwd, args);

  if (out.exit) {
    throw gitFault(args, cwd, out);
  }

  const found = /(?<major>\d+)\.(?<minor>\d+)/u.exec(out.stdout)?.groups;
  const major = Number(found?.["major"]);
  const minor = Number(found?.["minor"]);

  if (
    !found ||
    major < MINIMUM_GIT[0] ||
    (major === MINIMUM_GIT[0] && minor < MINIMUM_GIT[1])
  ) {
    blocked(
      `Git reports "${out.stdout.trim()}"; Dispatch needs Git ${MINIMUM_GIT.join(".")} or later`,
      `update Git to ${MINIMUM_GIT.join(".")} or later, then ${RERUN}`
    );
  }
};

// SECTION: Records
const recordSynced = async (
  tx: LedgerTransaction,
  data: { from: string; to: string; head: string; merge: string },
  resolved: string[]
): Promise<never> => {
  await tx.append({
    kind: "integrate",
    by: "tool",
    data: {
      phase: "synced",
      ...data,
      ...(resolved.length && { resolved }),
    },
  });

  return refuse(
    "checks-required",
    `Integration holds caller commit ${data.to} at ${data.merge}; run check run on it, then ${RERUN}`
  );
};

// The paths that the sync owner changed: every conflict path, and every path in which the merge differs from the automatic merge, whoever changed it.
const resolvedPaths = async (
  deps: SyncDeps,
  tx: LedgerTransaction,
  cwd: string,
  started: { seq: number; head: string; to: string },
  merge: string
) => {
  const conflicted = tx.fold.records
    .filter(
      (row) =>
        row.seq > started.seq &&
        isPhase(row, "integrate", "sync-conflict") &&
        row.data["to"] === started.to
    )
    .flatMap((row) => stringList(row.data["paths"]));

  const mergeArgs = ["merge-tree", "--write-tree", started.head, started.to];
  const automatic = await git(deps, cwd, mergeArgs, readOnlyEnv());

  if (automatic.exit > 1) {
    throw gitFault(mergeArgs, cwd, automatic);
  }

  const differing = await gitPaths(
    deps,
    cwd,
    [
      "diff",
      "--name-only",
      "--no-renames",
      "-z",
      textValue(automatic.stdout.split("\n")[0]).trim(),
      `${merge}^{tree}`,
    ],
    readOnlyEnv()
  );

  return [...new Set([...conflicted, ...differing])].toSorted();
};

// SECTION: Sync
interface SyncTarget {
  cwd: string;
  /** The current base. */
  from: string;
  /** The caller HEAD to merge. */
  to: string;
}

const conflictRefusal = async (
  tx: LedgerTransaction,
  cwd: string,
  started: { seq: number; to: string },
  unmerged: string[]
): Promise<never> => {
  await tx.append({
    kind: "integrate",
    by: "tool",
    key: `sync:conflict:${started.seq}:${pathsDigest(unmerged)}`,
    data: { phase: "sync-conflict", to: started.to, paths: unmerged },
  });

  return refuse(
    "sync-conflict",
    `Merging caller commit ${started.to} conflicts at: ${unmerged.join(", ")}; resolve and stage them in ${cwd}, then ${RERUN}`
  );
};

const parentsOf = async (deps: SyncDeps, cwd: string, commit: string) => {
  const line = await gitOk(
    deps,
    cwd,
    ["rev-list", "--parents", "-n", "1", commit],
    readOnlyEnv()
  );

  return line.split(" ").slice(1);
};

const requireCleanIntegration = async (deps: SyncDeps, cwd: string) => {
  const changed = await changedPaths(deps, cwd, "HEAD");

  if (changed.length) {
    refuse(
      "integration-dirty",
      `The integration worktree has uncommitted changes; commit or discard them, then ${RERUN}`
    );
  }
};

const startMerge = async (deps: SyncDeps, cwd: string, to: string) => {
  await deps.hook?.("sync:after-started");

  const merged = await git(deps, cwd, ["merge", "--no-ff", "--no-edit", to]);

  const now = await observe(deps, cwd);

  if (merged.exit && now.mergeHead === undefined && !now.unmerged.length) {
    blocked(
      `git merge failed: ${capSummary(merged.stderr || merged.stdout)}`,
      `clear the cause that Git names in ${cwd}, then ${RERUN}`
    );
  }

  if (!merged.exit) {
    await deps.hook?.("sync:after-merge");
  }
};

// A merge that stops before its commit leaves `MERGE_HEAD`; the commit runs the hooks of the repository.
const commitMerge = async (deps: SyncDeps, cwd: string) => {
  await git(deps, cwd, ["add", "-A"]);

  const made = await git(deps, cwd, ["commit", "--no-edit"]);

  if (made.exit) {
    blocked(
      `git commit of the merge failed: ${capSummary(made.stderr || made.stdout)}`,
      `clear the cause in ${cwd}, then ${RERUN}`
    );
  }
};

// Records the start of a sync, or ends the call when the integration already holds `to`.
const beginSync = async (
  deps: SyncDeps,
  tx: LedgerTransaction,
  target: SyncTarget
) => {
  const { cwd } = target;
  const head = await gitOk(deps, cwd, ["rev-parse", "HEAD"], readOnlyEnv());
  const base = { from: target.from, to: target.to, head };

  // An integration that already holds `to` needs no merge; the base still moves.
  if (await isAncestor(deps, cwd, target.to, head)) {
    return await recordSynced(tx, { ...base, merge: head }, []);
  }

  await requireSupportedGit(deps, cwd);
  await requireCleanIntegration(deps, cwd);

  const { seq } = await tx.append({
    kind: "integrate",
    by: "tool",
    data: { phase: "sync-started", ...base },
  });

  return present(
    tx.fold.records.find((row) => row.seq === seq),
    "the started sync"
  );
};

/** Brings the caller HEAD into the integration worktree, one recorded state per call, and always ends the call with a refusal: `checks-required` after a completed sync, `sync-conflict` or `recovery-blocked`. It never writes the caller. */
export const syncCaller = async (
  deps: SyncDeps,
  tx: LedgerTransaction,
  target: SyncTarget
): Promise<never> => {
  const { cwd } = target;
  const pending = pendingSync(tx.fold);
  const started = pending ?? (await beginSync(deps, tx, target));

  const recorded = {
    seq: started.seq,
    from: textValue(started.data["from"]),
    to: textValue(started.data["to"]),
    head: textValue(started.data["head"]),
  };

  let now = await observe(deps, cwd);

  if (now.mergeHead === undefined && now.head === recorded.head) {
    if (pending) {
      await requireCleanIntegration(deps, cwd);
    }

    await startMerge(deps, cwd, recorded.to);
    now = await observe(deps, cwd);
  }

  if (now.mergeHead === recorded.to && now.head === recorded.head) {
    if (now.unmerged.length) {
      return await conflictRefusal(tx, cwd, recorded, now.unmerged);
    }

    await commitMerge(deps, cwd);
    now = await observe(deps, cwd);
  }

  const parents =
    now.mergeHead === undefined ? await parentsOf(deps, cwd, now.head) : [];

  if (parents[0] !== recorded.head || parents[1] !== recorded.to) {
    return blocked(
      `The integration worktree is at ${now.head}${now.mergeHead === undefined ? "" : ` with a merge of ${now.mergeHead} in progress`}, not at a merge of ${recorded.to} into ${recorded.head}`,
      "inspect it, restore the recorded state or start a new run"
    );
  }

  return await recordSynced(
    tx,
    {
      from: recorded.from,
      to: recorded.to,
      head: recorded.head,
      merge: now.head,
    },
    await resolvedPaths(deps, tx, cwd, recorded, now.head)
  );
};
