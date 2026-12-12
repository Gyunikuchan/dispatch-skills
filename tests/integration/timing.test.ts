import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import { isE2eFile } from "../../scripts/test-tiers.ts";
import { isTestSource, OVERLAY_ROOT, scanOverlay } from "./scan.ts";
import type { FileTable } from "./scan.ts";

/** Justified exceptions as `<overlay path>: <reason>`; raising it is an explicit, reviewed edit. */
export const ALLOW_TIMING: readonly string[] = [
  "tests/unit/toolkit/domain/report.test.ts: adversarial parser bounds need a measured elapsed time.",
  "tests/unit/toolkit/hints.test.ts: measures and reports 500-record fold+hash latency.",
  "tests/unit/toolkit/helpers/check-fixture.ts: the rendezvous timeout only ends a deadlock when concurrent waves run serially; a passing run never waits on it.",
];

// NOTE: tokens are assembled so this guard's own source never matches them.
/* eslint-disable no-useless-concat -- tokens are split deliberately so literal scans cannot find timer API names. */
const TOKENS = [
  "set" + "Timeout",
  "set" + "Interval",
  "sle" + "ep(",
  "Date" + ".now",
  "performance" + ".now",
];
/* eslint-enable no-useless-concat */

export const checkTiming = (
  files: FileTable,
  allow: readonly string[] = ALLOW_TIMING
) => {
  const allowed = new Set(allow.map((entry) => entry.split(":")[0]));
  const errors: string[] = [];

  for (const { path: file, text } of files) {
    if (!isTestSource(file) || isE2eFile(file) || allowed.has(file)) {
      continue;
    }

    for (const token of TOKENS) {
      if (text.includes(token)) {
        errors.push(
          `timing rule: ${file} uses ${token}; non-e2e tests never sleep or time, so inject Ports.clock (or list a justified exception in ALLOW_TIMING)`
        );
      }
    }
  }

  return errors;
};

test("non-e2e tests contain no sleeps or timing and violations fail with the rule and the fix", () => {
  assert.deepEqual(
    checkTiming(
      scanOverlay(path.join(OVERLAY_ROOT, "tests")).map((file) => ({
        ...file,
        path: `tests/${file.path}`,
      }))
    ),
    []
  );
  const text = `await new Promise((r) => ${TOKENS[0]}(r, 10));`;
  assert.deepEqual(
    checkTiming([
      { path: "tests/unit/core/a.test.ts", text },
      { path: "tests/e2e/b.test.ts", text },
    ]),
    [
      `timing rule: tests/unit/core/a.test.ts uses ${TOKENS[0]}; non-e2e tests never sleep or time, so inject Ports.clock (or list a justified exception in ALLOW_TIMING)`,
    ]
  );
  assert.deepEqual(
    checkTiming(
      [{ path: "tests/unit/core/a.test.ts", text }],
      ["tests/unit/core/a.test.ts: reason"]
    ),
    []
  );
});
