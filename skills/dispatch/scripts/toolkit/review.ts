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
} from "./domain/ids.ts";
import type { ReviewKind } from "./domain/types.ts";
import {
  assertHostNotSandboxed,
  parsePinsFlag,
  resolveLaunch,
} from "./fanout.ts";
import { owedLiteRound } from "./fix-review-lite.ts";
import type { OwedRoundResult } from "./fix-review-lite.ts";
import { confirmGate, levelGate, selectedLevel } from "./gates.ts";
import { git } from "./git.ts";
import type { HandlerContext, HandlerResult } from "./handler.ts";
import { readJsonPayload } from "./input.ts";
import { assertHandWritten, withLedger } from "./ledger-append.ts";
import { foldLedger } from "./ledger.ts";
import { withLease } from "./lock.ts";
import { present } from "./narrow.ts";
import { inStep, SUMMARY_MAX_BYTES, ToolError } from "./output.ts";
import { loadPlan } from "./plan-view.ts";
import { binding } from "./records.ts";
import {
  CODE_TARGETS,
  classifyCodeTarget,
  isGitTarget,
  resolveSpec,
} from "./review-capture.ts";
import { createReviewCache, runReviewRound } from "./review-round.ts";
import {
  latestArtifactRound,
  listRounds,
  readStoredJson,
  reviewDirectory,
  reviewFindingsFile,
  reviewPendingFile,
  reviewRoundDirectory,
  roundRecordsArtifact,
} from "./review-state.ts";

// SECTION: stale saved findings
const lacksProposedFix = (file: string) =>
  (readStoredJson<{ findings?: unknown[] }>(file)?.findings ?? []).some(
    (finding) =>
      !isRecord(finding) || typeof finding["proposedFix"] !== "string"
  );

/** Read-only preflight over every completed and pending payload, so the refusal precedes each write of the handler. */
const refuseStaleFindings = (directory: string) => {
  for (const { name } of listRounds(directory)) {
    const round = path.join(directory, name);

    if (
      [reviewFindingsFile(round), reviewPendingFile(round)].some(
        lacksProposedFix
      )
    ) {
      throw new ToolError(
        4,
        "stale-findings",
        `Saved findings in ${path.basename(directory)} come from an earlier Dispatch version; finish that review on the version that started it`
      );
    }
  }
};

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
      1,
      "invalid-input",
      "--note takes one note record by orchestrator (a JSON object or a one-item array)"
    );
  }

  const key = typeof note["key"] === "string" ? note["key"] : "";
  const parsed = parseLiteNoteKey(key);

  if (parsed?.review !== review) {
    throw new ToolError(
      1,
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
    const roundDir = reviewRoundDirectory(reviewDir, parsed.round);

    if (!roundRecordsArtifact(roundDir, artifact)) {
      throw new ToolError(
        1,
        "invalid-input",
        `--note round ${parsed.round} of ${review} does not record this artifact path`
      );
    }

    return await append();
  }

  const round = latestArtifactRound(reviewDir, artifact)?.number;

  if (round === undefined || parsed.round !== round) {
    throw new ToolError(
      1,
      "invalid-input",
      `--note round must be the latest completed round of ${review} for this artifact (${round ?? "none"})`
    );
  }

  return await append();
};

