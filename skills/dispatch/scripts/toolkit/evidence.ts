import { inspectionSubject } from "./domain/ids.ts";
import { isTestPath, TEST_SUPPORT_PATH } from "./domain/plan-lint.ts";
import { toPosixPath } from "./domain/relative-path.ts";
import { skipsToolEvidence } from "./domain/types.ts";
import type { PlanCriterion } from "./domain/types.ts";
import { gitPaths, readOnlyEnv } from "./git.ts";
import type { GitDeps } from "./git.ts";
import { lateFixes, openingSeq } from "./integration-state.ts";
import { stringList, stringMap, textValue } from "./narrow.ts";
import type { Check } from "./plan-view.ts";
import { isPhase } from "./records.ts";
import type { Fold } from "./records.ts";

/** Criteria whose tests a cleanup commit removed keep their evidence at their recorded tree. */
interface CleanupBinding {
  from: string;
  fromTree: string;
  removed: string[];
  trees: Record<string, string>;
}

type CleanupEvidenceResult =
  | { ok: true; trees: Record<string, string> }
  | { ok: false; stale: string[] };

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

export interface CriterionStatus {
  criterion: string;
  state: (typeof CRITERION_STATES)[number];
  seq?: number;
  quote?: string;
  evidence?: string;
  reason?: string;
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

export const strictEvidence = (fold: Fold, check: Check) => {
  if (skipsCheckEvidence(check)) {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the review-class and row branches.
    return undefined;
  }

  const row = fold.records.findLast(
    (r) =>
      r.kind === "evidence" &&
      r.data["criterion"] === check.criterion &&
      r.data["commandDigest"] === check.commandDigest
  );

  return row &&
    row.data["exit"] === 0 &&
    row.data["clean"] === true &&
    row.data["before"] === row.data["after"] &&
    typeof row.data["tree"] === "string" &&
    row.data["tree"]
    ? row
    : undefined;
};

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

/** Changed paths that a cleanup worker may edit or a test run observes: test paths, test-support paths and every declared `Tests:` path. A diff with none of them has no test to clean. */
export const testTouchedPaths = (
  paths: readonly string[],
  criteria: readonly Pick<PlanCriterion, "tests">[]
) => {
  const declaredTests = criteria.flatMap((criterion) => criterion.tests);

  return paths.filter((file) => {
    const target = normalizePath(file);

    return (
      isTestPath(target) ||
      TEST_SUPPORT_PATH.test(target) ||
      matchesDeclared(target, declaredTests)
    );
  });
};

/** Changed paths that need test cleanup: all but docs that no test or automated criterion pins (a pinned doc is contract). */
export const cleanupRequiredPaths = (
  paths: readonly string[],
  criteria: readonly Pick<PlanCriterion, "changes" | "tests" | "evidence">[]
) => {
  const pinned = criteria.flatMap((criterion) => [
    ...criterion.tests,
    ...(skipsToolEvidence(criterion.evidence) ? [] : criterion.changes),
  ]);

  return paths.filter((file) => {
    const target = normalizePath(file);

    return (
      !DOC_PATH.test(target) ||
      isTestPath(target) ||
      TEST_SUPPORT_PATH.test(target) ||
      matchesDeclared(target, pinned)
    );
  });
};

/** Splits changed paths by declared `Changes:`/`Tests:` ownership: `unmatched` paths need every check; `ids` own the rest. */
export const affectedCriteria = (
  paths: readonly string[],
  criteria: readonly Pick<PlanCriterion, "id" | "changes" | "tests">[]
) => {
  const declared = (criterion: (typeof criteria)[number]) => [
    ...criterion.changes,
    ...criterion.tests,
  ];

  const everything = criteria.flatMap(declared);

  return {
    unmatched: paths.filter((file) => !matchesDeclared(file, everything)),
    ids: criteria.flatMap((criterion) =>
      paths.some((file) => matchesDeclared(file, declared(criterion)))
        ? [criterion.id]
        : []
    ),
  };
};

/** Changed paths of a late fix that need a re-check: the cleanup-required paths plus every path no criterion declares, so undeclared markdown never counts as an exempt doc. */
const requiredLateFixPaths = (
  files: readonly string[],
  plan: {
    criteria: readonly Pick<
      PlanCriterion,
      "id" | "changes" | "tests" | "evidence"
    >[];
  }
) => {
  const required = new Set([
    ...cleanupRequiredPaths(files, plan.criteria),
    ...affectedCriteria(files, plan.criteria).unmatched,
  ]);

  return files.filter((file) => required.has(file));
};

/** The unaddressed late-fix commits whose changed paths include a required path, each with those paths. */
export const unaddressedRequiredFixes = async (
  deps: GitDeps,
  cwd: string,
  fold: Fold,
  plan: Parameters<typeof requiredLateFixPaths>[1]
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
    const paths = requiredLateFixPaths(changed[index] ?? [], plan);

    return paths.length ? [{ commit, paths }] : [];
  });
};

