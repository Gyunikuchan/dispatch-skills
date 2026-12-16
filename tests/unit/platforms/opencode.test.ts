import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import type { JsonObject } from "../../../skills/dispatch/scripts/lib/json.ts";
import type {
  OpencodeMessage,
  OpencodeRead,
  OpencodeReadOptions,
} from "../../../skills/dispatch/scripts/lib/opencode-db.ts";
import { resolveEffectiveOpencodeLaunch } from "../../../skills/dispatch/scripts/platforms/opencode-runtime.ts";
import {
  opencode,
  prepareOpencode,
  PROXY_TRAP,
} from "../../../skills/dispatch/scripts/platforms/opencode.ts";
import { runDelegate } from "../../../skills/dispatch/scripts/platforms/runner.ts";
import type { RunnerPorts } from "../../../skills/dispatch/scripts/platforms/runner.ts";
import type {
  DelegateRequest,
  LaunchRequest,
  Launch,
  ProcessResult,
} from "../../../skills/dispatch/scripts/platforms/types.ts";
import { parseReport } from "../../../skills/dispatch/scripts/toolkit/domain/report.ts";
// eslint-disable-next-line typescript/newline-after-import -- intentional test pattern.
import { defined } from "../../helpers/guards.ts";

const EMPTY_TOKENS: JsonObject = {
  input: 0,
  output: 0,
  reasoning: 0,
  cache: { read: 0, write: 0 },
};

const osEnv = {
  os: "darwin",
  arch: "arm64",
  wsl: false,
  bubblewrap: false,
  argvLimit: 100_000,
  home: "/h",
  path: [],
  pathExt: [],
} as const;

const base: DelegateRequest = {
  promptPath: "/p.md",
  model: "lmstudio/qwen",
  effort: "high",
  sandbox: false,
  schemaPath: null,
  resume: null,
  cwd: "/repo",
  timeoutMs: 1000,
  outputCapBytes: 1000,
  attachments: [],
  logPath: "/log",
  briefPath: "/brief",
};

const launchReq = (over: Partial<LaunchRequest> = {}) => ({
  ...base,
  binary: "opencode",
  prompt: "P",
  briefFile: null,
  schemaText: null,
  osEnv,
  ...over,
});

test("opencode argv is v2-only: run --auto --format json, -m model#effort, -- prompt; never --pure or --variant", () => {
  for (const mode of ["cli", "desktop", "vscode"] as const) {
    const { argv } = opencode.argv(launchReq(), mode);
    assert.deepEqual(
      argv,
      [
        "opencode",
        "--standalone",
        "run",
        "--auto",
        "--format",
        "json",
        "-m",
        "lmstudio/qwen#high",
        "--",
        "P",
      ],
      mode
    );
    assert.ok(!argv.includes("--pure") && !argv.includes("--variant"), mode);
  }

  assert.deepEqual(
    opencode.argv(launchReq({ effort: null }), "cli").argv.slice(-3),
    ["lmstudio/qwen", "--", "P"]
  );
  assert.equal(opencode.outputCapBytes, 64 * 1024 * 1024);
});

test("OpenCode bubblewrapped launch keeps private server invocation", async () => {
  await Promise.resolve();

  const bubblewrapped = opencode.argv(
    launchReq({
      sandbox: true,
      osEnv: { ...osEnv, os: "linux", bubblewrap: true },
    }),
    "cli"
  ).argv;

  const binaryIndex = bubblewrapped.indexOf("opencode");
  assert.deepEqual(bubblewrapped.slice(binaryIndex, binaryIndex + 3), [
    "opencode",
    "--standalone",
    "run",
  ]);
});

const ports = (results: ProcessResult[], prepare?: RunnerPorts["prepare"]) => {
  const launches: Launch[] = [];

  const p: RunnerPorts & { launches: Launch[] } = {
    launches,
    process: {
      start: (launch) => {
        launches.push(launch);

        return {
          pid: 1,
          done: Promise.resolve(results.shift() ?? defined(results[0])),
        };
      },
      signal: () => {},
    },
    clock: { now: () => 0, every: () => () => {}, after: () => () => {} },
    fs: {
      readText: () => "body",
      writeText: () => {},
      realpath: (f) => f,
      readdir: () => [],
      size: () => null,
      readPrefix: () => "",
    },
    env: { HTTP_PROXY: "http://corp:8080", OPENAI_API_KEY: "sk-x" },
    osEnv,
    binary: "opencode",
    nonce: () => "n",
  };

  if (prepare) {
    p.prepare = prepare;
  }

  return p;
};

