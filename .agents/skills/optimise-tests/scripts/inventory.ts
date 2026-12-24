import fs from "node:fs";
import path from "node:path";
import type { TestEvent } from "node:test/reporters";
import { parseArgs } from "node:util";

import { measuredEvents, testFiles } from "../../../../scripts/run-tests.ts";
import {
  fileDurations,
  testResultOf,
} from "../../../../scripts/test-events.ts";
import type { EventData, TestResult } from "../../../../scripts/test-events.ts";
import { fileBudgetMs } from "../../../../scripts/test-reporter.ts";
import {
  errorMessage,
  toPosixPath,
} from "../../../../skills/dispatch/scripts/lib/fs-ext.ts";
import { isRecord } from "../../../../skills/dispatch/scripts/lib/json.ts";
import { isEntry } from "../../../../skills/dispatch/scripts/lib/node-fs-ext.ts";

const SLOW_TEST_MS = 100;
const DENSE_FILE_TEST_THRESHOLD = 15;

const SLOW_TEST_LIMIT = 20;

interface TestEntry {
  name: string;
  durationMs: number;
  line: number;
}

export interface FileEntry {
  path: string;
  tests: TestEntry[];
  durationMs: number;
  lines: number;
  imports: string[];
}

interface Failure {
  file: string;
  name: string;
  line: number;
}

interface DuplicateTitle {
  name: string;
  files: { path: string; line: number }[];
}

interface SharedImports {
  imports: string[];
  files: string[];
}

interface MergeCluster {
  file: string;
  prefix: string;
  tests: { name: string; line: number }[];
}

interface BudgetOverrun {
  path: string;
  durationMs: number;
}

interface DenseFile {
  path: string;
  testCount: number;
}

interface SlowTest {
  file: string;
  name: string;
  line: number;
  durationMs: number;
}

interface Candidates {
  duplicateTitles: DuplicateTitle[];
  sharedImports: SharedImports[];
  mergeClusters: MergeCluster[];
  budgetOverruns: BudgetOverrun[];
  denseFiles: DenseFile[];
  slowestTests: SlowTest[];
}

export interface Inventory {
  totals: { files: number; tests: number; durationMs: number };
  files: FileEntry[];
  coverage: Record<string, { covered: number; total: number }>;
  candidates: Candidates;
  failures: Failure[];
}

const importSet = (file: FileEntry) => [...new Set(file.imports)].toSorted();

const leadingWords = (text: string) =>
  text.split(/\s+/u).filter(Boolean).slice(0, 2);

const clusterPrefixOf = (name: string) => {
  const title = name.trim().toLowerCase();
  const colon = title.indexOf(":");

  if (colon > 0 && colon < 30) {
    const head = title.slice(0, colon).trim();
    const rest = leadingWords(title.slice(colon + 1)).join(" ");

    return rest === "" ? head : `${head}: ${rest}`;
  }

  const words = leadingWords(title);

  return words.length === 2 ? words.join(" ") : "";
};

