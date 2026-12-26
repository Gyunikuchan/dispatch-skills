import { errorMessage } from "../lib/fs-ext.ts";
import { readTextIfPresent } from "../lib/node-fs-ext.ts";
import { readManifest } from "../lib/session.ts";
import { ToolError } from "../lib/tool-error.ts";
import { artifactHash } from "./artifacts.ts";
import { governedText } from "./domain/document-lint.ts";
import { nextNoteOrdinal, parseLiteNote } from "./domain/fix-review-lite.ts";
import {
  INTEGRATION_REVIEW,
  liteNoteKey,
  liteNoteKeyPrefix,
} from "./domain/ids.ts";
import type { ArtifactReviewKind } from "./domain/ids.ts";
import { acceptedFindings } from "./domain/severity.ts";
import {
  integrationClosed,
  integrationRecord,
  isSyncRepair,
  liteCoveredCommits,
  generatedPaths,
  openingFixes,
  openingRows,
  owedSyncReview,
} from "./integration-state.ts";
import type { OpeningFix, OwedSyncReview } from "./integration-state.ts";
import { boundPlan } from "./plan-view.ts";
import { binding, rowsOf } from "./records.ts";
import type { Fold } from "./records.ts";
import { admission } from "./review-admission.ts";
import { boundReviews, roundApplies } from "./review-binding.ts";
import type { BoundReview } from "./review-binding.ts";
import {
  completedReviewRounds,
  latestArtifactRound,
  reviewDirectory,
  reviewedRound,
  reviewerInputPath,
  savedRounds,
} from "./review-state.ts";

export const NO_CHANGE = "No change since the reviewed round input";

/** 1 means none yet. */
const nextLiteOrdinal = (fold: Fold, review: string, round: number) =>
  nextNoteOrdinal(fold.records, liteNoteKeyPrefix(review, round));

export const nextLiteNoteKey = (fold: Fold, review: string, round: number) =>
  liteNoteKey(review, round, nextLiteOrdinal(fold, review, round));

/** The bound plan, else the bound design: the one document that can owe a lite review. */
export const boundDocument = (session: string, fold: Fold) =>
  boundReviews(binding(fold), readManifest(session).repositoryRoot).at(0);

export const briefSources = (
  round: NonNullable<ReturnType<typeof latestArtifactRound>>,
  artifact: string
) => {
  const specPath = round.spec?.path;
  const specHash = round.spec?.hash;

  if (typeof specPath !== "string" || typeof specHash !== "string") {
    throw new ToolError("invalid-input", "Round records no spec path and hash");
  }

  const specText = readTextIfPresent(specPath);

  if (specText === null) {
    throw new ToolError("invalid-input", `Cannot read spec ${specPath}`);
  }

  const source = readTextIfPresent(artifact);

  if (source === null) {
    throw new ToolError("invalid-input", `Cannot read artifact ${artifact}`);
  }

  return { specPath, specHash, specText, source };
};

export interface OwedRound {
  review: string;
  round: number;
}

export interface OwedRoundResult {
  owed?: OwedRound;
  /** A round whose accepted fixes the next admitted round reviews, so no lite review is owed. */
  followup?: OwedRound;
  warning?: string;
}

/** `commits` are oldest first. */
export type OwedLite =
  | (OwedRound & { kind: "code"; commits: string[] })
  | (OwedRound & { kind: ArtifactReviewKind });

interface OwedLiteResult {
  owed?: OwedLite;
  /** Absent for a code review. */
  artifact?: string;
  /** Where the owed code round started; fixes after it are unreviewed. */
  reviewedSeq?: number;
  warning?: string;
}

/** Whether the review admits the round after the fixes' round, which re-reviews every fix of any severity. */
const reviewedByNextRound = (session: string, fold: Fold, review: string) => {
  try {
    return admission(session, fold, review).budget.state === "allowed";
  } catch {
    // NOTE: a round file that cannot be read proves no later round, so the lite review stays owed.
    return false;
  }
};

/** Only a reviewed note, or a skipped note that the tool minted, clears the debt. */
const liteNoteClears = (
  fold: Fold,
  review: string,
  round: number,
  current: string
) => {
  const last = nextLiteOrdinal(fold, review, round) - 1;
  const key = liteNoteKey(review, round, last);

  const note =
    last > 0 ? rowsOf(fold, "note").find((row) => row.key === key) : undefined;

  const parsed = note ? parseLiteNote(note.data.text) : null;

  return (
    parsed?.hash === current &&
    (parsed.mode === "reviewed" || note?.by === "tool")
  );
};

/** Only the newest completed round counts, since the brief and `--note` address no other; a round the brief cannot render is not owed and comes back as a warning. */
const owedArtifactRound = (
  session: string,
  fold: Fold,
  { kind, artifact, review }: BoundReview
): OwedRoundResult => {
  const reviewDir = reviewDirectory(session, review);
  const round = latestArtifactRound(reviewDir, artifact);

  if (
    !round ||
    acceptedFindings(rowsOf(fold, "ruling"), review, round.findings).length ===
      0
  ) {
    return {};
  }

  try {
    const { source } = briefSources(round, artifact);

    if (
      liteNoteClears(fold, review, round.number, artifactHash(kind, source))
    ) {
      return {};
    }

    // The brief refuses a round whose governed text still equals its input, so such a round is no owed check.
    const input = readTextIfPresent(reviewerInputPath(reviewDir, round.number));

    if (input === governedText(source)) {
      throw new ToolError("nothing-to-review", NO_CHANGE);
    }
  } catch (error) {
    if (error instanceof ToolError) {
      return {
        warning: `fix-review-lite round ${round.number} of ${review} is not owed: ${error.message}`,
      };
    }

    throw error;
  }

  const debt = { review, round: round.number };

  return reviewedByNextRound(session, fold, review)
    ? { followup: debt }
    : { owed: debt };
};

