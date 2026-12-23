import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { nodeErrorCode } from "../lib/fs-ext.ts";
import { PLATFORMS } from "../lib/platform-registry.ts";
import type { PlatformId } from "../lib/platform-registry.ts";
import { currentOs } from "../lib/platform.ts";
import { readDelegateSession } from "../lib/usage/delegate.ts";
import { nodeHostUsageFs } from "../lib/usage/index.ts";
import { MAX_TOTAL_BYTES } from "../lib/usage/read.ts";
import { createNodeDiscovery } from "../platforms/discovery.ts";
import { SPECS } from "../platforms/index.ts";
import { launchDelegate } from "../platforms/launch.ts";
import {
  nodeClock,
  nodeProcess,
  nodeRunnerFs,
} from "../platforms/node-process.ts";
import { nodeProbeSpawn } from "../platforms/probe.ts";
import { sandboxBlocked } from "../platforms/runner.ts";
import type { CliDeps } from "./handler.ts";
import { present } from "./narrow.ts";

const clock = () => Date.now();

export const nodeDeps = (): CliDeps => {
  const osEnv = currentOs();
  const discovery = createNodeDiscovery(osEnv);

  const modes = (platform: PlatformId) =>
    SPECS[platform].modes
      .filter((mode) => discovery.resolve(platform, mode.id).status === "path")
      .map((mode) => mode.id);

  return {
    probe: {
      spawn: nodeProbeSpawn,
      osEnv,
      discovery,
      exists: fs.existsSync,
      cwd: process.cwd(),
      now: clock,
    },
    modes,
    orchestrator: null,
    readStdin: () => fs.readFileSync(0, "utf-8"),
    liveness: Object.fromEntries(
      PLATFORMS.map((platform) => [platform, modes(platform).length > 0])
    ),
    sandboxSupported: Object.fromEntries(
      Object.entries(SPECS).map(([platform, spec]) => [
        platform,
        !sandboxBlocked(spec, true, osEnv),
      ])
    ),
    delegate: async (platform, request, mode) =>
      await launchDelegate(SPECS[platform], request, mode, {
        process: nodeProcess,
        fs: nodeRunnerFs,
        env: process.env,
        osEnv,
        binary: discovery.resolve(platform, mode).path,
        nonce: crypto.randomUUID,
        clock: nodeClock,
        readSession: (query) =>
          readDelegateSession({
            ...query,
            fs: nodeHostUsageFs,
            budget: { remaining: MAX_TOTAL_BYTES },
          }),
      }),
    run: async (argv, options) =>
      // oxlint-disable-next-line promise/avoid-new -- the executor bridges child-process events to promise settlement; no promise API covers it.
      await new Promise((resolve, reject) => {
        const command = present(argv[0], "command");

        const child = spawn(command, argv.slice(1), {
          cwd: options.cwd,
          env: { ...process.env, ...options.env },
          windowsHide: true,
          windowsVerbatimArguments: options.windowsVerbatimArguments === true,
          stdio: "pipe",
        });

        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf-8");
        child.stderr.setEncoding("utf-8");
        child.stdout.on("data", (chunk) => {
          stdout += chunk;
        });
        child.stderr.on("data", (chunk) => {
          stderr += chunk;
        });
        child.on("error", reject);
        child.on("close", (exit, signal) => {
          resolve({
            exit: exit ?? 1,
            stdout,
            stderr,
            ...(signal && { signal }),
          });
        });
        child.stdin.on("error", (error) => {
          if (nodeErrorCode(error) !== "EPIPE") {
            reject(error);
          }
        });
        child.stdin.end(options.stdin);
      }),
    stdout: (line) => {
      process.stdout.write(line);
    },
    env: process.env,
    clock,
    sleep: async (ms) => {
      await delay(ms);
    },
    pid: process.pid,
    host: os.hostname(),
    isAlive: (pid) => {
      try {
        process.kill(pid, 0);

        return true;
      } catch (error) {
        return nodeErrorCode(error) === "EPERM";
      }
    },
    skillRoot: fileURLToPath(new URL("../..", import.meta.url)),
  };
};
