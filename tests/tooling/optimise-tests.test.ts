import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import type {
  FileEntry,
  Inventory,
  RunEvent,
} from "../../.agents/skills/optimise-tests/scripts/inventory.ts";
import {
  buildInventory,
  findCandidates,
  formatDelta,
  readRun,
} from "../../.agents/skills/optimise-tests/scripts/inventory.ts";
import { testFiles } from "../../scripts/run-tests.ts";
import { isE2eFile } from "../../scripts/test-tiers.ts";
import { toPosixPath } from "../../skills/dispatch/scripts/lib/fs-ext.ts";

const file = (filePath: string, extra: Partial<FileEntry> = {}) => ({
  path: filePath,
  tests: [{ name: `${filePath} works`, durationMs: 5, line: 1 }],
  durationMs: 5,
  lines: 100,
  imports: [],
  ...extra,
});

const inventory = (files: FileEntry[], extra: Partial<Inventory> = {}) => ({
  totals: {
    files: files.length,
    tests: files.reduce((sum, entry) => sum + entry.tests.length, 0),
    durationMs: 50,
  },
  files,
  coverage: {},
  candidates: {
    duplicateTitles: [],
    sharedImports: [],
    mergeClusters: [],
    budgetOverruns: [],
    denseFiles: [],
    slowestTests: [],
  },
  failures: [],
  ...extra,
});

const ended = (
  filePath: string,
  name: string,
  {
    line = 1,
    ms = 1,
    nesting = 0,
    suite = false,
    failure,
  }: {
    line?: number;
    ms?: number;
    nesting?: number;
    suite?: boolean;
    failure?: string;
  } = {}
): RunEvent => ({
  type: failure === undefined ? "test:pass" : "test:fail",
  data: {
    file: filePath,
    name,
    line,
    nesting,
    details: {
      duration_ms: ms,
      type: suite ? "suite" : "test",
      error: { failureType: failure },
    },
  },
});

const covered = (filePath: string, counts: number[]): RunEvent => ({
  type: "test:coverage",
  data: {
    summary: {
      files: [
        {
          path: filePath,
          lines: counts.map((count, index) => ({ line: index + 1, count })),
        },
      ],
    },
  },
});

const summary = (ms: number): RunEvent => ({
  type: "test:summary",
  data: { duration_ms: ms },
});

const eventStream = async function* eventStream(events: RunEvent[]) {
  await Promise.resolve();
  yield* events;
};

// SECTION: Measured run and before/after deltas

test("testFiles limits both suites to the given folders and files, largest first within a suite", () => {
  const files = testFiles([
    "tests/tooling",
    "tests/e2e/toolkit-input.test.ts",
    "tests/helpers",
  ]).map((entry) => toPosixPath(path.relative(process.cwd(), entry)));

  assert.deepEqual(files.filter(isE2eFile), [
    "tests/e2e/toolkit-input.test.ts",
  ]);

  const rest = files.filter((entry) => !isE2eFile(entry));
  assert.ok(rest.includes("tests/tooling/optimise-tests.test.ts"));
  assert.ok(rest.every((entry) => entry.startsWith("tests/tooling/")));

  const sizes = rest.map((entry) => fs.statSync(entry).size);
  assert.deepEqual(
    sizes,
    sizes.toSorted((a, b) => b - a)
  );
});

