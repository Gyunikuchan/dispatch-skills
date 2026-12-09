// Increment states folded from the design session's `increment` records.

import fs from "node:fs";
import path from "node:path";

import type { ParsedDesign } from "./domain/types.ts";
import { textValue } from "./narrow.ts";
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

/** The latest `increment` record of `id`, or of `id` in `phase`. */
export const latestIncrement = (fold: Fold, id: string, phase?: string) =>
  fold.records.findLast(
    (row) =>
      row.kind === "increment" &&
      row.data["increment"] === id &&
      (phase === undefined || row.data.phase === phase)
  );

/** Each increment's state from its latest `increment` record; `missing` is a `seeded` or `launched` record whose folder is gone. */
export const incrementStates = (
  design: ParsedDesign,
  fold: Fold,
  repositoryRoot: string
) => {
  const recorded = (id: string) => latestIncrement(fold, id);

  const phases = new Map(
    design.increments.map(({ id }) => [id, recorded(id)?.data.phase])
  );

  return new Map(
    design.increments.map(({ id, prerequisites }): [string, IncrementState] => {
      const phase = phases.get(id);

      if (phase === "completed" || phase === "blocked") {
        return [id, phase];
      }

      if (phase === "seeded" || phase === "launched") {
        const dir = path.resolve(
          repositoryRoot,
          textValue(recorded(id)?.data["sessionDir"])
        );

        return [id, isDirectory(dir) ? phase : "missing"];
      }

      return [
        id,
        prerequisites.every((prereq) => phases.get(prereq) === "completed")
          ? "ready"
          : "waiting",
      ];
    })
  );
};
