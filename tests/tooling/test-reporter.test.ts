import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import quietReporter, {
  E2E_FILE_BUDGET_MS,
  E2E_WALL_BUDGET_MS,
  FILE_BUDGET_MS,
} from "../../scripts/test-reporter.ts";
import type { ReporterEvent } from "../../scripts/test-reporter.ts";

const root = path.resolve("/repo");
const file = (rel: string) => path.join(root, rel);

const report = async (events: ReporterEvent[]) => {
  await Promise.resolve();
  let code = 0;
  const errors: string[] = [];

  async function* source() {
    await Promise.resolve();
    yield* events;
  }

  let out = "";

  for await (const chunk of quietReporter(source(), {
    projectRoot: root,
    exit: (value) => {
      code = value;
    },
    // eslint-disable-next-line typescript/strict-void-return -- mock callback intentionally returns void through a wrapper.
    stderr: { write: (text: string) => errors.push(text) },
  })) {
    out += chunk;
  }

  return { out, code, errors };
};

const pass = (rel: string, ms: number) => ({
  type: "test:pass",
  data: {
    name: "t",
    file: file(rel),
    nesting: 0,
    details: { duration_ms: ms },
  },
});

test("passing runs print one quiet summary with the slowest files", async () => {
  const { out, code } = await report([
    pass("tests/unit/core/a.test.ts", 5),
    pass("tests/unit/core/b.test.ts", 9),
  ]);

  assert.equal(code, 0);
  assert.match(out, /^✔ All 2 test\(s\) passed \(0ms across 2 file\(s\)\)\n/u);
  assert.match(
    out,
    /Slowest files: tests\/unit\/core\/b\.test\.ts 9ms, tests\/unit\/core\/a\.test\.ts 5ms/u
  );
});

const failEvent = (name: string): ReporterEvent => ({
  type: "test:fail",
  data: {
    name,
    file: file("tests/unit/core/a.test.ts"),
    line: 3,
    column: 1,
    nesting: 0,
    details: {
      duration_ms: 1,
      error: {
        cause: { message: `${name} broke`, stack: `${name} broke\n  at x` },
      },
    },
  },
});

test("every failure prints its full block", async () => {
  const { out, code } = await report([failEvent("first"), failEvent("second")]);
  assert.equal(code, 1);
  assert.match(
    out,
    /✖ first\n {2}Location: tests\/unit\/core\/a\.test\.ts:3:1\n {2}first broke\n {2}at x/u
  );
  assert.match(
    out,
    /✖ second\n {2}Location: tests\/unit\/core\/a\.test\.ts:3:1\n {2}second broke\n {2}at x/u
  );
});

test("a later bare failure still prints its failure type, cause text and code", async () => {
  const { out } = await report([
    failEvent("first"),
    {
      type: "test:fail",
      data: {
        name: "later",
        nesting: 0,
        details: {
          error: {
            failureType: "cancelledByParent",
            cause: "cancelled",
            code: "ERR_TEST_FAILURE",
          },
        },
      },
    },
  ]);

  assert.match(
    out,
    /✖ later\n {2}Failure: cancelledByParent \(ERR_TEST_FAILURE\): cancelled\n/u
  );
});

test("a non-e2e file over the per-file budget warns without failing a passing run", async () => {
  const { out, code } = await report([
    pass("tests/unit/core/slow.test.ts", FILE_BUDGET_MS + 1),
    pass("tests/e2e/flow.test.ts", FILE_BUDGET_MS * 5),
  ]);

  assert.equal(code, 0);
  assert.match(out, /⚠ 1 file\(s\) over the 1\.00s per-file budget; /u);
  assert.doesNotMatch(out, /Over the 1\.00s per-file budget/u);
  assert.doesNotMatch(out, /slow\.test\.ts; |budget: .*flow.test/u);
});

test("a non-e2e file over the per-file budget fails the run with a test failure", async () => {
  const fail: ReporterEvent = {
    type: "test:fail",
    data: {
      name: "broken",
      file: file("tests/unit/core/slow.test.ts"),
      nesting: 0,
      details: {
        duration_ms: FILE_BUDGET_MS + 1,
        error: { cause: { message: "broken", stack: "broken\n  at x" } },
      },
    },
  };

  const { out, code } = await report([fail]);
  assert.equal(code, 1);
  assert.match(
    out,
    /✖ Over the 1\.00s per-file budget: tests\/unit\/core\/slow\.test\.ts; split the file/u
  );
});

