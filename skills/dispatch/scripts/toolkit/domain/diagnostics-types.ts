import type { CostParts, CostRange, PricedCost } from "../../lib/cost.ts";
import type { JsonObject } from "../../lib/json.ts";
import type { FollowUpState } from "./diagnostic-events.ts";
import type { IssueCategory, RunSettings } from "./diagnostics-facts.ts";
import type { DispatchRole } from "./dispatch-role.ts";
import type { ContextRow } from "./host-context.ts";
import type { DispatchTier } from "./report-vocabulary.ts";
import type { RulingState, SeverityCounts } from "./severity.ts";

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

const RANK = Object.keys(CATEGORIES);

export const bySeverity = <T extends { category: Category }>(
  items: readonly T[]
) =>
  [...items].toSorted(
    (a, b) => RANK.indexOf(a.category) - RANK.indexOf(b.category)
  );

/** The record a heuristic reads with no report row. */
export type RecordKind = "toolkit refusals" | "writer launches" | "host usage";

interface SourceRef {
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

export type Stake = CostValue | { ms: number };

/** `source` is a heuristic id (`H1`…) or `retro`. */
export interface Finding {
  source: string;
  run?: number;
  id?: string;
  category: Category;
  component: string;
  rule?: string;
  stake: Stake;
  evidence: string;
  impact: string;
  proposedFix: string;
  sources: FindingSources;
}

export const DIAGNOSTIC_LIMITS = {
  observations: 20,
  fieldBytes: 512,
} as const;

/** The earlier reports that a comparison needs: fewer give a median that one unusual run decides. */
export const EARLIER_RUNS_NEEDED = 3;

export const LIST_CAPS = {
  /** Cost drivers: a report of this many groups or fewer prints all of them; a longer one prints rows to the cumulative share, bounded by the row counts. */
  driversAll: 10,
  driversShare: 0.8,
  driversMin: 5,
  driversMax: 12,
} as const;

export type CountValue =
  | { state: "exact"; value: number }
  | { state: "lowerBound"; value: number; unmeasured: number }
  | { state: "unavailable" }
  | { state: "notApplicable" };

/** The Dispatch role cell of a group: a host group reads `host`, which no launch record names. */
export type RoleLabel = DispatchRole | "host";

export interface AgentRow {
  run: number;
  id: string;
  dispatchRole: RoleLabel;
  cost?: PricedCost;
  /** An uncounted or unmeasured entry of this agent lies outside `cost`. */
  costPartial: boolean;
}

/** A cache cell: a share of its total, `partial` when an unmeasured unit lies inside the total. */
export type RatioValue =
  | { state: "exact"; value: number; partial: boolean }
  | { state: "unavailable" }
  | { state: "notApplicable" };

export type TextValue =
  | { state: "value"; value: string }
  | { state: "unavailable" }
  | { state: "notApplicable" };

export type CostValue = CostRange | { state: "unavailable" };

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

export interface RoleCoverageValues {
  usageGroups: CountValue;
  unpricedUnits: number;
  sources: Record<string, number> | { state: "notApplicable" };
}

interface RoleRowValues extends TurnRowValues {
  role: string;
  label: string;
  coverage: RoleCoverageValues;
  /** The Coverage cell's `limited` marker: a subagent turn count taken from Codex token-count events. */
  limited: boolean;
}

interface StageRowValues extends TurnRowValues {
  stage: string;
  /** Clock time in the stage; `unavailable` for work that has no clock time of its own. */
  timeMs: CountValue;
  /** The part of `timeMs` that waited for the user. */
  userWaitMs: CountValue;
  /** The parts of `cost` by who ran the work; `unavailable` for a part without a priced unit. */
  hostCost: CostValue;
  subagentCost: CostValue;
  delegateCost: CostValue;
  coverage: RoleCoverageValues;
  limited: boolean;
}

/** One follow-up after delivery. `requestToCommitMs` is `notApplicable` for one that did not land. */
export interface FollowUpRowValues {
  run: number;
  followUp: number;
  state: FollowUpState;
  cost: CostValue;
  /** Of the cost of its run. */
  share: CountValue;
  tokens: CountValue;
  llmTurns: CountValue;
  userTurns: CountValue;
  requestToCommitMs: CountValue;
  /** Largest first; the stages that its cost and tokens split into. */
  stages: { stage: string; cost: CostValue; tokens: CountValue }[];
}

/** One launch; `id` is its attempt id, its ordinal within its run. */
export interface InvocationRowValues {
  run: number;
  id: string;
  phase: string;
  platform: string;
  model: string;
  effort: TextValue;
  durationMs: CountValue;
  outcome: string;
  configuredEffort: TextValue;
  input: CountValue;
  cacheRead: CountValue;
  cacheWrite: CountValue;
  output: CountValue;
  reasoning: CountValue;
  /** The tokens that the platform bills. */
  total: CountValue;
}

/** `share` and `cumulativeShare` rank the group among the groups of all drivers; `agent` is `—` for an unlabelled group. */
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

/** `share` and `cumulativeShare` are the printed integer percentages in rank order, as are the shares of `models` and `stages` within the driver. */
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

/** `cost` is present only where every counted record is priced. */
export interface AgentRowValues {
  run: number;
  id: string;
  dispatchRole: RoleLabel;
  cost?: CostValue;
  costPartial: boolean;
}

/** `agent` is `notApplicable` for an unlabelled group. */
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

/** `code` is the heuristic id, or the retro observation id. */
export interface FindingValues extends Finding {
  code: string;
}

/** This report against the medians of `count` earlier reports of the same verb; `partial` counts those with a partial cost. */
export type ComparisonValues =
  | {
      state: "compared";
      count: number;
      partial: number;
      cost: CostRange;
      spanMs: number;
      /** The median cost of each stage that enough of those reports measured, and their number. */
      stages: { stage: string; count: number; cost: CostRange }[];
    }
  | { state: "too few"; count: number }
  | { state: "unavailable" };

/** What filled the context of the host sessions; `partial` when one of them gives no context data. */
export type ContextSourcesValues =
  | {
      state: "measured";
      /** Largest first. Each cost is an estimate. */
      rows: (ContextRow & { cost: CostValue })[];
      rewritten: number;
      partial: boolean;
      /** The main agent's cost by token class. */
      costByClass: Record<keyof CostParts, CostValue>;
      turns: number;
      averageContext: number | { state: "notApplicable" };
      largestContext: number | { state: "notApplicable" };
      compactions: number;
      toolTurns: number;
      singleCallTurns: number;
    }
  | { state: "notMeasured" };

export type VerificationValues =
  | {
      state: "value";
      cycles: number;
      durationMs: number;
      verifiers: number;
      /** Cycles whose start no record marks. */
      untimed: number;
    }
  | { state: "unavailable" };

export interface AccountingRowValues {
  stage: string;
  role: string;
  actor: TextValue;
  model: TextValue;
  effort: TextValue;
  depth: CountValue;
  tokens: string;
  lineage: string;
  actorCoverage: string;
  nanoAiu: CountValue;
  multipliers: number[];
  billingStatuses: string[];
  billingCoverage: string;
}

/** One selection of an explicit review recovery, with the logical slots of each linked review call. */
export interface ReviewRecoveryValues {
  ref: string;
  round: number;
  generation: number;
  executions: {
    reused: CountValue;
    launched: CountValue;
    unresolved: CountValue;
  }[];
}

export interface RetroValues {
  accepted: number;
  rejected: number;
  rejectedBy: Record<string, number>;
}

/** `limited` marks the turn and tool cells that print `(limited)`. */
export interface SummaryValues {
  runs: number;
  /** Milliseconds; a lower bound counts the runs with no closed span as `unmeasured`. */
  captureSpanMs: CountValue;
  /** The part of the run's time that it waited for the user. */
  userWaitMs: CountValue;
  toolkitMs: CountValue;
  /** The time without the waits for the user: subagents or delegates, else toolkit calls, else the main agent alone. */
  workingTime: Record<"agentsMs" | "toolkitMs" | "mainMs", CountValue>;
  /** The size of the landed delivery. */
  delivered: Record<"files" | "added" | "removed", CountValue> & {
    costPer100Lines: CostValue | { state: "notApplicable" };
  };
  verb: TextValue;
  level: TextValue;
  cost: CostValue;
  costPartial: boolean;
  priced: number;
  unpriced: number;
  /** Calls billed above the standard rate, so the cost is too low. */
  surchargedCalls: CountValue;
  /** The measured gaps behind `costPartial`, in plain words. */
  gaps: string[];
  comparison: ComparisonValues;
  /** The first row of `costDrivers`. */
  largestCost: { agent: TextValue; cost: CostValue; share: CountValue };
  /** The first row of `contextSources`. */
  largestContext: ContextRow | { state: "notMeasured" | "notApplicable" };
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
}

/** One round row of the review-health table. `cap` is set only on a round past it. `wallMs` is the round's span from its first start to its critical end; `lowerBound` marks a span that excludes an unmeasured slot. */
export interface ReviewRoundRowValues extends Record<RulingState, CountValue> {
  run: number;
  review: string;
  round: number;
  cap?: number;
  wallMs: CountValue;
  lowerBound: boolean;
  raised: SeverityCounts | { state: "unavailable" };
  /** `notApplicable` in round 1, which follows no fix. */
  fromFixes: CountValue;
}

/** One row of the responder-yield table. `platform` reads `<platform> (native)` for a native row; the counts other than `rounds` and `raised` are over the row's unique issues. */
export interface ReviewYieldRowValues {
  platform: string;
  model: string;
  effort: string;
  unique: number;
  exclusive: number;
  shared: number;
  rounds: { state: "exact"; value: number };
  raised: SeverityCounts;
  accepted: number;
  rejected: number;
  /** The summed wall time of the row's launches; a lower bound when a launch has no span. */
  runtimeMs: CountValue;
  /** A lower bound when a native slot run has no subagent, as are `turns`, `runtimeMs` and the costs. */
  tokens: CountValue;
  turns: CountValue;
  /** Why native slot runs of the row have no subagent; absent when each has one. */
  subagentGap?: string;
  cost: CostValue;
  /** Whether `cost` and `costPerAccepted` omit a gap; set only on a priced row. */
  costPartial: boolean;
  /** `notApplicable` on a row with no accepted finding. */
  costPerAccepted: CostValue | { state: "notApplicable" };
}

/** The responder-yield Total row: each distinct issue of the report once, with its canonical issue's ruling. */
export interface ReviewYieldTotalValues {
  unique: number;
  raised: SeverityCounts;
  accepted: number;
  rejected: number;
  unresolvedDuplicates: number;
  /** The summed cost and launch time of all rows. */
  cost: CostValue;
  costPartial: boolean;
  runtimeMs: CountValue;
  /** Launches that the provider refused for quota before any response; each cost zero and has no row. */
  quotaRefusals: number;
}

export interface PastCapRowValues {
  run: number;
  review: string;
  cap: number;
  rounds: { round: number; cause: string }[];
}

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
    };

