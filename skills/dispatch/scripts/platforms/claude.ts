// Claude Code: headless `acceptEdits`, with unanswerable prompts denied.

import { hasText, isCount, isRecord, parseJson, row } from "../lib/json.ts";
import type { JsonObject, JsonValue } from "../lib/json.ts";
import type { OsEnv } from "../lib/platform.ts";
import { validSessionId } from "../lib/session-id.ts";
import {
  claudeCacheSplit,
  claudeCounters,
  ownCacheSplit,
} from "../lib/usage/claude.ts";
import { addCounters, pickCounters } from "../lib/usage/counters.ts";
import type { MeasuredUsage } from "../lib/usage/launch-usage.ts";
import { cacheSplit, mapCounters } from "../lib/usage/read.ts";
import type { FieldMap } from "../lib/usage/read.ts";
import { flag, sessionFlags } from "./flags.ts";
import { inEditorExtensions, localAppData, osJoin } from "./os-path.ts";
import { classifyFailure, isSandboxUnsupported } from "./response.ts";
import type { Fault, ProcessResult, SpecOf, StdoutUsage } from "./types.ts";

const SANDBOX_SETTINGS = JSON.stringify({ sandbox: { enabled: true } });

/** The flags that a refusal of `SANDBOX_SETTINGS` can name. */
const SANDBOX_FLAGS = ["settings", "sandbox"];

/** The words of a refused option; a run that exits 0 may use the milder default words in a mere warning. */
const OPTION_REJECTED = ["unknown", "unrecognized", "unsupported", "invalid"];

/** The work brief, not argv, carries any no-subagent rule. */
const ALLOWED_TOOLS = "Bash,Read,Edit,Write,NotebookEdit";

// Web tools bypass the sandbox Bash network allowlist, so only unsandboxed runs get them.
const WEB_TOOLS = ",WebFetch,WebSearch";

const MODEL_NOT_FOUND = /selected model|model\b[^\n]*\bnot found/iu;

// `--permission-prompts` arrived in 2.1.259; an older install rejects it as an unknown option.
const CLI_OUTDATED =
  /claude_code_version_too_old|Claude Code \S+ does not support this model|unknown option '--permission-prompts'/iu;

const SANDBOX_INACTIVE = /Sandbox disabled[^\n]*not active/iu;

const ADVISORY = new RegExp(
  `^[^\\n]*${SANDBOX_INACTIVE.source}[^\\n]*$`,
  "gimu"
);

const exe = (env: OsEnv) => (env.os === "win32" ? ".exe" : "");

const claudeDesktopCandidates = (env: OsEnv) => {
  if (env.os === "darwin") {
    return [
      "/Applications/Claude.app/Contents/Resources/claude-code/claude",
      osJoin(
        env,
        env.home,
        "Applications/Claude.app/Contents/Resources/claude-code/claude"
      ),
    ];
  }

  if (env.os === "win32") {
    const family = "Claude_pzs8sxrjxfjjc";
    const roaming = osJoin(env, env.home, "AppData", "Roaming", "Claude");

    const inDataFolder = (folder: string, ...layout: string[]) =>
      osJoin(env, folder, "claude-code", ...layout, "claude.exe");

    // NOTE: current installs use `<version>\<hash>`; older ones have `<version>` only.
    return [
      inDataFolder(localAppData(env, "Claude-Data", family), "*", "*"),
      inDataFolder(localAppData(env, "Claude-Data"), "*", "*"),
      inDataFolder(roaming, "*", "*"),
      inDataFolder(roaming, "*"),
      inDataFolder(
        localAppData(
          env,
          "Packages",
          family,
          "LocalCache",
          "Roaming",
          "Claude"
        ),
        "*",
        "*"
      ),
    ];
  }

  return [];
};

const MODEL_USAGE_FIELDS: FieldMap = {
  input: "inputTokens",
  output: "outputTokens",
  cacheRead: "cacheReadInputTokens",
  cacheWrite: "cacheCreationInputTokens",
  reasoning: "thinkingTokens",
};

/** Undefined when a model's counters are malformed. */
const sessionUsage = (
  models: JsonObject,
  usage: unknown
): MeasuredUsage | undefined => {
  const names = Object.keys(models);

  const parts = Object.entries(models).flatMap(([name, value]) => {
    const part = mapCounters(value, MODEL_USAGE_FIELDS);

    if (!part) {
      return [];
    }

    const split = row(row(value)?.["cacheCreation"]);

    if (split) {
      cacheSplit(
        part,
        split["ephemeral5mInputTokens"],
        split["ephemeral1hInputTokens"]
      );
    }

    claudeCacheSplit(part, value);

    return [{ name, part }];
  });

  if (parts.length !== names.length) {
    return undefined;
  }

  // A lone model owns the whole `usage`, so its per-TTL split applies when the totals agree.
  const [lone, ...others] = parts;

  if (lone && others.length === 0) {
    ownCacheSplit(lone.part, usage);
  }

  const total: MeasuredUsage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    actualModels: names,
    models: Object.fromEntries(
      parts.map(({ name, part }) => [name, pickCounters(part)])
    ),
  };

  for (const { part } of parts) {
    addCounters(total, part);
  }

  return Object.values(total).some((v) => typeof v === "number" && !isCount(v))
    ? undefined
    : total;
};

