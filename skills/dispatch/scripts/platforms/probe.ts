import fs from "node:fs";

import { nodeErrorCode } from "../lib/fs-ext.ts";
import { hasText } from "../lib/json.ts";
import type { PlatformId } from "../lib/platform-registry.ts";
import { currentOs } from "../lib/platform.ts";
import { settleBounded } from "../lib/settle-bounded.ts";
import { createNodeDiscovery } from "./discovery.ts";
import type { Discovery } from "./discovery.ts";
import { SPECS } from "./index.ts";
import {
  KILL_ESCALATION_MS,
  killChildTree,
  sanitizeEnv,
  signalGroup,
  spawnTree,
} from "./process-policy.ts";
import type { OsEnv, PlatformSpec, ProbeOutput } from "./types.ts";

const CONCURRENCY = 4;
const PROBE_MS = 10_000;
const GLOBAL_MS = 15_000;
const STREAM_BYTES = 64 * 1024;

export interface ProbeTarget {
  platform: PlatformId;
  sandboxRequired: boolean;
}

export type ProbeReadiness =
  | "ok"
  | "unauthenticated"
  | "unsupported"
  | "unprobeable"
  | "error";

export type ProbeSandbox = "ok" | "unverified" | "unsupported" | "unavailable";

const REMEDIATION = {
  "not-found": "Install the platform CLI and make its launcher discoverable.",
  timeout: "Check whether the platform starts promptly, then retry the probe.",
  "sandbox-unsupported":
    "Set sandbox: false for this platform to opt out of OS isolation, or use an OS that supports its sandbox.",
  "config-error": "Check the platform configuration and available agents.",
  "probe-error": "Check that the installed platform CLI starts successfully.",
} as const;

/** Failures whose way out the platform's spec states. */
type SpecFailure = "unsupported-version" | "sandbox-unavailable";

export type ProbeFailureCategory =
  | keyof typeof REMEDIATION
  | SpecFailure
  | null;

const remediationOf = (
  { probe, sandbox }: PlatformSpec,
  category: ProbeFailureCategory
) => {
  if (category === "unsupported-version") {
    return probe?.upgrade ?? null;
  }

  if (category === "sandbox-unavailable") {
    return sandbox?.check?.remediation ?? null;
  }

  return category === null ? null : REMEDIATION[category];
};

export interface PlatformProbeResult {
  platform: PlatformId;
  binaryFound: boolean;
  version: string | null;
  readiness: ProbeReadiness;
  sandbox: ProbeSandbox;
  failureCategory: ProbeFailureCategory;
  remediation: string | null;
}

export interface ProbeSummary {
  ok: number;
  failed: number;
  unprobeable: number;
  unverified: number;
}

interface ProbeLaunch {
  cwd: string;
  timeoutMs: number;
  stdoutCapBytes?: number;
}

export type ProbeSpawnPort = (
  binary: string,
  args: readonly string[],
  launch: ProbeLaunch
) => Promise<ProbeOutput>;

export interface ProbeDeps {
  spawn?: ProbeSpawnPort;
  osEnv?: OsEnv;
  discovery?: Discovery;
  exists?: (path: string) => boolean;
  cwd?: string;
  now?: () => number;
}

export const cappedStream = (capBytes = STREAM_BYTES) => {
  const buffer = Buffer.alloc(capBytes);
  let size = 0;
  let truncated = false;

  return {
    append: (chunk: Buffer) => {
      const copied = chunk.copy(
        buffer,
        size,
        0,
        Math.min(chunk.length, buffer.length - size)
      );

      size += copied;

      if (copied < chunk.length) {
        truncated = true;
      }
    },
    text: () => buffer.toString("utf-8", 0, size),
    truncated: () => truncated,
  };
};

