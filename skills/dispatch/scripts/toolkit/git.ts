import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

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
}

// SECTION: Fault text and retry
// NOTE: under suite load on Windows, git.exe sometimes exits -1 (4294967295) with no output; the same read then succeeds.
const SILENT_EXITS = new Set([-1, 4_294_967_295]);
const MAX_RETRIES = 2;

const IDEMPOTENT_READS = new Set([
  "rev-parse",
  "diff",
  "ls-files",
  "cat-file",
  "merge-base",
  "show",
  "log",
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

export const git = async (
  deps: GitDeps,
  cwd: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
  stdin?: string
) => {
  const attempt = async (retries: number): Promise<GitResult> => {
    const result = await deps.run(["git", ...args], {
      cwd,
      ...(env && { env }),
      ...(stdin !== undefined && { stdin }),
    });

    return retries > 0 && isSilentExit(result)
      ? await attempt(retries - 1)
      : result;
  };

  const mayRetry = hostOsOf(deps) === "win32" && isIdempotentRead(args, env);

  return await attempt(mayRetry ? MAX_RETRIES : 0);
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
