import type { INTEGRATION_REVIEW, REVIEW_KINDS } from "./ids.ts";
import type { Impact, Severity, Trigger } from "./severity.ts";

// SECTION: Findings

export type ReviewKind = (typeof REVIEW_KINDS)[number];

type FindingScope = "in" | "adjacent";

export const FINDING_ORIGINS = ["original", "fix-induced", "unknown"] as const;

export type FindingOrigin = (typeof FINDING_ORIGINS)[number];

/** `dupOf` names the first finding a duplicate repeats. */
export interface Finding {
  id: string;
  severity: Severity;
  impact: Impact;
  trigger: Trigger;
  category: string;
  locus: string;
  defect: string;
  proposedFix: string;
  sources: readonly string[];
  scope: FindingScope;
  dupOf?: string;
  /** Sanitized reviewer tag kept when the category is `uncategorized`. */
  originalTag?: string;
  /** Whether an earlier fix caused the defect. */
  origin: FindingOrigin;
  /** Other distinct proposed fixes from merged duplicates, in source order; absent when none. */
  alternateFixes?: readonly string[];
  /** Tags of merged duplicates (`originalTag`, else the known tag before `spec` folds into `intent`), distinct, in source order, never the survivor's own; absent when none. */
  alternateTags?: readonly string[];
  /** The known tag as reported when it differs from `category` (`spec` for `intent`, `adjacent:<family>` for `<family>`); absent otherwise. */
  sourceTag?: string;
}

/** A finding of one reply; the round decides an origin that the reviewer left out. */
export type DraftFinding = Omit<Finding, "id" | "dupOf" | "origin"> & {
  origin?: FindingOrigin;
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

/** Step-back outcomes a `step-back:<review>:<round>` ruling may carry. */
export const STEP_BACK_OUTCOMES = [
  "patch",
  "rewrite",
  "re-author",
  "user",
] as const;

/** Marks a round whose churn needs a step-back outcome before its accepted rulings; see review-rules.md. */
export interface StepBack {
  units: string[];
  fixInduced?: [count: number, total: number];
}

// SECTION: Plan

export const EVIDENCE_CLASSES = ["check", "review", "inspect"] as const;

type EvidenceClass = (typeof EVIDENCE_CLASSES)[number];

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

/** The governing file that a `Parent:` label pins: a spec by hash, or a design by increment. */
export type GoverningPin =
  | { kind: "spec"; path: string; hash: string }
  | { kind: "design"; path: string; increment: string };

export const RISK_LEVELS = ["low", "med", "high"] as const;

/** The `Risk:` label; any level but `med` or `high` reads as `low`. */
export interface Risk {
  level: (typeof RISK_LEVELS)[number];
  reason: string | null;
}

/** The text of a plan or design whose change needs no new review: whole `##` sections, and the lines of one field in one section. */
export interface SkippableText {
  sections: readonly string[];
  field?: { section: string; name: string };
}

export interface ParsedPlan {
  title: string | null;
  parent: GoverningPin | null;
  risk: Risk;
  criteria: readonly PlanCriterion[];
  tasks: readonly PlanTask[];
  changes: readonly PlanChange[];
  /** Every command that `check run` runs, each once, as listed under `### Checks & Seams`. */
  checks: readonly string[];
  /** The `checks` marked `(integration-only)`, which writers leave to the host; absent when none is. */
  integrationOnly?: readonly string[];
  /** `Test paths:` entries for tests that the standard patterns miss; absent unless declared, so plans without the field keep their shape. */
  testPaths?: readonly string[];
  traceability: Readonly<Record<string, string>> | null;
  /** The `## Runtime Scenarios` text as written; absent when it shows nothing, so plans without one keep their shape. */
  scenarios?: string;
  /** The `## At a Glance` and `## Key Interfaces & Data` ranges and the `### Constraints` subsection of `## Agent Details` that every task writer shares; `writerPlanContext` adds the task-map slice. */
  sharedContext: string;
  /** The authored header and delimiter rows of the Task Map. */
  taskMapHead: string;
}

// SECTION: Design

// NOTE: visible behaviour bullets above `<details>` are the single home for an increment's outcome and observable behaviour.
export const INCREMENT_FIELDS = [
  "Scope",
  "Non-scope",
  "Affected contracts",
  "Validation",
  "Rollback boundary",
] as const;

/** The relation fields and `Grounding leads` are optional; an omitted relation reads as `none`. */
export const CONTRACT_FIELDS = [
  ...INCREMENT_FIELDS,
  "Parallel with",
  "Conflicts with",
  "Grounding leads",
] as const;

export type ContractField = (typeof CONTRACT_FIELDS)[number];

export interface DesignIncrement {
  id: string;
  summary: string;
  behaviour: readonly string[];
  prerequisites: readonly string[];
  paths: readonly string[];
  /** The REQs of the Approach bullets that name the increment and of its Scope, in number order. */
  requirements: readonly string[];
  parallelWith: "all" | readonly string[];
  conflictsWith: readonly string[];
  /** Every authored contract field, in order, also a label outside the known set; the design template's spelling names a known field. */
  contract: Readonly<Partial<Record<ContractField, string>>>;
}

export interface ParsedDesign {
  parent: GoverningPin | null;
  approachRequirements: readonly string[];
  increments: readonly DesignIncrement[];
}

/** The integration review round and generation a resume route selected for one target. */
export interface RecoverySelection {
  review: typeof INTEGRATION_REVIEW;
  targetHash: string;
  round: number;
  generation: number;
}

// SECTION: Verification

export const GRADES = [
  "observed",
  "tested",
  "inspected",
  "not proved",
  "failed",
] as const;

export type Grade = (typeof GRADES)[number];

/** Why a row is `not proved`: a real try failed, an approval is missing or declined, or a tool is unavailable. */
export const BLOCKS = ["attempt", "approval", "tool"] as const;

export interface ClaimRow {
  id: string;
  req: string;
  claim: string;
  grade: Grade;
  cycle: number;
  evidence: string[];
  source: string[];
  action?: string;
  observed?: string;
  reason?: string;
  issue?: string;
  block?: (typeof BLOCKS)[number];
  /** By screenshot path of `evidence`. */
  captions?: Record<string, string>;
}

const CRITERION_STATES = [
  "verified",
  "inspected",
  "manual",
  "waived",
  "missing",
] as const;

export interface WaivedCommand {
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
