import assert from "node:assert/strict";
import { test } from "node:test";

import type { MeasuredUsage } from "../../../skills/dispatch/scripts/lib/usage/launch-usage.ts";
import type { HostUsageFs } from "../../../skills/dispatch/scripts/lib/usage/store.ts";
import { agy } from "../../../skills/dispatch/scripts/platforms/agy.ts";
import { claude } from "../../../skills/dispatch/scripts/platforms/claude.ts";
import { codex } from "../../../skills/dispatch/scripts/platforms/codex.ts";
import { opencode } from "../../../skills/dispatch/scripts/platforms/opencode.ts";
import { launchDelegate } from "../../../skills/dispatch/scripts/platforms/runner.ts";
import type { RunnerPorts } from "../../../skills/dispatch/scripts/platforms/runner.ts";
import type {
  DelegateRequest,
  PlatformSpec,
  Invocation,
  StdoutUsage,
} from "../../../skills/dispatch/scripts/platforms/types.ts";
import { isFreeRefusal } from "../../../skills/dispatch/scripts/toolkit/domain/launch-facts.ts";
import { buildGenMetadataBlob } from "../../helpers/agy-blob.ts";
import { defined } from "../../helpers/guards.ts";
import { bare } from "../../helpers/run-facts.ts";
import { agyDb, opencodeDb } from "../../helpers/usage-db.ts";
import type { OpencodeStore } from "../../helpers/usage-db.ts";
import {
  withSettings,
  finalAnswer,
  flush,
  harness,
  idleReq,
  idleStop,
  makeNudgeSpec,
  memUsageFs,
  ok,
  posix,
  req,
  storeOf,
  rejectsEffort,
  withReport,
} from "./helpers/runner-harness.ts";

type SessionQuery = Parameters<RunnerPorts["readSession"]>[0];

const claudeEntry = (
  atMs: number,
  input: number,
  output: number,
  model = "claude-haiku-5-5"
) =>
  JSON.stringify({
    type: "assistant",
    timestamp: new Date(atMs).toISOString(),
    effort: "low",
    message: {
      id: `m_${atMs}`,
      model,
      usage: { input_tokens: input, output_tokens: output },
    },
  });

test("OpenCode invocation rows attribute measured or launch model, effort, and window", async () => {
  const queries: SessionQuery[] = [];

  const launch = async (read: ReturnType<RunnerPorts["readSession"]>) => {
    const h = harness(posix);
    h.ports.readSession = (seen) => {
      queries.push(seen);

      return read;
    };

    const pending = launchDelegate(
      withSettings(opencode),
      {
        ...req,
        collectDiagnostics: true,
        model: "launch/model",
        effort: "high",
      },
      "cli",
      h.ports
    );

    await flush();
    h.clock.advance(25);
    h.finish(ok({ stdout: opencodeStdout({ input: 3, output: 1 }) }));
    const done = await pending;

    return [done.invocations[0]?.model, done.invocations[0]?.effort];
  };

  assert.deepEqual(
    await launch({
      complete: true,
      usage: {
        input: 12,
        output: 4,
        actualModels: ["measured/model"],
        actualEffort: "max",
        models: { "measured/model#max": { input: 12, output: 4 } },
      },
    }),
    ["measured/model", "max"]
  );
  assert.equal(queries[0]?.startMs, 0);
  assert.equal(queries[0]?.endMs, 25);

  // The launch model and effort stay when the usage names none.
  assert.deepEqual(await launch({ complete: false }), ["launch/model", "high"]);
});

/** The recorded windows of an OpenCode launch and of the resume that follows its empty answer. */
const windows = async (firstMs: number, pauseMs: number) => {
  const h = harness(posix);

  const pending = launchDelegate(
    withReport(withSettings(opencode), {
      session: () => "sess1",
      answer: finalAnswer,
    }),
    {
      ...req,
      collectDiagnostics: true,
      onResume: () => {
        h.clock.advance(pauseMs);
      },
    },
    "cli",
    h.ports
  );

  await flush();
  h.clock.advance(firstMs);
  h.finish(ok({ exit: 1, stdout: "" }));
  await flush();
  await flush();
  h.finish(ok({ stdout: "FINAL" }));
  const done = await pending;

  return done.invocations.map(({ startMs, endMs }) => [startMs, endMs]);
};

test("a resumed launch starts after the boundary millisecond of the earlier launch, or when the clock is later", async () => {
  const sameMillisecond = await windows(0, 0);
  assert.equal(sameMillisecond[0]?.[1], 0);
  assert.equal(sameMillisecond[1]?.[0], 1);
  const advanced = await windows(40, 20);
  assert.equal(advanced[1]?.[0], 60);
});

test("runner reports each attempt and each resume as it happens", async () => {
  const h = harness(posix);
  const events: unknown[] = [];

  const run = launchDelegate(
    makeNudgeSpec("sess1"),
    {
      ...idleReq,
      // eslint-disable-next-line typescript/strict-void-return -- mock callback intentionally returns void through a wrapper.
      onInvocation: (row) => events.push(row),
      // eslint-disable-next-line typescript/strict-void-return -- mock callback intentionally returns void through a wrapper.
      onResume: (id, count) => events.push([id, count]),
    },
    "cli",
    h.ports
  );

  await flush();
  await idleStop(h);
  assert.equal(events.length, 2);
  assert.deepEqual(events[1], ["sess1", 1]);
  h.finish(ok({ stdout: "FINAL" }));
  const done = await run;
  assert.equal(events[0], done.invocations[0]);
  assert.equal(events[2], done.invocations[1]);
  const failed = harness(posix);
  failed.ports.process.start = () => {
    throw new Error("launch");
  };

  const rows: Invocation[] = [];
  await assert.rejects(
    launchDelegate(
      makeNudgeSpec("sess1"),
      {
        ...req,
        onInvocation: (row) => {
          rows.push(row);
          throw new Error("observer");
        },
      },
      "cli",
      failed.ports
    ),
    /launch/u
  );
  assert.equal(rows.length, 1);
  assert.equal(defined(rows[0]).outcome, "launch-error");
});

