import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import type { JsonObject } from "../../../skills/dispatch/scripts/lib/json.ts";
import {
  acquireGpuLock,
  effectiveOpencodeLaunch,
} from "../../../skills/dispatch/scripts/platforms/opencode-runtime.ts";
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
import { defined } from "../../helpers/guards.ts";
import { opencodeDb } from "../../helpers/usage-db.ts";
import type { OpencodeStore } from "../../helpers/usage-db.ts";
import { usageFs } from "../../helpers/usage-fs.ts";
import { sessionReadOf } from "./helpers/runner-harness.ts";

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
  resume: null,
  cwd: "/repo",
  timeoutMs: 1000,
  logPath: "/log",
  briefPath: "/brief",
};

const launchReq = (over: Partial<LaunchRequest> = {}) => ({
  ...base,
  binary: "opencode",
  prompt: "P",
  briefFile: null,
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

test("OpenCode bubblewrapped launch keeps private server invocation", () => {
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

const ports = (results: ProcessResult[]) => {
  const launches: Launch[] = [];

  const p: RunnerPorts & { launches: Launch[] } = {
    launches,
    readSession: () => ({ complete: false }),
    process: {
      start: (launch) => {
        launches.push(launch);

        return {
          pid: 1,
          done: Promise.resolve(results.shift() ?? defined(results[0])),
        };
      },
      signal: () => {},
      settleGroup: async () => await Promise.resolve(true),
    },
    clock: { now: () => 0, every: () => () => {}, after: () => () => {} },
    fs: {
      readText: () => "body",
      writeText: () => {},
      realpath: (f) => f,
      readdir: () => [],
    },
    env: { HTTP_PROXY: "http://corp:8080", OPENAI_API_KEY: "sk-x" },
    osEnv,
    binary: "opencode",
    nonce: () => "n",
  };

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

const parseLaunch = (out: ProcessResult) =>
  opencode.report(out.stdout).outcome(out, launchReq());

test("`Variant unavailable` retries once without effort", async () => {
  const outcome = parseLaunch(
    result("", 1, "Error: Variant unavailable for model")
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
    const outcome = parseLaunch(result("", 1, stderr));
    assert.equal(outcome.status, "fail");
    assert.equal(outcome.status === "fail" && outcome.cls, "auth");
  }
});

test("local endpoint: /models preflight, GPU lock held for the launch, WAN proxy trap with the backend exempt", async () => {
  const events: string[] = [];

  const machine = {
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

  const p = ports([result(jsonText("R"))]);

  const run = await runDelegate(
    {
      ...opencode,
      prepare: async (launch) => await prepareOpencode(launch, machine),
    },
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

const CONFIG_SOURCES = [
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
];

test("effective config merges the selected model endpoint", async () => {
  const resolved = effectiveOpencodeLaunch(
    { ...base, model: "local/qwen" },
    CONFIG_SOURCES
  );

  assert.equal(resolved.endpoint, "http://127.0.0.1:1234/v1");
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

test("opencode without an endpoint launches with no models preflight", async () => {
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

  // A request with no endpoint never reaches the models preflight, so the empty model list does not fail it.
  assert.equal(prepared.kind, "launch");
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
    const parsed = parseLaunch(result("", 2, diagnostic));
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

  assert.deepEqual(parseLaunch(result(stream)), {
    status: "ok",
    text: "Hello world",
    sessionId: "ses",
  });
});

const errorEvent = (error: JsonObject) =>
  JSON.stringify({ type: "error", timestamp: 0, sessionID: "ses", error });

const parseError = (error: JsonObject) =>
  parseLaunch(result(errorEvent(error)));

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
    const outcome = parseLaunch(result(stream, 1));
    assert.equal(outcome.status === "fail" && outcome.cls, cls, stream);
  }

  const unavailable = parseLaunch(result(unavailableModel, 1));
  assert.match(
    unavailable.status === "fail" ? unavailable.detail : "",
    /Model unavailable: lmstudio\/qwen/u
  );

  // An effort variant that does not exist stays a config fault with its retry.
  const variant = parseLaunch(
    result(
      errorEvent({ type: "provider.no-route", message: "Variant unavailable" })
    )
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

  const outcome = parseLaunch(result(stream));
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

  const gluedOutcome = parseLaunch(result(gluedStream));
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

  const splitOutcome = parseLaunch(result(splitStream));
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

  const outcome = parseLaunch(result(stream));
  assert.equal(outcome.status, "ok");

  const parsed = parseReport({
    kind: "plan",
    source: "opencode[0]",
    text: outcome.text,
  });

  assert.deepEqual(parsed, { ok: true, status: "CLEAN", findings: [] });
});

test("opencode nonzero exit keeps stderr class", () => {
  const outcome = parseLaunch(
    result(jsonText("partial answer"), 1, "rate limit exceeded")
  );

  assert.equal(outcome.status === "fail" && outcome.cls, "quota");

  const errorEventOutcome = parseLaunch(
    result(jsonError("rate limit exceeded: usage limit reached"), 0)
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

  const toolOutcome = parseLaunch(result(tool, 2));
  assert.equal(
    toolOutcome.status === "fail" && toolOutcome.cls,
    "empty-output"
  );
});

test("opencode error after text fails", () => {
  const outcome = parseLaunch(
    result(
      [
        jsonText("answer"),
        jsonError("provider response ended unexpectedly"),
      ].join("\n")
    )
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

  assert.equal(parseLaunch(result(stream)).status, "ok");
  assert.deepEqual(opencode.report(stream).usage?.counters, {
    input: 10,
    output: 2,
    reasoning: 0,
    cacheRead: 5,
    cacheWrite: 1,
    reasoningInOutput: false,
  });
});

const readLaunch = (
  stdout: string,
  storeOf: (file: string) => OpencodeStore,
  over: { startMs?: number; endMs?: number; env?: Record<string, string> } = {}
) =>
  sessionReadOf(opencode, stdout, {
    startMs: 100,
    endMs: 200,
    resumed: true,
    ...over,
    fs: { ...usageFs({}), readDb: opencodeDb("ses", storeOf) },
  });

test("opencode session read sums DB rows for the session and descendants with per-model effort keys", () => {
  const files: string[] = [];

  const storeOf = (file: string) => {
    files.push(file);

    return {
      messages: [
        {
          sessionId: "ses_0",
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
          sessionId: "ses_1",
          depth: 1,
          createdMs: 160,
          model: "opencode-go/deepseek-v4.1-flash",
          effort: "high",
          input: 5,
          output: 1,
        },
        {
          sessionId: "ses_2",
          depth: 2,
          createdMs: 170,
          model: "lmstudio/qwen3.8-27b",
          effort: "low",
          input: 7,
          output: 3,
          reasoning: 2,
        },
      ],
    };
  };

  const session = readLaunch(jsonStep({ input: 1, output: 1 }), storeOf, {
    env: { XDG_DATA_HOME: "/data" },
  });

  assert.deepEqual(files, [path.join("/data", "opencode", "opencode.db")]);
  assert.equal(session?.complete, true);
  const usage = session?.usage;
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

test("opencode session read bounds a resumed session read to the launch window", () => {
  const step = {
    sessionId: "ses_0",
    depth: 0,
    createdMs: 1500,
    model: "p/m",
    effort: "max",
    input: 8,
    output: 2,
  };

  const session = readLaunch(
    jsonStep(),
    () => ({
      messages: [
        { ...step, createdMs: 1499, input: 100 },
        step,
        { ...step, createdMs: 2501, input: 100 },
      ],
    }),
    { startMs: 1500, endMs: 2500 }
  );

  assert.equal(session?.complete, true);
  assert.equal(session?.usage?.input, 8);
  assert.equal(session?.usage?.actualEffort, "max");
});

test("opencode session read reports incomplete when DB attribution is unavailable and usage stays stdout-only", () => {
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
    reasoningInOutput: false,
  };

  const partial = [
    {
      sessionId: "ses_0",
      depth: 0,
      createdMs: 150,
      model: "p/m",
      effort: "max",
      input: 99,
      output: 99,
    },
  ];

  const cases: [string, () => OpencodeStore][] = [
    [
      "read error",
      () => {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
    ],
    ["no rows", () => ({})],
    ["truncated sessions", () => ({ messages: partial, over: "sessions" })],
  ];

  for (const [label, storeOf] of cases) {
    assert.equal(readLaunch(stdout, storeOf)?.complete, false, label);
    assert.deepEqual(
      opencode.report(stdout).usage?.counters,
      stdoutUsage,
      label
    );
  }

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
    opencode.report(noSession).session({ stderrTail: "", resume: null }),
    null
  );
});

test("step event classification recognizes only top-level step events", () => {
  assert.equal(opencode.stepEvent?.('{"type":"step_start"}'), "step-start");
  assert.equal(opencode.stepEvent?.('{"type":"step_finish"}'), "step-end");
  assert.equal(opencode.stepEvent?.('{"type":"text"}'), null);
  assert.equal(opencode.stepEvent?.("invalid"), null);
});

const gpuLockOf = (pid: number, host = os.hostname()) =>
  JSON.stringify({ host, pid, token: "held" });

test("the GPU lock replaces the lock of a dead process, waits for a live one and refuses an owner that it cannot check", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gpu-lock-"));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const file = path.join(dir, "gpu.lock");

  fs.writeFileSync(file, gpuLockOf(2_147_483_646));
  const release = await acquireGpuLock(0, file);
  assert.match(
    fs.readFileSync(file, "utf-8"),
    new RegExp(`"pid":${process.pid},`, "u")
  );
  await assert.rejects(acquireGpuLock(0, file), {
    message: "gpu-lock-timeout",
  });
  await release();
  assert.deepEqual(fs.readdirSync(dir), []);

  for (const saved of [gpuLockOf(process.pid, "another-host"), "{}", "null"]) {
    fs.writeFileSync(file, saved);
    // oxlint-disable-next-line eslint/no-await-in-loop -- the cases share one lock file.
    await assert.rejects(acquireGpuLock(0, file), {
      message: "gpu-lock-foreign-or-unverifiable",
    });
    assert.equal(fs.readFileSync(file, "utf-8"), saved);
  }
});
