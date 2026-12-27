import assert from "node:assert/strict";
import { test } from "node:test";

import { claude } from "../../../skills/dispatch/scripts/platforms/claude.ts";
import { codex } from "../../../skills/dispatch/scripts/platforms/codex.ts";
import { copilot } from "../../../skills/dispatch/scripts/platforms/copilot.ts";
import { CONTINUE_PROMPT } from "../../../skills/dispatch/scripts/platforms/launch-prompt.ts";
import { nodeProcess } from "../../../skills/dispatch/scripts/platforms/node-process.ts";
import {
  opencode,
  prepareOpencode,
} from "../../../skills/dispatch/scripts/platforms/opencode.ts";
import { KILL_ESCALATION_MS } from "../../../skills/dispatch/scripts/platforms/process-policy.ts";
import {
  IDLE_TIMEOUT_MS,
  launchDelegate,
} from "../../../skills/dispatch/scripts/platforms/runner.ts";
import { GUARDRAIL_HEADER } from "../../../skills/dispatch/scripts/platforms/sensitive-paths.ts";
import type {
  Invocation,
  PlatformSpec,
  ProcessResult,
} from "../../../skills/dispatch/scripts/platforms/types.ts";
import { defined } from "../../helpers/guards.ts";
import {
  withSettings,
  flush,
  harness,
  idleReq,
  idleStop,
  makeNudgeSpec,
  nudgeOutcome,
  ok,
  posix,
  req,
  windows,
  withReport,
} from "./helpers/runner-harness.ts";

const GUARDRAIL_REMINDER =
  "The security guardrail from your first prompt still applies.";

/** Placeholder until the fake process registers its real callback. */
const noop = () => {};

test("Copilot retry clears only the rejected per-attempt configured effort", async () => {
  const h = harness(posix);

  const spec = withReport(copilot, {
    outcome: (out: ProcessResult, launch) =>
      // eslint-disable-next-line typescript/strict-boolean-expressions -- test predicate intentionally checks fixture value truthiness.
      launch.effort
        ? {
            status: "fail" as const,
            cls: "config" as const,
            detail: "effort unsupported",
            retryWithoutEffort: true,
          }
        : copilot.report(out.stdout).outcome(out, launch),
  });

  const pending = launchDelegate(
    spec,
    { ...req, effort: "high" },
    "cli",
    h.ports
  );

  await flush();
  h.finish(ok());
  await flush();
  await flush();
  h.finish(ok({ stdout: "answer" }));
  const result = await pending;
  assert.equal(result.outcome.status, "ok");
  assert.deepEqual(
    result.invocations.map((i) => i.configuredEffort),
    ["high", undefined]
  );
  assert.deepEqual(
    result.invocations.map((i) => i.effort),
    [null, null]
  );
  assert.ok(defined(h.launches[0]).argv.includes("high"));
  assert.ok(!defined(h.launches[1]).argv.includes("high"));
});

test("silent delegate times out idle after the idle window, before the overall deadline", async () => {
  const h = harness(posix);

  const run = launchDelegate(
    codex,
    { ...req, timeoutMs: 4 * IDLE_TIMEOUT_MS },
    "cli",
    h.ports
  );

  await flush();
  h.clock.advance(10_000);
  h.activity();
  h.clock.advance(IDLE_TIMEOUT_MS - 30_000);
  assert.deepEqual(h.signals, []);
  h.clock.advance(30_000);
  assert.deepEqual(h.signals, ["-50:SIGTERM"]);
  h.finish(ok({ exit: null, stdout: "partial" }));
  const done = await run;
  assert.equal(done.outcome.status === "fail" && done.outcome.cls, "timeout");
  assert.match(
    done.outcome.status === "fail" ? done.outcome.detail : "",
    new RegExp(
      `^idle ${Math.round(IDLE_TIMEOUT_MS / 1000)}s; partial output at \\/r\\/log$`,
      "u"
    )
  );
});

