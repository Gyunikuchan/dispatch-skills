import assert from "node:assert/strict";
import { test } from "node:test";

import { agy } from "../../../skills/dispatch/scripts/platforms/agy.ts";
import { claude } from "../../../skills/dispatch/scripts/platforms/claude.ts";
import { codex } from "../../../skills/dispatch/scripts/platforms/codex.ts";
import { copilot } from "../../../skills/dispatch/scripts/platforms/copilot.ts";
import { CONTINUE_PROMPT } from "../../../skills/dispatch/scripts/platforms/launch-prompt.ts";
import { opencode } from "../../../skills/dispatch/scripts/platforms/opencode.ts";
import {
  IDLE_TIMEOUT_MS,
  launchDelegate,
} from "../../../skills/dispatch/scripts/platforms/runner.ts";
import { GUARDRAIL_HEADER } from "../../../skills/dispatch/scripts/platforms/sensitive-paths.ts";
import type {
  DelegateRequest,
  PlatformSpec,
  ProcessResult,
} from "../../../skills/dispatch/scripts/platforms/types.ts";
import {
  withSettings,
  flush,
  harness,
  makeNudgeSpec,
  ok,
  posix,
  req,
  windows,
  withReport,
} from "./helpers/runner-harness.ts";

test("fresh and resumed launches state the same run deadline", async () => {
  const h = harness(posix);

  const run = launchDelegate(
    claude,
    { ...req, timeoutMs: 1_800_000 },
    "cli",
    h.ports
  );

  await flush();
  const prompt = h.launches[0]?.argv[2] ?? "";
  const deadlineIso = new Date(1_800_000).toISOString();
  const wrapUpIso = new Date(1_500_000).toISOString();
  assert.ok(
    prompt.includes(
      `[DEADLINE]: ${deadlineIso} (30m remaining; wrap-up at ${wrapUpIso})`
    ),
    `unexpected deadline notice in: ${prompt}`
  );
  h.finish(
    ok({
      stdout: JSON.stringify({
        type: "result",
        result: "R",
        session_id: "sess-1",
      }),
    })
  );
  await run;
  {
    // resumed launch prompt states the same run deadline
    const resumed = harness(posix);

    const resumedRun = launchDelegate(
      makeNudgeSpec("sess1"),
      { ...req, timeoutMs: 1_800_000 },
      "cli",
      resumed.ports
    );

    await flush();
    resumed.finish(ok({ exit: 1, stdout: "empty" }));
    await flush();
    await flush();
    const iso = new Date(1_800_000).toISOString();
    assert.ok((resumed.launches[0]?.argv[2] ?? "").includes("[DEADLINE]:"));
    assert.ok((resumed.launches[0]?.argv[2] ?? "").includes(iso));
    assert.ok((resumed.launches[1]?.argv[2] ?? "").includes("[DEADLINE]:"));
    assert.ok((resumed.launches[1]?.argv[2] ?? "").includes(iso));
    resumed.finish(ok({ stdout: "FINAL" }));
    await resumedRun;
  }
});

test("wrap-up stop: Claude preset launch stops at deadline minus five and resumes with wrap-up", async () => {
  const h = harness(posix);

  const run = launchDelegate(
    claude,
    { ...req, timeoutMs: 1_800_000 },
    "cli",
    h.ports
  );

  await flush();
  assert.ok((h.launches[0]?.argv ?? []).includes("--session-id"));
  h.clock.advance(1_500_000);
  await flush();
  assert.deepEqual(h.signals, ["-50:SIGTERM"]);
  h.finish(ok({ exit: null, signal: "SIGTERM", stdout: "partial" }));
  await flush();
  await flush();
  assert.equal(h.launches.length, 2);
  const resumeArgv = h.launches[1]?.argv ?? [];
  assert.ok(resumeArgv.includes("--resume"));
  assert.ok(!resumeArgv.includes("--session-id"));
  const wrapPrompt = (h.launches[1]?.argv ?? []).join("\n");
  const deadlineIso = new Date(1_800_000).toISOString();
  assert.ok(
    wrapPrompt.includes("Make no further tool calls"),
    "wrap-up prompt must forbid further tool calls"
  );
  assert.ok(
    wrapPrompt.includes(`[DEADLINE]: ${deadlineIso} (5m remaining)`),
    "wrap-up launch must show 5m remaining"
  );
  assert.ok(
    !wrapPrompt.includes("wrap-up at"),
    "wrap-up launch must omit wrap-up timestamp"
  );
  h.finish(
    ok({
      stdout: JSON.stringify({
        type: "result",
        result: "FINAL",
        session_id: "sess-1",
      }),
    })
  );
  const done = await run;
  assert.equal(done.outcome.status, "ok");
  assert.equal(done.outcome.status === "ok" && done.outcome.text, "FINAL");
});

