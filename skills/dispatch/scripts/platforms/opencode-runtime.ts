// Native introspection owns configuration precedence and effective permissions; raw settings never enter logs.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { types } from "node:util";

import { nodeErrorCode } from "../lib/fs-ext.ts";
import { hasText, isNonBlank, isRecord, parseJson, row } from "../lib/json.ts";
import type { JsonObject, JsonValue } from "../lib/json.ts";
import {
  acquireLockFile,
  nodeLockPorts,
  pidState,
  waiter,
} from "../lib/lock-file.ts";
import { killLogPath, startOwned } from "./owned-process.ts";
import { sanitizeEnv } from "./process-policy.ts";
import type {
  DelegateRequest,
  LifecycleStep,
  PreflightPorts,
} from "./types.ts";

export const STANDALONE_UPGRADE =
  "OpenCode binary does not support --standalone; upgrade to a supported v2 binary";

const STANDALONE_UNSUPPORTED =
  /(?:--standalone[\s\S]{0,100}(?:unknown|unrecognized|unsupported|invalid|unexpected|not supported|not recognized|not available)|(?:unknown|unrecognized|unsupported|invalid|unexpected|not supported|not recognized|not available)[\s\S]{0,100}--standalone)/iu;

export const unsupportedStandaloneDiagnostic = (text: string) =>
  STANDALONE_UNSUPPORTED.test(text) ||
  /(?:unknown|unrecognized|unsupported|invalid|unexpected)\s+arguments?:?\s+['"`]*(?:--)?standalone\b/iu.test(
    text
  );

/** Introspection command prefix; the probe and the launch run the same commands. */
export const STANDALONE_DEBUG = ["--standalone", "debug"] as const;

const merge = (a: JsonObject, b: JsonObject) => {
  const out = { ...a };

  for (const [key, value] of Object.entries(b)) {
    out[key] =
      isRecord(out[key]) && isRecord(value) ? merge(out[key], value) : value;
  }

  return out;
};

const LAUNCH_CLASSES = ["config", "timeout"] as const;

type LaunchClass = (typeof LAUNCH_CLASSES)[number];

const launchCode = (cls: LaunchClass) => `EOPENCODE_${cls.toUpperCase()}`;

const launchError = (cls: LaunchClass, detail: string) =>
  Object.assign(
    new Error(
      `effective-config-unverified: ${cls === "timeout" ? "opencode-lifecycle-timeout: " : ""}${detail}`
    ),
    { code: launchCode(cls) }
  );

export const launchErrorClass = (error: unknown) => {
  const code = nodeErrorCode(error);

  return LAUNCH_CLASSES.find((cls) => launchCode(cls) === code);
};

/** Null when the configuration sets no base URL for the provider. */
const endpointOf = (config: JsonObject, providerId: string | undefined) => {
  if (!hasText(providerId)) {
    return null;
  }

  const providers = row(config["providers"]) ?? row(config["provider"]);
  const provider = row(providers?.[providerId]);
  const settings = row(provider?.["settings"]) ?? row(provider?.["options"]);
  const endpoint = settings?.["baseURL"];

  if (typeof endpoint !== "string" || endpoint === "") {
    return null;
  }

  const url = new URL(endpoint);

  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password
  ) {
    throw launchError("config", "unsupported endpoint");
  }

  return endpoint;
};

/** The model and endpoint that a launch asking for `requested` uses under the CLI's own configuration. */
export const effectiveOpencodeSettings = (
  requested: string | null,
  sources: JsonValue
) => {
  if (!Array.isArray(sources)) {
    throw launchError("config", "native config sources unavailable");
  }

  let config: JsonObject = {};

  for (const source of sources) {
    if (
      !isRecord(source) ||
      (source["type"] !== "document" && source["type"] !== "directory")
    ) {
      throw launchError("config", "unsupported native source");
    }

    if (source["type"] === "document") {
      const { info } = source;

      if (!isRecord(info)) {
        throw launchError("config", "source has no resolved settings");
      }

      config = merge(config, info);
    }
  }

  const model =
    requested ?? (typeof config["model"] === "string" ? config["model"] : null);

  return { model, endpoint: endpointOf(config, model?.split("/")[0]) };
};

