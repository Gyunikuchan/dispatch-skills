import fs from "node:fs";
import path from "node:path";

import {
  isSharingCode,
  samePath,
  strictlyWithin,
  within,
} from "../lib/fs-ext.ts";
import { isNonBlank } from "../lib/json.ts";
import { hostOsOf } from "../lib/platform.ts";
import { SESSION_WORKTREES } from "../lib/session-paths.ts";
import { toPosixPath } from "./domain/relative-path.ts";
import { testedTree } from "./evidence.ts";
import {
  diffPaths,
  git,
  gitOk,
  gitPaths,
  headCommit,
  listWorktrees,
  refCommit,
  treeOf,
} from "./git.ts";
import type { GitResult } from "./git.ts";
import type { HandlerContext, CliDeps } from "./handler.ts";
import {
  integrationClosed,
  integrationRecord,
  landedDelivery,
} from "./integration-state.ts";
import { withPostFold } from "./ledger.ts";
import { ToolError, capSummary, result } from "./output.ts";
import { rowsOf } from "./records.ts";
import type { Fold } from "./records.ts";
import { abandonedRef, candidateRef } from "./refs.ts";
import {
  cleanupFault,
  hasPathEntry,
  isRegistered,
  probeWorktreeMove,
  recoverySibling,
  repairControlLink,
  strandedSibling,
  verifyRecovery,
} from "./worktree-control.ts";
import { writerLaunches } from "./writers.ts";
import type { Launch } from "./writers.ts";

/**
 * What makes the integration worktree terminal. `closed`: a `closed` record follows the opening. `source`: no launch is open or waits for integration, and a delivery landed, so the checkout is terminal once it holds this delivered source. Undefined: not terminal.
 * An abandoned candidate counts as settled because `worktree submit` keeps it at `candidateRef` and `integrate abandon` at `abandonedRef`; cleanup releases neither ref for it, so removing the checkout loses no candidate.
 */
export const integrationTerminal = (
  fold: Fold,
  all: readonly Launch[]
): { closed: true } | { source: string } | undefined => {
  if (integrationClosed(fold)) {
    return { closed: true };
  }

  const delivered = landedDelivery(fold)?.record;

  return !delivered ||
    all.some(({ state }) => state === "open" || state === "submitted")
    ? undefined
    : { source: delivered.data.source };
};

export const terminalWorktrees = (
  fold: Fold,
  observed: Record<string, { head: string }>
) => {
  const all = writerLaunches(fold);
  const byPath = new Map(all.map((row) => [row.record.data.path, row]));

  const terminal = [...byPath].flatMap(([file, { state }]) =>
    state === "abandoned" ||
    state === "integrated" ||
    state === "integration-abandoned"
      ? [file]
      : []
  );

  const integration = integrationRecord(fold);

  if (integration) {
    const integrationPath = integration.data.path;
    const settled = integrationTerminal(fold, all);

    if (
      settled !== undefined &&
      ("closed" in settled ||
        observed[integrationPath]?.head === settled.source)
    ) {
      terminal.push(integrationPath);
    }
  }

  return terminal;
};

// SECTION: reply rows

/** A worktree that cleanup leaves in place; `code` marks a failure, which makes the cleanup incomplete. */
interface KeptRow {
  path: string;
  reason: string;
  paths?: string[];
  code?: string;
  message?: string;
  recoveryPath?: string;
}

/** The optional diagnostic fields of a thrown value; a non-object has none. `gitExit` is only ever Git's own exit code (a `GitFault` or a raw Git result row), never a tool exit class. */
const errorFields = (
  error: unknown
): {
  code?: unknown;
  gitExit?: unknown;
  message?: unknown;
  stderr?: unknown;
  stdout?: unknown;
  recoveryPath?: unknown;
} => (typeof error === "object" && error !== null ? error : {});

/** A failed Git result as an error; `silent` is its message when Git printed nothing. */
const gitRefusal = ({ exit, stdout, stderr }: GitResult, silent: string) =>
  Object.assign(new Error(stderr || stdout || silent), { gitExit: exit });

/** `error` with the recovery path that holds the worktree, and `fallback` where it has no code of its own. */
const strandedFault = (error: unknown, recovery: string, fallback: string) => {
  const { code, message } = errorFields(error);

  return cleanupFault(
    typeof code === "string" ? code : fallback,
    typeof message === "string" ? message : String(error),
    recovery
  );
};

