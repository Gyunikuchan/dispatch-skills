// Codex (spec §6.1): `exec --json` with approvals disabled; `sandbox: true` limits writes to the workspace
// (`workspace-write`); sandbox rejection → `sandbox-unsupported`; only `sandbox: false` selects `danger-full-access`.

import { isRecord } from "../lib/json.ts";
import type { JsonObject } from "../lib/json.ts";
import { validSessionId } from "../lib/session.ts";
import { CODEX_FIELDS, uncachedInput } from "../lib/usage/codex.ts";
import { mapCounters, transcriptRows } from "../lib/usage/read.ts";
import type { FieldMap } from "../lib/usage/read.ts";
import { addCounters } from "../lib/usage/rows.ts";
import type { Counters } from "../lib/usage/rows.ts";
import { osJoin } from "./os-path.ts";
import { classifyFailure, exitDetail, failOutcome } from "./response.ts";
import type { OsEnv, ProcessResult, RunOutcome, SpecOf } from "./types.ts";

const SANDBOX_INACTIVE =
  /sandbox[^\n]*(?:unavailable|unsupported|initialization failed|not supported)|(?:failed to initialize|failed to create)[^\n]*sandbox/iu;

const REJECTED = [
  /(?:unrecognized|unknown|unexpected|invalid) (?:option|argument|value)[^\n]*--sandbox/iu,
  SANDBOX_INACTIVE,
];

const codexDesktopCandidates = (env: OsEnv) => {
  if (env.os === "darwin") {
    return ["/Applications/Codex.app/Contents/Resources/codex"];
  }

  if (env.os === "linux") {
    return [];
  }

  return [
    osJoin(
      env,
      env.home,
      "AppData",
      "Local",
      "Programs",
      "Codex",
      "resources",
      "bin",
      "codex.exe"
    ),
    osJoin(
      env,
      env.home,
      "AppData",
      "Local",
      "Programs",
      "Codex",
      "bin",
      "codex.exe"
    ),
    osJoin(
      env,
      "C:",
      "Program Files",
      "Codex",
      "resources",
      "bin",
      "codex.exe"
    ),
  ];
};

const COMPLETION_FIELDS: FieldMap = {
  ...CODEX_FIELDS,
  cacheWrite: "cache_write_input_tokens",
};

const agentMessage = (item: unknown) =>
  isRecord(item) &&
  item["type"] === "agent_message" &&
  typeof item["text"] === "string"
    ? item["text"]
    : null;

const failureOf = (event: JsonObject) => {
  const nested = isRecord(event["error"]) ? event["error"] : undefined;
  const messages = [nested?.["message"], event["message"]];

  return (
    messages.find((message) => typeof message === "string") ??
    "Codex turn failed"
  );
};

/** The final assistant message, thread id and token total of the JSONL stream; tool events stay in the log. */
const parseCodexEvents = (raw: string) => {
  let answer = "";
  let threadId: string | null = null;
  let error: string | null = null;
  let counters: Counters | undefined;
  // A malformed line or completion leaves the total unknown.
  let measurable = true;
  let started = false;

  for (const event of transcriptRows(raw)) {
    if (!event) {
      measurable &&= event !== undefined;
      continue;
    }

    if (
      event["type"] === "thread.started" &&
      typeof event["thread_id"] === "string"
    ) {
      threadId = event["thread_id"];
    }

    if (event["type"] === "item.completed") {
      answer = agentMessage(event["item"]) ?? answer;
    }

    if (event["type"] === "turn.started") {
      started = true;
    }

    if (event["type"] === "turn.completed") {
      const turn = mapCounters(event["usage"], COMPLETION_FIELDS);
      measurable &&= turn !== undefined;

      // The first completion counts; a later turn counts only when its own `turn.started` arrived after the prior one.
      if (turn && (!counters || started)) {
        counters = addCounters(
          counters ?? { input: 0, output: 0 },
          uncachedInput(turn)
        );
      }

      started = false;
    }

    if (event["type"] === "turn.failed" || event["type"] === "error") {
      error = failureOf(event);
    }
  }

  return {
    answer,
    threadId,
    error,
    counters: measurable ? counters : undefined,
  };
};

