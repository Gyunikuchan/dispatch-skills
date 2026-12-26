import assert from "node:assert/strict";
import { test } from "node:test";

import {
  addCounters,
  BASE_COUNTER_KEYS,
  sameCounters,
  splitUsageKey,
  tokenTotal,
  withoutActivity,
  pickCounters,
} from "../../../../skills/dispatch/scripts/lib/usage/counters.ts";
import type {
  ActivityKey,
  Counters,
} from "../../../../skills/dispatch/scripts/lib/usage/counters.ts";

test("addCounters mutates target and preserves absent vs zero optional counters", () => {
  const total: Counters = { input: 10, output: 5 };
  addCounters(total, { input: 3, output: 2 });
  assert.deepEqual(total, { input: 13, output: 7 });

  addCounters(total, { input: 1, output: 1, cacheRead: 0, reasoning: 4 });
  assert.deepEqual(total, { input: 14, output: 8, cacheRead: 0, reasoning: 4 });

  addCounters(total, { input: 2, output: 3, cacheRead: 6, cacheWrite: 5 });
  assert.deepEqual(total, {
    input: 16,
    output: 11,
    cacheRead: 6,
    cacheWrite: 5,
    reasoning: 4,
  });
});

test("tokenTotal sums input, cacheRead, cacheWrite, and output while excluding reasoning", () => {
  assert.equal(tokenTotal({ input: 10, output: 5 }), 15);
  assert.equal(
    tokenTotal({
      input: 10,
      output: 5,
      cacheRead: 20,
      cacheWrite: 3,
      reasoning: 99,
    }),
    38
  );
});

test("splitUsageKey separates model and optional effort on the first hash", () => {
  assert.deepEqual(splitUsageKey("claude-opus-5-5"), {
    model: "claude-opus-5-5",
    effort: undefined,
  });
  assert.deepEqual(splitUsageKey("claude-opus-5-5[1m]#high"), {
    model: "claude-opus-5-5[1m]",
    effort: "high",
  });
  assert.deepEqual(splitUsageKey("claude-opus-5-5#"), {
    model: "claude-opus-5-5",
    effort: "",
  });
  assert.deepEqual(splitUsageKey("#high"), { model: "", effort: "high" });
  assert.deepEqual(splitUsageKey("model#a#b"), {
    model: "model",
    effort: "a#b",
  });
});

test("withoutActivity drops every activity key and keeps the counters", () => {
  // A new activity key fails this `satisfies` until the fixture names it.
  const usage = {
    input: 1,
    output: 2,
    turns: 3,
    toolCalls: 4,
    toolTurns: 5,
  } satisfies { input: number; output: number } & Record<ActivityKey, number>;

  assert.deepEqual(withoutActivity(usage), { input: 1, output: 2 });
});

test("an unreported counter equals a reported zero, and the key set can leave out the cache-write split", () => {
  const whole = { input: 1, output: 2, cacheWrite: 7 };

  assert.ok(sameCounters(whole, { ...whole, reasoning: 0 }));
  assert.ok(!sameCounters(whole, { ...whole, reasoning: 1 }));
  assert.ok(!sameCounters(whole, { ...whole, cacheWrite5m: 7 }));
  assert.ok(
    sameCounters(whole, { ...whole, cacheWrite5m: 7 }, BASE_COUNTER_KEYS)
  );
});

test("picked counters keep every reported counter and nothing else", () => {
  const record = {
    turns: 9,
    bands: {},
    input: 1,
    output: 2,
    cacheRead: 3,
    cacheWrite: 7,
    cacheWrite5m: 4,
    cacheWrite1h: 3,
    reasoning: 5,
  };

  assert.deepEqual(pickCounters(record), {
    input: 1,
    output: 2,
    cacheRead: 3,
    cacheWrite: 7,
    cacheWrite5m: 4,
    cacheWrite1h: 3,
    reasoning: 5,
  });

  assert.deepEqual(pickCounters({ input: 1, output: 2 }), {
    input: 1,
    output: 2,
  });
});