test("resume: stall resumes once after idle or empty-output with continue prompt", async () => {
  for (const first of ["idle", "empty"] as const) {
    const h = harness(posix);
    const spec = makeNudgeSpec("sess1");
    const rows: Invocation[] = [];

    const run = launchDelegate(
      spec,
      // eslint-disable-next-line typescript/strict-void-return -- mock callback intentionally returns void through a wrapper.
      { ...idleReq, onInvocation: (row) => rows.push(row) },
      "cli",
      h.ports
    );

    await flush();

    if (first === "idle") {
      await idleStop(h);
    } else {
      h.clock.advance(10);
      h.finish(ok({ exit: 1, stdout: "no answer", stderrTail: "boom" }));
      await flush();
      await flush();
    }

    h.clock.advance(10);
    h.finish(ok({ stdout: "FINAL answer" }));
    const done = await run;
    assert.equal(h.launches.length, 2, first);
    assert.equal(done.outcome.status, "ok", first);
    assert.equal(done.invocations[1]?.nudge, true, first);
    assert.deepEqual(
      rows.map(({ startMs, endMs }) => [startMs, endMs]),
      first === "idle"
        ? [
            [0, IDLE_TIMEOUT_MS],
            [IDLE_TIMEOUT_MS + 1, IDLE_TIMEOUT_MS + 10],
          ]
        : [
            [0, 10],
            [11, 20],
          ],
      first
    );

    if (first === "idle") {
      assert.match(h.launches[1]?.argv[1] ?? "", /resume:sess1/u);
      assert.ok((h.launches[1]?.argv[2] ?? "").includes(CONTINUE_PROMPT));
      assert.ok((h.fs.files.get("/r/log.stalled") ?? "").includes("## codex"));
    }
  }
});

test("resume: idle stall retries to the cap with the last valid session id", async () => {
  for (const launches of [3, 4]) {
    const h = harness(posix);

    const run = launchDelegate(
      makeNudgeSpec("sess1"),
      { ...idleReq, resumesUsed: 4 - launches },
      "cli",
      h.ports
    );

    await flush();

    for (let i = 0; i < launches - 1; i += 1) {
      await idleStop(h);
    }

    const terminal = launches === 4;

    if (terminal) {
      await idleStop(h);
    } else {
      h.finish(ok({ stdout: "FINAL answer" }));
    }

    const done = await run;
    assert.equal(h.launches.length, launches);
    assert.equal(done.outcome.status, terminal ? "fail" : "ok");
    assert.deepEqual(
      done.invocations.map(
        // SAFETY: test fixture pins the concrete shape asserted below.
        (invocation) => (invocation as { nudge?: boolean }).nudge
      ),
      done.invocations.map((_, i) => (i === 0 ? undefined : true))
    );
  }

  const h = harness(posix);

  const spec: PlatformSpec = withReport(makeNudgeSpec("sess1"), {
    session: (stdout) => (stdout === "names it" ? "sess1" : null),
  });

  const run = launchDelegate(spec, idleReq, "cli", h.ports);
  await flush();
  await idleStop(h, "names it");
  assert.match(h.launches[1]?.argv[1] ?? "", /resume:sess1/u);
  await idleStop(h);
  assert.match(h.launches[2]?.argv[1] ?? "", /resume:sess1/u);
  h.finish(ok({ stdout: "FINAL answer" }));
  // eslint-disable-next-line eslint/no-await-expression-member -- direct await member access is intentional in this assertion.
  assert.equal((await run).outcome.status, "ok");
});

test("resume: empty-output caps consecutive resumes at one even with a session id", async () => {
  const h = harness(posix);
  const run = launchDelegate(makeNudgeSpec("sess1"), req, "cli", h.ports);

  await flush();
  h.finish(ok({ exit: 1, stdout: "empty one" }));
  await flush();
  await flush();
  h.finish(ok({ exit: 1, stdout: "empty two" }));
  await flush();
  await flush();

  assert.equal(h.launches.length, 2);
  assert.match(h.launches[1]?.argv[1] ?? "", /resume:sess1/u);

  const done = await run;
  assert.equal(
    done.outcome.status === "fail" && done.outcome.cls,
    "empty-output"
  );
});

