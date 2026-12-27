import { TABLES } from "../../lib/config.ts";
import { isRecord } from "../../lib/json.ts";
import type { JsonObject, JsonValue } from "../../lib/json.ts";
import { LEVELS } from "../../lib/level.ts";
import { pricingProblems } from "../../lib/pricing.ts";
import {
  COVERAGE_REASONS,
  MAX_ACTUAL_MODELS,
} from "../../lib/usage/launch-usage.ts";
import type { CoverageReason } from "../../lib/usage/launch-usage.ts";
import { LIFECYCLE_OUTCOMES, LIFECYCLE_STEPS } from "../../platforms/types.ts";
import type { LifecycleStep } from "../../platforms/types.ts";
import { defined, opt } from "./defined.ts";
import {
  FOLLOW_UP_STATES,
  NATIVE_STATES,
  REFUSED_REQUESTS,
  ROUTING_STATES,
  SLOT_STATES,
} from "./diagnostic-events.ts";
import {
  configKey,
  count,
  digest,
  isoInstant,
  itemId,
  millis,
  modelName,
  phaseKey,
  positive,
  recoveryRef,
  refusalText,
  reviewId,
  slotLabel,
  subjectId,
  targetSlot,
  token,
  version,
  yieldIssueKey,
  build,
  isoDate,
} from "./diagnostics-gates.ts";
import {
  delegateResponsesOf,
  dispatchRole,
  hostUsage,
  modelMap,
  normalizeUsage,
} from "./diagnostics-usage.ts";
import type { DelegateResponseFacts, Usage } from "./diagnostics-usage.ts";
import { LAUNCH_ROLES } from "./dispatch-role.ts";
import type { LaunchRecord } from "./dispatch-role.ts";
import { DASH } from "./format.ts";
import {
  boolean,
  flag,
  keyed,
  listOf,
  object,
  oneOf,
  optional,
  orElse,
  refine,
  someOf,
} from "./gate.ts";
import type { FieldsOf, Gate, Infer } from "./gate.ts";
import { INTEGRATION_REVIEW, REVIEW_KINDS } from "./ids.ts";
import {
  REQUIRED_RULES_BY_CONSUMER,
  TAGS_WITHOUT_FAMILY,
} from "./quality-families.ts";
import type { ReviewTag } from "./quality-families.ts";
import {
  byRulingState,
  DECISIVE_RULINGS,
  noSeverities,
  SEVERITIES,
} from "./severity.ts";
import type { SeverityCounts } from "./severity.ts";
import { DROPPED_PHASE, STAGE_ORDER } from "./stages.ts";
import { ROUND_CAUSES, STEP_BACK_OUTCOMES } from "./types.ts";
import type { RecoverySelection } from "./types.ts";
import { isQuotaRefusal } from "./usage-math.ts";

export const COUNTER_MAX = 1_000_000;

const zero = orElse(count, 0);

const clamped: Gate<number> = (raw) => {
  const n = count(raw);

  return n === undefined ? undefined : Math.min(COUNTER_MAX, n);
};

const tally = orElse(clamped, 0);

// SECTION: Provenance

/** Dotted ids and `route/*` keys fail `configValue`'s key gate, so pricing keeps its own: model-like keys with valid entries, whose rates are numbers. */
const pricingValue = (raw: unknown) =>
  Object.fromEntries(
    Object.entries(isRecord(raw) ? raw : {})
      .filter(
        ([key, entry]) =>
          (modelName(key) !== undefined ||
            (key.endsWith("/*") && token(key.slice(0, -2)) !== undefined)) &&
          !pricingProblems({ [key]: entry }).length
      )
      .slice(0, 32)
      .map(([key, entry]) => [key, structuredClone(entry)])
  );

const configValue = (v: unknown, depth: number): JsonValue => {
  if (typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) {
    return v;
  }

  if (typeof v === "string") {
    return modelName(v) ?? DASH;
  }

  if (depth >= 6) {
    return DASH;
  }

  if (Array.isArray(v)) {
    return v.slice(0, 16).map((item) => configValue(item, depth + 1));
  }

  if (isRecord(v)) {
    return Object.fromEntries(
      Object.entries(v)
        .filter(([key]) => configKey(key) !== undefined)
        .slice(0, 32)
        .map(([key, item]) => [key, configValue(item, depth + 1)])
    );
  }

  return DASH;
};

const config: Gate<JsonObject> = (raw) =>
  isRecord(raw)
    ? Object.fromEntries(
        TABLES.filter((table) => raw[table] !== undefined).map((table) => [
          table,
          table === "pricing"
            ? pricingValue(raw[table])
            : configValue(raw[table], 0),
        ])
      )
    : undefined;