test("deadline notice: continue-resume omits wrap-up time once wrap-up instant has passed", async () => {
  const h = harness(posix);

  const base = makeNudgeSpec("sess-late");

  const spec: PlatformSpec = {
    ...base,
    report: (stdout) => ({
      ...base.report(stdout),
      session: () => (stdout.includes("partial") ? "sess-late" : null),
    }),
  };

  const run = launchDelegate(
    spec,
    { ...req, timeoutMs: 2_100_000 },
    "cli",
    h.ports
  );

  await flush();

  for (let t = 0; t < 1_920_000; t += 60_000) {
    h.clock.advance(60_000);
    h.activity();
    // eslint-disable-next-line no-await-in-loop
    await flush();
  }

  h.finish(ok({ exit: 1, stdout: "partial" }));
  await flush();
  await flush();
  assert.equal(h.launches.length, 2);
  const resumePrompt = h.launches[1]?.argv[2] ?? "";
  assert.ok(
    resumePrompt.includes(CONTINUE_PROMPT),
    "second launch must use CONTINUE_PROMPT"
  );
  assert.ok(
    !resumePrompt.includes("Make no further tool calls"),
    "second launch must not use WRAP_UP_PROMPT"
  );
  assert.ok(
    resumePrompt.includes("(3m remaining)"),
    "continue-resume must show 3m remaining"
  );
  assert.ok(
    !resumePrompt.includes("wrap-up at"),
    "continue-resume must omit past wrap-up timestamp"
  );
  h.finish(ok({ stdout: "FINAL" }));
  const done = await run;
  assert.equal(done.outcome.status, "ok");
});

test("wrap-up stop: Codex thread event stops and resumes with wrap-up inside five minutes", async () => {
  const h = harness(posix);

  const run = launchDelegate(
    codex,
    { ...req, timeoutMs: 1_800_000 },
    "cli",
    h.ports
  );

  await flush();
  h.fs.writeText(
    "/r/log",
    '{"type":"thread.started","thread_id":"thread-abc123"}\npartial'
  );

  for (let t = 0; t < 1_500_000; t += 60_000) {
    h.clock.advance(60_000);
    h.activity();
    // eslint-disable-next-line no-await-in-loop
    await flush();
  }

  assert.ok(h.signals.length > 0, "expected wrap-up stop signal");
  h.finish(
    ok({
      exit: null,
      signal: "SIGTERM",
      stdout: '{"type":"thread.started","thread_id":"thread-abc123"}\npartial',
    })
  );
  await flush();
  await flush();
  assert.equal(h.launches.length, 2);
  assert.ok((h.launches[1]?.argv ?? []).join("\n").includes("Wrap up"));
  h.finish(
    ok({
      exit: 0,
      stdout:
        '{"type":"thread.started","thread_id":"thread-abc123"}\n{"type":"item.completed","item":{"type":"agent_message","text":"FINAL"}}',
    })
  );
  const done = await run;
  assert.equal(done.outcome.status, "ok");
});

test("wrap-up stop: a run without a nameable session runs to the deadline kill", async () => {
  const h = harness(posix);

  const run = launchDelegate(
    codex,
    { ...req, timeoutMs: 1_800_000 },
    "cli",
    h.ports
  );

  await flush();
  h.fs.writeText("/r/log", "");

  for (let t = 0; t < 1_500_000; t += 60_000) {
    h.clock.advance(60_000);
    h.activity();
    // eslint-disable-next-line no-await-in-loop
    await flush();
  }

  assert.deepEqual(h.signals, []);
  assert.ok((h.launches[0]?.argv ?? []).join("\n").includes("[DEADLINE]:"));
  h.clock.advance(300_000);
  await flush();
  assert.ok(h.signals.length > 0);
  h.finish(
    ok({ exit: null, signal: "SIGTERM", stdout: "partial", timedOut: true })
  );
  const done = await run;
  assert.equal(h.launches.length, 1);
  assert.equal(done.outcome.status === "fail" && done.outcome.cls, "timeout");
});

test("wrap-up stop: a run under ten minutes never stops early", async () => {
  const h = harness(posix);

  const run = launchDelegate(
    codex,
    { ...req, timeoutMs: 9 * 60_000 },
    "cli",
    h.ports
  );

  await flush();
  h.fs.writeText(
    "/r/log",
    '{"type":"thread.started","thread_id":"thread-abc123"}'
  );

  for (let t = 0; t < 4 * 60_000; t += 60_000) {
    h.clock.advance(60_000);
    h.activity();
    // eslint-disable-next-line no-await-in-loop
    await flush();
  }

  assert.deepEqual(h.signals, []);
  const shortPrompt = (h.launches[0]?.argv ?? []).join("\n");
  assert.ok(
    shortPrompt.includes(
      `[DEADLINE]: ${new Date(9 * 60_000).toISOString()} (9m remaining)`
    )
  );
  assert.ok(
    !shortPrompt.includes("wrap-up at"),
    "short run under floor must omit wrap-up timestamp"
  );
  h.clock.advance(5 * 60_000);
  await flush();
  h.finish(
    ok({ exit: null, signal: "SIGTERM", stdout: "partial", timedOut: true })
  );
  const done = await run;
  assert.equal(h.launches.length, 1);
  assert.equal(done.outcome.status === "fail" && done.outcome.cls, "timeout");
});

test("wrap-up stop: a fresh Antigravity launch never stops early", async () => {
  const h = harness(posix);

  const run = launchDelegate(
    agy,
    { ...req, timeoutMs: 1_800_000 },
    "cli",
    h.ports
  );

  await flush();
  h.fs.writeText("/r/log", "");
  h.clock.advance(1_500_000);
  await flush();
  assert.deepEqual(h.signals, []);
  assert.ok(
    (h.launches[0]?.argv[2] ?? h.launches[0]?.argv.join(" ") ?? "").includes(
      "[DEADLINE]:"
    )
  );
  h.clock.advance(300_000);
  await flush();
  h.finish(
    ok({ exit: null, signal: "SIGTERM", stdout: "partial", timedOut: true })
  );
  const done = await run;
  assert.equal(h.launches.length, 1);
  assert.equal(done.outcome.status === "fail" && done.outcome.cls, "timeout");
});

