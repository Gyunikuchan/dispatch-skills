import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { nodeErrorCode } from "../../../skills/dispatch/scripts/lib/fs-ext.ts";
import { ToolError } from "../../../skills/dispatch/scripts/lib/tool-error.ts";
import { testedTree } from "../../../skills/dispatch/scripts/toolkit/evidence.ts";
import {
  commitOf,
  git,
  gitOk,
  gitPaths,
  gitRaw,
  headBranch,
  headState,
  isAncestor,
  isIgnored,
  isSparseCheckout,
  listWorktrees,
  refCommit,
} from "../../../skills/dispatch/scripts/toolkit/git.ts";
import type {
  GitDeps,
  GitResult,
} from "../../../skills/dispatch/scripts/toolkit/git.ts";

const SILENT = 4_294_967_295;
const silent: GitResult = { exit: SILENT, stdout: "", stderr: "" };
const ok = (stdout: string): GitResult => ({ exit: 0, stdout, stderr: "" });
const CWD = "/work/tree";

const spawnError = (code: string) =>
  Object.assign(new Error(`spawn git ${code}`), { code });

/** A refusal from Node's spawn itself, before git.exe ran: it carries `syscall`, as Node's own does. */
const refusedSpawn = (code: string) =>
  Object.assign(spawnError(code), { syscall: "spawn git" });

