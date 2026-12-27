import { ToolError } from "../lib/tool-error.ts";
import type { RefusalReason } from "../lib/tool-error.ts";
import { boundRejections } from "./confirmations.ts";
import type { RejectionState } from "./confirmations.ts";
import { coverageState } from "./coverage.ts";
import { INTEGRATION_REVIEW } from "./domain/ids.ts";
import {
  duplicateOriginal,
  findingRulings,
  gatingSeverity,
  rejectionSettles,
} from "./domain/severity.ts";
import type { CriterionStatus } from "./domain/types.ts";
import { criterionStatuses, currentTree, owedProof } from "./evidence.ts";
import { codeReviewOwed } from "./gates.ts";
import { headCommit, isAncestor, listCommits } from "./git.ts";
import type { HandlerContext } from "./handler.ts";
import { phasesOf } from "./host-config.ts";
import { preservedInspections } from "./inspection-sync.ts";
import { openFollowUp, openingFixes } from "./integration-state.ts";
import type { OwedSyncReview } from "./integration-state.ts";
import { lateFixScope } from "./late-fix-paths.ts";
import { nextOwedLite } from "./lite-debt.ts";
import type { OwedLite } from "./lite-debt.ts";
import { present } from "./narrow.ts";
import { checks, loadPlan } from "./plan-view.ts";
import { openEscalations, rowsOf } from "./records.ts";
import type { Fold } from "./records.ts";
import { admission } from "./review-admission.ts";
import { roundApplies } from "./review-binding.ts";
import { coverageBreakerNote } from "./review-notices.ts";
import { completedReviewRounds, reviewedRound } from "./review-state.ts";
import type { CompletedRound } from "./review-state.ts";
import { storyState, workState } from "./story-state.ts";
import {
  currentRuntimeVerification,
  openRechecks,
  unaddressedRequiredFixes,
  verificationRows,
  verifierOut,
} from "./verification-state.ts";

/** The delivery help names them all. */
export const DELIVERY_REASONS = [
  "follow-up-empty",
  "review-confirmation-required",
  "coverage-required",
  "review-required",
  "checks-required",
  "sync-review-required",
  "fix-review-lite-required",
  "verification-required",
  "story-required",
] as const satisfies readonly RefusalReason[];

type DeliveryReason = (typeof DELIVERY_REASONS)[number];

/** The status route that a block selects; `review` routes by the round state, the others name the step that clears the gate. */
type DeliveryRoute =
  | "follow-up-empty"
  | "review"
  | "checks-pending"
  | "inspection-pending"
  | "manual-complete-pending"
  | "sync-review-pending"
  | "verification-pending"
  | "review-settled"
  | "fix-review-lite-pending"
  | "story-required";

interface ReviewBlock {
  reason: DeliveryReason;
  route: "review";
  message: string;
}

interface StepBlock {
  reason: DeliveryReason;
  route: Exclude<DeliveryRoute, "review">;
  message?: string;
  evidence?: string;
  /** The reviewed round whose later fix commits still lack a lite review. */
  owedLite?: OwedLite;
}

export type DeliveryBlock = ReviewBlock | StepBlock;

const reviewBlock = (reason: DeliveryReason, message: string): ReviewBlock => ({
  reason,
  route: "review",
  message,
});

/** An open follow-up without a named commit or a commit of its own would deliver nothing. */
export const followUpEmpty = (fold: Fold) => {
  const open = openFollowUp(fold);

  return (
    open !== undefined && !openingFixes(fold).some(({ seq }) => seq >= open.seq)
  );
};

// SECTION: review convergence

const reportsFinding = (round: CompletedRound, id: string) =>
  round.findings.some(
    (finding) =>
      finding.id === id ||
      finding.unresolvedOf === id ||
      finding.recurrenceOf === id
  );

const namesFinding = (fold: Fold, round: CompletedRound, id: string) =>
  rowsOf(fold, "integrate", "fix").some(
    ({ seq, data: { reviewFix } }) =>
      seq > round.startSeq &&
      reviewFix?.review === INTEGRATION_REVIEW &&
      reviewFix.findings.includes(id)
  );

