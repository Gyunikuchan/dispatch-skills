// Native introspection owns configuration precedence and effective permissions; raw settings never enter logs.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { types } from "node:util";

import { nodeErrorCode } from "../lib/fs-ext.ts";
import { isRecord, parseJson } from "../lib/json.ts";
import type { JsonObject, JsonValue } from "../lib/json.ts";
import { nodeProcess } from "./node-process.ts";
import {
  KILL_ESCALATION_MS,
  killLogPath,
  sanitizeEnv,
  startTreeKill,
  waitWithin,
} from "./process-policy.ts";
import type { DelegateRequest, LifecycleStep, ProcessResult } from "./types.ts";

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

const pause = async (ms: number) => {
  await delay(ms);
};

const hasContent = (value: JsonValue | null) =>
  value !== null &&
  value !== undefined &&
  value !== false &&
  value !== 0 &&
  value !== "";

const merge = (a: JsonObject, b: JsonObject) => {
  const out = { ...a };

  for (const [key, value] of Object.entries(b)) {
    out[key] =
      isRecord(out[key]) && isRecord(value) ? merge(out[key], value) : value;
  }

  return out;
};

type Introspect = (command: "config") => Promise<JsonValue>;

const LAUNCH_CLASSES = ["config", "timeout"] as const;

type LaunchClass = (typeof LAUNCH_CLASSES)[number];

const launchCode = (cls: LaunchClass) => `EOPENCODE_${cls.toUpperCase()}`;

/** The effective config stays unverified; the error code carries the delegate failure class. */
const launchError = (cls: LaunchClass, detail: string) =>
  Object.assign(
    new Error(
      `effective-config-unverified: ${cls === "timeout" ? "opencode-lifecycle-timeout: " : ""}${detail}`
    ),
    { code: launchCode(cls) }
  );

/** The delegate failure class of an unverified-config error, so no caller parses the message. */
export const launchErrorClass = (error: unknown) => {
  const code = nodeErrorCode(error);

  return LAUNCH_CLASSES.find((cls) => launchCode(cls) === code);
};

// oxlint-disable-next-line eslint/complexity -- effective-config resolution enumerates every agent/provider source; refactor deferred.
export const resolveEffectiveOpencodeLaunch = async (
  req: DelegateRequest,
  inspect: Introspect
) => {
  const sources = await inspect("config");

  if (!Array.isArray(sources)) {
    // oxlint-disable-next-line unicorn/prefer-type-error -- missing native config is an operational failure, not a type misuse; TypeError would misclassify it.
    throw launchError("config", "native config sources unavailable");
  }

  let config: JsonObject = {};

  for (const source of sources) {
    if (!isRecord(source)) {
      throw launchError("config", "unsupported native source");
    }

    const { type: sourceType } = source;

    if (
      typeof sourceType !== "string" ||
      !["document", "directory"].includes(sourceType)
    ) {
      throw launchError("config", "unsupported native source");
    }

    if (sourceType === "document") {
      const { info } = source;

      if (!isRecord(info)) {
        throw launchError("config", "source has no resolved settings");
      }

      config = merge(config, info);
    }
  }

  const model =
    req.model ?? (typeof config["model"] === "string" ? config["model"] : null);

  const providerId = model?.split("/")[0];

  const { providers: fromProviders, provider: fromProvider } = config;
  let providers: JsonObject;

  if (isRecord(fromProviders)) {
    providers = fromProviders;
  } else if (isRecord(fromProvider)) {
    providers = fromProvider;
  } else {
    providers = {};
  }

  const configured =
    providerId !== undefined && providerId !== ""
      ? providers[providerId]
      : undefined;

  const provider: JsonObject = isRecord(configured) ? configured : {};
  const { settings: providerSettings, options: providerOptions } = provider;
  let settings: JsonObject;

  if (isRecord(providerSettings)) {
    settings = providerSettings;
  } else if (isRecord(providerOptions)) {
    settings = providerOptions;
  } else {
    settings = {};
  }

  const endpoint =
    typeof settings["baseURL"] === "string" ? settings["baseURL"] : null;

  if (endpoint !== null && endpoint !== "") {
    const url = new URL(endpoint);

    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password
    ) {
      throw launchError("config", "unsupported endpoint");
    }
  }

  return {
    ...req,
    model,
    endpoint,
  };
};

