import { spawnSync } from "node:child_process";
import { availableParallelism } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** Test tiers by directory; every test file sits under one of them. */
export const TIERS = [
  "tests/unit/policy/",
  "tests/unit/platforms/",
  "tests/unit/lib/",
  "tests/unit/toolkit/",
  "tests/integration/",
  "tests/tooling/",
  "tests/e2e/",
] as const;

/** The tier whose tests may spawn processes and use real Git; `npm run test:e2e` runs it alone. */
export const E2E_TIER = "tests/e2e/";

/** True for a path (absolute or repository-relative, any separator) inside the e2e tier. */
export const isE2eFile = (file: string) => {
  const posix = file.replaceAll("\\", "/");

  return posix.startsWith(E2E_TIER) || posix.includes(`/${E2E_TIER}`);
};

/** Preloads of every test process: per-run temp isolation and the spawn block outside the e2e tier. */
export const TEST_IMPORTS = [
  "--import=./tests/helpers/isolated-temp.ts",
  "--import=./tests/helpers/block-spawn.ts",
] as const;

const REPORTER = "--test-reporter=./scripts/test-reporter.ts";

/** Default-suite workers: 3/4 of the cores (fastest measured on 16), floored at the former 8 for smaller hosts. */
const DEFAULT_CONCURRENCY = Math.max(
  8,
  Math.floor(availableParallelism() * 0.75)
);

/** Persistent compile cache for non-e2e runs so test workers skip recompiling unchanged modules; a caller-set NODE_COMPILE_CACHE wins. */
const COMPILE_CACHE_DIR = path.join(
  "node_modules",
  ".cache",
  "node-compile-cache"
);

const SUITES = {
  default: [
    `--test-concurrency=${DEFAULT_CONCURRENCY}`,
    "tests/{unit,integration,tooling}/**/*.test.ts",
  ],
  "--e2e": ["--test-concurrency=4", `${E2E_TIER}**/*.test.ts`],
} as const;

export const USAGE =
  "Usage: node scripts/run-tests.ts [--e2e | --file <node --test argument>...]\n";

/** The `node` argv of one run: the default suite with no argument, the e2e suite, or `--file` and its arguments as given. */
export const testArgv = (args: readonly string[]) => {
  const [mode, ...rest] = args;

  if (mode === "--file") {
    return ["--test", ...TEST_IMPORTS, REPORTER, ...rest];
  }

  if (mode === undefined || (mode === "--e2e" && rest.length === 0)) {
    return ["--test", ...TEST_IMPORTS, REPORTER, ...SUITES[mode ?? "default"]];
  }

  return null;
};

if (
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  const argv = testArgv(process.argv.slice(2));

  if (argv === null) {
    process.stderr.write(USAGE);
    process.exitCode = 2;
  } else {
    // NOTE: e2e processes load modules from per-run temp copies, so caching them only grows the cache.
    const e2e = process.argv
      .slice(2)
      .some((arg) => arg === "--e2e" || isE2eFile(arg));

    const run = spawnSync(process.execPath, argv, {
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

    if (run.error !== undefined) {
      process.stderr.write(`${run.error.message}\n`);
    }

    process.exitCode = run.status ?? 1;
  }
}
