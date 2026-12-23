import type { JsonObject } from "../../lib/json.ts";
import type { Cost, CostParts } from "../../lib/pricing.ts";
import type {
  DispatchRole,
  LaunchRecord,
} from "../../lib/usage/dispatch-role.ts";
import type {
  CopilotActor,
  CopilotEvidence,
  CoverageReason,
  DelegateResponse,
  DiagnosticModelUsage,
  HostUsageFacts,
  ResponseStage,
  UsageSource,
} from "../../lib/usage/rows.ts";
import type { LifecycleStep } from "../../platforms/types.ts";
import type { SLOT_STATES, NATIVE_STATES } from "./diagnostic-events.ts";
import type {
  RecoverySelection,
  ReviewKind,
  RoundCausePrimary,
  STEP_BACK_OUTCOMES,
} from "./types.ts";

export const PHASE_NAMES = [
  "plan",
  "plan review",
  "implementation",
  "verification",
  "code review",
  "design",
  "design review",
  "integration review",
  "delegate",
] as const;

/** Key order is severity order. Hosts send the keys; the report renders the labels. */
export const CATEGORIES = {
  correctness: "Correctness / protocol",
  "token-economy": "Token economy",
  speed: "Speed",
  "review-convergence": "Review convergence",
  "instruction-clarity": "Instruction clarity",
  "information-access": "Information access",
} as const;

export type Category = keyof typeof CATEGORIES;

export type ModelUsage = DiagnosticModelUsage;

/** `input` is canonical uncached input; `models` holds per-model counters, with `<model>#<effort>` keys when effort varies. */
export type Usage = ModelUsage & {
  copilot?: CopilotEvidence;
  actors?: CopilotActor[];
  models?: Record<string, ModelUsage>;
  reasoningInOutput?: boolean;
};

/** Tool-call durations can overlap; they do not measure session elapsed time. */
export interface PhaseFacts {
  key: string;
  name: string;
  outcome?: string;
  wallMs?: number;
}

export type DelegateResponseFacts = DelegateResponse & {
  stage: ResponseStage;
  agent?: string;
};

interface InvocationResponses {
  usageSource?: UsageSource | undefined;
  coverage?: readonly CoverageReason[] | undefined;
  responses?: readonly DelegateResponseFacts[] | undefined;
}

export const isSessionDelegate = (invocation: InvocationResponses) =>
  invocation.usageSource !== "stdout" &&
  invocation.coverage?.includes("transcript unavailable") !== true;

const isObservedResponse = (
  response: DelegateResponseFacts
): response is DelegateResponseFacts & { observed: number } =>
  response.coverage === "complete" && response.observed !== undefined;

export const completeDelegateResponses = (invocation: InvocationResponses) => {
  const delegates = isSessionDelegate(invocation)
    ? invocation.responses?.filter((response) => response.role === "delegate")
    : undefined;

  return delegates !== undefined &&
    delegates.length > 0 &&
    delegates.every(isObservedResponse)
    ? delegates
    : undefined;
};

export interface InvocationFacts {
  dispatchRole?: DispatchRole;
  agentsDropped?: boolean;
  phase: string;
  platform: string;
  model: string;
  effort?: string;
  configuredEffort?: string;
  mode?: string;
  surface: "cli" | "native";
  launched: boolean;
  durationMs?: number;
  startMs?: number;
  endMs?: number;
  outcome: string;
  usage?: Usage;
  usageSource?: UsageSource;
  reportedModels?: string[];
  reportedModelAmbiguous?: true;
  coverage?: CoverageReason[];
  responses?: DelegateResponseFacts[];
  superseded?: true;
  slot?: string;
  lifecycleSteps?: LifecycleStep[];
  nudge?: true;
  wrapUp?: true;
  routingOutcome?: string;
  slotState?: (typeof SLOT_STATES)[number];
  validationOutcome?: string;
  nativeState?: (typeof NATIVE_STATES)[number];
  subject?: string;
  /** The review round that owns `subject`; absent outside review launches. */
  reviewRound?: number;
  attempt?: number;
  targetSlot?: string;
}

/**
 * `reraised` sits on a review's last round; it is the driver's own convergence result, never a re-derivation.
 * `cap` is the phase's resolved round cap on every round.
 * `cause` is the saved round cause's primary; absent on round 1, older sessions and invalid values.
 */