// NOTE: the owed round is an earlier one (the new round has no rulings yet), so the result reports it and never refuses (warn only).
const withOwedLite = (
  result: HandlerResult,
  lite: OwedRoundResult
): HandlerResult => {
  const { value } = result;

  if (
    !result.ok ||
    !isRecord(value) ||
    value["skipped"] === true ||
    (lite.owed === undefined && lite.warning === undefined)
  ) {
    return result;
  }

  const earlier = value["warning"];

  // The lite brief selects the newest completed round, so the skipped round can only be explained by a note.
  const liteWarnings = [
    ...(lite.owed
      ? [
          `fix-review-lite skipped for ${lite.owed.review} round ${lite.owed.round}; record a note explaining the skip`,
        ]
      : []),
    ...(lite.warning === undefined ? [] : [lite.warning]),
  ].join("; ");

  const warning = [
    ...(typeof earlier === "string" && earlier !== "" ? [earlier] : []),
    liteWarnings,
  ].join("; ");

  // A summary already at its byte bound keeps its own text; the value warning still carries the note.
  const prefixed = `warning: ${liteWarnings}; ${result.summary}`;

  return {
    ...result,
    value: {
      ...value,
      ...(lite.owed && { owedLite: lite.owed }),
      warning,
    },
    summary:
      Buffer.byteLength(prefixed, "utf-8") <= SUMMARY_MAX_BYTES
        ? prefixed
        : result.summary,
  };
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

// oxlint-disable-next-line eslint/complexity -- review dispatch validates one branch per target, kind, level, and gate; refactor deferred to avoid behavior drift.
const runReview = async (ctx: HandlerContext, noted: NoteOutcome) => {
  const { session, manifest, deps } = ctx;

  if (ctx.args.length !== 1) {
    throw new ToolError(
      1,
      "invalid-input",
      `One review target is required: ${
        CODE_TARGETS
      }; plan and design targets are artifact paths`
    );
  }

  const requested = present(ctx.args[0], "the review target");

  const requestedKind = requestedReviewKind(ctx.values, ctx.args);

  const knownKind = REVIEW_KINDS.find((value) => value === requestedKind);

  if (!knownKind) {
    throw new ToolError(
      1,
      "invalid-input",
      "Review kind must be code, plan or design"
    );
  }

  const kind: ReviewKind = knownKind;
  let fold = foldLedger(session);

  const requestedLevel = selectedLevel(fold, ctx.values["level"]);

  if (!isLevel(requestedLevel)) {
    throw new ToolError(1, "invalid-input", "Unknown level");
  }

  const level = requestedLevel;

  // SECTION: target and stale-findings preflight
  const artifact =
    kind === "code"
      ? requested
      : path.resolve(manifest.repositoryRoot, requested);

  const bound = binding(fold);

  const isBoundTask = (id: string) => {
    if (!bound) {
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

  const target =
    kind === "code" ? classifyCodeTarget(requested, isBoundTask) : undefined;

  // Worktree rounds count per HEAD, so a commit starts a new series instead of inheriting an older change's cap.
  let series = "";

  if (target === "worktree") {
    const head = await git(deps, manifest.repositoryRoot, [
      "rev-parse",
      "--verify",
      "--end-of-options",
      "HEAD^{commit}",
    ]);

    if (head.exit) {
      throw new ToolError(
        1,
        "invalid-input",
        `Cannot resolve revision HEAD; ${CODE_TARGETS}`
      );
    }

    series = `@${head.stdout.trim()}`;
  }

  const review = reviewId(
    kind,
    artifact,
    isGitTarget(target) ? series : undefined
  );

  const directory = reviewDirectory(session, review);
  const cache = createReviewCache(session, review);
  refuseStaleFindings(directory);

  // SECTION: --note append
  // The note lands after pure argument validation and before every gate, so a later refusal leaves it durable.
  if (ctx.values["note"] !== undefined) {
    // Pins validate before the durable append; a run without --note keeps its gate-first refusal order.
    parsePinsFlag(ctx.values["pins"]);

    try {
      if (kind === "code") {
        throw new ToolError(
          1,
          "invalid-input",
          "--note applies to plan and design review"
        );
      }

      noted.appended = await appendNote(ctx, review, artifact);
    } catch (error) {
      throw inStep(error, "note");
    }

    cache.invalidate();
    fold = cache.fold();
  }

  const gate = levelGate(fold, level);

  if (!gate.allowed) {
    throw new ToolError(4, gate.reason, gate.reason);
  }

  if (kind !== "code") {
    // Refuse before the zero-round skip so plan/design review never bypasses confirmation.
    const confirmation = confirmGate(
      fold,
      resolveSpec(ctx.values, fold, manifest.repositoryRoot).hash
    );

    if (!confirmation.allowed) {
      throw new ToolError(4, confirmation.reason, confirmation.reason);
    }
  }

  const { pins, overrides, modelPlatform, roster } = resolveLaunch(
    ctx.values,
    kind,
    level,
    deps,
    { overridesShapeRoster: false }
  );

  const cap = roster.rounds;

  const nativeFailures = ctx.nativeFailures ?? [];
  assertHostNotSandboxed(deps, roster, nativeFailures.length > 0);

  if (cache.rejections().some((state) => state.state === "escalated")) {
    throw new ToolError(
      4,
      "escalation-open",
      "Resolve the disputed MUST rejection before another confirmation round"
    );
  }

  fs.mkdirSync(directory, { recursive: true });

  const lite: OwedRoundResult =
    kind === "code" ? {} : owedLiteRound(session, fold);

  const result = await withLease(
    session,
    `review:${review}`,
    deps,
    0,
    async () =>
      await runReviewRound({
        ctx,
        cache,
        session,
        manifest,
        deps,
        kind,
        level,
        review,
        cap,
        roster,
        pins,
        overrides,
        modelPlatform,
        directory,
        artifact,
        requested,
        target,
        series,
      })
  );

  return withOwedLite(result, lite);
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