const unsettledMust = (
  fold: Fold,
  rounds: readonly CompletedRound[],
  reviewed: CompletedRound,
  confirmed: ReadonlySet<string>
) => {
  const last = present(rounds.at(-1), "the last review round");

  const reports = rounds.flatMap((round) =>
    round.findings.map((finding) => ({ finding, round }))
  );

  const rulingsOf = (id: string) =>
    findingRulings(rowsOf(fold, "ruling"), INTEGRATION_REVIEW, id);

  // Stricter than status `findings-pending`: an acceptance settles a MUST only once a later review of a changed head has not reported it again.
  const settled = (
    { finding, round }: (typeof reports)[number],
    seen = new Set<string>()
  ): boolean => {
    if (seen.has(finding.id)) {
      return false;
    }

    seen.add(finding.id);

    const history = rulingsOf(finding.id);
    const ruling = history.at(-1);

    if (!ruling) {
      return false;
    }

    const { ruling: kind, rationale } = ruling.data;

    if (kind === "rejected") {
      return rejectionSettles(finding, history, confirmed);
    }

    if (kind === "duplicate") {
      const id = duplicateOriginal(rationale, finding.id);
      const original = reports.find((report) => report.finding.id === id);

      return original !== undefined && settled(original, seen);
    }

    return (
      kind === "accepted" &&
      ruling.seq <= reviewed.startSeq &&
      reviewed.head !== round.head &&
      !reportsFinding(reviewed, finding.id) &&
      !reportsFinding(last, finding.id) &&
      !namesFinding(fold, reviewed, finding.id)
    );
  };

  return reports.find(
    (report) =>
      gatingSeverity(report.finding, rulingsOf(report.finding.id)) === "MUST" &&
      !settled(report)
  );
};

const unrecordedCommit = (fold: Fold, commits: readonly string[]) => {
  const recorded = new Set(
    rowsOf(fold, "integrate", "fix", "synced", "reopened").map(({ data }) =>
      data.phase === "fix" ? data.commit : data.merge
    )
  );

  return commits.find((commit) => !recorded.has(commit));
};

/** A level that staffs no code round with no round run owes none. */
const convergence = async (
  ctx: Pick<HandlerContext, "deps" | "session" | "config">,
  fold: Fold,
  cwd: string,
  confirmed: ReadonlySet<string>
) => {
  const rounds = completedReviewRounds(ctx.session, {
    applies: roundApplies(ctx.session, fold, INTEGRATION_REVIEW),
    strict: true,
  });

  const reviewed = reviewedRound(rounds);

  if (!reviewed) {
    if (
      rounds.length === 0 &&
      !codeReviewOwed(fold, phasesOf(ctx.config)["code-review"])
    ) {
      return null;
    }

    return reviewBlock(
      "review-required",
      "no review round has finished for this integration; run review run, then rerun worktree deliver"
    );
  }

  const head = await headCommit(ctx.deps, cwd);

  if (
    head !== reviewed.head &&
    !(await isAncestor(ctx.deps, cwd, reviewed.head, head))
  ) {
    return reviewBlock(
      "review-required",
      `the reviewed head ${reviewed.head} is not an ancestor of HEAD ${head}; run review run`
    );
  }

  if (head !== reviewed.head) {
    const range = `${reviewed.head}..${head}`;

    const stray = unrecordedCommit(
      fold,
      await listCommits(ctx.deps, cwd, range, "--first-parent")
    );

    if (stray !== undefined) {
      return reviewBlock(
        "review-required",
        `commit ${stray} follows the reviewed head ${reviewed.head} with no fix or sync record; run review run`
      );
    }
  }

  const unsettled = unsettledMust(fold, rounds, reviewed, confirmed);

  if (unsettled) {
    return reviewBlock(
      "review-required",
      `MUST finding ${unsettled.finding.id} of round ${unsettled.round.round} is not settled; rule on it, fix it, and run review run on the fixed head`
    );
  }

  const open = openEscalations(fold);

  if (open.length) {
    return reviewBlock(
      "review-required",
      `open escalation ${open.map((row) => row.data.id).join(", ")}; record the decision first`
    );
  }

  return null;
};

// SECTION: coverage

