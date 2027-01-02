import { errorMessage } from "../lib/fs-ext.ts";
import { readTextIfPresent } from "../lib/node-fs-ext.ts";
import { readManifest } from "../lib/session.ts";
import { ToolError } from "../lib/tool-error.ts";
import { artifactHash } from "./artifacts.ts";
import { governedText } from "./domain/document-lint.ts";
import {
  nextNoteOrdinal,
  parseCommitNote,
  parseLiteNote,
} from "./domain/fix-review-lite.ts";
import {
  INTEGRATION_REVIEW,
  liteNoteKey,
  liteNoteKeyPrefix,
  parseLiteNoteKey,
  SYNC_REVIEW_KEY,
} from "./domain/ids.ts";
import type { ArtifactReviewKind } from "./domain/ids.ts";
import { acceptedFindings } from "./domain/severity.ts";
import {
  baseMoves,
  integrationClosed,
  integrationRecord,
  openingFixes,
  openingRows,
} from "./integration-state.ts";
import type { OpeningFix } from "./integration-state.ts";
import { boundPlan, generatedPaths } from "./plan-view.ts";
import { binding, rowsOf } from "./records.ts";
import type { Fold } from "./records.ts";
import { admission } from "./review-admission.ts";
import { boundReviews, roundApplies } from "./review-binding.ts";
import type { BoundReview } from "./review-binding.ts";
import {
  completedReviewRounds,
  isSubstantive,
  latestArtifactReview,
  reviewDirectory,
  reviewedRound,
  reviewerInputPath,
  savedRounds,
} from "./review-state.ts";
import type { CompletedRound, Round } from "./review-state.ts";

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
  { spec }: Pick<Round, "spec">,
  artifact: string
) => {
  const specText = readTextIfPresent(spec.path);

  if (specText === null) {
    throw new ToolError("invalid-input", `Cannot read spec ${spec.path}`);
  }

  const source = readTextIfPresent(artifact);

  if (source === null) {
    throw new ToolError("invalid-input", `Cannot read artifact ${artifact}`);
  }

  return { specText, source };
};

export interface OwedRound {
  review: string;
  round: number;
}

interface OwedRoundResult {
  owed?: OwedRound;
  /** A round whose accepted fixes wait for a later round, one that a MUST requires or that has started, so no lite review is owed yet. */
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
  /** The round of an owed code review. */
  reviewed?: CompletedRound;
  warning?: string;
}

/** Null when a round file cannot be read: that proves no later round, so the lite review stays owed. */
const readAdmission = (session: string, fold: Fold, review: string) => {
  try {
    return admission(session, fold, review);
  } catch {
    return null;
  }
};

/** The budget of the round that an accepted MUST fix still needs, which no lite review replaces; null without one. */
export const mustRoundBudget = (
  session: string,
  fold: Fold,
  review: string
) => {
  const admitted = readAdmission(session, fold, review);

  return admitted?.mustNeedsRound === true ? admitted.budget : null;
};

/** Only a reviewed note, or a skipped note that the tool minted, clears the debt, and none while an accepted MUST needs a round. */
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

/** A full round that has not finalized reviews the fixes on its rerun, and the coverage gate holds delivery until then. */
const hasUnfinishedFullRound = (reviewDir: string, round: number) =>
  savedRounds(reviewDir).some(
    (saved) =>
      saved.number > round &&
      saved.round.state !== "missing" &&
      !(saved.round.state === "ok" && !isSubstantive(saved.round.value)) &&
      !saved.complete
  );

