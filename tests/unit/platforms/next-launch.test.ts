import assert from "node:assert/strict";
import { test } from "node:test";

import {
  nextLaunch,
  WRAP_UP_LEAD_MS,
} from "../../../skills/dispatch/scripts/platforms/next-launch.ts";
import { failOutcome } from "../../../skills/dispatch/scripts/platforms/response.ts";
import { MAX_RESUMES } from "../../../skills/dispatch/scripts/platforms/types.ts";

type Ended = Parameters<typeof nextLaunch>[0];

type Run = Parameters<typeof nextLaunch>[1];

const HOUR = 60 * 60_000;

const decide = (
  outcome: Ended["outcome"],
  {
    result = {},
    run = {},
    sessionId = "s",
  }: {
    result?: Partial<Ended["result"]>;
    run?: Partial<Run>;
    sessionId?: string | null;
  } = {}
) =>
  nextLaunch(
    {
      outcome,
      sessionId,
      result: {
        stdoutPath: "out.log",
        timedOut: false,
        truncated: false,
        ...result,
      },
    },
    {
      attempts: 1,
      effort: "high",
      resumesUsed: 0,
      resumed: undefined,
      wrappingUp: false,
      stoppedEarly: false,
      deadline: HOUR,
      now: 0,
      ...run,
    }
  );

const empty = failOutcome("empty-output", "nothing");
const timeout = failOutcome("timeout", "stopped");
const capacity = failOutcome("capacity", "busy");

const rejected = {
  ...failOutcome("config", "effort"),
  retryWithoutEffort: true,
};

test("a rejected effort is dropped once, on the first launch only", () => {
  assert.equal(decide(rejected).kind, "without-effort");
  assert.equal(decide(rejected, { run: { attempts: 2 } }).kind, "finish");
  assert.equal(decide(rejected, { run: { effort: null } }).kind, "finish");
});

test("a stall resumes its session until the resumes are spent", () => {
  const next = decide(empty, { run: { resumesUsed: MAX_RESUMES - 1 } });

  assert.deepEqual(next, {
    kind: "resume",
    stalled: true,
    sessionId: "s",
    wrapUp: false,
    waitMs: 0,
    deadline: HOUR,
    fallback: empty,
  });

  const finished = { kind: "finish", outcome: empty, stalled: true };

  assert.deepEqual(
    decide(empty, { run: { resumesUsed: MAX_RESUMES } }),
    finished
  );
  assert.deepEqual(decide(empty, { sessionId: null }), finished);
  assert.deepEqual(decide(empty, { run: { resumed: empty } }), finished);
  assert.equal(decide(empty, { run: { resumed: timeout } }).kind, "resume");
});

test("a capacity wait is 30 s or the hint up to its cap, and never passes the deadline", () => {
  const waitOf = (outcome: Ended["outcome"]) => {
    const next = decide(outcome);

    return next.kind === "resume" ? next.waitMs : null;
  };

  assert.equal(waitOf(capacity), 30_000);
  assert.equal(waitOf({ ...capacity, retryAfterMs: 1000 }), 1000);
  assert.equal(waitOf({ ...capacity, retryAfterMs: HOUR }), 120_000);

  const hinted = { ...capacity, retryAfterMs: 1000 };

  assert.equal(decide(hinted, { run: { deadline: 1000 } }).kind, "finish");
  assert.equal(decide(hinted, { run: { deadline: 1001 } }).kind, "resume");
});

test("a wrap-up stop resumes for the report, and an early stop gives it the lead time at most", () => {
  const stopped = { timedOut: true, wrapUpStop: true } as const;

  const wrapUp = (run: Partial<Run>) => {
    const next = decide(timeout, { result: stopped, run });

    return next.kind === "resume" && next.wrapUp ? next.deadline : null;
  };

  assert.equal(wrapUp({}), HOUR);
  assert.equal(wrapUp({ stoppedEarly: true }), WRAP_UP_LEAD_MS);
  assert.equal(wrapUp({ stoppedEarly: true, deadline: 5 }), 5);
  assert.equal(wrapUp({ deadline: 0 }), null);
  assert.equal(
    decide(timeout, { result: stopped, sessionId: null }).kind,
    "finish"
  );
});

test("a failed wrap-up launch is the last and names the partial output", () => {
  const next = decide(empty, { run: { wrappingUp: true } });

  assert.ok(next.kind === "finish" && next.outcome.status === "fail");
  assert.equal(next.outcome.cls, "timeout");
  assert.match(next.outcome.detail, /out\.log/u);
});

test("cut output, a teardown fault and the run deadline end the run", () => {
  for (const [outcome, result] of [
    [empty, { truncated: true }],
    [empty, { lifecycleError: "still running" }],
    [timeout, { timedOut: true }],
  ] as const) {
    assert.deepEqual(decide(outcome, { result }), {
      kind: "finish",
      outcome,
      stalled: false,
    });
  }

  assert.equal(
    decide(timeout, { result: { timedOut: true, idleMs: 1 } }).kind,
    "resume"
  );
});
