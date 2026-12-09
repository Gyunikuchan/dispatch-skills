// Concrete payload shapes produced by toolkit domain modules and policy.

import type { INTEGRATION_REVIEW, REVIEW_KINDS } from "./ids.ts";

// SECTION: Findings

export type Severity = "MUST" | "SHOULD" | "CONSIDER";

export type Impact = "critical" | "blocks" | "degrades" | "minor";

export type Trigger = "realistic" | "contrived";

export type ReviewKind = (typeof REVIEW_KINDS)[number];

type FindingScope = "in" | "adjacent";

export type FindingOrigin = "original" | "fix-induced" | "unknown";

/** Spec §7.7; `dupOf` names the first finding a duplicate repeats. */
export interface Finding {
  id: string;
  severity: Severity;
  /** Reviewer rating; absent on findings stored before the two-dimension format. */
  impact?: Impact;
  trigger?: Trigger;
  category: string;
  locus: string;
  defect: string;
  proposedFix: string;
  sources: readonly string[];
  scope: FindingScope;
  dupOf?: string;
  /** Sanitized reviewer tag kept when the category is `uncategorized`. */
  originalTag?: string;
  /** Whether an earlier fix caused the defect; absent on findings stored before origin existed. */
  origin?: FindingOrigin;
  /** Other distinct proposed fixes from merged duplicates, in source order; absent when none. */
  alternateFixes?: readonly string[];
  /** Tags of merged duplicates (`originalTag`, else the known tag before `spec` folds into `intent`), distinct, in source order, never the survivor's own; absent when none. */
  alternateTags?: readonly string[];
}

/** A parsed finding before the round assigns its id; `sourceTag` is the known tag as reported and never persisted. */
export type DraftFinding = Omit<Finding, "id" | "dupOf"> & {
  sourceTag?: string;
};

/** Why a round after round 1 ran; precedence order, highest first. */
export const ROUND_CAUSES = [
  "failed",
  "confirmation",
  "coverage",
  "fix-induced",
  "recurring",
  "new",
  "unknown-origin",
  "clean",
] as const;

export type RoundCausePrimary = (typeof ROUND_CAUSES)[number];

export interface RoundCause {
  primary: RoundCausePrimary;
  counts: {
    fixInduced: number;
    recurring: number;
    unknownOrigin: number;
    new: number;
    failed: number;
  };
}

/** Marks a round whose churn needs a step-back outcome before its accepted rulings; see review-rules.md. */
/** Step-back outcomes a `step-back:<review>:<round>` ruling may carry. */
export const STEP_BACK_OUTCOMES = [
  "patch",
  "rewrite",
  "re-author",
  "user",
] as const;

export interface StepBack {
  units: string[];
  fixInduced?: [count: number, total: number];
}

// SECTION: Lint

export type { LintDefect } from "./document-lint.ts";

// SECTION: Plan

export type EvidenceClass = "red" | "check" | "review" | "inspect";

/** The classes whose criteria never run a tool command: a person or the orchestrator completes them from artifacts. */
export const skipsToolEvidence = (evidence: EvidenceClass | null) =>
  evidence === "review" || evidence === "inspect";

export type ChangeAction = "NEW" | "MODIFY" | "DELETE" | "GENERATED";

interface PlanCommand {
  command: string;
}

export interface PlanCriterion {
  satisfies?: readonly string[];
  id: string;
  title: string;
  line: number;
  changes: readonly string[];
  /** Declared `Tests:` paths, a subset of `changes`; RED capture and brief rendering use these. */
  tests: readonly string[];
  verify: readonly PlanCommand[];
  evidence: EvidenceClass | null;
  preExisting: boolean | null;
  /** `Parallel: yes` opts into the concurrent `check run` wave; absent unless declared, so task-section hashes of plans without the field stay unchanged. */
  parallel?: boolean;
  redException: string | null;
  /** Focused failing-test command from `RED:`; `{files}` expands to declared `Tests:` paths. A missing command downgrades red evidence to check. */
  red: string | null;
  review: string | null;
  enforcementInfeasibility: string | null;
}

export interface PlanChange {
  action: ChangeAction;
  path: string;
  note: string;
  command: string | null;
  line: number;
}

/** One Task Map row joined to an H3 task; `line` remains the H3 source line. */
export interface PlanTask {
  id: string;
  title: string;
  summary: string;
  behaviour: readonly string[];
  /** Task-specific instructions for its writer; absent in older serialized plans. */
  constraints?: readonly string[];
  line: number;
  prerequisites: readonly string[];
  criteria: readonly string[];
  paths: readonly string[];
  generated: readonly { path: string; inputs: readonly string[] }[];
  /** `Overlap: <path> — <reason>` justifications for paths shared with an unordered task. */
  overlaps: readonly { path: string; reason: string }[];
}

/** A write path shared by tasks with no transitive `Requires` path between them and no `Overlap:` justification. */
export interface PlanWarning {
  kind: "overlap";
  tasks: readonly string[];
  path: string;
}

export interface Glance {
  what: string;
  how: string;
  visuals: string;
}

export interface ParsedPlan {
  title: string | null;
  box: Readonly<Record<string, string>>;
  glance: Glance | null;
  keyDecisions: readonly string[];
  criteria: readonly PlanCriterion[];
  /** Plan-ordered task graph; `changes` is its flattened aggregate. */
  tasks: readonly PlanTask[];
  changes: readonly PlanChange[];
  verification: {
    automated: readonly string[];
    /** The source line of each `automated` entry, in the same order. */
    automatedLines: readonly number[];
    none: string | null;
    manual: readonly string[];
  };
  /** Plan-level test entry points that criteria verify through. */
  seams: readonly string[];
  warnings: readonly PlanWarning[];
  traceability: Readonly<Record<string, string>> | null;
  /** Source with only `## Review Findings & Resolutions` excluded; the caller hashes it. */
  governedText: string;
  /** Criterion IDs plus review finding IDs recorded in the plan, sorted and unique. */
  planIds: readonly string[];
  /** The `## At a Glance`, `## Key Interfaces & Data` and `## Constraints` ranges every task writer shares; `writerPlanContext` adds the task-map slice. */
  sharedContext: string;
}

// SECTION: Design

export interface DesignIncrement {
  id: string;
  priority: number;
  summary: string;
  behaviour: readonly string[];
  prerequisites: readonly string[];
  paths: readonly string[];
}

export interface ParsedDesign {
  approachRequirements?: readonly string[];
  title: string | null;
  box: Readonly<Record<string, string>>;
  increments: readonly DesignIncrement[];
  details: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** Source without `## Review Findings & Resolutions`; the caller hashes it. */
  governedText: string;
}

// SECTION: Roster

export interface RosterSlot {
  slot: string;
  platform: string;
  index: number;
  model?: string | readonly string[];
  effort?: string;
  sandbox?: boolean;
  native: boolean;
  reserve: boolean;
}

// SECTION: Review recovery

/** The integration review round and generation a resume route selected for one target. */
export interface RecoverySelection {
  review: typeof INTEGRATION_REVIEW;
  targetHash: string;
  round: number;
  generation: number;
}
