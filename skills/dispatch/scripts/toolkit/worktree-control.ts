import fs from "node:fs";
import path from "node:path";

import {
  nodeErrorCode,
  samePath,
  strictlyWithin,
  within,
} from "../lib/fs-ext.ts";
import { toPosixPath } from "./domain/relative-path.ts";
import { gitCommonDir, headCommit } from "./git.ts";
import type { GitDeps } from "./git.ts";

/** A cleanup failure with the `code` that its reply row shows, and the recovery path that holds the worktree now. */
export const cleanupFault = (
  code: string,
  message: string,
  recoveryPath?: string
) =>
  Object.assign(new Error(message), {
    code,
    ...(recoveryPath !== undefined && { recoveryPath }),
  });

export const isRegistered = (registered: readonly string[], cwd: string) =>
  registered.some((p) => samePath(p, cwd));

// SECTION: control link
const unverifiable = (message: string) =>
  cleanupFault("CONTROL_METADATA_UNVERIFIABLE", message);

/** The one directory of Git's worktree metadata that names the worktree at `cwd`. */
const adminOf = async (deps: GitDeps, root: string, cwd: string) => {
  const common = await gitCommonDir(deps, root);
  const worktrees = path.join(common, "worktrees");
  const link = path.join(cwd, ".git");

  const matches = fs
    .readdirSync(worktrees, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) => {
      try {
        const admin = fs.realpathSync(path.join(worktrees, entry.name));

        const read = (file: string) =>
          fs.readFileSync(path.join(admin, file), "utf-8").trim();

        const target =
          strictlyWithin(worktrees, admin) &&
          samePath(path.resolve(admin, read("commondir")), common)
            ? read("gitdir")
            : "";

        return target !== "" &&
          samePath(path.resolve(admin, target), link) &&
          fs.existsSync(path.join(admin, "HEAD"))
          ? [admin]
          : [];
      } catch {
        return [];
      }
    });

  const [admin] = matches;

  if (matches.length !== 1 || admin === undefined) {
    throw unverifiable("Git worktree control metadata is missing or ambiguous");
  }

  return admin;
};

/** Whether the control link of `dir` names `admin`; false without a link, and a fault for any other link. */
const hasLinkTo = (dir: string, admin: string) => {
  const file = path.join(dir, ".git");
  let link: string;

  try {
    if (!fs.lstatSync(file).isFile()) {
      throw unverifiable("Git worktree control link is not a regular file");
    }

    link = fs.readFileSync(file, "utf-8");
  } catch (error) {
    if (nodeErrorCode(error) === "ENOENT") {
      return false;
    }

    throw error;
  }

  const linked = /^gitdir:\s*(?<cap1>.+?)\s*$/mu.exec(link)?.[1];

  if (
    linked === undefined ||
    linked === "" ||
    !samePath(path.resolve(dir, linked), admin)
  ) {
    throw unverifiable(
      "Git worktree control link does not match registered metadata"
    );
  }

  return true;
};

/** Verifies the control link of a registered worktree and writes a missing one again, so Git reads the worktree and not the repository above it. */
export const repairControlLink = async (
  deps: GitDeps,
  root: string,
  cwd: string
) => {
  const admin = await adminOf(deps, root, cwd);

  if (!hasLinkTo(cwd, admin)) {
    fs.writeFileSync(
      path.join(cwd, ".git"),
      `gitdir: ${toPosixPath(path.relative(cwd, admin))}\n`,
      { flag: "wx" }
    );
  }
};

// SECTION: recovery sibling
export const recoverySibling = (cwd: string) =>
  path.join(path.dirname(cwd), `.${path.basename(cwd)}.cleanup-recovery`);

export const hasPathEntry = (file: string) => {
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

/** The recovery sibling that an interrupted removal of `cwd` left; undefined without one. */
export const strandedSibling = (cwd: string) => {
  const recovery = recoverySibling(cwd);

  try {
    return hasPathEntry(recovery) ? recovery : undefined;
  } catch (error) {
    throw cleanupFault(
      "WORKTREE_RECOVERY_UNVERIFIABLE",
      String(error),
      recovery
    );
  }
};

/** Throws unless `recovery` is the registered worktree of `cwd`, moved to its sibling inside the physical worktree `boundary`. */
export const verifyRecovery = async (
  deps: GitDeps,
  root: string,
  boundary: string,
  registered: readonly string[],
  cwd: string,
  recovery: string
) => {
  const stat = fs.lstatSync(recovery);

  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw cleanupFault(
      "WORKTREE_RECOVERY_UNVERIFIABLE",
      "Cleanup recovery path is not a regular directory"
    );
  }

  if (!within(boundary, fs.realpathSync(path.dirname(recovery)))) {
    throw cleanupFault(
      "WORKTREE_RECOVERY_OUTSIDE_BOUNDARY",
      "Cleanup recovery parent resolves outside the worktree boundary"
    );
  }

  if (!strictlyWithin(boundary, fs.realpathSync(recovery))) {
    throw cleanupFault(
      "WORKTREE_RECOVERY_OUTSIDE_BOUNDARY",
      "Cleanup recovery path resolves outside the worktree boundary"
    );
  }

  if (!isRegistered(registered, cwd)) {
    throw cleanupFault(
      "WORKTREE_RECOVERY_UNREGISTERED",
      "Git no longer registers the worktree for this recovery path"
    );
  }

  if (!hasLinkTo(recovery, await adminOf(deps, root, cwd))) {
    throw unverifiable("Recovery directory has no registered Git control link");
  }

  await headCommit(deps, recovery);
};

/** Moves the worktree to its recovery sibling and back: Windows refuses the move while a process holds a path in it. */
export const probeWorktreeMove = (cwd: string) => {
  const probe = recoverySibling(cwd);

  if (hasPathEntry(probe)) {
    throw cleanupFault(
      "WORKTREE_RECOVERY_PATH_OCCUPIED",
      `A cleanup recovery path already exists: ${probe}`,
      probe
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
      throw cleanupFault(
        "WORKTREE_RESTORE_FAILED",
        `Could not restore worktree path after removal preflight; recovery path: ${
          probe
        }; ${String(restoreError)}`,
        probe
      );
    }

    throw error;
  }
};
