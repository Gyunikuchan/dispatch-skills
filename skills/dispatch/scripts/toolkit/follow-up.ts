// Reopens a delivered session for one more change, and drops that change again.
import fs from "node:fs";
import path from "node:path";

import { strictlyWithin, toPosixPath } from "../lib/fs-ext.ts";
import { isRecord } from "../lib/json.ts";
import {
  readTextIfPresent,
  renameRetrying,
  writeAtomic,
  writeJsonAtomic,
} from "../lib/node-fs-ext.ts";
import { planStem, rewrittenFiles, statePath } from "../lib/session-paths.ts";
import type { Manifest } from "../lib/session.ts";
import { ToolError } from "../lib/tool-error.ts";
import {
  offBranch,
  requireCallerFree,
  retainedAt,
  staleWrite,
  withdraw,
  withDeliveryLock,
} from "./caller-write.ts";
import { INTEGRATION_REVIEW } from "./domain/ids.ts";
import { literalSpec } from "./domain/pathspec.ts";
import { safeRelativePath } from "./domain/relative-path.ts";
import {
  commitOf,
  diffPaths,
  git,
  gitDetail,
  gitOk,
  headCommit,
  headState,
  isAncestor,
  refCommit,
  treeOf,
} from "./git.ts";
import type { CliDeps, HandlerContext } from "./handler.ts";
import {
  currentBase,
  finishedMoves,
  integrationClosed,
  integrationRecord,
  landedDelivery,
  openFollowUp,
  steeringCommits,
  takesFollowUp,
  unlandedWrite,
  workHistory,
} from "./integration-state.ts";
import type { IntegrateRow } from "./integration-state.ts";
import { withPostFold } from "./ledger-append.ts";
import type { LedgerTransaction } from "./ledger-append.ts";
import { refuseMove, resumeMove } from "./move.ts";
import type { MoveAction } from "./move.ts";
import { present } from "./narrow.ts";
import { capSummary, refuse, result } from "./output.ts";
import { refuseHeld } from "./pending-guards.ts";
import { loadPlan } from "./plan-view.ts";
import { binding } from "./records.ts";
import type { Fold } from "./records.ts";
import { deliveredSourceRef, droppedRef } from "./refs.ts";
import {
  reviewDirectory,
  reviewerInputPath,
  savedRounds,
} from "./review-state.ts";
import {
  isRegistered,
  registeredPaths,
  requireClean,
} from "./session-checkout.ts";
import { readStoredAs } from "./stored-file.ts";
import { VERIFICATION_DIR } from "./verification-layout.ts";
import { restoreCheckout } from "./worktree-control.ts";

type Reopened = IntegrateRow<"reopened">["data"];

type Dropped = IntegrateRow<"dropped">["data"];

const invalid = (message: string) => refuse("invalid-input", message);

// SECTION: the integration branch and its checkout

interface Integration {
  /** The checkout, which may be missing. */
  cwd: string;
  branch: string;
  dest: IntegrateRow<"opened">["data"]["dest"];
}

const integrationOf = (
  { session, manifest }: HandlerContext,
  fold: Fold
): Integration => {
  if (!takesFollowUp(fold, manifest)) {
    invalid(
      "A session of a design or of one of its increments takes no follow-up; make a new plan for the change"
    );
  }

  const { data } =
    integrationRecord(fold) ??
    refuse(
      "undelivered",
      "No delivery has landed; continue the session with status show --resume"
    );

  return {
    cwd: path.resolve(session, data.path),
    branch: data.branch,
    dest: data.dest,
  };
};

const branchHead = async (deps: CliDeps, { dest, branch }: Integration) =>
  await refCommit(deps, dest.path, `refs/heads/${branch}`);

/** Git run in a folder that it does not register would read the repository above it. */
const checkoutHead = async (
  deps: CliDeps,
  { cwd, branch, dest }: Integration,
  action: MoveAction
) => {
  if (!isRegistered(await registeredPaths(deps, dest.path), cwd)) {
    refuse(
      "recovery-blocked",
      `Git does not register the integration checkout ${cwd}; run worktree cleanup, then rerun worktree ${action}`
    );
  }

  const checkout = await headState(deps, cwd);

  if (checkout.branch !== branch) {
    refuse(
      "recovery-blocked",
      `The integration checkout is at ${checkout.head}, off its branch ${branch}; keep that commit with git branch <name> ${checkout.head}, then run git -C "${cwd}" switch ${branch} and rerun worktree ${action}`
    );
  }

  return checkout.head;
};