/** Groups duplicate titles, shared imports, merge clusters, overruns, dense files and slowest tests. */
export const findCandidates = (files: readonly FileEntry[]) => {
  const titles = new Map<string, { path: string; line: number }[]>();

  for (const file of files) {
    for (const test of file.tests) {
      titles.set(test.name, [
        ...(titles.get(test.name) ?? []),
        { path: file.path, line: test.line },
      ]);
    }
  }

  const duplicateTitles = [...titles]
    .flatMap(([name, at]) => (at.length > 1 ? [{ name, files: at }] : []))
    .toSorted((a, b) => a.name.localeCompare(b.name));

  const groups = new Map<string, SharedImports>();

  for (const file of files) {
    const imports = importSet(file);

    if (imports.length === 0) {
      continue;
    }

    const key = imports.join("\n");
    const group = groups.get(key) ?? { imports, files: [] };

    group.files.push(file.path);
    groups.set(key, group);
  }

  const sharedImports = [...groups.values()]
    .filter((group) => group.files.length > 1)
    .toSorted((a, b) => (a.files[0] ?? "").localeCompare(b.files[0] ?? ""));

  const mergeClusters: MergeCluster[] = [];

  for (const file of files) {
    const byPrefix = new Map<string, { name: string; line: number }[]>();

    for (const test of file.tests) {
      const prefix = clusterPrefixOf(test.name);

      if (prefix === "") {
        continue;
      }

      const list = byPrefix.get(prefix) ?? [];

      list.push({ name: test.name, line: test.line });
      byPrefix.set(prefix, list);
    }

    for (const [prefix, clusterTests] of byPrefix) {
      if (clusterTests.length >= 3) {
        mergeClusters.push({ file: file.path, prefix, tests: clusterTests });
      }
    }
  }

  const sortedClusters = mergeClusters.toSorted(
    (a, b) => a.file.localeCompare(b.file) || a.prefix.localeCompare(b.prefix)
  );

  const budgetOverruns: BudgetOverrun[] = files
    .flatMap(({ path: entryPath, durationMs }) =>
      durationMs > fileBudgetMs(entryPath)
        ? [{ path: entryPath, durationMs }]
        : []
    )
    .toSorted(
      (a, b) => b.durationMs - a.durationMs || a.path.localeCompare(b.path)
    );

  const denseFiles: DenseFile[] = files
    .flatMap(({ path: entryPath, tests }) =>
      tests.length > DENSE_FILE_TEST_THRESHOLD
        ? [{ path: entryPath, testCount: tests.length }]
        : []
    )
    .toSorted(
      (a, b) => b.testCount - a.testCount || a.path.localeCompare(b.path)
    );

  const slowestTests: SlowTest[] = files
    .flatMap((file) => file.tests.map((test) => ({ file: file.path, ...test })))
    .filter((test) => test.durationMs >= SLOW_TEST_MS)
    .toSorted(
      (a, b) =>
        b.durationMs - a.durationMs ||
        a.file.localeCompare(b.file) ||
        a.line - b.line
    )
    .slice(0, SLOW_TEST_LIMIT);

  return {
    duplicateTitles,
    sharedImports,
    mergeClusters: sortedClusters,
    budgetOverruns,
    denseFiles,
    slowestTests,
  };
};