test("the session baseline reaches the observer without diagnostics", async () => {
  const h = harness(posix);
  const rows: Invocation[] = [];

  const spec = withReport(makeNudgeSpec("sess1"), {
    usage: () => ({ covers: "session", counters: { input: 9, output: 3 } }),
  });

  const run = launchDelegate(
    spec,
    {
      ...req,
      collectDiagnostics: false,
      onInvocation: (row) => {
        rows.push(row);
      },
    },
    "cli",
    h.ports
  );

  await flush();
  h.finish(ok({ stdout: "partial" }));
  await flush();
  await flush();
  assert.equal(rows[0]?.usage?.input, 9);
  h.finish(ok({ stdout: "FINAL" }));
  await run;

  for (const row of rows) {
    assert.deepEqual(row.baseline?.counted, { input: 9, output: 3 });
    assert.equal(row.coverage, undefined);
  }
});

async function runAgyResumed(usages: StdoutUsage[]) {
  const h = harness(posix);
  let call = 0;

  const spec = withReport(
    {
      ...makeNudgeSpec("sess-agy"),
      id: agy.id,
      invocationAttribution: defined(agy.invocationAttribution),
    },
    { usage: () => usages[Math.min((call += 1) - 1, usages.length - 1)] }
  );

  const pending = launchDelegate(
    spec,
    {
      ...req,
      collectDiagnostics: true,
      model: "launch-model",
      effort: "low",
    },
    "cli",
    h.ports
  );

  await flush();
  h.finish(ok({ exit: 1, stdout: "empty" }));
  await flush();
  await flush();
  h.finish(ok({ stdout: "FINAL" }));

  return await pending;
}

const ofSession = (counters: MeasuredUsage): StdoutUsage => ({
  covers: "session",
  counters,
});

const AGY_FIRST = ofSession({
  input: 100,
  output: 10,
  actualModels: ["model-a"],
  actualEffort: "medium",
  models: { "model-a": { input: 100, output: 10 } },
});

const agySecond = (effort: { actualEffort?: string | null }) =>
  ofSession({
    input: 300,
    output: 30,
    actualModels: ["model-a", "model-b"],
    ...effort,
    models: {
      "model-a": { input: 100, output: 10 },
      "model-b": { input: 200, output: 20 },
    },
  });

test("an agy row names the model and effort of its own launch, else the requested ones", async () => {
  for (const [second, model, effort] of [
    [agySecond({ actualEffort: "high" }), "model-b", "high"],
    // A generation without an effort is a measured null; a report without the field falls back.
    [agySecond({ actualEffort: null }), "model-b", null],
    [agySecond({}), "model-b", "low"],
    // An unchanged total names no model of the second launch.
    [AGY_FIRST, "launch-model", "low"],
  ] as const) {
    const { invocations } = await runAgyResumed([AGY_FIRST, second]);

    assert.deepEqual(
      invocations.map((row) => [row.model, row.effort]),
      [
        ["model-a", "medium"],
        [model, effort],
      ]
    );
  }
});

const claudeStdout = (input: number, output: number, result = "") =>
  JSON.stringify({
    type: "result",
    result,
    session_id: "sess-win-1",
    modelUsage: {
      "claude-haiku-5-5": { inputTokens: input, outputTokens: output },
    },
  });

test("session window: a complete session read gives each launch its own records and skips the cumulative stdout", async () => {
  const h = harness(posix);
  const sessionPath = "/h/.claude/projects/-repo/sess-win-1.jsonl";
  const files: Record<string, string> = {};
  h.ports.readSession = storeOf(memUsageFs(files));
  h.ports.clock.elapsed = () => {
    h.clock.advance(1);

    return 1;
  };

  const pending = launchDelegate(
    claude,
    { ...req, collectDiagnostics: true, model: "haiku" },
    "cli",
    h.ports
  );

  await flush();
  h.clock.advance(10);
  files[sessionPath] = [
    claudeEntry(5, 90_000, 10),
    claudeEntry(8, 110_000, 20),
  ].join("\n");
  h.finish(ok({ exit: 1, stdout: claudeStdout(200_000, 30) }));
  await flush();
  await flush();
  h.clock.advance(10);
  files[sessionPath] += `\n${claudeEntry(15, 500, 5)}`;
  h.finish(ok({ stdout: claudeStdout(200_500, 35, "FINAL") }));
  const done = await pending;
  assert.equal(done.invocations.length, 2);
  assert.equal(done.invocations[0]?.usage?.provenance, "session");
  assert.equal(done.invocations[0]?.usage?.input, 200_000);
  assert.equal(done.invocations[0]?.baseline?.known, false);
  assert.equal(done.invocations[0]?.baseline?.endMs, 10);
  assert.equal(done.invocations[0]?.coverage, undefined);

  assert.equal(done.invocations[1]?.usage?.provenance, "session");
  assert.equal(done.invocations[1]?.usage?.input, 500);
  assert.equal(done.invocations[1]?.baseline?.known, false);
  assert.equal(done.invocations[1]?.baseline?.endMs, 21);
});

const recordedStep = {
  sessionId: "ses_0",
  depth: 0,
  createdMs: 0,
  model: "p/m",
  effort: null,
  input: 100,
  output: 10,
};

const opencodeStdout = (tokens?: { input: number; output: number }) =>
  [
    JSON.stringify({
      type: "text",
      sessionID: "ses_oc_1",
      part: { text: "FINAL" },
    }),
    ...(tokens
      ? [
          JSON.stringify({
            type: "step_finish",
            sessionID: "ses_oc_1",
            part: { tokens },
          }),
        ]
      : []),
  ].join("\n");

const opencodeSessionFs = (store: OpencodeStore) =>
  memUsageFs({}, { readDb: opencodeDb("ses_oc_1", () => store) });

const opencodeReporting = (input: number) =>
  withReport(withSettings(opencode), {
    usage: () => ({ covers: "launch", counters: { input, output: 0 } }),
  });