const result = (stdout: string, exit = 0, stderrTail = "") => ({
  exit,
  signal: null,
  stdout,
  stdoutPath: "/log",
  stderrTail,
  durationMs: 1,
  timedOut: false,
  truncated: false,
});

const event = (type: string, part: JsonObject) =>
  JSON.stringify({ type, timestamp: 0, sessionID: "ses", part });

const jsonText = (text: string, id = "text-0") =>
  event("text", { id, sessionID: "ses", messageID: "msg", type: "text", text });

const jsonStep = (tokens: JsonObject = EMPTY_TOKENS) =>
  event("step_finish", {
    id: "step-finish-0",
    sessionID: "ses",
    messageID: "msg",
    type: "step-finish",
    reason: "stop",
    cost: 0,
    tokens,
  });

const jsonError = (message: string) =>
  JSON.stringify({
    type: "error",
    timestamp: 0,
    sessionID: "ses",
    error: { name: "ProviderError", message },
  });

test("`Variant unavailable` retries once without effort", async () => {
  const outcome = opencode.parse(
    result("", 1, "Error: Variant unavailable for model"),
    launchReq()
  );

  assert.equal(outcome.status === "fail" && outcome.cls, "config");
  assert.match(
    outcome.status === "fail" ? outcome.detail : "",
    /effort variant "high" unavailable/u
  );

  const p = ports([
    result("", 1, "Error: Variant unavailable for model"),
    result(jsonText("R")),
  ]);

  const run = await runDelegate(opencode, base, "cli", p);
  assert.equal(run.outcome.status, "ok");
  assert.equal(run.attempts, 2);
  // eslint-disable-next-line typescript/strict-boolean-expressions -- test predicate intentionally checks fixture value truthiness.
  assert.ok(p.launches[0]?.argv.includes("lmstudio/qwen#high"));
  // eslint-disable-next-line typescript/strict-boolean-expressions -- test predicate intentionally checks fixture value truthiness.
  assert.ok(p.launches[1]?.argv.includes("lmstudio/qwen"));

  const twice = await runDelegate(
    opencode,
    base,
    "cli",
    ports([
      result("", 1, "Variant unavailable"),
      result("", 1, "Variant unavailable"),
    ])
  );

  assert.equal(twice.attempts, 2);
  assert.equal(twice.outcome.status, "fail");
});

test("a missing subscription classifies as auth, not empty-output", () => {
  for (const stderr of [
    "Error: No active subscription for this model",
    "HTTP 402 Payment Required: insufficient credit balance; no active subscription",
  ]) {
    const outcome = opencode.parse(result("", 1, stderr), launchReq());
    assert.equal(outcome.status, "fail");
    assert.equal(outcome.status === "fail" && outcome.cls, "auth");
  }
});

test("local endpoint: /models preflight, GPU lock held for the launch, WAN proxy trap with the backend exempt", async () => {
  const events: string[] = [];

  const prepare = {
    fetchModels: async (endpoint: string) => {
      await Promise.resolve();
      events.push(`models ${endpoint}`);

      return ["qwen"];
    },
    acquireGpuLock: async () => {
      await Promise.resolve();
      events.push("lock");

      return () => {
        events.push("release");
      };
    },
  };

  const p = ports([result(jsonText("R"))], prepare);

  const run = await runDelegate(
    opencode,
    { ...base, endpoint: "http://127.0.0.1:1234/v1" },
    "cli",
    p
  );

  assert.equal(run.outcome.status, "ok");
  assert.deepEqual(events, [
    "models http://127.0.0.1:1234/v1",
    "lock",
    "release",
  ]);
  const env = p.launches[0]?.env ?? {};
  assert.equal(env["HTTPS_PROXY"], PROXY_TRAP);
  assert.equal(env["HTTP_PROXY"], PROXY_TRAP);
  assert.match(env["NO_PROXY"] ?? "", /127\.0\.0\.1/u);
  assert.equal(env["OPENAI_API_KEY"], undefined);
});