const IMPORT_RE =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"](?<specifier>[^'"]+)['"]/gu;

/** Extracts production modules a test imports: relative specifiers resolving outside `tests/`. */
const productionImports = (file: string, text: string) => {
  const found = new Set<string>();

  for (const match of text.matchAll(IMPORT_RE)) {
    const specifier = match.groups?.["specifier"] ?? "";

    if (!specifier.startsWith(".")) {
      continue;
    }

    const resolved = path.posix.normalize(
      path.posix.join(path.posix.dirname(toPosixPath(file)), specifier)
    );

    if (!resolved.startsWith("tests/") && !resolved.startsWith("../")) {
      found.add(resolved);
    }
  }

  return [...found].toSorted();
};

interface MeasuredRun {
  results: TestResult[];
  /** Per file, whether each line ran in any suite. */
  coverage: Map<string, Map<number, boolean>>;
  durationMs: number;
}

/** What the inventory reads of a `TestEvent`. */
export type RunEvent =
  | {
      type: "test:coverage";
      data: {
        summary: {
          files: readonly {
            path: string;
            lines: readonly { line: number; count: number }[];
          }[];
        };
      };
    }
  | {
      type: "test:summary";
      data: { file?: string | undefined; duration_ms: number };
    }
  | {
      type: Exclude<TestEvent["type"], "test:coverage" | "test:summary">;
      data?: EventData | undefined;
    };

/** Reads the events of every suite run. */
export const readRun = async (
  events: AsyncIterable<RunEvent>
): Promise<MeasuredRun> => {
  const run: MeasuredRun = {
    results: [],
    coverage: new Map(),
    durationMs: 0,
  };

  for await (const event of events) {
    if (event.type === "test:coverage") {
      for (const file of event.data.summary.files) {
        const lines = run.coverage.get(file.path) ?? new Map<number, boolean>();

        for (const { line, count } of file.lines) {
          lines.set(line, count > 0 || lines.get(line) === true);
        }

        run.coverage.set(file.path, lines);
      }
    } else if (event.type === "test:summary") {
      // NOTE: a summary that names a file covers that file alone.
      run.durationMs +=
        event.data.file === undefined ? event.data.duration_ms : 0;
    } else {
      const result = testResultOf(event);

      if (result !== null) {
        run.results.push(result);
      }
    }
  }

  return run;
};

export const buildInventory = (
  root: string,
  testPaths: readonly string[],
  { results, coverage, durationMs }: MeasuredRun
): Inventory => {
  const rel = (file: string) => toPosixPath(path.relative(root, file));
  const durations = fileDurations(results);
  const byFile = Map.groupBy(results, ({ file }) => file);

  const files: FileEntry[] = testPaths.toSorted().map((file) => {
    const text = fs.readFileSync(file, "utf-8");

    return {
      path: rel(file),
      tests: (byFile.get(file) ?? []).flatMap((result) =>
        result.suite
          ? []
          : [
              {
                name: result.name,
                durationMs: result.durationMs,
                line: result.line,
              },
            ]
      ),
      durationMs: durations.get(file) ?? 0,
      lines: text.split("\n").length,
      imports: productionImports(rel(file), text),
    };
  });

  return {
    totals: {
      files: files.length,
      tests: files.reduce((sum, file) => sum + file.tests.length, 0),
      durationMs,
    },
    files,
    coverage: Object.fromEntries(
      [...coverage].map(([file, lines]) => [
        rel(file),
        {
          covered: [...lines.values()].filter(Boolean).length,
          total: lines.size,
        },
      ])
    ),
    candidates: findCandidates(files),
    failures: results.flatMap(({ outcome, file, name, line }) =>
      outcome === "failed"
        ? [{ file: file === undefined ? "" : rel(file), name, line }]
        : []
    ),
  };
};

const signed = (value: number) => (value > 0 ? `+${value}` : String(value));

const cell = (before: number, after: number) =>
  `${before} → ${after} (${signed(after - before)})`;

const failureKey = (failure: Failure) => `${failure.file}\u0000${failure.name}`;

const formatFailure = (failure: Failure) =>
  `- ${failure.file ? `${failure.file}:${failure.line}` : "(run)"} ${failure.name}`;

/** Formats measured before/after inventory totals, file changes, failures, and informational coverage changes. */
export const formatDelta = (before: Inventory, after: Inventory) => {
  const lines = [
    "| Scope | Files | Tests | Duration (ms) |",
    "| --- | --- | --- | --- |",
    `| total (wall-clock) | ${cell(before.totals.files, after.totals.files)} | ${cell(before.totals.tests, after.totals.tests)} | ${cell(Math.round(before.totals.durationMs), Math.round(after.totals.durationMs))} |`,
  ];

  const beforeFiles = new Map(before.files.map((file) => [file.path, file]));
  const afterFiles = new Map(after.files.map((file) => [file.path, file]));

  const allPaths = [
    ...new Set([...beforeFiles.keys(), ...afterFiles.keys()]),
  ].toSorted();

  const fileChanges: string[] = [];

  for (const filePath of allPaths) {
    const prev = beforeFiles.get(filePath);
    const next = afterFiles.get(filePath);

    if (prev !== undefined && next === undefined) {
      fileChanges.push(
        `- ${filePath}: ${prev.tests.length} → 0 tests (-${prev.tests.length}), ${Math.round(prev.durationMs)} → 0 ms (-${Math.round(prev.durationMs)})`
      );
    } else if (prev === undefined && next !== undefined) {
      fileChanges.push(
        `+ ${filePath}: 0 → ${next.tests.length} tests (+${next.tests.length}), 0 → ${Math.round(next.durationMs)} ms (+${Math.round(next.durationMs)})`
      );
    } else if (prev !== undefined && next !== undefined) {
      const prevMs = Math.round(prev.durationMs);
      const nextMs = Math.round(next.durationMs);

      if (
        prev.tests.length !== next.tests.length ||
        prev.lines !== next.lines ||
        prevMs !== nextMs
      ) {
        fileChanges.push(
          `~ ${filePath}: tests ${cell(prev.tests.length, next.tests.length)}, lines ${cell(prev.lines, next.lines)}, duration ${cell(prevMs, nextMs)} ms`
        );
      }
    }
  }

  lines.push(
    "",
    "## File changes",
    ...(fileChanges.length > 0 ? fileChanges : ["None."])
  );

  const beforeFailKeys = new Set(before.failures.map(failureKey));
  const afterFailKeys = new Set(after.failures.map(failureKey));

  const newRegressions = after.failures.filter(
    (failure) => !beforeFailKeys.has(failureKey(failure))
  );

  const resolved = before.failures.filter(
    (failure) => !afterFailKeys.has(failureKey(failure))
  );

  const persisting = after.failures.filter((failure) =>
    beforeFailKeys.has(failureKey(failure))
  );

  lines.push(
    "",
    "## Failures",
    `Baseline failures (${before.failures.length}):`,
    ...(before.failures.length > 0
      ? before.failures.map(formatFailure)
      : ["None."]),
    `After failures (${after.failures.length}):`,
    ...(after.failures.length > 0
      ? after.failures.map(formatFailure)
      : ["None."]),
    `New regressions (${newRegressions.length}):`,
    ...(newRegressions.length > 0
      ? newRegressions.map(formatFailure)
      : ["None."]),
    `Resolved baseline failures (${resolved.length}):`,
    ...(resolved.length > 0 ? resolved.map(formatFailure) : ["None."]),
    `Persisting baseline failures (${persisting.length}):`,
    ...(persisting.length > 0 ? persisting.map(formatFailure) : ["None."])
  );

  const covPaths = [
    ...new Set([
      ...Object.keys(before.coverage),
      ...Object.keys(after.coverage),
    ]),
  ].toSorted();

  if (covPaths.length > 0) {
    const covChanges = covPaths.flatMap((filePath) => {
      const prev = before.coverage[filePath]?.covered ?? 0;
      const next = after.coverage[filePath]?.covered ?? 0;

      return prev === next
        ? []
        : [`- ${filePath}: ${prev} → ${next} (${signed(next - prev)})`];
    });

    lines.push(
      "",
      "## Coverage (informational)",
      ...(covChanges.length > 0 ? covChanges : ["Unchanged."])
    );
  }

  return `${lines.join("\n")}\n`;
};

const isInventory = (value: unknown): value is Inventory =>
  isRecord(value) &&
  isRecord(value["totals"]) &&
  isRecord(value["coverage"]) &&
  Array.isArray(value["files"]) &&
  Array.isArray(value["failures"]);

const USAGE =
  "usage: node <skill>/scripts/inventory.ts --out <dir> [--coverage] [--paths <dir,...>] [--compare <before-inventory.json>]";

const main = async (argv: string[]) => {
  let values: {
    out?: string | undefined;
    coverage?: boolean | undefined;
    paths?: string | undefined;
    compare?: string | undefined;
  };

  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        out: { type: "string" },
        coverage: { type: "boolean" },
        paths: { type: "string" },
        compare: { type: "string" },
      },
      strict: true,
    }));
  } catch (error) {
    process.stderr.write(`${errorMessage(error)}\n${USAGE}\n`);

    return 1;
  }

  if (values.out === undefined || values.out === "") {
    process.stderr.write(`missing --out\n${USAGE}\n`);

    return 1;
  }

  let beforeInventory: Inventory | undefined;

  if (values.compare !== undefined && values.compare !== "") {
    try {
      const saved: unknown = JSON.parse(
        fs.readFileSync(path.resolve(values.compare), "utf-8")
      );

      if (!isInventory(saved)) {
        throw new Error("not an inventory.json");
      }

      beforeInventory = saved;
    } catch (error) {
      process.stderr.write(
        `unreadable --compare ${values.compare}: ${errorMessage(error)}\n`
      );

      return 1;
    }
  }

  const selectedPaths =
    values.paths === undefined || values.paths === ""
      ? undefined
      : values.paths
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean);

  const files = testFiles(selectedPaths);

  if (files.length === 0) {
    process.stderr.write("no test files found\n");

    return 1;
  }

  const out = path.resolve(values.out);

  const run = await readRun(measuredEvents(files, values.coverage === true));
  const inventory = buildInventory(process.cwd(), files, run);

  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(
    path.join(out, "inventory.json"),
    `${JSON.stringify(inventory, null, 2)}\n`
  );

  process.stdout.write(
    `inventory: ${inventory.totals.files} files, ${inventory.totals.tests} tests, ${inventory.failures.length} failures, ` +
      `${Object.keys(inventory.coverage).length} covered files -> ${toPosixPath(path.relative(process.cwd(), out)) || "."}\n`
  );

  if (beforeInventory !== undefined) {
    const delta = formatDelta(beforeInventory, inventory);
    const deltaPath = path.join(out, "delta.md");

    fs.writeFileSync(deltaPath, delta);
    process.stdout.write(
      `delta: files ${cell(beforeInventory.totals.files, inventory.totals.files)}, ` +
        `tests ${cell(beforeInventory.totals.tests, inventory.totals.tests)}, ` +
        `duration ${cell(Math.round(beforeInventory.totals.durationMs), Math.round(inventory.totals.durationMs))} ms, ` +
        `failures ${cell(beforeInventory.failures.length, inventory.failures.length)} -> ${toPosixPath(path.relative(process.cwd(), deltaPath))}\n`
    );
  }

  return 0;
};

if (isEntry(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
