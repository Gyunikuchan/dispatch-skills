import { boundRejections } from "./confirmations.ts";
import type { RejectionState } from "./confirmations.ts";
import { coverageState } from "./coverage.ts";
import { INTEGRATION_REVIEW } from "./domain/ids.ts";
import {
  effectiveSeverity,
  findingRulings,
  gatingSeverity,
} from "./domain/severity.ts";
import type { ParsedPlan } from "./domain/types.ts";
import {
  criterionStatuses,
  currentTree,
  inspectionSubjects,
} from "./evidence.ts";
import type { CriterionStatus } from "./evidence.ts";
import { codeReviewOwed } from "./gates.ts";
import { gitOk, isAncestor, readOnlyEnv, headCommit } from "./git.ts";
import type { HandlerContext } from "./handler.ts";
import { preservedInspections } from "./inspection-sync.ts";
import { generatedPaths, owedSyncReview } from "./integration-state.ts";
import { lateFixScope } from "./late-fix-paths.ts";
import type { LedgerTransaction } from "./ledger-append.ts";
import { owedCodeRound, reviewedSeqOf } from "./lite-debt.ts";
import type { OwedLite } from "./lite-debt.ts";
import { present } from "./narrow.ts";
import { ToolError, refuse } from "./output.ts";
import { checks, loadPlan } from "./plan-view.ts";
import { latest, openEscalations, rowsOf } from "./records.ts";
import type { Fold } from "./records.ts";
import { admission } from "./review-admission.ts";
import { roundApplies } from "./review-binding.ts";
import { completedReviewRounds, reviewedRound } from "./review-state.ts";
import type { CompletedRound } from "./review-state.ts";
import {
  currentRuntimeVerification,
  openRechecks,
  unaddressedRequiredFixes,
  verificationRows,
  verifierOut,
} from "./verification-state.ts";

/** The status route that a block selects; `review` routes by the round state, the others name the step that clears the gate. */
type DeliveryRoute =
  | "review"
  | "checks-pending"
  | "inspection-pending"
  | "manual-complete-pending"
  | "sync-review-pending"
  | "verification-pending"
  | "review-settled"
  | "fix-review-lite-pending";

/** Every refusal reason of the gates that `deliveryReadiness` reads. */
export const DELIVERY_REASONS = [
  "review-confirmation-required",
  "review-required",
  "coverage-required",
  "checks-required",
  "sync-review-required",
  "fix-review-lite-required",
  "verification-required",
] as const;

type DeliveryReason = (typeof DELIVERY_REASONS)[number];

export interface DeliveryBlock {
  reason: DeliveryReason;
  route: DeliveryRoute;
  message?: string;
  evidence?: string;
  /** The reviewed round whose later fix commits still lack a lite review. */
  owedLite?: OwedLite;
}

const reviewBlock = (
  reason: DeliveryReason,
  message: string
): DeliveryBlock => ({
  reason,
  route: "review",
  message,
});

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

/** The first MUST finding without a settling ruling, if any. */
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
      return (
        effectiveSeverity(finding, history) !== "MUST" ||
        confirmed.has(finding.id)
      );
    }

    if (kind === "duplicate") {
      const original = reports.find(
        (report) =>
          report.finding.id !== finding.id &&
          rationale.includes(report.finding.id)
      );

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
    rowsOf(fold, "integrate", "fix", "synced").map(({ data }) =>
      data.phase === "fix" ? data.commit : data.merge
    )
  );

  return commits.find((commit) => !recorded.has(commit));
};