export interface ReviewFacts {
  phase?: string;
  round: number;
  accepted: number;
  rejected: number;
  recurring?: number;
  reraised?: readonly string[];
  cap?: number;
  cause?: RoundCausePrimary;
  /** Findings whose origin is `fix-induced`; present only when nonzero. */
  fixInduced?: number;
}

/**
 * Per-review fix-choice counts and step-back outcomes, built from ledger rulings alone.
 * `phase` is the review key `ReviewFacts` uses; `stepBacks` keeps ledger order, repeats included.
 */
export interface ReviewChoiceFacts {
  phase: string;
  proposed: number;
  alternative: number;
  stepBacks: { round: number; outcome: (typeof STEP_BACK_OUTCOMES)[number] }[];
}

/** `calls` is absent when the round has no start; `hostTokens` is absent when host usage is unavailable. */
export interface RoundWorkload {
  review: string;
  round: number;
  calls?: { total: number; phases: { key: string; count: number }[] };
  hostTokens?: number;
  hostTurns?: number;
  /** The round's host counters per `model#effort`, with bands; set whenever `hostTokens` is. */
  hostModels?: Record<string, ModelUsage>;
  /** Set only when every host row of the round agrees. */
  hostReasoningInOutput?: boolean;
  reviewerTurns?: number;
  /** Reviewer launches without a turn count; a native slot counts as one. */
  reviewerTurnsUnmeasured?: number;
  kind?: ReviewKind;
}

/** One launch of a reviewer row: usage and span, with the row's own platform, model and effort. */
export type YieldAttempt = Pick<
  InvocationFacts,
  | "usage"
  | "usageSource"
  | "reportedModels"
  | "reportedModelAmbiguous"
  | "coverage"
  | "startMs"
  | "endMs"
>;

export interface SeverityCounts {
  MUST: number;
  SHOULD: number;
  CONSIDER: number;
}

/** A reviewer row: one platform, model and effort, with every launch it ran in the run's review rounds. A tool row has no model, effort or launch. */
export interface YieldRowFacts {
  kind: "platform" | "native" | "tool";
  platform: string;
  model: string | null;
  effort: string | null;
  attempts: YieldAttempt[];
  /** Review rounds in which the row gave a completed reply. */
  rounds: number;
  /** Every finding in the row's own replies, by the severity that reviewer gave. */
  raised: SeverityCounts;
}

/**
 * One finding of a round generation. `canonical` is the key of the issue it counts under: its own key, its original's when it is a duplicate, or a later generation's issue that repeats it.
 * `severity` and `ruling` are the canonical issue's; `ruling` is absent unless accepted or rejected. `rows` index `YieldFacts.rows`.
 */
export interface YieldIssueFacts {
  key: string;
  canonical: string;
  severity: "MUST" | "SHOULD" | "CONSIDER";
  ruling?: "accepted" | "rejected";
  rows: number[];
}

export interface YieldFacts {
  rows: YieldRowFacts[];
  issues: YieldIssueFacts[];
}

/** The run-independent identity of a reviewer row. */
export const yieldRowKey = (
  row: Pick<YieldRowFacts, "kind" | "platform" | "model" | "effort">
) => [row.kind, row.platform, row.model ?? "", row.effort ?? ""].join("\0");

export interface RecoveryExecution {
  ref: string;
  reused?: number;
  launched?: number;
  unresolved?: number;
}