test("wrap-up stop: a stall-resumed Antigravity run is never stopped for wrap-up", async () => {
  const h = harness(posix);
  let calls = 0;

  const spec: PlatformSpec = {
    ...agy,
    report: withReport(agy, {
      session: () => ((calls += 1) === 1 ? "conv-stall-1" : null),
      outcome: (out: ProcessResult) =>
        out.stdout.includes("FINAL")
          ? {
              status: "ok" as const,
              text: "FINAL",
              sessionId: "c",
              resume: null,
            }
          : {
              status: "fail" as const,
              cls: "empty-output" as const,
              detail: "empty",
            },
    }).report,
    argv: (r: { resume?: string | null; prompt: string; cwd: string }) => ({
      argv: [
        "bin",
        r.resume !== undefined && r.resume !== null && r.resume !== ""
          ? `resume:${r.resume}`
          : "fresh",
        r.prompt,
      ],
      env: {},
      cwd: r.cwd,
    }),
  };

  const run = launchDelegate(
    spec,
    { ...req, timeoutMs: 1_800_000 },
    "cli",
    h.ports
  );

  await flush();
  h.finish(ok({ exit: 1, stdout: "empty one" }));
  await flush();
  await flush();
  assert.equal(h.launches.length, 2);
  h.fs.writeText("/r/log", "");
  h.clock.advance(1_500_000 - h.clock.now());
  await flush();
  assert.deepEqual(h.signals, []);
  h.clock.advance(300_000);
  await flush();
  h.finish(
    ok({ exit: null, signal: "SIGTERM", stdout: "partial", timedOut: true })
  );
  const finished = await run;
  assert.equal(h.launches.length, 2);
  assert.equal(
    finished.outcome.status === "fail" && finished.outcome.cls,
    "timeout"
  );
});

test("wrap-up stop: stall-resumed launch reuses resume id when partial log names no session", async () => {
  for (const base of [claude, codex, withSettings(opencode)] as const) {
    const h = harness(posix);
    let calls = 0;

    // eslint-disable-next-line typescript/no-explicit-any -- intentional partial mock widened to exercise runner edge cases.
    const spec: any = {
      ...base,
      report: withReport(base, {
        session: () => ((calls += 1) === 1 ? "sess-stall-1" : null),
        outcome: (out: ProcessResult) =>
          out.stdout.includes("FINAL")
            ? {
                status: "ok" as const,
                text: "FINAL",
                sessionId: "s",
              }
            : {
                status: "fail" as const,
                cls: "empty-output" as const,
                detail: "empty",
              },
      }).report,
      // eslint-disable-next-line typescript/no-explicit-any -- intentional partial mock widened to exercise runner edge cases.
      argv: (r: any) => ({
        // eslint-disable-next-line typescript/strict-boolean-expressions, typescript/no-unsafe-member-access -- test predicate intentionally checks fixture value truthiness.
        argv: ["bin", r.resume ? `resume:${r.resume}` : "fresh", r.prompt],
        env: {},
        // eslint-disable-next-line typescript/no-unsafe-assignment, typescript/no-unsafe-member-access -- fixture/mock boundary: values are validated by helpers before use.
        cwd: r.cwd,
      }),
    };

    const run = launchDelegate(
      // eslint-disable-next-line typescript/no-unsafe-argument -- fixture/mock boundary: values are validated by helpers before use.
      spec,
      { ...req, timeoutMs: 1_800_000 },
      "cli",
      h.ports
    );

    // eslint-disable-next-line no-await-in-loop
    await flush();
    h.finish(ok({ exit: 1, stdout: "empty one" }));
    // eslint-disable-next-line no-await-in-loop
    await flush();
    // eslint-disable-next-line no-await-in-loop
    await flush();
    assert.match(h.launches[1]?.argv[1] ?? "", /resume:sess-stall-1/u);
    h.fs.writeText("/r/log", "");

    for (let t = h.clock.now(); t < 1_500_000; t += 60_000) {
      h.clock.advance(60_000);
      h.activity();
      // eslint-disable-next-line no-await-in-loop
      await flush();
    }

    assert.deepEqual(h.signals, ["-50:SIGTERM"]);
    h.finish(ok({ exit: null, signal: "SIGTERM", stdout: "" }));
    // eslint-disable-next-line no-await-in-loop
    await flush();
    // eslint-disable-next-line no-await-in-loop
    await flush();
    assert.equal(h.launches.length, 3);
    assert.match(h.launches[2]?.argv[1] ?? "", /resume:sess-stall-1/u);
    assert.ok((h.launches[2]?.argv[2] ?? "").includes("Wrap up"));
    h.finish(ok({ stdout: "FINAL" }));
    // eslint-disable-next-line no-await-in-loop, unicorn/no-await-expression-member -- sequential settle await is required and asserted directly.
    assert.equal((await run).outcome.status, "ok");
  }
});

test("wrap-up budget: wrap-up happens at most once per run", async () => {
  const h = harness(posix);
  const spec = makeNudgeSpec("sess1");

  const run = launchDelegate(
    spec,
    { ...req, timeoutMs: 1_800_000 },
    "cli",
    h.ports
  );

  await flush();

  for (let t = 0; t < 1_500_000; t += 60_000) {
    h.clock.advance(60_000);
    h.activity();
    // eslint-disable-next-line no-await-in-loop
    await flush();
  }

  h.finish(ok({ exit: null, signal: "SIGTERM", stdout: "partial" }));
  await flush();
  await flush();
  assert.equal(h.launches.length, 2);
  assert.ok((h.launches[1]?.argv[2] ?? "").includes("Wrap up"));
  h.clock.advance(300_000);
  await flush();
  h.finish(
    ok({ exit: null, signal: "SIGTERM", stdout: "partial", timedOut: true })
  );
  const done = await run;
  assert.equal(h.launches.length, 2);
  assert.equal(done.outcome.status === "fail" && done.outcome.cls, "timeout");
});

