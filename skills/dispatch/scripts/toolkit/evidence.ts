import { inspectionSubject } from "./domain/ids.ts";
import { isTestPath, TEST_SUPPORT_PATH } from "./domain/plan-paths.ts";
import { toPosixPath } from "./domain/relative-path.ts";
import { skipsToolEvidence } from "./domain/types.ts";
import type { PlanCriterion, PlanTask } from "./domain/types.ts";
import { gitPaths, readOnlyEnv } from "./git.ts";
import type { GitDeps } from "./git.ts";
import { lateFixes, openingRows } from "./integration-state.ts";
import type { Check } from "./plan-view.ts";
import { movesTree, rowsOf } from "./records.ts";
import type { Fold, LedgerRecord } from "./records.ts";

export interface CurrentTree {
  headTree: string;
  testedTree: string;
}

/** Every state a criterion status reports. */
export const CRITERION_STATES = [
  "verified",
  "inspected",
  "manual",
  "waived",
  "missing",
] as const;

/** A plan command that the user waived, with the decision that excuses it. */
export interface WaivedCommand {
  command: string;
  seq: number;
  quote?: string;
  reason?: string;
}

export interface CriterionStatus {
  criterion: string;
  state: (typeof CRITERION_STATES)[number];
  seq?: number;
  quote?: string;
  evidence?: string;
  reason?: string;
  /** The commands of a `waived` or `missing` contract or `check` row that rest on a waiver. */
  waived?: readonly WaivedCommand[];
  /** The commands of a `missing` contract or `check` row with neither a pass nor a waiver. */
  commands?: readonly string[];
}

/** True for a check row whose criterion never runs a tool command; the contract row always does. */
export const skipsCheckEvidence = (check: Pick<Check, "evidenceClass">) =>
  check.evidenceClass !== "contract" && skipsToolEvidence(check.evidenceClass);

/** The ruling subjects of the pending criteria that only an orchestrator inspection completes. */
export const inspectionSubjects = (
  all: readonly Check[],
  pending: readonly string[]
) =>
  all.flatMap((check) =>
    check.evidenceClass === "inspect" && pending.includes(check.criterion)
      ? [inspectionSubject(check.criterion)]
      : []
  );

/** The latest run of `command` when it proves a pass: exit 0, clean, tree unchanged. */
export const strictEvidence = (fold: Fold, command: string) => {
  const row = rowsOf(fold, "evidence").findLast(
    ({ data }) => data.command === command
  );

  return row?.data.exit === 0 &&
    row.data.clean &&
    row.data.before === row.data.after
    ? row
    : undefined;
};

/** The latest user waiver of exactly this plan command; it binds no tree, and a changed command text is another command. */
const commandWaiver = (fold: Fold, command: string) =>
  rowsOf(fold, "waiver").findLast(({ data }) => data.command === command);