/** Replays `results` in order, the last repeating; an `Error` entry rejects the spawn. */
const scripted = (
  hostOs: NodeJS.Platform,
  results: readonly (GitResult | Error)[]
) => {
  const calls: { argv: string[]; env?: NodeJS.ProcessEnv }[] = [];
  const sleeps: number[] = [];

  const deps: GitDeps = {
    hostOs,
    run: async (argv, options) => {
      calls.push({ argv, ...(options.env && { env: options.env }) });

      const next =
        results[Math.min(calls.length, results.length) - 1] ?? silent;

      if (next instanceof Error) {
        throw next;
      }

      return next;
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  };

  return { deps, calls, sleeps };
};

const fault = async (action: Promise<unknown>) => {
  try {
    await action;
  } catch (error) {
    assert.ok(error instanceof ToolError);
    assert.equal(error.exit, 2);
    assert.equal(error.reason, "fault");

    return error.message;
  }

  return assert.fail("expected a Git fault");
};

const spawnFailure = async (action: Promise<unknown>) => {
  try {
    await action;
  } catch (error) {
    assert.ok(error instanceof Error);
    assert.ok(!(error instanceof ToolError));
    assert.ok(!("exit" in error));
    assert.ok(!("gitExit" in error));

    return error;
  }

  return assert.fail("expected a spawn failure");
};

describe("silent Git exit on Windows", () => {
  test("a silent exit (SILENT or -1) on an idempotent read retries twice within the backoff bound, then faults naming subcommand, cwd and exit", async () => {
    const cases = [
      {
        label: "rev-parse, SILENT",
        exit: SILENT,
        subcommand: "rev-parse",
        run: async (deps: GitDeps) =>
          await gitOk(deps, CWD, ["rev-parse", "HEAD"]),
      },
      {
        label: "log, exit -1",
        exit: -1,
        subcommand: "log",
        run: async (deps: GitDeps) => await gitRaw(deps, CWD, ["log", "-1"]),
      },
      {
        label: "rev-list, SILENT",
        exit: SILENT,
        subcommand: "rev-list",
        run: async (deps: GitDeps) =>
          await gitRaw(deps, CWD, ["rev-list", "HEAD"]),
      },
      {
        label: "worktree list, SILENT",
        exit: SILENT,
        subcommand: "worktree",
        run: async (deps: GitDeps) => await listWorktrees(deps, CWD),
      },
      {
        label: "check-ignore, SILENT",
        exit: SILENT,
        subcommand: "check-ignore",
        run: async (deps: GitDeps) => await isIgnored(deps, CWD, "a.log"),
      },
      {
        label: "config read, SILENT",
        exit: SILENT,
        subcommand: "config",
        run: async (deps: GitDeps) => await isSparseCheckout(deps, CWD),
      },
      {
        label: "ancestry check, SILENT",
        exit: SILENT,
        subcommand: "merge-base",
        run: async (deps: GitDeps) => await isAncestor(deps, CWD, "a", "b"),
      },
      {
        label: "branch read, SILENT",
        exit: SILENT,
        subcommand: "symbolic-ref",
        run: async (deps: GitDeps) => await headBranch(deps, CWD),
      },
    ];

    for (const c of cases) {
      const f = scripted("win32", [{ exit: c.exit, stdout: "", stderr: "" }]);
      const message = await fault(c.run(f.deps));

      assert.equal(f.calls.length, 3, `${c.label}: calls`);
      assert.equal(f.sleeps.length, 2, `${c.label}: sleeps`);
      assert.ok(
        f.sleeps.reduce((a, b) => a + b, 0) <= 250,
        `${c.label}: total backoff within 250 ms`
      );
      assert.match(
        message,
        new RegExp(`git ${c.subcommand} in /work/tree`, "u"),
        c.label
      );
      assert.ok(
        message.includes(`exited ${c.exit}`),
        `${c.label}: names the exit: ${message}`
      );
    }
  });

  test("a read that succeeds on a retry returns that result", async () => {
    const f = scripted("win32", [silent, ok("abc\n")]);

    assert.equal(await gitOk(f.deps, CWD, ["rev-parse", "HEAD"]), "abc");
    assert.equal(f.calls.length, 2);
  });

  test("a write against a temporary index retries, one against the repository index does not", async () => {
    for (const args of [
      ["write-tree"],
      ["update-index", "-z", "--index-info"],
    ]) {
      const temporary = scripted("win32", [silent]);

      const message = await fault(
        gitRaw(temporary.deps, CWD, args, { GIT_INDEX_FILE: "/tmp/x.index" })
      );

      assert.equal(temporary.calls.length, 3, `${args[0]}: temporary index`);
      assert.ok(
        message.includes(`git ${args[0]} in /work/tree`),
        `${args[0]}: temporary index names subcommand and cwd`
      );

      const shared = scripted("win32", [silent]);
      await fault(gitRaw(shared.deps, CWD, args));

      assert.equal(shared.calls.length, 1, `${args[0]}: repository index`);
    }
  });

  test("testedTree retries its temporary-index steps", async () => {
    const results = [silent, ok(""), silent, ok(""), silent, ok("tree1\n")];
    const f = scripted("win32", results);

    assert.equal(await testedTree(f.deps, "/tmp/session-x", CWD), "tree1");
    assert.equal(f.calls.length, 6);
  });

  test("a write faults at once with attribution", async () => {
    for (const [subcommand, args] of [
      ["commit", ["commit", "-m", "x"]],
      ["merge", ["merge", "--no-ff", "topic"]],
      ["worktree", ["worktree", "prune"]],
      ["cherry-pick", ["cherry-pick", "-x", "--keep-redundant-commits", "abc"]],
    ] as const) {
      const f = scripted("win32", [silent]);
      const message = await fault(gitRaw(f.deps, CWD, [...args]));

      assert.equal(f.calls.length, 1);
      assert.match(message, new RegExp(`git ${subcommand} in /work/tree`, "u"));
    }
  });

  test("a failure with stderr or stdout never retries and keeps Git's text first", async () => {
    const withStderr = scripted("win32", [
      { exit: SILENT, stdout: "", stderr: "fatal: bad object\n" },
    ]);

    const message = await fault(gitRaw(withStderr.deps, CWD, ["show", "x"]));

    assert.equal(withStderr.calls.length, 1);
    assert.ok(message.startsWith("fatal: bad object\n"));
    assert.match(message, /git show in \/work\/tree/u);

    const withStdout = scripted("win32", [
      { exit: SILENT, stdout: "partial", stderr: "" },
    ]);

    await fault(gitRaw(withStdout.deps, CWD, ["show", "x"]));

    assert.equal(withStdout.calls.length, 1);
  });

  test("another exit code or a signal kill never retries", async () => {
    for (const result of [
      { exit: 128, stdout: "", stderr: "" },
      { exit: 1, stdout: "", stderr: "", signal: "SIGKILL" },
    ]) {
      const f = scripted("win32", [result]);
      await fault(gitRaw(f.deps, CWD, ["rev-parse", "HEAD"]));

      assert.equal(f.calls.length, 1);
    }
  });
});

describe("Git fault text", () => {
  test("a fault keeps Git's own exit apart from the tool exit class; a signal kill has no Git exit and names the signal", async () => {
    for (const [result, gitExit] of [
      [{ exit: 1, stdout: "", stderr: "fatal: x" }, 1],
      [{ exit: 128, stdout: "", stderr: "" }, 128],
      [{ exit: 1, stdout: "", stderr: "", signal: "SIGTERM" }, undefined],
    ] as const) {
      const f = scripted("linux", [result]);
      let error: unknown;

      try {
        await gitOk(f.deps, CWD, ["rev-parse", "HEAD"]);
      } catch (error_) {
        error = error_;
      }

      assert.ok(error instanceof ToolError, `${result.exit}: ToolError`);
      assert.equal(error.exit, 2, `${result.exit}: tool exit class`);
      assert.ok("gitExit" in error, `${result.exit}: gitExit present`);
      assert.equal(error.gitExit, gitExit, `${result.exit}: Git exit`);

      if ("signal" in result) {
        assert.match(
          error.message,
          /Git exited SIGTERM: git rev-parse in \/work\/tree/u,
          "signal kill names the signal"
        );
      }
    }
  });

  test("a non-Windows host never retries a silent exit or a spawn EPERM", async () => {
    for (const first of [silent, spawnError("EPERM")]) {
      const f = scripted("linux", [first]);
      const label = first instanceof Error ? "spawn EPERM" : "silent exit";
      await (first instanceof Error ? spawnFailure : fault)(
        gitRaw(f.deps, CWD, ["rev-parse", "HEAD"])
      );

      assert.equal(f.calls.length, 1, label);
    }
  });
});

describe("Git spawn failure", () => {
  test("a spawn rejection keeps its Node code, adds no exit and attributes the message", async () => {
    const original = spawnError("EACCES");
    const f = scripted("linux", [original]);

    const error = await spawnFailure(
      git(f.deps, CWD, ["-C", "x", "merge-base", "a", "b"])
    );

    assert.equal(error, original);
    assert.equal(nodeErrorCode(error), "EACCES");
    assert.equal(
      error.message,
      "spawn git EACCES; Git did not start (EACCES): git merge-base in /work/tree"
    );
  });

  test("a Windows read retries a transient spawn EPERM, EAGAIN or EBUSY and succeeds", async () => {
    for (const code of ["EPERM", "EAGAIN", "EBUSY"]) {
      const f = scripted("win32", [spawnError(code), ok("abc\n")]);

      assert.equal(
        await gitOk(f.deps, CWD, ["rev-parse", "HEAD"]),
        "abc",
        code
      );
      assert.equal(f.calls.length, 2, code);
      assert.equal(f.sleeps.length, 1, code);
    }
  });

  test("a persistent spawn EPERM retries twice within the backoff bound then faults", async () => {
    const f = scripted("win32", [spawnError("EPERM")]);

    const { message } = await spawnFailure(
      gitRaw(f.deps, CWD, ["rev-parse", "HEAD"])
    );

    assert.equal(f.calls.length, 3);
    assert.equal(f.sleeps.length, 2);
    assert.ok(f.sleeps.every((ms) => ms > 0));
    assert.ok(f.sleeps.reduce((a, b) => a + b, 0) <= 250);
    assert.match(message, /EPERM/u);
    assert.match(message, /git rev-parse in \/work\/tree/u);
  });

  test("a commit, read-tree or write-tree that meets the index lock retries on every OS, within the backoff bound", async () => {
    const locked: GitResult = {
      exit: 128,
      stdout: "",
      stderr:
        "fatal: Unable to create '/work/tree/.git/index.lock': File exists.",
    };

    for (const hostOs of ["linux", "darwin", "win32"] as const) {
      for (const args of [
        ["commit", "-q", "-F", "-"],
        ["read-tree", "HEAD"],
        ["write-tree"],
      ]) {
        const label = `${hostOs} ${args[0]}`;
        const freed = scripted(hostOs, [locked, ok("")]);
        const passed = await git(freed.deps, CWD, args);

        assert.equal(passed.exit, 0, label);
        assert.equal(freed.calls.length, 2, label);

        const held = scripted(hostOs, [locked]);
        const refused = await git(held.deps, CWD, args);

        assert.deepEqual(refused, locked, label);
        assert.equal(held.calls.length, 3, label);
      }
    }
  });

  test("a commit that fails for another reason, or another command that meets the lock, never retries", async () => {
    const cases = [
      { args: ["commit"], stderr: "hook refused" },
      { args: ["merge", "topic"], stderr: "'.git/index.lock': File exists." },
    ];

    for (const { args, stderr } of cases) {
      const f = scripted("linux", [{ exit: 1, stdout: "", stderr }]);

      await git(f.deps, CWD, args);
      assert.equal(f.calls.length, 1, args[0]);
    }
  });

  test("another spawn code never retries", async () => {
    const f = scripted("win32", [spawnError("ENOENT")]);
    await spawnFailure(gitRaw(f.deps, CWD, ["rev-parse", "HEAD"]));

    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.sleeps, []);
  });

  test("a write retries a spawn-time EPERM, since Git never started", async () => {
    const f = scripted("win32", [refusedSpawn("EPERM"), ok("")]);

    await gitRaw(f.deps, CWD, ["worktree", "add", "--detach", "x", "HEAD"]);

    assert.equal(f.calls.length, 2);
    assert.equal(f.sleeps.length, 1);
  });

  test("a write never retries an EPERM that is not from the spawn", async () => {
    const f = scripted("win32", [spawnError("EPERM")]);
    await spawnFailure(gitRaw(f.deps, CWD, ["commit", "-m", "x"]));

    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.sleeps, []);
  });
});