test("a measured run merges the coverage and wall time of its suites and formats before/after deltas", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opt-tests-"));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const writeTest = (rel: string, body = 'test("ok", () => {});\n') => {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, "utf-8");
  };

  writeTest(
    "tests/unit/a.test.ts",
    "import { x } from '../../skills/dispatch/x.ts';\ntest('fast', () => {});\ntest('slow', () => {});\n"
  );
  writeTest("tests/integration/b.test.ts", 'test("integ", () => {});\n');

  const at = (rel: string) => path.join(root, rel);

  const run = await readRun(
    eventStream([
      ended(at("tests/unit/a.test.ts"), "fast", { line: 2, ms: 10 }),
      ended(at("tests/unit/a.test.ts"), "slow", { line: 3, ms: 250 }),
      ended(at("tests/integration/b.test.ts"), "integ", {
        ms: 150,
        failure: "testCodeFailure",
      }),
      covered(at("skills/dispatch/x.ts"), [1, 0, 0]),
      summary(200),
      covered(at("skills/dispatch/x.ts"), [0, 2, 0]),
      summary(100),
    ])
  );

  const beforeInv = buildInventory(
    root,
    [at("tests/unit/a.test.ts"), at("tests/integration/b.test.ts")],
    run
  );

  assert.equal(beforeInv.totals.files, 2);
  assert.equal(beforeInv.totals.tests, 3);
  assert.equal(beforeInv.totals.durationMs, 300);
  assert.deepEqual(
    beforeInv.files.map((entry) => entry.path),
    ["tests/integration/b.test.ts", "tests/unit/a.test.ts"]
  );
  assert.deepEqual(
    beforeInv.candidates.slowestTests.map((entry) => entry.name),
    ["slow", "integ"]
  );
  assert.deepEqual(beforeInv.failures, [
    { file: "tests/integration/b.test.ts", name: "integ", line: 1 },
  ]);
  assert.deepEqual(beforeInv.coverage, {
    "skills/dispatch/x.ts": { covered: 2, total: 3 },
  });

  const afterInv = inventory(
    [
      file("tests/unit/a.test.ts", {
        tests: [{ name: "fast", durationMs: 10, line: 2 }],
        durationMs: 10,
        lines: 20,
      }),
    ],
    {
      totals: { files: 1, tests: 1, durationMs: 80 },
      coverage: { "skills/dispatch/x.ts": { covered: 6, total: 10 } },
      failures: [{ file: "tests/unit/a.test.ts", name: "fast", line: 2 }],
    }
  );

  const delta = formatDelta(beforeInv, afterInv);
  assert.match(delta, /2 → 1 \(-1\)/u);
  assert.match(delta, /3 → 1 \(-2\)/u);
  assert.match(delta, /300 → 80 \(-220\)/u);
  assert.match(delta, /tests\/integration\/b\.test\.ts/u);
  assert.match(delta, /tests\/unit\/a\.test\.ts/u);
  assert.match(delta, /Baseline failures \(1\)/u);
  assert.match(delta, /After failures \(1\)/u);
  assert.match(delta, /New regressions \(1\)/u);
});

// SECTION: findCandidates

test("findCandidates reports a test title shared by two files with each location", () => {
  const shared = { name: "rejects an empty plan", durationMs: 1, line: 4 };

  const { duplicateTitles } = findCandidates([
    file("tests/unit/core/a.test.ts", { tests: [shared] }),
    file("tests/unit/domain/b.test.ts", { tests: [{ ...shared, line: 7 }] }),
  ]);

  assert.deepEqual(duplicateTitles, [
    {
      name: "rejects an empty plan",
      files: [
        { path: "tests/unit/core/a.test.ts", line: 4 },
        { path: "tests/unit/domain/b.test.ts", line: 7 },
      ],
    },
  ]);
});

test("findCandidates groups test files that import the same production module set", () => {
  const { sharedImports } = findCandidates([
    file("tests/unit/core/a.test.ts", {
      imports: ["skills/dispatch/x.ts", "skills/dispatch/y.ts"],
    }),
    file("tests/unit/core/b.test.ts", {
      imports: ["skills/dispatch/y.ts", "skills/dispatch/x.ts"],
    }),
    file("tests/unit/core/c.test.ts", { imports: ["skills/dispatch/x.ts"] }),
  ]);

  assert.deepEqual(sharedImports, [
    {
      imports: ["skills/dispatch/x.ts", "skills/dispatch/y.ts"],
      files: ["tests/unit/core/a.test.ts", "tests/unit/core/b.test.ts"],
    },
  ]);
});

