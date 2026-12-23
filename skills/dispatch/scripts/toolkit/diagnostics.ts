import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { nodeErrorCode, stripBom } from "../lib/fs-ext.ts";
import { isRecord } from "../lib/json.ts";
import type { JsonObject } from "../lib/json.ts";
import { writeAtomic } from "../lib/node-fs-ext.ts";
import { isPlatformId } from "../lib/platform-registry.ts";
import type { PlatformId } from "../lib/platform-registry.ts";
import { loadPricing } from "../lib/pricing.ts";
import type { Pricer } from "../lib/pricing.ts";
import { statePath, stateRel } from "../lib/session-paths.ts";
import { readManifest } from "../lib/session.ts";
import { launchDigest } from "../lib/usage/dispatch-role.ts";
import type { LaunchRecord, LaunchScope } from "../lib/usage/dispatch-role.ts";
import {
  foldHostUsage,
  readHostRaw,
  hostSessionId,
  nodeHostUsageFs,
} from "../lib/usage/index.ts";
import type { AliasSerials } from "../lib/usage/index.ts";
import { readErrorReason, stageAt } from "../lib/usage/read.ts";
import {
  addCounters,
  COUNTER_KEYS,
  STAGE_ORDER,
  usageKey,
} from "../lib/usage/rows.ts";
import type {
  HostStage,
  HostUsageFacts,
  HostUsageResult,
  HostUsageRow,
  HostWindow,
  Milestone,
  PhaseMilestone,
  UsageRow,
} from "../lib/usage/rows.ts";
import {
  CAPTURE_FAILURE_SUFFIX,
  diagnosticSubject,
  diagnosticsEnabled,
  hostThreadOf,
  listCaptureRows,
} from "./diagnostics-capture.ts";
import {
  mergeModelUsage,
  recoveryRef,
  retroObservations,
  sanitizeFacts,
} from "./domain/diagnostics-gates.ts";
import { serializeDiagnostics } from "./domain/diagnostics-json.ts";
import { billedTokens } from "./domain/diagnostics-model.ts";
import { renderDiagnostics } from "./domain/diagnostics-render.ts";
import {
  CATEGORIES,
  completeDelegateResponses,
  DIAGNOSTIC_LIMITS,
  RETRO_REJECTIONS,
  reviewKey,
  yieldRowKey,
} from "./domain/diagnostics-types.ts";
import type {
  InvocationFacts,
  ModelUsage,
  RetroRejection,
  ReviewChoiceFacts,
  RoundWorkload,
  RunFacts,
  YieldRowFacts,
} from "./domain/diagnostics-types.ts";
import {
  FINDING_ID_SOURCE,
  liteNoteKeyPrefix,
  reviewKindOf,
  reviewSubject,
  reviewSubjectPrefix,
} from "./domain/ids.ts";
import { toPosixPath } from "./domain/relative-path.ts";
import {
  collectFindings,
  identityKey,
  matchFinding,
  parseReport,
} from "./domain/report.ts";
import { isOmittedRating } from "./domain/severity.ts";
import { stableValue } from "./domain/stable-value.ts";
import { ROUND_CAUSES, STEP_BACK_OUTCOMES } from "./domain/types.ts";
import type { Severity } from "./domain/types.ts";
import type { SlotOutcome } from "./fanout/state.ts";
import type { CliDeps, HandlerContext } from "./handler.ts";
import { verificationCycles } from "./integration-state.ts";
import { foldLedger } from "./ledger.ts";
import { present, textValue } from "./narrow.ts";
import { resultFilePattern, ToolError } from "./output.ts";
import { isAlternativeFix, isPhase, latest } from "./records.ts";
import type { Fold } from "./records.ts";
import {
  entriesOrEmpty,
  isFindingsFile,
  isRoundFile,
  isSlotOutcome,
  readStored,
  readStoredJson,
  reviewDirectory,
  reviewGenerationDirectory,
  reviewRoundDirectory,
  reviewSlotsDirectory,
  scanReviews,
} from "./review-state.ts";
import type { ReviewRound, StoredJson } from "./review-state.ts";
import { launches } from "./writers.ts";

// oxlint-disable-next-line eslint/complexity -- responder/model fallback chain spans slot state, roster entry, and configured model.
const invocation = (round: ReviewRound, slot: SlotOutcome) => {
  const target = round.roster.find((row) => row.slot === slot.slot);

  let responder:
    | NonNullable<Extract<SlotOutcome, { state: "done" }>["responder"]>
    | {
        platform: string;
        model: string | null;
        native: true;
        effort?: string;
      }
    | undefined;

  if (slot.state === "done") {
    ({ responder } = slot);
  } else if (
    slot.state === "native" &&
    slot.platform !== undefined &&
    slot.platform !== ""
  ) {
    const nativeModel =
      typeof slot.model === "string" ? slot.model : (slot.model?.[0] ?? null);

    responder = {
      platform: slot.platform,
      model: nativeModel,
      native: true,
      ...(slot.effort !== undefined && { effort: slot.effort }),
    };
  } else {
    responder = undefined;
  }

  const platform = responder?.platform ?? target?.platform ?? "unavailable";
  const responderModel = responder?.model;
  const configured = target?.model;

  const primary: unknown = Array.isArray(configured)
    ? configured[0]
    : configured;

  const targetModel = typeof primary === "string" ? primary : "unavailable";

  // A recorded responder names its own model: a null model means the reserve
  // ran unconfigured, never the logical target's model. The target fallback
  // applies only when no responder data exists.
  let model = targetModel;

  if (responder) {
    model =
      typeof responderModel === "string" && responderModel.trim()
        ? responderModel
        : "unavailable";
  }

  let surface: "native" | "cli";

  if (slot.state === "done") {
    if (responder) {
      surface = responder.native ? "native" : "cli";
    } else {
      surface = target?.native === true ? "native" : "cli";
    }
  } else if (slot.state === "native" || target?.native === true) {
    surface = "native";
  } else {
    surface = "cli";
  }

  const base = {
    phase: round.review,
    platform,
    model,
    launched: false,
    surface,
    slot: slot.slot,
    ...(surface === "native" &&
      responder?.effort !== undefined && { effort: responder.effort }),
  };

  if (slot.state === "done") {
    return { ...base, outcome: "ok" };
  }

  if (slot.state === "native") {
    return { ...base, outcome: "native-pending" };
  }

  return {
    ...base,
    outcome: typeof slot.cls === "string" ? slot.cls : "unknown",
  };
};

const reviewFacts = (round: ReviewRound, fold: Fold) => {
  const findings = round.findings?.findings;

  if (!findings) {
    return null;
  }

  let accepted = 0;
  let rejected = 0;
  const reraised = new Set<string>();
  let recurring = 0;
  let fixInduced = 0;

  const rulingOf = (id: string) =>
    fold.records.findLast(
      (record) =>
        record.kind === "ruling" &&
        record.data["subject"] === reviewSubject(round.review, id)
    )?.data["ruling"];

  for (const finding of findings) {
    const ruling = rulingOf(finding.id);

    if (ruling === "accepted") {
      accepted += 1;
    }

    if (ruling === "rejected") {
      rejected += 1;
    }

    if (finding.recurrence || finding.unresolved) {
      recurring += 1;
    }

    if (finding.origin === "fix-induced") {
      fixInduced += 1;
    }

    // Only a re-raise of a rejected finding is churn; an accepted or unruled finding returns by design.
    for (const earlier of [finding.recurrence?.of, finding.unresolved?.of]) {
      if (typeof earlier === "string" && rulingOf(earlier) === "rejected") {
        reraised.add(earlier);
      }
    }
  }

  const cause = ROUND_CAUSES.find(
    (primary) => primary === round.findings?.cause?.primary
  );

  return {
    phase: round.review,
    round: round.round,
    cap: round.cap,
    accepted,
    rejected,
    recurring,
    ...(reraised.size && { reraised: [...reraised] }),
    ...(cause && { cause }),
    ...(fixInduced > 0 && { fixInduced }),
  };
};

const CHOICE_SUBJECT =
  /^(?<kind>review|step-back):(?<review>[^:\s]+):(?<tail>[^:\s]+)$/u;

/** Reads rulings only, never `findings.json`, so a step-back for a round without a findings file still counts. */
const reviewChoiceFacts = (
  fold: Fold,
  keyOf: (review: string) => string
): ReviewChoiceFacts[] => {
  const reviews = new Map<
    string,
    { fixes: Map<string, unknown>; stepBacks: ReviewChoiceFacts["stepBacks"] }
  >();

  for (const record of fold.records) {
    const subject = record.kind === "ruling" ? record.data["subject"] : null;

    const { kind, review, tail } =
      (typeof subject === "string"
        ? CHOICE_SUBJECT.exec(subject)?.groups
        : undefined) ?? {};

    if (kind === undefined || review === undefined || tail === undefined) {
      continue;
    }

    const entry = reviews.get(review) ?? {
      fixes: new Map<string, unknown>(),
      stepBacks: [],
    };

    reviews.set(review, entry);

    if (kind === "review") {
      // NOTE: the latest ruling per finding wins, as in the accepted and rejected counts; a later non-accepted ruling clears the choice.
      entry.fixes.set(
        tail,
        record.data["ruling"] === "accepted" ? record.data["fix"] : undefined
      );
    } else {
      const outcome = STEP_BACK_OUTCOMES.find(
        (name) => name === record.data["ruling"]
      );

      if (outcome !== undefined) {
        entry.stepBacks.push({ round: Number(tail), outcome });
      }
    }
  }

  return [...reviews].flatMap(([review, { fixes, stepBacks }]) => {
    const choices = [...fixes.values()];
    const proposed = choices.filter((fix) => fix === "proposed").length;
    const alternative = choices.filter(isAlternativeFix).length;

    return proposed + alternative + stepBacks.length
      ? [{ phase: keyOf(review), proposed, alternative, stepBacks }]
      : [];
  });
};

/** A round plus every generation directory, so superseded invocations still map to their review. `slots` holds each generation's slot outcomes. */
type YieldRound = ReviewRound & {
  generations: { generation: number; subject: string; slots: SlotOutcome[] }[];
};

/** The first finding id a `duplicate` ruling's rationale names. */
const RATIONALE_FINDING = new RegExp(FINDING_ID_SOURCE, "u");

const SEVERITIES = ["MUST", "SHOULD", "CONSIDER"] as const;

/** A finding of one round generation, before its duplicate ruling or a later generation settles the issue it counts under. */
interface IssueDraft {
  key: string;
  severity: Severity;
  ruling?: "accepted" | "rejected";
  identity?: Parameters<typeof matchFinding>[0];
  rows: Set<string>;
  /** The issue this one repeats: its original when ruled `duplicate`, else the matching issue of a later generation. */
  next?: IssueDraft;
}

