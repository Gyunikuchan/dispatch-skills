import { randomUUID } from "node:crypto";

import { statePath } from "../lib/session-paths.ts";
import { inspectionSubject } from "./domain/ids.ts";
import { skipsToolEvidence } from "./domain/types.ts";
import { gitOk, treeOf, withTempIndex } from "./git.ts";
import type { GitDeps } from "./git.ts";
import { openingRows } from "./integration-state.ts";
import type { Check } from "./plan-view.ts";
import { movesTree, rowsOf } from "./records.ts";
import type { Fold, LedgerRecord } from "./records.ts";

// SECTION: Current tree

/** The committed tree of a checkout and the tree that a check there runs on. */
export interface CurrentTree {
  headTree: string;
  testedTree: string;
}

/** The tree of `cwd` with every uncommitted and untracked change. */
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

export const CRITERION_STATES = [
  "verified",
  "inspected",
  "manual",
  "waived",
  "missing",
] as const;

/** Whether evidence proves the criterion, so that it needs neither a user decision nor more work. */
export const isProved = ({ state }: Pick<CriterionStatus, "state">) =>
  state === "verified" || state === "inspected";

/** A plan command that the user waived, with the decision that excuses it. */
interface WaivedCommand {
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

/** The strict evidence row of `command` that is eligible on `current`: a clean tree, and a pass whose tree equals it. */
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

  const tree = current && isCleanTree(current) ? current.headTree : undefined;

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