test("an offline local server fails as model-not-loaded", async () => {
  const offline = await prepareOpencode(
    launchReq({ endpoint: "http://localhost:1234/v1" }),
    {
      fetchModels: async () => {
        await Promise.resolve();

        return null;
      },
      acquireGpuLock: async () => {
        await Promise.resolve();

        return () => {};
      },
    }
  );

  assert.equal(
    offline.kind === "fail" && offline.outcome.cls,
    "model-not-loaded"
  );
});

test("a remote endpoint skips model preflight, GPU locking, and the proxy trap", async () => {
  let touched = false;

  const remote = await prepareOpencode(
    launchReq({ endpoint: "https://api.example.com/v1" }),
    {
      fetchModels: async () => {
        await Promise.resolve();
        touched = true;

        return [];
      },
      acquireGpuLock: async () => {
        await Promise.resolve();
        touched = true;

        return () => {};
      },
    }
  );

  assert.equal(touched, false);
  assert.deepEqual(remote.kind === "launch" ? remote.env : null, {});
});

const inspectEndpoints = async (command: "config") =>
  // eslint-disable-next-line typescript/await-thenable -- mock value is wrapped by async on return.
  (await command) === "config"
    ? [
        {
          type: "document",
          info: {
            model: "remote/model",
            providers: {
              local: { settings: { baseURL: "http://localhost:1234/v1" } },
            },
          },
        },
        {
          type: "document",
          info: {
            providers: {
              local: { settings: { baseURL: "http://127.0.0.1:1234/v1" } },
            },
          },
        },
      ]
    : [];

test("effective config merges the selected model endpoint and asks only for config", async () => {
  const asked: string[] = [];

  const resolved = await resolveEffectiveOpencodeLaunch(
    { ...base, model: "local/qwen" },
    async (command) => {
      asked.push(command);

      return await inspectEndpoints(command);
    }
  );

  assert.equal(resolved.endpoint, "http://127.0.0.1:1234/v1");
  assert.deepEqual(asked, ["config"]);
  assert.ok(!("agent" in resolved));

  const noModels = await prepareOpencode(
    launchReq({ endpoint: "http://127.0.0.1:1234/v1" }),
    {
      fetchModels: async () => {
        await Promise.resolve();

        return [];
      },
      acquireGpuLock: async () => {
        await Promise.resolve();

        return () => {};
      },
    }
  );

  assert.equal(noModels.kind, "fail");
});

test("opencode launches without any agent selection or read-only verification", async () => {
  const prepared = await prepareOpencode(launchReq(), {
    fetchModels: async () => {
      await Promise.resolve();

      return [];
    },
    acquireGpuLock: async () => {
      await Promise.resolve();

      return () => {};
    },
  });

  // A request with no endpoint never reaches the models preflight.
  assert.equal(prepared.kind, "launch");
  assert.ok(!opencode.argv(launchReq(), "cli").argv.includes("--agent"));
});

test("unsupported standalone parser variants fail config without effort retry or shared fallback", async () => {
  // Installed v2.2.5 reports "Unrecognized flag: --dispatch-unsupported-inspection-probe in command opencode debug config".
  // Substitution of --standalone is an inference; option/argument forms are synthetic compatibility cases.
  for (const diagnostic of [
    "error: unrecognized option '--standalone'",
    "Unrecognized flag: --standalone in command opencode debug config",
    "error: unknown option '--standalone'",
    "Unknown argument: standalone",
    "Unknown arguments: standalone",
  ]) {
    const parsed = opencode.parse(result("", 2, diagnostic), launchReq());
    assert.equal(parsed.status === "fail" && parsed.cls, "config", diagnostic);
    assert.equal(
      parsed.status === "fail" && parsed.retryWithoutEffort,
      undefined
    );
    const p = ports([result("", 2, diagnostic)]);
    // eslint-disable-next-line no-await-in-loop
    const run = await runDelegate(opencode, base, "cli", p);
    assert.equal(run.outcome.status === "fail" && run.outcome.cls, "config");
    assert.equal(p.launches.length, 1);
    assert.ok(
      p.launches.every((launch) => launch.argv.includes("--standalone"))
    );
  }
});