const modelName = (model: unknown) =>
  typeof model === "string" && model.trim() ? model : "unavailable";

/** A completed slot's parsed reply; `null` when the slot has none. */
const replyOf = (
  kind: ReturnType<typeof reviewKindOf>,
  outcome: SlotOutcome
) => {
  // NOTE: `isSlotOutcome` checks no field but the state, so a stored text may be missing.
  if (
    outcome.state !== "done" ||
    kind === undefined ||
    typeof outcome.text !== "string"
  ) {
    return null;
  }

  const parsed = parseReport({
    kind,
    source: outcome.slot,
    text: outcome.text,
  });

  return parsed.ok ? parsed : null;
};

/**
 * Reviewer rows and issues. A row is one platform, model and effort that launched or answered in a review round; an issue is one finding of one round generation.
 * Credit follows the attempt that answered: each source slot maps to its generation's responder, so a reserve or fallback credits its own model.
 */
// oxlint-disable-next-line eslint/complexity -- the fold branches per generation, ruling value, source kind and responder shape.
const reviewYieldFacts = (
  rounds: readonly YieldRound[],
  invocations: readonly InvocationFacts[],
  fold: Fold,
  reviewKeys: ReadonlyMap<string, string>
): Pick<RunFacts, "reviewYield" | "yieldIssues"> => {
  const rows = new Map<string, YieldRowFacts>();

  const rowOf = (
    row: Omit<YieldRowFacts, "attempts" | "rounds" | "raised">
  ) => {
    const found = rows.get(yieldRowKey(row)) ?? {
      ...row,
      attempts: [],
      rounds: 0,
      raised: { MUST: 0, SHOULD: 0, CONSIDER: 0 },
    };

    rows.set(yieldRowKey(row), found);

    return found;
  };

  const subjects = new Set(
    rounds.flatMap((round) => round.generations.map((g) => g.subject))
  );

  for (const i of invocations) {
    const native = i.surface === "native";

    if (
      i.subject === undefined ||
      !subjects.has(i.subject) ||
      !(native ? i.nativeState === "completed" : i.launched)
    ) {
      continue;
    }

    const {
      usage,
      usageSource,
      reportedModels,
      reportedModelAmbiguous,
      coverage,
      startMs,
      endMs,
    } = i;

    rowOf({
      kind: native ? "native" : "platform",
      platform: i.platform,
      model: i.model,
      effort: i.effort ?? null,
    }).attempts.push({
      ...(usage && { usage }),
      ...(usageSource && { usageSource }),
      ...(reportedModels && { reportedModels }),
      ...(reportedModelAmbiguous && { reportedModelAmbiguous }),
      ...(coverage && { coverage }),
      ...(startMs !== undefined && { startMs }),
      ...(endMs !== undefined && { endMs }),
    });
  }

  const toolRow = () =>
    yieldRowKey(
      rowOf({ kind: "tool", platform: "tool", model: null, effort: null })
    );

  // NOTE: a reserve serves its target slot, so the answering row follows the responder, not the slot's first model.
  // oxlint-disable-next-line eslint/complexity -- the answering row branches per responder, native flag, served attempt and roster fallback.
  const voiceOf = (
    round: YieldRound,
    generation: YieldRound["generations"][number],
    slot: string
  ) => {
    const outcome = generation.slots.find((value) => value.slot === slot);
    const responder = outcome?.state === "done" ? outcome.responder : undefined;
    const target = round.roster.find((value) => value.slot === slot);

    const native = responder
      ? responder.native
      : outcome?.state === "native" || target?.native === true;

    const served = native
      ? undefined
      : invocations.findLast(
          (i) =>
            i.subject === generation.subject &&
            i.surface === "cli" &&
            i.launched &&
            (i.targetSlot ?? i.slot) === slot &&
            (responder === undefined ||
              (i.platform === responder.platform &&
                (responder.model === null || i.model === responder.model)))
        );

    const platform =
      responder?.platform ?? served?.platform ?? target?.platform;

    if (platform === undefined || platform === "") {
      return [];
    }

    const rosterModel =
      typeof target?.model === "string" ? target.model : target?.model?.[0];

    return [
      yieldRowKey(
        rowOf({
          kind: native ? "native" : "platform",
          platform,
          model: modelName(
            responder
              ? (responder.model ?? served?.model)
              : (served?.model ?? rosterModel)
          ),
          effort: served?.effort ?? responder?.effort ?? null,
        })
      ),
    ];
  };

  // Raised counts each reply as its reviewer wrote it, before dedup and rulings.
  const answered = new Set<string>();

  for (const round of rounds) {
    const kind = reviewKindOf(round.review);

    for (const generation of round.generations) {
      for (const outcome of generation.slots) {
        if (outcome.state !== "done") {
          continue;
        }

        const reply = replyOf(kind, outcome);

        const drafts = [
          ...(reply?.findings ?? []),
          ...(reply?.repeats ?? []),
        ].filter((f) => !isOmittedRating(f.impact, f.trigger, f.category));

        for (const key of voiceOf(round, generation, outcome.slot)) {
          const row = present(rows.get(key), "yield row");
          const turn = `${key}\0${round.review}\0${round.round}`;

          if (!answered.has(turn)) {
            answered.add(turn);
            row.rounds += 1;
          }

          for (const draft of drafts) {
            row.raised[draft.severity] += 1;
          }
        }
      }
    }
  }

  const issues: IssueDraft[] = [];
  const current = new Map<string, IssueDraft>();
  const duplicates: { issue: IssueDraft; original: string | undefined }[] = [];

  for (const round of rounds) {
    const base = present(reviewKeys.get(round.review), "review key");
    const kind = reviewKindOf(round.review);
    const newer: IssueDraft[] = [];

    const rowsOf = (
      generation: YieldRound["generations"][number],
      sources: readonly string[]
    ) =>
      new Set(
        sources.flatMap((name) =>
          name === "tool" ? [toolRow()] : voiceOf(round, generation, name)
        )
      );

    for (const generation of round.generations.toSorted(
      (a, b) => b.generation - a.generation
    )) {
      const keyOf = (id: string) =>
        `${base}/${round.round}/g${generation.generation}/${id}`;

      if (generation.generation === round.generation) {
        for (const item of round.findings?.findings ?? []) {
          const severity = SEVERITIES.find((name) => name === item.severity);

          if (severity === undefined) {
            continue;
          }

          const subject = reviewSubject(round.review, item.id);

          const ruled = fold.records.findLast(
            (record) =>
              record.kind === "ruling" && record.data["subject"] === subject
          )?.data;

          const verdict = ruled?.["ruling"];
          const rationale = ruled?.["rationale"];

          const issue: IssueDraft = {
            key: keyOf(item.id),
            severity,
            rows: rowsOf(generation, item.sources ?? []),
            ...((verdict === "accepted" || verdict === "rejected") && {
              ruling: verdict,
            }),
            ...(isRecord(item) &&
              typeof item["locus"] === "string" &&
              typeof item["category"] === "string" &&
              typeof item["defect"] === "string" && {
                identity: {
                  locus: item["locus"],
                  category: item["category"],
                  text: item["defect"],
                  ...(Array.isArray(item["alternateTags"]) &&
                    item["alternateTags"].every(
                      (tag) => typeof tag === "string"
                    ) && { alternateTags: item["alternateTags"] }),
                },
              }),
          };

          if (verdict === "duplicate") {
            const original = RATIONALE_FINDING.exec(
              typeof rationale === "string" ? rationale : ""
            )?.[0];

            duplicates.push({
              issue,
              original:
                original === undefined
                  ? undefined
                  : reviewSubject(round.review, original),
            });
          }

          current.set(subject, issue);
          issues.push(issue);
          newer.push(issue);
        }

        continue;
      }

      // An earlier generation's findings exist only in its slot texts; the same filters as `finalizeRound` keep them.
      const collected = collectFindings(
        round.round,
        generation.slots.flatMap(
          (outcome) => replyOf(kind, outcome)?.findings ?? []
        )
      );

      const kept = new Set(
        collected
          .filter((f) => !isOmittedRating(f.impact, f.trigger, f.category))
          .map((f) => f.dupOf ?? f.id)
      );

      const earlier = collected
        .filter((f) => f.dupOf === undefined && kept.has(f.id))
        .map((f): IssueDraft => {
          const identity = identityKey(f);

          const next = newer.find(
            (candidate) =>
              candidate.identity !== undefined &&
              matchFinding(identity, candidate.identity)
          );

          return {
            key: keyOf(f.id),
            severity: f.severity,
            identity,
            rows: rowsOf(generation, f.sources),
            ...(next && { next }),
          };
        });

      issues.push(...earlier);
      newer.push(...earlier);
    }
  }

  let unresolved = 0;

  for (const { issue, original } of duplicates) {
    const next = original === undefined ? undefined : current.get(original);

    if (next === undefined || next === issue) {
      unresolved += 1;
    } else {
      issue.next = next;
    }
  }

  const canonicalOf = (issue: IssueDraft) => {
    const seen = new Set<IssueDraft>();
    let end = issue;

    while (end.next && !seen.has(end)) {
      seen.add(end);
      end = end.next;
    }

    return end;
  };

  const sorted = [...rows].toSorted(([a], [b]) => a.localeCompare(b));
  const index = new Map(sorted.map(([key], position) => [key, position]));

  const facts = issues.map((issue) => {
    const canonical = canonicalOf(issue);

    return {
      key: issue.key,
      canonical: canonical.key,
      severity: canonical.severity,
      ...(canonical.ruling && { ruling: canonical.ruling }),
      rows: [...issue.rows]
        .map((key) => present(index.get(key), "yield row"))
        .toSorted((a, b) => a - b),
    };
  });

  return {
    ...(rows.size > 0 && {
      reviewYield: { rows: sorted.map(([, row]) => row), issues: facts },
    }),
    ...(facts.length > 0 && {
      yieldIssues: {
        distinct: new Set(facts.map((issue) => issue.canonical)).size,
        unresolved,
      },
    }),
  };
};

const REVIEW_STAGES = STAGE_ORDER.filter(
  (stage) => stage === "delegate" || stage.endsWith(" review")
);

const isReviewStage = (name: string): name is HostStage =>
  REVIEW_STAGES.some((stage) => stage === name);

const captureStart = (run: RunFacts) =>
  present(run.capture, "capture clock").start;