/** Safe to repeat. */
const moveIntegration = async (
  ctx: HandlerContext,
  tx: LedgerTransaction,
  integration: Integration,
  action: MoveAction,
  to: string
) => {
  const { deps } = ctx;
  const { cwd, branch } = integration;

  if (!fs.existsSync(cwd)) {
    await restoreCheckout(ctx, cwd, { branch, commit: to });
  }

  if ((await headCommit(deps, cwd)) === to) {
    return;
  }

  const moved = await git(deps, cwd, ["reset", "--keep", to]);

  if (moved.exit) {
    await refuseMove(
      tx,
      action,
      "integration-dirty",
      `Git cannot move the integration checkout to ${to} over its uncommitted edits: ${capSummary(gitDetail(moved))}; move those edits out of ${cwd}, then rerun worktree ${action}`
    );
  }
};

const isAt =
  (deps: CliDeps, integration: Integration) => async (commit: string) =>
    (await branchHead(deps, integration)) === commit;

// SECTION: the files of a follow-up

const SAVED_LIST = "saved.json";

/** Holds an artifact outside the session folder under its path in the repository. */
const REPOSITORY_FOLDER = "repository";

interface SavedFiles {
  files: { path: string; exists: boolean }[];
  /** Every file under `verification/` at the reopening. */
  proof: string[];
}

/** Dropping moves and overwrites these paths, so none may leave the root that `livePath` puts it under. */
const isSavedPath = (value: unknown) =>
  typeof value === "string" &&
  !value.split("/").includes("..") &&
  safeRelativePath(value.replace(`${REPOSITORY_FOLDER}/`, ""));

const isSavedFiles = (value: unknown): value is SavedFiles =>
  isRecord(value) &&
  Array.isArray(value["files"]) &&
  value["files"].every(
    (file) =>
      isRecord(file) &&
      isSavedPath(file["path"]) &&
      typeof file["exists"] === "boolean"
  ) &&
  Array.isArray(value["proof"]) &&
  value["proof"].every(isSavedPath);

const followUpFolder = (session: string, n: number) =>
  statePath(session, "follow-ups", String(n));

const savedPath = ({ session, manifest }: HandlerContext, file: string) =>
  toPosixPath(
    strictlyWithin(session, file)
      ? path.relative(session, file)
      : path.join(
          REPOSITORY_FOLDER,
          path.relative(manifest.repositoryRoot, file)
        )
  );

const livePath = ({ session, manifest }: HandlerContext, saved: string) =>
  saved.startsWith(`${REPOSITORY_FOLDER}/`)
    ? path.join(
        manifest.repositoryRoot,
        saved.slice(REPOSITORY_FOLDER.length + 1)
      )
    : path.join(session, saved);

/** The files under `folder`, relative to `root` with forward slashes. */
const filesUnder = (root: string, folder: string) => {
  const top = path.join(root, folder);

  return fs.existsSync(top)
    ? fs
        .readdirSync(top, { recursive: true, withFileTypes: true })
        .filter((entry) => !entry.isDirectory())
        .map((entry) =>
          toPosixPath(
            path.relative(root, path.join(entry.parentPath, entry.name))
          )
        )
    : [];
};

const rewrittenArtifacts = (ctx: HandlerContext, fold: Fold) => {
  const { session, manifest } = ctx;
  const bound = present(binding(fold), "the bind record");
  const plan = present(bound.plan, "the bound plan path");
  const stem = planStem(plan, loadPlan(fold, manifest).title);

  return [
    ...[bound.spec, plan].flatMap((file) =>
      file === undefined ? [] : [path.resolve(manifest.repositoryRoot, file)]
    ),
    ...rewrittenFiles(stem).map((name) => path.join(session, name)),
  ];
};

const saveFiles = (ctx: HandlerContext, fold: Fold, n: number) => {
  const folder = followUpFolder(ctx.session, n);

  const files = rewrittenArtifacts(ctx, fold).map((file) => {
    const saved = savedPath(ctx, file);
    const content = readTextIfPresent(file);

    if (content !== null) {
      writeAtomic(path.join(folder, saved), content);
    }

    return { path: saved, exists: content !== null };
  });

  const proof = filesUnder(ctx.session, VERIFICATION_DIR);

  writeJsonAtomic(path.join(folder, SAVED_LIST), { files, proof });
};

