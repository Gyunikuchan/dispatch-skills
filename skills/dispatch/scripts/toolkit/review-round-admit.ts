import { ToolError } from "../lib/tool-error.ts";
import { ceilingId } from "./domain/ids.ts";
import { unruledFindings } from "./domain/severity.ts";
import { underfillNote } from "./fanout/launch.ts";
import { withLedger } from "./ledger-append.ts";
import { refuse } from "./output.ts";
import { ceilingOptions, rowsOf } from "./records.ts";
import { admission } from "./review-admission.ts";
import { coverageBreakerNote } from "./review-notices.ts";
import type { ReviewRoundEnv } from "./review-round-view.ts";
import {
  finishedRounds,
  readRound,
  reviewPointer,
  reviewRoundDirectory,
  reviewRulingsFile,
  savedRounds,
} from "./review-state.ts";

export const noReviewer = ({ cap, roster, level }: ReviewRoundEnv) =>
  cap > 0
    ? `No live or usable reviewer is configured for this review; restore a platform or configure one${underfillNote(
        roster
      )}`
    : `Review at ${level} has no reviewers; raise the level to continue`;

// The empty quote fails validation until the user's own words fill it.
// The budget sequence in the key lets a second question at one ceiling store its answer.
const ceilingSkeleton = (review: string, id: string, asOfSeq: number) => ({
  kind: "escalation",
  by: "user",
  quote: "",
  key: `${id}:resolved-${asOfSeq}`,
  data: {
    id,
    state: "resolved",
    summary: `<${ceilingOptions(review).join("|")}>: <evidence>`,
  },
});

/** A new round over findings that hold no ruling would report them again at full cost. */
const refuseUnruled = (
  { cache, review, directory, ctx }: ReviewRoundEnv,
  n: number
) => {
  const unruled = unruledFindings(
    finishedRounds(savedRounds(directory).filter(({ number }) => number < n)),
    rowsOf(cache.fold(), "ruling"),
    review
  );

  if (unruled.length) {
    const files = unruled.map(({ round }) =>
      reviewPointer(ctx.session, reviewRulingsFile(round.dir))
    );

    refuse(
      "findings-pending",
      `Findings with no ruling: ${unruled
        .flatMap(({ ids }) => ids)
        .join(
          ", "
        )}; append their rulings (${files.join(", ")}), then rerun review run`
    );
  }
};

/** The admitted budget and round facts, or the skip result of a fresh review at a zero-round level; every other admission outcome refuses. */
export const admit = async (env: ReviewRoundEnv) => {
  const { level, review, cap, directory } = env;
  const { session, deps } = env.ctx;

  const {
    budget: admitted,
    facts,
    rounds,
    openCeiling,
    unreadableCoverage,
  } = admission(session, env.cache.fold(), review, {
    cap,
    rejections: env.cache.rejections(),
  });

  const n = admitted.nextRound;

  if (!cap && !rounds) {
    return {
      skipped: {
        ok: true,
        value: { skipped: true, level },
        summary: `review skipped at ${level}`,
      },
    } as const;
  }

  if (admitted.state === "escalation-open") {
    refuse(
      "escalation-open",
      "Resolve the open review escalation (ledger query --kind escalation) before another round",
      openCeiling === undefined
        ? undefined
        : ceilingSkeleton(review, openCeiling, admitted.asOfSeq)
    );
  }

  if (admitted.state === "requires-ceiling-resolution") {
    const id = ceilingId(review, admitted.ceiling);
    await withLedger(session, deps, async (tx) => {
      await tx.append({
        kind: "escalation",
        by: "tool",
        key: id,
        data: {
          id,
          state: "open",
          summary: `ceiling ${admitted.ceiling} reached`,
        },
      });
    });
    refuse(
      "review-ceiling",
      `Review reached ceiling ${admitted.ceiling} (escalation ${id}); present the review escalation Decision Frame, then append the skeleton with the user's option, evidence and actual quote and rerun review run`,
      ceilingSkeleton(review, id, admitted.asOfSeq)
    );
  }

  if (unreadableCoverage !== undefined) {
    throw new ToolError("coverage-required", unreadableCoverage);
  }

  // NOTE: a started all-failed round has no findings.json and counts as neither complete nor incomplete, so its reuse skips the new-round decision.
  if (admitted.state === "requires-coverage-decision") {
    const past = n > admitted.ceiling;

    throw new ToolError(
      "coverage-decision",
      `Coverage stays open for ${
        admitted.coverage?.state === "readable"
          ? admitted.coverage.open.join(", ")
          : review
      }; ask the user to accept reduced coverage (user escalation coverage:${
        review
      }:<key>, summary "accept: <slot>[, <slot>]")${
        past
          ? `; no coverage round runs past ceiling ${admitted.ceiling}`
          : ' or grant one more coverage round (summary "grant: <reason>")'
      }, with their quote${coverageBreakerNote(facts.coverageSlots, past)}`
    );
  }

  const existingRound = readRound(reviewRoundDirectory(directory, n));

  if (
    !cap &&
    !existingRound &&
    !env.cache.rejections().some((state) => state.state === "pending")
  ) {
    throw new ToolError("level-unapproved", noReviewer(env));
  }

  if (!existingRound && !facts.rerun) {
    refuseUnruled(env, n);
  }

  return { admitted, facts } as const;
};
