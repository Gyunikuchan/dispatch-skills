import { TABLES } from "../../lib/config.ts";
import { isRecord } from "../../lib/json.ts";
import type { JsonObject, JsonValue } from "../../lib/json.ts";
import { LEVELS } from "../../lib/level.ts";
import { pricingProblems } from "../../lib/pricing.ts";
import { LAUNCH_ROLES } from "../../lib/usage/dispatch-role.ts";
import type { LaunchRecord } from "../../lib/usage/dispatch-role.ts";
import { hasUsageTokens } from "../../lib/usage/read.ts";
import { COVERAGE_REASONS } from "../../lib/usage/rows.ts";
import type { CoverageReason } from "../../lib/usage/rows.ts";
import { LIFECYCLE_OUTCOMES, LIFECYCLE_STEPS } from "../../platforms/types.ts";
import type { LifecycleStep } from "../../platforms/types.ts";
import { defined, opt } from "./defined.ts";
import {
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
  usage,
} from "./diagnostics-usage.ts";
import type { DelegateResponseFacts, Usage } from "./diagnostics-usage.ts";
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
import { SEVERITIES } from "./severity.ts";
import { ROUND_CAUSES, STEP_BACK_OUTCOMES } from "./types.ts";
import type { RecoverySelection } from "./types.ts";

/** No counter of a report grows past this. */
export const COUNTER_MAX = 1_000_000;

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

const zero = orElse(count, 0);

const clamped: Gate<number> = (raw) => {
  const n = count(raw);

  return n === undefined ? undefined : Math.min(COUNTER_MAX, n);
};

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

/** The measured use of one launch. */
const USAGE = {
  usage: optional(usage),
  usageSource: optional(USAGE_SOURCE),
  coverage: optional(coverage),
  startMs: optional(millis),
  endMs: optional(millis),
};

const MAX_REPORTED_MODELS = 8;