const baseMilestones = (
  fold: Fold,
  captures: readonly RunFacts[],
  startMs: number
): Milestone[] => {
  const capturesOf = (name: string) =>
    captures.filter(
      (c) =>
        c.phases.some((p) => p.name === name) && c.capture?.start !== undefined
    );

  const [confirm] = fold.records
    .filter((r) => r.kind === "confirm")
    .map((r) => Date.parse(r.at))
    .filter(Number.isFinite)
    .toSorted((a, b) => a - b);

  if (confirm === undefined) {
    const [first] = captures
      .filter(
        (c) =>
          c.capture !== undefined && c.phases.some((p) => isReviewStage(p.name))
      )
      .toSorted((a, b) => captureStart(a) - captureStart(b));

    return [
      {
        stage: first?.phases.map((p) => p.name).find(isReviewStage) ?? "spec",
        atMs: startMs,
      },
    ];
  }

  const designs = capturesOf("design review");
  const plans = capturesOf("plan review");

  const stages: Milestone[] = [
    { stage: "spec", atMs: startMs },
    { stage: designs.length ? "design" : "plan", atMs: confirm },
  ];

  for (const name of ["design review", "plan review", "code review"] as const) {
    const [first] = capturesOf(name).toSorted(
      (a, b) => captureStart(a) - captureStart(b)
    );

    if (first) {
      stages.push({ stage: name, atMs: captureStart(first) });
    }
  }

  if (
    designs.length &&
    (plans.length ||
      fold.records.some(
        (r) => r.kind === "bind" && typeof r.data["plan"] === "string"
      ))
  ) {
    const ends = designs.flatMap((c) =>
      c.capture?.end === undefined ? [] : [c.capture.end]
    );

    if (ends.length) {
      stages.push({ stage: "plan", atMs: Math.max(...ends) });
    }
  }

  const [implementation] = fold.records
    .filter((r) => r.kind === "approval" || isPhase(r, "writer", "launched"))
    .map((r) => Date.parse(r.at))
    .filter(Number.isFinite)
    .toSorted((a, b) => a - b);

  if (implementation !== undefined) {
    stages.push({ stage: "implementation", atMs: implementation });
  }

  return stages.toSorted((a, b) => a.atMs - b.atMs);
};

/** Cycle intervals [brief, record] in ms, with overlapping or touching ones merged so `stageAt` sees one run. */
const verificationIntervals = (fold: Fold) => {
  const spans = verificationCycles(fold).flatMap((entry) => {
    const start = entry.start && Date.parse(entry.start.at);
    const end = entry.record && Date.parse(entry.record.at);

    return typeof entry.span === "object" &&
      entry.span.ms > 0 &&
      start !== undefined &&
      end !== undefined
      ? [{ start, end }]
      : [];
  });

  const merged: { start: number; end: number }[] = [];

  for (const span of spans.toSorted((a, b) => a.start - b.start)) {
    const last = merged.at(-1);

    if (last && span.start <= last.end) {
      last.end = Math.max(last.end, span.end);
    } else {
      merged.push({ ...span });
    }
  }

  return merged;
};

// SECTION: stage overlay
/** Verification intervals replace the base stage between their brief and record; the end milestone resumes the base stage. */
export const stageMilestones = (
  fold: Fold,
  captures: readonly RunFacts[],
  startMs: number
): Milestone[] => {
  const base = baseMilestones(fold, captures, startMs);
  const intervals = verificationIntervals(fold);

  if (!intervals.length) {
    return base;
  }

  return [
    ...base.filter(
      (m) => !intervals.some((i) => i.start <= m.atMs && m.atMs <= i.end)
    ),
    ...intervals.flatMap((i): Milestone[] => [
      { stage: "verification", atMs: i.start },
      { stage: stageAt(base, i.end), atMs: i.end },
    ]),
  ].toSorted((a, b) => a.atMs - b.atMs);
};

// Host milestone name for a round; the review hash keeps it within the phase key gate.
const roundPhase = (review: string, round: number) =>
  `round-${review.slice(7)}-${round}`;

// Raw `tool-action[-kind]` key; a killed capture has invocations but no phases yet.
const callKey = (capture: RunFacts) =>
  // oxlint-disable-next-line typescript/prefer-nullish-coalescing, typescript/strict-boolean-expressions -- empty phase keys fall through to the invocation phase.
  capture.phases[0]?.key || capture.invocations[0]?.phase || undefined;

/**
 * Each window closes at its last run, ruling or fix-review-lite note, before the next round starts.
 * A capture belongs to the window holding its start, so closed windows never change on a later render.
 */
const roundTimeline = (
  rounds: readonly YieldRound[],
  measured: readonly RunFacts[],
  reviewKeys: ReadonlyMap<string, string>,
  records: Fold["records"],
  invocations: readonly InvocationFacts[]
) => {
  const owner = new Map<
    string,
    { key: string; review: string; round: number }
  >();

  for (const round of rounds) {
    for (const generation of round.generations) {
      const key = present(reviewKeys.get(round.review), "review key");
      owner.set(generation.subject, {
        key,
        review: round.review,
        round: round.round,
      });
    }
  }

  const reviewRuns = measured.flatMap((capture) =>
    capture.capture !== undefined &&
    callKey(capture)?.startsWith("review-run-") === true
      ? [{ capture, start: capture.capture.start }]
      : []
  );

  const starts = new Map<
    string,
    { key: string; review: string; round: number; start: number }
  >();

  for (const { capture, start } of reviewRuns) {
    for (const entry of capture.invocations) {
      const who =
        entry.subject !== undefined && entry.subject !== ""
          ? owner.get(entry.subject)
          : undefined;

      if (!who) {
        continue;
      }

      const id = `${who.key}#${who.round}`;
      const known = starts.get(id);

      if (!known || start < known.start) {
        starts.set(id, { ...who, start });
      }
    }
  }

  const timeline = [...starts.values()].toSorted(
    (a, b) =>
      a.start - b.start || a.key.localeCompare(b.key) || a.round - b.round
  );

  const closes = timeline.map((round, index) => {
    const nextStart = timeline[index + 1]?.start ?? Infinity;
    let close = round.start;

    for (const { capture, start } of reviewRuns) {
      if (start < round.start || start >= nextStart) {
        continue;
      }

      const matched = capture.invocations.filter((candidate) => {
        const who =
          candidate.subject !== undefined && candidate.subject !== ""
            ? owner.get(candidate.subject)
            : undefined;

        return who?.key === round.key && who.round === round.round;
      });

      if (matched.length) {
        close = Math.max(
          close,
          capture.capture?.end ?? start,
          ...matched.map((hit) => hit.endMs ?? start)
        );
      }
    }

    for (const record of records) {
      const at = Date.parse(record.at);

      if (!(at >= round.start && at < nextStart)) {
        continue;
      }

      const subject: unknown = record.data["subject"];

      if (
        (record.kind === "ruling" &&
          typeof subject === "string" &&
          subject.startsWith(reviewSubjectPrefix(round.review))) ||
        (record.kind === "note" &&
          record.key.startsWith(liteNoteKeyPrefix(round.review, round.round)))
      ) {
        close = Math.max(close, at);
      }
    }

    return Math.min(close, nextStart - 1);
  });

  const activity = new Map<
    number,
    { calls: Map<string, number>; captures: RunFacts[] }
  >();

  for (const capture of measured) {
    const start = capture.capture?.start;

    if (start === undefined) {
      continue;
    }

    const index = timeline.findLastIndex((round) => round.start <= start);

    if (index === -1 || start > present(closes[index], "window close")) {
      continue;
    }

    const entry = activity.get(index) ?? {
      calls: new Map<string, number>(),
      captures: [],
    };

    entry.captures.push(capture);
    const key = callKey(capture);

    if (key !== undefined) {
      entry.calls.set(key, (entry.calls.get(key) ?? 0) + 1);
    }

    activity.set(index, entry);
  }

  const reviewerTurnsFor = (round: YieldRound) => {
    const activeSlots = round.roster.filter((s) => s.reserve !== true);

    const currentSubject = round.generations.find(
      (g) => g.generation === round.generation
    )?.subject;

    let total = 0;
    let measuredLaunches = 0;
    let unmeasured = 0;

    for (const s of activeSlots) {
      const isNative =
        s.native === true ||
        round.slots.some(
          (o) =>
            o.slot === s.slot &&
            (o.state === "native" ||
              (o.state === "done" && o.responder?.native === true))
        ) ||
        invocations.some(
          (i) =>
            i.subject === currentSubject &&
            i.surface === "native" &&
            (i.targetSlot ?? i.slot) === s.slot
        );

      const cliInvocations = invocations.filter(
        (i) =>
          i.subject === currentSubject &&
          i.surface === "cli" &&
          i.launched &&
          (i.targetSlot ?? i.slot) === s.slot
      );

      // A native slot is one reviewer run that no capture measures; each CLI launch is one more run.
      if (isNative) {
        unmeasured += 1;
      }

      for (const inv of cliInvocations) {
        const turns =
          inv.usage?.turns ??
          completeDelegateResponses(inv)?.reduce(
            (sum, response) => sum + response.observed,
            0
          );

        if (turns === undefined) {
          unmeasured += 1;
        } else {
          total += turns;
          measuredLaunches += 1;

          // An unrecorded step leaves the launch's measured turns a lower bound.
          if (inv.coverage?.includes("unrecorded steps") === true) {
            unmeasured += 1;
          }
        }
      }
    }

    return {
      ...(measuredLaunches > 0 && { reviewerTurns: total }),
      ...(unmeasured > 0 && { reviewerTurnsUnmeasured: unmeasured }),
    };
  };

  const capturesByRound = new Map<string, RunFacts[]>();

  const rows = rounds.map((round) => {
    const review = present(reviewKeys.get(round.review), "review key");

    const index = timeline.findIndex(
      (t) => t.key === review && t.round === round.round
    );

    const kind = reviewKindOf(round.review);

    const row: RoundWorkload = {
      review,
      ...(kind && { kind }),
      round: round.round,
      ...reviewerTurnsFor(round),
    };

    if (index === -1) {
      return row;
    }

    const entry = activity.get(index);
    capturesByRound.set(`${review}#${round.round}`, entry?.captures ?? []);

    const phases = [...(entry?.calls ?? [])]
      .map(([key, count]) => ({ key, count }))
      .toSorted((a, b) => b.count - a.count || a.key.localeCompare(b.key));

    return {
      ...row,
      calls: { total: phases.reduce((sum, p) => sum + p.count, 0), phases },
    };
  });

  return {
    rows,
    capturesByRound,
    roundPhases: timeline.flatMap((t, i): PhaseMilestone[] => [
      { phase: roundPhase(t.key, t.round), atMs: t.start },
      { phase: "outside", atMs: present(closes[i], "window close") + 1 },
    ]),
  };
};

// A transcript of another host session must not take its model from the rendering host's model variables.
const RENDERING_HOST_MODEL_ENV: ReadonlySet<string> = new Set([
  "ANTIGRAVITY_MODEL",
  "GEMINI_MODEL",
]);

type HostInput = Parameters<typeof readHostRaw>[1];