export const nativeOpencodeIntrospection = (
  binary: string,
  req: DelegateRequest,
  env: Readonly<Record<string, string | undefined>>,
  budgetMs: number,
  steps?: LifecycleStep[]
) => {
  const inlineConfig = env["OPENCODE_CONFIG_CONTENT"];

  if (inlineConfig !== undefined && inlineConfig !== "") {
    throw launchError(
      "config",
      "inline config propagation requires an explicit user choice"
    );
  }

  const deadline = Date.now() + budgetMs;

  // oxlint-disable-next-line eslint/complexity -- bounded introspection retries have one branch per failure class; refactor deferred.
  return async (command: Parameters<Introspect>[0]) => {
    const remaining = Math.min(10_000, deadline - Date.now());

    if (remaining <= 0) {
      throw launchError("timeout", "preparation deadline expired");
    }

    const started = Date.now();
    let outcome: LifecycleStep["outcome"] = "ok";
    const commandDeadline = started + remaining;
    const settlementDeadline = commandDeadline + KILL_ESCALATION_MS;
    const logPath = `${req.logPath}.introspect-${command}`;

    const launch = {
      argv: [binary, ...STANDALONE_DEBUG, command],
      env: sanitizeEnv(env),
      stdin: null,
      cwd: req.cwd,
    };

    const child = nodeProcess.start(launch, {
      logPath,
      capBytes: 1024 * 1024,
    });

    let killerDone: Promise<ProcessResult> | undefined;
    let teardownStartFailed = false;
    let timedOut = false;

    const timer = setTimeout(() => {
      if (child.pid <= 1) {
        return;
      }

      timedOut = true;

      try {
        killerDone =
          startTreeKill(
            nodeProcess,
            process.platform,
            child.pid,
            launch,
            logPath,
            "SIGKILL"
          ) ?? undefined;
      } catch {
        teardownStartFailed = true;
      }
    }, remaining);

    try {
      const result = await waitWithin(
        child.done,
        Math.max(0, settlementDeadline - Date.now())
      );

      clearTimeout(timer);

      const commandTimedOut =
        timedOut ||
        (child.pid > 1 && Date.now() > commandDeadline) ||
        result?.timedOut === true;

      if (!result) {
        throw launchError(
          "timeout",
          "native introspection process exit unconfirmed after bounded teardown"
        );
      }

      const killerResult = killerDone
        ? await waitWithin(
            killerDone,
            Math.max(0, settlementDeadline - Date.now())
          )
        : null;

      if (killerDone && !killerResult) {
        throw launchError(
          "timeout",
          "OpenCode teardown process exit unconfirmed after bounded teardown"
        );
      }

      if (
        teardownStartFailed ||
        (killerResult !== null && killerResult.exit !== 0)
      ) {
        throw launchError(
          "timeout",
          "OpenCode process-tree teardown did not confirm exit within the bounded deadline"
        );
      }

      if (
        child.pid > 1 &&
        process.platform !== "win32" &&
        nodeProcess.settleGroup
      ) {
        const grace = Math.max(
          0,
          Math.min(KILL_ESCALATION_MS, settlementDeadline - Date.now())
        );

        const confirmed = await nodeProcess.settleGroup(child.pid, grace);

        if (!confirmed) {
          throw launchError(
            "timeout",
            "process group exit unconfirmed; retain the worktree and verify process exit before cleanup"
          );
        }
      }

      if (commandTimedOut) {
        throw launchError(
          "timeout",
          "native introspection exceeded its command deadline"
        );
      }

      if (
        unsupportedStandaloneDiagnostic(
          `${result.stderrTail}\n${result.stdout}`
        )
      ) {
        throw launchError("config", STANDALONE_UPGRADE);
      }

      if (result.exit !== 0 || result.truncated) {
        throw launchError("config", "native introspection failed");
      }

      try {
        return parseJson(result.stdout);
      } catch {
        throw launchError(
          "config",
          "native introspection returned invalid JSON"
        );
      }
    } catch (error) {
      const reason = String(error);

      if (/exit unconfirmed|did not confirm exit/u.test(reason)) {
        outcome = "unconfirmed";
      } else if (launchErrorClass(error) === "timeout") {
        outcome = "timeout";
      } else {
        outcome = "failed";
      }

      throw error;
    } finally {
      clearTimeout(timer);

      // Covers the command and its own process-tree settlement; the response teardown is measured by the runner.
      steps?.push({
        step: `debug-${command}`,
        elapsedMs: Date.now() - started,
        budgetMs: remaining,
        outcome,
      });

      for (const file of [logPath, killLogPath(logPath)]) {
        try {
          fs.unlinkSync(file);
        } catch {
          /* no credential-bearing introspection capture retained */
        }
      }
    }
  };
};

