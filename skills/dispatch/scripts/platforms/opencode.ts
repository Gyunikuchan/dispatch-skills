// OpenCode: v2-only argv `run --auto --format json [-m model[#effort]] -- <prompt>` on the default agent;
// `Variant unavailable` asks the runner to rerun once without effort. A loopback
// endpoint gets a `/models` preflight, the GPU lock, and a WAN proxy trap; a remote endpoint skips all three.
// Bubblewrap sandbox on Linux only; elsewhere `sandbox: true` is `sandbox-unsupported`.

import type { JsonObject } from "../lib/json.ts";
import { hasText, isCount } from "../lib/json.ts";
import { xdgDir } from "../lib/platform.ts";
import { validSessionId } from "../lib/session.ts";
import { row, transcriptRows } from "../lib/usage/read.ts";
import { addCounters } from "../lib/usage/rows.ts";
import type { Counters } from "../lib/usage/rows.ts";
import {
  effectiveOpencodeLaunch,
  launchErrorClass,
  readNativeOpencodeConfig,
  nodePreparePorts,
  STANDALONE_UPGRADE,
  STANDALONE_DEBUG,
  unsupportedStandaloneDiagnostic,
} from "./opencode-runtime.ts";
import type { PreparePorts } from "./opencode-runtime.ts";
import { osDirname, osJoin } from "./os-path.ts";
import { classifyFailure, exitDetail, failOutcome } from "./response.ts";
import type {
  LaunchRequest,
  OsEnv,
  Prelaunch,
  ProbeOutput,
  ProcessResult,
  RunOutcome,
  SpecOf,
} from "./types.ts";

interface ProxyEnv {
  [name: string]: string;
}

export const PROXY_TRAP = "http://127.0.0.1:0";

const PROXY_KEYS = [
  "HTTP_PROXY",
  "http_proxy",
  "HTTPS_PROXY",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
];

const VARIANT_UNAVAILABLE = /Variant unavailable/iu;
const MODEL_UNAVAILABLE = /Model unavailable/iu;

/** OpenCode model value: `P/M#E` with effort, otherwise `P/M`. */
const modelValue = (model: string, effort?: string | null) =>
  effort !== undefined && effort !== null && effort !== ""
    ? `${model}#${effort}`
    : model;

const NOOP_RELEASE = () => {
  /* no resources held */
};

const opencodeDesktopCandidates = (env: OsEnv) => {
  if (env.os === "darwin") {
    return ["/Applications/OpenCode.app/Contents/MacOS/opencode-cli-*"];
  }

  if (env.os === "win32") {
    return [
      osJoin(
        env,
        env.home,
        "AppData",
        "Local",
        "OpenCode",
        "opencode-cli-*.exe"
      ),
    ];
  }

  return ["/usr/lib/opencode/opencode-cli-*"];
};

/** The tokens of one `step_finish` event, whose `input` already excludes cache reads; undefined when a counter is malformed. */
const stepCounters = (event: JsonObject): Counters | undefined => {
  const tokens = row(row(event["part"])?.["tokens"]);
  const input = tokens?.["input"];
  const output = tokens?.["output"];

  if (!tokens || !isCount(input) || !isCount(output)) {
    return undefined;
  }

  const cache = row(tokens["cache"]);
  const counters: Counters = { input, output };

  for (const [key, value] of [
    ["reasoning", tokens["reasoning"]],
    ["cacheRead", cache?.["read"]],
    ["cacheWrite", cache?.["write"]],
  ] as const) {
    if (value === undefined) {
      continue;
    }

    if (!isCount(value)) {
      return undefined;
    }

    counters[key] = value;
  }

  return counters;
};

