import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import { testFiles } from "../../scripts/run-tests.ts";
import { TIERS } from "../../scripts/test-tiers.ts";
import { OVERLAY_ROOT, scanOverlay } from "./scan.ts";

test("a suite runs every test file of the repository", () => {
  const run = new Set(testFiles());

  assert.ok(run.size > 0, "test files found");
  assert.deepEqual(
    scanOverlay(undefined, false).flatMap(({ path: file }) =>
      file.endsWith(".test.ts") && !run.has(path.join(OVERLAY_ROOT, file))
        ? [file]
        : []
    ),
    [],
    `no suite runs these files; move each under one of ${TIERS.join(", ")}`
  );
});