export const nodeProbeSpawn: ProbeSpawnPort = async (
  binary,
  args,
  { cwd, timeoutMs, stdoutCapBytes }
) =>
  // oxlint-disable-next-line promise/avoid-new -- deferred promise resolved by child-process callbacks; async/await cannot express this shape.
  await new Promise((resolve) => {
    const windows = process.platform === "win32";
    const env = sanitizeEnv(process.env);
    const child = spawnTree(binary, args, { cwd, env, stdin: "ignore" });

    const stdout = cappedStream(stdoutCapBytes);
    const stderr = cappedStream();
    let exited = false;
    let timedOut = false;
    child.stdout.on("data", stdout.append);
    child.stderr.on("data", stderr.append);
    child.once("exit", () => {
      exited = true;

      if (!windows && !timedOut && child.pid !== undefined) {
        signalGroup(child.pid, "SIGKILL");
      }
    });
    child.once("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      resolve({
        exit: null,
        stdout: "",
        stderr: "",
        errorCode: error.code ?? "UNKNOWN",
      });
    });
    child.once("close", (exit) => {
      clearTimeout(timer);
      resolve({
        exit,
        stdout: stdout.text(),
        stderr: stderr.text(),
        stdoutTruncated: stdout.truncated(),
      });
    });

    const timer = setTimeout(() => {
      timedOut = true;

      // taskkill owns the Windows tree teardown. Do not kill the parent first or lose its descendants.
      const killer = exited ? null : killChildTree(child, env);

      if (killer) {
        killer.once("exit", (code) => {
          if (code !== 0 && !exited) {
            child.kill();
          }
        });

        const killTimer = setTimeout(() => {
          killer.kill();

          if (!exited) {
            child.kill();
          }
        }, KILL_ESCALATION_MS);

        killTimer.unref();
        killer.once("close", () => {
          clearTimeout(killTimer);
        });
        killer.unref();
      }

      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      resolve({ exit: null, stdout: "", stderr: "", timedOut: true });
    }, timeoutMs);
  });

const initialSandbox = (platform: PlatformId, osEnv: OsEnv): ProbeSandbox => {
  const { sandbox } = SPECS[platform];

  if (sandbox?.supported(osEnv) === true) {
    return "unverified";
  }

  return sandbox?.check?.toolMissing(osEnv) === true
    ? "unavailable"
    : "unsupported";
};

const numericVersion = (stdout: string) => {
  const firstLine =
    stdout
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .find(Boolean) ?? "";

  const match =
    /^(?:[A-Za-z0-9._/-]{1,32}\s+)?v?(?<rg1>\d{1,4})\.(?<rg2>\d{1,4})\.(?<rg3>\d{1,4})(?:\s|$)/u.exec(
      firstLine
    );

  return match
    ? `${Number(match[1])}.${Number(match[2])}.${Number(match[3])}`
    : null;
};