/** JSON mode: text replies and failure messages come only from their own events; tool and reasoning payloads never classify. */
// oxlint-disable-next-line eslint/complexity -- JSONL event classifier has one branch per OpenCode event type; refactor deferred.
const parseEvents = (raw: string) => {
  const texts: string[] = [];
  const errors: string[] = [];

  let previousTextPartId: string | undefined;
  let sessionId: string | null = null;
  let capacity = false;
  let auth = false;
  let retryAfterMs: number | undefined;
  let counters: Counters | undefined;
  // A malformed line or step leaves the total unknown.
  let measurable = true;

  for (const event of transcriptRows(raw)) {
    if (!event) {
      measurable &&= event !== undefined;
      continue;
    }

    if (event["type"] === "step_finish") {
      const step = stepCounters(event);
      measurable &&= step !== undefined;
      counters = step && (counters ? addCounters(counters, step) : step);
    }

    if (typeof event["sessionID"] === "string") {
      sessionId = event["sessionID"];
    }

    if (event["type"] === "text") {
      const part = row(event["part"]);
      const text = part?.["text"];

      if (typeof text === "string") {
        const id = part?.["id"];
        const partId = typeof id === "string" ? id : undefined;

        if (texts.length && partId !== previousTextPartId) {
          texts.push("\n");
        }

        texts.push(text);
        previousTextPartId = partId;
      }
    }

    if (event["type"] === "error") {
      const error = row(event["error"]);
      const message = error?.["message"] ?? event["message"];
      errors.push(
        typeof message === "string" ? message : "OpenCode reported an error"
      );

      if (
        error?.["type"] === "provider.rate-limit" ||
        error?.["status"] === 429
      ) {
        capacity = true;
        const delay = error["retryAfterMs"];

        if (typeof delay === "number" && Number.isFinite(delay) && delay > 0) {
          retryAfterMs = delay;
        }
      }

      if (error?.["type"] === "provider.auth" || error?.["status"] === 401) {
        auth = true;
      }
    }
  }

  return {
    text: texts.join("").trim(),
    errors,
    sessionId,
    capacity,
    auth,
    counters: measurable ? counters : undefined,
    ...(!(retryAfterMs === undefined) && { retryAfterMs }),
  };
};

/** The class a failure event alone shows; a reply with no recognized diagnostic is `empty-output`. */
const eventFailure = (events: { capacity: boolean; auth: boolean }) => {
  if (events.capacity) {
    return "capacity";
  }

  return events.auth ? "auth" : "empty-output";
};

/** Loopback hosts only: a LAN or remote host is not "local" for the WAN trap. */
const isLocalHost = (host: string) => {
  const bare = host.replaceAll(/^\[|\]$/gu, "").toLowerCase();

  return (
    bare === "localhost" ||
    bare === "::1" ||
    bare.endsWith(".localhost") ||
    /^127(?:\.\d{1,3}){3}$/u.test(bare)
  );
};

const endpointHost = (endpoint: string) => {
  try {
    return new URL(endpoint).hostname;
  } catch {
    return null;
  }
};

/** Bubblewrap: read-only root, private /tmp, writable `cwd` and OpenCode state; a brief directory inside `cwd` is re-bound read-only. */
export const bwrapArgv = (
  req: Pick<LaunchRequest, "osEnv" | "cwd" | "briefFile">,
  inner: readonly string[]
) => {
  const { home } = req.osEnv;
  const { xdg } = req.osEnv;

  const state = (["data", "cache", "state"] as const).map(
    (kind) => `${xdgDir(kind, home, xdg?.[kind])}/opencode`
  );

  const briefDir = hasText(req.briefFile) ? [osDirname(req.briefFile)] : [];

  return [
    "bwrap",
    "--unshare-user",
    "--unshare-ipc",
    "--unshare-pid",
    "--unshare-uts",
    "--ro-bind",
    "/",
    "/",
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    "--tmpfs",
    "/tmp",
    "--tmpfs",
    "/run",
    "--bind",
    req.cwd,
    req.cwd,
    ...briefDir.flatMap((dir) => ["--ro-bind", dir, dir]),
    ...state.flatMap((dir) => ["--bind", dir, dir]),
    "--die-with-parent",
    "--chdir",
    req.cwd,
    "--",
    ...inner,
  ];
};