test("e2e file and wall budgets warn by name without failing a passing run", async () => {
  const { out, code } = await report([
    pass("tests/e2e/slow.test.ts", E2E_FILE_BUDGET_MS + 1),
    pass("tests/e2e/fast.test.ts", E2E_FILE_BUDGET_MS),
    { type: "test:summary", data: { duration_ms: E2E_WALL_BUDGET_MS + 1 } },
  ]);

  assert.equal(code, 0);
  assert.match(
    out,
    /⚠ e2e file\(s\) over the 60\.00s budget: tests\/e2e\/slow\.test\.ts; split/u
  );
  assert.doesNotMatch(out, /budget: .*fast\.test/u);
  assert.match(out, /⚠ e2e wall 180\.00s is over the 180\.00s budget/u);
});

test("a run without e2e files never reports the e2e wall budget", async () => {
  const { out } = await report([
    pass("tests/unit/core/a.test.ts", 10),
    { type: "test:summary", data: { duration_ms: E2E_WALL_BUDGET_MS + 1 } },
  ]);

  assert.doesNotMatch(out, /e2e/u);
});

test("nested subtests do not inflate per-file durations", async () => {
  const { out, code } = await report([
    pass("tests/unit/core/nested.test.ts", 5),
    {
      type: "test:pass",
      data: {
        name: "child",
        file: file("tests/unit/core/nested.test.ts"),
        nesting: 1,
        details: { duration_ms: 7 },
      },
    },
  ]);

  assert.equal(code, 0);
  assert.match(out, /Slowest files: tests\/unit\/core\/nested\.test\.ts 5ms/u);
  assert.doesNotMatch(out, /12ms/u);
});

test("details-level nesting does not suppress top-level durations", async () => {
  const { out, code } = await report([
    {
      type: "test:pass",
      data: {
        name: "t",
        file: file("tests/unit/core/a.test.ts"),
        nesting: 0,
        details: { duration_ms: 9, nesting: 1 },
      },
    },
  ]);

  assert.equal(code, 0);
  assert.match(out, /Slowest files: tests\/unit\/core\/a\.test\.ts 9ms/u);
});

test("a file that selects no tests is reported and fails", async () => {
  const { code, errors } = await report([
    {
      type: "test:summary",
      data: {
        file: file("tests/unit/core/empty.test.ts"),
        counts: { tests: 0 },
      },
    },
  ]);

  assert.equal(code, 1);
  assert.deepEqual(errors, [
    "✖ Selected no tests: tests/unit/core/empty.test.ts\n",
  ]);
});

test("a failure with no message or stack prints its failure type, cause text and code", async () => {
  const { out, code } = await report([
    {
      type: "test:fail",
      data: {
        name: "file-level",
        file: file("tests/unit/core/a.test.ts"),
        nesting: 0,
        details: {
          duration_ms: 1,
          error: {
            failureType: "cancelledByParent",
            cause: "test did not finish before its parent and was cancelled",
            code: "ERR_TEST_FAILURE",
          },
        },
      },
    },
  ]);

  assert.equal(code, 1);
  assert.match(
    out,
    /✖ file-level\n {2}Location: tests\/unit\/core\/a\.test\.ts\n {2}Failure: cancelledByParent \(ERR_TEST_FAILURE\): test did not finish before its parent and was cancelled\n/u
  );
});

test("a failure with only a failure type and a numeric code prints both", async () => {
  const { out } = await report([
    {
      type: "test:fail",
      data: {
        name: "bare",
        nesting: 0,
        details: { error: { failureType: "testCodeFailure", code: 1 } },
      },
    },
  ]);

  assert.match(out, /✖ bare\n {2}Failure: testCodeFailure \(1\)\n/u);
});

test("a failure with a message keeps its message and omits the fallback line", async () => {
  const { out } = await report([
    {
      type: "test:fail",
      data: {
        name: "msg",
        nesting: 0,
        details: {
          error: {
            message: "boom",
            failureType: "testCodeFailure",
            code: "ERR_TEST_FAILURE",
          },
        },
      },
    },
  ]);

  assert.match(out, /✖ msg\n {2}Error: boom\n/u);
  assert.doesNotMatch(out, /Failure:/u);
});
