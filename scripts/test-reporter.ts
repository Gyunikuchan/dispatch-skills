// Quiet reporter for `node --test`.
// Silences passing output, expands every failure, and lists the slowest files.
// A per-file budget overrun outside tests/e2e/ warns but never fails a passing run (spec §15.2): it fails only alongside a test failure.
// The e2e tier has its own file and wall budgets, which only warn: agents wait on that suite, and a wait past the prompt-cache lifetime costs a cache miss.

import path from "node:path";

import { toPosixPath } from "../skills/dispatch/scripts/lib/fs-ext.ts";
import {
  fileDurations,
  isNumber,
  isString,
  record,
  testResultOf,
} from "./test-events.ts";
import type { EventData, ReporterEvent, TestResult } from "./test-events.ts";
import { isE2eFile } from "./test-tiers.ts";

export const FILE_BUDGET_MS = 1000;

/** An e2e file over this budget sets the suite's critical path; split it by describe block. */
export const E2E_FILE_BUDGET_MS = 60_000;

/** The e2e suite wall budget: an agent waiting longer risks a prompt-cache miss. */
export const E2E_WALL_BUDGET_MS = 180_000;
const SLOW_FILE_LIMIT = 5;

interface ReporterOptions {
  stderr?: { write: (text: string) => void };
  exit?: (code: number) => void;
  projectRoot?: string;
}

// SECTION: Formatting

