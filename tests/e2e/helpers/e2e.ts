import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { hashes } from "../../../scripts/generate-hashes.ts";
import { runsOnHost } from "../../../skills/dispatch/scripts/toolkit/contracts.ts";
import { onRelease } from "../../helpers/release.ts";
import { skillCopyEnv } from "./repo-cli.ts";
import { SPEC_SOURCE } from "./spec-fixture.ts";
import { initRepo, templateDir } from "./toolkit-repo.ts";

// NOTE: a CLI call runs dozens of child processes in turn, so its total time scales with machine load; only a silent gap shows that it stopped.
const STALL_MS = 25_000;

/** Preloaded into each launched CLI: reports every child start and exit on fd 3. */
const PROGRESS_PRELOAD = `data:text/javascript,${encodeURIComponent(`
import { subscribe } from "node:diagnostics_channel";
import { writeSync } from "node:fs";
subscribe("child_process", ({ process: child }) => {
  child.once("spawn", () => {
    writeSync(3, "start " + child.pid + " " + child.spawnargs.join(" ").replaceAll("\\n", " ").slice(0, 160) + "\\n");
    child.once("exit", (code) => writeSync(3, "exit " + child.pid + " " + code + "\\n"));
  });
});
`)}`;

const ROOT = path.resolve(import.meta.dirname, "../../..");
const STUB = path.resolve(ROOT, "tests/e2e/helpers/stub-provider.ts");

const baseRepo = templateDir("dispatch-e2e-base-repo-", (dir) => {
  initRepo(
    dir,
    {
      "src/a.ts": "export const value = 1;\n",
      "governing.spec.md": SPEC_SOURCE,
      ".gitignore": ".scratch/\n",
    },
    "fixture"
  );
});

const baseOverlay = templateDir("dispatch-e2e-base-overlay-", (dir) => {
  const skill = path.join(dir, "skills/dispatch");

  fs.cpSync(path.join(ROOT, "skills/dispatch"), skill, { recursive: true });

  const config = {
    reasoning: {
      opencode: { sandbox: false, targets: [{ low: { model: "stub" } }] },
    },
    coding: {
      claude: { low: { model: "native-stub", effort: "low" } },
      codex: { low: { model: "native-stub", effort: "low" } },
      opencode: { low: { model: "stub" } },
      agy: { low: { model: "stub" } },
      copilot: { low: { model: "stub" } },
    },
    utility: {
      claude: {
        model: "native-stub",
        effort: "low",
        "context-limit": 150_000,
      },
      codex: {
        model: "native-stub",
        effort: "low",
        "context-limit": 300_000,
      },
      opencode: { model: "stub", "context-limit": 300_000 },
      agy: { model: "stub", "context-limit": 300_000 },
      copilot: { model: "stub", "context-limit": 300_000 },
    },
    phases: {
      "plan-review": { rounds: { low: 1 }, targets: { low: 1 } },
      "code-review": { rounds: { low: 2 }, targets: { low: 1 } },
    },
  };

  fs.writeFileSync(
    path.join(skill, "config.local.jsonc"),
    JSON.stringify(config)
  );
  hashes(dir);
});

// An empty flag set adds --host only where it is unconditional.
const withHost = (args: readonly string[]) =>
  args.includes("--host") || !runsOnHost(`${args[0]} ${args[1]}`, {})
    ? args
    : [...args, "--host", "codex"];

const shellQuote = (value: string) =>
  `'${value.replaceAll("'", String.raw`'\''`)}'`;

/** A repository and a skill copy whose OpenCode is a stub that answers every launch with `reply`. */
export const fixture = (reply: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-e2e-"));
  const repo = path.join(dir, "repo");
  const overlay = path.join(dir, "overlay");

  fs.writeFileSync(path.join(dir, "package.json"), '{"type":"module"}');
  fs.cpSync(baseOverlay(), overlay, { recursive: true });

  const skill = path.join(overlay, "skills/dispatch");
  const bin = path.join(dir, "bin");
  const replyFile = path.join(dir, "reply.txt");
  const launchLog = path.join(dir, "launches.log");

  fs.mkdirSync(bin);
  fs.writeFileSync(replyFile, reply);
  fs.writeFileSync(launchLog, "");

  const stub = [process.execPath, STUB, replyFile, launchLog];

  const shim =
    process.platform === "win32"
      ? `@echo off\r\n${stub.map((part) => `"${part}"`).join(" ")} %*\r\n`
      : `#!/bin/sh\nexec ${stub.map(shellQuote).join(" ")} "$@"\n`;

  fs.writeFileSync(
    path.join(bin, process.platform === "win32" ? "opencode.cmd" : "opencode"),
    shim,
    { mode: 0o700 }
  );
  fs.cpSync(baseRepo(), repo, { recursive: true });

  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: repo,
      encoding: "utf-8",
      windowsHide: true,
    });

  const env: NodeJS.ProcessEnv = {
    ...skillCopyEnv(),
    PATH: `${bin}${path.delimiter}${process.env["PATH"] ?? ""}`,
  };

  const entry = path.join(skill, "scripts/dispatch.ts");
  const running = new Set<ReturnType<typeof spawn>>();

  const launch = async (args: readonly string[]) => {
    const child = spawn(
      process.execPath,
      [`--import=${PROGRESS_PRELOAD}`, entry, ...withHost(args)],
      {
        cwd: repo,
        env,
        stdio: ["ignore", "pipe", "pipe", "pipe"],
        windowsHide: true,
      }
    );

    running.add(child);

    let stderr = "";
    let stdout = "";

    child.stdout?.on("data", (bytes: Buffer) => {
      // eslint-disable-next-line typescript/restrict-plus-operands -- buffer is converted to text before concatenation at runtime.
      stdout += bytes;
    });
    child.stderr?.on("data", (bytes: Buffer) => {
      // eslint-disable-next-line typescript/restrict-plus-operands -- buffer is converted to text before concatenation at runtime.
      stderr += bytes;
    });

    // eslint-disable-next-line typescript/avoid-new -- intentional test pattern.
    return await new Promise<{ exit: number; stdout: string; stderr: string }>(
      (resolve, reject) => {
        const started = Date.now();
        let progress = "";

        const stop = () => {
          const state =
            child.exitCode === null
              ? "still running"
              : `exited ${child.exitCode} with its pipes held open`;

          child.kill("SIGKILL");
          reject(
            new Error(
              `CLI timeout: ${args.join(" ")}\nNo child process started or ended for ${STALL_MS} ms; the CLI ran ${Date.now() - started} ms and was ${state}.\nLast steps:\n${progress.split("\n").slice(-11).join("\n")}\n${stderr}`
            )
          );
        };

        let timer = setTimeout(stop, STALL_MS);

        child.stdio[3]?.on("data", (bytes: Buffer) => {
          progress += bytes.toString("utf-8");
          clearTimeout(timer);
          timer = setTimeout(stop, STALL_MS);
        });

        child.once("error", (error) => {
          clearTimeout(timer);
          running.delete(child);
          reject(error);
        });
        child.once("close", (code) => {
          clearTimeout(timer);
          running.delete(child);
          resolve({ exit: code ?? -1, stdout, stderr });
        });
      }
    );
  };

  const launches = () =>
    fs.readFileSync(launchLog, "utf-8").split("\n").length - 1;

  onRelease(() => {
    for (const child of running) {
      child.kill("SIGKILL");
    }

    fs.rmSync(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  });

  return { dir, repo, git, launch, launches };
};
