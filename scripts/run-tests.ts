import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { availableParallelism } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { run } from "node:test";
import type { TestEvent } from "node:test/reporters";

import { within } from "../skills/dispatch/scripts/lib/fs-ext.ts";
import { isEntry } from "../skills/dispatch/scripts/lib/node-fs-ext.ts";
import { directGitFolder } from "./direct-git.ts";
import reporter from "./test-reporter.ts";
import { E2E_TIER, isE2eFile, TIERS } from "./test-tiers.ts";

/** Preloads of every test process: per-run temp isolation and the spawn block outside the e2e tier. */
const TEST_IMPORTS = [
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

const COVERAGE_INCLUDE = [
  "skills/**/*.ts",
  "scripts/**/*.ts",
  ".agents/skills/**/scripts/**",
];

const SUITES = {
  default: {
    concurrency: DEFAULT_CONCURRENCY,
    patterns: TIERS.filter((tier) => tier !== E2E_TIER).map(
      (tier) => `${tier}**/*.test.ts`
    ),
  },
  "--e2e": {
    concurrency: E2E_CONCURRENCY,
    patterns: [`${E2E_TIER}**/*.test.ts`],
  },
} as const;

const USAGE =
  "Usage: node scripts/run-tests.ts [--e2e | --file <node --test argument>...]\n";

/** The suite files, largest first: size predicts duration, and the CLI's path order would start the slowest files last and leave them running alone. */
const suiteFiles = (patterns: readonly string[]) =>
  fs
    .globSync([...patterns])
    .map((file) => ({ file: path.resolve(file), size: fs.statSync(file).size }))
    .toSorted((a, b) => b.size - a.size)
    .map(({ file }) => file);

/** The files of both suites, or those inside the given folders and files. */
export const testFiles = (paths: readonly string[] = ["."]) =>
  Object.values(SUITES)
    .flatMap(({ patterns }) => suiteFiles(patterns))
    .filter((file) => paths.some((entry) => within(path.resolve(entry), file)));

/** Sets the environment that the test processes inherit: the direct `git.exe` first in `PATH` for e2e, else the compile cache. */
const prepareEnv = (e2e: boolean, coverage = false) => {
  // NOTE: e2e processes load modules from per-run temp copies, so caching them only grows the cache; V8 coverage is less precise in functions that come from the cache.
  if (!e2e) {
    if (!coverage) {
      process.env["NODE_COMPILE_CACHE"] ??= path.resolve(COMPILE_CACHE_DIR);
    }

    return;
  }

  const folder = directGitFolder();

  if (folder !== undefined) {
    process.env["PATH"] =
      `${folder}${path.delimiter}${process.env["PATH"] ?? ""}`;
  }
};

/** Runs files of one suite in-process through `run()`, which keeps the file order that `node --test` would sort. */
const startSuite = async (
  mode: keyof typeof SUITES,
  files: string[],
  coverage = false
) => {
  // NOTE: as under `node --test --import`, the runner owns the run temp root, so test processes share it (e2e repository snapshots live there).
  await import("../tests/helpers/isolated-temp.ts");
  prepareEnv(mode === "--e2e", coverage);

  return run({
    files,
    concurrency: SUITES[mode].concurrency,
    execArgv: [...TEST_IMPORTS],
    coverage,
    coverageIncludeGlobs: COVERAGE_INCLUDE,
  });
};

export const measuredEvents = async function* measuredEvents(
  files: readonly string[],
  coverage: boolean
): AsyncGenerator<TestEvent, void> {
  // NOTE: e2e runs first, because the environment of a suite stays set and e2e must not get the compile cache.
  for (const mode of ["--e2e", "default"] as const) {
    const own = files.filter((file) => isE2eFile(file) === (mode === "--e2e"));

    if (own.length > 0) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- the suites run in turn, as `npm test` and `npm run test:e2e` do.
      yield* await startSuite(mode, own, coverage);
    }
  }
};

const runSuite = async (mode: keyof typeof SUITES) => {
  const stream = await startSuite(mode, suiteFiles(SUITES[mode].patterns));

  stream.on("test:fail", () => {
    process.exitCode = 1;
  });
  Readable.from(reporter(stream)).pipe(process.stdout);
};

if (isEntry(import.meta.url)) {
  const [mode, ...rest] = process.argv.slice(2);

  if (mode === undefined || (mode === "--e2e" && rest.length === 0)) {
    await runSuite(mode ?? "default");
  } else if (mode === "--file") {
    prepareEnv(rest.some(isE2eFile));

    const child = spawnSync(
      process.execPath,
      ["--test", ...TEST_IMPORTS, REPORTER, ...rest],
      { stdio: "inherit" }
    );

    if (child.error !== undefined) {
      process.stderr.write(`${child.error.message}\n`);
    }

    process.exitCode = child.status ?? 1;
  } else {
    process.stderr.write(USAGE);
    process.exitCode = 2;
  }
}