/** Only the latest review counts, since the brief and `--note` address no other; a round the brief cannot render is not owed and comes back as a warning. */
const owedArtifactRound = (
  session: string,
  fold: Fold,
  { kind, artifact, review }: BoundReview
): OwedRoundResult => {
  const reviewDir = reviewDirectory(session, review);
  const reviewed = latestArtifactReview(reviewDir, artifact);

  if (
    !reviewed ||
    acceptedFindings(rowsOf(fold, "ruling"), review, reviewed.findings)
      .length === 0
  ) {
    return {};
  }

  const { round } = reviewed.metadata;
  const admitted = readAdmission(session, fold, review);
  const held = admitted?.mustNeedsRound === true;

  try {
    const { source } = briefSources(reviewed.metadata, artifact);

    if (
      !held &&
      liteNoteClears(fold, review, round, artifactHash(kind, source))
    ) {
      return {};
    }

    // The brief refuses a round whose governed text still equals its input, so such a round is no owed check.
    const input = readTextIfPresent(reviewerInputPath(reviewDir, round));

    if (input === governedText(source)) {
      throw new ToolError("nothing-to-review", NO_CHANGE);
    }
  } catch (error) {
    if (error instanceof ToolError) {
      return {
        warning: `fix-review-lite round ${round} of ${review} is not owed: ${error.message}`,
      };
    }

    throw error;
  }

  const debt = { review, round };

  // NOTE: a round that is only allowed may never run, so only a required or started one delays the lite review; `close:` or `defer:` makes an abandoned start `optional`.
  const awaitsRound =
    held ||
    admitted?.pending === true ||
    (admitted?.budget.state === "allowed" &&
      hasUnfinishedFullRound(reviewDir, round));

  return awaitsRound ? { followup: debt } : { owed: debt };
};

export const owedLiteRound = (session: string, fold: Fold): OwedRoundResult => {
  const bound = boundDocument(session, fold);

  return bound ? owedArtifactRound(session, fold, bound) : {};
};

// SECTION: sync and code lite debt

export interface OwedSyncReview {
  merge: string;
  /** Hand-resolved paths of the sync: a `resolved` path that the plan does not mark `[GENERATED]`. */
  paths: string[];
  /** Owed repair commits made after the sync and before the next one. */
  repairs: string[];
}

/** A fix commit without review-fix metadata whose last base move is a sync: it repairs the merged content. */
const isSyncRepair = (fold: Fold, fix: OpeningFix) =>
  !fix.included &&
  fix.reviewFix === undefined &&
  baseMoves(fold).findLast((row) => row.seq < fix.seq)?.data.phase === "synced";

const integrationNoteKind = (key: string) => {
  if (parseLiteNoteKey(key)?.review === INTEGRATION_REVIEW) {
    return "code";
  }

  return SYNC_REVIEW_KEY.parse(key) === null ? undefined : "sync";
};

export const liteCoveredCommits = (fold: Fold) =>
  new Set(
    rowsOf(fold, "note").flatMap((row) => {
      const note = parseCommitNote(row.data.text);

      return note && note.kind === integrationNoteKind(row.key)
        ? note.commits
        : [];
    })
  );

/** A later sync never clears an owed review; `reviewedSeq` is the last full round, clearing syncs and repairs at or before it. */
export const owedSyncReview = (
  fold: Fold,
  generated: ReadonlySet<string>,
  reviewedSeq: number
): OwedSyncReview | undefined => {
  const synced = openingRows(fold, "synced");
  const covered = liteCoveredCommits(fold);

  for (const [index, sync] of synced.entries()) {
    const end = synced[index + 1]?.seq ?? Number.POSITIVE_INFINITY;
    const { merge, resolved = [] } = sync.data;

    const paths =
      covered.has(merge) || reviewedSeq >= sync.seq
        ? []
        : resolved.filter((file) => !generated.has(file));

    const repairs = openingFixes(fold)
      .filter(
        (fix) =>
          fix.seq > Math.max(sync.seq, reviewedSeq) &&
          fix.seq < end &&
          isSyncRepair(fold, fix)
      )
      .map(({ commit }) => commit)
      .filter((commit) => !covered.has(commit));

    if (paths.length > 0 || repairs.length > 0) {
      return { merge, paths, repairs };
    }
  }

  return undefined;
};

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

/** The fix commits of the open integration after `reviewedSeq` that are no sync repair, included commits among them; oldest first. */
export const codeFixes = (fold: Fold, reviewedSeq: number) =>
  openingFixes(fold)
    .filter((fix) => fix.seq > reviewedSeq && !isSyncRepair(fold, fix))
    .map((fix) => fixOf(fix));

/** The code fixes that no lite review note covers. */
export const owedCodeFixes = (fold: Fold, reviewedSeq: number) => {
  const covered = liteCoveredCommits(fold);

  return codeFixes(fold, reviewedSeq).filter(
    ({ commit }) => !covered.has(commit)
  );
};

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

    const commits = owedCodeFixes(fold, reviewed.startSeq).map(
      ({ commit }) => commit
    );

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
      reviewed,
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
