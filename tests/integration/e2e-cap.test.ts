import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import { E2E_TIER, isE2eFile } from "../../scripts/run-tests.ts";
import { OVERLAY_ROOT, scanOverlay } from "./scan.ts";
import type { FileTable } from "./scan.ts";

// Count the real Git/subprocess suites and their shared test helpers.
// NOTE: raise the cap only in an explicit edit that states why the behaviour needs a real Git or subprocess flow.
export const E2E_CAP = 23;

const e2eFiles = () =>
  scanOverlay(path.join(OVERLAY_ROOT, E2E_TIER)).map((file) => ({
    ...file,
    path: `${E2E_TIER}${file.path}`,
  }));

export const checkE2eCap = (files: FileTable, cap = E2E_CAP) => {
  const e2e = files.filter((file) => isE2eFile(file.path));

  return e2e.length > cap
    ? [
        `e2e cap rule: tests/e2e/ holds ${e2e.length} files (cap ${cap}); cover the behaviour in tiers 1-5, or raise E2E_CAP in an explicit edit`,
      ]
    : [];
};

test("tests/e2e/ stays within the cap and exceeding it fails with the rule and the fix", () => {
  assert.deepEqual(checkE2eCap(e2eFiles()), []);

  const over = ["a", "b", "c", "d"].map((name) => ({
    path: `tests/e2e/${name}.test.ts`,
    text: "",
  }));

  assert.deepEqual(checkE2eCap(over, 3), [
    "e2e cap rule: tests/e2e/ holds 4 files (cap 3); cover the behaviour in tiers 1-5, or raise E2E_CAP in an explicit edit",
  ]);
});