export const BUILD_SNAPSHOT = {
  version: optional(version),
  build: optional(build),
  config: optional(config),
};

// SECTION: Invocations

const lifecycleMs: Gate<number> = (raw) => {
  const ms = count(raw);

  return ms !== undefined && ms <= 2_147_483_647 ? ms : undefined;
};

const LIFECYCLE_STEP = {
  step: oneOf(LIFECYCLE_STEPS),
  elapsedMs: lifecycleMs,
  budgetMs: lifecycleMs,
  outcome: oneOf(LIFECYCLE_OUTCOMES),
} satisfies FieldsOf<LifecycleStep>;

// Exact-shape rows only: an invalid row is dropped, never clamped into success.
const lifecycleStep: Gate<LifecycleStep> = refine(
  object(LIFECYCLE_STEP),
  (row, raw) =>
    Object.keys(raw).length === Object.keys(LIFECYCLE_STEP).length
      ? row
      : undefined
);

const coverage: Gate<CoverageReason[]> = (raw) => {
  const reasons = new Set(
    listOf(oneOf(COVERAGE_REASONS))(typeof raw === "string" ? [raw] : raw)
  );

  return reasons.size > 0 ? [...reasons] : undefined;
};

const USAGE_SOURCE = oneOf(["session", "stdout"] as const);

const USAGE = {
  usage: optional(normalizeUsage),
  usageSource: optional(USAGE_SOURCE),
  coverage: optional(coverage),
  startMs: optional(millis),
  endMs: optional(millis),
};

const reportedModelsOf = (raw: JsonObject, clean: Usage | undefined) => {
  const saved = raw["reportedModels"];
  const given = Array.isArray(saved) ? saved.length : 0;
  const names = listOf(modelName, MAX_ACTUAL_MODELS)(saved);
  const reported = [...new Set(names)];

  const models = isRecord(raw["usage"]) ? raw["usage"]["models"] : undefined;

  const ambiguous =
    raw["reportedModelAmbiguous"] === true ||
    names.length < given ||
    (saved !== undefined && !Array.isArray(saved)) ||
    (isRecord(models) && Object.keys(models).length > 0 && !clean?.models);

  return {
    ...opt("reportedModels", reported.length ? reported : undefined),
    ...(ambiguous && { reportedModelAmbiguous: true as const }),
  };
};

export const capturedInvocation = refine(
  object({
    platform: orElse(token, DASH),
    model: orElse(modelName, DASH),
    effort: optional(orElse(token, DASH)),
    configuredEffort: optional(token),
    mode: optional(token),
    surface: orElse(oneOf(["native"] as const), "cli" as const),
    launched: orElse(flag, false as const),
    durationMs: optional(millis),
    routingOutcome: optional(oneOf(ROUTING_STATES)),
    slotState: optional(oneOf(SLOT_STATES)),
    validationOutcome: optional(token),
    nativeState: optional(oneOf(NATIVE_STATES)),
    subject: optional(subjectId),
    attempt: optional(count),
    slot: optional(slotLabel),
    targetSlot: optional(targetSlot),
    outcome: orElse(token, DASH),
    ...USAGE,
    dispatchRole: optional(dispatchRole),
    agentsDropped: optional(boolean),
    lifecycleSteps: optional(someOf(lifecycleStep)),
    nudge: optional(flag),
    wrapUp: optional(flag),
  }),
  (row, raw) => {
    const cli = row.surface === "cli";
    const measured = cli && row.launched;
    const reasons = new Set(row.coverage);

    const {
      usageSource,
      configuredEffort,
      lifecycleSteps,
      coverage: _saved,
      usage,
      ...rest
    } = row;

    if (measured && usage === undefined && raw["usage"] !== undefined) {
      reasons.add("invalid counters");
    }

    const { responses, capped } = delegateResponsesOf(
      measured ? raw["responses"] : undefined
    );

    return {
      ...rest,
      ...opt("usage", usage),
      ...opt("usageSource", usage && cli ? usageSource : undefined),
      ...opt("configuredEffort", cli ? configuredEffort : undefined),
      ...opt("coverage", reasons.size ? [...reasons] : undefined),
      ...reportedModelsOf(raw, usage),
      ...opt("responses", responses.length ? responses : undefined),
      ...(capped && { agentsDropped: true }),
      ...opt(
        "lifecycleSteps",
        lifecycleSteps?.filter(
          (step, i, all) => all.findIndex((x) => x.step === step.step) === i
        )
      ),
    };
  }
);

