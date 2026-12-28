import fs from "node:fs";

import type { Level } from "../lib/level.ts";
import { lastSeq } from "../lib/session-db.ts";
import type { Pins, Roster, Overrides } from "../policy/roster.ts";
import { sessionMapOf } from "./artifacts.ts";
import { loadRejections } from "./confirmations.ts";
import type { Settled } from "./domain/settled.ts";
import {
  effectiveSeverity,
  findingRulings,
  refutedRating,
  reviewRulings,
} from "./domain/severity.ts";
import type { ReviewKind } from "./domain/types.ts";
import type { HandlerContext, NativeFailure } from "./handler.ts";
import { foldLedger } from "./ledger.ts";
import type { OwedRoundResult } from "./lite-debt.ts";
import { rowsOf } from "./records.ts";
import type { Fold } from "./records.ts";
import type { AdmittedFacts, ReviewBudget } from "./review-admission.ts";
import { captureReviewTarget } from "./review-capture.ts";
import type { CodeTarget } from "./review-capture.ts";
import { comparedDirs } from "./review-checkout.ts";
import type { CheckoutCheck } from "./review-checkout.ts";
import {
  finishedRounds,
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
    spec: env.ctx.values.spec,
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
    // The pre-change map is stale for code.
    contextMapFile:
      kind === "code" ? undefined : sessionMapOf(env.ctx.session, artifact),
  };
};