interface ReviewHealthValues {
  reviews: number;
  rounds: number;
  hostTurns: CountValue;
  reviewerTurns: CountValue;
  roundRows: ReviewRoundRowValues[];
  yields: ReviewYieldRowValues[];
  yieldTotal: ReviewYieldTotalValues;
  pastCap: PastCapRowValues[];
  choices: ReviewChoiceRowValues[];
  /** Each distinct issue once, by its category. */
  kinds: { kind: IssueCategory; raised: number; accepted: number }[];
}

interface TierRowValues extends TurnRowValues {
  tier: DispatchTier;
  label: string;
  roles: string[];
  coverage: RoleCoverageValues;
  limited: boolean;
}

interface RateBasisValues {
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

export interface ProvenanceValues {
  version: TextValue;
  build: TextValue;
  hosts: string[];
  os: string[];
  startedAt: TextValue;
  rateBasis: RateBasisValues;
  collection: CollectionHealthValues;
  retroState: TextValue;
  retro: RetroValues;
  /** Each distinct configuration snapshot. */
  config: JsonObject[];
  settings: ({ state: "value" } & RunSettings) | { state: "unavailable" };
}

export interface GroundingRowValues {
  run: number;
  phase: string;
  evidence: string;
  assessment: string;
  proposedChange: string;
}

interface TokenClassValues {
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
  invocations: number;
  input: CountValue;
  cacheRead: CountValue;
  cacheWrite: CountValue;
  output: CountValue;
  coverage: string;
  cost: CostValue;
}

interface RecoveryCauseValues {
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
  model: TextValue;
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

export type ReconcileId =
  | "usage-counted-once"
  | "drivers-sum"
  | "yield-total"
  | "yield-unresolved"
  | "round-critical"
  | "stage-split"
  | "stage-times";

/** One reconciliation check: `values` are the two numbers it compares, in the units its id names (cents for `drivers-sum`). */
export interface ReconcileValues {
  check: ReconcileId;
  passed: boolean;
  values: [number, number];
}

/** The report model that `renderDiagnostics` returns beside the text, with every row. Value cells never hold a bare `null`. */
export interface ReportModel {
  /** Always `false`: an earlier build cut oversized reports, which readers still skip by it. */
  truncated: false;
  provenance: ProvenanceValues;
  warnings: string[];
  reconcile: ReconcileValues[];
  summary: SummaryValues;
  reviewHealth: ReviewHealthValues;
  roles: RoleRowValues[];
  tiers: TierRowValues[];
  stages: StageRowValues[];
  followUps: FollowUpRowValues[];
  costDrivers: CostDriverValues[];
  grounding: GroundingRowValues[];
  verification: VerificationValues;
  contextSources: ContextSourcesValues;
  contextEfficiency: AgentResponseRowValues[];
  accounting: AccountingRowValues[];
  reviewRecovery: ReviewRecoveryValues[];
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
  omitted: {
    costDrivers: number;
    costDriversUnpriced: number;
    remainderByTier: { tier: DispatchTier; cost: CostValue }[];
  };
}