test("resume argv: opencode inserts --session before --", () => {
  const fresh = opencode.argv(launchReq(), "cli").argv;
  assert.ok(!fresh.includes("--session"));

  for (const mode of ["cli", "desktop", "vscode"] as const) {
    const { argv } = opencode.argv(launchReq({ resume: "ses_abc123" }), mode);
    const session = argv.indexOf("--session");
    const dash = argv.indexOf("--");
    assert.ok(
      session > 0 && argv[session + 1] === "ses_abc123" && session < dash,
      mode
    );
  }
});

test("opencode json text extraction", () => {
  const stream = [
    jsonText("Hello "),
    jsonText("world"),
    jsonStep({
      input: 12,
      output: 3,
      reasoning: 1,
      cache: { read: 4, write: 0 },
    }),
  ].join("\n");

  assert.deepEqual(opencode.parse(result(stream), launchReq()), {
    status: "ok",
    text: "Hello world",
    sessionId: "ses",
  });
});

const errorEvent = (error: JsonObject) =>
  JSON.stringify({ type: "error", timestamp: 0, sessionID: "ses", error });

const parseError = (error: JsonObject) =>
  opencode.parse(result(errorEvent(error)), launchReq());

test("opencode rate-limit event becomes capacity with its retry delay; quota wording stays quota", () => {
  const cases: [JsonObject, number | undefined][] = [
    [
      {
        type: "provider.rate-limit",
        message: "the cell is at capacity; retry shortly (after 30 s)",
        status: 429,
        retryAfterMs: 30_000,
      },
      30_000,
    ],
    [
      {
        type: "provider.rate-limit",
        message: "the cell is at capacity; retry shortly (after 30 s)",
      },
      undefined,
    ],
    [
      {
        message: "the cell is at capacity; retry shortly (after 30 s)",
        status: 429,
      },
      undefined,
    ],
    [
      {
        type: "provider.rate-limit",
        message: "the cell is at capacity",
        retryAfterMs: 0,
      },
      undefined,
    ],
    [
      {
        type: "provider.rate-limit",
        message: "the cell is at capacity",
        retryAfterMs: "30000",
      },
      undefined,
    ],
  ];

  for (const [error, retryAfterMs] of cases) {
    const outcome = parseError(error);
    assert.equal(outcome.status, "fail", JSON.stringify(error));
    assert.equal(
      outcome.status === "fail" && outcome.cls,
      "capacity",
      JSON.stringify(error)
    );
    assert.equal(
      outcome.status === "fail" ? outcome.retryAfterMs : undefined,
      retryAfterMs,
      JSON.stringify(error)
    );
  }

  const quota = parseError({
    type: "provider.rate-limit",
    message: "rate limit exceeded: usage limit reached",
    status: 429,
    retryAfterMs: 30_000,
  });

  assert.equal(quota.status === "fail" && quota.cls, "quota");
  assert.equal(
    quota.status === "fail" ? quota.retryAfterMs : undefined,
    undefined
  );
});

// Recorded OpenCode error events: a provider that no longer offers the model, and a rejected login.
const unavailableModel = errorEvent({
  type: "provider.no-route",
  message: "Model unavailable: lmstudio/qwen",
});

const rejectedLogin = errorEvent({
  type: "provider.auth",
  message: "Invalid credential",
  status: 401,
});

const unknownFailure = errorEvent({
  type: "provider.unknown",
  message: "something else went wrong",
});