test("wrap-up budget: wrap-up after three stall resumes records nudge and wrapUp without consuming stall budget", async () => {
  const h = harness(posix);
  const resumes: string[] = [];
  const spec = makeNudgeSpec("sess1");

  const run = launchDelegate(
    spec,
    {
      ...req,
      timeoutMs: 1_800_000,
      onResume: (id: string) => {
        resumes.push(id);
      },
    },
    "cli",
    h.ports
  );

  await flush();

  for (let i = 0; i < 3; i += 1) {
    h.finish(
      ok({
        exit: null,
        signal: "SIGTERM",
        stdout: `empty ${i}`,
        timedOut: true,
        idleMs: IDLE_TIMEOUT_MS,
      })
    );
    // eslint-disable-next-line no-await-in-loop
    await flush();
    // eslint-disable-next-line no-await-in-loop
    await flush();
  }

  assert.equal(h.launches.length, 4);
  assert.deepEqual(resumes, ["sess1", "sess1", "sess1"]);
  h.fs.writeText("/r/log", "partial");

  for (let t = h.clock.now(); t < 1_500_000; t += 60_000) {
    h.clock.advance(60_000);
    h.activity();
    // eslint-disable-next-line no-await-in-loop
    await flush();
  }

  h.finish(ok({ exit: null, signal: "SIGTERM", stdout: "partial" }));
  await flush();
  await flush();
  assert.equal(h.launches.length, 5);
  assert.deepEqual(resumes, ["sess1", "sess1", "sess1"]);
  h.finish(ok({ stdout: "FINAL" }));
  const done = await run;
  assert.equal(done.outcome.status, "ok");
  assert.equal(done.invocations[4]?.nudge, true);
  assert.equal(done.invocations[4]?.wrapUp, true);
});

test("wrap-up fallback failures return timeout with the partial path", async () => {
  for (const reachesDeadline of [false, true]) {
    const h = harness(posix);

    const spec: PlatformSpec = {
      ...claude,
      report: withReport(claude, {
        session: () => "sess1",
        outcome: (out: ProcessResult, r: { resume?: string | null }) =>
          r.resume !== undefined && r.resume !== null && r.resume !== ""
            ? {
                status: "fail" as const,
                cls: "empty-output" as const,
                detail: "resume empty",
              }
            : {
                status: "fail" as const,
                cls: "config" as const,
                detail: "first config",
              },
      }).report,
      argv: (r: { resume?: string | null; prompt: string; cwd: string }) => ({
        argv: [
          "bin",
          r.resume !== undefined && r.resume !== null && r.resume !== ""
            ? `resume:${r.resume}`
            : "fresh",
          r.prompt,
        ],
        env: {},
        cwd: r.cwd,
      }),
    };

    const run = launchDelegate(
      spec,
      { ...req, timeoutMs: 1_800_000 },
      "cli",
      h.ports
    );

    // eslint-disable-next-line no-await-in-loop
    await flush();
    h.clock.advance(1_500_000);
    // eslint-disable-next-line no-await-in-loop
    await flush();
    h.finish(ok({ exit: 1, stdout: "first config" }));
    // eslint-disable-next-line no-await-in-loop
    await flush();
    // eslint-disable-next-line no-await-in-loop
    await flush();
    assert.equal(h.launches.length, 2, String(reachesDeadline));

    if (reachesDeadline) {
      h.clock.advance(300_000);
      // eslint-disable-next-line no-await-in-loop
      await flush();
    }

    h.finish(
      ok(
        reachesDeadline
          ? { exit: null, signal: "SIGTERM", stdout: "partial", timedOut: true }
          : { exit: 1, stdout: "resume empty" }
      )
    );
    // eslint-disable-next-line no-await-in-loop
    const done = await run;
    assert.equal(h.launches.length, 2, String(reachesDeadline));
    assert.equal(
      done.outcome.status === "fail" && done.outcome.cls,
      "timeout",
      String(reachesDeadline)
    );
    assert.match(
      done.outcome.status === "fail" ? done.outcome.detail : "",
      /partial output at/u,
      String(reachesDeadline)
    );
  }

  const argvBoom = harness(posix);

  const argvSpec: PlatformSpec = {
    ...claude,
    report: withReport(claude, {
      session: () => "sess1",
      outcome: () => ({
        status: "fail" as const,
        cls: "config" as const,
        detail: "first config",
      }),
    }).report,
    argv: (r: { resume?: string | null; prompt: string; cwd: string }) => {
      if (r.resume !== undefined && r.resume !== null && r.resume !== "") {
        throw new Error("argv boom");
      }

      return {
        argv: ["bin", "fresh", r.prompt],
        env: {},
        cwd: r.cwd,
      };
    },
  };

  const argvRun = launchDelegate(
    argvSpec,
    { ...req, timeoutMs: 1_800_000 },
    "cli",
    argvBoom.ports
  );

  await flush();
  argvBoom.clock.advance(1_500_000);
  await flush();
  argvBoom.finish(ok({ exit: 1, stdout: "first config" }));
  const argvDone = await argvRun;
  assert.equal(
    argvDone.outcome.status === "fail" && argvDone.outcome.cls,
    "timeout"
  );
  assert.match(
    argvDone.outcome.status === "fail" ? argvDone.outcome.detail : "",
    /partial output at/u
  );
});

