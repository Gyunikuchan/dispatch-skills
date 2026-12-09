import path from "node:path";

/** The session folder that holds tool state; a layout change lands in this file. */
export const STATE_DIR = ".state";

/** Session folders and files under `.state/`. */
type StateEntry =
  | "briefs"
  | "build-cache.json"
  | "delegates"
  | "deliver-check-index"
  | "deliver-index"
  | "diagnostics"
  | "evidence"
  | "lock"
  | "quota"
  | "results"
  | "retro.json"
  | "reviews"
  | "tmp"
  | "worktrees";

/** Absolute or session-relative path of one `.state/` entry; `rest` names a path inside it. */
export const statePath = (
  session: string,
  entry: StateEntry,
  ...rest: string[]
) => path.join(session, STATE_DIR, entry, ...rest);

/** Session-relative, forward-slash path of one `.state/` entry for records, briefs, and messages; `rest` names a path inside it. */
export const stateRel = (entry: StateEntry, ...rest: string[]) =>
  [STATE_DIR, entry, ...rest].join("/");

export const SESSION_WORKTREES = stateRel("worktrees");
