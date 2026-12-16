import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { nodeErrorCode } from "../../../skills/dispatch/scripts/lib/fs-ext.ts";
import {
  git,
  gitOk,
  gitRaw,
  headBranch,
  headState,
  isAncestor,
  testedTree,
} from "../../../skills/dispatch/scripts/toolkit/git.ts";
import type {
  GitDeps,
  GitResult,
} from "../../../skills/dispatch/scripts/toolkit/git.ts";
import { ToolError } from "../../../skills/dispatch/scripts/toolkit/output.ts";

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
    // oxlint-disable-next-line eslint/require-await -- GitDeps requires a Promise return from synchronous logic
    run: async (argv, options) => {
      calls.push({ argv, ...(options.env && { env: options.env }) });

      const next =
        results[Math.min(calls.length, results.length) - 1] ?? silent;

      if (next instanceof Error) {
        throw next;
      }

      return next;
    },
    // oxlint-disable-next-line eslint/require-await -- GitDeps requires a Promise return from synchronous logic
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

/** A spawn rejection rethrows the original error: no `ToolError`, no `exit`. */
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
  test("an idempotent read retries twice then faults naming subcommand, cwd and exit", async () => {
    const f = scripted("win32", [silent]);
    const message = await fault(gitOk(f.deps, CWD, ["rev-parse", "HEAD"]));

    assert.equal(f.calls.length, 3);
    assert.match(message, /git rev-parse in \/work\/tree/u);
    assert.match(message, new RegExp(String(SILENT), "u"));
  });

  test("a read that succeeds on a retry returns that result", async () => {
    const f = scripted("win32", [silent, ok("abc\n")]);

    assert.equal(await gitOk(f.deps, CWD, ["rev-parse", "HEAD"]), "abc");
    assert.equal(f.calls.length, 2);
  });

  test("exit -1 counts as the silent exit", async () => {
    const f = scripted("win32", [{ exit: -1, stdout: "", stderr: "" }]);
    await fault(gitRaw(f.deps, CWD, ["log", "-1"]));

    assert.equal(f.calls.length, 3);
  });

  for (const args of [["write-tree"], ["update-index", "-z", "--index-info"]]) {
    test(`${args[0]} against a temporary index retries, one against the repository index does not`, async () => {
      const temporary = scripted("win32", [silent]);

      const message = await fault(
        gitRaw(temporary.deps, CWD, args, { GIT_INDEX_FILE: "/tmp/x.index" })
      );

      assert.equal(temporary.calls.length, 3);
      assert.ok(message.includes(`git ${args[0]} in /work/tree`));

      const shared = scripted("win32", [silent]);
      await fault(gitRaw(shared.deps, CWD, args));

      assert.equal(shared.calls.length, 1);
    });
  }

  test("testedTree retries its temporary-index steps", async () => {
    const results = [silent, ok(""), silent, ok(""), silent, ok("tree1\n")];
    const f = scripted("win32", results);

    assert.equal(await testedTree(f.deps, "/tmp/session-x", CWD), "tree1");
    assert.equal(f.calls.length, 6);
  });

  test("an ancestry check retries and faults with attribution", async () => {
    const f = scripted("win32", [silent]);
    const message = await fault(isAncestor(f.deps, CWD, "a", "b"));

    assert.equal(f.calls.length, 3);
    assert.match(message, /git merge-base in \/work\/tree/u);
  });

  test("a write faults at once with attribution", async () => {
    for (const [subcommand, args] of [
      ["commit", ["commit", "-m", "x"]],
      ["merge", ["merge", "--no-ff", "topic"]],
      ["cherry-pick", ["-c", "core.editor=true", "cherry-pick", "--continue"]],
    ] as const) {
      const f = scripted("win32", [silent]);
      // oxlint-disable-next-line eslint/no-await-in-loop -- each case needs its own call count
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
      // oxlint-disable-next-line eslint/no-await-in-loop -- each case needs its own call count
      await fault(gitRaw(f.deps, CWD, ["rev-parse", "HEAD"]));

      assert.equal(f.calls.length, 1);
    }
  });
});