test("wrap-up stop: Copilot with streamed output stops and resumes with wrap-up", async () => {
  const h = harness(posix);
  h.ports.nonce = () => "preset123";

  const run = launchDelegate(
    copilot,
    { ...req, timeoutMs: 1_800_000 },
    "cli",
    h.ports
  );

  await flush();
  assert.ok((h.launches[0]?.argv ?? []).includes("--session-id"));
  h.fs.writeText("/r/log", "streamed partial output");

  for (let t = 0; t < 1_500_000; t += 60_000) {
    h.clock.advance(60_000);
    h.activity();
    // eslint-disable-next-line no-await-in-loop
    await flush();
  }

  assert.deepEqual(h.signals, ["-50:SIGTERM"]);
  h.finish(
    ok({ exit: null, signal: "SIGTERM", stdout: "streamed partial output" })
  );
  await flush();
  await flush();
  assert.equal(h.launches.length, 2);
  const resumeArgv = h.launches[1]?.argv ?? [];
  assert.ok(resumeArgv.includes("--resume"));
  assert.ok(!resumeArgv.includes("--session-id"));
  const wrapPrompt = (h.launches[1]?.argv ?? []).join("\n");
  const deadlineIso = new Date(1_800_000).toISOString();
  assert.ok(
    wrapPrompt.includes("Make no further tool calls"),
    "wrap-up prompt must forbid further tool calls"
  );
  assert.ok(
    wrapPrompt.includes(`[DEADLINE]: ${deadlineIso} (5m remaining)`),
    "wrap-up launch must show 5m remaining"
  );
  assert.ok(
    !wrapPrompt.includes("wrap-up at"),
    "wrap-up launch must omit wrap-up timestamp"
  );
  h.finish(ok({ exit: 0, stdout: "FINAL answer", stderrTail: "" }));
  const finished = await run;
  assert.equal(finished.outcome.status, "ok");
});

test("wrap-up stop: Copilot without streamed output runs to the deadline kill", async () => {
  const h = harness(posix);

  const run = launchDelegate(
    copilot,
    { ...req, timeoutMs: 1_800_000 },
    "cli",
    h.ports
  );

  await flush();
  h.fs.writeText("/r/log", "");

  for (let t = 0; t < 1_500_000; t += 60_000) {
    h.clock.advance(60_000);
    h.activity();
    // eslint-disable-next-line no-await-in-loop
    await flush();
  }

  assert.deepEqual(h.signals, []);
  h.clock.advance(300_000);
  await flush();
  h.finish(ok({ exit: null, signal: "SIGTERM", stdout: "", timedOut: true }));
  const finished = await run;
  assert.equal(h.launches.length, 1);
  assert.equal(
    finished.outcome.status === "fail" && finished.outcome.cls,
    "timeout"
  );
});

test("wrap-up stop: OpenCode session event stops and resumes with wrap-up", async () => {
  const h = harness(posix);

  const run = launchDelegate(
    withSettings(opencode),
    { ...req, timeoutMs: 1_800_000 },
    "cli",
    h.ports
  );

  await flush();
  h.fs.writeText(
    "/r/log",
    '{"sessionID":"sess-op-123","type":"text","part":{"text":"hi"}}\n'
  );

  for (let t = 0; t < 1_500_000; t += 60_000) {
    h.clock.advance(60_000);
    h.activity();
    // eslint-disable-next-line no-await-in-loop
    await flush();
  }

  assert.ok(h.signals.length > 0, "expected wrap-up stop signal");
  h.finish(
    ok({ exit: null, signal: "SIGTERM", stdout: '{"sessionID":"sess-op-123"}' })
  );
  await flush();
  await flush();
  assert.equal(h.launches.length, 2);
  assert.ok((h.launches[1]?.argv ?? []).join("\n").includes("Wrap up"));
  h.finish(
    ok({
      exit: 0,
      stdout:
        '{"sessionID":"sess-op-123","type":"text","part":{"text":"FINAL"}}',
    })
  );
  const finished = await run;
  assert.equal(finished.outcome.status, "ok");
});

test("wrap-up stop: failed tree kill keeps the deadline kill and returns timeout with no resume", async () => {
  const h = harness(posix);
  let calls = 0;
  const { signal } = h.ports.process;
  h.ports.process.signal = (pid: number, sig: "SIGTERM" | "SIGKILL") => {
    calls += 1;

    if (calls === 1) {
      throw new Error("kill ESRCH");
    }

    signal(pid, sig);
  };

  const run = launchDelegate(
    claude,
    { ...req, timeoutMs: 1_800_000 },
    "cli",
    h.ports
  );

  await flush();
  h.clock.advance(1_500_000);
  await flush();
  assert.equal(h.launches.length, 1);
  assert.deepEqual(h.signals, []);
  h.clock.advance(300_000);
  await flush();
  assert.deepEqual(h.signals, ["-50:SIGTERM"]);
  h.finish(
    ok({ exit: null, signal: "SIGTERM", stdout: "partial", timedOut: true })
  );
  const done = await run;
  assert.equal(h.launches.length, 1);
  assert.equal(done.outcome.status === "fail" && done.outcome.cls, "timeout");
  assert.match(
    done.outcome.status === "fail" ? done.outcome.detail : "",
    /partial output at/u
  );
});