test("a stopped Copilot launch resumes its preset session after silence, but not at the deadline or with an inactive sandbox", async () => {
  for (const [timeoutMs, stderrTail, ending] of [
    [idleReq.timeoutMs, "", "resumed"],
    [idleReq.timeoutMs, "sandbox is disabled", "sandbox-unsupported"],
    [IDLE_TIMEOUT_MS - 1, "", "timeout"],
  ] as const) {
    const h = harness(posix);

    const run = launchDelegate(
      copilot,
      { ...req, timeoutMs, sandbox: true },
      "cli",
      h.ports
    );

    await flush();
    h.clock.advance(Math.min(timeoutMs, IDLE_TIMEOUT_MS));
    assert.deepEqual(h.signals, ["-50:SIGTERM"], ending);
    h.finish(ok({ exit: null, stdout: "partial", stderrTail }));
    await flush();
    await flush();

    if (ending === "resumed") {
      assert.ok(defined(h.launches[1]).argv.includes("--resume"));
      h.finish(ok({ stdout: "answer" }));
      await run;
      continue;
    }

    assert.equal(h.launches.length, 1, ending);
    const { outcome } = await run;
    assert.equal(outcome.status === "fail" && outcome.cls, ending);
    assert.equal(
      outcome.sessionId,
      ending === "timeout" ? undefined : "N0NCE",
      ending
    );
  }
});

test("resume: empty-output streak restarts after an idle stall", async () => {
  const h = harness(posix);
  const run = launchDelegate(makeNudgeSpec("sess1"), idleReq, "cli", h.ports);

  await flush();
  h.finish(ok({ exit: 1, stdout: "empty one" }));
  await flush();
  await flush();
  await idleStop(h);
  h.finish(ok({ exit: 1, stdout: "empty two" }));
  await flush();
  await flush();
  h.finish(ok({ stdout: "FINAL answer" }));

  const done = await run;
  assert.equal(done.outcome.status, "ok");
  assert.equal(h.launches.length, 4);
});

test("resume: a requested resume is marked as a nudge", async () => {
  const h = harness(posix);

  const run = launchDelegate(
    makeNudgeSpec("sess1"),
    { ...req, resume: "prior" },
    "cli",
    h.ports
  );

  await flush();
  h.finish(ok({ stdout: "FINAL answer" }));
  const done = await run;
  assert.match(h.launches[0]?.argv[1] ?? "", /resume:prior/u);
  assert.equal(done.invocations[0]?.nudge, true);
});

test("resume: capacity waits out the hint, then resumes with the continue prompt", async () => {
  const h = harness(posix);

  const spec = withReport(makeNudgeSpec("sess1"), {
    outcome: (out: ProcessResult) =>
      out.stdout.includes("FINAL")
        ? nudgeOutcome(out)
        : {
            status: "fail",
            cls: "capacity",
            detail: "at capacity",
            retryAfterMs: 30_000,
          },
  });

  const run = launchDelegate(
    spec,
    { ...req, timeoutMs: 200_000 },
    "cli",
    h.ports
  );

  await flush();
  h.finish(ok({ exit: 1, stdout: "at capacity" }));
  await flush();
  assert.equal(h.launches.length, 1);
  h.clock.advance(29_999);
  await flush();
  assert.equal(h.launches.length, 1);
  h.clock.advance(1);
  await flush();
  await flush();
  assert.equal(h.launches.length, 2);
  assert.match(h.launches[1]?.argv[1] ?? "", /resume:sess1/u);
  assert.ok((h.launches[1]?.argv[2] ?? "").includes(CONTINUE_PROMPT));
  h.finish(ok({ stdout: "FINAL answer" }));
  const done = await run;
  assert.equal(done.outcome.status, "ok");
  assert.equal(done.invocations[1]?.nudge, true);
});