const readSaved = (session: string, n: number) => {
  const file = path.join(followUpFolder(session, n), SAVED_LIST);
  const saved = readStoredAs(file, isSavedFiles);

  if (saved.state === "ok") {
    return saved.value;
  }

  if (saved.state === "unreadable") {
    throw saved.error;
  }

  throw new ToolError(
    "state-unreadable",
    `The list of the files saved at the reopening is missing or malformed: ${file}`
  );
};

/** The folders and input files of the integration review rounds that started at or after `seq`. */
const roundsSince = (session: string, seq: number) => {
  const reviews = reviewDirectory(session, INTEGRATION_REVIEW);

  return savedRounds(reviews)
    .filter(({ round }) => round.state === "ok" && round.value.startSeq >= seq)
    .flatMap(({ number, dir }) => [dir, reviewerInputPath(reviews, number)])
    .filter((file) => fs.existsSync(file))
    .map((file) => toPosixPath(path.relative(session, file)));
};

/** Moves the files of the follow-up into its `dropped` folder and puts the saved ones back; safe to repeat. */
const restoreFiles = (
  ctx: HandlerContext,
  { n, seq }: { n: number; seq: number },
  { files, proof }: SavedFiles
) => {
  const { session } = ctx;
  const folder = followUpFolder(session, n);
  const dropped = path.join(folder, "dropped");

  const moveAway = (relative: string) => {
    const from = livePath(ctx, relative);

    if (!fs.existsSync(from)) {
      return;
    }

    let to = path.join(dropped, relative);

    // An earlier attempt may have moved a file from this path already.
    while (fs.existsSync(to)) {
      to = `${to}~`;
    }

    fs.mkdirSync(path.dirname(to), { recursive: true });
    renameRetrying(from, to);
  };

  const restored: string[] = [];
  const removed: string[] = [];

  for (const { path: relative, exists } of files) {
    const file = livePath(ctx, relative);

    const saved = exists
      ? readTextIfPresent(path.join(folder, relative))
      : null;

    if (readTextIfPresent(file) !== saved) {
      moveAway(relative);

      if (saved !== null) {
        writeAtomic(file, saved);
      }

      (saved === null ? removed : restored).push(relative);
    }
  }

  const added = filesUnder(session, VERIFICATION_DIR).filter(
    (file) => !proof.includes(file)
  );

  for (const relative of [...added, ...roundsSince(session, seq)]) {
    moveAway(relative);
    removed.push(relative);
  }

  return { restored, removed };
};

// SECTION: reopen

interface NamedCommit {
  commit: string;
  reason: string;
}

/** Oldest first; with `paths`, only the commits that touch one of them. */
const commitsSince = async (
  deps: CliDeps,
  root: string,
  since: string,
  head: string,
  paths: readonly string[] = []
) => {
  const log = await gitOk(deps, root, [
    "log",
    "--no-show-signature",
    "--topo-order",
    "--reverse",
    "--format=%H%x1f%P%x1f%s",
    `${since}..${head}`,
    "--",
    ...paths.map(literalSpec),
  ]);

  return log
    .split(/\r?\n/u)
    .filter(Boolean)
    .map((line) => {
      const [commit = "", parents = "", subject = ""] = line.split("\u001F");

      return {
        commit,
        // Only a commit with exactly one parent can join the work.
        ...(/^\S+$/u.test(parents) && { parent: parents }),
        reason: subject.trim() || commit,
      };
    });
};

/** What follows the first landing up to `head`, ancestors first; nothing before that landing. */
const sinceFirstLanding = async (
  deps: CliDeps,
  fold: Fold,
  root: string,
  head: string
) => {
  const [first] = workHistory(fold).landings;

  return first
    ? await commitsSince(deps, root, first.commit ?? first.from, head)
    : [];
};

/** The noted commits among `reachable` that the work does not hold yet and that can join it. */
const steeringAmong = (
  fold: Fold,
  reachable: Awaited<ReturnType<typeof commitsSince>>
) => {
  const noted = steeringCommits(fold);
  const { ownCommits } = workHistory(fold);

  return reachable.filter(
    ({ commit, parent }) =>
      noted.has(commit) && parent !== undefined && !ownCommits.has(commit)
  );
};

