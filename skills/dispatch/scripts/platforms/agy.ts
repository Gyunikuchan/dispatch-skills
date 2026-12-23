// Antigravity (spec §6.1): headless accept-edits mode; token, subscription, and execution
// failures cascade to the next mode; a spilled brief is reachable through `--add-dir`; resume `conversation://<id>`.

import path from "node:path";

import type { JsonObject } from "../lib/json.ts";
import { hasText, isRecord } from "../lib/json.ts";
import { configEnv } from "../lib/platform-registry.ts";
import { validSessionId } from "../lib/session.ts";
import { normalizeAgyModelEffort } from "../lib/usage/agy.ts";
import { mapCounters, row } from "../lib/usage/read.ts";
import type { FieldMap } from "../lib/usage/read.ts";
import {
  addCounters,
  emptyModelMap,
  soleModelUsage,
} from "../lib/usage/rows.ts";
import type { DiagnosticModelUsage, MeasuredUsage } from "../lib/usage/rows.ts";
import { osJoin } from "./os-path.ts";
import { classifyFailure, exitDetail, failOutcome } from "./response.ts";
import type {
  ModeId,
  OsEnv,
  ProcessResult,
  RunOutcome,
  SpecOf,
  StdoutUsage,
} from "./types.ts";

const AGY_MODE_PROFILES: Readonly<Record<ModeId, string>> = {
  cli: "antigravity-cli",
  desktop: "antigravity",
  vscode: "antigravity-ide",
};

// The delegate store profile, a directory name under `~/.gemini`.
const [PROFILE_ENV] = configEnv("agy");

const TOKEN_OR_SUBSCRIPTION =
  /\b(?<rg1>not signed in|no tokens?|subscription|license|selfassignlicense)/iu;

const dirname = (file: string) => file.replace(/[/\\][^/\\]*$/u, "") || file;

const desktopCandidates = (env: OsEnv) => {
  if (env.os === "darwin") {
    return ["/Applications/Antigravity.app/Contents/Resources/app/bin/agy"];
  }

  if (env.os === "win32") {
    return [
      osJoin(
        env,
        env.home,
        "AppData",
        "Local",
        "Programs",
        "Antigravity",
        "bin",
        "agy.cmd"
      ),
    ];
  }

  return ["/usr/share/antigravity/bin/agy"];
};

/** agy reports cache reads beside input_tokens, so input is uncached; agy has no cache-write counter. */
const AGY_FIELDS: FieldMap = {
  input: "input_tokens",
  output: "output_tokens",
  cacheRead: "cache_read_tokens",
  reasoning: "thinking_tokens",
};

const textOf = (...values: readonly unknown[]) =>
  values.find((value) => typeof value === "string") ?? null;

/** The envelope's per-model counters under normalized names, and the one effort those names carry (null when they differ). */
const envelopeModels = (value: unknown) => {
  const models = emptyModelMap<DiagnosticModelUsage>();
  const efforts = new Set<string>();

  for (const [name, part] of Object.entries(row(value) ?? {})) {
    const counters = mapCounters(part, AGY_FIELDS);

    if (counters) {
      const { model, effort } = normalizeAgyModelEffort(name);
      addCounters(
        (models[model ?? name.toLowerCase()] ??= { input: 0, output: 0 }),
        counters
      );

      if (effort !== null) {
        efforts.add(effort);
      }
    }
  }

  const [effort, ...others] = efforts;

  return { models, effort: others.length === 0 ? effort : null };
};

const envelopeUsage = (envelope: JsonObject): StdoutUsage | undefined => {
  const reported = row(envelope["usage"]);
  const counters = mapCounters(reported, AGY_FIELDS);

  if (!counters) {
    return undefined;
  }

  const usage: MeasuredUsage = { ...counters, reasoningInOutput: true };
  const model = textOf(envelope["model"], reported?.["model"]);
  const effort = textOf(envelope["effort"], reported?.["effort"]);
  const named = normalizeAgyModelEffort(model, effort);

  const { models, effort: modelsEffort } = envelopeModels(
    envelope["models"] ??
      envelope["model_usage"] ??
      envelope["modelUsage"] ??
      reported?.["models"]
  );

  const names = Object.keys(models);

  if (names.length > 0) {
    const actualEffort =
      named.effort ??
      (effort === null && modelsEffort !== undefined ? modelsEffort : null);

    return {
      covers: "session",
      attributed: true,
      counters: {
        ...usage,
        actualModels: names,
        models,
        ...((effort !== null ||
          modelsEffort !== undefined ||
          hasText(model)) && { actualEffort }),
      },
    };
  }

  if (!hasText(model) && !hasText(effort)) {
    return { covers: "session", counters: usage };
  }

  return {
    covers: "session",
    attributed: true,
    counters: {
      ...usage,
      ...(hasText(named.model) && {
        actualModels: [named.model],
        models: { [named.model]: soleModelUsage(usage) },
      }),
      actualEffort: named.effort,
    },
  };
};