test("wrap-up stop: teardown failure returns timeout with no resume", async () => {
  const h = harness(posix);
  h.ports.process.settleGroup = async () => {
    await Promise.resolve();

    return false;
  };

  const run = launchDelegate(
    withSettings(opencode),
    { ...req, timeoutMs: 1_800_000 },
    "cli",
    h.ports
  );

  await flush();
  h.fs.writeText(
    "/r/log",
    '{"sessionID":"sess-op-123","type":"text","part":{"text":"hi"}}\n'
  );

  for (let t = 0; t < 1_500_000; t += 60_000) {
    h.activity();
    h.clock.advance(60_000);
    // eslint-disable-next-line no-await-in-loop
    await flush();
  }

  assert.ok(h.signals.length > 0, "expected wrap-up stop signal");
  h.finish(
    ok({ exit: null, signal: "SIGTERM", stdout: '{"sessionID":"sess-op-123"}' })
  );
  const done = await run;
  assert.equal(done.result?.wrapUpStop, true);
  assert.equal(h.launches.length, 1);
  assert.equal(done.outcome.status === "fail" && done.outcome.cls, "timeout");
  assert.match(
    done.outcome.status === "fail" ? done.outcome.detail : "",
    /partial output at/u
  );
  assert.ok(
    done.result?.lifecycleError !== undefined &&
      done.result?.lifecycleError !== null &&
      done.result?.lifecycleError !== ""
  );
});

test("wrap-up stop: sandbox-inactive result returns sandbox-unsupported with no resume", async () => {
  const h = harness(posix);

  const run = launchDelegate(
    claude,
    { ...req, timeoutMs: 1_800_000, sandbox: true },
    "cli",
    h.ports
  );

  await flush();
  h.clock.advance(1_500_000);
  await flush();
  assert.deepEqual(h.signals, ["-50:SIGTERM"]);
  h.finish(
    ok({
      exit: null,
      signal: "SIGTERM",
      stdout: "partial",
      stderrTail: "Sandbox disabled, sandbox not active",
    })
  );
  await flush();
  await flush();
  const done = await run;
  assert.equal(h.launches.length, 1);
  assert.equal(
    done.outcome.status === "fail" && done.outcome.cls,
    "sandbox-unsupported"
  );
});

test("deadline notice: effort retry draws a fresh preset id and resumes send none", async () => {
  const h = harness(posix);
  let n = 0;
  h.ports.nonce = () => `preset-${(n += 1)}`;

  // eslint-disable-next-line typescript/no-explicit-any -- intentional partial mock widened to exercise runner edge cases.
  const spec: any = withReport(claude, {
    // eslint-disable-next-line typescript/no-explicit-any -- intentional partial mock widened to exercise runner edge cases.
    outcome: (out: ProcessResult, launch: any) =>
      // eslint-disable-next-line typescript/strict-boolean-expressions, typescript/no-unsafe-member-access -- test predicate intentionally checks fixture value truthiness.
      launch.effort
        ? {
            status: "fail" as const,
            cls: "config" as const,
            detail: "effort unsupported",
            retryWithoutEffort: true,
          }
        : // eslint-disable-next-line typescript/no-unsafe-argument -- fixture/mock boundary: values are validated by helpers before use.
          claude.report(out.stdout).outcome(out, launch),
  });

  const run = launchDelegate(
    // eslint-disable-next-line typescript/no-unsafe-argument -- fixture/mock boundary: values are validated by helpers before use.
    spec,
    { ...req, model: "m", effort: "high" },
    "cli",
    h.ports
  );

  await flush();
  h.finish(ok({ durationMs: 7 }));
  await flush();
  await flush();
  h.finish(
    ok({
      stdout: JSON.stringify({
        type: "result",
        result: "R",
        session_id: "sess-1",
      }),
    })
  );
  await run;
  const first = (h.launches[0]?.argv ?? []).join(" ");
  const second = (h.launches[1]?.argv ?? []).join(" ");
  assert.match(first, /--session-id preset-1/u);
  assert.match(second, /--session-id preset-2/u);
  assert.ok(!first.includes("--resume"));
  assert.ok(!second.includes("--resume"));
});

// SECTION: Resume nudges on Windows, where a prompt with a line break spills to a file

const REMINDER = "The security guardrail from your first prompt still applies.";

const count = (text: string, needle: string) => text.split(needle).length - 1;

/** The one argv entry that carries the prompt, checked to hold no line break and no spill pointer. */
const inlinePrompt = (argv: readonly string[] | undefined) => {
  const prompt = (argv ?? []).find((arg) => arg.includes("[DEADLINE]:")) ?? "";
  assert.notEqual(prompt, "", "the prompt rides on argv");
  assert.doesNotMatch(prompt, /[\r\n]/u, "the prompt is one line");
  assert.ok(!prompt.includes(GUARDRAIL_HEADER), "no full guardrail");
  assert.equal(count(prompt, REMINDER), 1, "one guardrail reminder");

  return prompt;
};

test("windows wrap-up resume reaches the model inline as one line with the guardrail reminder", async () => {
  const h = harness(windows);

  const run = launchDelegate(
    claude,
    { ...req, timeoutMs: 1_800_000 },
    "cli",
    h.ports
  );

  await flush();
  h.clock.advance(1_500_000);
  await flush();
  h.finish(ok({ exit: null, signal: "SIGTERM", stdout: "partial" }));
  await flush();
  await flush();
  // Windows stops the first launch with a taskkill process of its own.
  const launches = h.launches.filter((launch) => launch.argv[0] !== "taskkill");
  assert.equal(launches.length, 2);
  const prompt = inlinePrompt(launches[1]?.argv);
  assert.ok(prompt.includes("Make no further tool calls"));
  assert.ok(prompt.includes("(5m remaining)"));
  assert.ok(
    !(h.fs.files.get("/r/brief.md") ?? "").includes(
      "Make no further tool calls"
    ),
    "the wrap-up prompt is not spilled"
  );
  h.finish(
    ok({
      stdout: JSON.stringify({
        type: "result",
        result: "FINAL",
        session_id: "sess-1",
      }),
    })
  );
  await run;
});