/** How many commits the next reopening takes by itself; null when Git cannot tell, so that the call that asked still succeeds. */
export const pendingSteeringCount = async (
  deps: CliDeps,
  manifest: Pick<Manifest, "increment">,
  fold: Fold
) => {
  const record = integrationRecord(fold);

  if (
    !record ||
    integrationClosed(fold) ||
    !takesFollowUp(fold, manifest) ||
    steeringCommits(fold).size === 0
  ) {
    return 0;
  }

  const { path: root, branch } = record.data.dest;

  try {
    // By name, because the user may have another branch checked out.
    const reachable = await sinceFirstLanding(
      deps,
      fold,
      root,
      `refs/heads/${branch}`
    );

    return steeringAmong(fold, reachable).length;
  } catch {
    return null;
  }
};

/** Null without `--include`. */
const requestedCommits = async (ctx: HandlerContext, root: string) => {
  const { include } = ctx.values;

  if (include === undefined) {
    return null;
  }

  const commits = new Set<string>();

  for (const name of include.split(",").map((part) => part.trim())) {
    commits.add(
      // oxlint-disable-next-line eslint/no-await-in-loop -- one Git process at a time.
      (await commitOf(ctx.deps, root, name)) ??
        invalid(`--include names no commit: ${name || "(blank)"}`)
    );
  }

  return commits;
};

const requireSameIncludes = (
  requested: ReadonlySet<string> | null,
  included: readonly NamedCommit[]
) => {
  const held = new Set(included.map(({ commit }) => commit));

  if (requested && [...requested].some((commit) => !held.has(commit))) {
    invalid(
      "A follow-up is already open with other commits; land this follow-up, then reopen with --include"
    );
  }
};

/** An included commit joins the work only when the user could still have made it for this work: after the first landing, on the caller's branch and not counted yet. A steering note names its commit in advance. */
const includedCommits = async (
  deps: CliDeps,
  fold: Fold,
  root: string,
  head: string,
  requested: ReadonlySet<string>
) => {
  const { ownCommits } = workHistory(fold);
  const reachable = await sinceFirstLanding(deps, fold, root, head);

  for (const commit of requested) {
    const found = reachable.find((row) => row.commit === commit);

    if (!found) {
      invalid(
        `--include ${commit} is not a commit that the caller HEAD ${head} holds and that follows the first delivery`
      );
    } else if (found.parent === undefined) {
      invalid(
        `--include ${commit} needs exactly one parent; for a merge, name the commits it merged`
      );
    } else if (ownCommits.has(commit)) {
      invalid(`--include ${commit} already belongs to this work`);
    }
  }

  const taken = new Set([
    ...requested,
    ...steeringAmong(fold, reachable).map(({ commit }) => commit),
  ]);

  const rows = reachable.filter(({ commit }) => taken.has(commit));
  const [oldest] = rows;

  return {
    included: rows.map(({ commit, reason }) => ({ commit, reason })),
    // Ancestors come first, so no included commit is in the history of this parent.
    ...(oldest?.parent !== undefined && { reviewFrom: oldest.parent }),
  };
};

const requireReopenable = async (
  deps: CliDeps,
  fold: Fold,
  integration: Integration
) => {
  const { cwd, branch, dest } = integration;

  if (integrationClosed(fold)) {
    invalid("This session is closed; make a new plan for the change");
  }

  const landed =
    landedDelivery(fold) ??
    refuse(
      "undelivered",
      "No delivery has landed, so the session still takes changes; finish it with worktree deliver"
    );

  const { source } = landed.record.data;
  const caller = await headState(deps, dest.path);

  const off = offBranch(caller, dest.branch, "a follow-up continues", "reopen");

  if (off !== null) {
    refuse("caller-moved", off);
  }

  if (!(await isAncestor(deps, dest.path, landed.commit, caller.head))) {
    refuse(
      "caller-moved",
      `Branch ${dest.branch} at ${caller.head} no longer holds the delivered commit ${landed.commit}, as after an amend, rebase or squash outside Dispatch (worktree squash keeps the session reopenable); ask the user whether to return the branch to that commit or to make a new plan`
    );
  }

  const kept = await branchHead(deps, integration);

  if (kept !== undefined && kept !== source) {
    refuse(
      "recovery-blocked",
      `Integration branch ${branch} is at ${kept}, which was not delivered; keep that commit with git branch <name> ${kept}, then return the branch to the delivered source with ${
        fs.existsSync(cwd)
          ? `git -C "${cwd}" reset --keep ${source}`
          : `git branch -f ${branch} ${source}`
      } and rerun worktree reopen`
    );
  }

  if (fs.existsSync(cwd)) {
    await checkoutHead(deps, integration, "reopen");
  }

  return { source, head: caller.head };
};