test("OpenCode launch coverage and usage source name what the session and stdout hold", async () => {
  const measured = { input: 12, output: 4 };

  const table = [
    {
      read: { messages: [recordedStep], unrecorded: 1 },
      stdout: opencodeStdout(measured),
      coverage: ["unrecorded steps"],
      source: "session",
    },
    {
      read: { unrecorded: 1 },
      stdout: opencodeStdout(),
      coverage: ["no usage"],
      source: undefined,
    },
    {
      read: { unrecorded: 1 },
      stdout: opencodeStdout(measured),
      coverage: ["unrecorded steps"],
      source: "stdout",
    },
    {
      read: { unrecorded: 1 },
      spec: opencodeReporting(0),
      stderrTail: "Error: No active subscription for this model",
      stdout: opencodeStdout(),
      coverage: ["unverified zero", "no usage"],
      source: undefined,
    },
    {
      read: { unrecorded: 1 },
      spec: opencodeReporting(-1),
      stdout: opencodeStdout(),
      coverage: ["invalid counters", "no usage"],
      source: undefined,
    },
    {
      read: { messages: [recordedStep], unrecorded: 1, skipped: 1 },
      stdout: opencodeStdout(measured),
      coverage: ["transcript unavailable"],
      source: "stdout",
    },
  ];

  for (const row of table) {
    const h = harness(posix);
    h.ports.readSession = storeOf(opencodeSessionFs(row.read));

    const pending = launchDelegate(
      row.spec ?? withSettings(opencode),
      { ...req, collectDiagnostics: true },
      "cli",
      h.ports
    );

    await flush();
    h.finish(
      ok({
        stdout: row.stdout,
        ...(row.stderrTail !== undefined && {
          exit: 1,
          stderrTail: row.stderrTail,
        }),
      })
    );
    const done = await pending;
    const [invocation] = done.invocations;
    const name = JSON.stringify([row.read, row.stdout]);

    assert.deepEqual(invocation?.coverage, row.coverage, name);
    assert.equal(invocation?.usage?.provenance, row.source, name);
  }
});

test("interrupted launch: a recovered window with an unrecorded step reports it, or no usage without a recorded step", async () => {
  for (const [messages, coverage, source] of [
    [
      [{ ...recordedStep, createdMs: RECOVERED_RECORD_MS }],
      "unrecorded steps",
      "session",
    ],
    [[], "no usage", undefined],
  ] as const) {
    const { delivered } = await continueInterrupted(withSettings(opencode), {
      usageFs: {
        readDb: opencodeDb(INTERRUPTED_SESSION, () => ({
          atMs: RECOVERED_RECORD_MS,
          messages,
          unrecorded: 1,
        })),
      },
    });

    assert.deepEqual(delivered[0]?.coverage, [coverage]);
    assert.equal(delivered[0]?.usage?.provenance, source);
  }
});

test("usage baseline: Claude three-launch chain (session, result.usage, modelUsage) leaves third launch unmeasured", async () => {
  const h = harness(posix);
  const sessionPath = "/h/.claude/projects/-repo/sess-chain.jsonl";
  const files: Record<string, string> = {};
  h.ports.readSession = storeOf(memUsageFs(files));

  const pending = launchDelegate(
    claude,
    { ...req, collectDiagnostics: true, timeoutMs: 1_800_000 },
    "cli",
    h.ports
  );

  await flush();
  h.clock.advance(10);
  files[sessionPath] = claudeEntry(5, 100, 10);
  h.finish(
    ok({
      exit: 1,
      stdout: JSON.stringify({
        type: "result",
        result: "",
        session_id: "sess-chain",
        modelUsage: { m: { inputTokens: 100, outputTokens: 10 } },
      }),
    })
  );
  await flush();
  await flush();
  h.clock.advance(1_500_000 - h.clock.now());
  files[sessionPath] = "";
  h.finish(
    ok({
      exit: null,
      stdout: JSON.stringify({
        type: "result",
        result: "",
        session_id: "sess-chain",
        usage: { input_tokens: 20, output_tokens: 3 },
      }),
    })
  );
  await flush();
  await flush();
  h.clock.advance(10);
  h.finish(
    ok({
      stdout: JSON.stringify({
        type: "result",
        result: "FINAL",
        session_id: "sess-chain",
        modelUsage: { m: { inputTokens: 999, outputTokens: 99 } },
      }),
    })
  );
  const done = await pending;
  assert.equal(done.invocations[0]?.usage?.provenance, "session");
  assert.equal(done.invocations[0]?.baseline?.known, false);
  assert.equal(done.invocations[1]?.usage?.provenance, "stdout");
  assert.equal(done.invocations[1]?.usage?.input, 20);
  assert.deepEqual(done.invocations[1]?.coverage, ["transcript unavailable"]);
  assert.equal(done.invocations[1]?.baseline?.known, false);
  assert.equal(done.invocations[2]?.usage, undefined);
  assert.deepEqual(done.invocations[2]?.coverage, ["transcript unavailable"]);
  assert.equal(done.invocations[2]?.baseline?.known, false);
});

test("usage baseline: an unmeasured middle launch leaves a later cumulative launch unmeasured", async () => {
  const h = harness(posix);
  h.ports.readSession = storeOf(memUsageFs({}));

  const pending = launchDelegate(
    claude,
    { ...req, collectDiagnostics: true, timeoutMs: 1_800_000 },
    "cli",
    h.ports
  );

  await flush();
  h.clock.advance(10);
  h.finish(
    ok({
      exit: 1,
      stdout: JSON.stringify({
        type: "result",
        result: "",
        session_id: "sess-mid",
        modelUsage: { m: { inputTokens: 50, outputTokens: 5 } },
      }),
    })
  );
  await flush();
  await flush();
  h.clock.advance(1_500_000 - h.clock.now());
  h.finish(
    ok({
      exit: null,
      stdout: JSON.stringify({
        type: "result",
        result: "",
        session_id: "sess-mid",
      }),
    })
  );
  await flush();
  await flush();
  h.clock.advance(10);
  h.finish(
    ok({
      stdout: JSON.stringify({
        type: "result",
        result: "FINAL",
        session_id: "sess-mid",
        modelUsage: { m: { inputTokens: 120, outputTokens: 12 } },
      }),
    })
  );
  const done = await pending;
  assert.equal(done.invocations[0]?.usage?.provenance, "stdout");
  assert.equal(done.invocations[0]?.baseline?.known, true);
  assert.equal(done.invocations[1]?.usage, undefined);
  assert.equal(done.invocations[1]?.baseline?.known, false);
  assert.equal(done.invocations[2]?.usage, undefined);
  assert.equal(done.invocations[2]?.baseline?.known, false);
});

