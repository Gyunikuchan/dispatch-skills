import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import {
  errorMessage,
  isSharingRefusal,
  nodeErrorCode,
} from "../lib/fs-ext.ts";
import { sha256 } from "../lib/hash.ts";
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
    options: {
      cwd: string;
      env?: NodeJS.ProcessEnv;
      stdin?: string;
    }
  ) => Promise<GitResult>;
  /** Defaults to the running OS; tests set it to reach the Windows retry. */
  hostOs?: NodeJS.Platform;
  /** Waits between retries; defaults to a timer. */
  sleep?: (ms: number) => Promise<void>;
}

// SECTION: Fault text and retry
// NOTE: under suite load on Windows, git.exe sometimes exits -1 (4294967295) with no output; the same read then succeeds.
const SILENT_EXITS = new Set([-1, 4_294_967_295]);

const RETRY_BACKOFF_MS = [50, 100] as const;

const IDEMPOTENT_READS = new Set([
  "rev-parse",
  "diff",
  "ls-files",
  "ls-tree",
  "cat-file",
  "merge-base",
  "show",
  "log",
  "rev-list",
  "diff-tree",
  "diff-files",
  "patch-id",
  "for-each-ref",
  "status",
  "check-ignore",
  "--version",
]);

// Idempotent only against a temporary index, never the repository index.
const TEMPORARY_INDEX_READS = new Set([
  "read-tree",
  "add",
  "write-tree",
  "update-index",
]);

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

// Whether a subcommand that can also write is in its read form.
const isReadForm = (args: string[]) => {
  const [subcommand = "", first, ...more] = args.filter(
    (arg) => !arg.startsWith("-")
  );

  switch (subcommand) {
    case "worktree": {
      return first === "list";
    }

    // A second operand would write the value.
    case "config": {
      return args.includes("--bool") && more.length === 0;
    }

    // A second operand or `-d`/`--delete` would write the ref.
    case "symbolic-ref": {
      return (
        first !== undefined &&
        more.length === 0 &&
        !args.some((arg) => arg === "-d" || arg === "--delete")
      );
    }

    default: {
      return false;
    }
  }
};

const isIdempotentRead = (args: string[], env?: NodeJS.ProcessEnv) => {
  const subcommand = subcommandOf(args);

  return (
    IDEMPOTENT_READS.has(subcommand) ||
    isReadForm(args) ||
    (TEMPORARY_INDEX_READS.has(subcommand) && Boolean(env?.["GIT_INDEX_FILE"]))
  );
};

// A spawn-time refusal means git.exe never ran, so any command may retry it; a later stdin error may follow a started Git.
const isSpawnRefusal = (error: unknown) =>
  error instanceof Error &&
  "syscall" in error &&
  typeof error.syscall === "string" &&
  error.syscall.startsWith("spawn");

const isSilentExit = (result: GitResult) =>
  SILENT_EXITS.has(result.exit) &&
  !result.stdout &&
  !result.stderr &&
  result.signal === undefined;

// Git takes the index lock before any of these commands changes anything, so a refused one is safe to rerun.
const isIndexLocked = (args: string[], result: GitResult) =>
  result.exit !== 0 &&
  ["commit", "read-tree", "write-tree"].includes(subcommandOf(args)) &&
  result.stderr.includes("index.lock");

/** The fault for a failed Git call: Git's own text first, then the subcommand, cwd and exit code or signal. `exit` is the tool's exit class (always 2); `gitExit` is Git's own exit code, `undefined` when a signal ended Git. */
export const gitFault = (args: string[], cwd: string, result: GitResult) => {
  const detail = (result.stderr || result.stdout).trimEnd();
  const how = result.signal ?? result.exit;
  const where = `Git exited ${how}: git ${subcommandOf(args)} in ${cwd}`;

  return Object.assign(
    new ToolError(
      "fault",
      detail
        ? `${detail}
${where}`
        : where
    ),
    { gitExit: result.signal === undefined ? result.exit : undefined }
  );
};

