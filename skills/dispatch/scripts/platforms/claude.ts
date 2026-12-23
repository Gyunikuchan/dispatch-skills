// Claude Code (spec §6.1): headless `acceptEdits` with unanswerable prompts denied (needs 2.1.259+);
// sandbox via `--settings`; native Windows reports the sandbox inactive → `sandbox-unsupported`.

import { isRecord, parseJson } from "../lib/json.ts";
import type { JsonObject, JsonValue } from "../lib/json.ts";
import { validSessionId } from "../lib/session.ts";
import { boundModels } from "../lib/usage/bands.ts";
import {
  CLAUDE_FIELDS,
  claudeCacheSplit,
  ownCacheSplit,
} from "../lib/usage/claude.ts";
import { cacheSplit, count, mapCounters, row } from "../lib/usage/read.ts";
import type { FieldMap } from "../lib/usage/read.ts";
import { addCounters, soleModelUsage } from "../lib/usage/rows.ts";
import type { MeasuredUsage } from "../lib/usage/rows.ts";
import { osJoin } from "./os-path.ts";
import {
  classifyFailure,
  exitDetail,
  extractCleanResponse,
  extractSessionId,
  failOutcome,
  isSandboxUnsupported,
} from "./response.ts";
import type {
  OsEnv,
  ProcessResult,
  RunOutcome,
  SpecOf,
  StdoutUsage,
} from "./types.ts";

const SANDBOX_SETTINGS = JSON.stringify({ sandbox: { enabled: true } });

/** Headless tool set, comma-joined as one `--allowedTools` value; the work brief, not argv, carries any no-subagent rule. */
const ALLOWED_TOOLS = "Bash,Read,Edit,Write,NotebookEdit";

// Web tools bypass the sandbox Bash network allowlist, so only unsandboxed runs get them.
const WEB_TOOLS = ",WebFetch,WebSearch";

const MODEL_NOT_FOUND = /selected model|model\b[^\n]*\bnot found/iu;

// `--permission-prompts` arrived in 2.1.259; an older install rejects it as an unknown option.
const CLI_OUTDATED =
  /claude_code_version_too_old|Claude Code \S+ does not support this model|unknown option '--permission-prompts'/iu;

const ADVISORY = /^[^\n]*Sandbox disabled[^\n]*not active[^\n]*$/gimu;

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
    return [
      osJoin(
        env,
        env.home,
        "AppData",
        "Roaming",
        "Claude",
        "claude-code",
        "*",
        "claude.exe"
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

/** The session so far by model; undefined when a model's counters are malformed. */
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

    claudeCacheSplit(part, value, count);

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
    actualModels: names.slice(0, 8),
  };

  for (const { part } of parts) {
    addCounters(total, part);
  }

  total.models = boundModels(
    Object.fromEntries(
      parts.map(({ name, part }) => [name, soleModelUsage(part)])
    )
  );

  return Object.values(total).some((v) => typeof v === "number" && !count(v))
    ? undefined
    : total;
};

