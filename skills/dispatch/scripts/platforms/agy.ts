// Antigravity (spec §6.1): headless accept-edits mode; token, subscription, and execution
// failures cascade to the next mode; a spilled brief is reachable through `--add-dir`; resume `conversation://<id>`.

import path from "node:path";

import type { JsonObject } from "../lib/json.ts";
import { isRecord } from "../lib/json.ts";
import { configEnv } from "../lib/platform-registry.ts";
import { validSessionId } from "../lib/session.ts";
import {
  AGY_ENVELOPE_USAGE,
  agyUsage,
  normalizeAgyModelEffort,
} from "../lib/usage/agy.ts";
import { osJoin } from "./os-path.ts";
import { classifyFailure, exitDetail, failOutcome } from "./response.ts";
import { sessionUsageReader } from "./session-usage.ts";
import type { ModeId, OsEnv, PlatformUsageContext, SpecOf } from "./types.ts";

const AGY_MODE_PROFILES: Readonly<Record<ModeId, string>> = {
  cli: "antigravity-cli",
  desktop: "antigravity",
  vscode: "antigravity-ide",
};

// The delegate store profile, a directory name under `~/.gemini`; `usageAppDataDir` reads the same profile.
const [PROFILE_ENV] = configEnv("agy");

const usageAppDataDir = (context: PlatformUsageContext | undefined) => {
  const home = context?.osEnv?.home;

  const mode = context?.mode;

  return home !== undefined && home !== "" && mode !== undefined
    ? path.join(home, ".gemini", AGY_MODE_PROFILES[mode])
    : undefined;
};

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
    conversationId: typeof id === "string" && id ? id : null,
    text: typeof text === "string" ? text : null,
  };
};

export const agy: SpecOf<"agy"> = {
  id: "agy",
  invocationAttribution: {
    normalize: normalizeAgyModelEffort,
    measured: "prefer-measured",
    retainWithoutBaselineProvenance: AGY_ENVELOPE_USAGE,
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
  usage(raw, context) {
    const appDataDir = usageAppDataDir(context);

    return agyUsage(raw, {
      ...(appDataDir !== undefined && appDataDir !== "" && { appDataDir }),
      ...(context?.transcripts?.budget && {
        budget: context.transcripts.budget,
      }),
    });
  },
  sessionUsage: sessionUsageReader(
    "agy",
    (raw) => parseEnvelope(raw)?.conversationId ?? null,
    (context) => {
      const appDataDir = usageAppDataDir(context);

      return appDataDir !== undefined && appDataDir !== ""
        ? { appDataDir }
        : {};
    }
  ),
  resumeUsage: "cumulative",
  attemptSession: (stdout) =>
    validSessionId(parseEnvelope(stdout)?.conversationId ?? null),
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
  parse(out) {
    const envelope = parseEnvelope(out.stdout);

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
  },
};