export interface RunFacts {
  launches?: LaunchRecord[];
  recoverySelection?: RecoverySelection;
  recoveryExecution?: RecoveryExecution;
  recoverySelections?: (RecoverySelection & { ref: string })[];
  recoveryExecutions?: RecoveryExecution[];
  /** One record per host session; hold no raw host id. */
  hostUsages?: HostUsageFacts[];
  /** Host sessions the render could not read; adds to the coverage reason `host sessions unread`. */
  unreadHostSessions?: number;
  /** Raw usage rows this run holds that another run of the same report also holds; absent when none. */
  usageCountedOnce?: number;
  startedAt?: string;
  /** Full UTC ISO instant of `startedAt`'s source; the date-only `startedAt` stays the pricing day. */
  startedAtInstant?: string;
  hosts?: string[];
  timingScope?: "tool-calls";
  capture?: {
    state: "opened" | "completed";
    start: number;
    end?: number;
    storageFailed?: number;
  };
  /** Epoch milliseconds from the earliest capture start to the latest recorded end; `lowerBound` when the latest-started capture has no end. */
  captureSpan?: { start: number; end: number; lowerBound?: true };
  retroState?:
    | "missing"
    | "unreadable"
    | "malformed"
    | "invalid"
    | "empty"
    | "collected";
  collection?: {
    completed?: number;
    partial?: number;
    corrupt?: number;
    unreadable?: number;
    incomplete?: number;
    storageFailed?: number;
  };
  provenance?: { version?: string; build?: string; config?: JsonObject }[];
  rejectedTools?: {
    tool: string;
    action: string;
    cls: string;
    message?: string;
  }[];
  relaunches?: number;
  version?: string;
  build?: string;
  os?: string;
  host?: string;
  hostThread?: string;
  hostId?: string;
  verb?: string;
  level?: string;
  config?: JsonObject;
  outcome?: string;
  phases: PhaseFacts[];
  invocations: InvocationFacts[];
  reviews: ReviewFacts[];
  reviewChoices?: ReviewChoiceFacts[];
  reviewYield?: YieldFacts;
  /** Distinct canonical issues of the run's findings, and the `duplicate` rulings that name no finding. */
  yieldIssues?: { distinct: number; unresolved: number };
  roundTiming?: {
    review: string;
    round: number;
    /** The saved round's cap; reviews whose rounds all failed have no findings facts to carry it. */
    cap?: number;
    slots: {
      slot: string;
      /** Reserve slot that served this target slot; omitted when no reserve attempt launched. */
      responder?: string;
      attempts: {
        startMs?: number;
        endMs?: number;
        surface?: "cli" | "native";
        outcome?: string;
        wrapUp?: true;
      }[];
    }[];
  }[];
  roundWorkload?: RoundWorkload[];
  /** Verification cycles with a record; `untimed` counts cycles whose start no brief record marks. */
  verification?: {
    cycles: number;
    durationMs: number;
    verifiers: number;
    untimed?: number;
  };
  /** Raw `RETRO` items; gated by `retroObservations` at render time. */
  observations?: unknown;
}

export interface RetroObservation {
  id: string;
  component: string;
  category: Category;
  evidence: string;
  impact: string;
  proposedFix: string;
}

/** Retro gate rejection reasons, in the order the Summary lists them. */
export const RETRO_REJECTIONS = [
  "over cap",
  "invalid id",
  "duplicate id",
  "unknown component",
  "unknown category",
  "invalid text",
] as const;

export type RetroRejection = (typeof RETRO_REJECTIONS)[number];

/** The record a heuristic reads with no report row: toolkit refusals (H8) and writer launches (H9). */
export type RecordKind = "toolkit refusals" | "writer launches" | "host usage";

/** One cited row: its run and its id, as two fields. */
export interface SourceRef {
  run: number;
  id: string;
}

/** `notRecorded` is a retro finding; `listed` cites rows and counts the cited rows the report does not print. */
export type FindingSources =
  | { state: "notRecorded" }
  | {
      state: "listed";
      reviews: SourceRef[];
      attempts: SourceRef[];
      agents?: SourceRef[];
      recordKind?: RecordKind;
      omitted: CountValue;
    };

/** What a finding has at stake: an estimated cost, else a time, else nothing. */
export type Stake = CostValue | { ms: number };

/** `source` is a heuristic id (`H1`…) or `retro`. */
export interface Finding {
  source: string;
  run?: number;
  id?: string;
  category: Category;
  component: string;
  stake: Stake;
  evidence: string;
  impact: string;
  proposedFix: string;
  sources: FindingSources;
}

export const DIAGNOSTIC_LIMITS = {
  observations: 20,
  fieldBytes: 512,
  reportBytes: 131_072,
} as const;

// NOTE: Each list cap holds for the whole report, whatever its run count, so the fixed part of a report stays under reportBytes.
export const LIST_CAPS = {
  groundingRows: 20,
  roundsPastCapLines: 8,
  fixChoiceLines: 8,
  stepBackLines: 8,
  entriesPerLine: 16,
  hosts: 16,
  osValues: 8,
  /** Cost drivers: a report of this many groups or fewer prints all of them; a longer one prints rows to the cumulative share, bounded by the row counts. */
  driversAll: 10,
  driversShare: 0.8,
  driversMin: 5,
  driversMax: 12,
} as const;

