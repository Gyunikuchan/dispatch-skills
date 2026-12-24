import path from "node:path";

/** Repository-relative with forward slashes. */
export const SESSION_ROOT = ".scratch/dispatch-skills";

export const STATE_DIR = ".state";

type StateEntry =
  | "briefs"
  | "delegates"
  | "deliver-check-index"
  | "deliver-index"
  | "evidence"
  | "results"
  | "retro.json"
  | "reviews"
  | "scratch"
  | "tmp"
  | "worktrees";

export const statePath = (
  session: string,
  entry: StateEntry,
  ...rest: string[]
) => path.join(session, STATE_DIR, entry, ...rest);

/** Session-relative with forward slashes, for records, briefs and messages. */
export const stateRel = (entry: StateEntry, ...rest: string[]) =>
  [STATE_DIR, entry, ...rest].join("/");

/** The diagnostics report at the session root. */
export const DIAGNOSTICS_FILE = "diagnostics.json";

export const writerReportName = (task: string, launch: number | string) =>
  `${task}-${launch}.report.md`;

export const SESSION_WORKTREES = stateRel("worktrees");
