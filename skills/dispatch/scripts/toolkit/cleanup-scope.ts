import { isTestPath, TEST_SUPPORT_PATH } from "./domain/plan-paths.ts";
import { toPosixPath } from "./domain/relative-path.ts";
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

/** True for a documentation path, whether or not a criterion pins it. */
export const isDocPath = (file: string) => DOC_PATH.test(normalizePath(file));

/** The path sets that cleanup and late-fix rules read, derived once from the plan. `testPaths` holds the declared `Test paths:`, to which the standard test and test-support patterns add; `pinned` also holds the files of each task that owns a `check` criterion, because tests run against them; `declared` holds every task file. */
export interface CleanupScope {
  testPaths: readonly string[];
  pinned: readonly string[];
  declared: readonly string[];
}

export const cleanupScope = (plan: {
  criteria: readonly Pick<PlanCriterion, "id" | "evidence">[];
  tasks: readonly Pick<PlanTask, "criteria" | "paths">[];
  testPaths?: readonly string[];
}): CleanupScope => {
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

/** True for a standard test or test-support path or a declared `Test paths:` entry: what a cleanup worker may edit, a test run observes and `--helper-cleanup` may delete. */
export const isCleanupOwned = (file: string, scope: CleanupScope) => {
  const target = normalizePath(file);

  return (
    isTestPath(target) ||
    TEST_SUPPORT_PATH.test(target) ||
    matchesDeclared(target, scope.testPaths)
  );
};

/** The changed paths a cleanup worker owns; a diff with none of them has no test to clean. */
export const testTouchedPaths = (
  paths: readonly string[],
  scope: CleanupScope
) => paths.filter((file) => isCleanupOwned(file, scope));

/** The dirty paths that no cleanup worker may leave behind, so a commit never stages them. */
export const nonCleanupPaths = (
  dirty: readonly string[],
  scope: CleanupScope
) => dirty.filter((file) => !isCleanupOwned(file, scope));

/** Changed paths that need test cleanup: all but docs that no test pins (a pinned doc is contract). */
export const cleanupRequiredPaths = (
  paths: readonly string[],
  scope: CleanupScope
) =>
  paths.filter(
    (file) =>
      !DOC_PATH.test(normalizePath(file)) ||
      isCleanupOwned(file, scope) ||
      matchesDeclared(file, scope.pinned)
  );

/** Changed paths of a late fix that need a re-check: the cleanup-required paths plus every path no task declares, so undeclared markdown never counts as an exempt doc. */
export const requiredLateFixPaths = (
  files: readonly string[],
  scope: CleanupScope
) => {
  const required = new Set(cleanupRequiredPaths(files, scope));

  return files.filter(
    (file) => required.has(file) || !matchesDeclared(file, scope.declared)
  );
};