test("Delegate response counts exclude resumed overlap at the launch boundary", async () => {
  const h = harness(posix);
  const sessionPath = "/h/.claude/projects/-repo/sess-wait.jsonl";
  const files: Record<string, string> = {};
  h.ports.readSession = storeOf(memUsageFs(files));
  let clockTime = 1000;
  let waitChecks = 0;
  h.ports.clock.now = () => clockTime;
  let elapsed = 0;
  h.ports.clock.elapsed = () => {
    waitChecks += 1;

    if (waitChecks >= 3) {
      clockTime = 1001;
    }

    return (elapsed += 0.5);
  };

  const pending = launchDelegate(
    claude,
    { ...req, collectDiagnostics: true },
    "cli",
    h.ports
  );

  await flush();
  files[sessionPath] = claudeEntry(1000, 100, 10);
  h.finish(
    ok({
      exit: 1,
      stdout: JSON.stringify({
        type: "result",
        result: "",
        session_id: "sess-wait",
        modelUsage: { m: { inputTokens: 100, outputTokens: 10 } },
      }),
    })
  );
  await flush();
  await flush();
  // The last streaming update for the first message arrives during the resume.
  const replay = claudeEntry(1001, 100, 10).replace("m_1001", "m_1000");
  files[sessionPath] += `\n${[replay, claudeEntry(1002, 200, 20)].join("\n")}`;
  clockTime = 1005;
  h.finish(
    ok({
      stdout: JSON.stringify({
        type: "result",
        result: "FINAL",
        session_id: "sess-wait",
        modelUsage: { m: { inputTokens: 300, outputTokens: 30 } },
      }),
    })
  );
  const done = await pending;
  assert.equal(done.invocations[0]?.usage?.input, 100);
  assert.deepEqual(
    done.invocations.map((i) =>
      i.responses?.map((r) => [r.observed, r.uncachedInput])
    ),
    [[[1, 100]], [[1, 200]]]
  );
  assert.equal(done.invocations[1]?.usage?.input, 300);
  assert.equal(done.invocations[1]?.usage?.provenance, "session");

  // Saved window end across a new runner call
  const h2 = harness(posix);
  h2.ports.readSession = storeOf(
    memUsageFs({
      "/h/.claude/projects/-repo/sess-wait2.jsonl": [
        claudeEntry(2000, 100, 10),
        claudeEntry(2001, 300, 30),
      ].join("\n"),
    })
  );
  let c2 = 2000;
  h2.ports.clock.now = () => c2;
  let e2 = 0;
  h2.ports.clock.elapsed = () => {
    e2 += 0.5;

    if (e2 >= 1 && c2 < 2001) {
      c2 = 2001;
    }

    return e2;
  };

  const p2 = launchDelegate(
    claude,
    {
      ...req,
      collectDiagnostics: true,
      resume: "sess-wait2",
      baseline: { known: false, endMs: 2000 },
    },
    "cli",
    h2.ports
  );

  c2 = 2005;
  await flush();
  h2.finish(
    ok({
      stdout: JSON.stringify({
        type: "result",
        result: "FINAL",
        session_id: "sess-wait2",
      }),
    })
  );
  const d2 = await p2;
  assert.equal(d2.invocations[0]?.usage?.input, 300);
  assert.equal(d2.invocations[0]?.usage?.provenance, "session");
});

test("session window: clock behind past 5 ms launches before deadline with incomplete read", async () => {
  const h = harness(posix);
  const sessionPath = "/h/.claude/projects/-repo/sess-behind.jsonl";
  h.ports.readSession = storeOf(
    memUsageFs({
      [sessionPath]: claudeEntry(1001, 50, 5),
    })
  );
  h.ports.clock.now = () => 1000;
  let elapsed = 0;
  h.ports.clock.elapsed = () => (elapsed += 2);

  const pending = launchDelegate(
    claude,
    {
      ...req,
      collectDiagnostics: true,
      resume: "sess-behind",
      baseline: { known: true, endMs: 1000 },
    },
    "cli",
    h.ports
  );

  await flush();
  h.finish(
    ok({
      stdout: JSON.stringify({
        type: "result",
        result: "FINAL",
        session_id: "sess-behind",
        modelUsage: { m: { inputTokens: 70, outputTokens: 7 } },
      }),
    })
  );
  const done = await pending;
  assert.equal(done.outcome.status, "ok");
  assert.equal(done.invocations[0]?.usage?.provenance, "stdout");
  assert.deepEqual(done.invocations[0]?.coverage, ["transcript unavailable"]);
});

test("session window: a Claude launch stopped for wrap-up is measured through its preset session", async () => {
  const h = harness(posix);

  h.ports.readSession = storeOf(
    memUsageFs({
      "/h/.claude/projects/-repo/N0NCE.jsonl": claudeEntry(60_000, 40, 4),
    })
  );

  const pending = launchDelegate(
    claude,
    { ...req, collectDiagnostics: true, timeoutMs: 1_800_000 },
    "cli",
    h.ports
  );

  await flush();
  h.clock.advance(1_500_000);
  await flush();
  h.finish(ok({ exit: null, stdout: "" }));
  await flush();
  await flush();
  h.finish(ok());
  const { invocations } = await pending;
  assert.equal(invocations.length, 2);
  assert.equal(invocations[0]?.usage?.input, 40);
  assert.equal(invocations[0]?.coverage, undefined);
});