const OTHERS_SHOWN = 20;

const reopenedResult = async (
  ctx: HandlerContext,
  fold: Fold,
  reused: boolean
) => {
  const { n, data } = present(openFollowUp(fold), "the open follow-up");

  const { path: checkout, dest } = present(
    integrationRecord(fold),
    "the integration record"
  ).data;

  const { landings, ownCommits } = workHistory(fold);
  const last = present(landings.at(-1), "the last landing");

  const since = await commitsSince(
    ctx.deps,
    dest.path,
    last.commit ?? last.from,
    data.to
  );

  const others = since
    .filter(({ commit }) => !ownCommits.has(commit))
    .map(({ commit, reason }) => ({ commit, reason }));

  return result(
    {
      path: checkout,
      followUp: n,
      base: data.to,
      included: data.included,
      others: others.slice(-OTHERS_SHOWN),
      othersTotal: others.length,
      ...(reused && { reused }),
    },
    `follow-up ${n}; ${data.included.length} included, ${others.length} other commits`
  );
};

const startReopening = async (
  ctx: HandlerContext,
  tx: LedgerTransaction,
  integration: Integration,
  requested: ReadonlySet<string> | null
): Promise<Reopened> => {
  const { deps, session } = ctx;
  const root = integration.dest.path;
  const { source, head } = await requireReopenable(deps, tx.fold, integration);

  const taken = await includedCommits(
    deps,
    tx.fold,
    root,
    head,
    requested ?? new Set()
  );

  const n = finishedMoves(tx.fold, "reopened") + 1;

  saveFiles(ctx, tx.fold, n);
  await deps.hook?.("reopen:after-save");

  // The caller holds the delivered content, so its tree is the merge; Git would find conflicts, because the delivered commit is no ancestor of its source.
  const merge = await gitOk(deps, root, [
    "commit-tree",
    await treeOf(deps, root, head),
    "-p",
    source,
    "-p",
    head,
    "-m",
    `Reopen ${path.basename(session)} at ${head}`,
  ]);

  const end = {
    phase: "reopened" as const,
    from: currentBase(tx.fold),
    to: head,
    head: source,
    merge,
    ...taken,
  };

  await tx.event("integrate", {
    phase: "move-started",
    action: "reopen",
    from: source,
    to: merge,
    end,
  });
  await deps.hook?.("reopen:after-start");

  return end;
};

const reopenOnce = async (
  ctx: HandlerContext,
  tx: LedgerTransaction,
  integration: Integration
) => {
  const { deps } = ctx;
  const requested = await requestedCommits(ctx, integration.dest.path);
  const pending = await resumeMove(tx, "reopen", isAt(deps, integration));
  const open = openFollowUp(tx.fold);

  if (open) {
    requireSameIncludes(requested, open.data.included);

    return await reopenedResult(ctx, tx.fold, true);
  }

  if (pending) {
    requireSameIncludes(requested, pending.end.included);
  }

  const end =
    pending?.end ?? (await startReopening(ctx, tx, integration, requested));

  await moveIntegration(ctx, tx, integration, "reopen", end.merge);
  await deps.hook?.("reopen:after-move");
  await tx.event("integrate", end);

  return await reopenedResult(ctx, tx.fold, false);
};

// SECTION: drop

