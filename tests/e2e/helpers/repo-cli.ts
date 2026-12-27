import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  configEnv,
  hostSandbox,
  modelEnv,
  PLATFORMS,
  sessionEnv,
  storeEnv,
} from "../../../skills/dispatch/scripts/lib/platform-registry.ts";
import { boundedReply } from "../../helpers/session-call.ts";

export const REPO_CLI = path.resolve("skills/dispatch/scripts/dispatch.ts");

const HIDDEN_CONFIG = pathToFileURL(
  path.resolve("tests/helpers/hidden-config.ts")
).href;

// `OPENCODE_CONFIG_CONTENT` is no platform fact of the registry, but the OpenCode preflight refuses to run with it.
const RUN_KEY =
  /^(?:NODE_OPTIONS|NODE_TEST_CONTEXT|OPENCODE_CONFIG_CONTENT)$|^DISPATCH_|^CLAUDE/u;

const HOST_KEYS: ReadonlySet<string | null> = new Set(
  PLATFORMS.flatMap((id) => [
    ...sessionEnv(id),
    ...modelEnv(id),
    ...(hostSandbox(id)?.env ?? []).map(([key]) => key),
    ...configEnv(id),
    storeEnv(id),
  ])
);

/** The environment of a skill-copy process: without this test run's Node options and without the marks of the host that runs it. */
export const skillCopyEnv = (): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !RUN_KEY.test(key) && !HOST_KEYS.has(key)
    )
  );

/** The environment of a `REPO_CLI` process: it reads the skill as a fresh clone does, like the test worker that starts it. */
export const REPO_CLI_ENV: NodeJS.ProcessEnv = {
  ...skillCopyEnv(),
  NODE_OPTIONS: `--import=${HIDDEN_CONFIG}`,
};

export const processReply = (
  args: readonly string[],
  { stdout, stderr }: { stdout: string; stderr: string }
) => {
  assert.notEqual(stdout, "", stderr);

  return boundedReply(args, stdout.split(/(?<=\n)/u));
};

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