const hostUsageInput = (
  deps: CliDeps,
  input: Omit<HostInput, "home" | "env"> & { otherSession?: true }
): HostInput => {
  const { otherSession, ...query } = input;

  const home =
    (process.platform === "win32"
      ? (deps.env["USERPROFILE"] ?? deps.env["HOME"])
      : (deps.env["HOME"] ?? deps.env["USERPROFILE"])) ?? os.homedir();

  return {
    ...query,
    home,
    env: (name) =>
      otherSession === true && RENDERING_HOST_MODEL_ENV.has(name)
        ? undefined
        : deps.env[name],
  };
};

// SECTION: host sessions

/** One host session of the rendered Dispatch session; its captures bound the usage window. */
interface HostSession {
  kind: "env" | "known" | "unread";
  platform: PlatformId | null;
  /** The raw host id stays in this render: records, facts and reports never hold it. */
  id?: string;
  /** A capture named this session's id, so a missing transcript is a lost session, not an absent one. */
  idCaptured: boolean;
  captures: RunFacts[];
}

/** What one run's host read leaves for a report that holds several runs. Fingerprints stay in memory and never render. */
export interface HostReadLog {
  /** The span of each host session the read consumed in full. */
  windows: HostWindow[];
  /** The run-independent identity of each raw row the run keeps. */
  fingerprints: Set<string>;
}

export const newHostReadLog = (): HostReadLog => ({
  windows: [],
  fingerprints: new Set(),
});

/** One raw row's identity across runs: its platform, its actor (a transcript or thread; the session when the platform names none), time, model, effort and counters. */
const fingerprintOf = (
  platform: PlatformId | null,
  hostId: string | undefined,
  row: UsageRow
) =>
  JSON.stringify([
    platform,
    row.responseActor ?? hostId,
    row.atMs,
    row.model,
    row.effort,
    ...COUNTER_KEYS.map((key) => row[key]),
  ]);

/** Per run, how many of its rows another run also holds. */
export const rowsInSeveralRuns = (logs: readonly HostReadLog[]) => {
  const holders = new Map<string, number>();

  for (const { fingerprints } of logs) {
    for (const fingerprint of fingerprints) {
      holders.set(fingerprint, (holders.get(fingerprint) ?? 0) + 1);
    }
  }

  return logs.map(
    ({ fingerprints }) =>
      [...fingerprints].filter(
        (fingerprint) => (holders.get(fingerprint) ?? 0) > 1
      ).length
  );
};

interface SessionUsage {
  session: HostSession;
  facts: HostUsageFacts;
  roundRows?: HostUsageRow[];
}

const hostPlatform = (host: string | undefined) =>
  host !== undefined && isPlatformId(host) ? host : null;

const sessionKey = (...parts: unknown[]) => JSON.stringify(parts);

const newHostSession = (
  kind: HostSession["kind"],
  platform: PlatformId | null,
  id?: string
): HostSession => ({
  kind,
  platform,
  ...(id !== undefined && { id }),
  idCaptured: false,
  captures: [],
});

/**
 * Resolves the host sessions of a render: the env session, sessions named by a captured id, and sessions only a hash or platform names, which cannot be read.
 * The env session counts only when it owns a capture or no capture names a host, so a re-render from another conversation adds none of that conversation's cost.
 * Records follow that order, with named sessions by first capture start.
 */
const hostSessionsOf = (
  session: string,
  captures: readonly RunFacts[],
  env: { platform: PlatformId | null; id: string | undefined },
  envOnly: boolean
) => {
  const known = new Map<string, HostSession>();
  const unread = new Map<string, HostSession>();
  const owner = new Map<RunFacts, HostSession>();
  const envSession = newHostSession("env", env.platform, env.id);

  if (env.id !== undefined) {
    known.set(sessionKey(env.platform, env.id), envSession);
  }

  for (const capture of captures) {
    if (capture.host !== undefined && capture.hostId !== undefined) {
      const platform = hostPlatform(capture.host);
      const key = sessionKey(platform, capture.hostId);

      const found =
        known.get(key) ?? newHostSession("known", platform, capture.hostId);

      found.idCaptured = true;
      known.set(key, found);
    }
  }

  const unreadOf = (capture: RunFacts) => {
    const key = sessionKey(capture.host, capture.hostThread);

    const found =
      unread.get(key) ?? newHostSession("unread", hostPlatform(capture.host));

    unread.set(key, found);

    return found;
  };

  // NOTE: Captures written before host tracking hold no host fields and belong to the rendering host, as before.
  const anyThread = captures.some((c) => c.hostThread !== undefined);

  const ownerOf = (capture: RunFacts) => {
    if (capture.host !== undefined && capture.hostId !== undefined) {
      return known.get(sessionKey(hostPlatform(capture.host), capture.hostId));
    }

    if (capture.hostThread !== undefined) {
      const platform = hostPlatform(capture.host);

      return (
        [...known.values()].find(
          (s) =>
            s.platform !== null &&
            s.platform === platform &&
            s.id !== undefined &&
            hostThreadOf(s.platform, s.id, session) === capture.hostThread
        ) ?? unreadOf(capture)
      );
    }

    if (
      !anyThread &&
      (capture.host === undefined || capture.host === env.platform)
    ) {
      return envSession;
    }

    return capture.host === undefined ? undefined : unreadOf(capture);
  };

  for (const capture of captures) {
    const owned = ownerOf(capture);

    if (owned) {
      owned.captures.push(capture);
      owner.set(capture, owned);
    }
  }

  const firstStart = (s: HostSession) =>
    Math.min(...s.captures.map((c) => c.capture?.start ?? Infinity));

  const withEnv =
    envOnly ||
    !captures.some((c) => c.host !== undefined) ||
    (env.id !== undefined && envSession.captures.length > 0);

  const order = envOnly
    ? [envSession]
    : [
        ...(withEnv ? [envSession] : []),
        ...[...known.values()]
          .filter((s) => s.kind === "known")
          .toSorted((a, b) => firstStart(a) - firstStart(b) || 0),
        ...unread.values(),
      ];

  return { order, owner, envSession: withEnv ? envSession : undefined };
};

const UNREAD_REASON =
  /^(?:host id file missing|zstd unavailable|transcript over size cap|read-error:.+)$/u;

/** One host session's read: its window end, its raw result, and the facts of a session that cannot be read at all. */
interface HostSlot {
  session: HostSession;
  endMs: number;
  raw: HostUsageResult;
  unreadable?: SessionUsage;
}

/** Logs what the slots read for a report of several runs: each window, and the fingerprints of its rows unless a parent absorbed the slot. A session whose read failed owns no row, so a later run keeps its spend. */
const logReads = (
  log: HostReadLog | undefined,
  slots: readonly HostSlot[],
  startMs: number,
  absorbed: ReadonlyMap<number, number>
) => {
  if (log === undefined) {
    return;
  }

  for (const [index, { session, endMs, raw, unreadable }] of slots.entries()) {
    if (
      unreadable !== undefined ||
      raw.unavailable !== undefined ||
      session.id === undefined
    ) {
      continue;
    }

    log.windows.push({
      platform: session.platform,
      hostId: session.id,
      startMs,
      endMs,
    });

    if (!absorbed.has(index)) {
      for (const row of raw.rows) {
        log.fingerprints.add(fingerprintOf(session.platform, session.id, row));
      }
    }
  }
};

/**
 * Reads the host sessions and folds the kept ones in order, so a later session's response labels start after the earlier ones' labels.
 * A session that an other session of its platform lists as a descendant is absorbed: its transcript already sits in that parent's read, so it is not a host session of its own.
 * The parent's window grows to the absorbed sessions' ends and its read repeats, since a window can reveal more descendants; `absorbed` maps each absorbed session to its kept root.
 */
const readHostSessions = (
  sessions: readonly HostSession[],
  run: {
    deps: CliDeps;
    startMs: number;
    stages: readonly Milestone[];
    phases: readonly PhaseMilestone[];
    launches: readonly LaunchRecord[];
    sessionName: string;
    parentLaunches?: LaunchScope | undefined;
    excludeWindows?: readonly HostWindow[] | undefined;
    log?: HostReadLog | undefined;
    roundPhases: readonly PhaseMilestone[];
  }
) => {
  const inputOf = (session: HostSession, endMs: number) =>
    hostUsageInput(run.deps, {
      startMs: run.startMs,
      endMs,
      stages: run.stages,
      phases: run.phases,
      launches: run.launches,
      sessionName: run.sessionName,
      parentLaunches: run.parentLaunches,
      excludeWindows: run.excludeWindows,
      ...(run.roundPhases.length > 0 && { roundPhases: run.roundPhases }),
      ...(session.kind === "known" &&
        session.id !== undefined && {
          sessionId: session.id,
          otherSession: true as const,
        }),
    });

  const readRaw = (session: HostSession, endMs: number): HostUsageResult => {
    try {
      return readHostRaw(
        session.platform,
        inputOf(session, endMs),
        run.deps.hostUsageFs ?? nodeHostUsageFs
      );
    } catch (error) {
      return { rows: [], unavailable: readErrorReason(error) };
    }
  };

  // SECTION: raw reads

  const slots = sessions.map((session): HostSlot => {
    const { platform } = session;
    const none = { session, endMs: run.startMs, raw: { rows: [] } };

    if (session.kind === "unread") {
      return {
        ...none,
        unreadable: {
          session,
          facts: {
            platform,
            rows: [],
            unavailable: "host id not captured",
            agentsDropped: false,
          },
        },
      };
    }

    if (!Number.isFinite(run.startMs)) {
      return {
        ...none,
        unreadable: {
          session,
          facts: { platform, rows: [], unavailable: "invalid session start" },
        },
      };
    }

    const ends = session.captures.flatMap((c) => {
      const end = c.capture?.end ?? c.capture?.start;

      return end === undefined ? [] : [end];
    });

    let endMs = run.deps.clock();

    if (session.kind === "known") {
      endMs = ends.length ? Math.max(...ends) : run.startMs;
    }

    return { session, endMs, raw: readRaw(session, endMs) };
  });

  // SECTION: absorption

  const indexOfId = new Map<string, number>();

  for (const [index, { session, unreadable }] of slots.entries()) {
    if (unreadable === undefined && session.id !== undefined) {
      indexOfId.set(sessionKey(session.platform, session.id), index);
    }
  }

  const parentOf = new Map<number, number>();
  // A parent whose extended read failed claims no more: its descendants stay host sessions rather than lose their tokens.
  const barred = new Set<number>();

  const rootOf = (index: number) => {
    let root = index;

    while (parentOf.has(root)) {
      root = present(parentOf.get(root), "parent");
    }

    return root;
  };

  for (let changed = true; changed;) {
    changed = false;

    for (const [index, { session, raw }] of slots.entries()) {
      if (raw.unavailable !== undefined || barred.has(index)) {
        continue;
      }

      for (const id of raw.childSessionIds ?? []) {
        const child = indexOfId.get(sessionKey(session.platform, id));

        // The first parent in session order wins; a link that closes a cycle is skipped.
        if (
          child !== undefined &&
          child !== index &&
          !parentOf.has(child) &&
          rootOf(index) !== child
        ) {
          parentOf.set(child, index);
        }
      }
    }

    const reach = new Map<number, number>();

    for (const child of parentOf.keys()) {
      const root = rootOf(child);

      reach.set(
        root,
        Math.max(reach.get(root) ?? 0, present(slots[child], "slot").endMs)
      );
    }

    for (const [root, endMs] of reach) {
      const slot = present(slots[root], "slot");

      if (endMs <= slot.endMs) {
        continue;
      }

      const raw = readRaw(slot.session, endMs);

      if (raw.unavailable === undefined) {
        slots[root] = { ...slot, endMs, raw };
        changed = true;
      } else {
        barred.add(root);
        changed = true;

        const group = [...parentOf.keys()].filter(
          (child) => rootOf(child) === root
        );

        for (const child of group) {
          parentOf.delete(child);
        }
      }
    }
  }

  // SECTION: fold

  let aliasStart: AliasSerials = { host: 0, subagent: 0 };

  logReads(run.log, slots, run.startMs, parentOf);

  const reads = slots.flatMap(
    ({ session, endMs, raw, unreadable }, index): SessionUsage[] => {
      if (unreadable !== undefined) {
        return [unreadable];
      }

      if (parentOf.has(index)) {
        return [];
      }

      const { aliasNext, roundRows, ...facts } = foldHostUsage(
        session.platform,
        { ...inputOf(session, endMs), aliasStart },
        raw
      );

      aliasStart = aliasNext;

      return [{ session, facts, ...(roundRows && { roundRows }) }];
    }
  );

  const absorbed = new Map<HostSession, HostSession>(
    [...parentOf.keys()].map((index) => [
      present(slots[index], "slot").session,
      present(slots[rootOf(index)], "slot").session,
    ])
  );

  // An absorbed session's subagents already sit in its root's read.
  const spans = slots.flatMap(({ raw }, index) =>
    parentOf.has(index) ? [] : (raw.subagentSpans ?? [])
  );

  return { reads, absorbed, spans };
};

