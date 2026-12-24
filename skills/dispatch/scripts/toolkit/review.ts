import fs from "node:fs";
import path from "node:path";

import { nodeErrorCode } from "../lib/fs-ext.ts";
import { isRecord } from "../lib/json.ts";
import { isLevel } from "../lib/level.ts";
import { defaultReviewKind } from "./artifacts.ts";
import {
  liteNoteKeyPrefix,
  parseLiteNoteKey,
  REVIEW_KINDS,
  reviewId,
  reviewPhase,
  worktreeSeries,
} from "./domain/ids.ts";
import type { ReviewKind } from "./domain/types.ts";
import {
  assertHostNotSandboxed,
  parsePinsFlag,
  resolveLaunch,
} from "./fanout/launch.ts";
import { confirmGate, levelGate, selectedLevel } from "./gates.ts";
import type { HandlerContext } from "./handler.ts";
import { readJsonPayload, readNativeFailures } from "./input.ts";
import { assertHandWritten, withLedger } from "./ledger-append.ts";
import { foldLedger } from "./ledger.ts";
import { owedLiteRound } from "./lite-debt.ts";
import { withLease } from "./lock.ts";
import { present } from "./narrow.ts";
import { inStep, ToolError } from "./output.ts";
import { loadPlan } from "./plan-view.ts";
import { binding } from "./records.ts";
import type { Fold } from "./records.ts";
import {
  classifyCodeTarget,
  isGitTarget,
  resolveRevision,
  resolveSpec,
} from "./review-capture.ts";
import { createReviewCache } from "./review-round-view.ts";
import { runReviewRound } from "./review-round.ts";
import {
  latestArtifactRound,
  reviewDirectory,
  roundRecordsArtifact,
} from "./review-state.ts";

// SECTION: fix-review-lite note

/** Appends the settled batch note when it belongs to this review and its latest completed round; the append dedupes an exact retry. */
const appendNote = async (
  ctx: HandlerContext,
  review: string,
  artifact: string
) => {
  const payload = readJsonPayload(ctx, {
    fileFlag: "note",
    label: "--note record",
  });

  // `ledger append` takes a one-item array of records, so `--note` does too.
  const note =
    Array.isArray(payload) && payload.length === 1 ? payload[0] : payload;

  if (
    !isRecord(note) ||
    note["kind"] !== "note" ||
    note["by"] !== "orchestrator"
  ) {
    throw new ToolError(
      "invalid-input",
      "--note takes one note record by orchestrator (a JSON object or a one-item array)"
    );
  }

  const key = typeof note["key"] === "string" ? note["key"] : "";
  const parsed = parseLiteNoteKey(key);

  if (parsed?.review !== review) {
    throw new ToolError(
      "invalid-input",
      `--note key must be ${liteNoteKeyPrefix(review)}<round>:<n> with a positive <n>`
    );
  }

  const append = async () => {
    const { results } = await withLedger(
      ctx.session,
      ctx.deps,
      async ({ appendBatch }) => await appendBatch([note], assertHandWritten)
    );

    return present(results[0], "an append result");
  };

  const reviewDir = reviewDirectory(ctx.session, review);

  // An existing record for the key dedupes or conflicts in the append, so a retry after the next round completed still succeeds; the key's own round must still record this artifact.
  if (foldLedger(ctx.session).records.some((row) => row.key === key)) {
    if (!roundRecordsArtifact(reviewDir, parsed.round, artifact)) {
      throw new ToolError(
        "invalid-input",
        `--note round ${parsed.round} of ${review} does not record this artifact path`
      );
    }

    return await append();
  }

  const round = latestArtifactRound(reviewDir, artifact)?.number;

  if (round === undefined || parsed.round !== round) {
    throw new ToolError(
      "invalid-input",
      `--note round must be the latest completed round of ${review} for this artifact (${round ?? "none"})`
    );
  }

  return await append();
};

interface NoteOutcome {
  appended?: { seq: number; deduped: boolean };
}

/** The review kind a call asks for: `--kind`, else the kind its target implies; `reviewRun` checks it. */
export const requestedReviewKind = (
  values: HandlerContext["values"],
  args: HandlerContext["args"]
) => {
  const { kind } = values;

  return typeof kind === "string" ? kind : defaultReviewKind(args[0] ?? "");
};