const normalizePath = (value: string) =>
  toPosixPath(value).replace(/^\.\//u, "").replace(/\/+$/u, "");

export const matchesDeclared = (
  diffPath: string,
  declared: readonly string[]
) => {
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
const requiredLateFixPaths = (
  files: readonly string[],
  scope: CleanupScope
) => {
  const required = new Set(cleanupRequiredPaths(files, scope));

  return files.filter(
    (file) => required.has(file) || !matchesDeclared(file, scope.declared)
  );
};

/** The unaddressed late-fix commits whose changed paths include a required path, each with those paths. */
export const unaddressedRequiredFixes = async (
  deps: GitDeps,
  cwd: string,
  fold: Fold,
  scope: CleanupScope
) => {
  const pending = lateFixes(fold).fixes.filter(
    (fix) => fix.state === "unaddressed"
  );

  const changed = await Promise.all(
    pending.map(
      async ({ commit }) =>
        await gitPaths(
          deps,
          cwd,
          [
            "diff-tree",
            "--no-commit-id",
            "--name-only",
            "-r",
            "--no-renames",
            "-z",
            commit,
          ],
          readOnlyEnv()
        )
    )
  );

  return pending.flatMap(({ commit }, index) => {
    const paths = requiredLateFixPaths(changed[index] ?? [], scope);

    return paths.length ? [{ commit, paths }] : [];
  });
};

/** The strict evidence row of `command` that is eligible on `current`: a clean tree, and a pass whose tree equals it. */
export const eligibleEvidence = (
  fold: Fold,
  command: string,
  current: CurrentTree
) => {
  if (current.testedTree !== current.headTree) {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the untested and row branches.
    return undefined;
  }

  const row = strictEvidence(fold, command);

  return row?.data.tree === current.headTree ? row : undefined;
};

/** Splits `commands` into those that passed on `current`, those waived by name and those with neither; every consumer of check state reads this split. A pass outranks a waiver, and `null` (no readable checkout) passes nothing. */
export const commandStates = (
  fold: Fold,
  commands: readonly string[],
  current: CurrentTree | null
) => {
  const passed: { command: string; seq: number; path: string }[] = [];
  const waived: WaivedCommand[] = [];
  const missing: string[] = [];

  for (const command of commands) {
    const row = current && eligibleEvidence(fold, command, current);

    if (row) {
      passed.push({ command, seq: row.seq, path: row.data.path });
      continue;
    }

    const waiver = commandWaiver(fold, command);

    if (waiver) {
      waived.push({
        command,
        seq: waiver.seq,
        ...(waiver.quote !== undefined && { quote: waiver.quote }),
        reason: waiver.data.reason,
      });
    } else {
      missing.push(command);
    }
  }

  return { passed, waived, missing };
};

/** The latest cleanup record of the current opening; a record of an earlier opening binds nothing. */
export const latestCleanup = (fold: Fold) =>
  openingRows(fold, "test-cleanup").at(-1);

/** True when every command of every automated row has a pass on `current`; a waived command is excused, never verified. */
export const verifiedStage = (
  fold: Fold,
  checks: readonly Check[],
  current: CurrentTree
) =>
  checks.every(
    (check) =>
      skipsCheckEvidence(check) ||
      check.commands.every(
        (command) => !!eligibleEvidence(fold, command, current)
      )
  );

/** The orchestrator ruling that binds an `inspect` criterion on the clean current tree, as tool evidence does: the latest `met` ruling on that tree, since a later ruling on another tree must not hide it; the latest `met` ruling otherwise, for the `re-inspect` reason. */
export const inspectionRuling = (
  fold: Fold,
  check: Check,
  current: CurrentTree | null
) => {
  if (check.evidenceClass !== "inspect") {
    return null;
  }

  const met = rowsOf(fold, "ruling").filter(
    ({ data }) =>
      data.subject === inspectionSubject(check.criterion) &&
      data.ruling === "met"
  );

  const tree =
    current?.testedTree === current?.headTree ? current?.headTree : undefined;

  const bound = met.findLast(
    ({ data }) => tree !== undefined && data.tree === tree
  );

  const ruling = bound ?? met.at(-1);

  return ruling === undefined ? null : { ruling, bound: bound !== undefined };
};

/** The latest user `manual-complete` of `check` that counts for the tree the user judged. With a readable checkout, only a record stamped with the clean head tree; without one, a record that no later `integrate` step has moved the tree past. A record on another tree never hides one that binds. */
const manualComplete = (
  fold: Fold,
  check: Check,
  current: CurrentTree | null
) =>
  rowsOf(fold, "manual-complete").findLast(
    (record) =>
      record.data.criterion === check.criterion &&
      (current
        ? current.testedTree === current.headTree &&
          record.data.tree === current.headTree
        : !rowsOf(fold, "integrate").some(
            (row) => row.seq > record.seq && movesTree(row)
          ))
  );

const manualStatus = (
  check: Check,
  manual: LedgerRecord<"manual-complete">
): CriterionStatus => ({
  criterion: check.criterion,
  state: "manual",
  seq: manual.seq,
  ...(manual.quote !== undefined && { quote: manual.quote }),
  evidence: manual.data.evidence,
});

/** The status of an automated row (the `contract` row or a `check` criterion): verified when every command passed, waived when every one passed or is waived, and otherwise a bound `manual-complete` of a `check` criterion, else missing with the commands that lack both. */
const automatedStatus = (
  fold: Fold,
  check: Check,
  current: CurrentTree | null
): CriterionStatus => {
  const { passed, waived, missing } = commandStates(
    fold,
    check.commands,
    current
  );

  if (missing.length === 0) {
    const paths = passed.map(({ path }) => path);

    return waived.length > 0
      ? { criterion: check.criterion, state: "waived", waived }
      : {
          criterion: check.criterion,
          state: "verified",
          ...(paths.length > 0 && { evidence: paths.join(", ") }),
        };
  }

  const manual =
    check.evidenceClass === "contract"
      ? undefined
      : manualComplete(fold, check, current);

  return manual
    ? manualStatus(check, manual)
    : {
        criterion: check.criterion,
        state: "missing",
        commands: missing,
        ...(waived.length > 0 && { waived }),
      };
};

export const criterionStatuses = (
  fold: Fold,
  checks: readonly Check[],
  current: CurrentTree | null,
  preserved?: ReadonlySet<string>
): CriterionStatus[] =>
  checks.map((check) => {
    if (!skipsCheckEvidence(check)) {
      return automatedStatus(fold, check, current);
    }

    const inspection = inspectionRuling(fold, check, current);

    // A preserved criterion (see `preservedInspections`) stays inspected on its ruling from an earlier tree.
    if (
      inspection?.bound === true ||
      (inspection && preserved?.has(check.criterion) === true)
    ) {
      return {
        criterion: check.criterion,
        state: "inspected",
        seq: inspection.ruling.seq,
        evidence: inspection.ruling.data.rationale,
      };
    }

    const manual = manualComplete(fold, check, current);

    if (manual) {
      return manualStatus(check, manual);
    }

    // An `inspect` or `review` criterion reads waivers by criterion only; a plan command takes its own.
    const waiver = rowsOf(fold, "waiver").findLast(
      ({ data }) => data.criterion === check.criterion
    );

    if (waiver) {
      return {
        criterion: check.criterion,
        state: "waived",
        seq: waiver.seq,
        ...(waiver.quote !== undefined && { quote: waiver.quote }),
        reason: waiver.data.reason,
      };
    }

    return {
      criterion: check.criterion,
      state: "missing",
      ...(inspection && { reason: "re-inspect" }),
    };
  });

export const criterionStatusCounts = (
  statuses: readonly CriterionStatus[]
) => ({
  verified: statuses.filter((status) => status.state === "verified").length,
  inspected: statuses.filter((status) => status.state === "inspected").length,
  manual: statuses.filter((status) => status.state === "manual").length,
  waived: statuses.filter((status) => status.state === "waived").length,
  missing: statuses.filter((status) => status.state === "missing").length,
});