/** Host sessions that recorded work but yielded no host usage: hash-only or host-only captures, and captured ids whose transcript is missing or unreadable. */
const unreadHostSessionCount = (reads: readonly SessionUsage[]) =>
  reads.filter(
    ({ session, facts }) =>
      session.kind === "unread" ||
      (session.idCaptured &&
        facts.unavailable !== undefined &&
        UNREAD_REASON.test(facts.unavailable) &&
        !facts.rows.some((row) => row.role === "host"))
  ).length;

/** The rows' counters per `model#effort`, and whether reasoning sits in output when every row agrees; a row without bands drops the bands of its key, since a partial band split would misprice. */
const hostModelsOf = (rows: readonly HostUsageRow[]) => {
  const models = new Map<string, ModelUsage>();

  for (const row of rows) {
    const usage: ModelUsage = {
      ...addCounters({ input: 0, output: 0 }, row),
      ...(row.bands && { bands: row.bands }),
      ...(row.turns !== undefined && { turns: row.turns }),
      ...(row.toolCalls !== undefined && { toolCalls: row.toolCalls }),
      ...(row.toolTurns !== undefined && { toolTurns: row.toolTurns }),
    };

    const key = usageKey(row.model, row.effort);
    const current = models.get(key);
    models.set(key, current ? mergeModelUsage(current, usage) : usage);
  }

  const reasoningInOutput = rows[0]?.reasoningInOutput;

  return {
    ...(models.size > 0 && { hostModels: Object.fromEntries(models) }),
    ...(reasoningInOutput !== undefined &&
      rows.every((r) => r.reasoningInOutput === reasoningInOutput) && {
        hostReasoningInOutput: reasoningInOutput,
      }),
  };
};

/** A round takes the host tokens of the one session that ran all its captures; a round that spans sessions or reaches an unread one keeps none. */
const withHostRoundTokens = (
  rows: readonly RoundWorkload[],
  capturesByRound: ReadonlyMap<string, readonly RunFacts[]>,
  owner: ReadonlyMap<RunFacts, HostSession>,
  reads: readonly SessionUsage[],
  envSession: HostSession | undefined
) =>
  rows.map((row) => {
    if (!row.calls) {
      return row;
    }

    const captures = capturesByRound.get(`${row.review}#${row.round}`) ?? [];
    const owners = new Set(captures.map((c) => owner.get(c)));
    const [session] = captures.length > 0 ? owners : [envSession];
    const usage = reads.find((read) => read.session === session);

    if (
      owners.size > 1 ||
      usage?.roundRows === undefined ||
      usage.facts.unavailable !== undefined
    ) {
      return row;
    }

    const phase = roundPhase(row.review, row.round);
    const mine = usage.roundRows.filter((r) => r.phase === phase);

    return {
      ...row,
      hostTokens: mine.reduce(
        (sum, r) => sum + billedTokens(r, r.reasoningInOutput),
        0
      ),
      ...hostModelsOf(mine),
      ...(Object.keys(usage.facts.notes?.host ?? {}).length === 0 &&
        mine.every((r) => r.turns !== undefined) && {
          hostTurns: mine.reduce((sum, r) => sum + (r.turns ?? 0), 0),
        }),
    };
  });

interface RetroRead {
  retroState: NonNullable<RunFacts["retroState"]>;
  observations?: unknown;
}

/** A verb from the artifacts alone: writer tasks, then the latest bind's plan or design, then review rounds, verification cycles, a confirmed or bound spec. */
const verbOf = (
  fold: Fold,
  tasked: boolean,
  reviewed: boolean,
  verified: boolean
): RunFacts["verb"] => {
  if (tasked) {
    return "implement";
  }

  const bind = latest(fold, "bind")?.data;

  const bound = (kind: "spec" | "plan" | "design") =>
    typeof bind?.[kind] === "string" && bind[kind] !== "";

  // A plan session binds spec, plan and design together, so plan precedes design.
  if (bound("plan")) {
    return "plan";
  }

  if (bound("design")) {
    return "design";
  }

  if (reviewed) {
    return "review";
  }

  if (verified) {
    return "verify";
  }

  return bound("spec") || fold.records.some((r) => r.kind === "confirm")
    ? "spec"
    : undefined;
};

const readRetro = (file: string): RetroRead => {
  try {
    const observations: unknown = JSON.parse(
      stripBom(fs.readFileSync(file, "utf-8"))
    );

    let retroState: RetroRead["retroState"] = "invalid";

    if (Array.isArray(observations)) {
      retroState = observations.length ? "collected" : "empty";
    }

    return { retroState, observations };
  } catch (error) {
    if (nodeErrorCode(error) === "ENOENT") {
      return { retroState: "missing" };
    }

    return {
      retroState: error instanceof SyntaxError ? "malformed" : "unreadable",
    };
  }
};

const isPositiveInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1;

const aggregateOutcome = (values: (string | undefined)[]) => {
  const known = [
    ...new Set(values.filter((v): v is string => v !== undefined)),
  ].toSorted();

  let outcome: string | undefined;

  const [only] = known;

  if (known.length === 1) {
    outcome = only;
  } else if (known.length) {
    outcome = "mixed";
  } else {
    outcome = undefined;
  }

  return outcome;
};

const nativeRank = (row: InvocationFacts) => {
  if (row.nativeState === "completed") {
    return 3;
  }

  if (row.nativeState === "invalid" || row.nativeState === "failed") {
    return 2;
  }

  return 1;
};

const matchesPhysical = (
  capture: InvocationFacts | undefined,
  row: InvocationFacts
) =>
  capture?.surface === "native" &&
  capture.platform === row.platform &&
  capture.model === row.model &&
  capture.effort === row.effort;

// Rows lacking any of subject, slot or start have no identity, so they are never treated as repeats.
const launchIdentityOf = (row: InvocationFacts) =>
  row.subject === undefined ||
  row.slot === undefined ||
  row.startMs === undefined
    ? undefined
    : [row.subject, row.slot, row.startMs].join("|");

const isCaptureStart = (start: unknown): start is number =>
  typeof start === "number" &&
  Number.isFinite(start) &&
  start > 0 &&
  start <= 8_640_000_000_000_000;

/** Only a completed capture records its end. */
const recordedEndOf = (capture: NonNullable<RunFacts["capture"]>) =>
  capture.state === "completed" ? capture.end : undefined;

/** Earliest valid start to latest recorded end; a capture without a valid start, corrupt or not, adds no time. A lower bound when a capture with the latest start has no end. */
const captureSpanOf = (
  captures: readonly RunFacts[]
): RunFacts["captureSpan"] => {
  const timed = captures.flatMap((run) =>
    run.capture && isCaptureStart(run.capture.start) ? [run.capture] : []
  );

  const ends = timed.flatMap((capture) => recordedEndOf(capture) ?? []);

  if (ends.length === 0) {
    return undefined;
  }

  const start = Math.min(...timed.map((capture) => capture.start));
  const end = Math.max(...ends);
  const latestStart = Math.max(...timed.map((capture) => capture.start));

  const open = timed.some(
    (capture) =>
      capture.start === latestStart && recordedEndOf(capture) === undefined
  );

  return end < start
    ? undefined
    : { start, end, ...(open && { lowerBound: true as const }) };
};

/** The shape a stored capture body needs before any fact is read from it; others count as corrupt. */
export const isCaptureShape = (
  raw: unknown
): raw is JsonObject &
  Record<"phases" | "invocations" | "reviews", unknown[]> =>
  isRecord(raw) &&
  Array.isArray(raw["phases"]) &&
  Array.isArray(raw["invocations"]) &&
  Array.isArray(raw["reviews"]);

/** The rendering host's context; `envOnly` reads only the rendering host's session and adds no unread records. */
export interface HostRenderContext {
  manifest: HandlerContext["manifest"];
  deps: CliDeps;
  envOnly?: true;
  /** Spans of host sessions that other runs of the same report count; this run drops the rows inside them. */
  excludeWindows?: readonly HostWindow[];
  /** Filled with what this run read, for a report that holds several runs. */
  readLog?: HostReadLog;
}

/** The launch scope of an increment's design session: the `child-orchestrator` records of its captures under the design folder name; `undefined` for any other session or an unreadable design. */
const designScopeOf = (
  fold: Fold,
  { manifest }: HostRenderContext
): LaunchScope | undefined => {
  const bound = latest(fold, "bind")?.data["design"];

  if (manifest.increment === undefined || typeof bound !== "string" || !bound) {
    return undefined;
  }

  const dir = path.dirname(path.resolve(manifest.repositoryRoot, bound));

  try {
    const orchestrations = listCaptureRows(dir).flatMap(({ body }) =>
      isCaptureShape(body)
        ? (sanitizeFacts(body).launches ?? []).filter(
            (launch) => launch.role === "child-orchestrator"
          )
        : []
    );

    return orchestrations.length > 0
      ? { sessionName: path.basename(dir), launches: orchestrations }
      : undefined;
  } catch {
    return undefined;
  }
};