test("opencode unavailable model is model-not-found and a rejected login is auth; unrecognized failures stay empty-output", () => {
  const cases: [string, string][] = [
    [unavailableModel, "model-not-found"],
    [rejectedLogin, "auth"],
    [unknownFailure, "empty-output"],
  ];

  for (const [stream, cls] of cases) {
    const outcome = opencode.parse(result(stream, 1), launchReq());
    assert.equal(outcome.status === "fail" && outcome.cls, cls, stream);
  }

  const unavailable = opencode.parse(result(unavailableModel, 1), launchReq());
  assert.match(
    unavailable.status === "fail" ? unavailable.detail : "",
    /Model unavailable: lmstudio\/qwen/u
  );

  // An effort variant that does not exist stays a config fault with its retry.
  const variant = opencode.parse(
    result(
      errorEvent({ type: "provider.no-route", message: "Variant unavailable" })
    ),
    launchReq()
  );

  assert.equal(variant.status === "fail" && variant.cls, "config");
  assert.equal(variant.status === "fail" && variant.retryWithoutEffort, true);
});

test("opencode unavailable model and rejected login launch once; an unrecognized failure resumes its session", async () => {
  const cases: [string, number][] = [
    [unavailableModel, 1],
    [rejectedLogin, 1],
    [unknownFailure, 2],
  ];

  for (const [stream, launches] of cases) {
    const p = ports([result(stream, 1)]);
    // eslint-disable-next-line no-await-in-loop
    const run = await runDelegate(opencode, base, "cli", p);
    assert.equal(run.outcome.status, "fail", stream);
    assert.equal(p.launches.length, launches, stream);
  }
});

test("opencode narration parses when the report starts its own line", () => {
  const stream = [
    jsonText("I'll read the plan.\n"),
    jsonText('{"status":"CLEAN","findings":[]}'),
  ].join("\n");

  const outcome = opencode.parse(result(stream), launchReq());
  assert.equal(outcome.status, "ok");
  assert.equal(
    parseReport({
      kind: "plan",
      source: "claude[0]",
      text: outcome.status === "ok" ? outcome.text : "",
    }).ok,
    true
  );

  const gluedStream = [
    jsonText("I'll read the plan."),
    jsonText('{"status":"CLEAN","findings":[]}'),
  ].join("\n");

  const gluedOutcome = opencode.parse(result(gluedStream), launchReq());
  assert.equal(gluedOutcome.status, "ok");
  assert.equal(
    parseReport({
      kind: "plan",
      source: "claude[0]",
      text: gluedOutcome.status === "ok" ? gluedOutcome.text : "",
    }).ok,
    false
  );

  const splitStream = [
    jsonText('{"status":"CLE'),
    jsonText('AN","findings":[]}'),
  ].join("\n");

  const splitOutcome = opencode.parse(result(splitStream), launchReq());
  assert.equal(splitOutcome.status, "ok");

  const splitParsed = parseReport({
    kind: "plan",
    source: "claude[0]",
    text: splitOutcome.status === "ok" ? splitOutcome.text : "",
  });

  assert.equal(splitParsed.ok, true);
  assert.equal(splitParsed.ok && splitParsed.status, "CLEAN");
});

test("opencode distinct text parts start new lines", () => {
  const stream = [
    jsonText("I'll read the plan."),
    jsonText('{"status":"CLEAN","findings":[]}', "text-1"),
  ].join("\n");

  const outcome = opencode.parse(result(stream), launchReq());
  assert.equal(outcome.status, "ok");

  const parsed = parseReport({
    kind: "plan",
    source: "opencode[0]",
    text: outcome.text,
  });

  assert.deepEqual(parsed, { ok: true, status: "CLEAN", findings: [] });
});

test("opencode nonzero exit keeps stderr class", () => {
  const outcome = opencode.parse(
    result(jsonText("partial answer"), 1, "rate limit exceeded"),
    launchReq()
  );

  assert.equal(outcome.status === "fail" && outcome.cls, "quota");

  const errorEventOutcome = opencode.parse(
    result(jsonError("rate limit exceeded: usage limit reached"), 0),
    launchReq()
  );

  assert.equal(
    errorEventOutcome.status === "fail" && errorEventOutcome.cls,
    "quota"
  );
  assert.match(
    errorEventOutcome.status === "fail" ? errorEventOutcome.detail : "",
    /usage limit reached/u
  );

  const tool = event("tool_use", {
    id: "tool-0",
    sessionID: "ses",
    messageID: "msg",
    type: "tool",
    state: {
      status: "error",
      input: {},
      error: "rate limit exceeded",
      metadata: {},
      content: [{ type: "text", text: "rate limit exceeded" }],
    },
  });

  const toolOutcome = opencode.parse(result(tool, 2), launchReq());
  assert.equal(
    toolOutcome.status === "fail" && toolOutcome.cls,
    "empty-output"
  );
});