/** A failed cleanup step. `reason` is the one of the reply row, and `cause` gives the row its code and message. */
class StepError extends Error {
  reason: string;
  advice: string | undefined;

  constructor(reason: string, cause: unknown, advice?: string) {
    super(reason, { cause });
    this.name = "StepError";
    this.reason = reason;
    this.advice = advice;
  }
}

/** The result of `work`; its error becomes the failure of the step that `reason` names. */
const step = async <T>(reason: string, work: Promise<T> | (() => T)) => {
  try {
    return typeof work === "function" ? work() : await work;
  } catch (error) {
    throw new StepError(reason, error);
  }
};

/** The reply row of the worktree whose step failed; any other error is a fault of the command. */
const failureRow = (
  session: string,
  relative: string,
  failure: unknown
): KeptRow => {
  if (!(failure instanceof StepError)) {
    throw failure;
  }

  const { reason, cause: error, advice } = failure;
  const row = errorFields(error);
  const { code: rowCode, gitExit } = row;
  let code: string;

  if (typeof rowCode === "string" && rowCode !== "") {
    code = rowCode;
  } else if (typeof gitExit === "number" && Number.isInteger(gitExit)) {
    code = `GIT_EXIT_${gitExit}`;
  } else {
    code = "CLEANUP_FAILED";
  }

  const detail = [row.message, row.stderr, row.stdout].find(isNonBlank);

  const recoveryPath =
    typeof row.recoveryPath === "string"
      ? toPosixPath(path.relative(session, row.recoveryPath))
      : undefined;

  const sharing =
    reason === "removal-failed" &&
    (isSharingCode(error) || typeof gitExit === "number");

  const lead =
    advice ??
    (sharing
      ? "Close processes using this path, including this session's own working directory, or fix its permissions, then retry cleanup. "
      : "Close processes using this path or fix its permissions, then retry cleanup. ");

  return {
    path: relative,
    reason,
    code,
    message: capSummary(
      `${lead}${detail ?? String(error)}${
        recoveryPath === undefined ? "" : ` Recovery path: ${recoveryPath}.`
      }`
    ),
    ...(recoveryPath !== undefined && { recoveryPath }),
  };
};

/** A step on the recovery sibling that holds the worktree now, so its failure names that path. */
const recoveryStep = async (recovery: string, work: Promise<void>) => {
  try {
    await work;
  } catch (error) {
    throw new StepError(
      "recovery-failed",
      strandedFault(error, recovery, "WORKTREE_RECOVERY_FAILED")
    );
  }
};

// SECTION: view

/** What one cleanup call knows before it judges a worktree. */
interface CleanupView {
  deps: CliDeps;
  session: string;
  safeSessionId: string;
  root: string;
  /** The real path of the session's worktree folder. */
  boundary: string;
  fold: Fold;
  registered: string[];
  writers: Launch[];
  /** The latest launch of each writer worktree. */
  writerAt: ReadonlyMap<string, Launch>;
  opened: ReturnType<typeof integrationRecord>;
  /** The integration source of the landed delivery. */
  delivered: { seq: number; source: string } | undefined;
}

const registeredPaths = async (deps: CliDeps, root: string) => {
  const worktrees = await listWorktrees(deps, root);

  return worktrees.map((worktree) => worktree.path);
};

const cleanupView = async (
  { deps, session, manifest }: HandlerContext,
  fold: Fold
): Promise<CleanupView> => {
  const writers = writerLaunches(fold);
  const landed = landedDelivery(fold)?.record;

  return {
    deps,
    session,
    safeSessionId: manifest.safeSessionId,
    root: manifest.repositoryRoot,
    boundary: path.join(fs.realpathSync(session), SESSION_WORKTREES),
    fold,
    registered: await registeredPaths(deps, manifest.repositoryRoot),
    writers,
    writerAt: new Map(writers.map((w) => [w.record.data.path, w])),
    opened: integrationRecord(fold),
    delivered: landed && { seq: landed.seq, source: landed.data.source },
  };
};

const integrationBranchHead = async (
  { deps, root }: CleanupView,
  branch: string
) => await refCommit(deps, root, `refs/heads/${branch}`);

/** Whether the working directory of this command is inside `target`; compares like with like, so a symlinked or junction parent still matches. */
const holdsCallerCwd = (deps: CliDeps, target: string) => {
  const caller = path.resolve((deps.cwd ?? process.cwd)());
  let physical: string | undefined;

  try {
    physical = fs.realpathSync(target);
  } catch {
    // A missing or unresolvable target keeps only its logical form.
  }

  return (
    within(target, caller) ||
    (physical !== undefined && within(physical, fs.realpathSync(caller)))
  );
};

