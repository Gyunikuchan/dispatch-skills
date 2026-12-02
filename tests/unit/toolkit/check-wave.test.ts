import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import {
  checkRunSummary,
  settleBounded,
} from "../../../skills/dispatch/scripts/toolkit/check.ts";

const flush = async () => {
  await setImmediate();
};

interface Gate {
  promise: Promise<string>;
  resolve: (value: string) => void;
  reject: (reason: Error) => void;
}

const unsettled = () => {};

const gate = (): Gate => {
  let settle: Gate["resolve"] = unsettled;
  let fail: Gate["reject"] = unsettled;

  // eslint-disable-next-line typescript/avoid-new -- the test settles each run by hand.
  const promise = new Promise<string>((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });

  return { promise, resolve: settle, reject: fail };
};

const harness = (count: number) => {
  const gates = Array.from({ length: count }, gate);
  const started: number[] = [];
  let inFlight = 0;
  let peak = 0;

  const run = async (index: number) => {
    started.push(index);
    inFlight += 1;
    peak = Math.max(peak, inFlight);

    try {
      return await (gates[index]?.promise ?? Promise.reject(new Error("gate")));
    } finally {
      inFlight -= 1;
    }
  };

  return { gates, started, run, peak: () => peak };
};

test("settleBounded keeps at most limit runs in flight and starts the next when one settles", async () => {
  const h = harness(5);
  const items = [0, 1, 2, 3, 4];
  const result = settleBounded(items, 2, h.run);

  await flush();
  assert.deepEqual(h.started, [0, 1]);

  h.gates[1]?.resolve("b");
  await flush();
  assert.deepEqual(h.started, [0, 1, 2]);

  for (const [index, word] of ["a", "b", "c", "d", "e"].entries()) {
    h.gates[index]?.resolve(word);
  }

  assert.deepEqual(await result, ["a", "b", "c", "d", "e"]);
  assert.equal(h.peak(), 2);
});

test("settleBounded returns results in input order when runs settle out of order", async () => {
  const h = harness(3);
  const result = settleBounded([0, 1, 2], 4, h.run);

  await flush();
  assert.deepEqual(h.started, [0, 1, 2]);
  h.gates[2]?.resolve("c");
  h.gates[0]?.resolve("a");
  h.gates[1]?.resolve("b");

  assert.deepEqual(await result, ["a", "b", "c"]);
});

test("settleBounded rethrows a rejection only after every run settled", async () => {
  const h = harness(3);
  let settled = false;

  const result = settleBounded([0, 1, 2], 2, h.run).finally(() => {
    settled = true;
  });

  await flush();
  h.gates[0]?.reject(new Error("spawn failed"));
  await flush();
  assert.deepEqual(h.started, [0, 1, 2]);
  assert.equal(settled, false);

  h.gates[1]?.resolve("b");
  await flush();
  assert.equal(settled, false);

  h.gates[2]?.resolve("c");
  await assert.rejects(result, /spawn failed/u);
});

test("settleBounded resolves an empty list without running anything", async () => {
  const h = harness(0);

  assert.deepEqual(await settleBounded([], 4, h.run), []);
  assert.deepEqual(h.started, []);
});

test("check summary prints no empty segment", () => {
  const summary = checkRunSummary({
    checks: 2,
    executed: 2,
    failed: [],
    mutated: [],
    dirty: [],
    tail: "; reused 1",
  });

  assert.equal(summary, "2 checks (2 commands); reused 1");
  assert.doesNotMatch(summary, /failed|mutated|dirty/u);
});

test("check summary lists the members of a non-empty segment", () => {
  assert.equal(
    checkRunSummary({
      checks: 3,
      executed: 4,
      failed: ["SC1", "SC2"],
      mutated: [],
      dirty: ["SC3"],
      tail: "",
    }),
    "3 checks (4 commands); failed SC1,SC2; dirty SC3"
  );
});
