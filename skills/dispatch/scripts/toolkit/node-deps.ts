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
import { nodeProcess, nodeRunnerFs } from "../platforms/node-process.ts";
import {
  launchErrorClass,
  nodePreparePorts,
} from "../platforms/opencode-runtime.ts";
import { nodeProbeSpawn } from "../platforms/probe.ts";
import { runDelegate, sandboxBlocked } from "../platforms/runner.ts";
import type { LifecycleStep, RunResult } from "../platforms/types.ts";
import type { CliDeps } from "./handler.ts";
import { present } from "./narrow.ts";

const clock = () => Date.now();

const carriesInvocations = (
  error: unknown
): error is Pick<RunResult, "invocations"> =>
  typeof error === "object" &&
  error !== null &&
  "invocations" in error &&
  Array.isArray(error.invocations);

export const nodeDeps = (): CliDeps => {
  const osEnv = currentOs();
  const discovery = createNodeDiscovery(SPECS, osEnv);

  const modes = (platform: PlatformId) =>
    SPECS[platform].modes
      .filter((mode) => discovery.resolve(platform, mode.id).status === "path")
      .map((mode) => mode.id);

  const runnerFs = nodeRunnerFs;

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
    async delegate(platform, request, mode) {
      // Preflight steps belong to this call's first invocation only, never to a later retry or reserve call.
      const steps: LifecycleStep[] = [];
      let attached = false;

      // A continued call's recovered row records an earlier process's launch, so the steps wait for this call's own row.
      const attach = (rows: RunResult["invocations"]) => {
        const first = rows.find(
          (row) =>
            request.openLaunch === undefined ||
            row.startMs !== request.openLaunch.startMs
        );

        if (!attached && first) {
          attached = true;

          if (steps.length) {
            first.lifecycleSteps = [...steps, ...(first.lifecycleSteps ?? [])];
          }
        }

        return rows;
      };

      const notify = (row: RunResult["invocations"][number]) => {
        attach([row]);

        try {
          request.onInvocation?.(row);
        } catch {
          void 0;
          // An observer failure must not change the delegate outcome.
        }
      };

      const failedLaunch = (
        cls: "not-found" | "config" | "timeout",
        detail: string
      ): RunResult => {
        const row: RunResult["invocations"][number] = {
          platform,
          model: request.model,
          mode,
          effort: request.effort,
          launched: false,
          outcome: cls,
        };

        notify(row);

        return { outcome: { status: "fail", cls, detail }, invocations: [row] };
      };

      const binary = discovery.resolve(platform, mode).path;

      if (typeof binary !== "string" || binary === "") {
        return failedLaunch("not-found", `${platform}: missing ${mode}`);
      }

      const deadline = Date.now() + request.timeoutMs;
      let resolved = request;

      const spec = SPECS[platform];

      // A blocked sandbox skips introspection so the runner gate refuses before any process starts.
      if (
        spec.resolveLaunch !== undefined &&
        !sandboxBlocked(spec, request.sandbox, osEnv)
      ) {
        try {
          resolved = await spec.resolveLaunch(
            binary,
            request,
            process.env,
            request.collectLifecycle === true ? steps : undefined
          );
        } catch (error) {
          return failedLaunch(
            launchErrorClass(error) ?? "config",
            String(error)
          );
        }
      }

      resolved = {
        ...resolved,
        timeoutMs: Math.max(1, deadline - Date.now()),
        ...(request.onInvocation && { onInvocation: notify }),
      };

      try {
        const run = await runDelegate(spec, resolved, mode, {
          process: nodeProcess,
          fs: runnerFs,
          env: process.env,
          osEnv,
          binary,
          nonce: crypto.randomUUID,
          workspaceRoot: request.cwd,
          clock: {
            now: () => Date.now(),
            every: (ms, fn) => {
              const timer = setInterval(fn, ms);

              return () => {
                clearInterval(timer);
              };
            },
            after: (ms, fn) => {
              const timer = setTimeout(fn, ms);

              return () => {
                clearTimeout(timer);
              };
            },
          },
          prepare: nodePreparePorts(deadline),
          readSession: (query) =>
            readDelegateSession({
              ...query,
              fs: nodeHostUsageFs,
              budget: { remaining: MAX_TOTAL_BYTES },
            }),
        });

        attach(run.invocations);

        return run;
      } catch (error) {
        attach(carriesInvocations(error) ? error.invocations : []);
        throw error;
      }
    },
    run: async (argv, options) =>
      // oxlint-disable-next-line promise/avoid-new -- the executor bridges child-process events to promise settlement; no promise API covers it.
      await new Promise((resolve, reject) => {
        const command = present(argv[0], "command");

        const child = spawn(command, argv.slice(1), {
          cwd: options.cwd,
          env: { ...process.env, ...options.env },
          windowsHide: true,
          windowsVerbatimArguments: options.verbatim === true,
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
