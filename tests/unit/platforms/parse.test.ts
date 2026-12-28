import assert from "node:assert/strict";
import { test } from "node:test";

import type { PlatformId } from "../../../skills/dispatch/scripts/lib/platform-registry.ts";
import { SPECS } from "../../../skills/dispatch/scripts/platforms/index.ts";
import {
  launchOutcome,
  reportedSession,
} from "../../../skills/dispatch/scripts/platforms/response.ts";
import { launchDelegate } from "../../../skills/dispatch/scripts/platforms/runner.ts";
import type {
  AttemptIds,
  LaunchRequest,
  ProcessResult,
  RunOutcome,
  StdoutReport,
} from "../../../skills/dispatch/scripts/platforms/types.ts";
import { immediatePorts, posix } from "./helpers/runner-harness.ts";

const req: LaunchRequest = {
  promptPath: "/p",
  model: "openai/gpt-5",
  effort: null,
  sandbox: false,
  resume: null,
  cwd: "/repo",
  timeoutMs: 1000,
  logPath: "/log",
  briefPath: "/brief",
  binary: "bin",
  prompt: "P",
  briefFile: null,
  osEnv: {
    os: "linux",
    bubblewrap: false,
    argvLimit: 100_000,
    home: "/h",
    path: [],
    pathExt: [],
  },
};

const out = (stdout: string, exit: number | null = 0, stderrTail = "") => ({
  exit,
  stdout,
  stderrTail,
  durationMs: 1,
  truncated: false,
});

const opencodeText = (text: string) =>
  JSON.stringify({
    type: "text",
    timestamp: 0,
    sessionID: "ses",
    part: {
      id: "text-0",
      sessionID: "ses",
      messageID: "msg",
      type: "text",
      text,
    },
  });

const parse = (
  id: PlatformId,
  result: ProcessResult,
  over: Partial<LaunchRequest> = {}
) =>
  launchOutcome(id, SPECS[id].report(result.stdout), result, {
    ...req,
    ...over,
  });

const attempt = (
  id: PlatformId,
  { stdout, stderrTail }: ProcessResult,
  ids: AttemptIds = {}
): string | null =>
  reportedSession(SPECS[id].report(stdout), { stderrTail, ...ids });

const settled = (id: PlatformId, result: ProcessResult) => ({
  ...parse(id, result),
  sessionId: attempt(id, result),
});

const cls = (outcome: RunOutcome) =>
  outcome.status === "fail" ? outcome.cls : "ok";

const COPILOT_UNSUPPORTED_HOST_WARNING =
  "Sandboxing is enabled but is not supported on this host, so shell commands and sandboxed services will fail. Update Windows — supported versions at https://aka.ms/ghcp-sandbox-os-support — or turn sandboxing off with /sandbox disable, or set sandbox.enabled to false in settings.json. See https://docs.github.com/en/copilot/concepts/about-cloud-and-local-sandboxes ";

// GitHub/Copilot CLI issue #4652 reports this v1.0.81 warning; both streams are covered because its stream is unspecified.
const COPILOT_INVALID_EFFORT =
  "error: invalid value 'invalid' for '--reasoning-effort <level>'\n  [possible values: none, minimal, low, medium, high, xhigh, max]\n\n  tip: a similar value exists: 'minimal'\n\nFor more information, try '--help'.\n";

const fault: StdoutReport["fault"] = () => ({ cls: "config", cause: "C" });

const unnamed: StdoutReport["unnamed"] = () => ({
  cls: "capacity",
  retryAfterMs: 5,
});

test("one rule orders a report's facts into the outcome of every platform", () => {
  const facts: StdoutReport = {
    session: () => null,
    answer: "R",
    diagnostics: ({ stderrTail }) => stderrTail,
  };

  const outcomeOf = (over: Partial<StdoutReport>, result: ProcessResult) =>
    launchOutcome("cli", { ...facts, ...over }, result, req);

  assert.deepEqual(outcomeOf({ unnamed }, out("", 0, "quota")), {
    status: "ok",
    text: "R",
  });
  assert.deepEqual(outcomeOf({ fault, unnamed }, out("", 0, "quota")), {
    status: "fail",
    cls: "config",
    detail: "C; cli exit 0: quota",
  });
  assert.deepEqual(outcomeOf({ unnamed }, out("", 1, " quota ")), {
    status: "fail",
    cls: "quota",
    detail: "cli exit 1: quota",
  });
  assert.deepEqual(
    outcomeOf(
      { answer: "", shown: ({ stdout }) => stdout, unnamed },
      out("s", null, "x")
    ),
    {
      status: "fail",
      cls: "capacity",
      retryAfterMs: 5,
      detail: "cli exit null: s",
    }
  );
  assert.deepEqual(outcomeOf({ answer: "" }, out("", 0, "x")), {
    status: "fail",
    cls: "empty-output",
    detail: "cli exit 0: x",
  });
});