/** A turn or tool-call total: a sum over units, a lower bound over units with no value, or no value. */
export type CountValue =
  | { state: "exact"; value: number }
  | { state: "lowerBound"; value: number; unmeasured: number }
  | { state: "unavailable" }
  | { state: "notApplicable" };

/** The Dispatch role cell of a group: a host group reads `host`, which no launch record names. */
export type RoleLabel = DispatchRole | "host";

/** A labelled agent of a run: its Dispatch role, and its cost where every counted record is priced. */
export interface AgentRow {
  run: number;
  id: string;
  dispatchRole: RoleLabel;
  cost?: Cost;
  /** An uncounted or unmeasured entry of this agent lies outside `cost`. */
  costPartial: boolean;
}

/** The count each list cap omitted from the printed text; `0` when the text prints the whole list. */
export interface ListOmitted {
  groundingRows: number;
  roundsPastCapLines: number;
  fixChoiceLines: number;
  stepBackLines: number;
  hosts: number;
  osValues: number;
}

/** A cache cell: a share of its total, `partial` when an unmeasured unit lies inside the total. */
export type RatioValue =
  | { state: "exact"; value: number; partial: boolean }
  | { state: "unavailable" }
  | { state: "notApplicable" };

/** A text cell: its value, no value, or a cell with no meaning. */
export type TextValue =
  | { state: "value"; value: string }
  | { state: "unavailable" }
  | { state: "notApplicable" };

/** A cost cell: the priced range, or `unavailable` where the cell prints `—`. */
export type CostValue =
  | { low: number; high: number }
  | { state: "unavailable" };

/** The values of one row of the Role, Tier or Stage table; each field is the value its cell formats. */
export interface TurnRowValues {
  /** The printed integer percentage of the Share cell. */
  share: CountValue;
  cost: CostValue;
  tokens: CountValue;
  cacheHit: RatioValue;
  userTurns: CountValue;
  llmTurns: CountValue;
  toolCalls: CountValue;
  toolTurns: CountValue;
}

/** The counts of a Role row's Coverage cell: usage groups (host and subagent rows), unpriced units and, on the delegate row, launches by usage source. */
export interface RoleCoverageValues {
  usageGroups: CountValue;
  unpricedUnits: number;
  sources: Record<string, number> | { state: "notApplicable" };
}

export interface RoleRowValues extends TurnRowValues {
  role: string;
  label: string;
  coverage: RoleCoverageValues;
  /** The Coverage cell's `limited` marker: a subagent turn count taken from Codex token-count events. */
  limited: boolean;
}

export interface StageRowValues extends TurnRowValues {
  stage: string;
  coverage: RoleCoverageValues;
  limited: boolean;
}

/** One invocation row of the appendix; `id` is its Attempt id, the ordinal in print order within its run. */
export interface InvocationRowValues {
  run: number;
  id: string;
  phase: string;
  platform: string;
  model: string;
  effort: TextValue;
  durationMs: CountValue;
  outcome: string;
}

/** One agent, stage, platform, role, model and effort group of a cost driver; `share` and `cumulativeShare` rank it among the groups of all drivers. `agent` is the run-qualified agent label, `—` for an unlabelled group. */
export interface CostDriverGroupValues {
  stage: string;
  platform: string;
  role: string;
  agent: string;
  dispatchRole: RoleLabel;
  tier: DispatchTier;
  model: string;
  effort: string;
  configured: boolean;
  advisor: boolean;
  cost: CostValue;
  share: CountValue;
  cumulativeShare: CountValue;
  tokens: CountValue;
  cacheHit: RatioValue;
  llmTurns: CountValue;
}

/** Cache rebuilds; each value is unavailable where they are not measurable, and the wait of a measured count 0 is not applicable. */
export interface RebuildValues {
  cost: CostValue;
  count: CountValue;
  longestWaitMs: CountValue;
}

