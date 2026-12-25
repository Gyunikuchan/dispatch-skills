import fs from "node:fs";
import path from "node:path";

import { readTextIfPresent } from "../lib/node-fs-ext.ts";
import { ToolError } from "../lib/tool-error.ts";
import { resolveWrapUp } from "../policy/roster.ts";
import type { RosterSlot } from "../policy/roster.ts";
import { repositoryReader } from "./contained-path.ts";
import { failureReasonEvidence } from "./domain/blocker.ts";
import {
  isArtifactReviewKind,
  INTEGRATION_REVIEW,
  reviewPhase,
  worktreeSeries,
} from "./domain/ids.ts";
import {
  parseReport,
  requestAliases,
  slotRequests,
} from "./domain/review-reply.ts";
import { fanOut } from "./fanout.ts";
import {
  fallbackNote,
  nativePendingReply,
  underfillNote,
} from "./fanout/launch.ts";
import type { SlotOutcome, Validation } from "./fanout/store.ts";
import { integratedTasks } from "./integration-state.ts";
import { loadPlan } from "./plan-view.ts";
import {
  confirmationPrompt,
  designContextOf,
  REPORT_REQUEST,
  reviewPrompt,
} from "./prompts.ts";
import { binding, rowsOf } from "./records.ts";
import type { Fold } from "./records.ts";
import { writeReviewerInput } from "./review-capture.ts";
import type { Capture } from "./review-capture.ts";
import { writeBaselineIfMissing } from "./review-checkout.ts";
import { blockedReport, userDecisions } from "./review-notices.ts";
import { chooseRound, refuseIfMoved } from "./review-round-plan.ts";
import {
  publishRound,
  readPending,
  roundNotice,
  roundResult,
  settleRound,
} from "./review-round-publish.ts";
import type { RoundNotice } from "./review-round-publish.ts";
import {
  admit,
  captureTarget,
  checkoutCheck,
  readRoundView,
} from "./review-round-view.ts";
import type { ReviewRoundEnv, RoundView } from "./review-round-view.ts";
import {
  baseOf,
  isWholeTargetRound,
  readRound,
  reviewGenerationDirectory,
  reviewPacketFile,
  reviewerInputPath,
  reviewRoundDirectory,
} from "./review-state.ts";
import type { Round } from "./review-state.ts";

/** A warning for a `worktree` review of an implement session, whose code review targets the integration. */
const worktreeWarnings = (fold: Fold) =>
  binding(fold)?.plan !== undefined && integratedTasks(fold).length > 0
    ? ["implement code review targets integration, not worktree"]
    : [];

// Plan and design reviewers read governed text only; a resumed round reuses the same path and bytes.
const reviewerArtifactFor = (
  { kind, artifact, directory }: ReviewRoundEnv,
  n: number,
  current: Capture
) => {
  if (!isArtifactReviewKind(kind)) {
    return artifact;
  }

  const inputPath = reviewerInputPath(directory, n);

  if (!fs.existsSync(inputPath)) {
    if (current.source === undefined) {
      throw new ToolError(
        "review-failed",
        `Cannot write reviewer input ${inputPath}: missing source`
      );
    }

    writeReviewerInput(directory, n, current.source);
  }

  return inputPath;
};

// SECTION: Fan-out

/** A plan or code review attaches the design increment its plan pins; a design review judges the design itself. */
const pinnedDesign = (
  { ctx, kind, cache }: ReviewRoundEnv,
  current: Capture
) => {
  if (kind === "design") {
    return { section: "" };
  }

  const bound = binding(cache.fold());
  const read = repositoryReader(ctx.manifest.repositoryRoot);

  let planSource: string | null = null;

  if (kind === "plan") {
    planSource = current.source ?? null;
  } else if (bound?.plan !== undefined) {
    planSource = read(bound.plan);
  }

  return designContextOf(planSource, read, bound?.design);
};

