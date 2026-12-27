import fs from "node:fs";
import path from "node:path";

import { toPosixPath } from "../lib/fs-ext.ts";
import type { Level } from "../lib/level.ts";
import { lastSeq } from "../lib/session-db.ts";
import { ToolError } from "../lib/tool-error.ts";
import type { Pins, Roster, Overrides } from "../policy/roster.ts";
import { contextMapOf } from "./artifacts.ts";
import { loadRejections } from "./confirmations.ts";
import { ceilingId } from "./domain/ids.ts";
import type { Settled } from "./domain/prompt.ts";
import {
  effectiveSeverity,
  findingRulings,
  refutedRating,
  reviewRulings,
} from "./domain/severity.ts";
import type { ReviewKind } from "./domain/types.ts";
import { underfillNote } from "./fanout/launch.ts";
import type { HandlerContext, NativeFailure } from "./handler.ts";
import { withLedger } from "./ledger-append.ts";
import { foldLedger } from "./ledger.ts";
import type { OwedRoundResult } from "./lite-debt.ts";
import { refuse } from "./output.ts";
import { ceilingOptions, rowsOf } from "./records.ts";
import type { Fold } from "./records.ts";
import { admission } from "./review-admission.ts";
import type { AdmittedFacts, ReviewBudget } from "./review-admission.ts";
import { captureReviewTarget } from "./review-capture.ts";
import type { CodeTarget } from "./review-capture.ts";
import { comparedDirs } from "./review-checkout.ts";
import type { CheckoutCheck } from "./review-checkout.ts";
import { coverageBreakerNote } from "./review-notices.ts";
import {
  finishedRounds,
  readRound,
  reviewPendingFile,
  reviewRoundDirectory,
  reviewRoundFile,
  reviewRulingSnapshot,
  savedRounds,
} from "./review-state.ts";
import type { FinishedRound } from "./review-state.ts";

type Rejections = ReturnType<typeof loadRejections>;

/** One `review run` call's reads. The ledger fold and the rejection states reload once `MAX(seq)` moves; templates never change during a call. A cached fold is read-only: no caller mutates it or hands it to a ledger write, which folds its own copy. */
interface ReviewCache {
  template: (file: string) => string;
  fold: () => Fold;
  rejections: () => Rejections;
  /** Runs every write of this review's round.json or findings.json: the rejection states read both, and `MAX(seq)` does not show the write. */
  writeRound: (write: () => void) => void;
}

export const createReviewCache = (
  session: string,
  review: string
): ReviewCache => {
  const templates = new Map<string, string>();
  let folded: Fold | undefined;
  let rejected: { seq: number; states: Rejections } | undefined;

  const fold = () => {
    if (folded === undefined || folded.lastSeq !== lastSeq(session)) {
      folded = foldLedger(session);
    }

    return folded;
  };

  return {
    template: (file) => {
      const cached = templates.get(file) ?? fs.readFileSync(file, "utf-8");
      templates.set(file, cached);

      return cached;
    },
    fold,
    rejections: () => {
      const current = fold();

      if (rejected?.seq !== current.lastSeq) {
        rejected = {
          seq: current.lastSeq,
          states: loadRejections(session, current, review),
        };
      }

      return rejected.states;
    },
    writeRound: (write) => {
      write();
      rejected = undefined;
    },
  };
};

export interface ReviewRoundEnv {
  ctx: HandlerContext;
  cache: ReviewCache;
  kind: ReviewKind;
  level: Level;
  review: string;
  cap: number;
  roster: Roster;
  nativeFailures: readonly NativeFailure[];
  pins: Pins | null;
  overrides: Overrides;
  /** The one platform that may take `overrides.model`; absent without `--model`. */
  modelPlatform: string | undefined;
  directory: string;
  artifact: string;
  requested: string;
  /** Absent for plan and design reviews. */
  target: CodeTarget | undefined;
  series: string;
  /** The plan or design round that owes a fix-review-lite; always empty for a code review. */
  lite: OwedRoundResult;
}

/** The admitted round and the earlier rounds it builds on, read once; ledger-derived state is re-read where a move check needs it. */
export interface RoundView extends AdmittedFacts {
  env: ReviewRoundEnv;
  admitted: ReviewBudget;
  n: number;
  cap1: number;
  dir: string;
  roundFile: string;
  pendingFile: string;
  /** The finished rounds before this one, oldest first. */
  earlier: FinishedRound[];
  /** Round n - 1, when it finished. */
  previous: FinishedRound | undefined;
  settled: Settled[];
  contextMapFile: string | undefined;
}