/** One cost driver: a host or subagent across its stages, or the delegates of one platform, model and effort. `share` and `cumulativeShare` are the printed integer percentages in rank order, as are the shares of `models` and `stages` within the driver. */
export interface CostDriverValues {
  agent: string;
  role: string;
  platform: string;
  dispatchRoles: RoleLabel[];
  tiers: DispatchTier[];
  launches: CountValue;
  cost: CostValue;
  parts: Record<keyof CostParts, CostValue>;
  share: CountValue;
  cumulativeShare: CountValue;
  tokens: CountValue;
  cacheHit: RatioValue;
  llmTurns: CountValue;
  models: {
    model: string;
    effort: string;
    share: CountValue;
    configured: boolean;
    advisor: boolean;
  }[];
  rebuilds: RebuildValues;
  stages: { stage: string; share: CountValue }[];
  groups: CostDriverGroupValues[];
}

/** An agent row with its values; `cost` is present only where every counted record is priced. */
export interface AgentRowValues {
  run: number;
  id: string;
  dispatchRole: RoleLabel;
  cost?: CostValue;
  costPartial: boolean;
}

/** One row of the agent table: the group's counts and response totals, as its cells print them. `agent` is `notApplicable` for an unlabelled group; `cost` and `model` come from the row's own group entries. */
export interface AgentResponseRowValues {
  stage: string;
  role: string;
  basis: string;
  agent: TextValue;
  dispatchRole: RoleLabel;
  observed: CountValue;
  coverage: string;
  matchedObserved: CountValue;
  matchedUncachedInput: CountValue;
  /** Uncached input plus cache writes per matched turn. */
  newInputPerTurn: RatioValue;
  model: TextValue;
  cost: CostValue;
  tokens: CountValue;
  cacheHit: RatioValue;
  llmTurns: CountValue;
  toolCalls: CountValue;
  toolTurns: CountValue;
}

/** A finding with its values; `code` is the heuristic id, or the retro observation id. */
export interface FindingValues extends Finding {
  code: string;
}

/** The Summary section: the value of each number its bullets print. `limited` marks the turn and tool cells that print `(limited)`. */
export interface SummaryValues {
  runs: number;
  /** Milliseconds; a lower bound counts the runs with no closed span as `unmeasured`. */
  captureSpanMs: CountValue;
  toolkitMs: CountValue;
  verb: TextValue;
  level: TextValue;
  cost: CostValue;
  costPartial: boolean;
  priced: number;
  unpriced: number;
  cacheHit: RatioValue;
  limited: boolean;
  /** Host and subagent cache rebuilds; `partial` when one of them is not measurable or a rebuild has no rate. */
  cacheRebuilds: RebuildValues & { share: RatioValue; partial: boolean };
  userTurns: CountValue;
  llmTurns: CountValue;
  toolCalls: CountValue;
  toolTurns: CountValue;
  toolkitCalls: CountValue;
  subagents: CountValue;
  maxSubagentDepth: CountValue;
  waste: {
    cost: CostValue;
    costPartial: boolean;
    share: RatioValue;
    sharePartial: boolean;
  };
  recovery: {
    extraLaunches: CountValue;
    supersededLaunches: CountValue;
    nudges: CountValue;
    wrapUps: CountValue;
    writerRelaunches: CountValue;
  };
}

/** One round row of the review-health table. `wallMs` is the round's span from its first start to its critical end; `lowerBound` marks a span that excludes an unmeasured slot. */
export interface ReviewRoundRowValues {
  run: number;
  review: string;
  round: number;
  totalRounds: number;
  wallMs: CountValue;
  lowerBound: boolean;
  hostTurns: CountValue;
  reviewerTurns: CountValue;
  accepted: CountValue;
  rejected: CountValue;
  recurring: CountValue;
}

/** One row of the responder-yield table. `platform` reads `<platform> (native)` for a native row; the counts other than `rounds` and `raised` are over the row's unique issues. */
export interface ReviewYieldRowValues {
  platform: string;
  model: string;
  effort: string;
  unique: number;
  exclusive: number;
  shared: number;
  rounds: CountValue | { state: "notApplicable" };
  raised: SeverityCounts | { state: "notApplicable" };
  accepted: number;
  rejected: number;
  /** The summed wall time of the row's launches; a lower bound when a launch has no span. */
  runtimeMs: CountValue;
  cost: CostValue | { state: "notApplicable" };
  /** The `partial` suffix of the Cost and Cost / accepted cells; set only on a priced row. */
  costPartial: boolean;
  /** `notApplicable` on a tool row and on a row with no accepted finding; the cell prints `0 accepted` when `accepted` is 0, else `n/a`. */
  costPerAccepted: CostValue | { state: "notApplicable" };
}