const reportedModelsOf = (raw: JsonObject, clean: Usage | undefined) => {
  const saved = raw["reportedModels"];
  const given = Array.isArray(saved) ? saved.length : 0;
  const names = listOf(modelName, MAX_REPORTED_MODELS)(saved);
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

/** One launch or native slot as its toolkit call saw it. */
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
      usage: savedUsage,
      ...rest
    } = row;

    // Zero counters of a failed launch prove no use when no reader vouches for them.
    const unverified =
      measured &&
      savedUsage !== undefined &&
      usageSource === undefined &&
      row.outcome !== "ok" &&
      !hasUsageTokens(savedUsage);

    if (measured && savedUsage === undefined && raw["usage"] !== undefined) {
      reasons.add("invalid counters");
    }

    if (unverified) {
      reasons.add("unverified zero");
    }

    const clean = unverified ? undefined : savedUsage;

    const { responses, capped } = delegateResponsesOf(
      measured ? raw["responses"] : undefined
    );

    return {
      ...rest,
      ...opt("usage", clean),
      ...opt("usageSource", clean && cli ? usageSource : undefined),
      ...opt("configuredEffort", cli ? configuredEffort : undefined),
      ...opt("coverage", reasons.size ? [...reasons] : undefined),
      ...reportedModelsOf(raw, clean),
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

/** Where the run's review rounds put a launch. */
const placement = object({
  phase: orElse(phaseKey, ""),
  /** The review round that owns the launch's subject; absent outside review launches. */
  reviewRound: optional(positive),
  superseded: optional(flag),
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

const reviewFacts = object({
  phase: optional(phaseKey),
  round: positive,
  accepted: zero,
  rejected: zero,
  recurring: optional(count),
  /** Sits on a review's last round; it is the driver's own convergence result, never a re-derivation. */
  reraised: optional(someOf(itemId)),
  /** The phase's resolved round cap, on every round. */
  cap: optional(cap),
  /** The saved round cause's primary; absent on round 1, older sessions and invalid values. */
  cause: optional(oneOf(ROUND_CAUSES)),
  /** Findings whose origin is `fix-induced`; present only when nonzero. */
  fixInduced: optional(positive),
});

export type ReviewFacts = Infer<typeof reviewFacts>;

/**
 * Per-review fix-choice counts and step-back outcomes, built from ledger rulings alone.
 * `phase` is the review key `ReviewFacts` uses; `stepBacks` keeps ledger order, repeats included.
 */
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
  /** The saved round's cap; reviews whose rounds all failed have no findings facts to carry it. */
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
  /** Set only when every host row of the round agrees. */
  hostReasoningInOutput: optional(boolean),
  reviewerTurns: optional(count),
  /** Reviewer launches without a turn count; a native slot counts as one. */
  reviewerTurnsUnmeasured: optional(count),
});

export type RoundWorkload = Infer<typeof roundWorkload>;

// SECTION: Reviewer yield

/** One launch of a reviewer row: usage and span, with the row's own platform, model and effort. */
const yieldAttempt = refine(
  object(USAGE),
  ({ usageSource, ...attempt }, raw) => ({
    ...attempt,
    ...opt("usageSource", attempt.usage ? usageSource : undefined),
    ...reportedModelsOf(raw, attempt.usage),
  })
);

export type YieldAttempt = Infer<typeof yieldAttempt>;

export type SeverityCounts = Record<(typeof SEVERITIES)[number], number>;

const severityCounts: (raw: unknown) => SeverityCounts = orElse(
  object({
    MUST: zero,
    SHOULD: zero,
    CONSIDER: zero,
  } satisfies FieldsOf<SeverityCounts>),
  { MUST: 0, SHOULD: 0, CONSIDER: 0 }
);

/** A reviewer row: one platform, model and effort, with every launch it ran in the run's review rounds. A tool row has no model, effort or launch. */
const yieldRow = refine(
  object({
    kind: oneOf(["platform", "native", "tool"] as const),
    platform: token,
    model: orElse(modelName, DASH),
    effort: orElse(token, null),
    attempts: listOf(yieldAttempt),
    /** Review rounds in which the row gave a completed reply. */
    rounds: zero,
    /** Every finding in the row's own replies, by the severity that reviewer gave. */
    raised: severityCounts,
  }),
  (row) => {
    const tool = row.kind === "tool";
    const model: string | null = tool ? null : row.model;

    return { ...row, model, effort: tool ? null : row.effort };
  }
);

export type YieldRowFacts = Infer<typeof yieldRow>;

/**
 * One finding of a round generation. `canonical` is the key of the issue it counts under: its own key, its original's when it is a duplicate, or a later generation's issue that repeats it.
 * `severity` and `ruling` are the canonical issue's; `ruling` is absent unless accepted or rejected. `rows` index `YieldFacts.rows`.
 */
const yieldIssue = object({
  key: yieldIssueKey,
  canonical: yieldIssueKey,
  severity: oneOf(SEVERITIES),
  ruling: optional(oneOf(["accepted", "rejected"] as const)),
  rows: listOf(count),
});

export type YieldIssueFacts = Infer<typeof yieldIssue>;

export interface YieldFacts {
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

/** The run-independent identity of a reviewer row. */
export const yieldRowKey = (
  row: Pick<YieldRowFacts, "kind" | "platform" | "model" | "effort">
) => [row.kind, row.platform, row.model ?? "", row.effort ?? ""].join("\0");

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

export type RecoveryExecution = Infer<typeof recoveryExecution>;

// SECTION: Run

/** Tool-call durations can overlap; they do not measure session elapsed time. */
const phaseFacts = object({
  key: orElse(phaseKey, ""),
  name: orElse<string, string>(oneOf(PHASE_NAMES), DASH),
  outcome: optional(token),
  wallMs: optional(millis),
});

export type PhaseFacts = Infer<typeof phaseFacts>;

// A capture keeps at most this many launch records; a record beyond the cap is dropped and its agents show `unknown`.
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

const runFacts = object({
  recoverySelections: optional(
    listOf(object({ ...RECOVERY_SELECTION, ref: recoveryRef }), MAX_LIST)
  ),
  recoveryExecutions: optional(listOf(recoveryExecution, MAX_LIST)),
  /** One record per host session; hold no raw host id. */
  hostUsages: optional(someOf(hostUsage)),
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
      // A span that ends before it starts is dropped whole; repairing either end would invent a duration.
      (span) => (span.end < span.start ? undefined : span)
    )
  ),
  retroState: optional(
    oneOf([
      "missing",
      "unreadable",
      "malformed",
      "invalid",
      "empty",
      "collected",
    ] as const)
  ),
  /** Verification cycles with a record; `untimed` counts cycles whose start no brief record marks. */
  verification: optional(
    object({
      cycles: count,
      durationMs: millis,
      verifiers: count,
      untimed: optional(positive),
    })
  ),
  collection: optional(
    keyed(
      [
        "completed",
        "partial",
        "corrupt",
        "unreadable",
        "incomplete",
        "storageFailed",
      ],
      clamped
    )
  ),
  provenance: optional(listOf(object(BUILD_SNAPSHOT), 100)),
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
  relaunches: optional(clamped),
  os: optional(token),
  host: optional(token),
  verb: optional(
    oneOf(["spec", "design", "plan", "review", "verify", "implement"] as const)
  ),
  level: optional(oneOf(LEVELS)),
  outcome: optional(token),
  timingScope: optional(oneOf(["tool-calls"] as const)),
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
