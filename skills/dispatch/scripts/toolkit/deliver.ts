import fs from "node:fs";
import path from "node:path";

import { syncCaller } from "./caller-sync.ts";
import {
  dirtyPaths,
  entriesBetween,
  moveTree,
  pathsEqualTo,
  strayStaged,
} from "./caller-tree.ts";
import type { CallerTree, TreeEntry } from "./caller-tree.ts";
import { deleteLaneState } from "./cleanup-lanes.ts";
import { boundRejections } from "./confirmations.ts";
import { deliveryGates, unconfirmedRejection } from "./delivery-gates.ts";
import {
  diffPaths,
  git,
  gitCommonDir,
  gitOk,
  headCommit,
  headState,
  isAncestor,
  isClean,
  parentsOf,
  readOnlyEnv,
} from "./git.ts";
import type { HandlerContext, CliDeps } from "./handler.ts";
import { readRequiredReason, readTextPayload } from "./input.ts";
import {
  currentBase,
  integrationRecord,
  landedDelivery,
  pendingSync,
  unlandedWrite,
} from "./integration-state.ts";
import type { IntegrateRow } from "./integration-state.ts";
import { refuseIntegrationPending } from "./integration.ts";
import { withPostFold } from "./ledger.ts";
import type { LedgerTransaction } from "./ledger.ts";
import { withLockFile } from "./lock.ts";
import { ToolError, capSummary, result, refuse } from "./output.ts";
import { deliveredSourceRef } from "./refs.ts";

/** How long `worktree deliver` waits for the repository delivery lock. */
const DELIVER_LOCK_WAIT_MS = 10_000;

type Dest = IntegrateRow<"opened">["data"]["dest"];

/** The move of the caller checkout from the current base to the integration source. */
interface Delivery {
  caller: CallerTree;
  /** The integration worktree. */
  cwd: string;
  dest: Dest;
  from: string;
  source: string;
  /** Keeps `source` when the integration branch is gone. */
  ref: string;
  entries: TreeEntry[];
  paths: string[];
}

const overlaps = (p: string, q: string) =>
  p === q || p.startsWith(`${q}/`) || q.startsWith(`${p}/`);

const blockedRecovery = (message: string): never =>
  refuse(
    "recovery-blocked",
    `${
      message
    }; preserve session refs and worktrees, inspect recovery evidence or start a new run`
  );

const landedResult = async (
  deps: CliDeps,
  { record, committed, commit }: NonNullable<ReturnType<typeof landedDelivery>>,
  dest: Dest,
  ref: string
) => {
  const { source, from, noop } = record.data;
  const differing = committed?.data.differing;
  const entries = await entriesBetween(deps, dest.path, from, source);

  return result({
    commit,
    source,
    from,
    dest,
    ref,
    paths: entries.map((e) => e.path),
    committed: false,
    ...(noop === true && { noop: true }),
    ...(differing && { differing }),
  });
};

// SECTION: guards

/** The caller HEAD to sync into integration; undefined when the caller is at the current base. */
const commitToSync = async (
  deps: CliDeps,
  { fold }: LedgerTransaction,
  dest: Dest
) => {
  const from = currentBase(fold);
  const { branch, head } = await headState(deps, dest.path, readOnlyEnv());

  // A pending sync completes against its recorded target, so only the branch is judged then.
  const pending = pendingSync(fold);
  const offBranch = branch !== dest.branch;

  if (
    offBranch ||
    (!pending &&
      head !== from &&
      !(await isAncestor(deps, dest.path, from, head)))
  ) {
    // Switching back is safe to name only when the branch moved; unrelated history needs a user decision.
    refuse(
      "caller-moved",
      `Caller is ${
        branch === null ? "detached" : `on ${branch}`
      } at ${head}; delivery needs branch ${dest.branch} at or after ${from}; ${
        offBranch
          ? `ask the user to run git switch ${dest.branch}, then rerun worktree deliver`
          : "ask the user how to continue"
      }`
    );
  }

  if (pending) {
    return pending.data.to;
  }

  return head === from ? undefined : head;
};

const requireSource = async (deps: CliDeps, cwd: string, source: string) => {
  if ((await headCommit(deps, cwd)) !== source) {
    blockedRecovery("Integration source changed during delivery");
  }

  if (!(await isClean(deps, cwd))) {
    refuse("integration-dirty");
  }
};