/** Whether `id` names a task of the bound plan. */
const isBoundTask = ({ manifest }: HandlerContext, fold: Fold, id: string) => {
  if (!binding(fold)) {
    return false;
  }

  try {
    return loadPlan(fold, manifest).tasks.some((task) => task.id === id);
  } catch (error) {
    // An unusable plan cannot classify tasks, but standalone revision review still works.
    if (
      !(error instanceof ToolError && error.reason === "lint-errors") &&
      !["ENOENT", "EACCES", "EPERM", "EISDIR"].includes(
        nodeErrorCode(error) ?? ""
      )
    ) {
      throw error;
    }

    return false;
  }
};

const resolveTarget = async (
  ctx: HandlerContext,
  fold: Fold,
  kind: ReviewKind,
  requested: string
) => {
  const { repositoryRoot } = ctx.manifest;

  if (kind !== "code") {
    const artifact = path.resolve(repositoryRoot, requested);

    return {
      artifact,
      target: undefined,
      series: "",
      review: reviewId(kind, artifact),
    };
  }

  const target = classifyCodeTarget(requested, (id) =>
    isBoundTask(ctx, fold, id)
  );

  const series =
    target === "worktree"
      ? worktreeSeries(await resolveRevision(ctx.deps, repositoryRoot, "HEAD"))
      : "";

  return {
    artifact: requested,
    target,
    series,
    review: reviewId(kind, requested, isGitTarget(target) ? series : undefined),
  };
};

const runReview = async (ctx: HandlerContext, noted: NoteOutcome) => {
  const { session, manifest, deps } = ctx;

  const nativeFailures = readNativeFailures(ctx);
  const requested = present(ctx.args[0], "the review target");

  const requestedKind = requestedReviewKind(ctx.values, ctx.args);

  const kind = REVIEW_KINDS.find((value) => value === requestedKind);

  if (!kind) {
    throw new ToolError(
      "invalid-input",
      "Review kind must be code, plan or design"
    );
  }

  let fold = foldLedger(session);

  const level = selectedLevel(fold, ctx.values["level"]);

  if (!isLevel(level)) {
    throw new ToolError("invalid-input", "Unknown level");
  }

  const { artifact, target, series, review } = await resolveTarget(
    ctx,
    fold,
    kind,
    requested
  );

  const directory = reviewDirectory(session, review);
  const cache = createReviewCache(session, review);

  // SECTION: --note append
  // The note lands after pure argument validation and before every gate, so a later refusal leaves it durable.
  if (ctx.values["note"] !== undefined) {
    // Pins validate before the durable append; a run without --note keeps its gate-first refusal order.
    parsePinsFlag(ctx.values["pins"]);

    try {
      if (kind === "code") {
        throw new ToolError(
          "invalid-input",
          "--note applies to plan and design review"
        );
      }

      noted.appended = await appendNote(ctx, review, artifact);
    } catch (error) {
      throw inStep(error, "note");
    }

    fold = cache.fold();
  }

  const gate = levelGate(fold, level);

  if (!gate.allowed) {
    throw new ToolError(gate.reason, gate.reason);
  }

  if (kind !== "code") {
    // Refuse before the zero-round skip so plan/design review never bypasses confirmation.
    const confirmation = confirmGate(
      fold,
      resolveSpec(ctx.values["spec"], fold, manifest.repositoryRoot).hash
    );

    if (!confirmation.allowed) {
      throw new ToolError(confirmation.reason, confirmation.reason);
    }
  }

  const { pins, overrides, modelPlatform, roster } = resolveLaunch(
    ctx,
    { level, policy: ctx.phases[reviewPhase(kind)] },
    { overridesShapeRoster: false }
  );

  const cap = roster.rounds;

  assertHostNotSandboxed(ctx, roster, nativeFailures.length > 0);

  if (cache.rejections().some((state) => state.state === "escalated")) {
    throw new ToolError(
      "escalation-open",
      "Resolve the disputed MUST rejection before another confirmation round"
    );
  }

  fs.mkdirSync(directory, { recursive: true });

  const lite = kind === "code" ? {} : owedLiteRound(session, fold);

  return await withLease(
    session,
    `review:${review}`,
    deps,
    0,
    async () =>
      await runReviewRound({
        ctx,
        cache,
        kind,
        level,
        review,
        cap,
        roster,
        nativeFailures,
        pins,
        overrides,
        modelPlatform,
        directory,
        artifact,
        requested,
        target,
        series,
        lite,
      })
  );
};

export const reviewRun = async (ctx: HandlerContext) => {
  const noted: NoteOutcome = {};

  try {
    return await runReview(ctx, noted);
  } catch (error) {
    const { appended } = noted;

    throw appended === undefined
      ? error
      : inStep(
          error,
          "review",
          `note seq ${appended.seq} ${appended.deduped ? "deduped" : "appended"}`
        );
  }
};