// oxlint-disable-next-line eslint/complexity -- fan-out branches per prompt kind, reply validation, target move and native pending.
const fanOutRound = async (
  view: RoundView,
  {
    round,
    current,
    reviewerArtifact,
    fanoutDir,
    notice,
    designContext,
    observeRecovery,
  }: {
    round: Round;
    current: Capture;
    reviewerArtifact: string;
    fanoutDir: string;
    notice: RoundNotice;
    designContext: string;
    observeRecovery: ((replies: readonly SlotOutcome[]) => void) | undefined;
  }
) => {
  const { ctx, kind, review, nativeFailures, pins, directory, cache } =
    view.env;

  const { session, manifest, deps } = ctx;

  const { n, settled } = view;

  const boundPlan = binding(cache.fold())?.plan;
  const targets = round.roster.filter((entry) => !entry.reserve);
  const confirmationRound = round.mode === "confirmation";

  const interRound = round.interRound ? { interRound: round.interRound } : {};

  // Decisions use the round's own start: a re-entered round keeps the list it first received.
  const decisions = userDecisions(
    rowsOf(cache.fold(), "escalation"),
    review,
    round.startSeq
  );

  const packet = readTextIfPresent(reviewPacketFile(fanoutDir)) ?? "";

  const prompt = (slot: RosterSlot) => {
    const planPath =
      boundPlan === undefined
        ? undefined
        : path.resolve(manifest.repositoryRoot, boundPlan);

    if (confirmationRound) {
      return confirmationPrompt(kind, {
        ...interRound,
        skillRoot: deps.skillRoot,
        readTemplate: cache.template,
        spec: round.spec,
        artifact: reviewerArtifact,
        target: round.target,
        cwd: current.cwd,
        scope: round.scope,
        taskSummary: current.taskSummary,
        ...(planPath !== undefined && { planPath }),
        requests: slotRequests(round.requests, slot.slot),
        settled: decisions,
      });
    }

    const position = targets.findIndex((entry) => entry.slot === slot.slot);

    return reviewPrompt(kind, {
      skillRoot: deps.skillRoot,
      spec: round.spec,
      artifact: reviewerArtifact,
      scope: round.scope,
      taskSummary: current.taskSummary,
      ...(round.contextMapPath !== undefined && {
        contextMapPath: round.contextMapPath,
      }),
      ...(planPath !== undefined && { planPath }),
      designContext,
      diffPacket: packet,
      readTemplate: cache.template,
      settled: [...settled, ...decisions],
      ...interRound,
      requests: slotRequests(round.requests, slot.slot),
      rotation: position === -1 ? 0 : position,
      round: round.round,
      native: slot.native,
    });
  };

  const validate = (text: string, logicalSlot: string): Validation => {
    const parsed = parseReport({
      kind,
      source: logicalSlot,
      text,
      expectedRequests: requestAliases(
        slotRequests(round.requests, logicalSlot)
      ),
    });

    if (parsed.ok) {
      return { ok: true };
    }

    if (parsed.failure.kind === "blocked") {
      const blocked = failureReasonEvidence(parsed.failure.detail.trim());

      return {
        ok: false,
        cls: "blocked",
        reason: `blocked: ${blocked.reason}`,
        blocked,
      };
    }

    const cls =
      parsed.failure.kind === "uncovered-scope"
        ? "no-report"
        : parsed.failure.kind;

    return {
      ok: false,
      cls,
      reason: `${parsed.failure.kind}: ${parsed.failure.detail}`,
    };
  };

  // Fail open: a missing directory only sends each launch to its per-attempt spill file.
  const spillDir = path.join(directory, "spill");

  try {
    fs.mkdirSync(spillDir, { recursive: true });
  } catch {
    // The runner falls back to `${logPath}.spill.md`.
  }

  const wrapUp = resolveWrapUp(ctx.phases[reviewPhase(kind)], round.level);

  // A confirmation-only voice continues the session that round n-1 left in its source slot.
  const previousDir = reviewRoundDirectory(directory, n - 1);

  const previousGeneration = confirmationRound
    ? readRound(previousDir)?.generation
    : undefined;

  const {
    outcomes: replies,
    ran,
    ignoredReports,
    cliWave,
    fallbacks,
  } = await fanOut(
    {
      dir: fanoutDir,
      slots: round.roster,
      prompt,
      validate,
      cwd: current.cwd,
      sessionRoot: session,
      review: {
        round: { review, round: round.round },
        wholeTarget: isWholeTargetRound(round),
        spillDir,
        pinned: Boolean(pins),
        reportRequest: REPORT_REQUEST,
        ...(previousGeneration !== undefined && {
          priorDir: reviewGenerationDirectory(previousDir, previousGeneration),
        }),
        ...(wrapUp && { wrapUp }),
      },
      nativeFailures,
    },
    ctx
  );

  observeRecovery?.(replies);

  // When no voice ran, nothing could move the target, so the earlier capture still holds.
  const captured = await refuseIfMoved(
    view,
    round,
    "fan-out",
    ran ? undefined : current
  );

  const native = replies.filter((reply) => reply.state === "native");

  if (native.length) {
    // A native voice can write to the checkout, so its baseline must exist before the host launches it.
    await writeBaselineIfMissing(
      checkoutCheck(view, current.cwd),
      round.generation
    );

    const blocked = blockedReport(directory, n);

    return {
      nativePending: nativePendingReply(native, cliWave, {
        value: {
          review,
          round: n,
          pending: native,
          ...notice.value,
          ...(cliWave !== undefined && { cliWave }),
          ...(fallbacks.length && { fallbacks }),
          ...(ignoredReports.length && {
            ignoredFailureReports: ignoredReports,
          }),
          ...blocked.fields,
          ...(round.underfill && { underfill: round.underfill }),
        },
        before: `${notice.prefix}review ${review}: `,
        after: `${blocked.notice ? `; ${blocked.notice}` : ""}${fallbackNote(fallbacks)}${underfillNote(round)}`,
      }),
    } as const;
  }

  return { replies, captured, ignoredReports } as const;
};