/** Writes onto each native slot's invocation the span of the one host subagent whose first prompt names the slot's prompt file; zero or several matches leave the slot untimed. */
const nativeSpansOf = (
  session: string,
  rounds: readonly YieldRound[],
  spans: readonly { files: string[]; startMs: number; endMs: number }[],
  invocations: InvocationFacts[]
) => {
  for (const round of rounds) {
    const generation = reviewGenerationDirectory(
      reviewRoundDirectory(reviewDirectory(session, round.review), round.round),
      round.generation
    );

    const subject = diagnosticSubject(generation);

    for (const { slot } of round.roster) {
      const files = new Set(
        ["md", "native.md"].map((suffix) =>
          launchDigest(
            toPosixPath(
              path.relative(
                session,
                path.join(generation, "prompts", `${slot}.${suffix}`)
              )
            )
          )
        )
      );

      const named = spans.filter((span) =>
        span.files.some((file) => files.has(file))
      );

      const [only] = named;

      if (named.length !== 1 || only === undefined) {
        continue;
      }

      for (const [index, row] of invocations.entries()) {
        if (
          row.surface === "native" &&
          row.subject === subject &&
          (row.targetSlot ?? row.slot) === slot
        ) {
          invocations[index] = {
            ...row,
            startMs: only.startMs,
            endMs: only.endMs,
          };
        }
      }
    }
  }
};