test("windows continue resume reaches the model inline as one line with the guardrail reminder", async () => {
  const h = harness(windows);
  const run = launchDelegate(makeNudgeSpec("sess1"), req, "cli", h.ports);

  await flush();
  h.finish(ok({ exit: 1, stdout: "empty" }));
  await flush();
  await flush();
  assert.equal(h.launches.length, 2);
  assert.ok(inlinePrompt(h.launches[1]?.argv).includes(CONTINUE_PROMPT));
  assert.equal(h.launches[1]?.argv[1], "resume:sess1");
  h.finish(ok({ stdout: "FINAL" }));
  await run;
  assert.equal(
    h.fs.files.get("/r/brief.md")?.startsWith(GUARDRAIL_HEADER),
    true
  );
});

test("windows report-retry launch with an inline nudge sends its instruction as one line", async () => {
  const h = harness(windows, { "/r/p.md": "Original brief" });

  const run = launchDelegate(
    makeNudgeSpec("sess1"),
    {
      ...req,
      resume: "sess1",
      nudge: "Reply with only the final JSON report.",
    },
    "cli",
    h.ports
  );

  await flush();
  assert.equal(h.launches.length, 1);
  assert.equal(h.launches[0]?.argv[1], "resume:sess1");
  const prompt = inlinePrompt(h.launches[0]?.argv);
  assert.ok(prompt.includes("Reply with only the final JSON report."));
  assert.ok(!prompt.includes("Original brief"));
  assert.equal(h.fs.files.has("/r/brief.md"), false, "no spill file");
  h.finish(ok({ stdout: "FINAL" }));
  await run;
});

test("windows launches keep the full guardrail without an inline nudge", async () => {
  const cases = [
    { name: "fresh launch", over: {} },
    {
      name: "relaunch with the original brief and a valid resume id",
      over: { resume: "sess1" },
    },
    {
      name: "invalid resume id",
      over: { resume: "bad id", nudge: "Continue" },
    },
  ];

  for (const { name, over } of cases) {
    const h = harness(windows, { "/r/p.md": "Original brief" });

    const run = launchDelegate(
      makeNudgeSpec("sess1"),
      { ...req, ...over },
      "cli",
      h.ports
    );

    // eslint-disable-next-line no-await-in-loop
    await flush();
    h.finish(ok({ stdout: "FINAL" }));
    // eslint-disable-next-line no-await-in-loop
    await run;
    const spilled = h.fs.files.get("/r/brief.md") ?? "";
    assert.ok(spilled.startsWith(GUARDRAIL_HEADER), name);
    assert.ok(spilled.includes("Original brief"), name);
    assert.ok(!spilled.includes(REMINDER), name);
  }
});

const MINUTE = 60_000;

/** A caller's early-stop signal that records what the runner does with it. */
const earlyStop = (initialAtMs?: number) => {
  const reports: unknown[] = [];
  const calls = { subscribed: 0, unsubscribed: 0 };
  let armListener: ((atMs: number | null) => void) | undefined;

  const softWrapUp: NonNullable<DelegateRequest["softWrapUp"]> = {
    subscribe: (arm) => {
      calls.subscribed += 1;
      armListener = arm;

      if (initialAtMs !== undefined) {
        arm(initialAtMs);
      }

      return () => {
        calls.unsubscribed += 1;
      };
    },
    onOutcome: (report) => {
      reports.push(report);
      throw new Error("listener failure");
    },
  };

  return {
    softWrapUp,
    reports,
    calls,
    arm: (atMs: number | null) => armListener?.(atMs),
  };
};

const claudeFinal = JSON.stringify({
  type: "result",
  result: "FINAL",
  session_id: "sess-1",
});

const stopped = () => ok({ exit: null, signal: "SIGTERM", stdout: "partial" });

const startEarly = async (
  spec: PlatformSpec,
  signal: ReturnType<typeof earlyStop>,
  over: Partial<DelegateRequest> = {}
) => {
  const h = harness(posix);

  const run = launchDelegate(
    spec,
    {
      ...req,
      timeoutMs: 30 * MINUTE,
      softWrapUp: signal.softWrapUp,
      ...over,
    },
    "cli",
    h.ports
  );

  await flush();

  return { h, run };
};

const settleStop = async (h: ReturnType<typeof harness>) => {
  h.finish(stopped());
  await flush();
  await flush();
};

test("early stop: an armed time stops the launch once and resumes it for at most five minutes", async () => {
  const signal = earlyStop();
  const { h, run } = await startEarly(claude, signal);
  signal.arm(8 * MINUTE);
  h.clock.advance(8 * MINUTE - 1);
  assert.deepEqual(h.signals, []);
  h.clock.advance(1);
  assert.deepEqual(h.signals, ["-50:SIGTERM"]);
  await settleStop(h);
  assert.equal(h.launches.length, 2);
  const resumeArgv = h.launches[1]?.argv ?? [];
  assert.ok(resumeArgv.includes("--resume"));
  const prompt = resumeArgv.join("\n");
  assert.ok(prompt.includes("Make no further tool calls"));
  assert.ok(
    prompt.includes(
      `[DEADLINE]: ${new Date(13 * MINUTE).toISOString()} (5m remaining)`
    ),
    `unexpected deadline notice in: ${prompt}`
  );
  h.finish(ok({ stdout: claudeFinal }));
  const done = await run;
  assert.equal(done.outcome.status, "ok");
  assert.deepEqual(signal.reports, [{ state: "triggered" }]);
  assert.deepEqual(signal.calls, { subscribed: 1, unsubscribed: 1 });
});

