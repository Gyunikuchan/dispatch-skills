import fs from "node:fs";
import path from "node:path";

import { syncCaller } from "./caller-sync.ts";
import { moveTree, pathsEqualTo, strayStaged } from "./caller-tree.ts";
import type { CallerTree } from "./caller-tree.ts";
import {
  blockedRecovery,
  offBranch,
  requireCallerFree,
  retainedAt,
  staleWrite,
  withDeliveryLock,
  withdraw,
} from "./caller-write.ts";
import type { CallerBase, TreeWrite } from "./caller-write.ts";
import { boundRejections } from "./confirmations.ts";
import { deliveryReadiness, rejectionBlock } from "./delivery-gates.ts";
import {
  diffPaths,
  entriesBetween,
  git,
  gitDetail,
  gitOk,
  headCommit,
  headState,
  isAncestor,
  listCommits,
  parentsOf,
} from "./git.ts";
import type { HandlerContext, CliDeps } from "./handler.ts";
import { readCommitMessage } from "./input.ts";
import {
  currentBase,
  integrationRecord,
  landedDelivery,
  pendingSync,
  unlandedWrite,
} from "./integration-state.ts";
import { withPostFold } from "./ledger-append.ts";
import type { LedgerTransaction } from "./ledger-append.ts";
import { present } from "./narrow.ts";
import { capSummary, result, refuse } from "./output.ts";
import { refuseHeld } from "./pending-guards.ts";
import { deliveredSourceRef } from "./refs.ts";
import { requireClean, uncommittedMessage } from "./session-checkout.ts";

interface Delivery extends CallerBase, TreeWrite {
  /** The integration worktree. */
  cwd: string;
}

const delivered = <
  T extends { commit: string; dest: { branch: string }; paths: string[] },
>(
  value: T
) =>
  result(
    value,
    `commit ${value.commit}; branch ${value.dest.branch}; ${value.paths.length} paths`
  );