test("findCandidates groups 3 or more tests with repetitive prefixes into mergeClusters", () => {
  const tests = [
    { name: "rejects invalid id", durationMs: 1, line: 2 },
    { name: "rejects invalid name", durationMs: 1, line: 4 },
    { name: "rejects invalid format", durationMs: 1, line: 6 },
    { name: "rejects valid id", durationMs: 1, line: 8 },
  ];

  const { mergeClusters } = findCandidates([
    file("tests/unit/core/a.test.ts", { tests }),
  ]);

  assert.deepEqual(mergeClusters, [
    {
      file: "tests/unit/core/a.test.ts",
      prefix: "rejects invalid",
      tests: [
        { name: "rejects invalid id", line: 2 },
        { name: "rejects invalid name", line: 4 },
        { name: "rejects invalid format", line: 6 },
      ],
    },
  ]);
});

const makeTests = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    name: `test ${i}`,
    durationMs: 1,
    line: i + 1,
  }));

test("findCandidates identifies files over the reporter's file budget as budgetOverruns", () => {
  const slow = file("tests/unit/core/slow.test.ts", { durationMs: 1200 });

  const boundary = file("tests/unit/core/boundary.test.ts", {
    durationMs: 1001,
    tests: makeTests(15),
  });

  const under = file("tests/unit/core/fast.test.ts", {
    durationMs: 1000,
    tests: makeTests(3),
  });

  const dense = file("tests/unit/core/dense.test.ts", { tests: makeTests(16) });

  const veryDense = file("tests/unit/core/very-dense.test.ts", {
    tests: makeTests(20),
  });

  const e2e = file("tests/e2e/flow.test.ts", { durationMs: 5000 });

  const { budgetOverruns, denseFiles } = findCandidates([
    e2e,
    under,
    boundary,
    slow,
    dense,
    veryDense,
  ]);

  assert.deepEqual(budgetOverruns, [
    { path: "tests/unit/core/slow.test.ts", durationMs: 1200 },
    { path: "tests/unit/core/boundary.test.ts", durationMs: 1001 },
  ]);
  assert.deepEqual(denseFiles, [
    { path: "tests/unit/core/very-dense.test.ts", testCount: 20 },
    { path: "tests/unit/core/dense.test.ts", testCount: 16 },
  ]);
});

// SECTION: Failures

test("a suite is a failure of its own only when no test inside it failed", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opt-tests-"));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const suiteFile = path.join(root, "a.test.ts");
  fs.writeFileSync(suiteFile, "");

  const { failures } = buildInventory(
    root,
    [suiteFile],
    await readRun(
      eventStream([
        ended(suiteFile, "leaf one", { line: 2, nesting: 1 }),
        ended(suiteFile, "hook suite", { suite: true, failure: "hookFailed" }),
        ended(suiteFile, "leaf two", {
          line: 6,
          nesting: 1,
          failure: "testCodeFailure",
        }),
        ended(suiteFile, "leaf suite", {
          line: 5,
          suite: true,
          failure: "subtestsFailed",
        }),
      ])
    )
  );

  assert.deepEqual(failures, [
    { file: "a.test.ts", name: "hook suite", line: 1 },
    { file: "a.test.ts", name: "leaf two", line: 6 },
  ]);
});

// SECTION: Skill contract

test("optimise-tests skill stops on a failed doctor run and goes inline only without a launch tool", () => {
  const skillRoot = new URL(
    "../../.agents/skills/optimise-tests/",
    import.meta.url
  );

  const skill = fs.readFileSync(new URL("SKILL.md", skillRoot), "utf-8");

  const step2 = skill.slice(skill.indexOf("## 2."), skill.indexOf("## 3."));
  assert.match(step2, /If `ok` is `false`.*stop and report the blocker/iu);
  assert.match(
    step2,
    /Fall back to sequential inline execution[\s\S]*when `ok` is `true` and your host lacks a subagent launch tool/iu
  );
});