test("usage baseline: a fresh relaunch without effort counts its own session report", async () => {
  const h = harness(posix);

  const spec = withReport(makeNudgeSpec("sess1"), {
    fault: rejectsEffort,
    usage: (stdout) =>
      stdout.includes("FINAL") ? ofSession({ input: 9, output: 3 }) : undefined,
  });

  const pending = launchDelegate(
    spec,
    { ...req, collectDiagnostics: true, effort: "high" },
    "cli",
    h.ports
  );

  await flush();
  h.finish(ok({ exit: 1, stdout: "" }));
  await flush();
  await flush();
  h.finish(ok({ stdout: "FINAL" }));
  const { invocations } = await pending;
  assert.equal(invocations.length, 2);
  assert.equal(invocations[0]?.usage, undefined);
  assert.equal(invocations[1]?.usage?.input, 9);
});

test("Valid fallback survives an invalid transcript", async () => {
  const h = harness(posix);
  h.ports.readSession = () => ({ complete: false, invalidCounters: true });

  const pending = launchDelegate(
    claude,
    { ...req, collectDiagnostics: true },
    "cli",
    h.ports
  );

  await flush();
  h.finish(
    ok({
      stdout: JSON.stringify({
        type: "result",
        result: "FINAL",
        session_id: "session",
        usage: { input_tokens: 40, output_tokens: 4 },
      }),
    })
  );
  const done = await pending;
  assert.equal(done.invocations[0]?.usage?.provenance, "stdout");
  assert.equal(done.invocations[0]?.usage?.input, 40);
  assert.deepEqual(done.invocations[0]?.coverage, [
    "transcript unavailable",
    "invalid counters",
  ]);
  assert.deepEqual(done.invocations[0]?.responses, [
    { role: "delegate", basis: "unavailable", coverage: "unknown" },
  ]);
});

for (const fixture of [
  {
    name: "failed zero without a response stays unavailable",
    exit: 1,
    answer: "rate limit exceeded",
    measured: undefined,
  },
  {
    name: "a successful per-launch zero stays measured",
    exit: 0,
    answer: "FINAL",
    measured: 0,
  },
]) {
  test(fixture.name, async () => {
    const h = harness(posix);
    h.ports.readSession = storeOf(memUsageFs());

    const pending = launchDelegate(
      claude,
      { ...req, collectDiagnostics: true },
      "cli",
      h.ports
    );

    await flush();
    h.finish(
      ok({
        exit: fixture.exit,
        stdout: JSON.stringify({
          type: "result",
          result: fixture.answer,
          usage: { input_tokens: 0, output_tokens: 0 },
        }),
      })
    );
    const done = await pending;
    assert.equal(
      done.invocations[0]?.outcome,
      fixture.exit === 1 ? "quota" : "ok"
    );
    assert.equal(done.invocations[0]?.usage?.input, fixture.measured);
    assert.deepEqual(
      done.invocations[0]?.coverage,
      fixture.measured === undefined
        ? ["transcript unavailable", "unverified zero"]
        : ["transcript unavailable"]
    );
  });
}

test("a capacity refusal with an empty session window is a free refusal, and an unread session is not", async () => {
  const refusal = JSON.stringify({
    type: "error",
    sessionID: "ses_oc_1",
    error: {
      type: "provider.rate-limit",
      message: "provider overloaded",
      retryAfterMs: 3_600_000,
    },
  });

  const unreadable = memUsageFs(
    {},
    {
      readDb: () => {
        throw new Error("locked");
      },
    }
  );

  for (const [fs, coverage, free] of [
    [opencodeSessionFs({}), ["no usage"], true],
    [unreadable, ["transcript unavailable"], false],
  ] as const) {
    const h = harness(posix);
    h.ports.readSession = storeOf(fs);

    const pending = launchDelegate(
      withSettings(opencode),
      { ...req, collectDiagnostics: true },
      "cli",
      h.ports
    );

    await flush();
    h.finish(ok({ exit: 1, stdout: refusal }));
    const done = await pending;
    const invocation = defined(done.invocations[0]);

    assert.equal(invocation.outcome, "capacity");
    assert.deepEqual(invocation.coverage, coverage);
    assert.equal(invocation.usage, undefined);
    assert.equal(
      isFreeRefusal(
        bare({ outcome: invocation.outcome, coverage: invocation.coverage })
      ),
      free
    );
  }
});

test("a valid launch-window response measures zero even on failure", async () => {
  const h = harness(posix);
  h.ports.readSession = storeOf(
    memUsageFs({
      "/h/.claude/projects/-repo/sess-zero.jsonl": claudeEntry(5, 0, 0),
    })
  );

  const pending = launchDelegate(
    claude,
    { ...req, collectDiagnostics: true },
    "cli",
    h.ports
  );

  await flush();
  h.clock.advance(10);
  h.finish(
    ok({
      exit: 1,
      stdout: JSON.stringify({
        type: "result",
        session_id: "sess-zero",
        result: "rate limit exceeded",
      }),
    })
  );
  const done = await pending;
  assert.equal(done.invocations[0]?.outcome, "quota");
  assert.equal(done.invocations[0]?.usage?.provenance, "session");
  assert.equal(done.invocations[0]?.usage?.input, 0);
  assert.equal(done.invocations[0]?.usage?.output, 0);
  assert.equal(done.invocations[0]?.coverage, undefined);
});

// Interrupted-launch continuation: the saved launch start is read as its own window before the resume.
const T0 = Date.parse("2026-11-14T08:00:00.000Z");
const INTERRUPTED_SESSION = "sess-interrupted";
const SAVED_START_MS = T0 + 100;
const RECOVERED_END_MS = T0 + 1000;
const RECOVERED_RECORD_MS = T0 + 500;
const RESUME_RECORD_MS = T0 + 1500;
const RESUME_PREP_MS = 10;
const RESUME_DURATION_MS = 1000;

const CLAUDE_TRANSCRIPT = `/h/.claude/projects/-repo/${INTERRUPTED_SESSION}.jsonl`;
const CLAUDE_RECOVERED_RECORD = claudeEntry(RECOVERED_RECORD_MS, 100, 10);
const CLAUDE_RESUME_RECORD = claudeEntry(RESUME_RECORD_MS, 200, 20);