describe("Git fault text", () => {
  test("a signal kill names the signal", async () => {
    const f = scripted("linux", [
      { exit: 1, stdout: "", stderr: "", signal: "SIGTERM" },
    ]);

    const message = await fault(gitRaw(f.deps, CWD, ["status"]));

    assert.match(message, /Git exited SIGTERM: git status in /u);
  });

  test("a fault keeps Git's own exit apart from the tool exit class; a signal kill has no Git exit", async () => {
    for (const [result, gitExit] of [
      [{ exit: 1, stdout: "", stderr: "fatal: x" }, 1],
      [{ exit: 128, stdout: "", stderr: "" }, 128],
      [{ exit: 1, stdout: "", stderr: "", signal: "SIGTERM" }, undefined],
    ] as const) {
      const f = scripted("linux", [result]);
      let error: unknown;

      try {
        // oxlint-disable-next-line eslint/no-await-in-loop -- each case needs its own fake
        await gitOk(f.deps, CWD, ["rev-parse", "HEAD"]);
      } catch (error_) {
        error = error_;
      }

      assert.ok(error instanceof ToolError);
      assert.equal(error.exit, 2);
      assert.ok("gitExit" in error);
      assert.equal(error.gitExit, gitExit);
    }
  });

  test("a non-Windows host never retries", async () => {
    const f = scripted("linux", [silent]);
    await fault(gitRaw(f.deps, CWD, ["rev-parse", "HEAD"]));

    assert.equal(f.calls.length, 1);
  });

  test("a successful call passes through unchanged", async () => {
    const f = scripted("win32", [ok("x")]);

    assert.deepEqual(await git(f.deps, CWD, ["rev-parse", "HEAD"]), ok("x"));
    assert.equal(f.calls.length, 1);
  });
});

describe("Git spawn failure", () => {
  test("a spawn rejection names subcommand, cwd and error code", async () => {
    const f = scripted("linux", [spawnError("ENOENT")]);

    const { message } = await spawnFailure(
      gitRaw(f.deps, CWD, ["-C", "x", "status"])
    );

    assert.equal(f.calls.length, 1);
    assert.match(message, /ENOENT/u);
    assert.match(message, /git status in \/work\/tree/u);
  });

  test("a spawn rejection through git() carries attribution rather than rejecting raw", async () => {
    const f = scripted("linux", [spawnError("EACCES")]);

    const { message } = await spawnFailure(
      git(f.deps, CWD, ["merge-base", "a", "b"])
    );

    assert.match(message, /EACCES/u);
    assert.match(message, /git merge-base in \/work\/tree/u);
  });

  test("a spawn rejection keeps its Node code, adds no exit and attributes the message", async () => {
    const original = spawnError("EACCES");
    const f = scripted("linux", [original]);
    const error = await spawnFailure(gitRaw(f.deps, CWD, ["status"]));

    assert.equal(error, original);
    assert.equal(nodeErrorCode(error), "EACCES");
    assert.equal(
      error.message,
      "spawn git EACCES; Git did not start (EACCES): git status in /work/tree"
    );
  });

  test("a rejection that is no Error becomes a plain Error with attribution and no exit", async () => {
    const deps: GitDeps = {
      hostOs: "linux",
      // oxlint-disable-next-line eslint/prefer-promise-reject-errors, typescript/promise-function-async -- the case is a non-Error rejection
      run: () => Promise.reject("boom"),
    };

    const error = await spawnFailure(gitRaw(deps, CWD, ["status"]));

    assert.equal(
      error.message,
      "boom; Git did not start (no code): git status in /work/tree"
    );
  });

  test("a rejection without a code still names the subcommand and cwd", async () => {
    const f = scripted("linux", [new Error("boom")]);

    const { message } = await spawnFailure(gitRaw(f.deps, CWD, ["status"]));

    assert.match(message, /boom/u);
    assert.match(message, /git status in \/work\/tree/u);
  });

  for (const code of ["EPERM", "EAGAIN", "EBUSY"]) {
    test(`a Windows read retries a spawn ${code} and succeeds`, async () => {
      const f = scripted("win32", [spawnError(code), ok("abc\n")]);

      assert.equal(await gitOk(f.deps, CWD, ["rev-parse", "HEAD"]), "abc");
      assert.equal(f.calls.length, 2);
      assert.equal(f.sleeps.length, 1);
    });
  }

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

  test("another spawn code never retries", async () => {
    const f = scripted("win32", [spawnError("ENOENT")]);
    await spawnFailure(gitRaw(f.deps, CWD, ["rev-parse", "HEAD"]));

    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.sleeps, []);
  });

  test("a non-Windows host never retries a spawn EPERM", async () => {
    const f = scripted("linux", [spawnError("EPERM")]);
    await spawnFailure(gitRaw(f.deps, CWD, ["rev-parse", "HEAD"]));

    assert.equal(f.calls.length, 1);
  });

  test("a write retries a spawn-time EPERM, since Git never started", async () => {
    const f = scripted("win32", [refusedSpawn("EPERM"), ok("")]);

    await gitRaw(f.deps, CWD, ["worktree", "add", "--detach", "x", "HEAD"]);

    assert.equal(f.calls.length, 2);
    assert.equal(f.sleeps.length, 1);
  });

  test("a write never retries a silent exit or an EPERM that is not from the spawn", async () => {
    for (const first of [spawnError("EPERM"), silent]) {
      const f = scripted("win32", [first]);
      // oxlint-disable-next-line eslint/no-await-in-loop -- each case needs its own call count
      await (first instanceof Error ? spawnFailure : fault)(
        gitRaw(f.deps, CWD, ["commit", "-m", "x"])
      );

      assert.equal(f.calls.length, 1);
      assert.deepEqual(f.sleeps, []);
    }
  });
});

