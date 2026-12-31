// OpenCode: a loopback endpoint gets a `/models` preflight, the GPU lock, and a WAN proxy trap; a remote endpoint skips all three.

import type { JsonObject } from "../lib/json.ts";
import { hasText, row } from "../lib/json.ts";
import { xdgDir } from "../lib/platform.ts";
import type { OsEnv } from "../lib/platform.ts";
import { addCounters } from "../lib/usage/counters.ts";
import type { Counters } from "../lib/usage/counters.ts";
import {
  COUNTER_FIELDS,
  mapCounters,
  transcriptRows,
} from "../lib/usage/read.ts";
import { flag } from "./flags.ts";
import {
  effectiveOpencodeSettings,
  LaunchError,
  readNativeOpencodeConfig,
  nodePreparePorts,
  STANDALONE_UPGRADE,
  STANDALONE_DEBUG,
  unsupportedStandaloneDiagnostic,
} from "./opencode-runtime.ts";
import type { PreparePorts } from "./opencode-runtime.ts";
import { localAppData, osDirname, osJoin } from "./os-path.ts";
import { PROXY_KEYS } from "./process-policy.ts";
import { failOutcome } from "./response.ts";
import type {
  Fault,
  LaunchRequest,
  Prelaunch,
  ProbeOutput,
  ProcessResult,
  SpecOf,
} from "./types.ts";

interface ProxyEnv {
  [name: string]: string;
}

const PROXY_TRAP = "http://127.0.0.1:0";

const VARIANT_UNAVAILABLE = /Variant unavailable/iu;
const MODEL_UNAVAILABLE = /Model unavailable/iu;

const modelValue = (model: string, effort?: string | null) =>
  hasText(effort) ? `${model}#${effort}` : model;

const NOOP_RELEASE = () => {
  /* no resources held */
};

const opencodeDesktopCandidates = (env: OsEnv) => {
  if (env.os === "darwin") {
    return ["/Applications/OpenCode.app/Contents/MacOS/opencode-cli-*"];
  }

  if (env.os === "win32") {
    return [
      localAppData(env, "Programs", "ai.opencode.desktop", "opencode-cli.exe"),
      localAppData(env, "Programs", "@opencode-aidesktop", "opencode-cli.exe"),
      localAppData(env, "OpenCode", "opencode-cli-*.exe"),
    ];
  }

  return ["/usr/lib/opencode/opencode-cli-*"];
};

/** `input` already excludes cache reads; undefined when a counter is malformed. */
const stepCounters = (event: JsonObject) => {
  const tokens = row(row(event["part"])?.["tokens"]);
  const cache = row(tokens?.["cache"]);

  return mapCounters(
    { ...tokens, cacheRead: cache?.["read"], cacheWrite: cache?.["write"] },
    COUNTER_FIELDS
  );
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
    retryAfterMs,
  };
};

const eventFault = ({
  capacity,
  auth,
  retryAfterMs,
}: ReturnType<typeof parseEvents>): Fault | null => {
  if (capacity) {
    return {
      cls: "capacity",
      ...(retryAfterMs !== undefined && { retryAfterMs }),
    };
  }

  return auth ? { cls: "auth" } : null;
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

export const prepareOpencode = async (
  { model, endpoint }: ReturnType<typeof effectiveOpencodeSettings>,
  ports: PreparePorts
): Promise<Prelaunch> => {
  const host = endpoint === null ? null : endpointHost(endpoint);

  if (endpoint === null || host === null || !isLocalHost(host)) {
    return { kind: "launch", env: {}, release: NOOP_RELEASE };
  }

  const models = await ports.fetchModels(endpoint);

  if (models === null) {
    return {
      kind: "fail",
      outcome: failOutcome(
        "model-not-loaded",
        `SERVER_OFFLINE: ${endpoint}/models did not answer`
      ),
    };
  }

  if (
    models.length === 0 ||
    (hasText(model) &&
      !models.includes(model.split("/").slice(1).join("/") || model))
  ) {
    return {
      kind: "fail",
      outcome: failOutcome(
        "model-not-loaded",
        `${endpoint} reports no models loaded`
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

const opencodeFault = (
  diagnostics: string,
  { effort, model }: LaunchRequest
): Fault | null => {
  if (unsupportedStandaloneDiagnostic(diagnostics)) {
    return {
      cls: "config",
      cause: `${STANDALONE_UPGRADE}. Shared-service fallback is disabled`,
    };
  }

  // The model exists; only the configured effort variant does not, so this is a config fault, not model-not-found.
  if (VARIANT_UNAVAILABLE.test(diagnostics) && hasText(effort)) {
    return {
      cls: "config",
      cause: `effort variant "${effort}" unavailable for ${model ?? "model"}`,
      retryWithoutEffort: true,
    };
  }

  // The provider no longer offers the model: resuming the session cannot help, so the next configured model runs.
  return MODEL_UNAVAILABLE.test(diagnostics)
    ? { cls: "model-not-found" }
    : null;
};

export const opencode: SpecOf<"opencode"> = {
  id: "opencode",
  invocationAttribution: { measured: "prefer-measured" },
  confirmTeardown: true,
  async resolveLaunch(binary, req, ports, steps) {
    try {
      const sources = await readNativeOpencodeConfig(
        binary,
        req,
        ports,
        req.timeoutMs,
        steps
      );

      const settings = effectiveOpencodeSettings(req.model, sources);

      return {
        kind: "launch",
        request: { ...req, model: settings.model },
        prepare: async (deadline) =>
          await prepareOpencode(settings, nodePreparePorts(deadline)),
      };
    } catch (error) {
      return {
        kind: "fail",
        outcome: failOutcome(
          error instanceof LaunchError ? error.cls : "config",
          String(error)
        ),
      };
    }
  },
  endsStep(line) {
    try {
      return row(JSON.parse(line))?.["type"] === "step_finish";
    } catch {
      return false;
    }
  },
  modes: [
    {
      id: "cli",
      candidates: (env) =>
        env.os === "win32"
          ? [
              "opencode.cmd",
              "opencode.exe",
              osJoin(env, env.home, ".opencode", "bin", "opencode.exe"),
            ]
          : ["opencode", osJoin(env, env.home, ".opencode", "bin", "opencode")],
    },
    {
      id: "desktop",
      candidates: opencodeDesktopCandidates,
    },
  ],
  sandbox: {
    inactive:
      /bwrap: [^\n]*(?:No permissions|Operation not permitted|setting up uid map)/iu,
    supported: (env) => env.bubblewrap,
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
      ...(hasText(req.model) ? ["-m", modelValue(req.model, req.effort)] : []),
      ...flag("--session", req.resume),
      "--",
      req.prompt,
    ];

    return req.sandbox ? bwrapArgv(req, inner) : inner;
  },
  report(stdout) {
    const events = parseEvents(stdout);
    const answer = events.errors.length > 0 ? "" : events.text;

    const diagnostics = ({ stderrTail }: ProcessResult) =>
      [stderrTail, ...events.errors].join("\n").trim();

    return {
      usage: events.counters && {
        counters: events.counters,
        covers: "launch",
        observed: true,
      },
      session: () => events.sessionId,
      answer,
      diagnostics,
      shown: diagnostics,
      // At exit 0 beside an answer, these words are only a log line.
      fault: (out, req) =>
        out.exit === 0 && answer !== ""
          ? null
          : opencodeFault(diagnostics(out), req),
      unnamed: () => eventFault(events),
    };
  },
};
