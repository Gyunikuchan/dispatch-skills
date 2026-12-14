import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import { orderFiles } from "../../scripts/run-tests.ts";

const at = (rel: string) => path.resolve(rel);

test("orderFiles starts unrecorded files by size, then recorded files by duration", () => {
  const files = [
    { file: at("tests/e2e/thin-slow.test.ts"), size: 100 },
    { file: at("tests/e2e/large-fast.test.ts"), size: 9000 },
    { file: at("tests/e2e/new-small.test.ts"), size: 50 },
    { file: at("tests/e2e/new-large.test.ts"), size: 5000 },
  ];

  const ordered = orderFiles(files, {
    "tests/e2e/thin-slow.test.ts": 40_000,
    "tests/e2e/large-fast.test.ts": 5000,
  });

  assert.deepEqual(
    ordered.map((file) => path.basename(file)),
    [
      "new-large.test.ts",
      "new-small.test.ts",
      "thin-slow.test.ts",
      "large-fast.test.ts",
    ]
  );
});

test("orderFiles falls back to size order without recorded durations", () => {
  const ordered = orderFiles(
    [
      { file: at("a.test.ts"), size: 1 },
      { file: at("b.test.ts"), size: 3 },
      { file: at("c.test.ts"), size: 2 },
    ],
    {}
  );

  assert.deepEqual(
    ordered.map((file) => path.basename(file)),
    ["b.test.ts", "c.test.ts", "a.test.ts"]
  );
});