// SECTION: classify

/** What the disk and Git show at an owned path, once a stranded recovery sibling is back in place. */
type Inspection =
  | { state: "absent" | "deregistered" }
  | { state: "registered"; head: string };

/** Moves the worktree back from the sibling that an interrupted removal left. */
const restoreStranded = async (
  { deps, root, boundary, registered }: CleanupView,
  cwd: string,
  recovery: string
) => {
  if (hasPathEntry(cwd)) {
    throw cleanupFault(
      "WORKTREE_RECOVERY_PATH_CONFLICT",
      "Both the worktree path and its cleanup recovery path exist"
    );
  }

  await verifyRecovery(deps, root, boundary, registered, cwd, recovery);
  fs.renameSync(recovery, cwd);
};

const inspect = async (
  view: CleanupView,
  relative: string
): Promise<Inspection> => {
  const { deps, session, root, boundary, registered } = view;
  const cwd = path.resolve(session, relative);

  if (!strictlyWithin(path.resolve(session, SESSION_WORKTREES), cwd)) {
    throw new StepError(
      "containment-unverifiable",
      cleanupFault(
        "WORKTREE_OUTSIDE_BOUNDARY",
        "Owned worktree is outside the cleanup boundary"
      )
    );
  }

  const recovery = await step("recovery-failed", () => strandedSibling(cwd));

  if (holdsCallerCwd(deps, cwd) || holdsCallerCwd(deps, recoverySibling(cwd))) {
    throw new StepError(
      "caller-cwd",
      cleanupFault(
        "WORKTREE_HOLDS_CALLER_CWD",
        `This command's working directory is inside this worktree, so cleanup left it in place. Change the session's working directory to ${root} in its own command, then rerun cleanup.`,
        recovery
      ),
      ""
    );
  }

  if (recovery !== undefined) {
    await recoveryStep(recovery, restoreStranded(view, cwd, recovery));
  }

  if (!fs.existsSync(cwd)) {
    return { state: "absent" };
  }

  await step("containment-unverifiable", () => {
    if (!strictlyWithin(boundary, fs.realpathSync(cwd))) {
      throw cleanupFault(
        "WORKTREE_OUTSIDE_BOUNDARY",
        "Owned worktree resolves outside the cleanup boundary"
      );
    }
  });

  if (!isRegistered(registered, cwd)) {
    if (fs.existsSync(path.join(cwd, ".git"))) {
      throw new StepError(
        "control-metadata-unverifiable",
        cleanupFault(
          "WORKTREE_REGISTRATION_UNVERIFIABLE",
          "Git control link exists but this path is not registered"
        )
      );
    }

    return { state: "deregistered" };
  }

  await step(
    "control-metadata-unverifiable",
    repairControlLink(deps, root, cwd)
  );

  return {
    state: "registered",
    head: await step("head-check-failed", headCommit(deps, cwd)),
  };
};

/** What cleanup does with one worktree. `merged` work lives in the integration branch or the caller, and `preserved` work behind a ref; `gone` is registered without its directory, and a `remnant` is a merged directory that Git no longer registers. */
type Verdict =
  | { verdict: "merged" | "preserved" | "gone" | "remnant"; path: string }
  | Kept;

interface Kept {
  verdict: "keep";
  row: KeptRow;
}

const keep = (row: KeptRow): Kept => ({ verdict: "keep", row });

/** The result of `work`, or the kept row of the step that failed in it. */
const attempt = async <T>(
  { session }: CleanupView,
  relative: string,
  work: Promise<T>
) => {
  try {
    return await work;
  } catch (error) {
    return keep(failureRow(session, relative, error));
  }
};

/** Git cannot report the state of a deregistered directory, so only the ledger can show that it holds nothing else. */
const isMergedRemnant = (
  { fold, writers, writerAt, delivered }: CleanupView,
  relative: string
) => {
  const writer = writerAt.get(relative);

  if (writer) {
    return writer.state === "integrated";
  }

  return (
    delivered !== undefined &&
    integrationTerminal(fold, writers) !== undefined &&
    rowsOf(fold, "integrate").every(
      ({ seq, data: { phase } }) =>
        seq <= delivered.seq || phase === "closed" || phase === "committed"
    )
  );
};