test("early stop: a resume that outlives its five-minute cap times out without a second wrap-up", async () => {
  const signal = earlyStop();
  const { h, run } = await startEarly(claude, signal);
  signal.arm(8 * MINUTE);
  h.clock.advance(8 * MINUTE);
  await settleStop(h);
  signal.arm(9 * MINUTE);
  h.clock.advance(5 * MINUTE - 1);
  assert.equal(h.signals.length, 1);
  h.clock.advance(1);
  assert.equal(h.signals.length, 2);
  await settleStop(h);
  const done = await run;
  assert.equal(h.launches.length, 2);
  assert.equal(done.outcome.status === "fail" && done.outcome.cls, "timeout");
  assert.equal(signal.reports.length, 1);
});

test("early stop: the latest armed time wins, earlier or later", async () => {
  for (const [first, second] of [
    [10, 4],
    [4, 10],
  ] as const) {
    const signal = earlyStop();
    // eslint-disable-next-line no-await-in-loop -- each case runs its own harness in turn.
    const { h, run } = await startEarly(claude, signal);
    signal.arm(first * MINUTE);
    signal.arm(second * MINUTE);
    h.clock.advance(second * MINUTE - 1);
    assert.deepEqual(h.signals, []);
    h.clock.advance(1);
    assert.deepEqual(h.signals, ["-50:SIGTERM"]);
    // eslint-disable-next-line no-await-in-loop
    await settleStop(h);
    h.finish(ok({ stdout: claudeFinal }));
    // eslint-disable-next-line no-await-in-loop
    await run;
  }
});

test("early stop: a disarmed time and one at the deadline wrap-up time leave the run unchanged", async () => {
  for (const second of [null, 25 * MINUTE]) {
    const signal = earlyStop();
    // eslint-disable-next-line no-await-in-loop -- each case runs its own harness in turn.
    const { h, run } = await startEarly(claude, signal);
    signal.arm(8 * MINUTE);
    signal.arm(second);
    h.clock.advance(25 * MINUTE - 1);
    assert.deepEqual(h.signals, []);
    h.clock.advance(1);
    // eslint-disable-next-line no-await-in-loop
    await settleStop(h);
    const prompt = h.launches[1]?.argv.join("\n") ?? "";
    assert.ok(
      prompt.includes(`[DEADLINE]: ${new Date(30 * MINUTE).toISOString()}`)
    );
    h.finish(ok({ stdout: claudeFinal }));
    // eslint-disable-next-line no-await-in-loop
    await run;
    assert.deepEqual(signal.reports, []);
  }
});

test("early stop: a time already past fires at once", async () => {
  const signal = earlyStop(0);
  const { h, run } = await startEarly(claude, signal);
  assert.deepEqual(h.signals, ["-50:SIGTERM"]);
  await settleStop(h);
  h.finish(ok({ stdout: claudeFinal }));
  const done = await run;
  assert.equal(done.outcome.status, "ok");
  assert.deepEqual(signal.reports, [{ state: "triggered" }]);
});

test("early stop: an unnameable Antigravity launch reports a skip and keeps running", async () => {
  const signal = earlyStop();

  const spec: PlatformSpec = withReport(agy, {
    outcome: () => ({
      status: "ok" as const,
      text: "FINAL",
      sessionId: null,
    }),
  });

  const { h, run } = await startEarly(spec, signal);
  h.fs.writeText("/r/log", "");
  signal.arm(8 * MINUTE);
  h.clock.advance(8 * MINUTE);
  signal.arm(9 * MINUTE);
  h.clock.advance(MINUTE);
  assert.deepEqual(h.signals, []);
  h.finish(ok({ stdout: "FINAL" }));
  const done = await run;
  assert.equal(done.outcome.status, "ok");
  assert.equal(h.launches.length, 1);
  assert.deepEqual(signal.reports, [
    { state: "skipped", reason: "session-not-nameable" },
  ]);
});

test("early stop: a resumed request never subscribes", async () => {
  const signal = earlyStop(0);

  const { h, run } = await startEarly(claude, signal, { resume: "sess-1" });
  h.finish(ok({ stdout: claudeFinal }));
  await run;
  assert.equal(signal.calls.subscribed, 0);
  assert.deepEqual(h.signals, []);
});

test("early stop: a run under ten minutes still stops at the armed time", async () => {
  const signal = earlyStop();

  const { h, run } = await startEarly(claude, signal, {
    timeoutMs: 9 * MINUTE,
  });

  signal.arm(2 * MINUTE);
  h.clock.advance(2 * MINUTE);
  await settleStop(h);
  const prompt = h.launches[1]?.argv.join("\n") ?? "";
  assert.ok(
    prompt.includes(
      `[DEADLINE]: ${new Date(7 * MINUTE).toISOString()} (5m remaining)`
    )
  );
  h.finish(ok({ stdout: claudeFinal }));
  const done = await run;
  assert.equal(done.outcome.status, "ok");
});

test("early stop: a launch that exits first unsubscribes and ignores a later time", async () => {
  const signal = earlyStop();
  const { h, run } = await startEarly(claude, signal);
  signal.arm(8 * MINUTE);
  h.finish(ok({ stdout: claudeFinal }));
  await run;
  assert.equal(signal.calls.unsubscribed, 1);
  h.clock.advance(8 * MINUTE);
  assert.deepEqual(h.signals, []);
  assert.deepEqual(signal.reports, []);
});