/** Builds optional facts independently of the strict walkthrough reader. */
// oxlint-disable-next-line eslint/complexity -- collection branches per review-directory walk, read failure class, and host-context presence.
export const sessionFacts = (
  session: string,
  fold: Fold,
  outcome: string,
  hostContext?: HostRenderContext
): RunFacts => {
  const collection = {
    completed: 0,
    partial: 0,
    corrupt: 0,
    unreadable: 0,
    incomplete: 0,
    storageFailed: 0,
  };

  const issue = (key: keyof typeof collection) => {
    collection[key] = Math.min(1_000_000, collection[key] + 1);
  };

  const captureRows = () => {
    try {
      return listCaptureRows(session).toSorted((a, b) =>
        a.name.localeCompare(b.name)
      );
    } catch {
      issue("unreadable");

      return [];
    }
  };

  // A missing file reads as null, which no stored-shape guard accepts.
  const counted = (stored: StoredJson) => {
    if (stored.state === "ok") {
      return stored.value;
    }

    if (stored.state === "missing") {
      return null;
    }

    issue(stored.state === "malformed" ? "corrupt" : "unreadable");

    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the parsed and unreadable branches.
    return undefined;
  };

  const scan = scanReviews(session);

  // Earlier generations hold the findings of a re-run round; `scanReviews` reads only the current one.
  const earlierSlots = (roundDir: string, generation: number) => {
    const directory = reviewSlotsDirectory(roundDir, generation);

    try {
      return entriesOrEmpty(directory)
        .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
        .toSorted((a, b) => a.name.localeCompare(b.name))
        .flatMap((entry) => {
          const slot = counted(readStored(path.join(directory, entry.name)));

          return isSlotOutcome(slot) ? [slot] : [];
        });
    } catch {
      issue("unreadable");

      return [];
    }
  };

  for (const _ of scan.unreadable) {
    issue("unreadable");
  }

  const rounds: YieldRound[] = [];

  for (const scanned of scan.rounds) {
    const round = counted(scanned.round);

    if (round === undefined) {
      continue;
    }

    if (!isRoundFile(round)) {
      issue("corrupt");
      continue;
    }

    const slots: SlotOutcome[] = [];

    for (const file of scanned.slots) {
      const slot = counted(file);

      if (slot === undefined) {
        continue;
      }

      if (
        !isSlotOutcome(slot) ||
        !round.roster.some((r) => r.slot === slot.slot)
      ) {
        issue("corrupt");
        continue;
      }

      slots.push(slot);
    }

    const findings = counted(scanned.findings);

    if (
      findings !== undefined &&
      findings !== null &&
      !isFindingsFile(findings)
    ) {
      issue("corrupt");
    }

    rounds.push({
      review: scanned.review,
      round: round.round,
      cap: round.cap,
      generation: round.generation,
      roster: round.roster,
      slots,
      findings: isFindingsFile(findings) ? findings : null,
      generations: scanned.generations.map((generation) => ({
        generation,
        subject: diagnosticSubject(
          reviewGenerationDirectory(scanned.dir, generation)
        ),
        slots:
          generation === round.generation
            ? slots
            : earlierSlots(scanned.dir, generation),
      })),
    });
  }

  rounds.sort((a, b) => a.review.localeCompare(b.review) || a.round - b.round);
  const measured: RunFacts[] = [];
  const storageFailures = new Map<string, number>();
  const recoverySelections: NonNullable<RunFacts["recoverySelections"]> = [];
  const recoveryExecutions: NonNullable<RunFacts["recoveryExecutions"]> = [];

  for (const { name, body: raw } of captureRows()) {
    if (
      isRecord(raw) &&
      raw["kind"] === "storage-failure" &&
      name.endsWith(`.json${CAPTURE_FAILURE_SUFFIX}`)
    ) {
      const failures = raw["count"];

      if (isPositiveInteger(failures)) {
        const captureName = name.slice(0, -CAPTURE_FAILURE_SUFFIX.length);
        storageFailures.set(
          captureName,
          Math.max(
            storageFailures.get(captureName) ?? 0,
            Math.min(1_000_000, failures)
          )
        );
      } else {
        issue("corrupt");
      }

      continue;
    }

    if (!isCaptureShape(raw)) {
      issue("corrupt");
      continue;
    }

    const capture = sanitizeFacts(raw);
    measured.push(capture);

    if (
      !capture.capture ||
      capture.capture.state !== "completed" ||
      capture.capture.end === undefined
    ) {
      issue("incomplete");
    } else {
      issue("completed");
      const ref = name.slice(0, -5);

      if (
        capture.recoverySelection &&
        recoveryRef(ref) &&
        capture.phases.some(
          (p) => p.key === "status-show" && p.outcome === "ok"
        )
      ) {
        recoverySelections.push({ ...capture.recoverySelection, ref });
      }

      if (capture.recoveryExecution) {
        recoveryExecutions.push(capture.recoveryExecution);
      }
    }

    storageFailures.set(
      name,
      Math.max(
        storageFailures.get(name) ?? 0,
        capture.capture?.storageFailed ?? 0
      )
    );
  }

  // Capture names are random; order by capture clock so a retry's later attempt wins, then by content for determinism.
  measured.sort(
    (a, b) =>
      (a.capture?.start ?? 0) - (b.capture?.start ?? 0) ||
      stableValue(a).localeCompare(stableValue(b))
  );
  const phases = new Map<string, RunFacts["phases"][number]>();
  const phaseBySubject = new Map<string, string>();
  const roundBySubject = new Map<string, number>();
  const reviewKeys = new Map<string, string>();
  const superseded = new Set<string>();

  for (const round of rounds) {
    const key =
      reviewKeys.get(round.review) ??
      reviewKey(diagnosticSubject(reviewDirectory(session, round.review)));

    reviewKeys.set(round.review, key);

    for (const generation of round.generations) {
      phaseBySubject.set(generation.subject, key);
      roundBySubject.set(generation.subject, round.round);

      if (generation.generation !== round.generation) {
        superseded.add(generation.subject);
      }
    }

    const name = `${reviewKindOf(round.review) ?? "code"} review`;

    if (!phases.has(key)) {
      phases.set(key, { key, name });
    }
  }

  const phaseMilestones: PhaseMilestone[] = [];

  for (const capture of measured) {
    let lastKey: string | undefined;

    for (const original of capture.phases) {
      const subjects = [
        ...new Set(
          capture.invocations
            .filter((row) => row.phase === original.key)
            .flatMap((row) => {
              const mapped =
                row.subject !== undefined && row.subject !== ""
                  ? phaseBySubject.get(row.subject)
                  : undefined;

              return mapped === undefined ? [] : [mapped];
            })
        ),
      ];

      const [only] = subjects;

      const key =
        subjects.length === 1 && only !== undefined ? only : original.key;

      lastKey = key;
      const phase = { ...original, key };
      const previous = phases.get(phase.key);
      const result = aggregateOutcome([previous?.outcome, phase.outcome]);
      phases.set(phase.key, {
        ...phase,
        ...(result !== undefined && result !== "" && { outcome: result }),
        ...(!(previous?.wallMs === undefined && phase.wallMs === undefined) && {
          wallMs: (previous?.wallMs ?? 0) + (phase.wallMs ?? 0),
        }),
      });
    }

    if (lastKey !== undefined && capture.capture?.start !== undefined) {
      phaseMilestones.push({ phase: lastKey, atMs: capture.capture.start });
    }
  }

  phaseMilestones.sort((a, b) => a.atMs - b.atMs);
  const invocations: InvocationFacts[] = [];
  const launchIdentities = new Set<string>();
  const native = new Map<string, { row: InvocationFacts; atMs: number }>();

  const add = (
    { superseded: _superseded, ...row }: InvocationFacts,
    atMs = Infinity
  ) => {
    const subject =
      row.subject === undefined || row.subject === "" ? undefined : row.subject;

    const phase =
      subject === undefined ? undefined : phaseBySubject.get(subject);

    const reviewRound =
      subject === undefined ? undefined : roundBySubject.get(subject);

    const isSuperseded = subject !== undefined && superseded.has(subject);

    const value = {
      ...row,
      ...(phase !== undefined && phase !== "" && { phase }),
      ...(reviewRound !== undefined && { reviewRound }),
      ...(isSuperseded && { superseded: true as const }),
    };

    if (value.surface !== "native") {
      const identity = launchIdentityOf(value);

      // A recovered launch row repeats the row of the process that ended; the first captured copy wins.
      if (identity !== undefined) {
        if (launchIdentities.has(identity)) {
          return;
        }

        launchIdentities.add(identity);
      }

      invocations.push(value);

      return;
    }

    const key = [value.subject ?? value.phase, value.slot ?? ""].join("|");
    const previous = native.get(key);

    // Later captures and saved descriptors replace settings; tied captures preserve terminal evidence.
    if (
      !previous ||
      atMs > previous.atMs ||
      (atMs === previous.atMs && nativeRank(value) >= nativeRank(previous.row))
    ) {
      native.set(key, { row: value, atMs });
    }
  };

  for (const capture of measured) {
    for (const row of capture.invocations) {
      add(row, capture.capture?.start ?? 0);
    }
  }

  for (const round of rounds) {
    for (const slot of round.slots) {
      const row = invocation(round, slot);

      const subject = diagnosticSubject(
        reviewGenerationDirectory(
          reviewRoundDirectory(
            reviewDirectory(session, round.review),
            round.round
          ),
          round.generation
        )
      );

      const key = [subject, slot.slot].join("|");
      const captured = native.get(key)?.row;

      if (slot.state === "done" && slot.responder && !slot.responder.native) {
        continue;
      }

      const descriptor =
        slot.state === "native" && typeof slot.platform === "string";

      const responder =
        slot.state === "done" && slot.responder?.native === true;

      if (
        !descriptor &&
        !responder &&
        row.surface !== "native" &&
        captured?.surface !== "native"
      ) {
        continue;
      }

      const physical = descriptor || responder;
      const matchingCapture = matchesPhysical(captured, row);

      let settings: InvocationFacts = row;

      if (!physical && captured?.surface === "native") {
        settings = captured;
      }

      let nativeState: InvocationFacts["nativeState"];

      if (slot.state === "done") {
        nativeState = "completed";
      } else if (slot.state === "failed") {
        nativeState = "failed";
      } else if (slot.state === "native" && slot.cliFallback === true) {
        nativeState = "failed";
      } else if (slot.state === "native" && slot.error !== undefined) {
        nativeState = "invalid";
      } else {
        nativeState = "pending";
      }

      let projectedOutcome =
        nativeState === "completed" ? "ok" : `native-${nativeState}`;

      // A matching descriptor can outlive its terminal capture if the final slot save was interrupted.
      if (
        descriptor &&
        slot.cliFallback !== true &&
        matchingCapture &&
        captured?.nativeState !== undefined &&
        captured.nativeState !== "pending" &&
        (slot.error === undefined || captured.nativeState === "completed")
      ) {
        ({ nativeState } = captured);
        ({ outcome: projectedOutcome } = captured);
      }

      nativeState ??= "pending";

      let attemptValue: InvocationFacts["attempt"] | undefined;

      if (physical) {
        if (matchingCapture && captured?.attempt !== undefined) {
          attemptValue = captured.attempt;
        }
      } else if (
        captured?.surface === "native" &&
        captured.attempt !== undefined
      ) {
        attemptValue = captured.attempt;
      }

      const projected: InvocationFacts = {
        ...row,
        platform: settings.platform,
        model: settings.model,
        surface: "native",
        outcome: projectedOutcome,
        nativeState,
        ...(attemptValue !== undefined && { attempt: attemptValue }),
        ...(!(settings.effort === undefined) && { effort: settings.effort }),
        phase: present(reviewKeys.get(round.review), "review key"),
        subject,
      };

      if (settings.effort === undefined) {
        delete projected.effort;
      }

      // Descriptors own physical settings; descriptor-less failures retain the latest captured actor.
      add(projected);
    }
  }

  invocations.push(...[...native.values()].map((value) => value.row));
  const retro = readRetro(statePath(session, "retro.json"));

  const provenance = new Map<
    string,
    NonNullable<RunFacts["provenance"]>[number]
  >();

  for (const row of measured) {
    const snapshot = {
      ...(row.version !== undefined &&
        row.version !== "" && {
          version: row.version,
        }),
      ...(row.build !== undefined &&
        row.build !== "" && {
          build: row.build,
        }),
      ...(row.config !== undefined && { config: row.config }),
    };

    provenance.set(stableValue(snapshot), snapshot);
  }

  const tasks = [
    ...new Set(
      fold.records.flatMap((r) => {
        const task: unknown = r.data["task"];

        return r.kind === "writer" && typeof task === "string" ? [task] : [];
      })
    ),
  ];

  const relaunches = tasks.reduce(
    (sum, task) =>
      sum +
      Math.max(
        0,
        new Set(launches(fold, task).map((row) => row.record.key)).size - 1
      ),
    0
  );

  collection.storageFailed = Math.min(
    1_000_000,
    [...storageFailures.values()].reduce((sum, n) => sum + n, 0)
  );
  collection.partial = Math.min(
    1_000_000,
    collection.corrupt +
      collection.unreadable +
      collection.incomplete +
      collection.storageFailed
  );
  const level: unknown = latest(fold, "level")?.data["level"];

  const host = measured.find(
    (row) => row.host !== undefined && row.host !== ""
  )?.host;

  const hosts = [
    ...new Set(
      measured.flatMap((row) =>
        typeof row.host === "string" && row.host.length > 0 ? [row.host] : []
      )
    ),
  ];

  const starts = measured.flatMap(({ capture }) =>
    capture && isCaptureStart(capture.start) ? [capture.start] : []
  );

  let createdAt: unknown = hostContext?.manifest.createdAt;

  if (createdAt === undefined) {
    try {
      ({ createdAt } = readManifest(session));
    } catch {
      void 0;
      /* A refused session leaves the fallback unset. */
    }
  }

  const createdMs =
    typeof createdAt === "string" ? Date.parse(createdAt) : Number.NaN;

  let startMsForDate: number | undefined;

  if (starts.length) {
    startMsForDate = Math.min(...starts);
  } else if (
    Number.isFinite(createdMs) &&
    Math.abs(createdMs) <= 8_640_000_000_000_000
  ) {
    startMsForDate = createdMs;
  } else {
    startMsForDate = undefined;
  }

  const startedAtInstant =
    startMsForDate === undefined
      ? undefined
      : new Date(startMsForDate).toISOString();

  const startedAt = startedAtInstant?.slice(0, 10);

  const workload = roundTimeline(
    rounds,
    measured,
    reviewKeys,
    fold.records,
    invocations
  );

  const recorded = verificationCycles(fold).filter(
    (entry) => entry.record !== undefined
  );

  const timed = recorded.filter((entry) => entry.span !== "pending");

  const verification: RunFacts["verification"] = recorded.length
    ? {
        cycles: timed.length,
        durationMs: timed.reduce(
          (total, entry) =>
            total + (typeof entry.span === "object" ? entry.span.ms : 0),
          0
        ),
        verifiers: timed.reduce((total, entry) => total + entry.verifiers, 0),
        ...(timed.some((entry) => entry.span === "start not recorded") && {
          untimed: timed.filter((entry) => entry.span === "start not recorded")
            .length,
        }),
      }
    : undefined;

  let hostUsages: HostUsageFacts[] = [];
  let unreadHostSessions = 0;
  let roundWorkload = workload.rows;

  // A read failure leaves its record unavailable and never gates rendering.
  if (hostContext) {
    const { manifest, deps, envOnly = false } = hostContext;
    const platform = deps.orchestrator?.platform ?? null;
    const startMs = Date.parse(manifest.createdAt);

    const sessions = hostSessionsOf(
      session,
      measured,
      { platform, id: hostSessionId(platform, (name) => deps.env[name]) },
      envOnly
    );

    const { reads, absorbed, spans } = readHostSessions(sessions.order, {
      deps,
      startMs,
      stages: Number.isFinite(startMs)
        ? stageMilestones(fold, measured, startMs)
        : [],
      phases: phaseMilestones,
      launches: measured.flatMap((capture) => capture.launches ?? []),
      sessionName: path.basename(session),
      parentLaunches: designScopeOf(fold, hostContext),
      excludeWindows: hostContext.excludeWindows,
      log: hostContext.readLog,
      roundPhases: workload.roundPhases,
    });

    hostUsages = reads.map((usage) => usage.facts);
    nativeSpansOf(session, rounds, spans, invocations);
    unreadHostSessions = envOnly ? 0 : unreadHostSessionCount(reads);

    const keptOf = (owned: HostSession) => absorbed.get(owned) ?? owned;

    roundWorkload = withHostRoundTokens(
      workload.rows,
      workload.capturesByRound,
      new Map(
        [...sessions.owner].map(([capture, owned]) => [capture, keptOf(owned)])
      ),
      reads,
      sessions.envSession && keptOf(sessions.envSession)
    );
  }

  const yieldFacts = reviewYieldFacts(rounds, invocations, fold, reviewKeys);

  const roundTiming = rounds.map((round) => {
    const subject = round.generations.find(
      (g) => g.generation === round.generation
    )?.subject;

    return {
      review: present(reviewKeys.get(round.review), "review key"),
      round: round.round,
      cap: round.cap,
      slots: round.roster
        .filter((slot) => slot.reserve !== true)
        .map((slot) => {
          const slotOutcome = round.slots.find(
            (value) => value.slot === slot.slot
          );

          const slotNative =
            slotOutcome?.state === "native" ||
            (slotOutcome?.state === "done" &&
              slotOutcome.responder?.native === true) ||
            invocations.some(
              (i) =>
                i.subject === subject &&
                i.surface === "native" &&
                (i.targetSlot ?? i.slot) === slot.slot
            );

          const attempts = invocations.flatMap((i) =>
            i.subject === subject &&
            (i.launched ||
              (i.surface === "native" && i.startMs !== undefined)) &&
            (i.targetSlot ?? i.slot) === slot.slot
              ? [
                  {
                    surface: i.surface,
                    ...(!(i.startMs === undefined) && { startMs: i.startMs }),
                    ...(!(i.endMs === undefined) && { endMs: i.endMs }),
                    ...(i.outcome !== "" && { outcome: i.outcome }),
                    ...(i.wrapUp === true && { wrapUp: true as const }),
                  },
                ]
              : []
          );

          // A saved done outcome is authoritative; invocation history only fills in when none exists.
          const served = invocations.findLast(
            (i) =>
              i.subject === subject &&
              i.launched &&
              (i.targetSlot ?? i.slot) === slot.slot
          );

          const historyResponder =
            served?.targetSlot === undefined ? undefined : served.slot;

          const responder =
            slotOutcome?.state === "done"
              ? slotOutcome.responder?.slot
              : historyResponder;

          return {
            slot: slot.slot,
            ...(responder !== undefined &&
              responder !== slot.slot && { responder }),
            attempts: slotNative
              ? [...attempts, { surface: "native" as const }]
              : attempts,
          };
        }),
    };
  });

  const reviewChoices = reviewChoiceFacts(
    fold,
    (review) =>
      reviewKeys.get(review) ??
      reviewKey(diagnosticSubject(reviewDirectory(session, review)))
  );

  const captureSpan = captureSpanOf(measured);

  // NOTE: the ledger records no verb; the first artifact below that exists names it, so a session with none omits it.
  const verb = verbOf(
    fold,
    tasks.length > 0,
    rounds.length > 0,
    recorded.length > 0
  );

  return {
    ...(typeof level === "string" && { level }),
    ...(verb !== undefined && { verb }),
    outcome,
    timingScope: "tool-calls",
    ...(captureSpan && { captureSpan }),
    os: process.platform,
    ...(host !== undefined && host !== "" && { host }),
    ...(hosts.length && { hosts }),
    ...(startedAt !== undefined && startedAt !== "" && { startedAt }),
    ...(startedAtInstant !== undefined && { startedAtInstant }),
    phases: [...phases.values()].toSorted((a, b) => a.key.localeCompare(b.key)),
    invocations,
    reviews: rounds.flatMap((round) => {
      const row = reviewFacts(round, fold);

      return row
        ? [
            {
              ...row,
              phase: present(reviewKeys.get(round.review), "review key"),
            },
          ]
        : [];
    }),
    ...(reviewChoices.length && { reviewChoices }),
    ...yieldFacts,
    ...(roundTiming.length && { roundTiming }),
    ...(roundWorkload.length && { roundWorkload }),
    ...(hostUsages.length > 0 && { hostUsages }),
    ...(unreadHostSessions > 0 && { unreadHostSessions }),
    ...(verification && { verification }),
    ...retro,
    collection,
    provenance: [...provenance.entries()]
      .toSorted(([a], [b]) => a.localeCompare(b))
      .map(([, v]) => v),
    ...(recoverySelections.length && { recoverySelections }),
    ...(recoveryExecutions.length && { recoveryExecutions }),
    rejectedTools: measured.flatMap((row) => row.rejectedTools ?? []),
    relaunches,
  };
};

