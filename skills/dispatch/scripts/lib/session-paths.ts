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
  | "follow-ups"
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

export const writerReportName = (task: string, launch: number | string) =>
  `${task}-${launch}.report.md`;

export const SESSION_WORKTREES = stateRel("worktrees");

// SECTION: Files at the session root
export const DIAGNOSTICS_FILE = "diagnostics.json";

export const DIAGNOSTICS_REPORT = "diagnostics.md";

export const SUMMARY_FILE = "verification-summary.md";

/** The name that the story, the walkthrough page and the delivery gate share. */
export const planStem = (planPath: string, title: string | null) =>
  path.basename(planPath).replace(/\.plan\.md$/iu, "") ||
  // oxlint-disable-next-line typescript/prefer-nullish-coalescing, typescript/strict-boolean-expressions -- empty stems and titles fall through to the walkthrough default.
  title ||
  "walkthrough";

export const storyName = (stem: string) => `${stem}.story.json`;

export const walkthroughName = (stem: string) => `${stem}.walkthrough.html`;

/** What a follow-up writes again, so a dropped one restores each file. */
export const rewrittenFiles = (stem: string) => [
  storyName(stem),
  walkthroughName(stem),
  SUMMARY_FILE,
];