/** Whether the missing integration checkout lost nothing; its branch stands in for its head. */
const isSpentIntegration = async (view: CleanupView, relative: string) => {
  const { opened, fold, writers } = view;
  const settled = integrationTerminal(fold, writers);

  if (!opened || relative !== opened.data.path || !settled) {
    return false;
  }

  if ("closed" in settled) {
    return true;
  }

  const head = await integrationBranchHead(view, opened.data.branch);

  return head === undefined || head === settled.source;
};

/** The ignored files of `cwd`, each folder that Git lists whole as one path. */
const ignoredPaths = async (deps: CliDeps, cwd: string) => {
  const args = ["ls-files", "--others", "--ignored", "--exclude-standard"];
  const files = await gitPaths(deps, cwd, [...args, "-z"]);

  if (files.length === 0) {
    return files;
  }

  // NOTE: `--no-empty-directory` would hide a folder beside an untracked file, so only this plain listing decides what is kept, and `--directory` only names folders for it.
  const listed = await gitPaths(deps, cwd, [...args, "--directory", "-z"]);
  const folders = listed.filter((entry) => entry.endsWith("/"));

  return [
    ...new Set(
      files.map((file) => folders.find((dir) => file.startsWith(dir)) ?? file)
    ),
  ];
};

/** The commit that holds the work of an unmerged worktree: the candidate, else the abandoned snapshot, else the base of a launch without changes. */
const keptCommit = async (
  { deps, root, safeSessionId }: CleanupView,
  writer: Launch
) => {
  if ("finished" in writer) {
    return writer.finished.data.candidate;
  }

  const { task, base } = writer.record.data;

  return (
    (await refCommit(
      deps,
      root,
      abandonedRef(safeSessionId, task, writer.launch)
    )) ?? base.commit
  );
};

/** The paths of a terminal worktree that no commit holds; null when removing it loses nothing. */
const unpreservedPaths = async (
  { deps, session, root }: CleanupView,
  cwd: string,
  snapshot: string
): Promise<string[] | null> => {
  const ignored = await ignoredPaths(deps, cwd);
  const tree = await testedTree(deps, session, cwd);
  const expected = await treeOf(deps, root, snapshot);

  if (tree === expected && ignored.length === 0) {
    // The files equal the snapshot, but the index can still hold other content.
    const staged = await diffPaths(deps, cwd, { cached: true, from: "HEAD" });

    if (staged.length === 0) {
      return null;
    }
  }

  const differing = await diffPaths(deps, cwd, { from: expected, to: tree });

  return [...new Set([...differing, ...ignored])];
};

const judgeAbsent = async (
  view: CleanupView,
  relative: string
): Promise<Verdict> => {
  const spent =
    terminalWorktrees(view.fold, {}).includes(relative) ||
    (await step(
      "registration-check-failed",
      isSpentIntegration(view, relative)
    ));

  return spent
    ? { verdict: "gone", path: relative }
    : keep({ path: relative, reason: "non-terminal" });
};

const judgeRegistered = async (
  view: CleanupView,
  relative: string,
  head: string
): Promise<Verdict> => {
  const { fold, session, writerAt, delivered } = view;

  if (!terminalWorktrees(fold, { [relative]: { head } }).includes(relative)) {
    return keep({ path: relative, reason: "non-terminal" });
  }

  const writer = writerAt.get(relative);

  if (writer ? writer.state === "integrated" : head === delivered?.source) {
    return { verdict: "merged", path: relative };
  }

  const cwd = path.resolve(session, relative);

  const snapshot = writer
    ? await step("preservation-check-failed", keptCommit(view, writer))
    : head;

  const paths = await step(
    "preservation-check-failed",
    unpreservedPaths(view, cwd, snapshot)
  );

  return paths
    ? keep({ path: relative, reason: "unpreserved", paths })
    : { verdict: "preserved", path: relative };
};

const judge = async (view: CleanupView, relative: string, found: Inspection) =>
  found.state === "registered"
    ? await judgeRegistered(view, relative, found.head)
    : await judgeAbsent(view, relative);