const coverageBlock = (
  ctx: Pick<HandlerContext, "session">,
  fold: Fold
): DeliveryBlock | null => {
  const coverage = coverageState(ctx.session, fold, INTEGRATION_REVIEW);

  if (coverage.state === "unreadable") {
    return reviewBlock("coverage-required", coverage.message);
  }

  if (coverage.decision !== "rerun" && coverage.decision !== "user") {
    return null;
  }

  // The message follows launch admission, which can stop a rerun for a user decision once the coverage round is used.
  const admitted = coverage.open.length
    ? admission(ctx.session, fold, INTEGRATION_REVIEW)
    : null;

  const budget = admitted?.budget;
  const user = budget?.state === "requires-coverage-decision";

  const breaker = admitted
    ? coverageBreakerNote(
        admitted.facts.coverageSlots,
        admitted.budget.nextRound > admitted.budget.ceiling
      )
    : "";

  return reviewBlock(
    "coverage-required",
    `Review coverage: ${
      coverage.open.length
        ? `open slots ${coverage.open.join(", ")}${
            user
              ? `; needs a user decision: accept reduced coverage${
                  budget.nextRound > budget.ceiling
                    ? ""
                    : " or grant one more coverage round"
                }`
              : "; rerun them"
          }${breaker}`
        : `round ${coverage.incomplete} is incomplete`
    }`
  );
};

// SECTION: evidence gates

const missingCriteria = async (
  ctx: Pick<HandlerContext, "deps" | "session">,
  fold: Fold,
  planChecks: ReturnType<typeof checks>,
  cwd: string
) => {
  const current = await currentTree(ctx.deps, ctx.session, cwd);

  return criterionStatuses(
    fold,
    planChecks,
    current,
    await preservedInspections(ctx.deps, cwd, fold, planChecks, current)
  ).filter((row) => row.state === "missing");
};

