import assert from "node:assert/strict";
import { test } from "node:test";

import { transcriptRows } from "../../../../skills/dispatch/scripts/lib/usage/read.ts";
import {
  addCounters,
  BASE_COUNTER_KEYS,
  sameCounters,
  splitUsageKey,
  tokenTotal,
  usageKey,
  mergeEvidence,
  withoutActivity,
} from "../../../../skills/dispatch/scripts/lib/usage/rows.ts";
import type {
  ActivityKey,
  CallEvidence,
  Counters,
} from "../../../../skills/dispatch/scripts/lib/usage/rows.ts";
import { defined } from "../../../helpers/guards.ts";

const evidence = (multiplier: number): CallEvidence => ({
  tokens: "complete",
  lineage: "complete",
  actor: "complete",
  billing: {
    coverage: "complete",
    totalNanoAiu: 10,
    multipliers: [multiplier],
    statuses: ["complete"],
  },
});

test("Copilot billing folds retain partial subtotals without complete missing or capped evidence", () => {
  const missing = defined(
    mergeEvidence(
      [
        evidence(1),
        {
          ...evidence(2),
          lineage: "unknown",
          billing: { coverage: "unknown" },
        },
      ],
      true
    )
  );

  assert.equal(missing.billing.totalNanoAiu, 10);
  assert.equal(missing.billing.coverage, "partial");
  assert.equal(missing.lineage, "partial");
  assert.equal(missing.tokens, "complete");

  const capped = defined(
    mergeEvidence(
      Array.from({ length: 9 }, (_, i) => evidence(i)),
      true
    )
  );

  assert.equal(capped.billing.totalNanoAiu, 90);
  assert.equal(capped.billing.multipliers?.length, 8);
  assert.equal(capped.billing.coverage, "partial");
});

test("addCounters mutates target and preserves absent vs zero optional counters", () => {
  const total: Counters = { input: 10, output: 5 };
  const returned = addCounters(total, { input: 3, output: 2 });
  assert.equal(returned, total);
  assert.deepEqual(total, { input: 13, output: 7 });
  assert.equal("cacheRead" in total, false);
  assert.equal("cacheWrite" in total, false);
  assert.equal("reasoning" in total, false);

  addCounters(total, { input: 1, output: 1, cacheRead: 0, reasoning: 4 });
  assert.deepEqual(total, { input: 14, output: 8, cacheRead: 0, reasoning: 4 });
  assert.equal("cacheWrite" in total, false);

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

test("usageKey formats model and effort pairs with empty fallbacks", () => {
  assert.equal(
    usageKey("claude-opus-5-5[1m]", "high"),
    "claude-opus-5-5[1m]#high"
  );
  assert.equal(usageKey("claude-opus-5-5", null), "claude-opus-5-5#");
  assert.equal(usageKey(undefined, "low"), "#low");
  assert.equal(usageKey(null, undefined), "#");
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

test("transcript rows skip blank lines and yield undefined for a bad line", () => {
  const text = '{"a":1}\r\n\n  \nnot json\n[1]\n{"b":2}\n';

  assert.deepEqual(
    [...transcriptRows(text)],
    [{ a: 1 }, undefined, null, { b: 2 }]
  );
  assert.deepEqual([...transcriptRows("")], []);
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