export const prepareOpencode: (
  req: LaunchRequest,
  ports: PreparePorts
) => Promise<Prelaunch> = async (req, ports) => {
  const host = hasText(req.endpoint) ? endpointHost(req.endpoint) : null;

  if (!hasText(req.endpoint) || host === null || !isLocalHost(host)) {
    return { kind: "launch", env: {}, release: NOOP_RELEASE };
  }

  const models = await ports.fetchModels(req.endpoint);

  if (models === null) {
    return {
      kind: "fail",
      outcome: failOutcome(
        "model-not-loaded",
        `SERVER_OFFLINE: ${req.endpoint}/models did not answer`
      ),
    };
  }

  if (
    models.length === 0 ||
    (hasText(req.model) &&
      !models.includes(req.model.split("/").slice(1).join("/") || req.model))
  ) {
    return {
      kind: "fail",
      outcome: failOutcome(
        "model-not-loaded",
        `${req.endpoint} reports no models loaded`
      ),
    };
  }

  let release: () => void | Promise<void>;

  try {
    release = await ports.acquireGpuLock();
  } catch (error) {
    return { kind: "fail", outcome: failOutcome("timeout", String(error)) };
  }

  // Local dispatch has no legitimate WAN use: every proxy points at a dead port, with only the backend exempt.
  const exempt = [...new Set([host, "localhost", "127.0.0.1", "::1"])].join(
    ","
  );

  const env: ProxyEnv = { NO_PROXY: exempt, no_proxy: exempt };

  for (const key of PROXY_KEYS) {
    env[key] = PROXY_TRAP;
  }

  return { kind: "launch", env, release };
};

const standaloneFailure = (output: ProbeOutput) => {
  if (hasText(output.errorCode)) {
    return "probe-error";
  }

  if (unsupportedStandaloneDiagnostic(`${output.stderr}\n${output.stdout}`)) {
    return "unsupported-version";
  }

  if (output.exit !== 0 || output.stdoutTruncated === true) {
    return "config-error";
  }

  try {
    return Array.isArray(JSON.parse(output.stdout)) ? null : "config-error";
  } catch {
    return "config-error";
  }
};

const hasAllBindSources = (
  args: readonly string[],
  exists: (path: string) => boolean
) => {
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--bind" || args[index] === "--ro-bind") {
      const source = args[index + 1];

      if (source === undefined || !exists(source)) {
        return false;
      }

      index += 2;
    }

    if (args[index] === "--") {
      break;
    }
  }

  return true;
};

const opencodeOutcome = (
  out: ProcessResult,
  req: LaunchRequest,
  events: ReturnType<typeof parseEvents>
): RunOutcome => {
  const diagnostics = [out.stderrTail, ...events.errors].join("\n").trim();

  if (out.exit === 0 && !events.errors.length && events.text) {
    return {
      status: "ok",
      text: events.text,
      sessionId: validSessionId(events.sessionId),
    };
  }

  const detail = exitDetail("opencode", out.exit, diagnostics);

  if (unsupportedStandaloneDiagnostic(diagnostics)) {
    return failOutcome(
      "config",
      `${STANDALONE_UPGRADE}. Shared-service fallback is disabled.`
    );
  }

  // The model exists; only the configured effort variant does not, so this is a config fault, not model-not-found.
  if (VARIANT_UNAVAILABLE.test(diagnostics) && hasText(req.effort)) {
    return {
      status: "fail",
      cls: "config",
      detail: `effort variant "${req.effort}" unavailable for ${req.model ?? "model"}; ${detail}`,
      retryWithoutEffort: true,
    };
  }

  // The provider no longer offers the model: resuming the session cannot help, so the next configured model runs.
  if (MODEL_UNAVAILABLE.test(diagnostics)) {
    return failOutcome("model-not-found", detail);
  }

  const cls = classifyFailure(diagnostics) ?? eventFailure(events);

  if (cls === "capacity" && events.retryAfterMs !== undefined) {
    return { status: "fail", cls, detail, retryAfterMs: events.retryAfterMs };
  }

  return failOutcome(cls, detail);
};