/** The responder-yield Total row: each distinct issue of the report once, with its canonical issue's ruling. */
export interface ReviewYieldTotalValues {
  unique: number;
  /** The sum of all rows. */
  raised: SeverityCounts;
  accepted: number;
  rejected: number;
  unresolvedDuplicates: number;
}

/** One `Rounds past cap` line; `omittedEntries` is the entry cap's count for that line. */
export interface PastCapRowValues {
  run: number;
  review: string;
  cap: number;
  rounds: { round: number; cause: string }[];
  omittedEntries: number;
}

/** One `Fix choices` or `Step-backs` line; `omittedEntries` is the entry cap's count of a Step-backs line. */
export type ReviewChoiceRowValues =
  | {
      kind: "fix";
      run: number;
      review: string;
      proposed: number;
      alternative: number;
    }
  | {
      kind: "step-backs";
      run: number;
      review: string;
      steps: { round: number; outcome: string }[];
      omittedEntries: number;
    };

/** The Review health section; the row lists hold the rows the fold kept. */
export interface ReviewHealthValues {
  reviews: number;
  rounds: number;
  hostTurns: CountValue;
  reviewerTurns: CountValue;
  roundRows: ReviewRoundRowValues[];
  yields: ReviewYieldRowValues[];
  yieldTotal: ReviewYieldTotalValues;
  pastCap: PastCapRowValues[];
  choices: ReviewChoiceRowValues[];
}

/** The routing tier a role group rolls up to; `unknown` holds subagents and delegates no tier names. */
export type DispatchTier =
  | "host"
  | "utility"
  | "coding"
  | "reasoning"
  | "orchestrator"
  | "unknown";

/** One row of the tier table: the Role table's cells over the roles of one tier. `roles` are the sorted dispatch roles in the tier. */
export interface TierRowValues extends TurnRowValues {
  tier: DispatchTier;
  label: string;
  roles: string[];
  coverage: RoleCoverageValues;
  limited: boolean;
}

export interface RateBasisValues {
  tableAsOf: TextValue;
  effectiveDay: TextValue;
  originCounts: { shipped: number; override: number };
  matchCounts: { qualified: number; wildcard: number; generic: number };
}

export interface CollectionHealthValues {
  state: "complete for observed captures" | "partial" | "unknown";
  corrupt: number;
  unreadable: number;
  incomplete: number;
  storageFailed: number;
}

/** The report's Provenance block: run-wide values, each joined or first-run-wins across runs. */
export interface ProvenanceValues {
  version: TextValue;
  build: TextValue;
  verb: TextValue;
  level: TextValue;
  hosts: string[];
  os: string[];
  startedAt: TextValue;
  rateBasis: RateBasisValues;
  collection: CollectionHealthValues;
  retroState: TextValue;
}

export interface GroundingRowValues {
  run: number;
  phase: string;
  evidence: string;
  assessment: string;
  proposedChange: string;
}

/** The token classes of one platform or stage row; `costNotes` are the Cost cell's notes. */
export interface TokenClassValues {
  input: CountValue;
  cacheRead: CountValue;
  cacheWrite: CountValue;
  output: CountValue;
  coverage: string;
  costNotes: string[];
  cost: CostValue;
}

export interface TokenPlatformRowValues extends TokenClassValues {
  platform: string;
  reasoning: CountValue;
}

export interface TokenStageRowValues extends TokenClassValues {
  stage: string;
  platform: string;
  role: string;
  model: string;
  effort: TextValue;
  reasoning: CountValue;
}

/** One toolkit or delegate phase row; the token cells cover its delegate invocations only. */
export interface PhaseRowValues {
  run: number;
  phase: string;
  outcome: TextValue;
  wallMs: CountValue;
  driverMs: CountValue;
  hostMs: CountValue;
  userMs: CountValue;
  invocations: number;
  input: CountValue;
  cacheRead: CountValue;
  cacheWrite: CountValue;
  output: CountValue;
  coverage: string;
  cost: CostValue;
}

