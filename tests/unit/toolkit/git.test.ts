import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  git,
  gitOk,
  gitRaw,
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

/** Replays `results` in order; the last result repeats. */
const scripted = (hostOs: NodeJS.Platform, results: GitResult[]) => {
  const calls: { argv: string[]; env?: NodeJS.ProcessEnv }[] = [];

  const deps: GitDeps = {
    hostOs,
    // oxlint-disable-next-line eslint/require-await -- GitDeps requires a Promise return from synchronous logic
    run: async (argv, options) => {
      calls.push({ argv, ...(options.env && { env: options.env }) });

      return results[Math.min(calls.length, results.length) - 1] ?? silent;
    },
  };

  return { deps, calls };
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

  test("a write-tree against a temporary index retries, one against the repository index does not", async () => {
    const temporary = scripted("win32", [silent]);

    const message = await fault(
      gitRaw(temporary.deps, CWD, ["write-tree"], {
        GIT_INDEX_FILE: "/tmp/x.index",
      })
    );

    assert.equal(temporary.calls.length, 3);
    assert.match(message, /git write-tree in \/work\/tree/u);

    const shared = scripted("win32", [silent]);
    await fault(gitRaw(shared.deps, CWD, ["write-tree"]));

    assert.equal(shared.calls.length, 1);
  });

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