const claudeResult = (fields: {
  usage?: { input_tokens: number; output_tokens: number };
  modelUsage?: { m: { inputTokens: number; outputTokens: number } };
}) =>
  JSON.stringify({
    type: "result",
    result: "FINAL",
    session_id: INTERRUPTED_SESSION,
    ...fields,
  });

const CLAUDE_PER_LAUNCH_STDOUT = claudeResult({
  usage: { input_tokens: 7, output_tokens: 3 },
});

const CLAUDE_CUMULATIVE_STDOUT = claudeResult({
  modelUsage: { m: { inputTokens: 300, outputTokens: 30 } },
});

const PRIOR_USAGE = { input: 50, output: 5 };

interface ContinueOptions {
  files?: Record<string, string>;
  usageFs?: Partial<HostUsageFs>;
  readSession?: RunnerPorts["readSession"];
  stdout?: string;
  request?: Partial<DelegateRequest>;
  /** Runs after the recovered row is delivered and before the resume launch reads its window. */
  afterRecovered?: () => void;
  /** Runs inside the first session read, which is the recovered read. */
  duringRecoveredRead?: (advanceMs: (ms: number) => void) => void;
}

/** Continues an interrupted launch once: the recovered row, then the resume row. */
const continueInterrupted = async (
  spec: PlatformSpec,
  options: ContinueOptions = {}
) => {
  const h = harness(posix);
  const delivered: Invocation[] = [];
  const files = options.files ?? {};
  let sessionReads = 0;

  const read =
    options.readSession ?? storeOf(memUsageFs(files, options.usageFs));

  h.clock.advance(RECOVERED_END_MS);
  h.ports.readSession = (seen) => {
    sessionReads += 1;

    if (sessionReads === 1) {
      options.duringRecoveredRead?.((ms) => {
        h.clock.advance(ms);
      });
    }

    return read(seen);
  };

  const pending = launchDelegate(
    withReport(spec, { answer: () => "FINAL" }),
    {
      ...req,
      collectDiagnostics: true,
      resume: INTERRUPTED_SESSION,
      openLaunch: { startMs: SAVED_START_MS },
      ...options.request,
      onInvocation: (row) => {
        delivered.push(row);

        if (delivered.length === 1) {
          h.clock.advance(RESUME_PREP_MS);
          options.afterRecovered?.();
        }
      },
    },
    "cli",
    h.ports
  );

  await flush();
  h.clock.advance(RESUME_DURATION_MS);
  h.finish(ok({ stdout: options.stdout ?? "" }));
  const done = await pending;

  assert.equal(delivered[0]?.launched, true);
  assert.equal(delivered[0]?.startMs, SAVED_START_MS);

  return { done, delivered, launches: h.launches };
};

test("interrupted launch: usable recovered and resume windows give each launch its own session records", async () => {
  const files = {
    [CLAUDE_TRANSCRIPT]: CLAUDE_RECOVERED_RECORD,
  };

  const { done, delivered } = await continueInterrupted(claude, {
    files,
    stdout: CLAUDE_PER_LAUNCH_STDOUT,
    afterRecovered: () => {
      files[CLAUDE_TRANSCRIPT] =
        `${CLAUDE_RECOVERED_RECORD}\n${CLAUDE_RESUME_RECORD}`;
    },
  });

  assert.equal(delivered[0]?.usage?.input, 100);
  assert.equal(delivered[0]?.usage?.output, 10);
  assert.equal(delivered[0]?.usage?.provenance, "session");
  assert.equal(delivered[0]?.baseline?.known, false);
  assert.equal(delivered[0]?.coverage, undefined);
  assert.equal(done.invocations[0]?.usage?.input, 200);
  assert.equal(done.invocations[0]?.usage?.output, 20);
  assert.equal(done.invocations[0]?.usage?.provenance, "session");
  assert.equal(done.invocations[0]?.baseline?.known, false);
  assert.equal(done.invocations[0]?.coverage, undefined);
});

test("interrupted launch: a usable recovered window with an unusable resume window and a cumulative stdout total leaves the resume launch unmeasured", async () => {
  const files = {
    [CLAUDE_TRANSCRIPT]: CLAUDE_RECOVERED_RECORD,
  };

  const { done, delivered } = await continueInterrupted(claude, {
    files,
    stdout: CLAUDE_CUMULATIVE_STDOUT,
    afterRecovered: () => {
      files[CLAUDE_TRANSCRIPT] = "";
    },
  });

  assert.equal(delivered[0]?.usage?.input, 100);
  assert.equal(done.invocations[0]?.usage, undefined);
  assert.deepEqual(done.invocations[0]?.coverage, ["transcript unavailable"]);
  assert.equal(done.invocations[0]?.baseline?.known, false);
});

test("interrupted launch: an unusable recovered window with a usable resume window gives the resume launch its session records and keeps the baseline for the recovered row", async () => {
  const files: Record<string, string> = {};

  const { done, delivered } = await continueInterrupted(claude, {
    files,
    stdout: CLAUDE_PER_LAUNCH_STDOUT,
    afterRecovered: () => {
      files[CLAUDE_TRANSCRIPT] = CLAUDE_RESUME_RECORD;
    },
  });

  assert.equal(delivered[0]?.usage, undefined);
  assert.deepEqual(delivered[0]?.coverage, ["transcript unavailable"]);
  assert.equal(delivered[0]?.baseline?.known, true);
  assert.equal(done.invocations[0]?.usage?.input, 200);
  assert.equal(done.invocations[0]?.usage?.provenance, "session");
  assert.equal(done.invocations[0]?.baseline?.known, false);
});