// SECTION: Shared readers

export const captureTarget = async (env: ReviewRoundEnv) =>
  await captureReviewTarget(env.ctx, {
    kind: env.kind,
    artifact: env.artifact,
    requested: env.requested,
    target: env.target,
    spec: env.ctx.values["spec"],
  });

export const rulingRows = ({ cache, review }: ReviewRoundEnv) =>
  reviewRulings(rowsOf(cache.fold(), "ruling"), review);

export const rulingSnapshot = (view: RoundView) =>
  reviewRulingSnapshot(
    view.env.review,
    view.earlier.map(({ findings }) => findings),
    rulingRows(view.env)
  );

export const checkoutCheck = (
  { env: { ctx, target, requested }, dir }: RoundView,
  cwd: string
): CheckoutCheck => ({
  deps: ctx.deps,
  session: ctx.session,
  dir,
  dirs: comparedDirs({
    session: ctx.session,
    repositoryRoot: ctx.manifest.repositoryRoot,
    cwd,
    target,
    requested,
  }),
});

// SECTION: Admission

export const noReviewer = ({ cap, roster, level }: ReviewRoundEnv) =>
  cap > 0
    ? `No live or usable reviewer is configured for this review; restore a platform or configure one${underfillNote(
        roster
      )}`
    : `Review at ${level} has no reviewers; raise the level to continue`;

// The empty quote fails validation until the user's own words fill it.
const ceilingSkeleton = (review: string, id: string) => ({
  kind: "escalation",
  by: "user",
  quote: "",
  key: `${id}:resolved`,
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
  const last = finishedRounds(
    savedRounds(directory).filter(({ number }) => number < n)
  ).at(-1);

  if (!last) {
    return;
  }

  const rulings = rowsOf(cache.fold(), "ruling");

  const unruled = last.findings.findings.flatMap(({ id }) =>
    findingRulings(rulings, review, id).length ? [] : [id]
  );

  if (unruled.length) {
    const file = toPosixPath(
      path.relative(ctx.session, path.join(last.dir, "rulings.json"))
    );

    refuse(
      "findings-pending",
      `Round ${last.metadata.round} has findings with no ruling: ${unruled.join(
        ", "
      )}; append their rulings (${file}), then rerun review run`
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
        : ceilingSkeleton(review, openCeiling)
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
      ceilingSkeleton(review, id)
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

export const readRoundView = (
  env: ReviewRoundEnv,
  admitted: ReviewBudget,
  facts: AdmittedFacts
): RoundView => {
  const { kind, review, directory, artifact } = env;
  const n = admitted.nextRound;
  const dir = reviewRoundDirectory(directory, n);

  const earlier = finishedRounds(
    savedRounds(directory).filter(({ number }) => number < n)
  );

  const settledRulings = rulingRows(env);
  const settledRejections = env.cache.rejections();

  const settled: Settled[] = earlier.flatMap((value) =>
    value.findings.findings.flatMap((finding) => {
      const history = findingRulings(settledRulings, review, finding.id);

      const ruling = history.at(-1);
      const rating = refutedRating(finding, history);

      const state = settledRejections.find(
        (rejection) => rejection.request.finding === finding.id
      );

      return ruling
        ? [
            {
              id: finding.id,
              locus: finding.locus,
              defect: finding.defect,
              severity: effectiveSeverity(finding, history),
              ...(rating && {
                rating: `${rating.impact}/${rating.trigger} (${rating.severity})`,
              }),
              ...(state && {
                rejectionConfirmed: state.state === "confirmed",
              }),
              ruling: ruling.data.ruling,
              reason: ruling.data.rationale,
            },
          ]
        : [];
    })
  );

  return {
    env,
    ...facts,
    admitted,
    n,
    cap1: admitted.cap,
    dir,
    roundFile: reviewRoundFile(dir),
    pendingFile: reviewPendingFile(dir),
    earlier,
    previous: earlier.find(({ metadata }) => metadata.round === n - 1),
    settled,
    // Maps are per-session, keyed by artifact basename (phase-named); code reviews never receive one because the pre-change map is stale for code.
    contextMapFile:
      kind === "code"
        ? undefined
        : path.join(env.ctx.session, contextMapOf(path.basename(artifact))),
  };
};