test("opencode error after text fails", () => {
  const outcome = opencode.parse(
    result(
      [
        jsonText("answer"),
        jsonError("provider response ended unexpectedly"),
      ].join("\n")
    ),
    launchReq()
  );

  assert.equal(outcome.status, "fail");
  assert.match(
    outcome.status === "fail" ? outcome.detail : "",
    /provider response ended unexpectedly/u
  );
});

test("opencode large tool events keep usage", () => {
  const tool = event("tool_use", {
    id: "tool-0",
    sessionID: "ses",
    messageID: "msg",
    type: "tool",
    tool: "read",
    state: {
      status: "completed",
      input: { path: "big.txt" },
      output: "x".repeat(400_000),
      metadata: {},
      content: [],
    },
  });

  const stream = [
    tool,
    jsonText("done"),
    jsonStep({
      input: 10,
      output: 2,
      reasoning: 0,
      cache: { read: 5, write: 1 },
    }),
  ].join("\n");

  assert.equal(opencode.parse(result(stream), launchReq()).status, "ok");
  assert.deepEqual(opencode.usage?.(stream), {
    input: 10,
    output: 2,
    reasoning: 0,
    cacheRead: 5,
    cacheWrite: 1,
    scope: "invocation",
    provenance: "opencode.step.finish",
    inputSemantics: "uncached",
    reasoningInOutput: false,
  });
});

type UsageReader = (
  dbPath: string,
  sessionId: string,
  options: OpencodeReadOptions
) => OpencodeRead;

const readResult = (
  messages: OpencodeMessage[],
  truncated: OpencodeRead["truncated"] = null
) => ({
  messages,
  skipped: 0,
  truncated,
});

const sessionContext = (read: UsageReader) => ({
  mode: "cli" as const,
  osEnv,
  env: {},
  launchStartMs: 100,
  launchEndMs: 200,
  resumed: true,
  transcripts: {
    fs: {
      list: () => [],
      stat: () => null,
      read: () => Buffer.alloc(0),
      decompress: null,
      opencodeMessages: read,
    },
    budget: { remaining: 1024 * 1024 },
  },
});

test("opencode sessionUsage sums DB rows for the session and descendants with per-model effort keys", () => {
  const calls: {
    dbPath: string;
    sessionId: string;
    options: OpencodeReadOptions;
  }[] = [];

  const read: UsageReader = (dbPath, sessionId, options) => {
    calls.push({ dbPath, sessionId, options });

    return readResult([
      {
        depth: 0,
        createdMs: 150,
        model: "opencode-go/deepseek-v4.1-flash",
        effort: "high",
        input: 10,
        output: 2,
        reasoning: 1,
        cacheRead: 3,
        cacheWrite: 0,
      },
      {
        depth: 1,
        createdMs: 160,
        model: "opencode-go/deepseek-v4.1-flash",
        effort: "high",
        input: 5,
        output: 1,
      },
      {
        depth: 2,
        createdMs: 170,
        model: "lmstudio/qwen3.8-27b",
        effort: "low",
        input: 7,
        output: 3,
        reasoning: 2,
      },
    ]);
  };

  const session = opencode.sessionUsage?.(jsonStep({ input: 1, output: 1 }), {
    ...sessionContext(read),
    env: { XDG_DATA_HOME: "/data" },
  });

  assert.deepEqual(calls, [
    {
      dbPath: path.join("/data", "opencode", "opencode.db"),
      sessionId: "ses",
      options: { fromMs: 100, toMs: 200 },
    },
  ]);
  assert.equal(session?.complete, true);
  const usage = session?.usage;
  assert.equal(usage?.provenance, "session");
  assert.deepEqual(
    [
      usage?.input,
      usage?.output,
      usage?.cacheRead,
      usage?.cacheWrite,
      usage?.reasoning,
    ],
    [22, 6, 3, 0, 3]
  );
  assert.deepEqual(usage?.actualModels, [
    "opencode-go/deepseek-v4.1-flash",
    "lmstudio/qwen3.8-27b",
  ]);
  assert.equal(usage?.actualEffort, null);
  assert.deepEqual(
    { ...usage?.models },
    {
      "opencode-go/deepseek-v4.1-flash#high": {
        input: 15,
        output: 3,
        cacheRead: 3,
        cacheWrite: 0,
        reasoning: 1,
        turns: 1,
        bands: {
          le100k: {
            input: 15,
            output: 3,
            cacheRead: 3,
            cacheWrite: 0,
            reasoning: 1,
          },
        },
      },
      "lmstudio/qwen3.8-27b#low": {
        input: 7,
        output: 3,
        reasoning: 2,
        turns: 0,
        bands: { le100k: { input: 7, output: 3, reasoning: 2 } },
      },
    }
  );
});

