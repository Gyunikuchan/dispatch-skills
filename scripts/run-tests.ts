import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { availableParallelism } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { run } from "node:test";
import { pathToFileURL } from "node:url";

import reporter from "./test-reporter.ts";
import { E2E_TIER, isE2eFile } from "./test-tiers.ts";

/** Preloads of every test process: per-run temp isolation and the spawn block outside the e2e tier. */
export const TEST_IMPORTS = [
  "--import=./tests/helpers/isolated-temp.ts",
  "--import=./tests/helpers/block-spawn.ts",
  "--import=./tests/helpers/hermetic-config.ts",
] as const;

const REPORTER = "--test-reporter=./scripts/test-reporter.ts";

/** Default-suite workers: 3/4 of the cores (fastest measured on 16), floored at the former 8 for smaller hosts. */
const DEFAULT_CONCURRENCY = Math.max(
  8,
  Math.floor(availableParallelism() * 0.75)
);

/** E2E workers: half the cores, floored at 4; measured on 16 cores, 8 workers cut wall time 26% while spawn contention grew summed test time 42%, so more workers buy little. */
const E2E_CONCURRENCY = Math.max(4, Math.floor(availableParallelism() / 2));

/** Persistent compile cache for non-e2e runs so test workers skip recompiling unchanged modules; a caller-set NODE_COMPILE_CACHE wins. */
const COMPILE_CACHE_DIR = path.join(
  "node_modules",
  ".cache",
  "node-compile-cache"
);

const SUITES = {
  default: {
    concurrency: DEFAULT_CONCURRENCY,
    patterns: ["tests/{unit,integration,tooling}/**/*.test.ts"],
  },
  "--e2e": {
    concurrency: E2E_CONCURRENCY,
    patterns: [`${E2E_TIER}**/*.test.ts`],
  },
} as const;

export const USAGE =
  "Usage: node scripts/run-tests.ts [--e2e | --file <node --test argument>...]\n";

/** Each file's summed test time in the last run that included it, keyed by forward-slash relative path. */
const DURATIONS_FILE = path.join(
  "node_modules",
  ".cache",
  "test-durations.json"
);

export type Durations = Readonly<Record<string, number>>;

const durationKey = (file: string) =>
  path.relative(process.cwd(), file).replaceAll("\\", "/");

/**
 * Orders suite files slowest first, so no slow file starts last and runs alone: files without a recorded duration lead
 * by size (a new file may be slow), then recorded files by duration. With no record, size predicts duration.
 */
export const orderFiles = (
  files: readonly { file: string; size: number }[],
  durations: Durations
) =>
  files
    .map(({ file, size }) => ({ file, size, ms: durations[durationKey(file)] }))
    .toSorted((a, b) =>
      a.ms === undefined || b.ms === undefined
        ? (a.ms === undefined ? 0 : 1) - (b.ms === undefined ? 0 : 1) ||
          b.size - a.size
        : b.ms - a.ms
    )
    .map(({ file }) => file);

const readDurations = (): Durations => {
  try {
    const parsed: unknown = JSON.parse(
      fs.readFileSync(DURATIONS_FILE, "utf-8")
    );

    return typeof parsed === "object" && parsed !== null
      ? Object.fromEntries(
          Object.entries(parsed).filter(
            (entry): entry is [string, number] => typeof entry[1] === "number"
          )
        )
      : {};
  } catch {
    return {};
  }
};

/** The suite files in run order (see `orderFiles`). */
export const suiteFiles = (patterns: readonly string[]) =>
  orderFiles(
    fs.globSync([...patterns]).map((file) => ({
      file: path.resolve(file),
      size: fs.statSync(file).size,
    })),
    readDurations()
  );

/** Records each file's summed top-level test time from `stream` and merges it into the durations cache when the run ends. */
const recordDurations = (stream: ReturnType<typeof run>) => {
  const seen = new Map<string, number>();

  const add = (data: {
    file?: string;
    nesting: number;
    details: { duration_ms: number };
  }) => {
    if (data.file !== undefined && data.nesting === 0) {
      const key = durationKey(data.file);

      seen.set(key, (seen.get(key) ?? 0) + data.details.duration_ms);
    }
  };

  stream.on("test:pass", add);
  stream.on("test:fail", add);
  stream.on("end", () => {
    try {
      fs.mkdirSync(path.dirname(DURATIONS_FILE), { recursive: true });
      fs.writeFileSync(
        DURATIONS_FILE,
        JSON.stringify({ ...readDurations(), ...Object.fromEntries(seen) })
      );
    } catch {
      /* NOTE: the cache only orders the next run; a write failure leaves size order. */
    }
  });
};

/** Runs one suite in-process through `run()`, which keeps the file order that `node --test` would sort. */
const runSuite = (mode: keyof typeof SUITES) => {
  const { concurrency, patterns } = SUITES[mode];

  // NOTE: e2e processes load modules from per-run temp copies, so caching them only grows the cache.
  if (mode === "default") {
    process.env["NODE_COMPILE_CACHE"] ??= path.resolve(COMPILE_CACHE_DIR);
  }

  const stream = run({
    files: suiteFiles(patterns),
    concurrency,
    execArgv: [...TEST_IMPORTS],
  });

  recordDurations(stream);
  stream.on("test:fail", () => {
    process.exitCode = 1;
  });
  Readable.from(reporter(stream)).pipe(process.stdout);
};

/** The `node` argv of a `--file` run: its arguments as given. */
export const fileArgv = (rest: readonly string[]) => [
  "--test",
  ...TEST_IMPORTS,
  REPORTER,
  ...rest,
];

if (
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  const [mode, ...rest] = process.argv.slice(2);

  if (mode === undefined || (mode === "--e2e" && rest.length === 0)) {
    // NOTE: as under `node --test --import`, the runner owns the run temp root, so test processes share it (e2e repository snapshots live there).
    await import("../tests/helpers/isolated-temp.ts");
    runSuite(mode ?? "default");
  } else if (mode === "--file") {
    const e2e = rest.some(isE2eFile);

    const child = spawnSync(process.execPath, fileArgv(rest), {
      env: e2e
        ? process.env
        : {
            ...process.env,
            NODE_COMPILE_CACHE:
              process.env["NODE_COMPILE_CACHE"] ??
              path.resolve(COMPILE_CACHE_DIR),
          },
      stdio: "inherit",
    });

    if (child.error !== undefined) {
      process.stderr.write(`${child.error.message}\n`);
    }

    process.exitCode = child.status ?? 1;
  } else {
    process.stderr.write(USAGE);
    process.exitCode = 2;
  }
}
