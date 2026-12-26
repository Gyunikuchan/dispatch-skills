import { randomUUID } from "node:crypto";

import { statePath } from "../lib/session-paths.ts";
import { inspectionSubject } from "./domain/ids.ts";
import { skipsToolEvidence } from "./domain/types.ts";
import type { CriterionStatus, WaivedCommand } from "./domain/types.ts";
import { gitOk, treeOf, withTempIndex } from "./git.ts";
import type { GitDeps } from "./git.ts";
import type { Check } from "./plan-view.ts";
import { movesTree, rowsOf } from "./records.ts";
import type { Fold, LedgerRecord } from "./records.ts";

// SECTION: Current tree

export interface CurrentTree {
  headTree: string;
  testedTree: string;
}

/** Includes every uncommitted and untracked change. */
export const testedTree = async (
  deps: GitDeps,
  session: string,
  cwd: string
) => {
  const index = statePath(session, "tmp", `${randomUUID()}.index`);

  return await withTempIndex(index, async (env) => {
    await gitOk(deps, cwd, ["read-tree", "HEAD"], env);
    await gitOk(deps, cwd, ["add", "-A"], env);

    return await gitOk(deps, cwd, ["write-tree"], env);
  });
};

export const currentTree = async (
  deps: GitDeps,
  session: string,
  cwd: string
): Promise<CurrentTree> => ({
  headTree: await treeOf(deps, cwd),
  testedTree: await testedTree(deps, session, cwd),
});

export const isCleanTree = (current: CurrentTree) =>
  current.testedTree === current.headTree;

// SECTION: Criterion states

export const isProved = ({ state }: Pick<CriterionStatus, "state">) =>
  state === "verified" || state === "inspected";

export const skipsCheckEvidence = (check: Pick<Check, "evidenceClass">) =>
  check.evidenceClass !== "contract" && skipsToolEvidence(check.evidenceClass);

interface OwedProof {
  /** The subjects that the orchestrator rules on. */
  inspections: string[];
  /** The criteria that the user decides. */
  reviews: string[];
  /** The criteria that a plan command proves. */
  checks: string[];
}

const proofOf = (check: Check): keyof OwedProof => {
  switch (check.evidenceClass) {
    case "inspect": {
      return "inspections";
    }

    case "review": {
      return "reviews";
    }

    case "check":
    case "contract":
    case null: {
      return "checks";
    }

    default: {
      return check.evidenceClass satisfies never;
    }
  }
};

export const owedProof = (
  all: readonly Check[],
  missing: readonly string[]
) => {
  const owed: OwedProof = { inspections: [], reviews: [], checks: [] };

  for (const check of all) {
    if (missing.includes(check.criterion)) {
      const proof = proofOf(check);

      owed[proof].push(
        proof === "inspections"
          ? inspectionSubject(check.criterion)
          : check.criterion
      );
    }
  }

  return owed;
};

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

/** A waiver binds no tree, and a changed command text is another command. */
const commandWaiver = (fold: Fold, command: string) =>
  rowsOf(fold, "waiver").findLast(({ data }) => data.command === command);

export const eligibleEvidence = (
  fold: Fold,
  command: string,
  current: CurrentTree
) => {
  if (!isCleanTree(current)) {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the untested and row branches.
    return undefined;
  }

  const row = strictEvidence(fold, command);

  return row?.data.tree === current.headTree ? row : undefined;
};

/** A pass outranks a waiver, and a null `current` (no readable checkout) passes nothing. */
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

/** A waived command is excused, never verified. */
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

/** A later ruling on another tree must not hide the ruling on this one. */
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

  const tree = current && isCleanTree(current) ? current.headTree : undefined;

  const bound = met.findLast(
    ({ data }) => tree !== undefined && data.tree === tree
  );

  const ruling = bound ?? met.at(-1);

  return ruling === undefined ? null : { ruling, bound: bound !== undefined };
};

/** Without a readable checkout, a record counts until an `integrate` step moves the tree that the user judged. */
const manualComplete = (
  fold: Fold,
  check: Check,
  current: CurrentTree | null
) =>
  rowsOf(fold, "manual-complete").findLast(
    (record) =>
      record.data.criterion === check.criterion &&
      (current
        ? isCleanTree(current) && record.data.tree === current.headTree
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