const codexOutcome = (
  out: ProcessResult,
  events: ReturnType<typeof parseCodexEvents>
): RunOutcome => {
  // Classify only CLI diagnostics; the answer may legitimately quote an error.
  const diagnostics = `${out.stderrTail}\n${events.error ?? ""}`;

  if (REJECTED.some((pattern) => pattern.test(diagnostics))) {
    return failOutcome(
      "sandbox-unsupported",
      `codex rejected its sandbox: ${diagnostics.trim().slice(0, 300)}`
    );
  }

  if (out.exit === 0 && events.answer.trim() !== "" && events.error === null) {
    const id = events.threadId;

    return {
      status: "ok",
      text: events.answer.trim(),
      sessionId: id,
    };
  }

  return failOutcome(
    classifyFailure(diagnostics) ?? "empty-output",
    exitDetail("codex", out.exit, diagnostics)
  );
};

export const codex: SpecOf<"codex"> = {
  id: "codex",
  modes: [
    {
      id: "cli",
      candidates: (env) => [
        env.os === "win32" ? "codex.cmd" : "codex",
        env.os === "win32"
          ? "codex.exe"
          : osJoin(env, env.home, ".local", "bin", "codex"),
      ],
    },
    {
      id: "desktop",
      candidates: (env) => codexDesktopCandidates(env),
    },
    {
      id: "vscode",
      candidates: (env) => [
        osJoin(
          env,
          env.home,
          ".vscode",
          "extensions",
          "openai.chatgpt-*",
          "bin",
          "*",
          env.os === "win32" ? "codex.exe" : "codex"
        ),
      ],
    },
  ],
  sandbox: {
    inactive: SANDBOX_INACTIVE,
    supported: () => true,
  },
  modeCascadeOn: [],
  argv(req) {
    // `exec resume` takes no --cd or --sandbox, so the sandbox mode and approval ride on -c keys with cwd from launch.
    // NOTE: 0.172.0 restores a resumed thread's saved sandbox; the -c override follows the CLI's config-override docs
    // (developer-commands) and is not live-tested. A refused resumed write is rerun as a fresh `delegate run`.
    if (req.resume !== undefined && req.resume !== null && req.resume !== "") {
      const argv = [
        req.binary,
        "exec",
        "resume",
        req.resume,
        "--json",
        "--skip-git-repo-check",
        "-c",
        'approval_policy="never"',
        "-c",
        req.sandbox
          ? 'sandbox_mode="workspace-write"'
          : 'sandbox_mode="danger-full-access"',
      ];

      if (req.model !== undefined && req.model !== null && req.model !== "") {
        argv.push("--model", req.model);
      }

      if (
        req.effort !== undefined &&
        req.effort !== null &&
        req.effort !== ""
      ) {
        argv.push("-c", `model_reasoning_effort=${JSON.stringify(req.effort)}`);
      }

      argv.push(req.prompt);

      return { argv, stdin: null, env: {}, cwd: req.cwd };
    }

    const argv = [req.binary, "exec"];

    // Codex refuses untrusted non-git folders; dispatch picks the sandbox mode itself, so skip that check.
    argv.push(
      "--json",
      "--skip-git-repo-check",
      "--cd",
      req.cwd,
      "--config",
      'approval_policy="never"'
    );

    // NOTE: the unsandboxed path uses config because an older CLI may reject --sandbox itself.
    if (req.sandbox) {
      argv.push("--sandbox", "workspace-write");
    } else {
      argv.push("--config", 'sandbox_mode="danger-full-access"');
    }

    if (req.model !== undefined && req.model !== null && req.model !== "") {
      argv.push("--model", req.model);
    }

    if (req.effort !== undefined && req.effort !== null && req.effort !== "") {
      argv.push(
        "--config",
        `model_reasoning_effort=${JSON.stringify(req.effort)}`
      );
    }

    argv.push(req.prompt);

    return { argv, stdin: null, env: {}, cwd: req.cwd };
  },
  report(stdout) {
    const events = parseCodexEvents(stdout);

    return {
      usage: events.counters && {
        counters: events.counters,
        covers: "session",
        observed: true,
      },
      session: () => validSessionId(events.threadId),
      outcome: (out) => codexOutcome(out, events),
    };
  },
};