/** One verdict for each worktree that Git registers or the ledger owns, all before the first removal. In reply order: failed inspections, directories that Git no longer registers, then Git's own list. */
const classify = async (view: CleanupView) => {
  const { session, registered, writers, opened } = view;

  const owned = [
    ...new Set([
      ...writers.map((w) => w.record.data.path),
      ...(opened ? [opened.data.path] : []),
    ]),
  ];

  const failed: Verdict[] = [];
  const deregistered: Verdict[] = [];
  const listed: Verdict[] = [];
  const inspections = new Map<string, Inspection>();

  for (const relative of owned) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- an inspection can move a stranded worktree back, so they run one at a time.
    const found = await attempt(view, relative, inspect(view, relative));

    if ("verdict" in found) {
      failed.push(found);
    } else if (found.state === "deregistered") {
      deregistered.push(
        isMergedRemnant(view, relative)
          ? { verdict: "remnant", path: relative }
          : keep({ path: relative, reason: "unpreserved" })
      );
    } else {
      inspections.set(relative, found);
    }
  }

  for (const cwd of registered) {
    const relative = owned.find((p) => samePath(path.resolve(session, p), cwd));

    if (relative === undefined) {
      listed.push(keep({ path: cwd, reason: "unowned" }));
      continue;
    }

    const found = inspections.get(relative);

    if (found) {
      listed.push(
        // oxlint-disable-next-line eslint/no-await-in-loop -- one Git process at a time.
        await attempt(view, relative, judge(view, relative, found))
      );
    }
  }

  return { owned, verdicts: [...failed, ...deregistered, ...listed] };
};

// SECTION: apply

const REMOVE_ATTEMPTS = 20;

const removeDirectory = async (deps: CliDeps, dir: string) => {
  for (let i = 1; ; i += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      break;
    } catch (error: unknown) {
      if (!isSharingCode(error) || i === REMOVE_ATTEMPTS) {
        throw error;
      }

      // oxlint-disable-next-line eslint/no-await-in-loop -- each retry waits for another process to release the directory.
      await deps.sleep(100);
    }
  }

  if (fs.existsSync(dir)) {
    throw cleanupFault(
      "WORKTREE_REMAINS",
      "Worktree path remains after removal"
    );
  }
};

/** The error of a removal that Git refused or that did not run; undefined after a success. */
const forceRemove = async (
  { deps, root }: CleanupView,
  cwd: string,
  silent: string
) => {
  try {
    const remove = await git(deps, root, [
      "worktree",
      "remove",
      "--force",
      cwd,
    ]);

    return remove.exit ? gitRefusal(remove, silent) : undefined;
  } catch (error) {
    return error;
  }
};

const removeRemnant = async ({ deps }: CleanupView, cwd: string) => {
  try {
    await removeDirectory(deps, cwd);
  } catch (error) {
    if (fs.existsSync(cwd)) {
      throw new StepError("removal-failed", error);
    }
  }
};

const removeMerged = async (view: CleanupView, cwd: string) => {
  const { deps, root } = view;
  const stillRegistered = "Git still registers the worktree after removal";
  const refusal = await forceRemove(view, cwd, stillRegistered);

  const registered = await step(
    "registration-check-failed",
    registeredPaths(deps, root)
  );

  if (!fs.existsSync(cwd)) {
    return;
  }

  if (isRegistered(registered, cwd)) {
    await step(
      "control-metadata-unverifiable",
      repairControlLink(deps, root, cwd)
    );

    throw refusal === undefined
      ? new StepError("registration-check-failed", {
          gitExit: 0,
          message: stillRegistered,
        })
      : new StepError("removal-failed", refusal);
  }

  await step("removal-failed", removeDirectory(deps, cwd));
};

/** Removes the directory before Git's registration, so an interrupted removal leaves a worktree that the next cleanup can check again. */
const removePreserved = async (
  { deps, root, boundary, registered }: CleanupView,
  cwd: string
) => {
  try {
    if (hostOsOf(deps) === "win32") {
      probeWorktreeMove(cwd);
    }

    await removeDirectory(deps, cwd);
  } catch (error) {
    if (fs.existsSync(cwd)) {
      const current = await step(
        "control-metadata-unverifiable",
        registeredPaths(deps, root)
      );

      if (isRegistered(current, cwd)) {
        await step(
          "control-metadata-unverifiable",
          repairControlLink(deps, root, cwd)
        );
      }

      throw new StepError("removal-failed", error);
    }

    const recovery = await step("recovery-failed", () => strandedSibling(cwd));

    if (recovery === undefined) {
      throw new StepError("removal-failed", error);
    }

    await recoveryStep(
      recovery,
      verifyRecovery(deps, root, boundary, registered, cwd, recovery)
    );

    throw new StepError(
      "removal-failed",
      strandedFault(error, recovery, "WORKTREE_RESTORE_FAILED")
    );
  }
};

