import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  deadCliBreakerOpen,
  emptyOutputBreakerOpen,
  quotaCooling,
} from "../../../skills/dispatch/scripts/policy/quota.ts";

const HOUR = 3_600_000;

test("a quota failure cools its key until its exact expiry, and a backwards clock never suppresses", () => {
  const failedAt = 4 * HOUR - 1;

  assert.equal(quotaCooling(null, failedAt), false);

  for (const [now, cooling] of [
    [failedAt - 1, false],
    [failedAt, true],
    [failedAt + HOUR - 1, true],
    [failedAt + HOUR, false],
  ] as const) {
    assert.equal(quotaCooling(failedAt, now), cooling, String(now - failedAt));
  }
});

test("the empty-output breaker opens on the second consecutive failure", () => {
  assert.deepEqual([0, 1, 2, 3].map(emptyOutputBreakerOpen), [
    false,
    false,
    true,
    true,
  ]);
});

/** `failed` names each failed round as `<review><round>`, in time order. */
const open = (failed: readonly string[], review: string, round: number) =>
  deadCliBreakerOpen(
    failed.toReversed().map((name) => ({
      review: name.slice(0, 1),
      round: Number(name.slice(1)),
    })),
    { review, round }
  );

describe("dead-CLI breaker opens on two consecutive failed rounds of one review", () => {
  test("one failed round and same-round duplicates keep it closed", () => {
    assert.equal(open([], "A", 3), false);
    assert.equal(open(["A1"], "A", 3), false);
    assert.equal(open(["A1", "A1"], "A", 3), false);
  });

  test("rounds r and r + 1 below the current round open it", () => {
    assert.equal(open(["A1", "A2"], "A", 3), true);
    assert.equal(open(["A1", "A2"], "A", 9), true);
  });

  test("the current round and later rounds never count in the current review", () => {
    assert.equal(open(["A1", "A2"], "A", 2), false);
    assert.equal(open(["A1", "A2"], "A", 1), false);
  });

  test("a gap between failed rounds keeps it closed", () => {
    assert.equal(open(["A1", "A3"], "A", 5), false);
  });

  test("a trip in an earlier review holds from round 1 of a later review", () => {
    assert.equal(open(["A1", "A2"], "B", 1), true);
  });

  test("failures in two different reviews never pair", () => {
    assert.equal(open(["A3", "B1"], "B", 2), false);
    assert.equal(open(["A3", "B4"], "C", 1), false);
  });
});