/** Cleanup evidence rule: latest clean passing evidence per criterion, with no declared-own or undeclared path changes since that tree. */
export const cleanupEvidence = (
  fold: Fold,
  checks: readonly Check[],
  criteria: readonly Pick<PlanCriterion, "id" | "changes" | "tests">[],
  removed: readonly string[],
  fromTree: string,
  diffs: ReadonlyMap<string, readonly string[]>
): CleanupEvidenceResult => {
  const checkById = new Map(checks.map((check) => [check.criterion, check]));

  const criterionById = new Map(
    criteria.map((criterion) => [criterion.id, criterion])
  );

  const allDeclared = criteria.flatMap((criterion) => [
    ...criterion.changes,
    ...criterion.tests,
  ]);

  const trees: Record<string, string> = {};
  const stale: string[] = [];

  for (const id of removed) {
    const criterion = criterionById.get(id);
    const check = checkById.get(id);
    const record = criterion && check ? strictEvidence(fold, check) : undefined;

    if (!criterion || !record) {
      stale.push(id);
      continue;
    }

    // oxlint-disable-next-line typescript/no-base-to-string -- record data fields are schema-validated scalars; stringification renders their scalar text.
    const tree = String(record.data["tree"]);

    if (tree === fromTree) {
      trees[id] = tree;
      continue;
    }

    const changed = diffs.get(tree);

    if (!changed) {
      stale.push(id);
      continue;
    }

    const own = [...criterion.changes, ...criterion.tests];

    if (
      changed.some(
        (file) =>
          matchesDeclared(file, own) || !matchesDeclared(file, allDeclared)
      )
    ) {
      stale.push(id);
      continue;
    }

    trees[id] = tree;
  }

  return stale.length ? { ok: false, stale } : { ok: true, trees };
};

/** The strict evidence row of `check` that is eligible on `current`: a clean tree, and a pass whose tree equals it. */
export const eligibleEvidence = (
  fold: Fold,
  check: Check,
  current: CurrentTree
) => {
  if (skipsCheckEvidence(check)) {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the review-class and row branches.
    return undefined;
  }

  if (current.testedTree !== current.headTree) {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the untested and row branches.
    return undefined;
  }

  const row = strictEvidence(fold, check);

  return row && row.data["tree"] === current.headTree ? row : undefined;
};

export const eligibility = (
  fold: Fold,
  checks: readonly Check[],
  current: CurrentTree
) =>
  checks.map((check) => ({
    criterion: check.criterion,
    state: eligibleEvidence(fold, check, current)
      ? ("verified" as const)
      : ("missing" as const),
  }));

/** The cleanup records of the current opening, oldest first; a record of an earlier opening binds nothing. */
const openingCleanups = (fold: Fold) => {
  const opening = openingSeq(fold);

  return fold.records.filter(
    (row) => row.seq > opening && isPhase(row, "integrate", "test-cleanup")
  );
};

export const latestCleanup = (fold: Fold) => openingCleanups(fold).at(-1);