/** The reviewed head must lead to HEAD through recorded commits, and every MUST finding must be settled; any other state sends the work back to review. A level that staffs no code round with no round run owes none. */
const convergence = async (
  ctx: Pick<HandlerContext, "deps" | "session" | "phases">,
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
      !codeReviewOwed(fold, ctx.phases["code-review"])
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
    const listing = await gitOk(
      ctx.deps,
      cwd,
      ["rev-list", "--reverse", "--first-parent", `${reviewed.head}..${head}`],
      readOnlyEnv()
    );

    const stray = unrecordedCommit(
      fold,
      listing.split(/\r?\n/u).filter(Boolean)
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
  let coverage;

  try {
    coverage = coverageState(ctx.session, fold, INTEGRATION_REVIEW);
  } catch (error) {
    if (error instanceof ToolError && error.reason === "coverage-required") {
      return reviewBlock("coverage-required", error.message);
    }

    throw error;
  }

  if (coverage.decision !== "rerun" && coverage.decision !== "user") {
    return null;
  }

  // The message follows launch admission, which can stop a rerun for a user decision once the coverage round is used.
  const budget = coverage.open.length
    ? admission(ctx.session, fold, INTEGRATION_REVIEW).budget
    : null;

  const user = budget?.state === "requires-coverage-decision";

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
          }`
        : `round ${coverage.incomplete} is incomplete`
    }`
  );
};

// SECTION: evidence gates

/** The criterion rows that have no current evidence for the head tree. */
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

  const missing = rows.map((row) => row.criterion);
  const inspections = inspectionSubjects(planChecks, missing);

  const reviews = planChecks
    .filter(
      (check) =>
        check.evidenceClass === "review" && missing.includes(check.criterion)
    )
    .map((check) => check.criterion);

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

const syncReviewBlock = (
  owed: NonNullable<ReturnType<typeof owedSyncReview>>
): DeliveryBlock => ({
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

// SECTION: focus

/** `med` or `high` from the plan's `Risk` field; any other value reads as `low`. */
export const riskOf = (plan: ParsedPlan) => {
  const token = plan.box["Risk"]?.trim().split(/\s+/u, 1)[0];

  return token === "med" || token === "high" ? token : "low";
};

/** The `focus-required` refusal for a med- or high-risk plan whose latest `focus` record holds fewer than three bullets. */
export const focusRefusal = (fold: Fold, plan: ParsedPlan) => {
  const bullets = latest(fold, "focus")?.data.bullets ?? [];

  return riskOf(plan) !== "low" && bullets.length < 3
    ? new ToolError(
        4,
        "focus-required",
        "At least three review focus bullets are required for med- or high-risk plans"
      )
    : undefined;
};

// SECTION: predicate

/** The block of the first MUST rejection that still needs its confirmation round. */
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
 * The first delivery gate that fails, or null when `worktree deliver` would pass its policy gates; it appends nothing.
 * Both callers read the same gates in one order, so status routes the step that deliver would refuse. A missing automated row comes first; inspection rows, then the user's `manual-complete` rows, wait behind every step that can move the integration tree, so a later re-check cannot invalidate them.
 * Focus moves no tree, so it follows the predicate: deliver refuses it after this passes, and status routes `focus-required`.
 */
export const deliveryReadiness = async (
  ctx: Pick<HandlerContext, "deps" | "session" | "manifest" | "phases">,
  fold: Fold,
  cwd: string
): Promise<DeliveryBlock | null> => {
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

  // A lite review can move the integration tree, so both precede the proof gates and the inspection and manual-complete rows.
  const owed = owedSyncReview(
    fold,
    generatedPaths(plan),
    reviewedSeqOf(ctx.session, fold)
  );

  if (owed) {
    return syncReviewBlock(owed);
  }

  const { owed: owedCode } = owedCodeRound(ctx.session, fold);

  if (owedCode?.kind === "code") {
    return owedCodeBlock(owedCode);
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

  return missingBlock;
};

/** The policy gates a new delivery passes before any caller-branch write; a rerun of the same write skips them. */
export const deliveryGates = async (
  ctx: HandlerContext,
  tx: LedgerTransaction,
  cwd: string
) => {
  const block = await deliveryReadiness(ctx, tx.fold, cwd);

  if (block) {
    refuse(block.reason, block.message);
  }

  // The gates refuse before any caller-branch write, so a missing focus never lands unproven.
  const focus = focusRefusal(tx.fold, loadPlan(tx.fold, ctx.manifest));

  if (focus) {
    throw focus;
  }
};