/** An unlanded write of another source or base, whose own paths return to the caller HEAD before this delivery is written. */
interface StaleWrite {
  from: string;
  source: string;
  paths: string[];
  /** Relative to the caller HEAD, which is the tree that the withdraw restores. */
  entries: TreeEntry[];
}

const staleWrite = async (
  { caller: { deps, root }, from }: Delivery,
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

/** Refuses each caller change that the delivery would overwrite. With `resumed`, an earlier attempt may have written some delivered paths, so a path that still holds a tree of this delivery or of `stale` is ours. */
const requireCallerFree = async (
  { caller, entries, paths, from, source, ref }: Delivery,
  resumed: boolean,
  stale?: StaleWrite
) => {
  const [sparse, stray] = await Promise.all([
    git(caller.deps, caller.root, ["config", "--bool", "core.sparseCheckout"]),
    strayStaged(caller, source, paths),
  ]);

  if (sparse.stdout.trim() === "true") {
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

  const refuseOthers = (ours: ReadonlySet<string>) => {
    const blocked = dirty.filter((p) => !ours.has(p));

    if (blocked.length) {
      refuse(
        "caller-dirty",
        `Caller paths overlap delivered paths: ${blocked.join(
          ", "
        )}; restore with git restore --source=${
          ref
        } -- <path>, or move or discard them`
      );
    }
  };

  refuseOthers(new Set(resumed ? touched : []));
  refuseOthers(
    new Set([
      ...(await pathsEqualTo(caller, from, dirty)),
      ...(await pathsEqualTo(caller, source, dirty)),
      ...(stale ? await pathsEqualTo(caller, stale.source, dirty) : []),
    ])
  );
};

/** The delivered paths whose caller content differs from the source. */
const pathsOffSource = async ({ caller, source, paths }: Delivery) => {
  const equal = await pathsEqualTo(caller, source, paths);

  return paths.filter((p) => !equal.has(p));
};

// SECTION: caller writes

const withdraw = async (
  tx: LedgerTransaction,
  { caller, dest, from }: Delivery,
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

  await tx.append({
    kind: "integrate",
    by: "tool",
    data: { phase: "withdrawn", dest, from: stale.from, source: stale.source },
  });
};

// Paths a crashed attempt already wrote must enter the merge as `source`, or Git sees them as locally modified.
const apply = async ({ caller, from, source, entries, paths }: Delivery) => {
  if (!paths.length) {
    return;
  }

  const written = await pathsEqualTo(caller, source, paths);

  await moveTree(
    caller,
    from,
    source,
    entries.filter((entry) => written.has(entry.path))
  );
};

const requireApplied = async (delivery: Delivery) => {
  const { caller, dest, from, source, paths } = delivery;

  const [{ branch, head }, stray] = await Promise.all([
    headState(caller.deps, caller.root, readOnlyEnv()),
    strayStaged(caller, source, paths),
  ]);

  const off = await pathsOffSource(delivery);

  if (branch !== dest.branch || head !== from || stray.length || off.length) {
    refuse("caller-dirty");
  }
};

/** The caller index as a tree, so a failed commit can restore it. */
const indexTree = async ({ deps, root }: CallerTree) => {
  const out = await git(deps, root, ["write-tree"]);

  if (out.exit) {
    refuse(
      "staged-changes",
      `Git cannot write the index tree: ${capSummary(out.stderr || out.stdout)}`
    );
  }

  return out.stdout.trim();
};

/** Commits the delivered source on the caller branch: preconditions block, checks after the commit refuse. */
const commitSource = async (delivery: Delivery, message: string) => {
  const { caller, dest, from, source, paths } = delivery;
  const { deps, root } = caller;
  const stray = await strayStaged(caller, source, paths);

  if (stray.length) {
    refuse(
      "staged-changes",
      `Staged changes block the commit: ${stray.join(
        ", "
      )}; unstage or commit them first`
    );
  }

  const changed = await pathsOffSource(delivery);

  if (changed.length) {
    refuse(
      "delivered-content-changed",
      `Caller content differs from the delivered source at: ${changed.join(
        ", "
      )}`
    );
  }

  const index = await indexTree(caller);
  await deps.hook?.("deliver:before-commit");
  // NOTE: Git has no lock spanning read-tree and commit; the checks after the commit cover the remaining window.
  const now = await headState(deps, root, readOnlyEnv());

  if (now.branch !== dest.branch || now.head !== from) {
    // A caller still on its branch at a descendant of the base needs only a rerun, which syncs it.
    const descends =
      now.branch === dest.branch &&
      (await isAncestor(deps, root, from, now.head));

    refuse(
      "caller-moved",
      `Caller branch or HEAD changed before the commit; ${
        descends ? "rerun worktree deliver" : "ask the user how to continue"
      }`
    );
  }

  if ((await indexTree(caller)) !== index) {
    refuse("staged-changes", "The index changed before the commit");
  }

  await gitOk(deps, root, ["read-tree", source]);

  const made = await git(
    deps,
    root,
    ["commit", "-q", "-F", "-"],
    undefined,
    message
  );

  if (made.exit) {
    await gitOk(deps, root, ["read-tree", index]);
    refuse(
      "commit-failed",
      `git commit failed: ${capSummary(
        made.stderr || made.stdout
      )}; the prior index is restored`
    );
  }

  await deps.hook?.("deliver:after-commit");
  const { branch, head: commit } = await headState(deps, root, readOnlyEnv());

  if (
    branch !== dest.branch ||
    !(await isAncestor(deps, root, commit, `refs/heads/${dest.branch}`))
  ) {
    refuse(
      "caller-moved",
      `Commit ${commit} is not on branch ${dest.branch}; a hook moved the caller`
    );
  }

  const parents = await parentsOf(deps, root, commit);
  const treeChanged = await diffPaths(deps, root, { from: source, to: commit });

  const mismatches = [
    ...(parents.length === 1 && parents[0] === from
      ? []
      : [`parents ${parents.join(", ")} instead of ${from}`]),
    ...(treeChanged.length
      ? [`tree differs from the source at ${treeChanged.join(", ")}`]
      : []),
  ];

  if (mismatches.length) {
    refuse(
      "commit-differs",
      `Commit ${commit} does not match the delivery: ${mismatches.join(
        "; "
      )}; it stays in the caller and is not recorded as landed; rerun worktree deliver to merge it into integration`
    );
  }

  return commit;
};

// SECTION: delivery

/** The commit that the delivered-source ref keeps, all zeros for none; the ref follows the source to a descendant only, because any other move would drop the preserved copy. */
const retainedSource = async (
  deps: CliDeps,
  cwd: string,
  ref: string,
  source: string
) => {
  const found = await git(
    deps,
    cwd,
    ["rev-parse", "--verify", "--quiet", ref],
    readOnlyEnv()
  );

  if (found.exit !== 0) {
    return "0".repeat(source.length);
  }

  const retained = found.stdout.trim();

  if (retained !== source && !(await isAncestor(deps, cwd, retained, source))) {
    blockedRecovery(
      "Delivered-source ref points to a commit that the integration source does not descend from"
    );
  }

  return retained;
};

/** Writes and commits one delivery. `write` is the recorded write that has not landed: this delivery resumes it when it moved the same trees, else withdraws it first. */
const land = async (
  tx: LedgerTransaction,
  delivery: Delivery,
  write: ReturnType<typeof unlandedWrite>,
  resuming: boolean,
  message: string
) => {
  const { caller, cwd, dest, from, source, ref, entries, paths } = delivery;
  const { deps } = caller;
  const retained = await retainedSource(deps, cwd, ref, source);

  const stale =
    write && !resuming ? await staleWrite(delivery, write) : undefined;

  await requireCallerFree(delivery, resuming || stale !== undefined, stale);

  if (stale) {
    await withdraw(tx, delivery, stale);
  }

  if (retained !== source) {
    await gitOk(deps, cwd, ["update-ref", ref, source, retained]);
  }

  await deps.hook?.("deliver:after-preserve");

  const data = { dest, from, source };

  if (!resuming) {
    await tx.append({
      kind: "integrate",
      by: "tool",
      data: { phase: "deliver-started", ...data },
    });
  }

  const noop = !entries.length;

  await deps.hook?.("deliver:after-started");
  await deps.hook?.("deliver:before-apply");
  await requireSource(deps, cwd, source);
  await requireCallerFree(delivery, true);
  await apply(delivery);
  await deps.hook?.("deliver:after-apply");
  await requireSource(deps, cwd, source);
  await requireApplied(delivery);

  if (!(resuming && write?.data.phase === "delivered")) {
    await tx.append({
      kind: "integrate",
      by: "tool",
      data: { phase: "delivered", ...data, ...(noop && { noop: true }) },
    });
  }

  await deps.hook?.("deliver:after-delivered");

  if (noop) {
    return result({
      commit: from,
      ...data,
      ref,
      paths,
      committed: false,
      noop: true,
    });
  }

  const commit = await commitSource(delivery, message);
  const differing = await pathsOffSource(delivery);

  await tx.append({
    kind: "integrate",
    by: "tool",
    data: {
      phase: "committed",
      commit,
      source,
      ...(differing.length && { differing }),
    },
  });

  return result({
    commit,
    ...data,
    ref,
    paths,
    committed: true,
    ...(differing.length && {
      differing,
      warning: `Delivered source differs from the caller at: ${differing.join(", ")}`,
    }),
  });
};

// One delivery call: caller check, gates, then write and commit under the repository delivery lock. A rerun continues from the ledger records.
const deliverOnce = async (
  ctx: HandlerContext,
  tx: LedgerTransaction,
  message: string
) => {
  const { deps } = ctx;

  refuseIntegrationPending(tx.fold);

  const opened = integrationRecord(tx.fold) ?? refuse("no-integration");
  const cwd = path.resolve(ctx.session, opened.data.path);
  const { dest } = opened.data;
  const ref = deliveredSourceRef(ctx.manifest.safeSessionId);

  // Cleanup may have removed the integration worktree after a landed delivery; the retry then relies on recorded identities.
  const source = fs.existsSync(cwd) ? await headCommit(deps, cwd) : undefined;
  const landed = landedDelivery(tx.fold);

  if (landed) {
    if (source !== undefined && landed.record.data.source !== source) {
      blockedRecovery("Integration source changed after completed delivery");
    }

    return await landedResult(deps, landed, dest, ref);
  }

  if (source === undefined) {
    refuse(
      "no-integration",
      "Integration worktree is missing and no completed delivery is recorded"
    );
  }

  const from = currentBase(tx.fold);

  const syncInto = async (to: string) =>
    await syncCaller(deps, tx, { cwd, from, to });

  const movedTo = await commitToSync(deps, tx, dest);

  if (movedTo !== undefined) {
    return await syncInto(movedTo);
  }

  // SECTION: gates
  const write = unlandedWrite(tx.fold);

  // A rerun of the same write recovers under existing rules and skips the gates that its first call passed.
  const resuming = write?.data.source === source && write.data.from === from;

  if (unconfirmedRejection(boundRejections(ctx, tx.fold))) {
    refuse("review-confirmation-required");
  }

  await requireSource(deps, cwd, source);

  if (!resuming) {
    await deliveryGates(ctx, tx, cwd);
  }

  // The one lock of every Dispatch session that delivers into this repository.
  const lock = path.join(
    await gitCommonDir(deps, dest.path),
    "dispatch-deliver.lock"
  );

  const outcome = await withLockFile(
    lock,
    "worktree deliver",
    deps,
    DELIVER_LOCK_WAIT_MS,
    async () => {
      // Another session can move the caller while this call waits for the lock.
      const moved = await commitToSync(deps, tx, dest);

      if (moved !== undefined) {
        return { moved };
      }

      const entries = await entriesBetween(deps, cwd, from, source);

      const delivery: Delivery = {
        caller: { deps, session: ctx.session, root: dest.path },
        cwd,
        dest,
        from,
        source,
        ref,
        entries,
        paths: entries.map((e) => e.path),
      };

      return {
        landing: await land(tx, delivery, write, resuming, message),
      };
    }
  );

  return outcome.moved === undefined
    ? outcome.landing
    : await syncInto(outcome.moved);
};

export const deliver = async (ctx: HandlerContext) => {
  if (ctx.args.length) {
    throw new ToolError(1, "invalid-input", "deliver takes no task");
  }

  const message = readTextPayload(ctx, {
    fileFlag: "commit",
    inlineFlag: "message",
    label: "commit message",
  });

  return await withPostFold(
    ctx.session,
    ctx.deps,
    async (tx) => await deliverOnce(ctx, tx, message)
  );
};

export const close = async (ctx: HandlerContext) => {
  const why = readRequiredReason(ctx);

  if (ctx.args.length) {
    throw new ToolError(1, "invalid-input", "close takes no task");
  }

  return await withPostFold(ctx.session, ctx.deps, async (tx) => {
    await tx.append({
      kind: "integrate",
      by: "tool",
      data: { phase: "closed", reason: why },
    });

    deleteLaneState(ctx.session);

    return result({ closed: true, reason: why });
  });
};