const spawnFault = (args: string[], cwd: string, error: unknown) => {
  const code = nodeErrorCode(error);
  const reason = errorMessage(error);
  const message = `${reason}; Git did not start (${code ?? "no code"}): git ${subcommandOf(args)} in ${cwd}`;

  // NOTE: keep the original Error (its Node `code`) and add no `gitExit`; worktree cleanup maps `gitExit` to `GIT_EXIT_<n>`, which a spawn failure must not claim.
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
  const windows = hostOsOf(deps) === "win32";
  const read = windows && isIdempotentRead(args, env);
  const wait = deps.sleep ?? delay;

  for (let retried = 0; ; retried += 1) {
    const retriesLeft = retried < RETRY_BACKOFF_MS.length;
    const canRetry = windows && retriesLeft;
    let result: GitResult | undefined;

    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each retry follows the previous failure.
      result = await deps.run(["git", ...args], {
        cwd,
        ...(env && { env }),
        ...(stdin !== undefined && { stdin }),
      });
    } catch (error) {
      // NOTE: a spawn can also fail with EAGAIN while another process holds git.exe or its files.
      if (
        !canRetry ||
        !isSharingRefusal(error, hostOsOf(deps), ["EAGAIN"]) ||
        !(read || isSpawnRefusal(error))
      ) {
        throw spawnFault(args, cwd, error);
      }
    }

    if (
      result &&
      !(canRetry && read && isSilentExit(result)) &&
      !(retriesLeft && isIndexLocked(args, result))
    ) {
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

/** A Git env that takes no optional lock, so a read never contends with another process's index lock; `env` entries are kept. */
export const readOnlyEnv = (env?: NodeJS.ProcessEnv) => ({
  GIT_OPTIONAL_LOCKS: "0",
  ...env,
});

// NOTE: a killed Git also reports exit 1, so only an exit without a signal is an answer.
const answersNo = (out: GitResult) =>
  out.exit === 1 && out.signal === undefined;

/** The answer to a Git question that exits 1 for no, which reads as undefined; any other failure is a fault. */
const gitAnswer = async (deps: GitDeps, cwd: string, args: string[]) => {
  const out = await git(deps, cwd, args, readOnlyEnv());

  if (out.exit !== 0 && !answersNo(out)) {
    throw gitFault(args, cwd, out);
  }

  return out.exit === 0 ? out.stdout.trim() : undefined;
};

/** The short branch name HEAD points at, or null for a detached HEAD. */
export const headBranch = async (deps: GitDeps, root: string) =>
  (await gitAnswer(deps, root, [
    "symbolic-ref",
    "--quiet",
    "--short",
    "HEAD",
  ])) ?? null;

/** HEAD and the `headBranch` name in one Git call; `--abbrev-ref=loose` shortens as `symbolic-ref --short` does and prints `HEAD` only for a detached HEAD. */
export const headState = async (deps: GitDeps, root: string) => {
  const out = await gitOk(
    deps,
    root,
    ["rev-parse", "HEAD", "--abbrev-ref=loose", "HEAD"],
    readOnlyEnv()
  );

  const [head = "", abbrev] = out.split(/\r?\n/u);

  // NOTE: Git prints no name, with exit 0, for a branch it cannot shorten without ambiguity (`refs/heads/HEAD`).
  if (abbrev === undefined) {
    return { head, branch: await headBranch(deps, root) };
  }

  return { head, branch: abbrev === "HEAD" ? null : abbrev };
};

/** The real path of the repository's common Git directory. */
export const gitCommonDir = async (deps: GitDeps, root: string) =>
  fs.realpathSync(
    path.resolve(
      root,
      await gitOk(deps, root, [
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
      ])
    )
  );

/** The registered worktrees: each resolved path and, unless detached, its `refs/heads/<name>` branch. */
export const listWorktrees = async (deps: GitDeps, root: string) => {
  const porcelain = await gitOk(deps, root, [
    "worktree",
    "list",
    "--porcelain",
  ]);

  return porcelain.split(/\r?\n\r?\n/u).flatMap((block) => {
    const lines = block.split(/\r?\n/u);
    const where = lines.find((l) => l.startsWith("worktree "))?.slice(9);
    const branch = lines.find((l) => l.startsWith("branch "))?.slice(7);

    return where === undefined || where === ""
      ? []
      : [{ path: path.resolve(where), branch }];
  });
};

/** Runs `fn` against a fresh temporary index at `file`; the index and its lock never outlive the call. */
export const withTempIndex = async <T>(
  file: string,
  fn: (env: { GIT_INDEX_FILE: string }) => Promise<T>
) => {
  const remove = () => {
    for (const f of [file, `${file}.lock`]) {
      fs.rmSync(f, { force: true });
    }
  };

  fs.mkdirSync(path.dirname(file), { recursive: true });
  remove();

  try {
    return await fn({ GIT_INDEX_FILE: file });
  } finally {
    remove();
  }
};

// NOTE: a 16-hex prefix separates the conflict sets of one attempt.
export const pathsDigest = (paths: readonly string[]) =>
  sha256(JSON.stringify(paths.toSorted())).slice(0, 16);

// SECTION: Named reads
// Each takes no optional lock, reports a rename as its two paths, and reads raw NUL-separated paths, so no caller has to know those rules.

export const splitPaths = (text: string) => text.split("\0").filter(Boolean);

export const gitPaths = async (
  deps: GitDeps,
  cwd: string,
  args: string[],
  env?: NodeJS.ProcessEnv
) => splitPaths(await gitRaw(deps, cwd, args, env));

export const headCommit = async (deps: GitDeps, cwd: string) =>
  await gitOk(deps, cwd, ["rev-parse", "HEAD"], readOnlyEnv());

/** The commit that `ref` names; undefined for a missing ref. */
export const refCommit = async (deps: GitDeps, cwd: string, ref: string) =>
  await gitAnswer(deps, cwd, ["rev-parse", "--verify", "--quiet", ref]);

/** Whether Git ignores the repository path `file`. */
export const isIgnored = async (deps: GitDeps, root: string, file: string) =>
  (await gitAnswer(deps, root, ["check-ignore", "-q", "--", file])) !==
  undefined;

/** Whether `ancestor` is reachable from `descendant`; no history joins a commit that Git no longer holds, such as a pruned one. */
export const isAncestor = async (
  deps: GitDeps,
  root: string,
  ancestor: string,
  descendant: string
) => {
  const args = ["merge-base", "--is-ancestor", ancestor, descendant];
  const out = await git(deps, root, args, readOnlyEnv());

  if (out.exit === 0 || answersNo(out)) {
    return out.exit === 0;
  }

  // NOTE: Git exits 128 for a missing commit and for its other fatal errors alike.
  if (out.exit === 128) {
    const commits = await Promise.all(
      [ancestor, descendant].map(
        async (commit) => await refCommit(deps, root, `${commit}^{commit}`)
      )
    );

    if (commits.includes(undefined)) {
      return false;
    }
  }

  throw gitFault(args, root, out);
};

export const isSparseCheckout = async (deps: GitDeps, cwd: string) =>
  (await gitAnswer(deps, cwd, ["config", "--bool", "core.sparseCheckout"])) ===
  "true";

export const treeOf = async (deps: GitDeps, cwd: string, revision = "HEAD") =>
  await gitOk(deps, cwd, ["rev-parse", `${revision}^{tree}`], readOnlyEnv());

export const headMessage = async (deps: GitDeps, cwd: string) =>
  await gitOk(deps, cwd, ["log", "-1", "--format=%B"], readOnlyEnv());

export const parentsOf = async (deps: GitDeps, cwd: string, commit: string) => {
  const line = await gitOk(
    deps,
    cwd,
    ["rev-list", "--parents", "-n", "1", commit],
    readOnlyEnv()
  );

  return line.split(" ").slice(1);
};

export const commitPaths = async (deps: GitDeps, cwd: string, commit: string) =>
  await gitPaths(
    deps,
    cwd,
    [
      "diff-tree",
      "--no-commit-id",
      "--name-only",
      "--no-renames",
      "-r",
      "-z",
      commit,
    ],
    readOnlyEnv()
  );

interface DiffRange {
  /** Absent: the index, or HEAD with `cached`. */
  from?: string;
  /** Absent: the working tree, or the index with `cached`. */
  to?: string;
  cached?: true;
  /** Git's `--diff-filter` letters. */
  filter?: string;
  paths?: readonly string[];
}

export const diffPaths = async (
  deps: GitDeps,
  cwd: string,
  { from, to, cached, filter, paths = [] }: DiffRange = {}
) =>
  await gitPaths(
    deps,
    cwd,
    [
      "diff",
      ...(cached ? ["--cached"] : []),
      "--name-only",
      ...(filter === undefined ? [] : [`--diff-filter=${filter}`]),
      "--no-renames",
      "-z",
      ...[from, to].filter((revision) => revision !== undefined),
      "--",
      ...paths,
    ],
    readOnlyEnv()
  );

export const unmergedPaths = async (deps: GitDeps, cwd: string) =>
  await diffPaths(deps, cwd, { filter: "U" });

/** Whether the checkout holds no staged, unstaged or untracked change. */
export const isClean = async (deps: GitDeps, cwd: string) => {
  const status = await gitOk(
    deps,
    cwd,
    ["status", "--porcelain", "--untracked-files=all"],
    readOnlyEnv()
  );

  return status === "";
};

export const changedPaths = async (
  deps: GitDeps,
  cwd: string,
  base: string
) => {
  const tracked = await diffPaths(deps, cwd, { from: base });

  const untracked = await gitPaths(deps, cwd, [
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
  ]);

  return [...new Set([...tracked, ...untracked])];
};

/** The flags of a diff whose content a reviewer reads: they keep the user's Git config out of the text. */
export const CONTENT_DIFF_FLAGS = [
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--no-renames",
] as const;

/** `git diff --no-index` of two files; a Git failure comes back as a result, and each caller owns its policy. */
export const inputDiff = async (
  deps: GitDeps,
  cwd: string,
  before: string,
  after: string
) => {
  try {
    const result = await git(deps, cwd, [
      "diff",
      "--no-index",
      "--no-color",
      "--no-ext-diff",
      "--",
      before,
      after,
    ]);

    if (result.exit === 0) {
      return { ok: true, changed: false, stdout: "" } as const;
    }

    // --no-index also exits 1 on an unreadable path, so exit 1 needs output.
    return result.exit === 1 && result.stdout
      ? ({ ok: true, changed: true, stdout: result.stdout } as const)
      : ({
          ok: false,
          reason: result.stderr || `git diff exited ${result.exit}`,
        } as const);
  } catch (error) {
    return {
      ok: false,
      reason: errorMessage(error),
    } as const;
  }
};

/** Paths Git lists, tracked or untracked and not ignored: the set a citation or a search may reach. */
export const listFiles = async (deps: GitDeps, root: string) =>
  await gitPaths(deps, root, [
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
  ]);
