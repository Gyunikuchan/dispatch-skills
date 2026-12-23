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
  /** The known tag as reported when it differs from `category` (`spec` for `intent`, `adjacent:<family>` for `<family>`); absent otherwise. */
  sourceTag?: string;
}

/** A parsed finding before the round assigns its id. */
export type DraftFinding = Omit<Finding, "id" | "dupOf">;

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

export type EvidenceClass = "check" | "review" | "inspect";

/** The classes whose criteria never run a tool command: a person or the orchestrator completes them from artifacts. */
export const skipsToolEvidence = (evidence: EvidenceClass | null) =>
  evidence === "review" || evidence === "inspect";

export const CHANGE_ACTIONS = ["NEW", "MODIFY", "DELETE", "GENERATED"] as const;

export type ChangeAction = (typeof CHANGE_ACTIONS)[number];

export interface PlanCriterion {
  id: string;
  title: string;
  line: number;
  satisfies: readonly string[];
  evidence: EvidenceClass | null;
  /** Every `Review:` line in order. */
  reviews: readonly string[];
  enforcementInfeasibility: string | null;
  /** The reason no single task owns the criterion; null when a task does. */
  integration: string | null;
  /** The authored criterion line and the fields beneath it. */
  source: string;
}

export interface PlanChange {
  action: ChangeAction;
  path: string;
  /** The task whose section lists the change. */
  task: string;
  note: string;
  /** The generator and the paths it reads; only a [GENERATED] change has them. */
  command: string | null;
  inputs: readonly string[];
  line: number;
}

/** Launch tier of a task's writer; an undeclared task runs on `coding`. */
export type TaskTier = "coding" | "utility";

/** What a `### T<n>` section of `## Proposed Changes` states about its task. */
export interface TaskSection {
  id: string;
  title: string;
  /** The line of the section heading. */
  line: number;
  behaviour: readonly string[];
  /** Task-specific instructions for its writer. */
  constraints: readonly string[];
  /** Declared `Tier:`; omitted when the task declares none. */
  tier?: TaskTier;
  /** `Overlap: <path> — <reason>` justifications for paths shared with an unordered task. */
  overlaps: readonly { path: string; reason: string; line: number }[];
  paths: readonly string[];
  /** The authored section. */
  source: string;
}

/** A task section joined to its Task Map row. */
export interface PlanTask extends TaskSection {
  summary: string;
  prerequisites: readonly string[];
  criteria: readonly string[];
  row: { line: number; source: string };
}

export interface Glance {
  what: string;
  visuals: string;
}

export interface ParsedPlan {
  title: string | null;
  box: Readonly<Record<string, string>>;
  glance: Glance | null;
  criteria: readonly PlanCriterion[];
  /** Plan-ordered task graph; `changes` is its flattened aggregate. */
  tasks: readonly PlanTask[];
  changes: readonly PlanChange[];
  /** Every command that `check run` runs, each once, as listed under `### Checks & Seams`. */
  checks: readonly string[];
  /** Plan-level test entry points that criteria verify through. */
  seams: readonly string[];
  /** `Test paths:` entries for tests that the standard patterns miss; absent unless declared, so plans without the field keep their shape. */
  testPaths?: readonly string[];
  traceability: Readonly<Record<string, string>> | null;
  /** Source with only `## Review Findings & Resolutions` excluded; the caller hashes it. */
  governedText: string;
  /** The `## At a Glance` and `## Key Interfaces & Data` ranges and the `### Constraints` subsection of `## Agent Details` that every task writer shares; `writerPlanContext` adds the task-map slice. */
  sharedContext: string;
  /** The authored header and delimiter rows of the Task Map. */
  taskMapHead: string;
}

// SECTION: Design

export interface DesignIncrement {
  id: string;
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

// SECTION: Review recovery

/** The integration review round and generation a resume route selected for one target. */
export interface RecoverySelection {
  review: typeof INTEGRATION_REVIEW;
  targetHash: string;
  round: number;
  generation: number;
}