const stdoutUsage = (result: JsonObject): StdoutUsage | undefined => {
  const models = row(result["modelUsage"]);

  if (models && Object.keys(models).length > 0) {
    const counters = sessionUsage(models, result["usage"]);

    return counters && { counters, covers: "session" };
  }

  const counters = claudeCounters(result["usage"]);

  return counters && { counters, covers: "launch" };
};

const parseEnvelope = (stdout: string) => {
  const trimmed = stdout.trim();

  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
    return null;
  }

  let parsed: JsonValue;

  try {
    parsed = parseJson(trimmed);
  } catch {
    return null;
  }

  const record = Array.isArray(parsed)
    ? parsed.findLast((entry) => isRecord(entry) && entry["type"] === "result")
    : parsed;

  if (!isRecord(record)) {
    return null;
  }

  const status = record["api_error_status"];

  let text = "";

  if (typeof record["result"] === "string") {
    text = record["result"];
  } else if (typeof record["error"] === "string") {
    text = record["error"];
  }

  return {
    usage: record["type"] === "result" ? stdoutUsage(record) : undefined,
    text: text.trim(),
    sessionId:
      typeof record["session_id"] === "string" ? record["session_id"] : null,
    isError: record["is_error"] === true,
    subtype: typeof record["subtype"] === "string" ? record["subtype"] : null,
    status:
      typeof status === "number" && Number.isInteger(status) ? status : null,
    code:
      typeof record["api_error_code"] === "string"
        ? record["api_error_code"]
        : null,
  };
};

type Envelope = ReturnType<typeof parseEnvelope>;

const claudeFailed = (out: ProcessResult, envelope: Envelope) =>
  out.exit !== 0 || envelope?.isError === true;

const claudeDiagnostics = (out: ProcessResult, envelope: Envelope) =>
  claudeFailed(out, envelope)
    ? `${out.stderrTail}\n${out.stdout}`
    : out.stderrTail;

const claudeFault = (out: ProcessResult, envelope: Envelope): Fault | null => {
  const failed = claudeFailed(out, envelope);
  const diagnostics = claudeDiagnostics(out, envelope);
  const cls = failed ? null : classifyFailure(diagnostics);

  if (cls !== null) {
    return { cls };
  }

  if (
    isSandboxUnsupported(
      out.stderrTail.replaceAll(ADVISORY, ""),
      SANDBOX_FLAGS,
      failed ? undefined : OPTION_REJECTED
    )
  ) {
    return { cls: "sandbox-unsupported" };
  }

  if (!failed) {
    return null;
  }

  if (
    envelope?.code === "claude_code_version_too_old" ||
    CLI_OUTDATED.test(diagnostics)
  ) {
    return { cls: "cli-outdated" };
  }

  return envelope?.status === 404 || MODEL_NOT_FOUND.test(diagnostics)
    ? { cls: "model-not-found" }
    : null;
};

export const claude: SpecOf<"claude"> = {
  id: "claude",
  modes: [
    {
      id: "cli",
      candidates: (env) => [
        env.os === "win32" ? "claude.exe" : "claude",
        ...(env.os === "win32" ? ["claude.cmd"] : []),
        osJoin(env, env.home, ".local", "bin", `claude${exe(env)}`),
        osJoin(env, env.home, ".claude", "local", `claude${exe(env)}`),
      ],
    },
    {
      id: "desktop",
      candidates: claudeDesktopCandidates,
    },
    {
      id: "vscode",
      candidates: (env) =>
        inEditorExtensions(
          env,
          "anthropic.claude-code-*",
          "resources",
          "native-binary",
          `claude${exe(env)}`
        ),
    },
  ],
  sandbox: {
    inactive: SANDBOX_INACTIVE,

    // Seatbelt on macOS, Bubblewrap on Linux/WSL2; native Windows has none.
    supported: (env) => env.os !== "win32",
  },
  modeCascadeOn: [],

  silentUntilExit: true,

  // NOTE: claude never idle-stops, so a stopped launch resumes the preset session id.
  presetsSession: true,
  argv: (req) => [
    req.binary,
    "-p",
    req.prompt,
    "--output-format",
    "json",
    "--permission-mode",
    "acceptEdits",
    "--permission-prompts",
    "none",
    "--allowedTools",
    req.sandbox ? ALLOWED_TOOLS : ALLOWED_TOOLS + WEB_TOOLS,
    ...sessionFlags(req),
    ...flag("--model", req.model),
    ...flag("--effort", req.effort),
    ...(req.sandbox ? ["--settings", SANDBOX_SETTINGS] : []),
  ],
  report(stdout) {
    const envelope = parseEnvelope(stdout);

    return {
      usage: envelope?.usage,
      // An unsafe id is no id here, so a stopped launch still falls back to its preset.
      session: (ids) =>
        validSessionId(envelope?.sessionId) ??
        (ids.stoppedEarly === true ? (ids.sessionPreset ?? null) : null),
      answer:
        envelope?.isError === true ? "" : (envelope?.text ?? stdout.trim()),
      diagnostics: (out) => claudeDiagnostics(out, envelope),
      shown: (out) =>
        claudeFailed(out, envelope) && hasText(envelope?.text)
          ? envelope.text
          : out.stderrTail,
      fault: (out) => claudeFault(out, envelope),
    };
  },
};