/** A written report: its path, and the JSON warning when the report was written but its JSON was not. */
export interface DiagnosticsWritten {
  path: string;
  jsonWarning?: string;
}

// NOTE: The warning names only the error code, never the path, and the 64-byte cap keeps it short in the result summary.
const jsonWarningOf = (error: unknown) => {
  const code = nodeErrorCode(error);
  const named = code !== undefined && /^[A-Z0-9_]{1,32}$/u.test(code);

  return `diagnostics.json not written (${named ? code : "error"})`;
};

const isRunList = (
  facts: RunFacts | readonly RunFacts[]
): facts is readonly RunFacts[] => Array.isArray(facts);

/** Writes the report and its JSON from one render: removes the earlier JSON, writes the report, then writes the JSON. */
export const writeDiagnosticsPair = (
  session: string,
  facts: RunFacts | readonly RunFacts[],
  pricer?: Pricer
): DiagnosticsWritten => {
  const output = path.join(session, "diagnostics.md");
  const json = path.join(session, "diagnostics.json");

  fs.rmSync(json, { force: true });

  const rendered = renderDiagnostics(
    isRunList(facts) ? facts : [facts],
    pricer
  );

  writeAtomic(output, rendered.text);

  try {
    writeAtomic(
      json,
      `${JSON.stringify(serializeDiagnostics(rendered.model))}\n`
    );

    return { path: output };
  } catch (error) {
    return { path: output, jsonWarning: jsonWarningOf(error) };
  }
};

/** The other runs of one report, each with its host read log, and the windows they own. */
export interface SiblingRuns {
  runs: readonly RunFacts[];
  logs: readonly HostReadLog[];
  windows: readonly HostWindow[];
}

const NO_SIBLINGS: SiblingRuns = { runs: [], logs: [], windows: [] };

export const optionalDiagnostics = (
  session: string,
  fold: Fold,
  outcome: string,
  host?: HostRenderContext,
  siblings: SiblingRuns = NO_SIBLINGS
): DiagnosticsWritten | undefined => {
  try {
    // A report of one run has no second run to repeat a row, so it logs nothing.
    const readLog = siblings.runs.length > 0 ? newHostReadLog() : undefined;

    const own = sessionFacts(
      session,
      fold,
      outcome,
      host && {
        ...host,
        excludeWindows: siblings.windows,
        ...(readLog && { readLog }),
      }
    );

    const shared = readLog
      ? rowsInSeveralRuns([readLog, ...siblings.logs])
      : [];

    return writeDiagnosticsPair(
      session,
      [own, ...siblings.runs].map((run, index) => {
        const repeated = shared[index] ?? 0;

        return repeated > 0 ? { ...run, usageCountedOnce: repeated } : run;
      }),
      host && loadPricing(host.deps.skillRoot)
    );
  } catch {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the written and failed branches.
    return undefined;
  }
};

/** Joins the warnings that are present, in the order given; `undefined` when none is present. */
export const joinWarnings = (...parts: readonly (string | undefined)[]) => {
  const kept = parts.filter((part) => part !== undefined && part !== "");

  return kept.length ? kept.join("; ") : undefined;
};

const EXPLORER_RESULT = resultFilePattern("brief", "explorer");

/** The accepted form that the warning states for each refusal reason. */
const RETRO_FORMS: Record<RetroRejection, string> = {
  "over cap": `at most ${DIAGNOSTIC_LIMITS.observations} notes`,
  "invalid id": "1-48 letters, digits, _ or -, no UUID or long hex string",
  "duplicate id": "each id used once",
  "unknown component":
    "a shipped Dispatch file, relative to the skill root, such as SKILL.md",
  "unknown category": Object.keys(CATEGORIES).join(", "),
  "invalid text": `evidence, impact and proposedFix each non-empty, at most ${DIAGNOSTIC_LIMITS.fieldBytes} bytes, with no absolute path, URL, email, UUID or secret`,
};

const RETRO_NAMED_MAX = 8;

// NOTE: Only a gated id is repeated, because a refused field can hold private text.
const refusedNotes = (
  rejections: ReturnType<typeof retroObservations>["rejections"]
) => {
  const named = rejections
    .slice(0, RETRO_NAMED_MAX)
    .map(
      ({ position, id, reason }) => `${id ?? `note ${position}`} (${reason})`
    );

  const left = rejections.length - named.length;

  if (left > 0) {
    named.push(`+${left} more`);
  }

  const forms = RETRO_REJECTIONS.filter((reason) =>
    rejections.some((rejection) => rejection.reason === reason)
  ).map((reason) => `${reason}: ${RETRO_FORMS[reason]}`);

  return `Retro notes refused: ${named.join(", ")}. Accepted forms: ${forms.join("; ")}. Fix ${stateRel("retro.json")}, then run diagnostics render.`;
};

const missingGrounding = (
  session: string,
  values: ReturnType<typeof retroObservations>["values"]
) => {
  if (values.some((item) => item.id.startsWith("grounding-"))) {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the ungrounded and warning branches.
    return undefined;
  }

  const results = statePath(session, "results");
  let entries: fs.Dirent[];

  try {
    entries = entriesOrEmpty(results);
  } catch {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the unreadable and warning branches.
    return undefined;
  }

  for (const entry of entries) {
    if (!entry.isFile() || !EXPLORER_RESULT.test(entry.name)) {
      continue;
    }

    let result: { kind?: unknown } | null;

    try {
      result = readStoredJson<{ kind?: unknown }>(
        path.join(results, entry.name)
      );
    } catch {
      continue;
    }

    if (result?.kind === "map") {
      return `Map explorer brief recorded. Add a valid grounding-<phase> item to ${stateRel("retro.json")}, then run diagnostics render.`;
    }
  }

  // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the warning and ungrounded branches.
  return undefined;
};

export const retroWarning = (session: string) => {
  const file = statePath(session, "retro.json");
  const { retroState, observations } = readRetro(file);

  if (retroState === "missing") {
    return `Host retro missing: merge retro notes into ${file} (write [] when none), then run diagnostics render.`;
  }

  if (!Array.isArray(observations)) {
    return `Host retro uncollected. Write a JSON array [{id,component,category,evidence,impact,proposedFix}] to ${stateRel("retro.json")}, then run diagnostics render.`;
  }

  const { values, rejections } = retroObservations(observations);

  return joinWarnings(
    rejections.length ? refusedNotes(rejections) : undefined,
    missingGrounding(session, values)
  );
};

/** The facts of each completed increment of a design session, in ledger order; a session that cannot be read adds one warning naming its increment. */
const incrementRuns = (fold: Fold, { manifest, deps }: HostRenderContext) => {
  const bound = latest(fold, "bind")?.data["design"];

  if (manifest.increment !== undefined || typeof bound !== "string" || !bound) {
    return { runs: [], logs: [], windows: [], warnings: [] };
  }

  // A repeated `completed` record replaces the session of its increment and keeps the increment's place.
  const dirs = new Map<string, string>();

  for (const row of fold.records) {
    if (isPhase(row, "increment", "completed")) {
      dirs.set(
        textValue(row.data["increment"]),
        path.resolve(manifest.repositoryRoot, textValue(row.data["sessionDir"]))
      );
    }
  }

  const runs: RunFacts[] = [];
  const logs: HostReadLog[] = [];
  const windows: HostWindow[] = [];
  const warnings: string[] = [];

  for (const [id, dir] of dirs) {
    const readLog = newHostReadLog();

    try {
      // NOTE: An increment reads only its own captured host sessions, and the earliest-completed increment owns a row that parallel windows share. The design run drops every window read here, so one run counts each row.
      runs.push(
        sessionFacts(dir, foldLedger(dir), "rendered", {
          manifest: readManifest(dir),
          deps: { ...deps, env: {} },
          excludeWindows: [...windows],
          readLog,
        })
      );

      logs.push(readLog);
      windows.push(...readLog.windows);
    } catch {
      warnings.push(`increment ${id} session unreadable; omitted from report`);
    }
  }

  return { runs, logs, windows, warnings };
};

// NOTE: Render is not captured as a tool observation, so it cannot describe its own run.
// oxlint-disable-next-line eslint/require-await -- handler signature requires async; render builds synchronously.
export const diagnosticsRender = async ({
  session,
  args,
  deps,
  manifest,
}: HandlerContext) => {
  if (args.length) {
    throw new ToolError(
      1,
      "invalid-input",
      "diagnostics render takes no positional arguments"
    );
  }

  if (!diagnosticsEnabled(deps.skillRoot)) {
    return {
      ok: true,
      exit: 0,
      summary: "diagnostics off",
      value: { path: null },
    };
  }

  const fold = foldLedger(session);
  const host = { manifest, deps };
  const increments = incrementRuns(fold, host);

  const written = optionalDiagnostics(
    session,
    fold,
    "rendered",
    host,
    increments
  );

  if (written === undefined) {
    return {
      ok: false,
      exit: 4,
      reason: "diagnostics-failed",
      summary: "diagnostics render failed; existing diagnostics.md unchanged",
      value: { path: null },
    };
  }

  const warning = joinWarnings(
    written.jsonWarning,
    retroWarning(session),
    ...increments.warnings
  );

  return {
    ok: true,
    exit: 0,
    summary: `diagnostics rendered: ${written.path}${warning === undefined ? "" : `; ${warning}`}`,
    value: {
      path: written.path,
      ...(warning !== undefined && { warning }),
      ...(increments.warnings.length > 0 && { warnings: increments.warnings }),
    },
  };
};