const landedResult = async (
  deps: CliDeps,
  { record, committed, commit }: NonNullable<ReturnType<typeof landedDelivery>>,
  dest: CallerBase["dest"],
  ref: string
) => {
  const { source, from, noop } = record.data;
  const differing = committed?.data.differing;
  const entries = await entriesBetween(deps, dest.path, from, source);

  return delivered({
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
  dest: CallerBase["dest"]
) => {
  const from = currentBase(fold);
  const caller = await headState(deps, dest.path);
  const { head } = caller;
  const off = offBranch(caller, dest.branch, "the delivery lands", "deliver");

  if (off !== null) {
    refuse("caller-moved", off);
  }

  // A pending sync completes against its recorded target, so only the branch is judged then.
  const pending = pendingSync(fold);

  if (pending) {
    return pending.data.to;
  }

  if (head !== from && !(await isAncestor(deps, dest.path, from, head))) {
    refuse(
      "caller-moved",
      `Branch ${dest.branch} is at ${head}; delivery needs it at or after ${from}; ask the user how to continue`
    );
  }

  return head === from ? undefined : head;
};

const requireSource = async (deps: CliDeps, cwd: string, source: string) => {
  if ((await headCommit(deps, cwd)) !== source) {
    blockedRecovery("Integration source changed during delivery");
  }

  await requireClean(deps, cwd, uncommittedMessage("worktree deliver"));
};

const pathsOffSource = async ({ caller, source, paths }: Delivery) => {
  const equal = await pathsEqualTo(caller, source, paths);

  return paths.filter((p) => !equal.has(p));
};

// SECTION: caller writes

// Paths a crashed attempt already wrote must enter the merge as `source`, or Git sees them as locally modified.
const apply = async (
  { caller, from, source, entries, paths }: Delivery,
  alreadyAtSource?: ReadonlySet<string>
) => {
  if (!paths.length) {
    return;
  }

  const written =
    alreadyAtSource ?? (await pathsEqualTo(caller, source, paths));

  await moveTree(
    caller,
    from,
    source,
    entries.filter((entry) => written.has(entry.path))
  );
};

const requireApplied = async (delivery: Delivery) => {
  const { caller, dest, from, source, paths } = delivery;

  const [{ branch, head }, stray, off] = await Promise.all([
    headState(caller.deps, caller.root),
    strayStaged(caller, source, paths),
    pathsOffSource(delivery),
  ]);

  if (branch !== dest.branch || head !== from || stray.length || off.length) {
    refuse("caller-dirty");
  }
};

const indexTree = async ({ deps, root }: CallerTree) => {
  const out = await git(deps, root, ["write-tree"]);

  if (out.exit) {
    refuse(
      "staged-changes",
      `Git cannot write the index tree: ${capSummary(gitDetail(out))}`
    );
  }

  return out.stdout.trim();
};

const commitSource = async (
  tx: LedgerTransaction,
  delivery: Delivery,
  message: string
) => {
  const { caller, dest, from, source, paths } = delivery;
  const { deps, root } = caller;

  const [stray, changed, index] = await Promise.all([
    strayStaged(caller, source, paths),
    pathsOffSource(delivery),
    indexTree(caller),
  ]);

  if (stray.length) {
    refuse(
      "staged-changes",
      `Staged changes block the commit: ${stray.join(
        ", "
      )}; unstage or commit them first`
    );
  }

  if (changed.length) {
    refuse(
      "delivered-content-changed",
      `Caller content differs from the delivered source at: ${changed.join(
        ", "
      )}`
    );
  }

  await deps.hook?.("deliver:before-commit");
  // NOTE: Git has no lock spanning read-tree and commit; the checks after the commit cover the remaining window.
  const now = await headState(deps, root);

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
        gitDetail(made)
      )}; the prior index is restored`
    );
  }

  await deps.hook?.("deliver:after-commit");
  const { branch, head: commit } = await headState(deps, root);

  const [onBranch, parents, treeChanged] = await Promise.all([
    isAncestor(deps, root, commit, `refs/heads/${dest.branch}`),
    parentsOf(deps, root, commit),
    diffPaths(deps, root, { from: source, to: commit }),
  ]);

  if (branch !== dest.branch || !onBranch) {
    refuse(
      "caller-moved",
      `Commit ${commit} is not on branch ${dest.branch}; a hook moved the caller`
    );
  }

  const mismatches = [
    ...(parents.length === 1 && parents[0] === from
      ? []
      : [`parents ${parents.join(", ")} instead of ${from}`]),
    ...(treeChanged.length
      ? [`tree differs from the source at ${treeChanged.join(", ")}`]
      : []),
  ];

  if (mismatches.length) {
    await tx.event("integrate", {
      phase: "commit-differs",
      commits: await listCommits(deps, root, `${from}..${commit}`),
    });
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

/** `write` has not landed: this delivery resumes it when it moved the same trees, else withdraws it first. */
const land = async (
  tx: LedgerTransaction,
  delivery: Delivery,
  write: ReturnType<typeof unlandedWrite>,
  resuming: boolean,
  message: string
) => {
  const { caller, cwd, dest, from, source, ref, entries, paths } = delivery;
  const { deps } = caller;
  const retained = await retainedAt(deps, cwd, ref, source);

  const stale =
    write && !resuming ? await staleWrite(delivery, write) : undefined;

  await requireCallerFree(delivery, { delivery, resumed: resuming, stale });

  if (stale) {
    await withdraw(tx, delivery, stale);
  }

  if (retained !== source) {
    await gitOk(deps, cwd, ["update-ref", ref, source, retained]);
  }

  await deps.hook?.("deliver:after-preserve");

  const data = { dest, from, source };

  if (!resuming) {
    await tx.event("integrate", { phase: "deliver-started", ...data });
  }

  const noop = !entries.length;

  await deps.hook?.("deliver:before-apply");

  const [, alreadyAtSource] = await Promise.all([
    requireSource(deps, cwd, source),
    requireCallerFree(delivery, {
      delivery,
      resumed: true,
      written: resuming,
    }),
  ]);

  await apply(delivery, alreadyAtSource);
  await deps.hook?.("deliver:after-apply");
  await requireSource(deps, cwd, source);
  await requireApplied(delivery);

  if (!(resuming && write?.data.phase === "delivered")) {
    await tx.event("integrate", {
      phase: "delivered",
      ...data,
      ...(noop && { noop: true }),
    });
  }

  await deps.hook?.("deliver:after-delivered");

  if (noop) {
    return delivered({
      commit: from,
      ...data,
      ref,
      paths,
      committed: false,
      noop: true,
    });
  }

  const commit = await commitSource(tx, delivery, message);
  const differing = await pathsOffSource(delivery);

  await tx.event("integrate", {
    phase: "committed",
    commit,
    source,
    ...(differing.length && { differing }),
  });

  return delivered({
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

const deliverOnce = async (
  ctx: HandlerContext,
  tx: LedgerTransaction,
  message: string
) => {
  const { deps } = ctx;

  refuseHeld(tx.fold, ({ state }) => state === "move" || state === "pick");

  const opened = integrationRecord(tx.fold) ?? refuse("no-integration");
  const cwd = path.resolve(ctx.session, opened.data.path);
  const { dest } = opened.data;
  const ref = deliveredSourceRef(ctx.manifest.safeSessionId);

  // Cleanup may have removed the integration worktree after a landed delivery; the retry then relies on recorded identities.
  const source = fs.existsSync(cwd) ? await headCommit(deps, cwd) : undefined;
  const landed = landedDelivery(tx.fold);

  if (landed) {
    if (source !== undefined && landed.record.data.source !== source) {
      refuseHeld(tx.fold);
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

  // A rerun of the same write skips the gates that its first call passed, but a rejection can follow that call.
  const resuming = write?.data.source === source && write.data.from === from;

  // `source` was read at the top of `deliverOnce` with no intervening write or hook.
  await requireClean(deps, cwd, uncommittedMessage("worktree deliver"));

  const block = resuming
    ? rejectionBlock(boundRejections(ctx, tx.fold))
    : await deliveryReadiness(ctx, tx.fold, cwd);

  if (block) {
    refuse(block.reason, block.message);
  }

  const outcome = await withDeliveryLock(deps, dest.path, async () => {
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
  });

  return outcome.moved === undefined
    ? outcome.landing
    : await syncInto(outcome.moved);
};

export const deliver = async (ctx: HandlerContext) => {
  const message = readCommitMessage(ctx);

  return await withPostFold(
    ctx.session,
    ctx.deps,
    async (tx) => await deliverOnce(ctx, tx, message)
  );
};

export const close = async (ctx: HandlerContext) => {
  const why = present(ctx.values.reason, "--reason");

  return await withPostFold(ctx.session, ctx.deps, async (tx) => {
    // A `closed` record with no opening would hide the real next step from `status show`.
    if (!integrationRecord(tx.fold)) {
      return result({ closed: false, reason: "no integration was opened" });
    }

    // No state check stops a repeated close, so the data keys the row.
    await tx.append({
      kind: "integrate",
      by: "tool",
      data: { phase: "closed", reason: why },
    });

    return result({ closed: true, reason: why });
  });
};