describe("Git idempotent reads added for contention", () => {
  for (const args of [
    ["rev-list", "--count", "HEAD"],
    ["ls-tree", "-r", "--name-only", "-z", "HEAD"],
    ["diff-tree", "--no-commit-id", "-r", "HEAD"],
    ["patch-id", "--stable"],
    ["diff-files", "--quiet"],
    ["symbolic-ref", "--quiet", "--short", "HEAD"],
  ]) {
    test(`${args[0]} retries a silent exit and a spawn EPERM with backoff`, async () => {
      const silentRead = scripted("win32", [silent, ok("x\n")]);

      assert.equal(await gitOk(silentRead.deps, CWD, args), "x");
      assert.equal(silentRead.calls.length, 2);
      assert.equal(silentRead.sleeps.length, 1);

      const spawnRead = scripted("win32", [spawnError("EPERM"), ok("x\n")]);

      assert.equal(await gitOk(spawnRead.deps, CWD, args), "x");
      assert.equal(spawnRead.calls.length, 2);
    });
  }

  test("a silent exit retries with total backoff within the bound", async () => {
    const f = scripted("win32", [silent]);
    await fault(gitRaw(f.deps, CWD, ["rev-list", "HEAD"]));

    assert.equal(f.calls.length, 3);
    assert.equal(f.sleeps.length, 2);
    assert.ok(f.sleeps.reduce((a, b) => a + b, 0) <= 250);
  });
});

describe("headBranch", () => {
  test("names the branch, or null for a detached HEAD", async () => {
    assert.equal(
      await headBranch(scripted("linux", [ok("main\n")]).deps, CWD),
      "main"
    );
    assert.equal(
      await headBranch(
        scripted("linux", [{ exit: 1, stdout: "", stderr: "" }]).deps,
        CWD
      ),
      null
    );
  });

  test("a silent exit retries, then faults instead of reading as detached", async () => {
    const f = scripted("win32", [silent]);

    const message = await fault(headBranch(f.deps, CWD));

    assert.equal(f.calls.length, 3);
    assert.match(message, /git symbolic-ref in \/work\/tree/u);
  });

  test("a symbolic-ref that would write or delete the ref never retries", async () => {
    for (const args of [
      ["symbolic-ref", "HEAD", "refs/heads/x"],
      ["symbolic-ref", "-d", "HEAD"],
      ["symbolic-ref", "--delete", "--quiet", "HEAD"],
    ]) {
      const f = scripted("win32", [silent]);
      // oxlint-disable-next-line eslint/no-await-in-loop -- each case needs its own call count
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
      f.calls.map((call) => call.argv),
      [["git", "rev-parse", "HEAD", "--abbrev-ref=loose", "HEAD"]]
    );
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
    assert.deepEqual(f.calls[1]?.argv, [
      "git",
      "symbolic-ref",
      "--quiet",
      "--short",
      "HEAD",
    ]);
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