test("interrupted launch: unusable windows on both sides with a cumulative stdout total give the resume launch the total minus the prior usage", async () => {
  const { done, delivered } = await continueInterrupted(claude, {
    files: {},
    stdout: CLAUDE_CUMULATIVE_STDOUT,
    request: { baseline: { known: true, counted: PRIOR_USAGE } },
  });

  assert.equal(delivered[0]?.usage, undefined);
  assert.equal(delivered[0]?.baseline?.known, true);
  assert.deepEqual(delivered[0]?.coverage, ["transcript unavailable"]);
  assert.equal(done.invocations[0]?.usage?.input, 250);
  assert.equal(done.invocations[0]?.usage?.output, 25);
  assert.equal(done.invocations[0]?.usage?.provenance, "stdout");
  assert.deepEqual(done.invocations[0]?.coverage, ["transcript unavailable"]);
});

test("interrupted launch: the recovered row reaches the observer first, ends before the resume row starts and is not in the result rows", async () => {
  const files = {
    [CLAUDE_TRANSCRIPT]: CLAUDE_RECOVERED_RECORD,
  };

  const { done, delivered } = await continueInterrupted(claude, {
    files,
    stdout: CLAUDE_PER_LAUNCH_STDOUT,
  });

  assert.equal(delivered.length, 2);
  assert.equal(delivered[0]?.launched, true);
  assert.equal(delivered[0]?.outcome, "timeout");
  assert.equal(done.invocations.length, 1);
  assert.equal(delivered[1], done.invocations[0]);
  assert.equal(delivered[0]?.endMs, RECOVERED_END_MS);
  assert.ok(
    (done.invocations[0]?.startMs ?? 0) >
      (delivered[0]?.endMs ?? Number.POSITIVE_INFINITY)
  );
});

test("interrupted launch: the saved nudge and wrap-up marks carry to the recovered row", async () => {
  const { delivered } = await continueInterrupted(claude, {
    files: {},
    request: {
      openLaunch: { startMs: SAVED_START_MS, nudge: true, wrapUp: true },
    },
  });

  assert.equal(delivered[0]?.startMs, SAVED_START_MS);
  assert.equal(delivered[0]?.nudge, true);
  assert.equal(delivered[0]?.wrapUp, true);
});

test("interrupted launch: a stalled resume reports each launch start to the launch observer, nudge mark included", async () => {
  const h = harness(posix);
  const starts: { startMs: number; nudge?: true }[] = [];

  const pending = launchDelegate(
    claude,
    {
      ...req,
      collectDiagnostics: true,
      onLaunch: (launch) => {
        starts.push(launch);
      },
    },
    "cli",
    h.ports
  );

  await flush();
  h.clock.advance(10);
  h.finish(
    ok({
      exit: 1,
      stdout: JSON.stringify({
        type: "result",
        result: "",
        session_id: "sess-stall",
      }),
    })
  );
  await flush();
  await flush();
  h.clock.advance(10);
  h.finish(
    ok({
      stdout: JSON.stringify({
        type: "result",
        result: "FINAL",
        session_id: "sess-stall",
      }),
    })
  );
  const done = await pending;

  assert.equal(done.invocations.length, 2);
  assert.deepEqual(
    starts.map((launch) => launch.startMs),
    done.invocations.map((row) => row.startMs)
  );
  assert.equal(starts[0]?.nudge, undefined);
  assert.equal(starts[1]?.nudge, true);
});

test("interrupted launch: a throwing launch observer leaves the continued launch and its outcome unchanged", async () => {
  const { done, launches } = await continueInterrupted(claude, {
    files: {},
    stdout: CLAUDE_PER_LAUNCH_STDOUT,
    request: {
      onLaunch: () => {
        throw new Error("observer failed");
      },
    },
  });

  assert.equal(launches.length, 1);
  assert.equal(done.outcome.status, "ok");
  assert.equal(done.invocations[0]?.launched, true);
});

test("interrupted launch: session reads that throw leave the recovered row without usage and the resume launch with its stdout report", async () => {
  const { done, delivered, launches } = await continueInterrupted(claude, {
    readSession: () => {
      throw new Error("read failed");
    },
    stdout: CLAUDE_PER_LAUNCH_STDOUT,
  });

  assert.equal(launches.length, 1);
  assert.equal(delivered[0]?.usage, undefined);
  assert.deepEqual(delivered[0]?.coverage, ["transcript unavailable"]);
  assert.equal(done.outcome.status, "ok");
  assert.equal(done.invocations[0]?.usage?.input, 7);
});

test("interrupted launch: a recovered read during which the clock passes the delegate deadline launches nothing", async () => {
  const { done, delivered, launches } = await continueInterrupted(claude, {
    files: {},
    duringRecoveredRead: (advanceMs) => {
      advanceMs(10_000);
    },
  });

  assert.equal(launches.length, 0);
  assert.equal(done.outcome.status, "fail");
  assert.equal(
    done.outcome.status === "fail" ? done.outcome.cls : undefined,
    "timeout"
  );
  assert.equal(done.invocations.length, 1);
  assert.equal(done.invocations[0]?.launched, false);
  assert.equal(delivered[0]?.launched, true);
});

test("interrupted launch: without usage collection there is no launch observer call, no recovered read and no recovered row", async () => {
  const h = harness(posix);
  const starts: unknown[] = [];
  const delivered: Invocation[] = [];
  let reads = 0;

  h.ports.readSession = () => {
    reads += 1;

    return { complete: false };
  };

  const pending = launchDelegate(
    claude,
    {
      ...req,
      resume: INTERRUPTED_SESSION,
      openLaunch: { startMs: SAVED_START_MS },
      onLaunch: (launch) => {
        starts.push(launch);
      },
      onInvocation: (row) => {
        delivered.push(row);
      },
    },
    "cli",
    h.ports
  );

  await flush();
  h.finish(ok({ stdout: CLAUDE_PER_LAUNCH_STDOUT }));
  const done = await pending;

  assert.equal(reads, 0);
  assert.deepEqual(starts, []);
  assert.equal(done.invocations.length, 1);
  assert.deepEqual(delivered, done.invocations);
});

