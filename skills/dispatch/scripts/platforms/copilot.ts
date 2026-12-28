import { hasText } from "../lib/json.ts";
import type { OsEnv } from "../lib/platform.ts";
import { flag, sessionFlags } from "./flags.ts";
import { osJoin } from "./os-path.ts";
import { classifyFailure, isSandboxUnsupported } from "./response.ts";
import type {
  AttemptIds,
  Fault,
  LaunchRequest,
  ProcessResult,
  SpecOf,
} from "./types.ts";

const AUTH =
  /(?<rg1>no authentication|can be authenticated|oauth token|personal access token|gh auth login|subscription required|not subscribed|active github copilot subscription)/iu;

const copilotDesktopCandidates = (env: OsEnv) => {
  if (env.os === "darwin") {
    return ["/Applications/GitHub Copilot.app/Contents/Resources/copilot"];
  }

  if (env.os === "win32") {
    return [
      osJoin(
        env,
        env.home,
        "AppData",
        "Local",
        "GitHubCopilot",
        "*",
        "copilot.exe"
      ),
    ];
  }

  return [];
};

const EFFORT_REJECTION =
  /^(?:error: invalid value '[^'\r\n]+' for '--reasoning-effort <level>'|Error: Model "[^"\r\n]+" does not support reasoning effort configuration \(requested: "[^"\r\n]+"\)\.)\r?$/imu;

const UNSUPPORTED_HOST =
  "Sandboxing is enabled but is not supported on this host";

const UNSUPPORTED_HOST_WARNING = new RegExp(
  `^${UNSUPPORTED_HOST}\\b[^\\r\\n]*(?:\\r?\\n|$)`,
  "iu"
);

const classify = (text: string, checkSandbox = true) => {
  if (checkSandbox && isSandboxUnsupported(text, ["sandbox"])) {
    return "sandbox-unsupported";
  }

  if (AUTH.test(text)) {
    return "auth";
  }

  return classifyFailure(text);
};

const shownSession = (text: string) =>
  (
    /"session_id"\s*:\s*"(?<rg1>[a-zA-Z0-9_-]+)"/u.exec(text) ??
    /session\s+id[:=]\s*(?<rg1>[a-zA-Z0-9_-]{8,})/iu.exec(text) ??
    /copilot\s+--resume\s+(?<rg1>[a-zA-Z0-9_-]{8,})/iu.exec(text)
  )?.[1] ?? null;

const copilotSession = (stdout: string, ids: AttemptIds) => {
  if (hasText(ids.resume)) {
    return ids.resume;
  }

  const extracted = shownSession(stdout) ?? shownSession(ids.stderrTail ?? "");

  if (hasText(extracted)) {
    return extracted;
  }

  if (
    ids.stoppedEarly === true &&
    stdout.trim() !== "" &&
    hasText(ids.sessionPreset)
  ) {
    return ids.sessionPreset;
  }

  return null;
};

const copilotDiagnostics = (out: ProcessResult) =>
  out.exit === 0 ? out.stderrTail : `${out.stderrTail}\n${out.stdout}`;

const copilotFault = (out: ProcessResult): Fault | null => {
  // Only the line-anchored CLI startup warning can classify exit-0 output as sandbox failure.
  const sandboxUnsupported =
    UNSUPPORTED_HOST_WARNING.test(out.stdout.trimStart()) ||
    (out.exit === 0 &&
      new RegExp(UNSUPPORTED_HOST_WARNING.source, "imu").test(
        out.stderrTail.trimStart()
      ));

  const cls = sandboxUnsupported
    ? "sandbox-unsupported"
    : classify(copilotDiagnostics(out), out.exit !== 0);

  return cls && { cls };
};

const effortFault = (
  { exit, stderrTail }: ProcessResult,
  { effort }: LaunchRequest
): Fault | null =>
  exit !== 0 &&
  exit !== null &&
  hasText(effort) &&
  EFFORT_REJECTION.test(stderrTail)
    ? { cls: "empty-output", retryWithoutEffort: true }
    : null;

export const copilot: SpecOf<"copilot"> = {
  id: "copilot",
  invocationAttribution: { measured: "measured-only" },
  usageUnavailable: "no usage",
  modes: [
    {
      id: "cli",
      candidates: (env) => [
        env.os === "win32" ? "copilot.cmd" : "copilot",
        env.os === "win32"
          ? "copilot.exe"
          : osJoin(env, env.home, ".local", "bin", "copilot"),
      ],
    },
    {
      id: "desktop",
      candidates: copilotDesktopCandidates,
    },
  ],
  sandbox: {
    inactive: new RegExp(
      `sandbox[^\\n]*(?:not active|disabled)|${UNSUPPORTED_HOST}`,
      "iu"
    ),
    supported: () => true,
  },
  modeCascadeOn: ["quota"],

  // NOTE: a preset id alone proves nothing; only an early stop after streamed output reports it.
  presetsSession: true,
  argv: (req) => [
    req.binary,
    ...(req.sandbox ? ["--sandbox"] : []),
    "--allow-all-tools",
    "--no-ask-user",
    "-p",
    req.prompt,
    ...sessionFlags(req),
    ...flag("--model", req.model),
    ...flag("--reasoning-effort", req.effort),
  ],
  report: (stdout) => ({
    session: (ids) => copilotSession(stdout, ids),
    answer: stdout.trim(),
    diagnostics: copilotDiagnostics,
    fault: copilotFault,
    unnamed: effortFault,
  }),
};