export const owedLiteRound = (session: string, fold: Fold): OwedRoundResult => {
  const bound = boundDocument(session, fold);

  return bound ? owedArtifactRound(session, fold, bound) : {};
};

// SECTION: code lite debt

export const fixOf = ({
  commit,
  reason,
  reviewFix,
}: Pick<OpeningFix, "commit" | "reason" | "reviewFix">) => ({
  commit,
  reason,
  plain: reviewFix === undefined,
  findings: reviewFix?.findings ?? [],
});

export type Fix = ReturnType<typeof fixOf>;

/** The fix commits of the open integration after `reviewedSeq` that are no sync repair, and every included commit, because no full round's diff holds one; oldest first. */
export const codeFixes = (fold: Fold, reviewedSeq: number) =>
  openingFixes(fold)
    .filter(
      (fix) =>
        (fix.included || fix.seq > reviewedSeq) && !isSyncRepair(fold, fix)
    )
    .map((fix) => fixOf(fix));

export const reviewedRoundOf = (session: string, fold: Fold, review: string) =>
  reviewedRound(
    completedReviewRounds(session, {
      review,
      applies: roundApplies(session, fold, review),
    })
  );

/** 0 without a reviewed round, or when a round file cannot be read. */
const reviewedSeqOf = (session: string, fold: Fold) => {
  try {
    return reviewedRoundOf(session, fold, INTEGRATION_REVIEW)?.startSeq ?? 0;
  } catch {
    // NOTE: `owedCodeRound` reports the unreadable file; here it proves no reviewed round.
    return 0;
  }
};

/** A full round that has not finalized reviews the fixes on its rerun, and the coverage gate holds delivery until then. */
const hasUnfinishedFullRound = (reviewDir: string, round: number) =>
  savedRounds(reviewDir).some(
    (saved) =>
      saved.number > round &&
      saved.round.state !== "missing" &&
      !(
        saved.round.state === "ok" && saved.round.value.mode === "confirmation"
      ) &&
      !saved.complete
  );

/** A round file that cannot be read owes nothing and comes back as a warning, so status keeps reporting. */
const owedCodeRound = (session: string, fold: Fold): OwedLiteResult => {
  if (integrationRecord(fold) === undefined || integrationClosed(fold)) {
    return {};
  }

  try {
    const reviewed = reviewedRoundOf(session, fold, INTEGRATION_REVIEW);

    if (!reviewed) {
      return {};
    }

    const covered = liteCoveredCommits(fold);

    const commits = codeFixes(fold, reviewed.startSeq)
      .map(({ commit }) => commit)
      .filter((commit) => !covered.has(commit));

    if (
      commits.length === 0 ||
      hasUnfinishedFullRound(
        reviewDirectory(session, INTEGRATION_REVIEW),
        reviewed.round
      )
    ) {
      return {};
    }

    return {
      owed: {
        kind: "code",
        review: INTEGRATION_REVIEW,
        round: reviewed.round,
        commits,
      },
      reviewedSeq: reviewed.startSeq,
    };
  } catch (error) {
    return {
      warning: `fix-review-lite round of ${INTEGRATION_REVIEW} is not owed: ${errorMessage(error)}`,
    };
  }
};

export const owedLite = (session: string, fold: Fold): OwedLiteResult => {
  const code = owedCodeRound(session, fold);

  const bound = boundDocument(session, fold);

  if (code.owed || !bound) {
    return code;
  }

  const { owed, warning } = owedArtifactRound(session, fold, bound);
  const warnings = [code.warning, warning].filter((text) => text !== undefined);

  return {
    ...(owed && {
      owed: { ...owed, kind: bound.kind },
      artifact: bound.artifact,
    }),
    ...(warnings.length > 0 && { warning: warnings.join("; ") }),
  };
};

/** The oldest owed lite review of any kind: a sync review, else what `owedLite` names. Reads files only. */
export const nextOwedLite = (
  session: string,
  fold: Fold
): OwedLiteResult & { sync?: OwedSyncReview } => {
  if (
    integrationRecord(fold) !== undefined &&
    !integrationClosed(fold) &&
    openingRows(fold, "synced").length > 0
  ) {
    const read = boundPlan(fold, readManifest(session).repositoryRoot);

    if (read.state === "unreadable") {
      throw new ToolError(
        "invalid-input",
        `Cannot read bound plan ${read.path}: ${errorMessage(read.error)}`
      );
    }

    if (read.state !== "ok") {
      throw new ToolError("lint-errors", read.reason);
    }

    const sync = owedSyncReview(
      fold,
      generatedPaths(read.plan),
      reviewedSeqOf(session, fold)
    );

    if (sync) {
      return { sync };
    }
  }

  return owedLite(session, fold);
};