/** What withdraws the delivery write that did not land; the caller must hold no commit of it. */
const unlandedDelivery = async (
  ctx: HandlerContext,
  tx: LedgerTransaction,
  { dest }: Integration
) => {
  const { deps, session } = ctx;
  const write = unlandedWrite(tx.fold);

  if (!write) {
    return null;
  }

  const caller = await headState(deps, dest.path);
  const { head } = caller;

  const off = offBranch(
    caller,
    dest.branch,
    "an unfinished delivery wrote files",
    "drop"
  );

  if (off !== null) {
    refuse("caller-moved", off);
  }

  const base = {
    caller: { deps, session, root: dest.path },
    dest,
    from: head,
    ref: deliveredSourceRef(ctx.manifest.safeSessionId),
  };

  const stale = await staleWrite(base, write);

  // By path and not by tree, because a commit hook can change the commit that the delivery made.
  const { from } = stale;
  const changed = await diffPaths(deps, dest.path, { from, to: head });
  const held = changed.filter((file) => stale.paths.includes(file));

  if (held.length) {
    const made = await commitsSince(deps, dest.path, from, head, held);

    refuse(
      "undelivered",
      `Branch ${dest.branch} already holds changes at paths of this follow-up, in ${made.map(({ commit }) => commit).join(", ")}; to keep them, rerun worktree deliver until it returns ok; to drop them, ask the user to revert those commits, then rerun worktree drop`
    );
  }

  await requireCallerFree(base, { stale });

  return { base, stale };
};

const startDrop = async (
  ctx: HandlerContext,
  tx: LedgerTransaction,
  integration: Integration,
  followUp: NonNullable<ReturnType<typeof openFollowUp>>
): Promise<Dropped> => {
  const { deps, manifest } = ctx;
  const { cwd, branch, dest } = integration;
  const reason = present(ctx.values.reason, "--reason");

  refuseHeld(tx.fold, ({ state }) => state === "sync");

  if (!fs.existsSync(cwd)) {
    await restoreCheckout(ctx, cwd, { branch });
  }

  const head = await checkoutHead(deps, integration, "drop");

  await requireClean(
    deps,
    cwd,
    "The integration worktree has uncommitted changes; commit them with worktree commit, so that the ref of the dropped work keeps them, then rerun worktree drop"
  );

  const unlanded = await unlandedDelivery(ctx, tx, integration);
  const ref = droppedRef(manifest.safeSessionId, followUp.n);
  const retained = await retainedAt(deps, cwd, ref, head);

  await gitOk(deps, dest.path, ["update-ref", ref, head, retained]);
  await deps.hook?.("drop:after-preserve");

  const end = { phase: "dropped" as const, reason, head, ref };

  await tx.event("integrate", {
    phase: "move-started",
    action: "drop",
    from: head,
    to: followUp.data.head,
    end,
  });
  await deps.hook?.("drop:after-start");

  if (unlanded) {
    await withdraw(tx, unlanded.base, unlanded.stale);
    await deps.hook?.("drop:after-withdraw");
  }

  return end;
};

const dropOnce = async (
  ctx: HandlerContext,
  tx: LedgerTransaction,
  integration: Integration
) => {
  const { deps, session, manifest } = ctx;

  if (integrationClosed(tx.fold)) {
    invalid("This session is closed, so its follow-up stays as it is");
  }

  const pending = await resumeMove(tx, "drop", isAt(deps, integration));

  const followUp =
    openFollowUp(tx.fold) ??
    invalid("No follow-up is open, so there is nothing to drop");

  const saved = readSaved(session, followUp.n);

  const end = pending?.end ?? (await startDrop(ctx, tx, integration, followUp));

  const source = followUp.data.head;

  await moveIntegration(ctx, tx, integration, "drop", source);
  await deps.hook?.("drop:after-move");

  // A withdrawn write leaves this ref past the source, where the next delivery would refuse it.
  const ref = deliveredSourceRef(manifest.safeSessionId);

  await gitOk(deps, integration.dest.path, ["update-ref", ref, source]);
  await deps.hook?.("drop:after-ref");

  const files = restoreFiles(ctx, followUp, saved);

  await deps.hook?.("drop:after-files");
  await tx.event("integrate", end);

  return result(
    { dropped: followUp.n, ref: end.ref, ...files },
    `follow-up ${followUp.n} dropped; ${files.restored.length} restored, ${files.removed.length} removed`
  );
};

// SECTION: handlers

const underDeliveryLock =
  <T extends object>(
    act: (
      ctx: HandlerContext,
      tx: LedgerTransaction,
      integration: Integration
    ) => Promise<T>
  ) =>
  async (ctx: HandlerContext) =>
    await withPostFold(ctx.session, ctx.deps, async (tx) => {
      const integration = integrationOf(ctx, tx.fold);

      return await withDeliveryLock(
        ctx.deps,
        integration.dest.path,
        async () => await act(ctx, tx, integration)
      );
    });

export const reopen = underDeliveryLock(reopenOnce);

export const drop = underDeliveryLock(dropOnce);