test("recorded successes yield text and session id per platform", () => {
  assert.deepEqual(
    settled(
      "claude",
      out('{"type":"result","result":"R","session_id":"abc123"}')
    ),
    {
      status: "ok",
      text: "R",
      sessionId: "abc123",
    }
  );
  assert.deepEqual(
    settled("agy", out('{"conversationId":"c-1","response":"R"}')),
    {
      status: "ok",
      text: "R",
      sessionId: "c-1",
    }
  );
  assert.deepEqual(
    settled(
      "copilot",
      out("R\n\nTo resume: copilot --resume 0123456789abcdef")
    ),
    {
      status: "ok",
      text: "R\n\nTo resume: copilot --resume 0123456789abcdef",
      sessionId: "0123456789abcdef",
    }
  );

  const codexStream = [
    '{"type":"thread.started","thread_id":"t-9"}',
    '{"type":"item.completed","item":{"type":"reasoning","text":"x"}}',
    '{"type":"item.completed","item":{"type":"agent_message","text":"R"}}',
  ].join("\n");

  assert.deepEqual(settled("codex", out(codexStream)), {
    status: "ok",
    text: "R",
    sessionId: "t-9",
  });
  assert.deepEqual(settled("opencode", out(opencodeText("R"))), {
    status: "ok",
    text: "R",
    sessionId: "ses",
  });
});

test("recorded failures map to the ported failure classes", () => {
  assert.equal(
    cls(
      parse(
        "claude",
        out('{"is_error":true,"result":"x","api_error_status":404}', 1)
      )
    ),
    "model-not-found"
  );
  assert.equal(
    cls(parse("claude", out("", 1, "claude_code_version_too_old"))),
    "cli-outdated"
  );
  assert.equal(
    cls(
      parse(
        "claude",
        out("", 1, "error: unknown option '--permission-prompts'")
      )
    ),
    "cli-outdated"
  );
  assert.equal(cls(parse("claude", out("", 0))), "empty-output");
  assert.equal(cls(parse("agy", out("", 1, "Error: not signed in"))), "auth");
  assert.equal(cls(parse("agy", out("", 1, "rate limit exceeded"))), "quota");
  assert.equal(cls(parse("agy", out("", 1, "segfault"))), "not-found");
  assert.equal(
    cls(
      parse("copilot", out("", 1, "Error: no authentication information found"))
    ),
    "auth"
  );
  assert.equal(
    cls(parse("copilot", out("", 1, "429 Too Many Requests"))),
    "quota"
  );
  // A review quoting auth words on success is not a failure.
  assert.equal(
    cls(parse("copilot", out("Consider rotating the OAuth token"))),
    "ok"
  );
  assert.equal(
    cls(
      parse(
        "codex",
        out(
          '{"type":"turn.failed","error":{"message":"context_length_exceeded"}}',
          1
        )
      )
    ),
    "context-overflow"
  );
  assert.equal(
    cls(parse("codex", out("", 1, "sandbox initialization failed"))),
    "sandbox-unsupported"
  );
  assert.equal(
    cls(parse("opencode", out("", 1, "model not loaded"))),
    "model-not-loaded"
  );
});

test("coverage list: copilot usage unavailable coverage", async () => {
  const run = await launchDelegate(
    SPECS.copilot,
    { ...req, collectDiagnostics: true },
    "cli",
    immediatePorts(posix, out("A response"))
  );

  assert.equal(run.outcome.status, "ok");
  assert.equal(run.invocations.length, 1);
  assert.equal(run.invocations[0]?.usage, undefined);
  // Without a session id there is no transcript to read, beside the output that states no usage.
  assert.deepEqual(run.invocations[0]?.coverage, [
    "transcript unavailable",
    "no usage",
  ]);
});

test("copilot unsupported sandbox host startup warning fails closed in the runner", async () => {
  for (const result of [
    out("A response", 0, COPILOT_UNSUPPORTED_HOST_WARNING),
    out(`${COPILOT_UNSUPPORTED_HOST_WARNING}\r\nA response`),
  ]) {
    const run = await launchDelegate(
      SPECS.copilot,
      { ...req, sandbox: true, effort: null },
      "cli",
      immediatePorts(posix, result)
    );

    assert.equal(cls(run.outcome), "sandbox-unsupported");
  }
});

