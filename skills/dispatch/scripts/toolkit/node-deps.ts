import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

import { nodeErrorCode } from "../lib/fs-ext.ts";
import { nodeLockPorts } from "../lib/lock-file.ts";
import { PLATFORMS } from "../lib/platform-registry.ts";
import type { PlatformId } from "../lib/platform-registry.ts";
import { currentOs } from "../lib/platform.ts";
import { readDelegateSession } from "../lib/usage/delegate.ts";
import { nodeHostUsageFs } from "../lib/usage/node-usage-fs.ts";
import { createNodeDiscovery } from "../platforms/discovery.ts";
import { SPECS } from "../platforms/index.ts";
import {
  nodeClock,
  nodeProcess,
  nodeRunnerFs,
} from "../platforms/node-process.ts";
import { nodeProbeSpawn } from "../platforms/probe.ts";
import { launchDelegate, sandboxBlocked } from "../platforms/runner.ts";
import type { CliDeps } from "./handler.ts";
import { present } from "./narrow.ts";

/** How long the output of an exited command must be silent before `run` stops waiting for the processes that still hold it. */
const QUIET_AFTER_EXIT_MS = 1000;

export const nodeDeps = (): CliDeps => {
  const osEnv = currentOs();
  const lockPorts = nodeLockPorts();
  const discovery = createNodeDiscovery(osEnv);

  const modes = (platform: PlatformId) =>
    SPECS[platform].modes
      .filter((mode) => discovery.resolve(platform, mode.id) !== null)
      .map((mode) => mode.id);

  return {
    probe: {
      spawn: nodeProbeSpawn,
      osEnv,
      discovery,
      exists: fs.existsSync,
      cwd: process.cwd(),
      now: lockPorts.clock,
    },
    modes,
    readStdin: () => fs.readFileSync(0, "utf-8"),
    hostUsageFs: nodeHostUsageFs,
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
        binary: discovery.resolve(platform, mode),
        nonce: crypto.randomUUID,
        clock: nodeClock,
        readSession: (query) =>
          readDelegateSession({ ...query, fs: nodeHostUsageFs }),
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
        let exited = false;
        let quiet: NodeJS.Timeout | undefined;
        let drain: NodeJS.Immediate | undefined;

        const stopQuietWait = () => {
          clearTimeout(quiet);
          clearImmediate(drain);
        };

        const awaitQuiet = () => {
          stopQuietWait();
          quiet = setTimeout(() => {
            // NOTE: a timer that a blocked event loop delayed runs before the waiting output is read; `setImmediate` runs after that read, and a chunk cancels it.
            drain = setImmediate(() => {
              child.stdout.destroy();
              child.stderr.destroy();
            });
          }, QUIET_AFTER_EXIT_MS);
        };

        const received = () => {
          if (exited) {
            awaitQuiet();
          }
        };

        child.stdout.setEncoding("utf-8");
        child.stderr.setEncoding("utf-8");
        child.stdout.on("data", (chunk) => {
          stdout += chunk;
          received();
        });
        child.stderr.on("data", (chunk) => {
          stderr += chunk;
          received();
        });
        child.on("error", (error) => {
          stopQuietWait();
          reject(error);
        });
        // NOTE: a leftover process that holds the pipes keeps `close` waiting after the command has exited.
        child.on("exit", () => {
          exited = true;
          awaitQuiet();
        });
        child.on("close", (exit, signal) => {
          stopQuietWait();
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
    ...lockPorts,
    every(run, ms) {
      const timer = setInterval(run, ms);

      timer.unref();

      return () => {
        clearInterval(timer);
      };
    },
    cwd: () => process.cwd(),
    pid: process.pid,
    skillRoot: fileURLToPath(new URL("../..", import.meta.url)),
  };
};