// oxlint-disable-next-line eslint/complexity -- probe outcome table enumerates every platform mode; refactor deferred to avoid behavior drift.
const probePlatform = async (
  target: ProbeTarget,
  deps: Required<ProbeDeps>,
  globalDeadline: number
) => {
  const { platform, sandboxRequired } = target;
  const { discovery, osEnv, now, cwd, exists } = deps;
  const probeDeadline = now() + PROBE_MS;
  const baseline = initialSandbox(platform, osEnv);
  let binaryFound = false;
  let version: string | null = null;

  const row = (
    readiness: ProbeReadiness,
    sandbox: ProbeSandbox,
    failureCategory: ProbeFailureCategory
  ) => ({
    platform,
    binaryFound,
    version,
    readiness,
    sandbox,
    failureCategory,
    remediation: remediationOf(SPECS[platform], failureCategory),
  });

  const timeout = () => row("error", baseline, "timeout");
  const remaining = () => Math.min(probeDeadline, globalDeadline) - now();

  const run = async (
    binary: string,
    args: readonly string[],
    stdoutCapBytes = STREAM_BYTES
  ) => {
    const timeoutMs = remaining();

    if (timeoutMs <= 0) {
      return { exit: null, stdout: "", stderr: "", timedOut: true };
    }

    try {
      return await deps.spawn(binary, args, { cwd, timeoutMs, stdoutCapBytes });
    } catch (error) {
      return {
        exit: null,
        stdout: "",
        stderr: "",
        errorCode: nodeErrorCode(error) ?? "UNKNOWN",
      };
    }
  };

  if (remaining() <= 0) {
    return timeout();
  }

  let binary: string | null = null;

  for (const mode of SPECS[platform].modes) {
    const resolution = discovery.resolve(platform, mode.id);

    if (resolution.status === "path") {
      binary = resolution.path;
      break;
    }
  }

  if (binary === undefined || binary === null || binary === "") {
    return row("error", baseline, "not-found");
  }

  const versionOutput = await run(binary, ["--version"]);

  if (versionOutput.timedOut === true) {
    return timeout();
  }

  if (
    versionOutput.errorCode === "ENOENT" ||
    versionOutput.errorCode === "EACCES"
  ) {
    return row("error", baseline, "not-found");
  }

  if (hasText(versionOutput.errorCode) || versionOutput.exit !== 0) {
    return row("error", baseline, "probe-error");
  }

  binaryFound = true;
  version = numericVersion(versionOutput.stdout);

  let readiness: ProbeReadiness = "unprobeable";
  let sandbox: ProbeSandbox = baseline;
  let failure: ProbeFailureCategory = null;

  const { probe, sandbox: sandboxSpec } = SPECS[platform];

  if (probe !== undefined) {
    for (const args of probe.commands) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential config probes share one short-lived process budget.
      const output = await run(binary, args, probe.stdoutCapBytes);

      if (output.timedOut === true) {
        return timeout();
      }

      failure = probe.failure(output);

      if (failure !== null) {
        break;
      }
    }

    if (failure === null) {
      readiness = "ok";
    } else if (failure === "unsupported-version") {
      readiness = "unsupported";
    } else {
      readiness = "error";
    }
  }

  if (baseline === "unverified" && sandboxSpec?.check !== undefined) {
    const [command, ...args] = sandboxSpec.check.argv(cwd, osEnv, exists) ?? [];

    sandbox = "unavailable";

    if (command !== undefined) {
      const output = await run(command, args);

      if (output.timedOut === true) {
        return timeout();
      }

      if (!hasText(output.errorCode) && output.exit === 0) {
        sandbox = "ok";
      }
    }
  }

  if (failure === null && sandboxRequired) {
    if (sandbox === "unavailable") {
      failure = "sandbox-unavailable";
    }

    if (sandbox === "unsupported") {
      failure = "sandbox-unsupported";
    }
  }

  return row(readiness, sandbox, failure);
};

const failedProbe = (
  row: PlatformProbeResult,
  { sandboxRequired }: ProbeTarget
) =>
  !row.binaryFound ||
  (sandboxRequired &&
    (row.sandbox === "unsupported" || row.sandbox === "unavailable")) ||
  row.failureCategory === "timeout" ||
  row.readiness === "unsupported" ||
  row.readiness === "unauthenticated" ||
  row.readiness === "error";

export const probePlatforms = async (
  targets: readonly ProbeTarget[],
  options: ProbeDeps = {}
) => {
  const now = options.now ?? Date.now;
  const globalDeadline = now() + GLOBAL_MS;
  const osEnv = options.osEnv ?? currentOs();

  const deps = {
    now,
    osEnv,
    cwd: options.cwd ?? process.cwd(),
    exists: options.exists ?? fs.existsSync,
    discovery: options.discovery ?? createNodeDiscovery(SPECS, osEnv),
    spawn: options.spawn ?? nodeProbeSpawn,
  };

  const probes: PlatformProbeResult[] = await settleBounded(
    targets,
    CONCURRENCY,
    async (target) => await probePlatform(target, deps, globalDeadline)
  );

  const probeSummary: ProbeSummary = {
    ok: 0,
    failed: 0,
    unprobeable: 0,
    unverified: 0,
  };

  for (const [index, row] of probes.entries()) {
    const target = targets[index];

    if (target && failedProbe(row, target)) {
      probeSummary.failed += 1;
    } else {
      probeSummary.ok += 1;
    }

    if (row.readiness === "unprobeable") {
      probeSummary.unprobeable += 1;
    }

    if (row.sandbox === "unverified") {
      probeSummary.unverified += 1;
    }
  }

  return { probes, probeSummary };
};