export const opencode: SpecOf<"opencode"> = {
  id: "opencode",
  invocationAttribution: { measured: "prefer-measured" },
  confirmTeardown: true,
  async resolveLaunch(binary, req, env, steps) {
    try {
      const sources = await readNativeOpencodeConfig(
        binary,
        req,
        env,
        req.timeoutMs,
        steps
      );

      return {
        kind: "launch",
        request: effectiveOpencodeLaunch(req, sources),
      };
    } catch (error) {
      return {
        kind: "fail",
        outcome: failOutcome(
          launchErrorClass(error) ?? "config",
          String(error)
        ),
      };
    }
  },
  stepEvent(line) {
    try {
      const type = row(JSON.parse(line))?.["type"];

      if (type === "step_start") {
        return "step-start";
      }

      if (type === "step_finish") {
        return "step-end";
      }

      return null;
    } catch {
      return null;
    }
  },
  modes: [
    {
      id: "cli",
      candidates: (env) => [
        env.os === "win32" ? "opencode.cmd" : "opencode",
        env.os === "win32"
          ? "opencode.exe"
          : osJoin(env, env.home, ".opencode", "bin", "opencode"),
      ],
    },
    {
      id: "desktop",
      candidates: (env) => opencodeDesktopCandidates(env),
    },
    {
      id: "vscode",
      candidates: (env) => [
        osJoin(
          env,
          env.home,
          ".vscode",
          "extensions",
          "sst-dev.opencode-*",
          "bin",
          env.os === "win32" ? "opencode.exe" : "opencode"
        ),
      ],
    },
  ],
  sandbox: {
    inactive:
      /bwrap: [^\n]*(?:No permissions|Operation not permitted|setting up uid map)/iu,
    supported: (env) => env.os === "linux" && env.bubblewrap,
    check: {
      toolMissing: (env) => env.os === "linux" && !env.bubblewrap,
      argv(cwd, osEnv, exists) {
        // The launch binds `cwd` writable, so a missing `cwd` fails the check.
        const argv = bwrapArgv({ cwd, osEnv, briefFile: null }, ["true"]);

        return hasAllBindSources(argv.slice(1), exists) ? argv : null;
      },
      remediation: "Check bubblewrap and OpenCode state directories.",
    },
  },
  probe: {
    commands: ["config", "agents"].map((c) => [...STANDALONE_DEBUG, c]),
    stdoutCapBytes: 1024 * 1024,
    failure: standaloneFailure,
    upgrade: "Upgrade OpenCode to a release with standalone mode.",
  },
  modeCascadeOn: [],
  outputCapBytes: 64 * 1024 * 1024,
  argv(req) {
    // Standalone owns the server lifecycle; `--pure` and `--variant` are v1-only and never emitted.
    const inner = [
      req.binary,
      "--standalone",
      "run",
      "--auto",
      "--format",
      "json",
    ];

    if (hasText(req.model)) {
      inner.push("-m", modelValue(req.model, req.effort));
    }

    if (hasText(req.resume)) {
      inner.push("--session", req.resume);
    }

    inner.push("--", req.prompt);

    return {
      argv: req.sandbox ? bwrapArgv(req, inner) : inner,
      stdin: null,
      env: {},
      cwd: req.cwd,
    };
  },
  report(stdout) {
    const events = parseEvents(stdout);

    return {
      usage: events.counters && {
        counters: { ...events.counters, reasoningInOutput: false },
        covers: "launch",
        observed: true,
      },
      session: () => validSessionId(events.sessionId),
      outcome: (out, req) => opencodeOutcome(out, req, events),
    };
  },
  prepare: async (req, deadline) =>
    await prepareOpencode(req, nodePreparePorts(deadline)),
};