export const fetchModels = async (endpoint: string, timeoutMs = 5000) => {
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

    for (const row of value["data"]) {
      if (
        !isRecord(row) ||
        typeof row["id"] !== "string" ||
        !row["id"].trim() ||
        row["id"].length > 1024 ||
        // A code unit below U+0020 is a control character.
        // oxlint-disable-next-line eslint/require-unicode-regexp -- code-unit check; `u` would reject astral ids.
        /[^ -￿]/.test(row["id"])
      ) {
        return null;
      }

      ids.push(row["id"]);
    }

    return ids;
  } catch {
    return null;
  }
};

interface Owner {
  host: string;
  pid: number;
  token: string;
}

const gpuLockPath = () =>
  path.join(
    fs.realpathSync(os.tmpdir()),
    "dispatch-skills",
    ".locks",
    "opencode-local-gpu.lock"
  );

export const acquireGpuLock = async (
  timeoutMs = 30_000,
  file = gpuLockPath()
) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });

  const owner: Owner = {
    host: os.hostname(),
    pid: process.pid,
    token: crypto.randomUUID(),
  };

  const guard = `${file}.guard`;
  const deadline = Date.now() + Math.max(0, Math.min(30_000, timeoutMs));

  const guardOnce = () => {
    try {
      return fs.openSync(guard, "wx", 0o600);
    } catch (error) {
      if (nodeErrorCode(error) === "EEXIST") {
        return null;
      }

      throw error;
    }
  };

  for (;;) {
    const fd = guardOnce();
    let acquired = false;

    if (fd !== null) {
      try {
        let prior: JsonValue = null;

        try {
          prior = parseJson(fs.readFileSync(file, "utf-8"));
        } catch (error) {
          if (nodeErrorCode(error) !== "ENOENT") {
            throw new Error("gpu-lock-unverifiable", { cause: error });
          }
        }

        if (hasContent(prior)) {
          const held: JsonObject = isRecord(prior) ? prior : {};

          const { host, pid, token } = {
            host: held["host"],
            pid: held["pid"],
            token: held["token"],
          };

          if (
            host !== owner.host ||
            typeof pid !== "number" ||
            !Number.isInteger(pid) ||
            pid <= 0 ||
            typeof token !== "string" ||
            !token
          ) {
            throw new Error("gpu-lock-foreign-or-unverifiable");
          }

          try {
            process.kill(pid, 0);
          } catch (error) {
            if (nodeErrorCode(error) === "ESRCH") {
              fs.unlinkSync(file);
              prior = null;
            } else {
              throw new Error("gpu-lock-owner-unverifiable", { cause: error });
            }
          }
        }

        if (!hasContent(prior)) {
          fs.writeFileSync(file, JSON.stringify(owner), {
            flag: "wx",
            mode: 0o600,
          });
          acquired = true;
        }
      } finally {
        fs.closeSync(fd);
        fs.unlinkSync(guard);
      }
    }

    if (acquired) {
      let released = false;
      let pending: Promise<void> | null = null;

      return async () => {
        if (released) {
          return;
        }

        pending ??= (async () => {
          const until = Date.now() + 30_000;
          let releaseFd: number | null = null;

          while (releaseFd === null) {
            releaseFd = guardOnce();

            if (releaseFd !== null) {
              break;
            }

            if (Date.now() >= until) {
              throw new Error("gpu-lock-release-guard-unavailable");
            }

            // oxlint-disable-next-line eslint/no-await-in-loop -- lock acquisition is a bounded sequential poll.
            await pause(Math.min(25, until - Date.now()));
          }

          try {
            try {
              const current = parseJson(fs.readFileSync(file, "utf-8"));

              if (current === null) {
                throw new Error("gpu-lock-unverifiable");
              }

              if (isRecord(current) && current["token"] === owner.token) {
                fs.unlinkSync(file);
              }
            } catch (error) {
              if (nodeErrorCode(error) !== "ENOENT") {
                throw error;
              }
            }

            released = true;
          } finally {
            fs.closeSync(releaseFd);
            fs.unlinkSync(guard);
          }
          // oxlint-disable-next-line promise/prefer-await-to-callbacks -- catch clears the cached pending slot before rethrow; await alone cannot reset it.
        })().catch((error: unknown) => {
          pending = null;
          throw error;
        });

        await pending;
      };
    }

    if (Date.now() >= deadline) {
      throw new Error("gpu-lock-timeout");
    }

    // oxlint-disable-next-line eslint/no-await-in-loop -- release retries are a bounded sequential poll.
    await pause(Math.min(25, deadline - Date.now()));
  }
};

/** Prepare ports bounded by the delegate deadline; the runner hands them to a spec's `prepare`. */
export const nodePreparePorts = (deadline: number) => ({
  fetchModels: async (endpoint: string) =>
    await fetchModels(endpoint, deadline - Date.now()),
  acquireGpuLock: async () => await acquireGpuLock(deadline - Date.now()),
});
