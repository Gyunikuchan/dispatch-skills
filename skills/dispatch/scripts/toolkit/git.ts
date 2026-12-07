import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { nodeErrorCode } from "../lib/fs-ext.ts";
import { sha256 } from "../lib/integrity.ts";
import { hostOsOf } from "../lib/platform.ts";
import { ToolError } from "./output.ts";

export interface GitResult {
  exit: number;
  stdout: string;
  stderr: string;
  /** The signal that killed the child; a normal exit leaves it unset. */
  signal?: string;
}

export interface GitDeps {
  run: (
    argv: string[],
    options: { cwd: string; env?: NodeJS.ProcessEnv; stdin?: string }
  ) => Promise<GitResult>;
  /** Defaults to the running OS; tests set it to reach the Windows retry. */
  hostOs?: NodeJS.Platform;
  /** Waits between retries; defaults to a timer so callers without it compile unchanged, tests inject it. */
  sleep?: (ms: number) => Promise<void>;
}

// SECTION: Fault text and retry
// NOTE: under suite load on Windows, git.exe sometimes exits -1 (4294967295) with no output; the same read then succeeds.
const SILENT_EXITS = new Set([-1, 4_294_967_295]);

// NOTE: a spawn can also fail with a transient code while another process holds git.exe or its files.
const TRANSIENT_SPAWN_CODES = new Set(["EPERM", "EAGAIN", "EBUSY"]);

// One wait per retry; the sum stays within 250 ms.
const RETRY_BACKOFF_MS = [50, 100] as const;

const IDEMPOTENT_READS = new Set([
  "rev-parse",
  "diff",
  "ls-files",
  "cat-file",
  "merge-base",
  "show",
  "log",
  "rev-list",
  "diff-tree",
  "patch-id",
  "for-each-ref",
  "status",
]);

// Idempotent only against a temporary index, never the repository index.
const TEMPORARY_INDEX_READS = new Set(["read-tree", "add", "write-tree"]);

// The first argument that is no option; `-c` and `-C` take a value.
const subcommandOf = (args: string[]) => {
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at] ?? "";

    if (arg === "-c" || arg === "-C") {
      at += 1;
    } else if (!arg.startsWith("-")) {
      return arg;
    }
  }

  return args[0] ?? "";
};

const isIdempotentRead = (args: string[], env?: NodeJS.ProcessEnv) => {
  const subcommand = subcommandOf(args);

  return (
    IDEMPOTENT_READS.has(subcommand) ||
    (TEMPORARY_INDEX_READS.has(subcommand) && Boolean(env?.["GIT_INDEX_FILE"]))
  );
};

const isSilentExit = (result: GitResult) =>
  SILENT_EXITS.has(result.exit) &&
  !result.stdout &&
  !result.stderr &&
  result.signal === undefined;

/** The fault for a failed Git call: Git's own text first, then the subcommand, cwd and exit code or signal. */
export const gitFault = (args: string[], cwd: string, result: GitResult) => {
  const detail = (result.stderr || result.stdout).trimEnd();
  const how = result.signal ?? result.exit;
  const where = `Git exited ${how}: git ${subcommandOf(args)} in ${cwd}`;

  return new ToolError(
    2,
    "fault",
    detail
      ? `${detail}
${where}`
      : where
  );
};

const spawnFault = (args: string[], cwd: string, error: unknown) => {
  const code = nodeErrorCode(error);
  const reason = error instanceof Error ? error.message : String(error);
  const message = `${reason}; Git did not start (${code ?? "no code"}): git ${subcommandOf(args)} in ${cwd}`;

  // NOTE: keep the original Error (its Node `code`) and add no `exit`; callers such as worktree cleanup map `exit` to `GIT_EXIT_<n>`, which a spawn failure must not claim.
  if (error instanceof Error) {
    error.message = message;

    return error;
  }

  return new Error(message);
};

export const git = async (
  deps: GitDeps,
  cwd: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
  stdin?: string
) => {
  const maxRetries =
    hostOsOf(deps) === "win32" && isIdempotentRead(args, env)
      ? RETRY_BACKOFF_MS.length
      : 0;

  const wait = deps.sleep ?? delay;

  for (let retried = 0; ; retried += 1) {
    const canRetry = retried < maxRetries;
    let result: GitResult | undefined;

    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each retry follows the previous failure.
      result = await deps.run(["git", ...args], {
        cwd,
        ...(env && { env }),
        ...(stdin !== undefined && { stdin }),
      });
    } catch (error) {
      if (
        !canRetry ||
        !TRANSIENT_SPAWN_CODES.has(String(nodeErrorCode(error)))
      ) {
        throw spawnFault(args, cwd, error);
      }
    }

    if (result && !(canRetry && isSilentExit(result))) {
      return result;
    }

    // oxlint-disable-next-line eslint/no-await-in-loop -- bounded backoff between sequential retries.
    await wait(RETRY_BACKOFF_MS[retried] ?? 0);
  }
};

export const gitRaw = async (
  deps: GitDeps,
  cwd: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
  stdin?: string
) => {
  const result = await git(deps, cwd, args, env, stdin);

  if (result.exit !== 0) {
    throw gitFault(args, cwd, result);
  }

  return result.stdout;
};

export const gitOk = async (
  deps: GitDeps,
  cwd: string,
  args: string[],
  env?: NodeJS.ProcessEnv
) => {
  const raw = await gitRaw(deps, cwd, args, env);

  return raw.trim();
};

/** Whether `ancestor` is reachable from `descendant`; Git exits 1 for no and above 1 for a fault. */
export const isAncestor = async (
  deps: GitDeps,
  root: string,
  ancestor: string,
  descendant: string
) => {
  const args = ["merge-base", "--is-ancestor", ancestor, descendant];
  const out = await git(deps, root, args, { GIT_OPTIONAL_LOCKS: "0" });

  if (out.exit > 1) {
    throw gitFault(args, root, out);
  }

  return out.exit === 0;
};

// NOTE: a 16-hex prefix separates the conflict sets of one attempt.
export const pathsDigest = (paths: readonly string[]) =>
  sha256(JSON.stringify(paths.toSorted())).slice(0, 16);

export const headTree = async (deps: GitDeps, cwd: string) =>
  await gitOk(deps, cwd, ["rev-parse", "HEAD^{tree}"]);

export const splitPaths = (text: string) => text.split("\0").filter(Boolean);

export const gitPaths = async (
  deps: GitDeps,
  cwd: string,
  args: string[],
  env?: NodeJS.ProcessEnv
) => splitPaths(await gitRaw(deps, cwd, args, env));

export const testedTree = async (
  deps: GitDeps,
  session: string,
  cwd: string
) => {
  const directory = path.join(session, ".state/tmp");
  fs.mkdirSync(directory, { recursive: true });
  const index = path.join(directory, `${randomUUID()}.index`);
  const env = { GIT_INDEX_FILE: index };

  try {
    await gitOk(deps, cwd, ["read-tree", "HEAD"], env);
    await gitOk(deps, cwd, ["add", "-A"], env);

    return await gitOk(deps, cwd, ["write-tree"], env);
  } finally {
    fs.rmSync(index, { force: true });
    fs.rmSync(`${index}.lock`, { force: true });
  }
};

export const changedPaths = async (
  deps: GitDeps,
  cwd: string,
  base: string
) => {
  const tracked = await gitPaths(deps, cwd, [
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
    base,
    "--",
  ]);

  const untracked = await gitPaths(deps, cwd, [
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
  ]);

  return [...new Set([...tracked, ...untracked])];
};
