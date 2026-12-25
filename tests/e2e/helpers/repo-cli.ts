// The toolkit of this repository as a process of its own, and the reply of any toolkit process.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { boundedReply } from "../../helpers/session-call.ts";

export const REPO_CLI = path.resolve("skills/dispatch/scripts/dispatch.ts");

const HIDDEN_CONFIG = pathToFileURL(
  path.resolve("tests/helpers/hidden-config.ts")
).href;

const HOST_KEY =
  /^(?:NODE_OPTIONS|NODE_TEST_CONTEXT)$|^DISPATCH_|^CLAUDE|^CODEX_THREAD|^ANTIGRAVITY|^COPILOT|^OPENCODE/u;

/** The environment of a skill-copy process: without this test run's Node options and without the marks of the host that runs it. */
export const skillCopyEnv = (): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !HOST_KEY.test(key))
  );

/** The environment of a `REPO_CLI` process: it reads the skill as a fresh clone does, like the test worker that starts it. */
export const REPO_CLI_ENV: NodeJS.ProcessEnv = {
  ...skillCopyEnv(),
  NODE_OPTIONS: `--import=${HIDDEN_CONFIG}`,
};

/** The one reply that a toolkit process printed for `args`. */
export const processReply = (
  args: readonly string[],
  { stdout, stderr }: { stdout: string; stderr: string }
) => {
  assert.notEqual(stdout, "", stderr);

  return boundedReply(args, stdout.split(/(?<=\n)/u));
};

/** Runs `REPO_CLI` in `cwd` until it ends; returns its exit and its reply. */
export const runRepoCli = (
  args: readonly string[],
  { cwd, input = "" }: { cwd: string; input?: string }
) => {
  const run = spawnSync(process.execPath, [REPO_CLI, ...args], {
    cwd,
    env: REPO_CLI_ENV,
    input,
    encoding: "utf-8",
    windowsHide: true,
  });

  assert.equal(run.error, undefined, run.error?.message);

  return { exit: run.status, ...processReply(args, run) };
};
