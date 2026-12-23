import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type {
  DeadCliRecord,
  EmptyOutputRecord,
} from "../../../skills/dispatch/scripts/lib/quota-record.ts";
import {
  coolingBuckets,
  deadCliBreakerOpen,
  deadCliFailures,
  emptyOutputBreakerOpen,
  quotaBucket,
  quotaCooling,
} from "../../../skills/dispatch/scripts/policy/quota.ts";

const HOUR = 3_600_000;

// SECTION: Quota cooldown

test("a quota failure cools its key until its exact expiry, and a backwards clock never suppresses", () => {
  const observedAt = 4 * HOUR - 1;
  const cooling = (now: number) => quotaCooling([{ observedAt }], now);

  assert.equal(quotaCooling([], observedAt), false);
  assert.equal(cooling(observedAt), true);
  assert.equal(cooling(observedAt + HOUR - 1), true);
  assert.equal(cooling(observedAt + HOUR), false);
  assert.equal(cooling(observedAt - 1), false);
  assert.equal(
    quotaCooling([{ observedAt: 3 * HOUR + 1 }, { observedAt }], 4 * HOUR + 1),
    true,
    "an expired failure does not hide a newer one"
  );
});

test("the cooling buckets hold every failure that still cools", () => {
  const now = 100 * HOUR + 100;

  assert.deepEqual(coolingBuckets(now), [100, 99]);
  assert.equal(quotaBucket(now - HOUR + 1), 99);
});

// SECTION: Empty-output breaker

const record = (
  kind: EmptyOutputRecord["kind"],
  seq: number,
  observedAt = seq
): EmptyOutputRecord => ({
  schemaVersion: 2,
  kind,
  platform: "codex",
  model: null,
  seq,
  observedAt,
});

const failure = (seq: number, observedAt?: number) =>
  record("empty-output-failure", seq, observedAt);

const reset = (seq: number, observedAt?: number) =>
  record("empty-output-reset", seq, observedAt);

/** Rows as the store returns them: newest first by seq. */
const newestFirst = <T extends { seq: number }>(records: readonly T[]) =>
  records.toSorted((a, b) => b.seq - a.seq);

const open = (records: readonly EmptyOutputRecord[]) =>
  emptyOutputBreakerOpen(newestFirst(records));

describe("empty-output breaker trips only on strictly consecutive failures", () => {
  test("one failure leaves the breaker closed and two consecutive failures trip it", () => {
    assert.equal(open([]), false);
    assert.equal(open([failure(1)]), false);
    assert.equal(open([failure(1), failure(2)]), true);
  });

  test("a later reset clears earlier failures and only newer failures count", () => {
    assert.equal(open([failure(1), failure(2), reset(3)]), false);
    assert.equal(open([failure(1), failure(2), reset(3), failure(4)]), false);
    assert.equal(
      open([failure(1), failure(2), reset(3), failure(4), failure(5)]),
      true
    );
  });

  test("a malformed row since the latest reset closes the breaker, and an older one is never judged", () => {
    const tripped = [failure(4), failure(3)];

    assert.equal(emptyOutputBreakerOpen([null, ...tripped]), false);
    assert.equal(emptyOutputBreakerOpen([...tripped, null]), false);
    assert.equal(emptyOutputBreakerOpen([...tripped, reset(2), null]), true);
  });

  test("same-timestamp records order strictly by seq, never by observedAt", () => {
    assert.equal(
      open([failure(2, 100), reset(1, 100), failure(3, 100)]),
      true,
      "reset with a lower seq must not clear a later failure"
    );
    assert.equal(
      open([failure(1, 100), reset(2, 100), failure(3, 100)]),
      false,
      "reset with a higher seq must clear an earlier failure"
    );
  });
});

// SECTION: Dead-CLI breaker

const deadFailure = (
  seq: number,
  review: string,
  round: number,
  observedAt = seq
): DeadCliRecord => ({
  schemaVersion: 2,
  kind: "round-failure",
  platform: "codex",
  slot: "codex[0]",
  review,
  round,
  cls: "empty-output",
  seq,
  observedAt,
});

const deadReset = (seq: number, observedAt = seq): DeadCliRecord => ({
  schemaVersion: 2,
  kind: "round-reset",
  platform: "codex",
  slot: "codex[0]",
  reason: "settled",
  seq,
  observedAt,
});

const deadOpen = (
  records: readonly DeadCliRecord[],
  review: string,
  round: number
) =>
  deadCliBreakerOpen(deadCliFailures(newestFirst(records)), { review, round });

describe("dead-CLI breaker opens on two consecutive failed rounds of one review", () => {
  test("one failed round and same-round duplicates keep it closed", () => {
    assert.equal(deadOpen([], "A", 3), false);
    assert.equal(deadOpen([deadFailure(1, "A", 1)], "A", 3), false);

    assert.equal(
      deadOpen([deadFailure(1, "A", 1), deadFailure(2, "A", 1)], "A", 3),
      false
    );
  });

  test("rounds r and r + 1 below the current round open it", () => {
    const records = [deadFailure(1, "A", 1), deadFailure(2, "A", 2)];

    assert.equal(deadOpen(records, "A", 3), true);
    assert.equal(deadOpen(records, "A", 9), true);
  });

  test("the current round and later rounds never count in the current review", () => {
    const records = [deadFailure(1, "A", 1), deadFailure(2, "A", 2)];

    assert.equal(deadOpen(records, "A", 2), false);
    assert.equal(deadOpen(records, "A", 1), false);
  });

  test("a gap between failed rounds keeps it closed", () => {
    assert.equal(
      deadOpen([deadFailure(1, "A", 1), deadFailure(2, "A", 3)], "A", 5),
      false
    );
  });

  test("a later reset closes it and only failures after the reset count", () => {
    const tripped = [deadFailure(1, "A", 1), deadFailure(2, "A", 2)];

    assert.equal(deadOpen([...tripped, deadReset(3)], "A", 5), false);

    assert.equal(
      deadOpen([...tripped, deadReset(3), deadFailure(4, "A", 3)], "A", 5),
      false
    );

    assert.equal(
      deadOpen(
        [
          ...tripped,
          deadReset(3),
          deadFailure(4, "A", 3),
          deadFailure(5, "A", 4),
        ],
        "A",
        5
      ),
      true
    );
  });

  test("records order strictly by seq, never by observedAt", () => {
    assert.equal(
      deadOpen(
        [
          deadFailure(2, "A", 1, 100),
          deadFailure(3, "A", 2, 100),
          deadReset(1, 100),
        ],
        "A",
        3
      ),
      true,
      "a reset with a lower seq must not clear later failures"
    );

    assert.equal(
      deadOpen(
        [
          deadFailure(1, "A", 1, 100),
          deadFailure(2, "A", 2, 100),
          deadReset(3, 100),
        ],
        "A",
        3
      ),
      false,
      "a reset with a higher seq must clear earlier failures"
    );
  });

  test("a trip in an earlier review holds from round 1 of a later review", () => {
    const records = [deadFailure(1, "A", 1), deadFailure(2, "A", 2)];

    assert.equal(deadOpen(records, "B", 1), true);
  });

  test("failures in two different reviews never pair", () => {
    assert.equal(
      deadOpen([deadFailure(1, "A", 3), deadFailure(2, "B", 1)], "B", 2),
      false
    );

    assert.equal(
      deadOpen([deadFailure(1, "A", 3), deadFailure(2, "B", 4)], "C", 1),
      false
    );
  });
});