const parseEnvelope = (stdout: string) => {
  const start = stdout.indexOf("{");

  if (start === -1) {
    return null;
  }

  let value: unknown;

  try {
    value = JSON.parse(stdout.slice(start));
  } catch {
    return null;
  }

  if (typeof value !== "object" || value === null) {
    return null;
  }

  const record: JsonObject = isRecord(value) ? value : {};
  const nested = record["conversation"];

  const id =
    record["conversationId"] ??
    record["conversation_id"] ??
    (isRecord(nested) ? nested["id"] : undefined);

  const text =
    record["response"] ??
    record["result"] ??
    record["text"] ??
    record["output"];

  return {
    usage: envelopeUsage(record),
    conversationId: typeof id === "string" && id ? id : null,
    text: typeof text === "string" ? text : null,
  };
};

const agyOutcome = (
  out: ProcessResult,
  envelope: ReturnType<typeof parseEnvelope>
): RunOutcome => {
  // A parsed envelope with no answer text is an empty exit, not a raw-JSON answer; plain-text stdout stays valid.
  const text = envelope ? (envelope.text ?? "").trim() : out.stdout.trim();

  if (out.exit === 0 && text) {
    const id = envelope?.conversationId ?? null;

    return {
      status: "ok",
      text,
      sessionId: id,
    };
  }

  const both = `${out.stderrTail}\n${out.stdout}`;
  const detail = exitDetail("agy", out.exit, out.stderrTail);

  let cls = classifyFailure(both);

  if (cls === null) {
    if (TOKEN_OR_SUBSCRIPTION.test(both)) {
      cls = "auth";
    } else if (out.exit === 0) {
      cls = "empty-output";
    } else {
      cls = "not-found";
    }
  }

  return failOutcome(cls, detail);
};

export const agy: SpecOf<"agy"> = {
  id: "agy",
  invocationAttribution: {
    normalize: normalizeAgyModelEffort,
    measured: "prefer-measured",
  },
  modes: [
    {
      id: "cli",
      candidates: (env) => [
        env.os === "win32" ? "agy.exe" : "agy",
        env.os === "win32"
          ? "agy.cmd"
          : osJoin(env, env.home, ".local", "bin", "agy"),
      ],
    },
    {
      id: "desktop",
      candidates: (env) => desktopCandidates(env),
    },
    {
      id: "vscode",
      candidates: (env) => [
        osJoin(
          env,
          env.home,
          ".vscode",
          "extensions",
          "google.antigravity-*",
          "bin",
          env.os === "win32" ? "agy.exe" : "agy"
        ),
      ],
    },
  ],

  // token/subscription → quota or auth; execution → not-found (mode unreachable or crashed).
  modeCascadeOn: ["quota", "auth", "not-found"],

  // `--output-format json` prints one envelope at exit.
  silentUntilExit: true,
  storeDir: (osEnv, mode) =>
    path.join(osEnv.home, ".gemini", AGY_MODE_PROFILES[mode]),
  argv(req, mode) {
    const seconds = Math.max(1, Math.ceil(req.timeoutMs / 1000));

    const argv = [
      req.binary,
      "--print",
      req.prompt,
      "--output-format",
      "json",
      `--print-timeout=${seconds}s`,
    ];

    if (
      req.briefFile !== undefined &&
      req.briefFile !== null &&
      req.briefFile !== ""
    ) {
      argv.push("--add-dir", dirname(req.briefFile));
    }

    if (req.model !== undefined && req.model !== null && req.model !== "") {
      argv.push("--model", req.model);
    }

    if (req.effort !== undefined && req.effort !== null && req.effort !== "") {
      argv.push("--effort", req.effort);
    }

    if (req.resume !== undefined && req.resume !== null && req.resume !== "") {
      argv.push("--conversation", req.resume);
    }

    argv.push("--mode", "accept-edits", "--dangerously-skip-permissions");

    return {
      argv,
      stdin: null,
      env: { [PROFILE_ENV]: AGY_MODE_PROFILES[mode] },
      cwd: req.cwd,
    };
  },
  report(stdout) {
    const envelope = parseEnvelope(stdout);

    return {
      usage: envelope?.usage,
      session: () => validSessionId(envelope?.conversationId ?? null),
      outcome: (out) => agyOutcome(out, envelope),
    };
  },
};
