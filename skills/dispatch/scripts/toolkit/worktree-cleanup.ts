import fs from "node:fs";
import path from "node:path";

import {
  isSharingCode,
  samePath,
  strictlyWithin,
  toPosixPath,
  within,
} from "../lib/fs-ext.ts";
import { isNonBlank } from "../lib/json.ts";
import { hostOsOf } from "../lib/platform.ts";
import { SESSION_WORKTREES } from "../lib/session-paths.ts";
import { testedTree } from "./evidence.ts";
import {
  diffPaths,
  git,
  gitOk,
  gitPaths,
  headCommit,
  refCommit,
  treeOf,
} from "./git.ts";
import type { GitResult } from "./git.ts";
import type { HandlerContext, CliDeps } from "./handler.ts";
import {
  integrationClosed,
  integrationRecord,
  landedDelivery,
  pendingMove,
} from "./integration-state.ts";
import { withPostFold } from "./ledger-append.ts";
import { capSummary, result } from "./output.ts";
import { rowsOf } from "./records.ts";
import type { Fold, PhaseOf } from "./records.ts";
import { abandonedRef, candidateRef } from "./refs.ts";
import { isRegistered, registeredPaths } from "./session-checkout.ts";
import {
  cleanupFault,
  probeWorktreeMove,
  recoverySibling,
  repairControlLink,
  restoreStranded,
  strandedSibling,
  verifyRecovery,
  worktreeBoundary,
} from "./worktree-control.ts";
import { writerLaunches } from "./writer-state.ts";
import type { Launch } from "./writer-state.ts";

/** Undefined: not terminal. `source`: terminal once the checkout holds this delivered source. An abandoned candidate counts as settled, because cleanup releases no ref that keeps it. */
export const integrationTerminal = (
  fold: Fold,
  all: readonly Launch[]
): { closed: true } | { source: string } | undefined => {
  if (integrationClosed(fold)) {
    return { closed: true };
  }

  const delivered = landedDelivery(fold)?.record;

  return !delivered ||
    pendingMove(fold) ||
    all.some(({ state }) => state === "open" || state === "submitted")
    ? undefined
    : { source: delivered.data.source };
};

/** A superseded launch is absent: the launch that took its worktree over decides. */
const TERMINAL_STATES: ReadonlySet<Launch["state"]> = new Set([
  "abandoned",
  "integrated",
  "integration-abandoned",
]);

// SECTION: reply rows

/** `code` marks a failure. */
interface KeptRow {
  path: string;
  reason: string;
  paths?: string[];
  code?: string;
  message?: string;
  recoveryPath?: string;
}

/** `gitExit` is only ever Git's own exit code, never a tool exit class. */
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

const gitRefusal = ({ exit, stdout, stderr }: GitResult, silent: string) =>
  Object.assign(new Error(stderr || stdout || silent), { gitExit: exit });

const strandedFault = (error: unknown, recovery: string, fallback: string) => {
  const { code, message } = errorFields(error);

  return cleanupFault(
    typeof code === "string" ? code : fallback,
    typeof message === "string" ? message : String(error),
    recovery
  );
};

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

const step = async <T>(reason: string, work: Promise<T> | (() => T)) => {
  try {
    return typeof work === "function" ? work() : await work;
  } catch (error) {
    throw new StepError(reason, error);
  }
};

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

interface CleanupView {
  deps: CliDeps;
  session: string;
  safeSessionId: string;
  root: string;
  boundary: string;
  fold: Fold;
  registered: string[];
  writers: Launch[];
  /** The latest launch of each writer worktree. */
  writerAt: ReadonlyMap<string, Launch>;
  opened: ReturnType<typeof integrationRecord>;
  delivered: { seq: number; source: string } | undefined;
  settled: ReturnType<typeof integrationTerminal>;
}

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
    boundary: worktreeBoundary(session),
    fold,
    registered: await registeredPaths(deps, manifest.repositoryRoot),
    writers,
    writerAt: new Map(writers.map((w) => [w.record.data.path, w])),
    opened: integrationRecord(fold),
    delivered: landed && { seq: landed.seq, source: landed.data.source },
    settled: integrationTerminal(fold, writers),
  };
};

const integrationBranchHead = async (
  { deps, root }: CleanupView,
  branch: string
) => await refCommit(deps, root, `refs/heads/${branch}`);

/** Compares like with like, so a symlinked or junction parent still matches. */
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

type Inspection =
  | { state: "absent" | "deregistered" }
  | { state: "registered"; head: string };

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
    await recoveryStep(
      recovery,
      restoreStranded(deps, root, boundary, registered, cwd, recovery)
    );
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

/** The rows that can follow a landed delivery without a change to the integration. */
const PHASES_AFTER_LANDING: ReadonlySet<PhaseOf<"integrate">> = new Set([
  "closed",
  "committed",
  "move-started",
  "squashed",
]);

/** Git cannot report the state of a deregistered directory, so only the ledger can show that it holds nothing else. */
const isMergedRemnant = (
  { fold, writerAt, delivered, settled }: CleanupView,
  relative: string
) => {
  const writer = writerAt.get(relative);

  if (writer) {
    return writer.state === "integrated";
  }

  return (
    delivered !== undefined &&
    settled !== undefined &&
    rowsOf(fold, "integrate").every(
      ({ seq, data: { phase } }) =>
        seq <= delivered.seq || PHASES_AFTER_LANDING.has(phase)
    )
  );
};

const isSpentIntegration = async (view: CleanupView) => {
  const { opened, settled } = view;

  if (!opened || !settled) {
    return false;
  }

  if ("closed" in settled) {
    return true;
  }

  const head = await integrationBranchHead(view, opened.data.branch);

  return head === undefined || head === settled.source;
};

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

/** Null: removing the worktree loses nothing. */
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
  const writer = view.writerAt.get(relative);

  const spent = writer
    ? TERMINAL_STATES.has(writer.state)
    : await step("registration-check-failed", isSpentIntegration(view));

  return spent
    ? { verdict: "gone", path: relative }
    : keep({ path: relative, reason: "non-terminal" });
};

const judgeRegistered = async (
  view: CleanupView,
  relative: string,
  head: string
): Promise<Verdict> => {
  const { session, writerAt, delivered, settled } = view;
  const writer = writerAt.get(relative);

  const terminal = writer
    ? TERMINAL_STATES.has(writer.state)
    : settled !== undefined && ("closed" in settled || head === settled.source);

  if (!terminal) {
    return keep({ path: relative, reason: "non-terminal" });
  }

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

export const cleanup = async (ctx: HandlerContext) =>
  await withPostFold(ctx.session, ctx.deps, async (tx) => {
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
