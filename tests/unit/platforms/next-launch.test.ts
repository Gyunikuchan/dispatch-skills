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
    launch = {},
    run = {},
    session = "s",
  }: {
    launch?: Partial<Ended["launch"]>;
    run?: Partial<Run>;
    session?: string | null;
  } = {}
) =>
  nextLaunch(
    {
      outcome,
      session,
      launch: { result: { truncated: false }, ...launch },
    },
    {
      attempts: 1,
      effort: "high",
      resumesUsed: 0,
      resumed: undefined,
      wrappingUp: false,
      deadline: HOUR,
      now: 0,
      logPath: "out.log",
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
  assert.deepEqual(decide(empty, { session: null }), finished);
  assert.deepEqual(decide(empty, { run: { resumed: empty } }), finished);
  assert.equal(decide(empty, { run: { resumed: timeout } }).kind, "resume");
});

test("a capacity wait is 30 s or a hint up to the cap, never past the deadline; a longer hint ends the attempt", () => {
  const waitOf = (outcome: Ended["outcome"]) => {
    const next = decide(outcome);

    return next.kind === "resume" ? next.waitMs : null;
  };

  assert.equal(waitOf(capacity), 30_000);
  assert.equal(waitOf({ ...capacity, retryAfterMs: 1000 }), 1000);
  assert.equal(waitOf({ ...capacity, retryAfterMs: 120_000 }), 120_000);

  const refused = { ...capacity, retryAfterMs: 120_001 };

  assert.deepEqual(decide(refused), {
    kind: "finish",
    outcome: refused,
    stalled: true,
  });

  const hinted = { ...capacity, retryAfterMs: 1000 };

  assert.equal(decide(hinted, { run: { deadline: 1000 } }).kind, "finish");
  assert.equal(decide(hinted, { run: { deadline: 1001 } }).kind, "resume");
});

test("a wrap-up stop resumes for the report, and an early stop gives it the lead time at most", () => {
  for (const [early, runDeadline, deadline] of [
    [false, HOUR, HOUR],
    [true, HOUR, WRAP_UP_LEAD_MS],
    [true, 5, 5],
    [false, 0, null],
  ] as const) {
    const next = decide(timeout, {
      launch: { stop: { by: "wrap-up", sessionId: "named", early } },
      session: null,
      run: { deadline: runDeadline },
    });

    assert.deepEqual(
      next.kind === "resume" && [next.wrapUp, next.sessionId, next.deadline],
      deadline !== null && [true, "named", deadline]
    );
  }
});

test("a failed wrap-up launch is the last and names the partial output", () => {
  const next = decide(empty, { run: { wrappingUp: true } });

  assert.ok(next.kind === "finish" && next.outcome.status === "fail");
  assert.equal(next.outcome.cls, "timeout");
  assert.match(next.outcome.detail, /out\.log/u);
});

test("cut output, a teardown fault and the run deadline end the run", () => {
  for (const [outcome, launch] of [
    [empty, { result: { truncated: true } }],
    [
      empty,
      { teardown: { elapsedMs: 0, budgetMs: 0, unconfirmed: "still running" } },
    ],
    [timeout, { stop: { by: "deadline" } }],
  ] as const) {
    assert.deepEqual(decide(outcome, { launch }), {
      kind: "finish",
      outcome,
      stalled: false,
    });
  }

  assert.equal(
    decide(timeout, { launch: { stop: { by: "idle", silentMs: 1 } } }).kind,
    "resume"
  );
});