// The cli mode keeps its transcripts and conversation databases in its own app data profile.
const AGY_PROFILE_HOME = "/h/.gemini/antigravity-cli";
const AGY_TRANSCRIPT = `${AGY_PROFILE_HOME}/brain/${INTERRUPTED_SESSION}/.system_generated/logs/transcript.jsonl`;
const AGY_CONVERSATION_DB = `${AGY_PROFILE_HOME}/conversations/${INTERRUPTED_SESSION}.db`;

interface AgyStep {
  stepIndex: number;
  ms: number;
  input: number;
  output: number;
}

const AGY_RECOVERED_STEP: AgyStep = {
  stepIndex: 1,
  ms: RECOVERED_RECORD_MS,
  input: 100,
  output: 10,
};

const AGY_RESUME_STEP: AgyStep = {
  stepIndex: 2,
  ms: RESUME_RECORD_MS,
  input: 200,
  output: 20,
};

const agyTranscriptLine = ({ stepIndex, ms, input, output }: AgyStep) =>
  JSON.stringify({
    step_index: stepIndex,
    type: "PLANNER_RESPONSE",
    created_at: new Date(ms).toISOString(),
    input_tokens: input,
    output_tokens: output,
  });

// One gen-metadata message per step: token counts, a model slug and the step index before the step.
const agyGenMetadata = ({ stepIndex, input, output }: AgyStep) =>
  buildGenMetadataBlob({
    input,
    output,
    modelSlug: "gemini-3.8-flash-n",
    lastStepIndex: stepIndex - 1,
  });

const agyGenBlobs = (transcript: string | undefined) => {
  const stepCount =
    transcript === undefined ? 0 : transcript.split("\n").length;

  return [AGY_RECOVERED_STEP, AGY_RESUME_STEP]
    .slice(0, stepCount)
    .map(agyGenMetadata);
};

// The envelope total is not the resume row's source when the session read is usable.
const AGY_STDOUT = JSON.stringify({
  conversation_id: INTERRUPTED_SESSION,
  response: "FINAL",
  usage: { input_tokens: 999, output_tokens: 99 },
});

test("interrupted launch: an Antigravity continuation reads both windows from the CLI profile's store", async () => {
  const files = {
    [AGY_CONVERSATION_DB]: "",
    [AGY_TRANSCRIPT]: agyTranscriptLine(AGY_RECOVERED_STEP),
  };

  const { done, delivered } = await continueInterrupted(agy, {
    files,
    usageFs: {
      readDb: agyDb(() => agyGenBlobs(files[AGY_TRANSCRIPT])),
    },
    stdout: AGY_STDOUT,
    afterRecovered: () => {
      files[AGY_TRANSCRIPT] = [
        agyTranscriptLine(AGY_RECOVERED_STEP),
        agyTranscriptLine(AGY_RESUME_STEP),
      ].join("\n");
    },
  });

  for (const [row, input] of [
    [delivered[0], 100],
    [done.invocations[0], 200],
  ] as const) {
    assert.equal(row?.usage?.input, input);
    assert.equal(row.usage.provenance, "session");
    assert.equal(row.coverage, undefined);
  }
});

// `codex exec resume --json` reports thread-cumulative `turn.completed` totals, so the report covers the session and the runner subtracts the baseline.
test("Codex resumed stdout fallback records the delta of the cumulative thread total", async () => {
  const h = harness(posix);
  h.ports.readSession = storeOf(memUsageFs({}));

  const pending = launchDelegate(
    withReport(codex, { answer: () => "FINAL" }),
    {
      ...req,
      collectDiagnostics: true,
      resume: "thread-1",
      baseline: { known: true, counted: { input: 100, output: 10 } },
    },
    "cli",
    h.ports
  );

  await flush();

  h.finish(
    ok({
      stdout: JSON.stringify({
        type: "turn.completed",
        usage: { input_tokens: 300, cached_input_tokens: 0, output_tokens: 30 },
      }),
    })
  );

  const done = await pending;
  const usage = done.invocations[0]?.usage;

  assert.deepEqual(
    [usage?.input, usage?.output, usage?.provenance],
    [200, 20, "stdout"]
  );
});

test("a cut launch takes its usage from the session, never from the cut output", async () => {
  const cutOutput = '{"result":"R","usage":{"input_tokens":900';

  const collected: Partial<DelegateRequest> = { collectDiagnostics: true };

  const run = async (
    stdout: string,
    recorded: readonly string[],
    fields: Partial<DelegateRequest> = collected
  ) => {
    const h = harness(posix);
    h.ports.readSession = storeOf(
      memUsageFs(
        Object.fromEntries(
          recorded.map((id, i) => [
            `/h/.claude/projects/-repo/${id}.jsonl`,
            claudeEntry(10, 10 * (i + 1), 2),
          ])
        )
      )
    );

    const spec = withReport(claude, {
      usage: () => ofSession({ input: 900, output: 90 }),
    });

    const pending = launchDelegate(
      spec,
      { ...req, onInvocation: () => {}, ...fields },
      "cli",
      h.ports
    );

    await flush();
    h.clock.advance(25);
    h.finish(ok({ stdout, truncated: true }));
    const done = await pending;

    return defined(done.invocations[0]);
  };

  // Each recorded session has its own input count, so the count names the session that was read.
  const fromOutput = await run(
    '{"session_id":"in-output","usage":{"input_tokens":900}}',
    ["N0NCE", "in-output"]
  );

  assert.equal(fromOutput.usage?.input, 20);
  assert.equal(fromOutput.usage?.provenance, "session");
  assert.equal(fromOutput.outcome, "buffer");

  const fromPreset = await run(cutOutput, ["N0NCE"]);
  assert.equal(fromPreset.usage?.input, 10);
  assert.equal(fromPreset.coverage, undefined);

  const fromResume = await run(cutOutput, ["resumed"], {
    collectDiagnostics: true,
    resume: "resumed",
  });

  assert.equal(fromResume.usage?.input, 10);

  const unreadable = await run(cutOutput, []);
  assert.equal(unreadable.usage, undefined);
  assert.deepEqual(unreadable.coverage, ["transcript unavailable"]);

  const uncollected = await run(cutOutput, ["N0NCE"], {});
  assert.equal(uncollected.usage, undefined);
});