const formatDuration = (ms = 0) =>
  ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(2)}s`;

const rel = (file: string, root: string) =>
  toPosixPath(path.relative(root, file));

const asText = (value: unknown) =>
  isString(value) || isNumber(value) ? String(value) : undefined;

// NOTE: file-level and cancelled failures carry no message or stack; type, cause and code are all that attribute them.
const describeBareFailure = (error: EventData, data: EventData) => {
  const kind = error.failureType ?? data.failureType;
  const code = error.code ?? data.code;
  let text = isString(kind) ? kind : "unknown failure";

  if (isString(code) || isNumber(code)) {
    text += ` (${code})`;
  }

  if (isString(error.cause)) {
    text += `: ${error.cause}`;
  }

  return `Failure: ${text}`;
};

const formatFailure = (result: TestResult, projectRoot: string) => {
  const { name, data } = result;
  const file = result.file === undefined ? "" : rel(result.file, projectRoot);
  const line = asText(data.line);
  const column = line === undefined ? undefined : asText(data.column);

  const location = [file, line, column]
    .filter((part) => part !== undefined)
    .join(":");

  const lines = [`✖ ${name}`];

  if (location) {
    lines.push(`  Location: ${location}`);
  }

  const error = record(record(data.details).error ?? data.error);
  const cause = record(error.cause);

  if (isString(cause.message)) {
    lines.push(`  ${asText(cause.stack) ?? cause.message}`);
  } else if (isString(error.stack)) {
    lines.push(`  ${error.stack}`);
  } else if (isString(error.message)) {
    lines.push(`  Error: ${error.message}`);
  } else {
    lines.push(`  ${describeBareFailure(error, data)}`);
  }

  return `${lines.join("\n")}\n`;
};

export const fileBudgetMs = (file: string) =>
  isE2eFile(file) ? E2E_FILE_BUDGET_MS : FILE_BUDGET_MS;

const slowFiles = (durations: ReadonlyMap<string, number>) => {
  const slowest = [...durations]
    .toSorted((a, b) => b[1] - a[1])
    .slice(0, SLOW_FILE_LIMIT);

  const over = [...durations].flatMap(([file, ms]) =>
    ms > fileBudgetMs(file) ? [file] : []
  );

  return {
    slowest,
    overBudget: over.filter((file) => !isE2eFile(file)),
    e2eOverBudget: over.filter(isE2eFile),
  };
};

// SECTION: Reporter flow

interface ReportState {
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  todo: number;
  durationMs: number;
  results: TestResult[];
  emptyFiles: Set<string>;
  files: Set<string>;
}

const createReportState = (): ReportState => ({
  total: 0,
  passed: 0,
  failed: 0,
  skipped: 0,
  todo: 0,
  durationMs: 0,
  results: [],
  emptyFiles: new Set(),
  files: new Set(),
});

const observeSummary = (
  state: ReportState,
  data: EventData,
  file: string | undefined
) => {
  const counts = record(data.counts);

  if (file !== undefined && counts.tests === 0) {
    state.emptyFiles.add(file);
  }

  if (counts.topLevel !== undefined || file === undefined) {
    const pick = (...keys: (keyof EventData)[]) =>
      keys
        .map((key) => counts[key])
        .find((value): value is number => isNumber(value));

    state.passed = pick("passed", "pass") ?? state.passed;
    state.failed = pick("failed", "fail") ?? state.failed;
    state.total = pick("tests") ?? state.total;
    state.skipped = pick("skipped") ?? state.skipped;
    state.todo = pick("todo") ?? state.todo;
  }

  if (isNumber(data.duration_ms)) {
    state.durationMs = Math.max(state.durationMs, data.duration_ms);
  }
};

const observeEvent = (state: ReportState, event: ReporterEvent) => {
  const { type, data = {} } = event;
  const file = isString(data.file) ? data.file : undefined;
  const result = testResultOf(event);

  if (file !== undefined) {
    state.files.add(file);
  }

  if (result !== null) {
    state.results.push(result);

    if (result.outcome === "passed" && !result.suite) {
      state.passed += 1;
      state.total += 1;
    }
  }

  if (type === "test:summary") {
    observeSummary(state, data, file);
  }
};

const reportPerformance = function* reportPerformance(
  state: ReportState,
  root: string,
  failedRun: boolean
) {
  const durations = fileDurations(state.results);
  const { slowest, overBudget, e2eOverBudget } = slowFiles(durations);

  if (slowest.length) {
    yield `  Slowest files: ${slowest.map(([file, ms]) => `${rel(file, root)} ${formatDuration(ms)}`).join(", ")}\n`;
  }

  // NOTE: a passing run prints only the count; the file list costs agent context on every run and matters only when a failure turns it into an error.
  if (overBudget.length && !failedRun) {
    yield `⚠ ${overBudget.length} file(s) over the ${formatDuration(FILE_BUDGET_MS)} per-file budget; the optimise-tests skill lists and fixes them\n`;
  } else if (overBudget.length) {
    yield (
      `✖ Over the ${formatDuration(FILE_BUDGET_MS)} per-file budget: ${overBudget.map((file) => rel(file, root)).join(", ")}; ` +
      "split the file, remove waits and processes, or move a true end-to-end test under tests/e2e/\n"
    );
  }

  // NOTE: e2e budgets only warn; the file list names the critical path to split.
  if (e2eOverBudget.length) {
    yield `⚠ e2e file(s) over the ${formatDuration(E2E_FILE_BUDGET_MS)} budget: ${e2eOverBudget.map((file) => rel(file, root)).join(", ")}; split by describe block or move logic tests to the unit tier\n`;
  }

  if (
    [...durations.keys()].some(isE2eFile) &&
    state.durationMs > E2E_WALL_BUDGET_MS
  ) {
    yield `⚠ e2e wall ${formatDuration(state.durationMs)} is over the ${formatDuration(E2E_WALL_BUDGET_MS)} budget; move logic tests to the unit tier\n`;
  }
};

const quietReporter = async function* quietReporter(
  source: AsyncIterable<ReporterEvent>,
  options: ReporterOptions = {}
) {
  const stderr = options.stderr ?? process.stderr;

  const exit =
    options.exit ??
    ((code: number) => {
      process.exitCode = code;
    });

  const root = options.projectRoot ?? process.cwd();
  const state = createReportState();

  for await (const event of source) {
    observeEvent(state, event);
  }

  const { results, emptyFiles, files } = state;
  const failures = results.filter(({ outcome }) => outcome === "failed");
  const fileCount = files.size ? ` across ${files.size} file(s)` : "";

  if (failures.length) {
    yield "\n--- Test Failures ---\n\n";

    for (const failure of failures) {
      yield `${formatFailure(failure, root)}\n`;
    }

    yield `✖ ${state.failed || failures.length} of ${state.total} test(s) failed (${state.passed} passed, ${formatDuration(state.durationMs)}${fileCount})\n`;
  } else if (!emptyFiles.size) {
    yield `✔ All ${state.total || state.passed} test(s) passed (${formatDuration(state.durationMs)}${fileCount}${state.skipped ? `, ${state.skipped} skipped` : ""}${state.todo ? `, ${state.todo} todo` : ""})\n`;
  }

  if (emptyFiles.size) {
    stderr.write(
      `✖ Selected no tests: ${[...emptyFiles]
        .map((file) => rel(file, root))
        .toSorted()
        .join(", ")}\n`
    );
  }

  const failedRun =
    failures.length > 0 || emptyFiles.size > 0 || state.failed > 0;

  yield* reportPerformance(state, root, failedRun);

  // NOTE: the per-file budget is a hint. It fails only with a test failure; a passing run warns.
  if (failedRun) {
    exit(1);
  }
};

export default quietReporter;