export type CapturedInvocation = Infer<typeof capturedInvocation>;

/** Why no single host subagent stands for a native slot run. */
const HOST_AGENT_GAPS = [
  "no match",
  "several matches",
  "no label",
  "host not read",
] as const;

const placement = object({
  phase: orElse(phaseKey, ""),
  /** The review round that owns the launch's subject; absent outside review launches. */
  reviewRound: optional(positive),
  superseded: optional(flag),
  /** The `agent` label of the one host subagent that ran a native slot, unique inside its run. */
  hostAgent: optional(token),
  hostAgentGap: optional(oneOf(HOST_AGENT_GAPS)),
});

const invocationFacts: Gate<CapturedInvocation & Infer<typeof placement>> = (
  raw
) => {
  const row = capturedInvocation(raw);
  const place = placement(raw);

  return row && place && { ...place, ...row };
};

export type InvocationFacts = Infer<typeof invocationFacts>;

interface InvocationResponses {
  usageSource?: InvocationFacts["usageSource"] | undefined;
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

// SECTION: Reviews

const MAX_REVIEW_ROUND_CAP = 1000;

const cap: Gate<number> = (raw) => {
  const rounds = positive(raw);

  return rounds !== undefined && rounds <= MAX_REVIEW_ROUND_CAP
    ? rounds
    : undefined;
};

const severityCounts = object({
  MUST: zero,
  SHOULD: zero,
  CONSIDER: zero,
} satisfies FieldsOf<SeverityCounts>);

const reviewFacts = object({
  phase: phaseKey,
  round: positive,
  ...byRulingState(() => zero),
  raised: severityCounts,
  recurring: zero,
  /** The driver's own convergence result, never a re-derivation. */
  reraised: optional(someOf(itemId)),
  /** The saved round cause's primary; absent on round 1 and for an invalid value. */
  cause: optional(oneOf(ROUND_CAUSES)),
  /** Present only when nonzero. */
  fixInduced: optional(positive),
});

/** `stepBacks` keeps ledger order, repeats included. */
const reviewChoiceFacts = refine(
  object({
    phase: phaseKey,
    proposed: zero,
    alternative: zero,
    stepBacks: listOf(
      object({ round: positive, outcome: oneOf(STEP_BACK_OUTCOMES) })
    ),
  }),
  (row) =>
    row.proposed > 0 || row.alternative > 0 || row.stepBacks.length > 0
      ? row
      : undefined
);

export type ReviewChoiceFacts = Infer<typeof reviewChoiceFacts>;

const timedAttempt = object({
  startMs: optional(millis),
  endMs: optional(millis),
  surface: optional(oneOf(["cli", "native"] as const)),
  outcome: optional(token),
  wrapUp: optional(flag),
});

type TimedAttempt = Infer<typeof timedAttempt>;

const timedSlot = object({
  slot: slotLabel,
  /** Reserve slot that served this target slot; omitted when no reserve attempt launched. */
  responder: optional(slotLabel),
  attempts: listOf(orElse<TimedAttempt, TimedAttempt>(timedAttempt, {})),
});

type TimedSlot = Infer<typeof timedSlot>;

const roundTiming = object({
  review: reviewId,
  round: positive,
  cap: optional(cap),
  // A refused slot or attempt keeps its place, so the round never reads as complete without it.
  slots: listOf(
    orElse<TimedSlot, TimedSlot>(timedSlot, { slot: DASH, attempts: [] })
  ),
});

/** `calls` is absent when the round has no start; `hostTokens` is absent when host usage is unavailable. */
const roundWorkload = object({
  review: reviewId,
  round: positive,
  kind: optional(oneOf(REVIEW_KINDS)),
  calls: optional(
    object({
      total: count,
      phases: listOf(object({ key: phaseKey, count }), 100),
    })
  ),
  hostTurns: optional(count),
  hostTokens: optional(count),
  /** The round's host counters per `model#effort`, with bands; set whenever `hostTokens` is. */
  hostModels: optional(modelMap),
  hostPlatform: optional(token),
  reviewerTurns: optional(count),
  /** Reviewer launches without a turn count; a native slot counts as one. */
  reviewerTurnsUnmeasured: optional(count),
});

export type RoundWorkload = Infer<typeof roundWorkload>;

// SECTION: Reviewer yield

const yieldRow = object({
  kind: oneOf(["platform", "native"] as const),
  platform: token,
  model: orElse(modelName, DASH),
  effort: orElse(token, null),
  /** Review rounds in which the row gave a completed reply. */
  rounds: zero,
  /** Every finding in the row's own replies, by the severity that reviewer gave. */
  raised: orElse(severityCounts, noSeverities()),
});

export type YieldRowFacts = Infer<typeof yieldRow>;

/** The categories that a parsed finding can have; `spec` findings count as `intent`. */
export type IssueCategory = Exclude<ReviewTag, "spec"> | "uncategorized";

const ISSUE_CATEGORIES: readonly IssueCategory[] = [
  ...new Set(Object.values(REQUIRED_RULES_BY_CONSUMER).flat()),
  ...TAGS_WITHOUT_FAMILY,
  "uncategorized" as const,
].filter((tag) => tag !== "spec");

export const issueCategory = oneOf(ISSUE_CATEGORIES);

/**
 * One finding of a round generation. `canonical` is the key of the issue it counts under: its own key, its original's when it is a duplicate, or a later generation's issue that repeats it.
 * `severity`, `ruling`, `category` and `replaced` (an issue of a superseded generation) are the canonical issue's; `ruling` is absent unless accepted or rejected. `rows` index `YieldFacts.rows`.
 */
const yieldIssue = object({
  key: yieldIssueKey,
  canonical: yieldIssueKey,
  severity: oneOf(SEVERITIES),
  ruling: optional(oneOf(DECISIVE_RULINGS)),
  category: optional(issueCategory),
  replaced: optional(flag),
  rows: listOf(count),
});

export type YieldIssueFacts = Infer<typeof yieldIssue>;

interface YieldFacts {
  rows: YieldRowFacts[];
  issues: YieldIssueFacts[];
}

const reviewYield: Gate<YieldFacts> = refine(
  object({ rows: listOf(orElse(yieldRow, null)), issues: listOf(yieldIssue) }),
  ({ rows, issues }) => {
    const clean = rows.filter((row) => row !== null);
    const position = new Map(clean.map((row, index) => [row, index]));

    // NOTE: an issue whose canonical issue is gone would count under a key no row can hold, so the report drops it.
    const keys = new Set(issues.map((issue) => issue.key));

    return {
      rows: clean,
      issues: issues
        .filter((issue) => keys.has(issue.canonical))
        .map((issue) => ({
          ...issue,
          rows: issue.rows.flatMap((index) => {
            const row = rows[index];

            return row ? (position.get(row) ?? []) : [];
          }),
        })),
    };
  }
);

export const yieldRowKey = (
  row: Pick<YieldRowFacts, "kind" | "platform" | "model" | "effort">
) => [row.kind, row.platform, row.model, row.effort ?? ""].join("\0");

export const yieldIdentityOf = (i: InvocationFacts) => ({
  kind: i.surface === "native" ? ("native" as const) : ("platform" as const),
  platform: i.platform,
  model: i.model,
  effort: i.effort ?? null,
});

/** `undefined` outside the review rounds and for a launch that never ran or was refused for quota. */
export const yieldRowOf = (i: InvocationFacts) =>
  i.reviewRound === undefined ||
  isQuotaRefusal(i) ||
  !(i.surface === "native" ? i.nativeState === "completed" : i.launched)
    ? undefined
    : yieldIdentityOf(i);

// SECTION: Recovery

const RECOVERY_SELECTION = {
  review: oneOf([INTEGRATION_REVIEW]),
  targetHash: digest,
  round: positive,
  generation: positive,
} satisfies FieldsOf<RecoverySelection>;

const recoveryCount: Gate<number> = (raw) => {
  const n = count(raw);

  return n !== undefined && n <= COUNTER_MAX ? n : undefined;
};

export const recoverySelection = object(RECOVERY_SELECTION);

export const recoveryExecution = object({
  ref: recoveryRef,
  reused: optional(recoveryCount),
  launched: optional(recoveryCount),
  unresolved: optional(recoveryCount),
});

// SECTION: Run

/** Tool-call durations can overlap; they do not measure session elapsed time. */
const phaseFacts = object({
  key: orElse(phaseKey, ""),
  name: orElse<string, string>(
    oneOf([...STAGE_ORDER, DROPPED_PHASE.name]),
    DASH
  ),
  outcome: optional(token),
  wallMs: optional(millis),
});

export type PhaseFacts = Infer<typeof phaseFacts>;

// The agents of a launch record past this cap show `unknown`.
const MAX_LAUNCHES = 256;

export const launchRecords: Gate<LaunchRecord[]> = someOf(
  object({
    role: oneOf(LAUNCH_ROLES),
    file: subjectId,
  } satisfies FieldsOf<LaunchRecord>),
  MAX_LAUNCHES
);

const hosts: Gate<string[]> = (raw) => {
  const names = [...new Set(listOf(token)(raw))].slice(0, 32);

  return names.length > 0 ? names : undefined;
};

const MAX_LIST = 1000;

const stageMillis = keyed(STAGE_ORDER, millis);

/** An empty record says that the run never waited, so it stays. */
const userWaits: Gate<NonNullable<ReturnType<typeof stageMillis>>> = (raw) =>
  isRecord(raw) && Object.keys(raw).length === 0 ? {} : stageMillis(raw);

const runFacts = object({
  recoverySelections: optional(
    listOf(object({ ...RECOVERY_SELECTION, ref: recoveryRef }), MAX_LIST)
  ),
  recoveryExecutions: optional(listOf(recoveryExecution, MAX_LIST)),
  /** One record per host session; hold no raw host id. */
  hostUsages: optional(someOf(hostUsage)),
  /** The follow-ups after delivery, in ordinal order. */
  followUps: optional(
    someOf(
      object({
        startMs: millis,
        state: oneOf(FOLLOW_UP_STATES),
        landedMs: optional(millis),
      })
    )
  ),
  /** Host sessions the render could not read; adds to the coverage reason `host sessions unread`. */
  unreadHostSessions: optional(count),
  /** Raw usage rows this run holds that another run of the same report also holds; absent when none. */
  usageCountedOnce: optional(count),
  startedAt: optional(isoDate),
  /** Full UTC ISO instant of `startedAt`'s source; the date-only `startedAt` stays the pricing day. */
  startedAtInstant: optional(isoInstant),
  hosts: optional(hosts),
  /** Epoch milliseconds from the earliest capture start to the latest recorded end; `lowerBound` when the latest-started capture has no end. */
  captureSpan: optional(
    refine(
      object({ start: millis, end: millis, lowerBound: optional(flag) }),
      // Repairing either end would invent a duration.
      (span) => (span.end < span.start ? undefined : span)
    )
  ),
  retroState: oneOf([
    "missing",
    "unreadable",
    "malformed",
    "invalid",
    "empty",
    "collected",
  ] as const),
  /** Milliseconds per stage of the capture span, as the clock reads it; a stage that the clock never reads is absent. */
  stageTimes: optional(stageMillis),
  /** Milliseconds that the run waited for the user, by the stage that the clock read; absent when not measured. */
  userWaits: optional(userWaits),
  /** The latest time up to which a host session was read. */
  usageUntil: optional(millis),
  /** Verification cycles with a record; `untimed` counts cycles whose start no brief record marks. */
  verification: optional(
    object({
      cycles: count,
      durationMs: millis,
      verifiers: count,
      untimed: optional(positive),
    })
  ),
  collection: object({
    completed: tally,
    partial: tally,
    corrupt: tally,
    unreadable: tally,
    incomplete: tally,
    storageFailed: tally,
  }),
  provenance: listOf(object(BUILD_SNAPSHOT), 100),
  rejectedTools: optional(
    listOf(
      object({
        tool: token,
        action: token,
        cls: (raw) => {
          const cls = token(raw);

          return cls !== undefined && REFUSED_REQUESTS.has(cls)
            ? cls
            : undefined;
        },
        message: optional(refusalText),
      }),
      MAX_LIST
    )
  ),
  relaunches: tally,
  /** Faults of the review records alone, which `collection` counts together with the other records. */
  reviewRecordFaults: optional(positive),
  os: token,
  verb: optional(
    oneOf(["spec", "design", "plan", "review", "verify", "implement"] as const)
  ),
  level: optional(oneOf(LEVELS)),
  outcome: token,
  phases: listOf(phaseFacts),
  invocations: listOf(invocationFacts),
  reviews: listOf(reviewFacts),
  reviewChoices: optional(someOf(reviewChoiceFacts)),
  roundTiming: optional(listOf(roundTiming)),
  roundWorkload: optional(listOf(roundWorkload, MAX_LIST)),
  reviewYield: optional(reviewYield),
  /** Distinct canonical issues of the run's findings, and the `duplicate` rulings that name no finding. */
  yieldIssues: optional(object({ distinct: zero, unresolved: zero })),
  /** Raw `RETRO` items; gated by `retroObservations` at render time. */
  observations: optional((raw) => raw),
});

export type RunFacts = Infer<typeof runFacts>;

/** Rebuilds facts from allowlisted fields only, excluding session paths and arbitrary text. */
export const sanitizeFacts = (run: unknown) =>
  defined(runFacts(isRecord(run) ? run : {}));
