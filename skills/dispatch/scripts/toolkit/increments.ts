// Increment states folded from the design session's `increment` records.

import fs from "node:fs";
import path from "node:path";

import type { ParsedDesign } from "./domain/types.ts";
import { rowsOf } from "./records.ts";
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
export const incrementStates = (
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