// SECTION: Round

// The phases keep their durable order: admit, capture, choose, fan out, settle, publish.
export const runReviewRound = async (env: ReviewRoundEnv) => {
  const { ctx, review, series, target } = env;
  const admitted = await admit(env);

  if ("skipped" in admitted) {
    return admitted.skipped;
  }

  const n = admitted.admitted.nextRound;
  const dir = reviewRoundDirectory(env.directory, n);
  const current = await captureTarget(env);
  fs.mkdirSync(dir, { recursive: true });
  const saved = readRound(dir);

  if (series && worktreeSeries(String(baseOf(current.target))) !== series) {
    throw new ToolError("target-moved", "HEAD moved before worktree capture");
  }

  const targetWarnings =
    target === "worktree" ? worktreeWarnings(env.cache.fold()) : [];

  const view = readRoundView(env, admitted.admitted, admitted.facts);
  const plan = await chooseRound(view, saved, current);
  const { round } = plan;

  const design = pinnedDesign(env, current);

  const notice = roundNotice(
    [
      ...(round.optional
        ? [
            `round ${n} is past the round cap ${round.cap} and no MUST finding requires it`,
          ]
        : []),
      ...targetWarnings,
      ...plan.warnings,
      ...(design.warning === undefined ? [] : [design.warning]),
    ],
    plan.lintWarnings
  );

  const reviewerArtifact = reviewerArtifactFor(env, n, current);
  let pending = readPending(view);
  const fanoutDir = reviewGenerationDirectory(dir, round.generation);

  const observeRecovery =
    review === INTEGRATION_REVIEW && typeof round.target !== "string"
      ? ctx.observer?.recovery(
          ctx.values["resume-ref"],
          {
            review,
            target: round.target,
            round: n,
            generation: round.generation,
          },
          fanoutDir
        )
      : undefined;

  let ignoredReports: readonly string[] = [];

  if (!pending) {
    if (target === "integration") {
      // The plan failing to load after fan-out would throw away every reply, so it refuses first.
      loadPlan(env.cache.fold(), ctx.manifest);
    }

    const fanned = await fanOutRound(view, {
      round,
      current,
      reviewerArtifact,
      fanoutDir,
      notice,
      designContext: design.section,
      observeRecovery,
    });

    if ("nativePending" in fanned) {
      return fanned.nativePending;
    }

    ({ ignoredReports } = fanned);
    pending = await settleRound(view, round, fanned);
  }

  const published = await publishRound(view, round, pending);

  return roundResult(view, {
    round,
    notice,
    pending,
    ignoredReports,
    published,
  });
};
