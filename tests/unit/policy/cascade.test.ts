import assert from "node:assert/strict";
import { test } from "node:test";

import {
  FAILURE_RULES,
  isFailureClass,
  retriesAfterResume,
} from "../../../skills/dispatch/scripts/lib/failure-class.ts";
import type { FailureClass } from "../../../skills/dispatch/scripts/lib/failure-class.ts";
import { SPECS } from "../../../skills/dispatch/scripts/platforms/index.ts";
import { nextPosition } from "../../../skills/dispatch/scripts/policy/cascade.ts";

const agy = {
  models: ["gemini-pro", "gemini-flash"],
  modes: ["direct", "sandboxed"],
  modeCascadeOn: ["quota", "context-overflow"],
} as const;

const first = { model: 0, mode: 0 };
const lastModel = { model: 1, mode: 0 };

const classes = Object.keys(FAILURE_RULES).filter(isFailureClass);

test("delegates-model-array-cascade: every class but the sandbox gap, integrity and config advances to the next model", () => {
  const ending: ReadonlySet<FailureClass> = new Set([
    "sandbox-unsupported",
    "integrity",
    "config",
  ]);

  for (const cls of classes) {
    assert.deepEqual(
      nextPosition(first, cls, agy),
      ending.has(cls) ? null : lastModel,
      cls
    );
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

test("after the last model, agy also leaves its mode on auth and a missing binary, Copilot on quota alone, and no other CLI does", () => {
  const leaving = Object.fromEntries(
    Object.entries(SPECS).map(([platform, { modes, modeCascadeOn }]) => [
      platform,
      classes.filter(
        (cls) =>
          nextPosition(first, cls, {
            models: ["only"],
            modes,
            modeCascadeOn,
          }) !== null
      ),
    ])
  );

  assert.deepEqual(leaving, {
    agy: ["quota", "auth", "not-found"],
    copilot: ["quota"],
    claude: [],
    codex: [],
    opencode: [],
  });
});

test("a resumed session that ends in one of its own failure classes is retried in a fresh one", () => {
  assert.deepEqual(classes.filter(retriesAfterResume), [
    "context-overflow",
    "not-found",
    "empty-output",
    "refusal",
    "launch-error",
  ]);
});