const optionalLocks = async (args: string[], env?: NodeJS.ProcessEnv) => {
  const f = scripted("linux", [ok("")]);

  await git(f.deps, CWD, args, env);

  return f.calls[0]?.env;
};

test("a read takes no optional lock on any OS, and a write keeps Git's own locks", async () => {
  assert.deepEqual(await optionalLocks(["status"]), {
    GIT_OPTIONAL_LOCKS: "0",
  });
  assert.deepEqual(await optionalLocks(["diff"], { GIT_INDEX_FILE: "x" }), {
    GIT_OPTIONAL_LOCKS: "0",
    GIT_INDEX_FILE: "x",
  });
  assert.equal(await optionalLocks(["commit"]), undefined);
});

describe("Git questions that exit 1 for no", () => {
  const no = { exit: 1, stdout: "", stderr: "" };

  test("exit 1 answers no, and a killed Git faults although it reports exit 1", async () => {
    const answers = scripted("linux", [no]).deps;

    assert.equal(await headBranch(answers, CWD), null);
    assert.equal(await refCommit(answers, CWD, "refs/x"), undefined);
    assert.equal(await isAncestor(answers, CWD, "a", "b"), false);

    const killed = scripted("linux", [{ ...no, signal: "SIGKILL" }]).deps;

    for (const question of [
      headBranch(killed, CWD),
      refCommit(killed, CWD, "refs/x"),
      commitOf(killed, CWD, "topic"),
      isAncestor(killed, CWD, "a", "b"),
    ]) {
      assert.match(await fault(question), /Git exited SIGKILL/u);
    }
  });

  test("a typed name reaches Git behind the option end and means a commit only when Git prints one", async () => {
    const id = "a".repeat(40);

    const cases = [
      { result: ok(`${id}\n`), commit: id },
      { result: no, commit: undefined },
      { label: "HEAD@{99}", result: { ...no, exit: 128 }, commit: undefined },
      { label: "^HEAD", result: ok(`^${id}\n`), commit: undefined },
    ];

    for (const { result, commit, label = "-topic" } of cases) {
      const f = scripted("linux", [result]);

      assert.equal(await commitOf(f.deps, CWD, label), commit, label);
      assert.deepEqual(f.calls[0]?.argv.slice(-2), [
        "--end-of-options",
        `${label}^{commit}`,
      ]);
    }
  });

  test("a commit that Git no longer holds is no ancestor and no descendant, and any other fatal error faults", async () => {
    const fatal = { exit: 128, stdout: "", stderr: "fatal: from merge-base" };
    const known = ok("abc\n");

    assert.equal(
      await isAncestor(
        scripted("linux", [fatal, no, known]).deps,
        CWD,
        "a",
        "b"
      ),
      false
    );
    assert.equal(
      await isAncestor(
        scripted("linux", [fatal, known, no]).deps,
        CWD,
        "a",
        "b"
      ),
      false
    );
    assert.match(
      await fault(
        isAncestor(scripted("linux", [fatal, known]).deps, CWD, "a", "b")
      ),
      /^fatal: from merge-base/u
    );
  });
});

