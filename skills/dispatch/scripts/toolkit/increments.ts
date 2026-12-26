import fs from "node:fs";
import path from "node:path";

import type { PhasePolicy } from "../lib/config-types.ts";
import { ToolError } from "../lib/tool-error.ts";
import type { RefusalReason } from "../lib/tool-error.ts";
import { incompatibleIncrements, parseDesign } from "./domain/design.ts";
import type { DesignIncrement, ParsedDesign } from "./domain/types.ts";
import { confirmGate, designApprovalCurrent } from "./gates.ts";
import { currentSnapshot } from "./ledger.ts";
import { binding, rowsOf } from "./records.ts";
import type { Fold } from "./records.ts";

export type IncrementState =
  | "completed"
  | "blocked"
  | "missing"
  | "seeded"
  | "launched"
  | "ready"
  | "waiting";

const isDirectory = (dir: string) => {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
};

const latestIncrement = (fold: Fold, id: string) =>
  rowsOf(fold, "increment").findLast((row) => row.data.increment === id);

/** `missing` is a `seeded` or `launched` record whose folder is gone. */
const incrementStates = (
  design: ParsedDesign,
  fold: Fold,
  repositoryRoot: string
) => {
  const recorded = new Map(
    design.increments.map(({ id }) => [id, latestIncrement(fold, id)?.data])
  );

  return new Map(
    design.increments.map(({ id, prerequisites }): [string, IncrementState] => {
      const latest = recorded.get(id);

      if (latest === undefined) {
        return [
          id,
          prerequisites.every(
            (prereq) => recorded.get(prereq)?.phase === "completed"
          )
            ? "ready"
            : "waiting",
        ];
      }

      const { phase, sessionDir } = latest;

      return [
        id,
        phase === "completed" ||
        phase === "blocked" ||
        isDirectory(path.resolve(repositoryRoot, sessionDir))
          ? phase
          : "missing",
      ];
    })
  );
};

export const designGates = (
  fold: Fold,
  repositoryRoot: string,
  planReview: PhasePolicy | undefined
) => {
  const bound = binding(fold);
  const { hashes, bytes } = currentSnapshot(repositoryRoot, bound);

  return {
    bound,
    hashes,
    /** Null when the design is unbound or unreadable. */
    parsed: typeof bytes.design === "string" ? parseDesign(bytes.design) : null,
    confirmed: confirmGate(fold, hashes.spec).allowed,
    approved: designApprovalCurrent(
      fold,
      hashes.spec,
      hashes.design,
      planReview
    ),
  };
};

export const incrementBoard = (
  design: ParsedDesign,
  fold: Fold,
  repositoryRoot: string
) => {
  const states = incrementStates(design, fold, repositoryRoot);
  const stateOf = (id: string) => states.get(id) ?? "waiting";

  const inState = (...wanted: IncrementState[]) =>
    design.increments
      .map(({ id }) => id)
      .filter((id) => wanted.includes(stateOf(id)));

  const clashes = (id: string, admitted: readonly string[] = []) =>
    incompatibleIncrements(design, id, [
      ...inState("seeded", "launched"),
      ...admitted,
    ]);

  return {
    stateOf,
    inState,
    clashes,
  };
};

/** The one gate order of every action that works on an increment of the approved design. */
export const admitIncrement = <T>(
  {
    fold,
    repositoryRoot,
    gates: { parsed, approved },
  }: {
    fold: Fold;
    repositoryRoot: string;
    gates: ReturnType<typeof designGates>;
  },
  id: string,
  refusal: {
    unapproved: string;
    unknown: { reason: RefusalReason; design: string };
  },
  /** The action's own conditions, which refuse before the clash check. */
  own: (row: DesignIncrement, board: ReturnType<typeof incrementBoard>) => T
) => {
  if (!approved) {
    throw new ToolError("design-approval-pending", refusal.unapproved);
  }

  const design = parsed?.ok === true ? parsed.design : undefined;
  const row = design?.increments.find((item) => item.id === id);

  if (design === undefined || row === undefined) {
    throw new ToolError(
      refusal.unknown.reason,
      `${id} is not an increment of ${refusal.unknown.design}`
    );
  }

  const board = incrementBoard(design, fold, repositoryRoot);
  const admitted = own(row, board);
  const beside = board.clashes(id);

  if (beside.length > 0) {
    throw new ToolError(
      "increment-unsafe",
      `${id} is unsafe beside ${beside.join(", ")}; rerun status show --resume after they complete or block`
    );
  }

  return { row, board, own: admitted };
};
