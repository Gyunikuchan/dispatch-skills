import { toPosixPath } from "../lib/fs-ext.ts";
import { isTestPath, TEST_SUPPORT_PATH } from "./domain/plan-paths.ts";
import { skipsToolEvidence } from "./domain/types.ts";
import type { PlanCriterion, PlanTask } from "./domain/types.ts";

const normalizePath = (value: string) =>
  toPosixPath(value).replace(/^\.\//u, "").replace(/\/+$/u, "");

const matchesDeclared = (diffPath: string, declared: readonly string[]) => {
  const target = normalizePath(diffPath);

  return declared.some((entry) => {
    const base = normalizePath(entry);

    return !!base && (target === base || target.startsWith(`${base}/`));
  });
};

const DOC_PATH = /\.(?:md|mdx|txt|rst|adoc)$/iu;

/** The path sets that the late-fix rules read, derived once from the plan. `testPaths` holds the declared `Test paths:`, to which the standard test and test-support patterns add; `pinned` also holds the files of each task that owns a `check` criterion, because tests run against them; `declared` holds every task file. */
export interface LateFixScope {
  testPaths: readonly string[];
  pinned: readonly string[];
  declared: readonly string[];
}

export const lateFixScope = (plan: {
  criteria: readonly Pick<PlanCriterion, "id" | "evidence">[];
  tasks: readonly Pick<PlanTask, "criteria" | "paths">[];
  testPaths?: readonly string[];
}): LateFixScope => {
  const testPaths = plan.testPaths ?? [];

  const checked = new Set(
    plan.criteria
      .filter((criterion) => !skipsToolEvidence(criterion.evidence))
      .map(({ id }) => id)
  );

  return {
    testPaths,
    pinned: [
      ...testPaths,
      ...plan.tasks
        .filter((task) => task.criteria.some((id) => checked.has(id)))
        .flatMap((task) => task.paths),
    ],
    declared: [...testPaths, ...plan.tasks.flatMap((task) => task.paths)],
  };
};

/** True for a standard test or test-support path or a declared `Test paths:` entry: what a test run observes. */
const isTestOwned = (file: string, scope: LateFixScope) => {
  const target = normalizePath(file);

  return (
    isTestPath(target) ||
    TEST_SUPPORT_PATH.test(target) ||
    matchesDeclared(target, scope.testPaths)
  );
};

/** The changed test, test-support and `Test paths:` files, which a verifier brief names for a late fix. */
export const testTouchedPaths = (
  paths: readonly string[],
  scope: LateFixScope
) => paths.filter((file) => isTestOwned(file, scope));

/** Changed paths of a late fix that need a re-check: all but declared docs that no test pins (a pinned doc is contract), so undeclared markdown never counts as an exempt doc. */
export const requiredLateFixPaths = (
  files: readonly string[],
  scope: LateFixScope
) =>
  files.filter(
    (file) =>
      !DOC_PATH.test(normalizePath(file)) ||
      isTestOwned(file, scope) ||
      matchesDeclared(file, scope.pinned) ||
      !matchesDeclared(file, scope.declared)
  );