test("opencode sessionUsage bounds a resumed session read to the launch window", () => {
  for (const createdMs of [1500, 2500]) {
    let seen: OpencodeReadOptions | undefined;

    const read: UsageReader = (_dbPath, _sessionId, options) => {
      seen = options;

      return readResult([
        {
          depth: 0,
          createdMs,
          model: "p/m",
          effort: "max",
          input: 8,
          output: 2,
        },
      ]);
    };

    const session = opencode.sessionUsage?.(jsonStep(), {
      ...sessionContext(read),
      launchStartMs: 1500,
      launchEndMs: 2500,
      resumed: true,
    });

    assert.deepEqual(
      seen,
      { fromMs: 1500, toMs: 2500 },
      `createdMs ${createdMs}`
    );
    assert.equal(session?.complete, true, `createdMs ${createdMs}`);
    assert.equal(session?.usage?.input, 8, `createdMs ${createdMs}`);
    assert.equal(session?.usage?.actualEffort, "max", `createdMs ${createdMs}`);
  }
});

test("opencode sessionUsage reports incomplete when DB attribution is unavailable and usage stays stdout-only", () => {
  const stdout = jsonStep({
    input: 4,
    output: 2,
    reasoning: 0,
    cache: { read: 1, write: 0 },
  });

  const stdoutUsage = {
    input: 4,
    output: 2,
    reasoning: 0,
    cacheRead: 1,
    cacheWrite: 0,
    scope: "invocation" as const,
    provenance: "opencode.step.finish",
    inputSemantics: "uncached" as const,
    reasoningInOutput: false,
  };

  const partial: OpencodeMessage[] = [
    {
      depth: 0,
      createdMs: 150,
      model: "p/m",
      effort: "max",
      input: 99,
      output: 99,
    },
  ];

  const cases: [string, UsageReader][] = [
    [
      "read error",
      () => {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
    ],
    ["no rows", () => readResult([])],
    ["truncated sessions", () => readResult(partial, "sessions")],
    ["truncated rows", () => readResult(partial, "rows")],
  ];

  for (const [label, read] of cases) {
    assert.equal(
      opencode.sessionUsage?.(stdout, sessionContext(read))?.complete,
      false,
      label
    );
    assert.deepEqual(
      opencode.usage?.(stdout, sessionContext(read)),
      stdoutUsage,
      label
    );
  }

  let calls = 0;

  const noSession = JSON.stringify({
    type: "step_finish",
    part: {
      tokens: {
        input: 4,
        output: 2,
        reasoning: 0,
        cache: { read: 1, write: 0 },
      },
    },
  });

  assert.equal(
    opencode.sessionUsage?.(
      noSession,
      sessionContext(() => {
        calls += 1;

        return readResult(partial);
      })
    )?.complete,
    false
  );
  assert.equal(calls, 0);
  assert.deepEqual(opencode.usage?.(stdout), stdoutUsage);
});

test("step event classification recognizes only top-level step events", () => {
  assert.equal(opencode.stepEvent?.('{"type":"step_start"}'), "step-start");
  assert.equal(opencode.stepEvent?.('{"type":"step_finish"}'), "step-end");
  assert.equal(opencode.stepEvent?.('{"type":"text"}'), null);
  assert.equal(opencode.stepEvent?.("invalid"), null);
});