const stdoutUsage = (result: JsonObject): StdoutUsage | undefined => {
  const models = row(result["modelUsage"]);

  if (models && Object.keys(models).length > 0) {
    const counters = sessionUsage(models, result["usage"]);

    return counters && { counters, covers: "session" };
  }

  const counters = mapCounters(result["usage"], CLAUDE_FIELDS);

  if (!counters) {
    return undefined;
  }

  claudeCacheSplit(counters, result["usage"], count);

  return { counters, covers: "launch" };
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

  const pick = Array.isArray(parsed)
    ? parsed.findLast((entry) => isRecord(entry) && entry["type"] === "result")
    : parsed;

  if (typeof pick !== "object" || pick === null) {
    return null;
  }

  const record: JsonObject = isRecord(pick) ? pick : {};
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

const earlyClaudeFailure = (diagnostics: string) =>
  isSandboxUnsupported(diagnostics, { includeSettings: true, strict: true })
    ? "sandbox-unsupported"
    : null;

const claudeSuccess = (
  out: ProcessResult,
  envelope: ReturnType<typeof parseEnvelope>
): RunOutcome => {
  const early =
    classifyFailure(out.stderrTail) ??
    earlyClaudeFailure(out.stderrTail.replaceAll(ADVISORY, ""));

  if (early !== null) {
    return failOutcome(early, `claude: ${out.stderrTail.trim().slice(0, 300)}`);
  }

  const text = envelope ? envelope.text : extractCleanResponse(out.stdout);

  if (text === "") {
    return failOutcome("empty-output", "claude exited 0 with no response text");
  }

  const sessionId =
    envelope?.sessionId ?? extractSessionId(out.stdout, "claude");

  return {
    status: "ok",
    text,
    sessionId,
  };
};

const claudeOutcome = (
  out: ProcessResult,
  envelope: ReturnType<typeof parseEnvelope>
): RunOutcome => {
  const diagnostics = out.stderrTail.replaceAll(ADVISORY, "");
  const both = `${out.stderrTail}\n${out.stdout}`;

  if (out.exit === 0 && envelope?.isError !== true) {
    return claudeSuccess(out, envelope);
  }

  const detailText =
    envelope?.text !== undefined && envelope.text !== ""
      ? envelope.text
      : out.stderrTail;

  const detail = exitDetail("claude", out.exit, detailText);

  if (isSandboxUnsupported(diagnostics, { includeSettings: true })) {
    return failOutcome("sandbox-unsupported", detail);
  }

  if (
    envelope?.code === "claude_code_version_too_old" ||
    CLI_OUTDATED.test(both)
  ) {
    return failOutcome("cli-outdated", detail);
  }

  if (envelope?.status === 404 || MODEL_NOT_FOUND.test(both)) {
    return failOutcome("model-not-found", detail);
  }

  return failOutcome(classifyFailure(both) ?? "empty-output", detail);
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
      candidates: (env) => claudeDesktopCandidates(env),
    },
    {
      id: "vscode",
      candidates: (env) =>
        [".vscode", ".vscode-insiders", ".vscode-server", ".cursor"].map(
          (dir) =>
            osJoin(
              env,
              env.home,
              dir,
              "extensions",
              "anthropic.claude-code-*",
              "resources",
              "native-binary",
              `claude${exe(env)}`
            )
        ),
    },
  ],
  sandbox: {
    inactive: /Sandbox disabled[^\n]*not active/iu,

    // Seatbelt on macOS, Bubblewrap on Linux/WSL2; native Windows has none.
    supported: (env) => env.os !== "win32",
  },
  modeCascadeOn: [],

  // `--output-format json` prints one envelope at exit.
  silentUntilExit: true,

  // NOTE: claude never idle-stops, so a stopped launch resumes the preset session id.
  presetsSession: true,
  argv(req) {
    const argv = [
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
    ];

    if (req.resume !== undefined && req.resume !== null && req.resume !== "") {
      argv.push("--resume", req.resume);
    } else if (
      req.sessionPreset !== undefined &&
      req.sessionPreset !== null &&
      req.sessionPreset !== ""
    ) {
      argv.push("--session-id", req.sessionPreset);
    }

    if (req.model !== undefined && req.model !== null && req.model !== "") {
      argv.push("--model", req.model);
    }

    if (req.effort !== undefined && req.effort !== null && req.effort !== "") {
      argv.push("--effort", req.effort);
    }

    if (req.sandbox) {
      argv.push("--settings", SANDBOX_SETTINGS);
    }

    return { argv, stdin: null, env: {}, cwd: req.cwd };
  },
  report(stdout) {
    const envelope = parseEnvelope(stdout);

    return {
      usage: envelope?.usage,
      session: (ids) =>
        validSessionId(envelope?.sessionId ?? null) ??
        (ids.wrapUpStop ? validSessionId(ids.sessionPreset) : null),
      outcome: (out) => claudeOutcome(out, envelope),
    };
  },
};