/** Ends Git's registration of a worktree whose directory is gone. */
const deregister = async (
  view: CleanupView,
  cwd: string,
  mayPrune: boolean
) => {
  const { deps, root } = view;

  const isListed = async () =>
    isRegistered(await registeredPaths(deps, root), cwd);

  const refusal = (await step("deregister-failed", isListed()))
    ? await forceRemove(
        view,
        cwd,
        "Git refused to deregister the removed worktree"
      )
    : undefined;

  if (mayPrune) {
    const prune = await step(
      "deregister-failed",
      git(deps, root, ["worktree", "prune"])
    );

    if (prune.exit) {
      throw new StepError(
        "prune-failed",
        gitRefusal(prune, "Git worktree prune failed")
      );
    }
  }

  if (await step("deregister-failed", isListed())) {
    throw new StepError(
      "deregister-failed",
      refusal ??
        cleanupFault(
          "WORKTREE_STILL_REGISTERED",
          "Git still lists the worktree after its path was removed"
        )
    );
  }
};

/** Deletes the integration branch while it still points at the delivered source. */
const releaseBranch = async (
  view: CleanupView,
  branch: string,
  source: string
) => {
  if ((await integrationBranchHead(view, branch)) === source) {
    await gitOk(view.deps, view.root, ["branch", "-D", branch]);
  }
};

const REMOVALS = {
  merged: removeMerged,
  preserved: removePreserved,
  remnant: removeRemnant,
};

const apply = async (
  view: CleanupView,
  { owned, verdicts }: Awaited<ReturnType<typeof classify>>
) => {
  const { deps, session, root, safeSessionId, opened, delivered } = view;
  const removed: string[] = [];
  const kept = verdicts.flatMap((v) => (v.verdict === "keep" ? [v.row] : []));
  const isKept = (relative: string) => kept.some((r) => r.path === relative);

  /** Keeps the row of a failed step; false after a failure. */
  const settle = async (relative: string, work: Promise<unknown>) => {
    try {
      await work;

      return true;
    } catch (error) {
      kept.push(failureRow(session, relative, error));

      return false;
    }
  };

  const removable = verdicts.flatMap((v) => (v.verdict === "keep" ? [] : [v]));

  for (const { verdict, path: relative } of [
    ...removable.filter((v) => v.verdict === "remnant"),
    ...removable.filter((v) => v.verdict === "gone"),
    ...removable.filter(
      (v) => v.verdict === "merged" || v.verdict === "preserved"
    ),
  ]) {
    const cwd = path.resolve(session, relative);

    if (
      verdict === "gone" ||
      // oxlint-disable-next-line eslint/no-await-in-loop -- a failed removal decides whether the next one may prune.
      (await settle(relative, REMOVALS[verdict](view, cwd)))
    ) {
      removed.push(relative);

      if (verdict !== "remnant") {
        // Prune is global, so it would also delete Git's metadata of a stranded recovery worktree.
        const mayPrune = kept.every((row) => row.recoveryPath === undefined);

        // oxlint-disable-next-line eslint/no-await-in-loop -- each step reads the registrations that the last one left.
        await settle(relative, deregister(view, cwd, mayPrune));
      }
    }
  }

  for (const { state, launch, record } of view.writers) {
    const { path: relative, task } = record.data;

    if (state === "integrated" && !isKept(relative)) {
      const ref = candidateRef(safeSessionId, task, launch);

      // oxlint-disable-next-line eslint/no-await-in-loop -- ref updates of one repository take the same lock.
      await settle(
        relative,
        step("ref-release-failed", gitOk(deps, root, ["update-ref", "-d", ref]))
      );
    }
  }

  if (
    opened &&
    delivered &&
    (removed.includes(opened.data.path) ||
      !isRegistered(
        view.registered,
        path.resolve(session, opened.data.path)
      )) &&
    !owned.some(isKept)
  ) {
    const { path: relative, branch } = opened.data;

    await settle(
      relative,
      step("ref-release-failed", releaseBranch(view, branch, delivered.source))
    );
  }

  return { removed, kept };
};

export const cleanup = async (ctx: HandlerContext) => {
  if (ctx.args.length) {
    throw new ToolError(1, "invalid-input", "cleanup takes no task");
  }

  return await withPostFold(ctx.session, ctx.deps, async (tx) => {
    const view = await cleanupView(ctx, tx.fold);
    const value = await apply(view, await classify(view));

    return value.kept.some((row) => row.code !== undefined)
      ? {
          ok: false,
          value,
          exit: 2,
          reason: "cleanup-incomplete",
          summary: capSummary(JSON.stringify(value)),
        }
      : result(value);
  });
};