export const readNativeOpencodeConfig = async (
  binary: string,
  req: DelegateRequest,
  ports: PreflightPorts,
  budgetMs: number,
  steps?: LifecycleStep[]
) => {
  const inlineConfig = ports.env["OPENCODE_CONFIG_CONTENT"];

  if (hasText(inlineConfig)) {
    throw launchError(
      "config",
      "inline config propagation requires an explicit user choice"
    );
  }

  const remaining = Math.min(10_000, budgetMs);

  if (remaining <= 0) {
    throw launchError("timeout", "preparation deadline expired");
  }

  const started = ports.clock.now();
  let outcome: LifecycleStep["outcome"] = "failed";
  const logPath = `${req.logPath}.introspect-config`;

  const { settled } = startOwned(
    {
      argv: [binary, ...STANDALONE_DEBUG, "config"],
      env: sanitizeEnv(ports.env),
      cwd: req.cwd,
    },
    ports,
    {
      io: { logPath, capBytes: 1024 * 1024 },
      timeoutMs: remaining,
      graceMs: 0,
      confirmTeardown: true,
    }
  );

  try {
    const { result, teardown } = await settled;

    if (teardown?.unconfirmed !== undefined) {
      outcome = "unconfirmed";
      throw launchError("timeout", teardown.unconfirmed);
    }

    if (result.timedOut) {
      outcome = "timeout";
      throw launchError(
        "timeout",
        "native introspection exceeded its command deadline"
      );
    }

    if (
      unsupportedStandaloneDiagnostic(`${result.stderrTail}\n${result.stdout}`)
    ) {
      throw launchError("config", STANDALONE_UPGRADE);
    }

    if (result.exit !== 0 || result.truncated) {
      throw launchError("config", "native introspection failed");
    }

    try {
      const sources = parseJson(result.stdout);

      outcome = "ok";

      return sources;
    } catch {
      throw launchError("config", "native introspection returned invalid JSON");
    }
  } finally {
    // Covers the command and its own process-tree settlement; the response teardown is measured by the runner.
    steps?.push({
      step: "debug-config",
      elapsedMs: ports.clock.now() - started,
      budgetMs: remaining,
      outcome,
    });

    for (const file of [logPath, killLogPath(logPath)]) {
      try {
        ports.unlink(file);
      } catch {
        /* most runs write no kill log */
      }
    }
  }
};

const fetchModels = async (endpoint: string, timeoutMs: number) => {
  try {
    const response = await fetch(`${endpoint.replace(/\/$/u, "")}/models`, {
      redirect: "error",
      signal: AbortSignal.timeout(Math.max(1, Math.min(5000, timeoutMs))),
    });

    if (!response.ok || !response.body) {
      return null;
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;

    for (;;) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- stream chunks must be consumed in order; concurrency would reorder the cap.
      const part = await reader.read();

      if (part.done) {
        break;
      }

      const chunk: unknown = part.value;

      if (!types.isUint8Array(chunk)) {
        return null;
      }

      size += chunk.byteLength;

      if (size > 1024 * 1024) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- stream teardown must finish before returning the cap result.
        await reader.cancel();

        return null;
      }

      chunks.push(chunk);
    }

    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf-8"));

    if (!isRecord(value) || !Array.isArray(value["data"])) {
      return null;
    }

    const ids: string[] = [];

    for (const entry of value["data"]) {
      const id = row(entry)?.["id"];

      if (
        !isNonBlank(id) ||
        id.length > 1024 ||
        // A code unit below U+0020 is a control character.
        // oxlint-disable-next-line eslint/require-unicode-regexp -- code-unit check; `u` would reject astral ids.
        /[^ -￿]/.test(id)
      ) {
        return null;
      }

      ids.push(id);
    }

    return ids;
  } catch {
    return null;
  }
};

const gpuLockPath = () =>
  path.join(
    fs.realpathSync(os.tmpdir()),
    "dispatch-skills",
    ".locks",
    "opencode-local-gpu.lock"
  );

const GPU_LOCK_WAIT_MS = 30_000;
const GPU_LOCK_POLL_MS = 25;

/** Resolves to the release of the one lock that every local-model launch of this machine takes. */
export const acquireGpuLock = async (
  timeoutMs: number,
  file = gpuLockPath()
) => {
  const ports = nodeLockPorts();
  const { host } = ports;

  const wait = waiter(
    ports,
    Math.min(GPU_LOCK_WAIT_MS, timeoutMs),
    GPU_LOCK_POLL_MS
  );

  // The token separates two launches of one process.
  const ours = { host, pid: process.pid, token: crypto.randomUUID() };

  return await acquireLockFile(file, ours, ports, async ({ bytes, owner }) => {
    if (hasText(bytes) && owner?.host !== host) {
      throw new Error("gpu-lock-foreign-or-unverifiable");
    }

    if (owner && pidState(owner.pid) === "other-user") {
      throw new Error("gpu-lock-owner-unverifiable");
    }

    if (!(await wait())) {
      throw new Error("gpu-lock-timeout");
    }
  });
};

export interface PreparePorts {
  /** Null when the server is offline. */
  fetchModels: (endpoint: string) => Promise<readonly string[] | null>;
  /** Resolves to the release of the lock. */
  acquireGpuLock: () => Promise<() => void | Promise<void>>;
}

export const nodePreparePorts = (deadline: number): PreparePorts => ({
  fetchModels: async (endpoint: string) =>
    await fetchModels(endpoint, deadline - Date.now()),
  acquireGpuLock: async () => await acquireGpuLock(deadline - Date.now()),
});
