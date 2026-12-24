// Reads the test results from the event stream of `node --test`.

/** Every event payload field that a reader uses; each stays unvalidated until narrowed at its use. */
export interface EventData {
  name?: unknown;
  file?: unknown;
  line?: unknown;
  column?: unknown;
  nesting?: unknown;
  duration_ms?: unknown;
  details?: unknown;
  counts?: unknown;
  type?: unknown;
  error?: unknown;
  cause?: unknown;
  message?: unknown;
  stack?: unknown;
  failureType?: unknown;
  code?: unknown;
  tests?: unknown;
  topLevel?: unknown;
  passed?: unknown;
  pass?: unknown;
  failed?: unknown;
  fail?: unknown;
  skipped?: unknown;
  todo?: unknown;
}

export interface ReporterEvent {
  type: string;
  data?: EventData | undefined;
}

export interface TestResult {
  name: string;
  file: string | undefined;
  line: number;
  durationMs: number;
  topLevel: boolean;
  suite: boolean;
  /** `inherited` marks a suite that failed only because a test inside it did. */
  outcome: "passed" | "failed" | "inherited";
  data: EventData;
}

const isData = (value: unknown): value is EventData =>
  typeof value === "object" && value !== null;

export const isString = (value: unknown): value is string =>
  typeof value === "string";

export const isNumber = (value: unknown): value is number =>
  typeof value === "number";

export const record = (value: unknown) => (isData(value) ? value : {});

/** The result that an event reports, or null for any other event. */
export const testResultOf = ({
  type,
  data = {},
}: ReporterEvent): TestResult | null => {
  if (type !== "test:pass" && type !== "test:fail") {
    return null;
  }

  const details = record(data.details);
  const suite = details.type === "suite";
  let outcome: TestResult["outcome"] = "passed";

  if (type === "test:fail") {
    outcome =
      suite && record(details.error).failureType === "subtestsFailed"
        ? "inherited"
        : "failed";
  }

  return {
    name: isString(data.name) ? data.name : "unnamed test",
    file: isString(data.file) ? data.file : undefined,
    line: isNumber(data.line) ? data.line : 0,
    durationMs: isNumber(details.duration_ms) ? details.duration_ms : 0,
    topLevel: (data.nesting ?? 0) === 0,
    suite,
    outcome,
    data,
  };
};

/** The duration of each test file. */
export const fileDurations = (results: readonly TestResult[]) => {
  const durations = new Map<string, number>();

  // NOTE: a file's top-level tests run serially, so their summed durations approximate its wall time.
  for (const { file, topLevel, durationMs } of results) {
    if (file !== undefined && topLevel) {
      durations.set(file, (durations.get(file) ?? 0) + durationMs);
    }
  }

  return durations;
};
