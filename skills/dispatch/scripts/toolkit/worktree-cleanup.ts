import fs from "node:fs";
import path from "node:path";

import {
  isSharingCode,
  nodeErrorCode,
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
  git,
  gitCommonDir,
  gitFault,
  gitOk,
  gitPaths,
  listWorktrees,
} from "./git.ts";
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

const isRegistered = (paths: string[], cwd: string) =>
  paths.some((p) => samePath(p, cwd));

const worktreeRemains = () =>
  Object.assign(new Error("Worktree path remains after removal"), {
    code: "WORKTREE_REMAINS",
  });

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

/** The `code` and `message` of a failure row: the error's own string fields, else `fallback` and the error text. */
const codedFailure = (error: unknown, fallback: string) => {
  const { code, message } = errorFields(error);

  return {
    code: typeof code === "string" ? code : fallback,
    message: typeof message === "string" ? message : String(error),
  };
};

interface RemovalRefusal {
  gitExit: number;
  message: string;
}

interface RemoveExit {
  exit: number;
  stdout: string;
  stderr: string;
}

const rmWorktreeDir = async (
  dir: string,
  deps: CliDeps,
  attempts = 20,
  delayMs = 100
) => {
  for (let i = 0; i < attempts; i += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });

      return;
    } catch (error: unknown) {
      if (isSharingCode(error) && i < attempts - 1) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
        await deps.sleep(delayMs);
        continue;
      }

      throw error;
    }
  }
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

const recoverySibling = (cwd: string) =>
  path.join(path.dirname(cwd), `.${path.basename(cwd)}.cleanup-recovery`);

const hasPathEntry = (file: string) => {
  try {
    fs.lstatSync(file);

    return true;
  } catch (error) {
    if (nodeErrorCode(error) === "ENOENT") {
      return false;
    }

    throw error;
  }
};

// oxlint-disable-next-line eslint/complexity -- worktree control branches per directory entry, path containment, and admin match.
const worktreeControl = async (
  root: string,
  cwd: string,
  deps: CliDeps,
  linkCwd = cwd,
  restoreMissing = true
) => {
  const common = await gitCommonDir(deps, root);

  const worktrees = path.join(common, "worktrees");
  const registeredLink = path.join(cwd, ".git");
  const linkFile = path.join(linkCwd, ".git");
  const matches: string[] = [];

  for (const entry of fs.readdirSync(worktrees, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue;
    }

    try {
      const admin = fs.realpathSync(path.join(worktrees, entry.name));

      if (!strictlyWithin(worktrees, admin)) {
        continue;
      }

      const commonText = fs
        .readFileSync(path.join(admin, "commondir"), "utf-8")
        .trim();

      if (!samePath(path.resolve(admin, commonText), common)) {
        continue;
      }

      const target = fs
        .readFileSync(path.join(admin, "gitdir"), "utf-8")
        .trim();

      if (
        target &&
        samePath(path.resolve(admin, target), registeredLink) &&
        fs.existsSync(path.join(admin, "HEAD"))
      ) {
        matches.push(admin);
      }
    } catch {
      continue;
    }
  }

  const [admin] = matches;

  if (matches.length !== 1 || admin === undefined) {
    throw Object.assign(
      new Error("Git worktree control metadata is missing or ambiguous"),
      {
        code: "CONTROL_METADATA_UNVERIFIABLE",
      }
    );
  }

  const file = linkFile;
  let link: string | undefined;

  try {
    if (!fs.lstatSync(file).isFile()) {
      throw Object.assign(
        new Error("Git worktree control link is not a regular file"),
        {
          code: "CONTROL_METADATA_UNVERIFIABLE",
        }
      );
    }

    link = fs.readFileSync(file, "utf-8");
  } catch (error) {
    if (nodeErrorCode(error) !== "ENOENT") {
      throw error;
    }
  }

  if (link === undefined) {
    if (!restoreMissing) {
      throw Object.assign(
        new Error("Recovery directory has no registered Git control link"),
        {
          code: "CONTROL_METADATA_UNVERIFIABLE",
        }
      );
    }

    link = `gitdir: ${toPosixPath(path.relative(linkCwd, admin))}\n`;
    fs.writeFileSync(file, link, { flag: "wx" });
  } else {
    const linked = /^gitdir:\s*(?<cap1>.+?)\s*$/mu.exec(link)?.[1];

    if (
      linked === undefined ||
      linked === "" ||
      !samePath(path.resolve(linkCwd, linked), admin)
    ) {
      throw Object.assign(
        new Error(
          "Git worktree control link does not match registered metadata"
        ),
        {
          code: "CONTROL_METADATA_UNVERIFIABLE",
        }
      );
    }
  }
};

