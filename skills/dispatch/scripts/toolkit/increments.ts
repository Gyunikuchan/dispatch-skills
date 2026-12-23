// The increments of a design session: their recorded states and the gates that admit the next one.

import fs from "node:fs";
import path from "node:path";

import type { PhasePolicy } from "../lib/config-types.ts";
import { incompatibleIncrements, parseDesign } from "./domain/design.ts";
import type { ParsedDesign } from "./domain/types.ts";
import { confirmGate, designApprovalCurrent } from "./gates.ts";
import { currentSnapshot } from "./ledger.ts";
import { ToolError } from "./output.ts";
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

/** The latest `increment` record of `id`. */
const latestIncrement = (fold: Fold, id: string) =>
  rowsOf(fold, "increment").findLast((row) => row.data.increment === id);

/** Each increment's state from its latest `increment` record; `missing` is a `seeded` or `launched` record whose folder is gone. */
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

/** The bound files of a design session and the gates of its design; each caller refuses or routes in its own order. */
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

/** The recorded state of each increment, and which increments an active one keeps from starting. */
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

  /** The active increments, and those in `admitted`, that must not run beside `id`. */
  const clashes = (id: string, admitted: readonly string[] = []) =>
    incompatibleIncrements(design, id, [
      ...inState("seeded", "launched"),
      ...admitted,
    ]);

  return {
    stateOf,
    inState,
    clashes,
    refuseClash: (id: string) => {
      const beside = clashes(id);

      if (beside.length > 0) {
        throw new ToolError(
          1,
          "increment-unsafe",
          `${id} is unsafe beside ${beside.join(", ")}; rerun status show --resume after they complete or block`
        );
      }
    },
  };
};