test("copilot successful response may discuss an unavailable sandbox", () => {
  const prose =
    "The sandbox is unavailable for this host, so I will describe the safe next step.";

  for (const response of [
    prose,
    `The CLI reports this warning:\n${COPILOT_UNSUPPORTED_HOST_WARNING}\nThis is quoted diagnostic evidence.`,
  ]) {
    const result = parse("copilot", out(response));
    assert.equal(cls(result), "ok");
    assert.equal(result.status === "ok" ? result.text : "", response);
  }
});

test("copilot policy notice in stderr with exit 0 and valid response parses as ok", () => {
  const notice =
    "Sandboxing is enabled and your organization's managed policy requires it, so it can't be turned off here.";

  const result = parse("copilot", out("R", 0, notice), { sandbox: true });
  assert.equal(cls(result), "ok");
  assert.equal(result.status === "ok" ? result.text : "", "R");
});

test("copilot unsupported sandbox warning on non-leading stderr line with exit 0 fails closed", () => {
  for (const stderr of [
    `Startup notice\n${COPILOT_UNSUPPORTED_HOST_WARNING}`,
    `  ${COPILOT_UNSUPPORTED_HOST_WARNING}`,
  ]) {
    const result = parse("copilot", out("R", 0, stderr), { sandbox: true });
    assert.equal(cls(result), "sandbox-unsupported");
  }
});

test("copilot retries an effort rejection once without the effort flag", async () => {
  for (const diagnostic of [
    COPILOT_INVALID_EFFORT,
    COPILOT_INVALID_EFFORT.replaceAll("\n", "\r\n"),
    'Error: Model "auto" does not support reasoning effort configuration (requested: "low").\r\n',
  ]) {
    const ports = immediatePorts(posix, out("", 1, diagnostic), out("ok"));

    const run = await launchDelegate(
      SPECS.copilot,
      { ...req, effort: "high" },
      "cli",
      ports
    );

    assert.equal(cls(run.outcome), "ok");
    assert.equal(ports.launches.length, 2);
    // eslint-disable-next-line typescript/strict-boolean-expressions -- test predicate intentionally checks fixture value truthiness.
    assert.ok(ports.launches[0]?.argv.includes("--reasoning-effort"));
    // eslint-disable-next-line typescript/strict-boolean-expressions -- test predicate intentionally checks fixture value truthiness.
    assert.ok(ports.launches[0]?.argv.includes("high"));
    // eslint-disable-next-line typescript/strict-boolean-expressions -- test predicate intentionally checks fixture value truthiness.
    assert.ok(!ports.launches[1]?.argv.includes("--reasoning-effort"));
  }
});

test("copilot effort rejection yields to sandbox and auth errors", () => {
  const sandbox = parse(
    "copilot",
    out(
      "",
      1,
      `${COPILOT_UNSUPPORTED_HOST_WARNING}\n${COPILOT_INVALID_EFFORT}`
    ),
    {
      sandbox: true,
      effort: "high",
    }
  );

  assert.equal(cls(sandbox), "sandbox-unsupported");
  assert.equal(
    sandbox.status === "fail" ? sandbox.retryWithoutEffort : undefined,
    undefined
  );

  const auth = parse(
    "copilot",
    out("", 1, `not authenticated\n${COPILOT_INVALID_EFFORT}`),
    { effort: "high" }
  );

  assert.equal(cls(auth), "auth");
  assert.equal(
    auth.status === "fail" ? auth.retryWithoutEffort : undefined,
    undefined
  );
});

const codexStream = (threadId: string | null): string =>
  [
    `{"type":"thread.started"${threadId === null ? "" : `,"thread_id":"${threadId}"`}}`,
    '{"type":"item.completed","item":{"type":"agent_message","text":"R"}}',
  ].join("\n");

const opencodeEvent = (sessionID: string, text: string): string =>
  JSON.stringify({
    type: "text",
    timestamp: 0,
    sessionID,
    part: { id: "text-0", sessionID, messageID: "msg", type: "text", text },
  });

test("attempt session: codex names none without a safe thread id", () => {
  assert.equal(attempt("codex", out("")), null);
  assert.equal(attempt("codex", out(codexStream("../evil"))), null);
});

test("attempt session: opencode returns last sessionID", () => {
  assert.equal(
    attempt(
      "opencode",
      out(
        [opencodeEvent("ses_first", "a"), opencodeEvent("ses_last", "b")].join(
          "\n"
        )
      )
    ),
    "ses_last"
  );
  assert.equal(attempt("opencode", out("")), null);
  assert.equal(
    attempt("opencode", out([opencodeEvent("../evil", "x")].join("\n"))),
    null
  );
});