test("resume prompt is one line with the guardrail reminder and continue prompt, without brief leak", async () => {
  const h = harness(posix);

  const spec = makeNudgeSpec("sess1");

  const run = launchDelegate(spec, req, "cli", h.ports);

  await flush();
  h.finish(ok({ exit: 1, stdout: "empty" }));
  await flush();
  await flush();
  h.finish(ok({ stdout: "FINAL answer" }));
  const done = await run;
  assert.equal(done.outcome.status, "ok");
  const resumePrompt = h.launches[1]?.argv[2] ?? "";
  assert.ok(resumePrompt.includes(GUARDRAIL_REMINDER));
  assert.ok(!resumePrompt.includes(GUARDRAIL_HEADER));
  assert.ok(resumePrompt.includes(CONTINUE_PROMPT));
  assert.ok(!resumePrompt.includes("Review it"));
  assert.doesNotMatch(resumePrompt, /[\r\n]/u);
  {
    // spilled first prompt does not leak brief file into resume
    const spilled = harness(posix, {
      "/r/p.md": "x".repeat(110_000),
    });

    const spilledRun = launchDelegate(
      makeNudgeSpec("sess1"),
      req,
      "cli",
      spilled.ports
    );

    await flush();
    spilled.finish(ok({ exit: 1, stdout: "empty" }));
    await flush();
    await flush();
    spilled.finish(ok({ stdout: "FINAL answer" }));
    const spilledDone = await spilledRun;
    assert.equal(spilledDone.outcome.status, "ok");
    assert.ok((spilled.launches[0]?.argv[2] ?? "").includes("Brief file:"));
    const spilledResume = spilled.launches[1]?.argv[2] ?? "";
    assert.ok(spilledResume.includes(CONTINUE_PROMPT));
    assert.ok(!spilledResume.includes("Brief file:"));
  }
});