const probeWorktreeMove = (cwd: string) => {
  const probe = recoverySibling(cwd);

  if (hasPathEntry(probe)) {
    throw Object.assign(
      new Error(`A cleanup recovery path already exists: ${probe}`),
      {
        code: "WORKTREE_RECOVERY_PATH_OCCUPIED",
        recoveryPath: probe,
      }
    );
  }

  // Keep a failed rename round trip at one deterministic sibling for retry discovery.
  fs.renameSync(cwd, probe);

  try {
    fs.renameSync(probe, cwd);
  } catch (error) {
    try {
      fs.renameSync(probe, cwd);
    } catch (restoreError) {
      throw Object.assign(
        new Error(
          `Could not restore worktree path after removal preflight; recovery path: ${
            probe
          }; ${String(restoreError)}`
        ),
        { code: "WORKTREE_RESTORE_FAILED", recoveryPath: probe }
      );
    }

    throw error;
  }
};

export const cleanup = async (ctx: HandlerContext) => {
  if (ctx.args.length) {
    throw new ToolError(1, "invalid-input", "cleanup takes no task");
  }

  return await withPostFold(
    ctx.session,
    ctx.deps,
    // oxlint-disable-next-line eslint/complexity -- cleanup branches per registered worktree, recovery path, and boundary containment.
    async (tx) => {
      const root = ctx.manifest.repositoryRoot;
      const boundary = path.resolve(ctx.session, SESSION_WORKTREES);

      const physicalBoundary = path.join(
        fs.realpathSync(ctx.session),
        SESSION_WORKTREES
      );

      const listRegistered = async () => {
        const worktrees = await listWorktrees(ctx.deps, root);

        return worktrees.map((worktree) => worktree.path);
      };

      const registered = await listRegistered();

      const verifyRecovery = async (cwd: string, recovery: string) => {
        if (!samePath(recovery, recoverySibling(cwd))) {
          throw Object.assign(
            new Error(
              "Cleanup recovery path does not match its owned worktree"
            ),
            {
              code: "WORKTREE_RECOVERY_UNVERIFIABLE",
            }
          );
        }

        const stat = fs.lstatSync(recovery);

        if (!stat.isDirectory() || stat.isSymbolicLink()) {
          throw Object.assign(
            new Error("Cleanup recovery path is not a regular directory"),
            {
              code: "WORKTREE_RECOVERY_UNVERIFIABLE",
            }
          );
        }

        const parent = fs.realpathSync(path.dirname(recovery));

        if (!within(physicalBoundary, parent)) {
          throw Object.assign(
            new Error(
              "Cleanup recovery parent resolves outside the worktree boundary"
            ),
            {
              code: "WORKTREE_RECOVERY_OUTSIDE_BOUNDARY",
            }
          );
        }

        const real = fs.realpathSync(recovery);

        if (!strictlyWithin(physicalBoundary, real)) {
          throw Object.assign(
            new Error(
              "Cleanup recovery path resolves outside the worktree boundary"
            ),
            {
              code: "WORKTREE_RECOVERY_OUTSIDE_BOUNDARY",
            }
          );
        }

        if (!isRegistered(registered, cwd)) {
          throw Object.assign(
            new Error(
              "Git no longer registers the worktree for this recovery path"
            ),
            {
              code: "WORKTREE_RECOVERY_UNREGISTERED",
            }
          );
        }

        await worktreeControl(root, cwd, ctx.deps, recovery, false);
        await gitOk(ctx.deps, recovery, ["rev-parse", "HEAD"]);
      };

      const opened = integrationRecord(tx.fold);

      const writers = writerLaunches(tx.fold);

      const owned = [
        ...new Set([
          ...writers.map((w) => w.record.data.path),
          ...(opened ? [opened.data.path] : []),
        ]),
      ];

      const removed: string[] = [];

      const kept: {
        path: string;
        reason: string;
        paths?: string[];
        code?: string;
        message?: string;
        recoveryPath?: string;
      }[] = [];

      const ready: string[] = [];
      const missing: string[] = [];
      const deregistered: string[] = [];

      const failed = new Set<string>();

      const fail = (
        relative: string,
        reason: string,
        error: unknown,
        advice?: string
      ) => {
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
            ? toPosixPath(path.relative(ctx.session, row.recoveryPath))
            : undefined;

        const sharing =
          reason === "removal-failed" &&
          (isSharingCode(error) || typeof row.gitExit === "number");

        const lead =
          advice ??
          (sharing
            ? "Close processes using this path, including this session's own working directory, or fix its permissions, then retry cleanup. "
            : "Close processes using this path or fix its permissions, then retry cleanup. ");

        const message = capSummary(
          `${lead}${detail ?? String(error)}${
            recoveryPath !== undefined && recoveryPath !== ""
              ? ` Recovery path: ${recoveryPath}.`
              : ""
          }`
        );

        kept.push({
          path: relative,
          reason,
          code,
          message,
          ...(recoveryPath !== undefined &&
            recoveryPath !== "" && { recoveryPath }),
        });
        failed.add(relative);
      };

      const callerLogical = path.resolve((ctx.deps.cwd ?? process.cwd)());
      const callerPhysical = fs.realpathSync(callerLogical);

      // Compares like with like, so a symlinked or junction parent still matches.
      const holdsCallerCwd = (target: string) => {
        let physical: string | undefined;

        try {
          physical = fs.realpathSync(target);
        } catch {
          // A missing or unresolvable target keeps only its logical form.
        }

        return (
          within(target, callerLogical) ||
          (physical !== undefined && within(physical, callerPhysical))
        );
      };

      const observed: Record<string, { head: string }> = {};

      const delivered = landedDelivery(tx.fold)?.record;

      const finishGone = async (relative: string, cwd: string) => {
        let refusal: RemovalRefusal | undefined;
        let thrown: unknown;

        try {
          let current = await listRegistered();

          if (isRegistered(current, cwd)) {
            try {
              const remove = await git(ctx.deps, root, [
                "worktree",
                "remove",
                "--force",
                cwd,
              ]);

              if (remove.exit) {
                refusal = {
                  gitExit: remove.exit,
                  message:
                    remove.stderr ||
                    remove.stdout ||
                    "Git refused to deregister the removed worktree",
                };
              }
            } catch (error) {
              thrown = error;
            }
          }

          // Prune is global, so it would also delete admin metadata for a stranded recovery worktree.
          if (
            !kept.some(
              (row) => row.recoveryPath !== undefined && row.recoveryPath !== ""
            )
          ) {
            const prune = await git(ctx.deps, root, ["worktree", "prune"]);

            if (prune.exit) {
              fail(relative, "prune-failed", {
                gitExit: prune.exit,
                message:
                  prune.stderr || prune.stdout || "Git worktree prune failed",
              });

              return;
            }
          }

          current = await listRegistered();

          if (isRegistered(current, cwd)) {
            fail(
              relative,
              "deregister-failed",
              refusal ??
                thrown ??
                Object.assign(
                  new Error(
                    "Git still lists the worktree after its path was removed"
                  ),
                  {
                    code: "WORKTREE_STILL_REGISTERED",
                  }
                )
            );
          }
        } catch (error) {
          fail(relative, "deregister-failed", error);
        }
      };

      // The checkout is gone, so the integration branch stands in for its head.
      const missingIntegrationIsSafe = async (relative: string) => {
        const settled = integrationTerminal(tx.fold, writers);

        if (!opened || relative !== opened.data.path || !settled) {
          return false;
        }

        if ("closed" in settled) {
          return true;
        }

        let branch: { exit: number; stdout: string; stderr: string };

        try {
          branch = await git(ctx.deps, root, [
            "rev-parse",
            "--verify",
            "--quiet",
            `refs/heads/${opened.data.branch}`,
          ]);
        } catch (error) {
          fail(relative, "registration-check-failed", error);

          return false;
        }

        if (branch.exit === 1) {
          return true;
        }

        if (branch.exit === 0) {
          return branch.stdout.trim() === settled.source;
        }

        fail(relative, "registration-check-failed", {
          gitExit: branch.exit,
          message:
            branch.stderr ||
            branch.stdout ||
            "Could not verify the delivered integration branch",
        });

        return false;
      };

      for (const relative of owned) {
        const cwd = path.resolve(ctx.session, relative);

        if (!strictlyWithin(boundary, cwd)) {
          fail(
            relative,
            "containment-unverifiable",
            Object.assign(
              new Error("Owned worktree is outside the cleanup boundary"),
              {
                code: "WORKTREE_OUTSIDE_BOUNDARY",
              }
            )
          );
          continue;
        }

        const recovery = recoverySibling(cwd);
        let recoveryExists: boolean;

        try {
          recoveryExists = hasPathEntry(recovery);
        } catch (error) {
          fail(
            relative,
            "recovery-failed",
            Object.assign(new Error(String(error)), {
              code: "WORKTREE_RECOVERY_UNVERIFIABLE",
              recoveryPath: recovery,
            })
          );
          continue;
        }

        if (holdsCallerCwd(cwd) || holdsCallerCwd(recovery)) {
          fail(
            relative,
            "caller-cwd",
            {
              code: "WORKTREE_HOLDS_CALLER_CWD",
              message: `This command's working directory is inside this worktree, so cleanup left it in place. Change the session's working directory to ${root} in its own command, then rerun cleanup.`,
              ...(recoveryExists && { recoveryPath: recovery }),
            },
            ""
          );
          continue;
        }

        if (recoveryExists) {
          try {
            if (hasPathEntry(cwd)) {
              throw Object.assign(
                new Error(
                  "Both the worktree path and its cleanup recovery path exist"
                ),
                {
                  code: "WORKTREE_RECOVERY_PATH_CONFLICT",
                }
              );
            }

            // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
            await verifyRecovery(cwd, recovery);
            fs.renameSync(recovery, cwd);
          } catch (error) {
            fail(relative, "recovery-failed", {
              ...codedFailure(error, "WORKTREE_RECOVERY_FAILED"),
              recoveryPath: recovery,
            });
            continue;
          }
        }

        if (!fs.existsSync(cwd)) {
          continue;
        }

        let real: string;

        try {
          real = fs.realpathSync(cwd);
        } catch (error) {
          fail(relative, "containment-unverifiable", error);
          continue;
        }

        if (!strictlyWithin(physicalBoundary, real)) {
          fail(
            relative,
            "containment-unverifiable",
            Object.assign(
              new Error("Owned worktree resolves outside the cleanup boundary"),
              {
                code: "WORKTREE_OUTSIDE_BOUNDARY",
              }
            )
          );
          continue;
        }

        if (isRegistered(registered, cwd)) {
          try {
            // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
            await worktreeControl(root, cwd, ctx.deps);
          } catch (error) {
            fail(relative, "control-metadata-unverifiable", error);
            continue;
          }

          try {
            observed[relative] = {
              // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
              head: await gitOk(ctx.deps, cwd, ["rev-parse", "HEAD"]),
            };
          } catch (error) {
            fail(relative, "head-check-failed", error);
            continue;
          }
        } else if (fs.existsSync(path.join(cwd, ".git"))) {
          fail(
            relative,
            "control-metadata-unverifiable",
            Object.assign(
              new Error(
                "Git control link exists but this path is not registered"
              ),
              {
                code: "WORKTREE_REGISTRATION_UNVERIFIABLE",
              }
            )
          );
        } else {
          deregistered.push(relative);
        }
      }

      const terminal = new Set(terminalWorktrees(tx.fold, observed));

      // Git cannot report a deregistered directory's state (e.g. after an interrupted removal), so only ledger-merged remnants are removed.
      const remnants = deregistered.filter((relative) => {
        const writer = writers.findLast((w) => w.record.data.path === relative);

        const merged = writer
          ? writer.state === "integrated"
          : !!delivered &&
            !rowsOf(tx.fold, "integrate").some(
              (r) =>
                r.seq > delivered.seq &&
                r.data.phase !== "closed" &&
                r.data.phase !== "committed"
            ) &&
            terminalWorktrees(tx.fold, {
              [relative]: { head: delivered.data.source },
            }).includes(relative);

        if (!merged) {
          kept.push({ path: relative, reason: "unpreserved" });
        }

        return merged;
      });

      for (const cwd of registered) {
        const relative = owned.find((p) =>
          samePath(path.resolve(ctx.session, p), cwd)
        );

        if (relative === undefined || relative === "") {
          kept.push({ path: cwd, reason: "unowned" });
          continue;
        }

        if (!fs.existsSync(cwd)) {
          if (failed.has(relative)) {
            continue;
          }

          if (terminal.has(relative)) {
            missing.push(relative);
          } else {
            // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
            const safe = await missingIntegrationIsSafe(relative);

            if (safe) {
              missing.push(relative);
            } else if (!failed.has(relative)) {
              kept.push({ path: relative, reason: "non-terminal" });
            }
          }

          continue;
        }

        if (!observed[relative]) {
          if (!failed.has(relative)) {
            kept.push({ path: relative, reason: "unverified" });
          }

          continue;
        }

        if (!terminal.has(relative)) {
          kept.push({ path: relative, reason: "non-terminal" });
          continue;
        }

        const writer = writers.findLast((w) => w.record.data.path === relative);

        // Merged work already lives in the integration branch or the caller, so its worktree needs no restoration.
        if (
          writer
            ? writer.state === "integrated"
            : !!delivered && observed[relative].head === delivered.data.source
        ) {
          ready.push(relative);
          continue;
        }

        try {
          // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
          const ignored = await ignoredPaths(ctx.deps, cwd);

          let snapshot = observed[relative].head;

          if (writer) {
            const preservedArgs = [
              "rev-parse",
              "--verify",
              "--quiet",
              abandonedRef(
                ctx.manifest.safeSessionId,
                writer.record.data.task,
                writer.launch
              ),
            ];

            // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
            const preserved = await git(ctx.deps, root, preservedArgs);

            if ("finished" in writer) {
              snapshot = writer.finished.data.candidate;
            } else if (preserved.exit === 0) {
              snapshot = preserved.stdout.trim();
            } else if (preserved.exit === 1) {
              snapshot = writer.record.data.base.commit;
            } else {
              throw gitFault(preservedArgs, root, preserved);
            }
          }

          // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
          const tree = await testedTree(ctx.deps, ctx.session, cwd);

          // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
          const expected = await gitOk(ctx.deps, root, [
            "rev-parse",
            `${snapshot}^{tree}`,
          ]);

          const needsPreservationCheck =
            tree !== expected || ignored.length > 0;

          const cachedDiff = needsPreservationCheck
            ? []
            : // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
              await gitPaths(ctx.deps, cwd, [
                "diff",
                "--cached",
                "--name-only",
                "--no-renames",
                "-z",
                "HEAD",
                "--",
              ]);

          if (needsPreservationCheck || cachedDiff.length) {
            // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
            const differing = await gitPaths(ctx.deps, cwd, [
              "diff",
              "--name-only",
              "--no-renames",
              "-z",
              expected,
              tree,
            ]);

            kept.push({
              path: relative,
              reason: "unpreserved",
              paths: [...new Set([...differing, ...ignored])],
            });
          } else {
            ready.push(relative);
          }
        } catch (error) {
          fail(relative, "preservation-check-failed", error);
          continue;
        }
      }

      // Preserve all snapshots until every worktree has passed its preservation check.
      for (const relative of remnants) {
        const cwd = path.resolve(ctx.session, relative);

        try {
          // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
          await rmWorktreeDir(cwd, ctx.deps);

          if (fs.existsSync(cwd)) {
            throw worktreeRemains();
          }

          removed.push(relative);
        } catch (error) {
          if (fs.existsSync(cwd)) {
            fail(relative, "removal-failed", error);
          } else {
            removed.push(relative);
          }
        }
      }

      for (const relative of missing) {
        const cwd = path.resolve(ctx.session, relative);
        removed.push(relative);
        // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
        await finishGone(relative, cwd);
      }

      for (const relative of ready) {
        const cwd = path.resolve(ctx.session, relative);

        const writer = writers.findLast((w) => w.record.data.path === relative);

        const preservedWriter = !!writer && writer.state !== "integrated";

        if (preservedWriter) {
          // Keep Git's recovery metadata registered until the preserved directory is gone.
          try {
            if (hostOsOf(ctx.deps) === "win32") {
              probeWorktreeMove(cwd);
            }

            // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
            await rmWorktreeDir(cwd, ctx.deps);

            if (fs.existsSync(cwd)) {
              throw worktreeRemains();
            }
          } catch (error) {
            if (fs.existsSync(cwd)) {
              try {
                // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
                if (isRegistered(await listRegistered(), cwd)) {
                  // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
                  await worktreeControl(root, cwd, ctx.deps);
                }
              } catch (controlError) {
                fail(relative, "control-metadata-unverifiable", controlError);
                continue;
              }

              fail(relative, "removal-failed", error);
              continue;
            }

            const recovery = recoverySibling(cwd);
            let recoveryExists: boolean;

            try {
              recoveryExists = hasPathEntry(recovery);
            } catch (recoveryError) {
              fail(relative, "recovery-failed", {
                code: "WORKTREE_RECOVERY_UNVERIFIABLE",
                message: String(recoveryError),
                recoveryPath: recovery,
              });
              continue;
            }

            if (recoveryExists) {
              try {
                // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
                await verifyRecovery(cwd, recovery);
              } catch (recoveryError) {
                fail(relative, "recovery-failed", {
                  ...codedFailure(recoveryError, "WORKTREE_RECOVERY_FAILED"),
                  recoveryPath: recovery,
                });
                continue;
              }

              fail(relative, "removal-failed", {
                ...codedFailure(error, "WORKTREE_RESTORE_FAILED"),
                recoveryPath: recovery,
              });
              continue;
            }

            fail(relative, "removal-failed", error);
            continue;
          }
        } else {
          let remove: RemoveExit;
          let removeError: unknown;

          try {
            // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
            remove = await git(ctx.deps, root, [
              "worktree",
              "remove",
              "--force",
              cwd,
            ]);
          } catch (error) {
            removeError = error;
            remove = { exit: 1, stdout: "", stderr: String(error) };
          }

          let after: string[];

          try {
            // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
            after = await listRegistered();
          } catch (error) {
            fail(relative, "registration-check-failed", error);
            continue;
          }

          if (isRegistered(after, cwd) && fs.existsSync(cwd)) {
            try {
              // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
              await worktreeControl(root, cwd, ctx.deps);
            } catch (error) {
              fail(relative, "control-metadata-unverifiable", error);
              continue;
            }

            const reason = remove.exit
              ? "removal-failed"
              : "registration-check-failed";

            fail(
              relative,
              reason,
              removeError ?? {
                gitExit: remove.exit,
                message:
                  remove.stderr ||
                  remove.stdout ||
                  "Git still registers the worktree after removal",
              }
            );
            continue;
          }

          if (fs.existsSync(cwd)) {
            try {
              // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
              await rmWorktreeDir(cwd, ctx.deps);
            } catch (error) {
              fail(relative, "removal-failed", error);
              continue;
            }
          }

          if (fs.existsSync(cwd)) {
            fail(relative, "removal-failed", worktreeRemains());
            continue;
          }
        }

        removed.push(relative);
        // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
        await finishGone(relative, cwd);
      }

      for (const writer of writers) {
        const relative = writer.record.data.path;

        if (
          writer.state === "integrated" &&
          !kept.some((row) => row.path === relative)
        ) {
          try {
            // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
            await gitOk(ctx.deps, root, [
              "update-ref",
              "-d",
              candidateRef(
                ctx.manifest.safeSessionId,
                writer.record.data.task,
                writer.launch
              ),
            ]);
          } catch (error) {
            fail(relative, "ref-release-failed", error);
          }
        }
      }

      const openedPath = opened?.data.path;

      if (
        opened &&
        openedPath !== undefined &&
        (removed.includes(openedPath) ||
          !isRegistered(registered, path.resolve(ctx.session, openedPath))) &&
        delivered &&
        !kept.some((k) => owned.includes(k.path))
      ) {
        try {
          const branch = await git(ctx.deps, root, [
            "rev-parse",
            "--verify",
            "--quiet",
            `refs/heads/${opened.data.branch}`,
          ]);

          if (
            branch.exit === 0 &&
            branch.stdout.trim() === delivered.data.source
          ) {
            try {
              await gitOk(ctx.deps, root, ["branch", "-D", opened.data.branch]);
            } catch (error) {
              fail(openedPath, "ref-release-failed", error);
            }
          } else if (branch.exit !== 0 && branch.exit !== 1) {
            fail(openedPath, "ref-release-failed", {
              gitExit: branch.exit,
              message:
                branch.stderr ||
                branch.stdout ||
                "Could not verify the integration branch before cleanup",
            });
          }
        } catch (error) {
          fail(openedPath, "ref-release-failed", error);
        }
      }

      const value = { removed, kept };

      return failed.size
        ? {
            ok: false,
            value,
            exit: 2,
            reason: "cleanup-incomplete",
            summary: capSummary(JSON.stringify(value)),
          }
        : result(value);
    }
  );
};