describe("symbolic-ref", () => {
  test("a symbolic-ref that would write or delete the ref never retries", async () => {
    for (const args of [
      ["symbolic-ref", "HEAD", "refs/heads/x"],
      ["symbolic-ref", "-d", "HEAD"],
      ["symbolic-ref", "--delete", "--quiet", "HEAD"],
    ]) {
      const f = scripted("win32", [silent]);
      await fault(gitRaw(f.deps, CWD, args));

      assert.equal(f.calls.length, 1, args.join(" "));
    }
  });
});

describe("headState", () => {
  test("reads HEAD and the branch in one call, or a null branch for a detached HEAD", async () => {
    const f = scripted("linux", [ok("abc\nheads/main\n")]);

    assert.deepEqual(await headState(f.deps, CWD), {
      head: "abc",
      branch: "heads/main",
    });
    assert.deepEqual(
      await headState(scripted("linux", [ok("abc\nHEAD\n")]).deps, CWD),
      { head: "abc", branch: null }
    );
  });

  test("a branch that Git cannot shorten falls back to symbolic-ref", async () => {
    const f = scripted("linux", [ok("abc\n"), ok("heads/HEAD\n")]);

    assert.deepEqual(await headState(f.deps, CWD), {
      head: "abc",
      branch: "heads/HEAD",
    });
  });

  test("an unborn HEAD faults instead of reading as detached", async () => {
    const message = await fault(
      headState(
        scripted("linux", [
          { exit: 128, stdout: "HEAD\n", stderr: "fatal: ambiguous argument" },
        ]).deps,
        CWD
      )
    );

    assert.match(message, /git rev-parse in \/work\/tree/u);
  });
});

test("gitPaths preserves leading whitespace on NUL-delimited filenames", async () => {
  const inputs: (string | undefined)[] = [];

  const deps: Parameters<typeof gitPaths>[0] = {
    run: (_argv, { stdin }) => {
      inputs.push(stdin);

      return Promise.resolve({
        exit: 0,
        stdout: " foo.ts\0src/two.ts\0",
        stderr: "",
      });
    },
  };

  const paths = await gitPaths(deps, ".", [
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
  ]);

  assert.deepEqual(paths, [" foo.ts", "src/two.ts"]);
  assert.equal(
    await gitRaw(
      deps,
      ".",
      ["update-index", "-z", "--index-info"],
      undefined,
      "payload\0"
    ),
    " foo.ts\0src/two.ts\0"
  );
  assert.deepEqual(inputs, [undefined, "payload\0"]);
  assert.equal(
    await gitOk(deps, ".", ["diff", "--name-only", "-z"]),
    "foo.ts\0src/two.ts\0"
  );
});