test("resume: stall: two stalled launches in one slot both kept in stalled", async () => {
  const h = harness(posix);
  const spec = makeNudgeSpec("sess1");

  for (let i = 0; i < 2; i += 1) {
    const run = launchDelegate(spec, req, "cli", h.ports);
    await flush();
    h.finish(ok({ exit: 1, stdout: `empty ${i}` }));
    await flush();
    await flush();
    h.finish(ok({ stdout: "FINAL answer" }));
    await run;
  }

  const stalled = h.fs.files.get("/r/log.stalled") ?? "";
  assert.equal((stalled.match(/## codex/gu) ?? []).length, 2);
});

test("resume: stall: first stall with missing or unreadable stalled file still nudges", async () => {
  for (const code of ["ENOENT", "EACCES"] as const) {
    const h = harness(posix);
    const realRead = h.fs.readText;
    h.fs.readText = (f: string) => {
      if (f.endsWith(".stalled")) {
        if (code === "ENOENT") {
          throw Object.assign(new Error("missing"), { code: "ENOENT" });
        }

        throw Object.assign(new Error("denied"), { code: "EACCES" });
      }

      return realRead(f);
    };

    const run = launchDelegate(makeNudgeSpec("sess1"), req, "cli", h.ports);
    await flush();
    h.finish(ok({ exit: 1, stdout: "empty" }));
    await flush();
    await flush();
    h.finish(ok({ stdout: "FINAL answer" }));
    const done = await run;
    assert.equal(done.outcome.status, "ok", code);
    assert.equal(h.launches.length, 2, code);

    if (code === "ENOENT") {
      assert.ok(
        (h.fs.files.get("/r/log.stalled") ?? "").includes("## codex"),
        code
      );
    }
  }
});

test("resume: a stall whose resume cannot start ends with the outcome of the stall", async () => {
  type Harness = ReturnType<typeof harness>;

  const base = makeNudgeSpec("sess1");

  const cases: { name: string; specOf: (h: Harness) => PlatformSpec }[] = [
    {
      name: "the deadline passes while the runner reads the session",
      specOf: (h) =>
        withReport(base, {
          session: () => {
            h.clock.advance(10_000);

            return "sess1";
          },
        }),
    },
    {
      name: "prepare fails",
      specOf: (h) =>
        withSettings(
          base,
          async () =>
            await Promise.resolve(
              h.launches.length === 0
                ? { kind: "launch", env: {}, release: () => {} }
                : {
                    kind: "fail",
                    outcome: { status: "fail", cls: "config", detail: "nope" },
                  }
            )
        ),
    },
    {
      name: "the deadline passes in prepare",
      specOf: (h) =>
        withSettings(base, async () => {
          await Promise.resolve();

          if (h.launches.length > 0) {
            h.clock.advance(10_000);
          }

          return { kind: "launch", env: {}, release: () => {} };
        }),
    },
    {
      name: "argv throws",
      specOf: () => ({
        ...base,
        argv: (r) => {
          if (r.resume !== null) {
            throw new Error("argv boom");
          }

          return base.argv(r);
        },
      }),
    },
    {
      name: "the process start throws",
      specOf: (h) => {
        const realStart = h.ports.process.start.bind(h.ports.process);

        h.ports.process.start = (launch, io) => {
          if ((launch.argv[1] ?? "").startsWith("resume:")) {
            throw new Error("spawn boom");
          }

          return realStart(launch, io);
        };

        return base;
      },
    },
  ];

  for (const { name, specOf } of cases) {
    const h = harness(posix);
    const run = launchDelegate(specOf(h), req, "cli", h.ports);
    await flush();
    h.finish(ok({ exit: 1, stdout: "empty" }));
    const done = await run;
    assert.equal(h.launches.length, 1, name);
    assert.equal(
      done.outcome.status === "fail" && done.outcome.cls,
      "empty-output",
      name
    );
  }
});

test("stable spill: an in-run continue resume goes inline and leaves the stable file unchanged", async () => {
  const h = harness(windows);
  h.ports.binary = "C:/bin/tool.cmd";
  const stable = "/r/spill/brief-codex-0-.md";

  const request = {
    ...req,
    briefPath: "/r/log.spill.md",
    stableBriefPath: stable,
  };

  const run = launchDelegate(makeNudgeSpec("sess1"), request, "cli", h.ports);

  await flush();
  const initial = h.fs.files.get(stable) ?? "";
  assert.ok(initial.startsWith(GUARDRAIL_HEADER));
  assert.ok(!initial.includes(CONTINUE_PROMPT));
  h.finish(ok({ exit: 1, stdout: "empty" }));
  await flush();
  await flush();
  h.finish(ok({ stdout: "FINAL answer" }));
  const done = await run;

  assert.equal(done.outcome.status, "ok");
  assert.equal(h.fs.files.get(stable), initial);
  assert.equal(h.fs.files.has("/r/log.spill.md"), false);
  assert.match(
    h.launches[0]?.argv[2] ?? "",
    /Brief file: \/r\/spill\/brief-codex-0-\.md$/u
  );
  const resumePrompt = h.launches[1]?.argv[2] ?? "";
  assert.ok(resumePrompt.includes(CONTINUE_PROMPT));
  assert.ok(resumePrompt.includes(GUARDRAIL_REMINDER));
  assert.ok(!resumePrompt.includes(GUARDRAIL_HEADER));
  assert.doesNotMatch(resumePrompt, /[\r\n]/u);
});

test("silent-until-exit delegate is not idle-killed before its deadline", async () => {
  const h = harness(posix);

  const run = launchDelegate(
    claude,
    { ...req, timeoutMs: 4 * IDLE_TIMEOUT_MS },
    "cli",
    h.ports
  );

  await flush();
  h.clock.advance(3 * IDLE_TIMEOUT_MS);
  assert.deepEqual(h.signals, []);
  h.finish(ok());
  const done = await run;
  assert.equal(done.outcome.status, "ok");
});

test("active delegate is not idle while output keeps arriving", async () => {
  const h = harness(posix);

  const run = launchDelegate(
    codex,
    { ...req, timeoutMs: 4 * IDLE_TIMEOUT_MS },
    "cli",
    h.ports
  );

  await flush();

  for (let elapsed = 0; elapsed < 3 * IDLE_TIMEOUT_MS; elapsed += 60_000) {
    h.clock.advance(60_000);
    h.activity();
  }

  assert.deepEqual(h.signals, []);
  h.finish(ok());
  const done = await run;
  assert.notEqual(
    done.outcome.status === "fail" && done.outcome.cls,
    "timeout"
  );
});

test("an OpenCode run whose POSIX group is not settled fails after success, failure and timeout; other platforms do not settle one", async () => {
  const unsettled = /^timeout: .*process group.*unconfirmed/u;

  // Both CLIs read an answer from this record.
  const answer = JSON.stringify({
    type: "text",
    part: { type: "text", text: "controlled output" },
    result: "controlled output",
  });

  for (const [platform, end, settled, expected] of [
    ["opencode", "success", true, /^ok$/u],
    ["opencode", "success", false, unsettled],
    ["opencode", "failure", false, unsettled],
    ["opencode", "timeout", false, unsettled],
    ["claude", "success", false, /^ok$/u],
  ] as const) {
    const h = harness(posix);
    h.ports.process.settleGroup = async (pid) =>
      await Promise.resolve(settled && pid === 50);

    const pending = launchDelegate(
      platform === "claude" ? claude : withSettings(opencode),
      req,
      "cli",
      h.ports
    );

    await flush();

    if (end === "timeout") {
      h.clock.advance(req.timeoutMs);
    }

    h.finish(ok({ exit: end === "failure" ? 7 : 0, stdout: answer }));
    const { outcome } = await pending;
    assert.match(
      outcome.status === "ok" ? "ok" : `${outcome.cls}: ${outcome.detail}`,
      expected,
      `${platform} ${end} ${String(settled)}`
    );
  }
});

test("a stopped launch without teardown confirmation whose exit never settles ends as a timeout and starts no resume", async () => {
  const h = harness(posix);
  const run = launchDelegate(makeNudgeSpec("sess1"), idleReq, "cli", h.ports);

  await flush();
  h.clock.advance(IDLE_TIMEOUT_MS);
  await flush();
  // The teardown budget, then the wait that follows the release of the pipes.
  h.clock.advance(2 * KILL_ESCALATION_MS);
  await flush();
  h.clock.advance(KILL_ESCALATION_MS);

  const { outcome } = await run;
  assert.match(
    outcome.status === "fail" ? `${outcome.cls}: ${outcome.detail}` : "ok",
    /^timeout: .*owned process tree 50 exit was not confirmed/u
  );
  assert.equal(h.launches.length, 1);
});

test("a stopped launch without teardown confirmation that exits does not settle its POSIX group", async () => {
  const h = harness(posix);
  let groups = 0;
  h.ports.process.settleGroup = async () => {
    groups += 1;

    return await Promise.resolve(false);
  };

  const run = launchDelegate(claude, req, "cli", h.ports);

  await flush();
  h.clock.advance(req.timeoutMs);
  h.finish(ok({ exit: null, stdout: "partial" }));
  const { outcome } = await run;
  assert.match(
    outcome.status === "fail" ? `${outcome.cls}: ${outcome.detail}` : "ok",
    /^timeout: timed out/u
  );
  assert.equal(groups, 0);
});

test("OpenCode spawn failures with no PID stay not-found and signal no process group", async () => {
  for (const timing of ["before-deadline", "deadline-race"] as const) {
    const h = harness(posix);
    let finish: (result: ProcessResult) => void = noop;
    // A settlement would report the group unconfirmed and replace the class.
    h.ports.process.settleGroup = async () => await Promise.resolve(false);
    h.ports.process.start = () => ({
      pid: -1,
      // eslint-disable-next-line typescript/avoid-new -- intentional test pattern.
      done: new Promise<ProcessResult>((resolve) => {
        finish = resolve;
      }),
      release: noop,
    });

    const request = {
      ...req,
      timeoutMs: timing === "deadline-race" ? 50 : req.timeoutMs,
    };

    const pending = launchDelegate(
      withSettings(opencode),
      request,
      "cli",
      h.ports
    );

    await flush();

    if (timing === "deadline-race") {
      h.clock.advance(request.timeoutMs);
      await flush();
    }

    finish(ok({ exit: null, stderrTail: "spawn opencode ENOENT" }));
    const result = await pending;
    assert.equal(
      result.outcome.status === "fail" && result.outcome.cls,
      "not-found",
      timing
    );
    assert.deepEqual(h.signals, [], timing);
  }
});

test("POSIX owned-group checks distinguish missing groups, permission failure and bounded escalation", async (t) => {
  const descriptor = defined(
    Object.getOwnPropertyDescriptor(process, "platform")
  );

  // settleGroup reports unconfirmed on win32, so the POSIX branch needs the platform faked.
  Object.defineProperty(process, "platform", { ...descriptor, value: "linux" });
  t.after(() => Object.defineProperty(process, "platform", descriptor));

  for (const scenario of [
    "gone",
    "permission",
    "term",
    "kill",
    "unconfirmed",
  ] as const) {
    const signals: (string | number | undefined)[] = [];
    let terminated = false;
    let killed = false;

    const killMock = t.mock.method(
      process,
      "kill",
      (pid: number, signal?: string | number) => {
        assert.equal(pid, -50);
        signals.push(signal);

        if (scenario === "permission") {
          throw Object.assign(new Error("denied"), { code: "EPERM" });
        }

        if (
          scenario === "gone" ||
          (scenario === "term" && terminated) ||
          (scenario === "kill" && killed)
        ) {
          throw Object.assign(new Error("gone"), { code: "ESRCH" });
        }

        if (signal === "SIGTERM") {
          terminated = true;
        }

        if (signal === "SIGKILL") {
          killed = true;
        }

        return true;
      }
    );

    try {
      // A 20 ms budget keeps the real escalation waits short; the oracle is the outcome and signal sequence, not timing.
      const settled = await nodeProcess.settleGroup(50, 20);
      assert.equal(
        settled,
        !["permission", "unconfirmed"].includes(scenario),
        scenario
      );
      assert.equal(
        signals.includes("SIGKILL"),
        ["kill", "unconfirmed"].includes(scenario),
        scenario
      );

      if (scenario === "permission") {
        assert.deepEqual(signals, [0], scenario);
      }
    } finally {
      killMock.mock.restore();
    }
  }
});

test("OpenCode lifecycle steps keep preparation, response and settlement separate and stay OpenCode-only", async () => {
  const text = JSON.stringify({
    type: "text",
    timestamp: 0,
    sessionID: "ses",
    part: {
      id: "text-0",
      sessionID: "ses",
      messageID: "msg",
      type: "text",
      text: "controlled output",
    },
  });

  const run = async (
    scenario: "ok" | "timeout" | "offline" | "other-platform"
  ) => {
    const h = harness(posix);
    Object.assign(h.ports.process, {
      settleGroup: async () => {
        await Promise.resolve();

        return scenario !== "timeout";
      },
    });

    const settings = {
      model: req.model,
      endpoint: scenario === "offline" ? "http://127.0.0.1:9/v1" : null,
    };

    const pending = launchDelegate(
      scenario === "other-platform"
        ? claude
        : withSettings(
            opencode,
            async () =>
              await prepareOpencode(settings, {
                fetchModels: async () => {
                  await Promise.resolve();

                  return null;
                },
                acquireGpuLock: async () => {
                  await Promise.resolve();

                  return () => {};
                },
              })
          ),
      { ...req, collectDiagnostics: true },
      "cli",
      h.ports
    );

    await flush();

    if (scenario === "offline") {
      return await pending;
    }

    if (scenario === "timeout") {
      h.clock.advance(req.timeoutMs);
    }

    h.finish(ok({ stdout: scenario === "other-platform" ? "{}" : text }));

    return await pending;
  };

  // Settlement is recorded inside the launch, so compare by step name rather than recording order.
  const steps = async (scenario: Parameters<typeof run>[0]) =>
    // eslint-disable-next-line eslint/no-await-expression-member -- direct await member access is intentional in this assertion.
    (await run(scenario)).invocations
      .flatMap((i) => i.lifecycleSteps ?? [])
      .toSorted((a, b) => a.step.localeCompare(b.step));

  assert.deepEqual(await steps("ok"), [
    { step: "prepare", elapsedMs: 0, budgetMs: req.timeoutMs, outcome: "ok" },
    { step: "response", elapsedMs: 1, budgetMs: req.timeoutMs, outcome: "ok" },
    { step: "teardown", elapsedMs: 0, budgetMs: 1000, outcome: "ok" },
  ]);
  const timeout = await steps("timeout");
  assert.deepEqual(
    timeout.map(({ step, outcome }) => [step, outcome]),
    [
      ["prepare", "ok"],
      ["response", "timeout"],
      ["teardown", "unconfirmed"],
    ]
  );
  const offline = await run("offline");
  assert.deepEqual(
    offline.invocations.map((i) => [
      i.launched,
      i.lifecycleSteps?.map((s) => [s.step, s.outcome]),
    ]),
    [[false, [["prepare", "failed"]]]]
  );
  assert.deepEqual(
    await steps("other-platform"),
    [],
    "other platforms never record lifecycle steps"
  );
});

test("step-phase silence budgets stop idle launches and reset on activity", async () => {
  {
    // silence between steps stops at 60 s
    const h = harness(posix);

    const spec = {
      ...makeNudgeSpec(null),
      endsStep: (line: string) => line === "end",
    };

    const run = launchDelegate(
      spec,
      { ...req, timeoutMs: 400_000 },
      "cli",
      h.ports
    );

    await flush();
    h.line("end");
    h.clock.advance(50_000);
    assert.deepEqual(h.signals, []);
    h.clock.advance(10_000);
    assert.deepEqual(h.signals, ["-50:SIGTERM"]);
    h.finish(ok({ exit: null }));
    await run;
  }

  for (const afterEnd of [false, true]) {
    // inside a step stops at 180 s, including after an unknown line
    const h = harness(posix);

    const spec = {
      ...makeNudgeSpec(null),
      endsStep: (line: string) => line === "end",
    };

    const run = launchDelegate(
      spec,
      { ...req, timeoutMs: 400_000 },
      "cli",
      h.ports
    );

    await flush();

    if (afterEnd) {
      h.line("end");
      h.line("unknown");
    }

    h.clock.advance(170_000);
    assert.deepEqual(h.signals, []);
    h.clock.advance(10_000);
    assert.deepEqual(h.signals, ["-50:SIGTERM"]);
    h.finish(ok({ exit: null }));
    await run;
  }

  {
    // stderr activity resets silence without changing the phase
    const h = harness(posix);

    const spec = {
      ...makeNudgeSpec(null),
      endsStep: (line: string) => line === "end",
    };

    const run = launchDelegate(
      spec,
      { ...req, timeoutMs: 400_000 },
      "cli",
      h.ports
    );

    await flush();
    h.line("end");
    h.clock.advance(50_000);
    h.activity();
    h.clock.advance(50_000);
    assert.deepEqual(h.signals, []);
    h.clock.advance(10_000);
    assert.deepEqual(h.signals, ["-50:SIGTERM"]);
    h.finish(ok({ exit: null }));
    await run;
  }

  {
    // a resumed launch starts inside a step
    const h = harness(posix);

    const spec = {
      ...withReport(makeNudgeSpec("sess1"), {
        session: (stdout) => (stdout === "partial" ? "sess1" : null),
      }),
      endsStep: (line: string) => line === "end",
    };

    const run = launchDelegate(
      spec,
      { ...req, timeoutMs: 400_000 },
      "cli",
      h.ports
    );

    await flush();
    h.line("end");
    h.clock.advance(60_000);
    h.finish(ok({ exit: null, stdout: "partial" }));
    await flush();
    await flush();
    h.clock.advance(170_000);
    assert.equal(h.signals.length, 1);
    h.finish(ok({ stdout: "FINAL answer" }));
    await run;
  }

  {
    // a parseable over-long line fragment returns the phase inside a step
    const h = harness(posix);

    const spec = {
      ...makeNudgeSpec(null),
      endsStep: defined(opencode.endsStep),
    };

    const run = launchDelegate(
      spec,
      { ...req, timeoutMs: 400_000 },
      "cli",
      h.ports
    );

    await flush();
    h.line('{"type":"step_finish"}');
    h.line('{"type":"step_finish"}', true);
    h.clock.advance(170_000);
    assert.deepEqual(h.signals, []);
    h.clock.advance(10_000);
    assert.deepEqual(h.signals, ["-50:SIGTERM"]);
    h.finish(ok({ exit: null }));
    await run;
  }
});

test("a run names the session its launch reported, else the one it resumed, whether it succeeds or fails", async () => {
  for (const outcome of [
    { status: "ok", text: "R" },
    { status: "fail", cls: "quota", detail: "quota" },
  ] as const) {
    for (const [reported, resume, named] of [
      ["sess-a", null, { sessionId: "sess-a" }],
      [null, "sess-b", { sessionId: "sess-b" }],
      [null, null, {}],
    ] as const) {
      const h = harness(posix);

      const pending = launchDelegate(
        withReport(makeNudgeSpec(reported), { outcome: () => outcome }),
        { ...req, resume },
        "cli",
        h.ports
      );

      await flush();
      h.finish(ok());
      const done = await pending;
      assert.deepEqual(done.outcome, { ...outcome, ...named });
    }
  }
});