/** The binding of every cleanup after the opening: `from` and `fromTree` of the latest, `removed` as the union and each criterion's tree from the latest record that names it. */
export const cleanupBinding = (fold: Fold) => {
  const records = openingCleanups(fold);
  const latest = records.at(-1);

  return latest
    ? {
        from: textValue(latest.data["from"]),
        fromTree: textValue(latest.data["fromTree"]),
        removed: [
          ...new Set(
            records.flatMap((record) => stringList(record.data["removed"]))
          ),
        ],
        trees: Object.fromEntries(
          records.flatMap((record) =>
            Object.entries(stringMap(record.data["trees"] ?? {}))
          )
        ),
      }
    : null;
};

const boundEvidence = (
  fold: Fold,
  check: Check,
  current: CurrentTree | null,
  cleanup: CleanupBinding | null | undefined
) => {
  const row = current ? eligibleEvidence(fold, check, current) : undefined;

  if (row || cleanup?.removed.includes(check.criterion) !== true) {
    return row;
  }

  const tree = Object.hasOwn(cleanup.trees, check.criterion)
    ? cleanup.trees[check.criterion]
    : undefined;

  if (tree === undefined || tree === "") {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the missing-tree and evidence branches.
    return undefined;
  }

  return eligibleEvidence(fold, check, { headTree: tree, testedTree: tree });
};

export const verifiedStage = (
  fold: Fold,
  checks: readonly Check[],
  current: CurrentTree,
  cleanup?: CleanupBinding | null
) =>
  checks
    .filter((check) => !skipsCheckEvidence(check))
    .every((check) => !!boundEvidence(fold, check, current, cleanup));

/** The orchestrator ruling that binds an `inspect` criterion on the clean current tree, as tool evidence does: the latest `met` ruling on that tree, since a later ruling on another tree must not hide it; the latest `met` ruling otherwise, for the `re-inspect` reason. */
export const inspectionRuling = (
  fold: Fold,
  check: Check,
  current: CurrentTree | null
) => {
  if (check.evidenceClass !== "inspect") {
    return null;
  }

  const met = (record: Fold["records"][number]) =>
    record.kind === "ruling" &&
    record.data["subject"] === inspectionSubject(check.criterion) &&
    record.data["ruling"] === "met";

  const tree =
    current?.testedTree === current?.headTree ? current?.headTree : undefined;

  const bound = fold.records.findLast(
    (record) =>
      tree !== undefined && met(record) && record.data["tree"] === tree
  );

  const ruling = bound ?? fold.records.findLast(met);

  return ruling === undefined ? null : { ruling, bound: bound !== undefined };
};

export const criterionStatuses = (
  fold: Fold,
  checks: readonly Check[],
  current: CurrentTree | null,
  cleanup?: CleanupBinding | null,
  preserved?: ReadonlySet<string>
): CriterionStatus[] =>
  checks.map((check) => {
    const evidence = boundEvidence(fold, check, current, cleanup);

    if (evidence) {
      return {
        criterion: check.criterion,
        state: "verified",
        ...(cleanup?.removed.includes(check.criterion) === true && {
          reason: `verified at ${
            cleanup.trees[check.criterion]
          }; tests removed in cleanup`,
        }),
        ...(typeof evidence.data["path"] === "string" && {
          evidence: evidence.data["path"],
        }),
      };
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
        ...(typeof inspection.ruling.data["rationale"] === "string" && {
          evidence: inspection.ruling.data["rationale"],
        }),
      };
    }

    const manual = fold.records.findLast(
      (record) =>
        record.kind === "manual-complete" &&
        record.data["criterion"] === check.criterion
    );

    if (manual) {
      return {
        criterion: check.criterion,
        state: "manual",
        seq: manual.seq,
        ...(typeof manual.quote === "string" && { quote: manual.quote }),
        ...(typeof manual.data["evidence"] === "string" && {
          evidence: manual.data["evidence"],
        }),
      };
    }

    const waiver = fold.records.findLast(
      (record) =>
        record.kind === "waiver" && record.data["criterion"] === check.criterion
    );

    if (waiver) {
      return {
        criterion: check.criterion,
        state: "waived",
        seq: waiver.seq,
        ...(typeof waiver.quote === "string" && { quote: waiver.quote }),
        ...(typeof waiver.data["reason"] === "string" && {
          reason: waiver.data["reason"],
        }),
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