const checksBlock = (
  planChecks: ReturnType<typeof checks>,
  rows: readonly CriterionStatus[]
): DeliveryBlock => {
  // Every missing automated row names the same commands, so they list once.
  const commands = [...new Set(rows.flatMap((row) => row.commands ?? []))];

  // Later gates can still move the tree, so a missing command hides the rulings and the user's decision, which a move would void.
  if (commands.length > 0) {
    return {
      reason: "checks-required",
      route: "checks-pending",
      message: `The merged tree has no pass or waiver for ${commands.map((command) => `\`${command}\``).join(", ")}; run check run, then rerun worktree deliver; the user may waive a command that still fails by its exact text`,
    };
  }

  const { inspections, reviews } = owedProof(
    planChecks,
    rows.map((row) => row.criterion)
  );

  const steps = [
    ...(inspections.length
      ? [`append an inspection ruling for ${inspections.join(", ")}`]
      : []),
    ...(reviews.length
      ? [
          `ask the user for a manual-complete on ${reviews.join(", ")} on the current clean tree`,
        ]
      : []),
  ].join(", then ");

  // The user's decision comes last, because every earlier step can move the tree and void it.
  const message = `The merged tree has no ruling or decision for ${[...inspections, ...reviews].join(", ")}; ${steps}, then rerun worktree deliver`;

  return inspections.length
    ? {
        reason: "checks-required",
        route: "inspection-pending",
        message,
        evidence: inspections.join(", "),
      }
    : {
        reason: "checks-required",
        route: "manual-complete-pending",
        message,
        evidence: reviews.join(", "),
      };
};

const syncReviewBlock = (owed: OwedSyncReview): DeliveryBlock => ({
  reason: "sync-review-required",
  route: "sync-review-pending",
  message: `Sync merge ${owed.merge} needs a lite review; run brief fix-review-lite, rule on its claims, append the skeleton that the brief returns, then rerun worktree deliver; owed for ${[
    ...owed.paths.map((file) => `resolved ${file}`),
    ...owed.repairs.map((commit) => `repair ${commit}`),
  ].join(", ")}`,
});

const owedCodeBlock = (
  owed: Extract<OwedLite, { kind: "code" }>
): DeliveryBlock => ({
  reason: "fix-review-lite-required",
  route: "fix-review-lite-pending",
  owedLite: owed,
  message: `Fixes after review round ${owed.round} need a lite review; run brief fix-review-lite, rule its claims, append the skeleton that the brief returns, then rerun worktree deliver; owed for ${owed.commits.join(", ")}`,
});

// SECTION: story

/** `report render` returns all problems. */
const PROBLEMS_SHOWN = 3;

type Story = Pick<
  Awaited<ReturnType<typeof storyState>>,
  "path" | "state" | "problems"
>;

export const storyCause = ({ state, problems }: Story) => {
  const rest = problems.length - PROBLEMS_SHOWN;

  return state === "missing"
    ? "the file is missing"
    : `${problems
        .slice(0, PROBLEMS_SHOWN)
        .map(({ part, message }) => `${part}: ${message}`)
        .join("; ")}${rest > 0 ? `; and ${rest} more` : ""}`;
};

export const storyRefusal = (story: Story) =>
  story.state === "valid"
    ? null
    : new ToolError(
        "story-required",
        `No valid story at ${story.path}: ${storyCause(story)}; write it by the walkthrough template and check it with report render`
      );

// SECTION: predicate

export const rejectionBlock = (states: readonly RejectionState[]) => {
  const pending = states.find((state) => state.state !== "confirmed");

  return (
    pending &&
    reviewBlock(
      "review-confirmation-required",
      `MUST rejection ${pending.request.review}/${pending.request.finding} is ${pending.state}; confirm it through a confirmation-only round before delivery`
    )
  );
};

/**
 * Both callers read the same gates in one order, so status routes the step that deliver would refuse. A missing automated row comes first; inspection rows, then the user's `manual-complete` rows, wait behind every step that can move the integration tree, so a later re-check cannot invalidate them.
 * The story moves no tree, so it comes last.
 */
export const deliveryReadiness = async (
  ctx: Pick<HandlerContext, "deps" | "session" | "manifest" | "config">,
  fold: Fold,
  cwd: string
): Promise<DeliveryBlock | null> => {
  if (followUpEmpty(fold)) {
    return {
      reason: "follow-up-empty",
      route: "follow-up-empty",
      message:
        "The open follow-up holds no change; make it in the integration checkout and run worktree commit, or run worktree drop",
    };
  }

  const states = boundRejections(ctx, fold);
  const rejection = rejectionBlock(states);

  if (rejection) {
    return rejection;
  }

  const converged = await convergence(
    ctx,
    fold,
    cwd,
    new Set(
      states
        .filter((state) => state.request.review === INTEGRATION_REVIEW)
        .map((state) => state.request.finding)
    )
  );

  if (converged) {
    return converged;
  }

  const coverage = coverageBlock(ctx, fold);

  if (coverage) {
    return coverage;
  }

  const plan = loadPlan(fold, ctx.manifest);
  const planChecks = checks(plan);
  const missing = await missingCriteria(ctx, fold, planChecks, cwd);
  const missingBlock = missing.length ? checksBlock(planChecks, missing) : null;

  if (missingBlock?.route === "checks-pending") {
    return missingBlock;
  }

  const { sync, owed } = nextOwedLite(ctx.session, fold);

  if (sync) {
    return syncReviewBlock(sync);
  }

  if (owed?.kind === "code") {
    return owedCodeBlock(owed);
  }

  if (!currentRuntimeVerification(fold)) {
    const recorded = verificationRows(fold, "integration").length > 0;

    return {
      reason: "verification-required",
      route:
        !recorded || verifierOut(fold) || openRechecks(fold).length > 0
          ? "verification-pending"
          : "review-settled",
    };
  }

  const unproven = await unaddressedRequiredFixes(
    ctx.deps,
    cwd,
    fold,
    lateFixScope(plan)
  );

  if (unproven.length) {
    return {
      reason: "verification-required",
      route: "review-settled",
      evidence: unproven.map(({ commit }) => commit).join(", "),
      message: `Late fixes touch required paths with no re-check: ${unproven
        .map(({ commit, paths }) => `${commit} (${paths.join(", ")})`)
        .join(
          "; "
        )}; record a verification with covers <commit>, or a late-fix:<commit> unaffected ruling, then rerun worktree deliver`,
    };
  }

  if (missingBlock) {
    return missingBlock;
  }

  const story = storyRefusal(
    await storyState(ctx, await workState(ctx, fold, cwd))
  );

  return story
    ? {
        reason: "story-required",
        route: "story-required",
        message: story.message,
      }
    : null;
};
