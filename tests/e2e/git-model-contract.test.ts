import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";

import { runScenario, scenarios } from "../helpers/git-contract.ts";
import type { GitDriver } from "../helpers/git-contract.ts";
import {
  narrow,
  numeric,
  optional,
  text,
  withFields,
} from "../helpers/guards.ts";

// NOTE: Git for Windows 2.56 rejects Node's `\\.\nul` as a config path, and takes `NUL`.
const NO_CONFIG = process.platform === "win32" ? "NUL" : os.devNull;

// Pinned dates make equal commits equal ids, as the model's content hash does.
const ENV = {
  GIT_CONFIG_GLOBAL: NO_CONFIG,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "core.autocrlf",
  GIT_CONFIG_VALUE_0: "false",
  GIT_CONFIG_KEY_1: "commit.gpgsign",
  GIT_CONFIG_VALUE_1: "false",
  GIT_AUTHOR_NAME: "Contract",
  GIT_AUTHOR_EMAIL: "contract@example.test",
  GIT_COMMITTER_NAME: "Contract",
  GIT_COMMITTER_EMAIL: "contract@example.test",
  GIT_AUTHOR_DATE: "1700000000 +0000",
  GIT_COMMITTER_DATE: "1700000000 +0000",
  LC_ALL: "C",
  LANGUAGE: "C",
};

// oxlint-disable-next-line typescript/strict-void-return -- promisify wraps the callback form of execFile.
const exec = promisify(execFile);

const run = async (
  args: string[],
  { cwd, env }: { cwd: string; env: Record<string, string> }
) => {
  try {
    const out = await exec("git", args, {
      cwd,
      env: { ...process.env, ...ENV, ...env },
      encoding: "utf-8",
      windowsHide: true,
    });

    return { exit: 0, stdout: out.stdout, stderr: out.stderr };
  } catch (error) {
    // A failed command rejects with its exit code and output on the error.
    const failure = narrow(
      error,
      withFields({
        code: optional(numeric),
        stdout: optional(text),
        stderr: optional(text),
      })
    );

    return {
      exit: failure.code ?? -1,
      stdout: failure.stdout ?? "",
      stderr: failure.stderr ?? "",
    };
  }
};

const realGit = (root: string): GitDriver => ({
  root,
  init: async (dir, ignored) => {
    fs.mkdirSync(dir, { recursive: true });
    await run(["init", "-q", "-b", "main"], { cwd: dir, env: {} });

    // Ignore rules live in the repository, so the scenario needs no tracked `.gitignore`.
    const info = path.join(dir, ".git", "info");
    fs.mkdirSync(info, { recursive: true });

    fs.appendFileSync(
      path.join(info, "exclude"),
      ignored.map((name) => `/${name}\n`).join("")
    );
  },
  commit: async (dir, message) => {
    const options = { cwd: dir, env: {} };
    await run(["add", "-A"], options);
    await run(["commit", "-q", "--allow-empty", "-m", message], options);

    const head = await run(["rev-parse", "HEAD"], options);

    return head.stdout.trim();
  },
  run,
});

describe("git-model contract against real git", { concurrency: 8 }, () => {
  for (const scenario of scenarios) {
    it(scenario.name, async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-contract-"));

      try {
        await runScenario(
          scenario,
          realGit(fs.realpathSync.native(root).replaceAll("\\", "/"))
        );
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  }
});
