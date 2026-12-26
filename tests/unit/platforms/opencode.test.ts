import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import type { JsonObject } from "../../../skills/dispatch/scripts/lib/json.ts";
import {
  acquireGpuLock,
  effectiveOpencodeSettings,
} from "../../../skills/dispatch/scripts/platforms/opencode-runtime.ts";
import {
  opencode,
  prepareOpencode,
  PROXY_TRAP,
} from "../../../skills/dispatch/scripts/platforms/opencode.ts";
import { launchDelegate } from "../../../skills/dispatch/scripts/platforms/runner.ts";
import type { RunnerPorts } from "../../../skills/dispatch/scripts/platforms/runner.ts";
import type {
  DelegateRequest,
  LaunchRequest,
  Launch,
  ProcessResult,
} from "../../../skills/dispatch/scripts/platforms/types.ts";
import { parseReport } from "../../../skills/dispatch/scripts/toolkit/domain/review-reply.ts";
import { defined } from "../../helpers/guards.ts";
import { withSettings, tickingElapsed } from "./helpers/runner-harness.ts";

const EMPTY_TOKENS: JsonObject = {
  input: 0,
  output: 0,
  reasoning: 0,
  cache: { read: 0, write: 0 },
};

const osEnv = {
  os: "darwin",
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

test("opencode takes the effort as a variant of the model and the prompt after the end of the options", () => {
  for (const [effort, model] of [
    ["high", "lmstudio/qwen#high"],
    [null, "lmstudio/qwen"],
  ] as const) {
    const argv = opencode.argv(launchReq({ effort, prompt: "--help" }));

    assert.equal(argv[argv.indexOf("-m") + 1], model);
    assert.deepEqual(argv.slice(-2), ["--", "--help"]);
  }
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
    clock: {
      now: () => 0,
      elapsed: tickingElapsed(),
      every: () => () => {},
      after: () => () => {},
    },
    fs: {
      readText: () => "body",
      writeText: () => {},
      realpath: (f) => f,
      readdir: () => [],
      unlink: () => {},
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

  const run = await launchDelegate(withSettings(opencode), base, "cli", p);
  assert.equal(run.outcome.status, "ok");
  assert.equal(p.launches.length, 2);
  // eslint-disable-next-line typescript/strict-boolean-expressions -- test predicate intentionally checks fixture value truthiness.
  assert.ok(p.launches[0]?.argv.includes("lmstudio/qwen#high"));
  // eslint-disable-next-line typescript/strict-boolean-expressions -- test predicate intentionally checks fixture value truthiness.
  assert.ok(p.launches[1]?.argv.includes("lmstudio/qwen"));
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

  const run = await launchDelegate(
    withSettings(
      opencode,
      async () =>
        await prepareOpencode(
          { model: "lmstudio/qwen", endpoint: "http://127.0.0.1:1234/v1" },
          machine
        )
    ),
    base,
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

test("a local server that is offline or lacks the model fails as model-not-loaded", async () => {
  for (const models of [null, []]) {
    const prepared = await prepareOpencode(
      { model: "lmstudio/qwen", endpoint: "http://localhost:1234/v1" },
      {
        fetchModels: async () => {
          await Promise.resolve();

          return models;
        },
        acquireGpuLock: async () => {
          await Promise.resolve();

          return () => {};
        },
      }
    );

    assert.equal(
      prepared.kind === "fail" && prepared.outcome.cls,
      "model-not-loaded",
      JSON.stringify(models)
    );
  }
});

test("a remote endpoint, or none, skips model preflight, GPU locking, and the proxy trap", async () => {
  for (const endpoint of ["https://api.example.com/v1", null]) {
    const prepared = await prepareOpencode(
      { model: "lmstudio/qwen", endpoint },
      {
        // Either step ends the launch if it runs.
        fetchModels: async () => await Promise.resolve(null),
        acquireGpuLock: async () =>
          await Promise.reject(new Error("gpu-lock-timeout")),
      }
    );

    assert.deepEqual(prepared.kind === "launch" ? prepared.env : null, {});
  }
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

test("effective config merges the selected model endpoint", () => {
  const resolved = effectiveOpencodeSettings("local/qwen", CONFIG_SOURCES);

  assert.equal(resolved.endpoint, "http://127.0.0.1:1234/v1");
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
    const run = await launchDelegate(withSettings(opencode), base, "cli", p);
    assert.equal(run.outcome.status === "fail" && run.outcome.cls, "config");
    assert.equal(p.launches.length, 1);
    assert.ok(
      p.launches.every((launch) => launch.argv.includes("--standalone"))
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
  });
  assert.equal(
    opencode.report(stream).session({ stderrTail: "", resume: null }),
    "ses"
  );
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
    const run = await launchDelegate(withSettings(opencode), base, "cli", p);
    assert.equal(run.outcome.status, "fail", stream);
    assert.equal(p.launches.length, launches, stream);
  }
});

test("a report parses when it starts its own line: chunks of one text part join, a new part starts a new line", () => {
  const report = '{"status":"CLEAN","findings":[]}';

  for (const [name, events, parses] of [
    [
      "split",
      [jsonText(report.slice(0, 14)), jsonText(report.slice(14))],
      true,
    ],
    ["own line", [jsonText("I'll read it.\n"), jsonText(report)], true],
    ["glued", [jsonText("I'll read it."), jsonText(report)], false],
    ["new part", [jsonText("I'll read it."), jsonText(report, "text-1")], true],
  ] as const) {
    const outcome = parseLaunch(result(events.join("\n")));

    const parsed = parseReport({
      kind: "plan",
      source: "opencode[0]",
      text: outcome.status === "ok" ? outcome.text : "",
    });

    assert.equal(parsed.ok, parses, name);
  }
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
  });
});

test("only a top-level step_finish event ends a step", () => {
  assert.equal(opencode.endsStep?.('{"type":"step_finish"}'), true);
  assert.equal(opencode.endsStep?.('{"type":"step_start"}'), false);
  assert.equal(opencode.endsStep?.('{"type":"text"}'), false);
  assert.equal(opencode.endsStep?.("invalid"), false);
});

const DEAD_PID = 2_147_483_646;

const gpuLockOf = (pid: number, host = os.hostname()) =>
  JSON.stringify({ host, pid, token: "held" });

const gpuLockFile = (t: TestContext) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gpu-lock-"));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  return path.join(dir, "gpu.lock");
};

test("the GPU lock replaces the lock of a dead process, waits for a live one and refuses an owner that it cannot check", async (t) => {
  const file = gpuLockFile(t);

  fs.writeFileSync(file, gpuLockOf(DEAD_PID));
  const release = await acquireGpuLock(0, file);
  assert.match(
    fs.readFileSync(file, "utf-8"),
    new RegExp(`"pid":${process.pid},`, "u")
  );
  await assert.rejects(acquireGpuLock(0, file), {
    message: "gpu-lock-timeout",
  });
  await release();
  assert.deepEqual(fs.readdirSync(path.dirname(file)), []);

  for (const saved of [gpuLockOf(process.pid, "another-host"), "{}", "null"]) {
    fs.writeFileSync(file, saved);
    await assert.rejects(acquireGpuLock(0, file), {
      message: "gpu-lock-foreign-or-unverifiable",
    });
    assert.equal(fs.readFileSync(file, "utf-8"), saved);
  }
});

test("a process that died while it replaced a dead owner's GPU lock does not block the next launch", async (t) => {
  const file = gpuLockFile(t);

  fs.writeFileSync(file, gpuLockOf(DEAD_PID));
  fs.writeFileSync(`${file}.guard`, "");
  fs.writeFileSync(`${file}.break`, gpuLockOf(DEAD_PID));

  const release = await acquireGpuLock(0, file);
  assert.match(
    fs.readFileSync(file, "utf-8"),
    new RegExp(`"pid":${process.pid},`, "u")
  );
  await release();
  assert.equal(fs.existsSync(file), false);
});
