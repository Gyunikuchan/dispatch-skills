import assert from "node:assert/strict";
import { test } from "node:test";

import {
  FAILURE_RULES,
  isFailureClass,
  isSlotSkipClass,
  retriesAfterResume,
} from "../../../skills/dispatch/scripts/lib/failure-class.ts";
import { nextPosition } from "../../../skills/dispatch/scripts/policy/cascade.ts";

const agy = {
  models: ["gemini-pro", "gemini-flash"],
  modes: ["direct", "sandboxed"],
  modeCascadeOn: ["quota", "context-overflow"],
} as const;

const first = { model: 0, mode: 0 };
const lastModel = { model: 1, mode: 0 };

const classes = Object.keys(FAILURE_RULES).filter(isFailureClass);

// SECTION: Failure rules

test("delegates-failure-classes: all but the sandbox gap, integrity and config cascade", () => {
  assert.deepEqual(
    classes
      .filter((cls) => FAILURE_RULES[cls].disposition !== "cascade")
      .map((cls) => [cls, FAILURE_RULES[cls].disposition]),
    [
      ["sandbox-unsupported", "skip-voice"],
      ["integrity", "terminal-run"],
      ["config", "terminal-run"],
    ]
  );
  assert.equal(classes.length, 19);
});

test("a dead CLI's classes skip the slot, and a lost session's classes retry in a fresh one", () => {
  assert.deepEqual(classes.filter(isSlotSkipClass), [
    "model-not-found",
    "not-found",
    "timeout",
    "empty-output",
  ]);
  assert.deepEqual(classes.filter(retriesAfterResume), [
    "context-overflow",
    "not-found",
    "empty-output",
    "refusal",
    "launch-error",
  ]);
  assert.equal(isSlotSkipClass("toString"), false);
});

// SECTION: Model and mode cascade

test("delegates-model-array-cascade: cascade classes advance to the next model", () => {
  // One ordinary representative plus auth/quota, which ADR 0001 explicitly keeps cascading;
  // cascade membership for the remaining classes is pinned by the rules test above.
  for (const cls of ["auth", "timeout", "quota"] as const) {
    assert.deepEqual(nextPosition(first, cls, agy), lastModel, cls);
  }

  for (const cls of ["sandbox-unsupported", "config"] as const) {
    assert.equal(nextPosition(first, cls, agy), null, cls);
  }
});

test("delegates-mode-cascade: only platform-declared classes advance the mode, resetting the model", () => {
  assert.deepEqual(nextPosition(lastModel, "quota", agy), {
    model: 0,
    mode: 1,
  });
  assert.equal(nextPosition(lastModel, "timeout", agy), null);
  assert.equal(nextPosition({ model: 1, mode: 1 }, "quota", agy), null);
});