export interface RecoveryCauseValues {
  count: number;
  cost: CostValue;
  partial: boolean;
  driverMs: CountValue;
}

/** Review churn of one run: rounds past the cap or that carry a fix-induced finding, priced from host and delegate usage. `pastCap*` slices to the rounds past the cap. */
export interface ReviewChurnRunValues {
  run: number;
  reviews: string[];
  rounds: number;
  cost: CostValue;
  share: RatioValue;
  partial: boolean;
  pastCapReviews: string[];
  pastCapRounds: number;
  pastCapCost: CostValue;
  unattributedReviewLaunches: number;
}

export interface ReviewChurnValues {
  rounds: number;
  cost: CostValue;
  share: RatioValue;
  partial: boolean;
  unattributedReviewLaunches: number;
  byRun: ReviewChurnRunValues[];
}

/** `failedAttempts` and `failedDriverMs` cover every launched CLI attempt that did not end `ok`; `byCause` covers the cause groups, so the two sets differ. */
export interface RecoveryValues {
  coverage: "observed" | "partial" | "unknown";
  extraLaunches: CountValue;
  reworkLaunches: CountValue;
  nudges: CountValue;
  wrapUps: CountValue;
  writerRelaunches: CountValue;
  failedAttempts: CountValue;
  failedDriverMs: CountValue;
  wasteCost: CostValue;
  wasteShare: RatioValue;
  wastePartial: boolean;
  byCause: Record<string, RecoveryCauseValues>;
  reviewChurn: ReviewChurnValues;
}

/** Why a slot has no wall time; `unmeasured` on a timing row holds it as text. */
export type UnmeasuredReason =
  | "native without timing"
  | "not launched"
  | "no end"
  | "killed";

export interface RoundTimingRowValues {
  run: number;
  review: string;
  round: number;
  slot: string;
  startOffsetMs: CountValue;
  wallMs: CountValue;
  slackMs: CountValue;
  critical: boolean;
  /** The critical slot of a round with an unmeasured slot: the round's true critical slot may be an unmeasured one. */
  lowerBound: boolean;
  unmeasured: TextValue;
}

export interface RoundWorkloadRowValues {
  run: number;
  review: string;
  round: number;
  kind: string;
  callsTotal: CountValue;
  hostTokens: CountValue;
  hostTurns: CountValue;
  reviewerTurns: CountValue;
}

/** The identity a reconciliation check compares between two independent sources. */
export type ReconcileId =
  | "usage-counted-once"
  | "drivers-sum"
  | "yield-total"
  | "yield-unresolved"
  | "round-critical";

/** One reconciliation check: `values` are the two numbers it compares, in the units its id names (cents for `drivers-sum`). */
export interface ReconcileValues {
  check: ReconcileId;
  passed: boolean;
  values: [number, number];
}

/** The compacted report model that `renderDiagnostics` returns beside the text: the values the text prints, after the fold. Value cells never hold a bare `null`. */
export type ReportModel =
  | {
      truncated: false;
      provenance: ProvenanceValues;
      /** The report's warning lines, shared by the Markdown and the JSON. */
      warnings: string[];
      reconcile: ReconcileValues[];
      summary: SummaryValues;
      reviewHealth: ReviewHealthValues;
      roles: RoleRowValues[];
      tiers: TierRowValues[];
      stages: StageRowValues[];
      costDrivers: CostDriverValues[];
      grounding: GroundingRowValues[];
      tokensByPlatform: TokenPlatformRowValues[];
      tokensByStage: TokenStageRowValues[];
      phases: PhaseRowValues[];
      recovery: RecoveryValues;
      roundTiming: RoundTimingRowValues[];
      roundWorkload: RoundWorkloadRowValues[];
      agents: {
        rows: AgentRowValues[];
        noLabel: CountValue;
        responseRows: AgentResponseRowValues[];
      };
      findings: FindingValues[];
      invocations: InvocationRowValues[];
      omitted: ListOmitted & {
        findings: number;
        // The `N more` row of the cost-driver table: its drivers, how many of them are unpriced, and its cost per tier.
        costDrivers: number;
        costDriversUnpriced: number;
        remainderByTier: { tier: DispatchTier; cost: CostValue }[];
        tableRows: Partial<Record<string, number>>;
      };
    }
  | { truncated: true };