test("attempt session: copilot prefers resume and extracts id", () => {
  assert.equal(
    attempt("copilot", out(""), { resume: "preset-id-1" }),
    "preset-id-1"
  );
  assert.equal(
    attempt(
      "copilot",
      out("R\n\nTo resume: copilot --resume 0123456789abcdef")
    ),
    "0123456789abcdef"
  );
  assert.equal(attempt("copilot", out("", 1)), null);
  assert.equal(
    attempt("copilot", out("some unclassified stdout", 1, "boom")),
    null
  );
  assert.equal(
    attempt("copilot", out("", 1), { sessionPreset: "preset-id-3" }),
    null
  );
  assert.equal(attempt("copilot", out("R", 1), { resume: "../evil" }), null);
  const fresh = SPECS.copilot.argv(req);
  assert.ok(!fresh.includes("--session-id"));

  const preset = SPECS.copilot.argv({ ...req, sessionPreset: "preset-id-4" });

  assert.ok(preset.includes("--session-id") && preset.includes("preset-id-4"));
});

test("session preset: claude argv presets its session on a fresh launch only", () => {
  const fresh = SPECS.claude.argv({ ...req, sessionPreset: "preset-id-4" });

  assert.ok(fresh.includes("--session-id") && fresh.includes("preset-id-4"));
  const freshNone = SPECS.claude.argv(req);
  assert.ok(!freshNone.includes("--session-id"));

  const resumed = SPECS.claude.argv({
    ...req,
    resume: "abc123",
    sessionPreset: "preset-id-4",
    prompt: "C",
  });

  assert.ok(resumed.includes("--resume") && resumed.includes("abc123"));
  assert.ok(!resumed.includes("--session-id"));
});

test("early stop: claude names the preset", () => {
  assert.equal(
    attempt(
      "claude",
      out('{"type":"result","result":"R","session_id":"abc123"}'),
      { stoppedEarly: true, sessionPreset: "preset-id-9" }
    ),
    "abc123"
  );
  assert.equal(
    attempt("claude", out("partial"), {
      stoppedEarly: true,
      sessionPreset: "preset-id-9",
    }),
    "preset-id-9"
  );
  assert.equal(attempt("claude", out("partial"), { stoppedEarly: true }), null);
  assert.equal(
    attempt("claude", out("partial"), { sessionPreset: "preset-id-9" }),
    null
  );
  assert.equal(
    attempt("claude", out("partial"), {
      stoppedEarly: true,
      sessionPreset: "../evil",
    }),
    null
  );
});

test("early stop: copilot names the preset after streamed output", () => {
  assert.equal(
    attempt("copilot", out("partial"), {
      stoppedEarly: true,
      sessionPreset: "preset-id-2",
    }),
    "preset-id-2"
  );
  assert.equal(
    attempt("copilot", out(""), {
      stoppedEarly: true,
      sessionPreset: "preset-id-2",
    }),
    null
  );
  assert.equal(
    attempt("copilot", out("partial"), { stoppedEarly: true }),
    null
  );
  assert.equal(
    attempt("copilot", out("partial"), { sessionPreset: "preset-id-2" }),
    null
  );
  assert.equal(
    attempt(
      "copilot",
      out("R\n\nTo resume: copilot --resume 0123456789abcdef"),
      { stoppedEarly: true, sessionPreset: "preset-id-2" }
    ),
    "0123456789abcdef"
  );
});

test("attempt session: claude names none without a safe envelope id", () => {
  assert.equal(attempt("claude", out("")), null);
  assert.equal(attempt("claude", out("", 1)), null);
  assert.equal(
    attempt(
      "claude",
      out('{"type":"result","result":"R","session_id":"../evil"}')
    ),
    null
  );
});

test("attempt session: agy names its conversation in each envelope form", () => {
  for (const conversation of [
    { conversationId: "c-1" },
    { conversation_id: "c-1" },
    { conversation: { id: "c-1" } },
  ]) {
    assert.equal(
      attempt("agy", out(JSON.stringify({ ...conversation, response: "R" }))),
      "c-1"
    );
  }
});

test("attempt session: agy names none without a safe conversation id and classes empty envelope", () => {
  assert.equal(attempt("agy", out("")), null);
  assert.equal(
    attempt("agy", out('{"conversationId":"../evil","response":"R"}')),
    null
  );
  assert.equal(
    cls(parse("agy", out('{"conversationId":"c-1","response":""}'))),
    "empty-output"
  );
  assert.equal(parse("agy", out("hello")).status, "ok");
  assert.equal(
    cls(
      parse(
        "agy",
        out('{"conversationId":"c-1","response":""}', 1, "rate limit exceeded")
      )
    ),
    "quota"
  );
});
