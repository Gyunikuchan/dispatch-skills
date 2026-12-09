import { coverageState } from "./coverage.ts";
import { syncReviewKeyPrefix, INTEGRATION_REVIEW } from "./domain/ids.ts";
import {
  cleanupBinding,
  criterionStatuses,
  inspectionSubjects,
  unaddressedRequiredFixes,
} from "./evidence.ts";
import { admission } from "./findings.ts";
import { headTree, testedTree } from "./git.ts";
import type { HandlerContext } from "./handler.ts";
import {
  currentRuntimeVerification,
  generatedPaths,
  owedSyncReview,
  syncedRecords,
} from "./integration-state.ts";
import type { LedgerTransaction } from "./ledger.ts";
import { refuse } from "./output.ts";
import { checks, loadPlan } from "./plan-view.ts";
import { focusRefusal } from "./proof-view.ts";

// After a sync, the merged tree needs current check evidence for every criterion and contract row, and any owed lite review of the merge needs its note.
const syncGates = async (
  ctx: HandlerContext,
  tx: LedgerTransaction,
  cwd: string
) => {
  if (!syncedRecords(tx.fold).length) {
    return;
  }

  const plan = loadPlan(tx.fold, ctx.manifest);

  const planChecks = checks(plan);

  const missing = criterionStatuses(
    tx.fold,
    planChecks,
    {
      headTree: await headTree(ctx.deps, cwd),
      testedTree: await testedTree(ctx.deps, ctx.session, cwd),
    },
    cleanupBinding(tx.fold)
  )
    .filter((row) => row.state === "missing")
    .map((row) => row.criterion);

  if (missing.length) {
    const rulings = inspectionSubjects(planChecks, missing);

    const steps = [
      ...(rulings.length < missing.length ? ["run check run"] : []),
      ...(rulings.length
        ? [`append an inspection ruling for ${rulings.join(", ")}`]
        : []),
    ].join(", then ");

    refuse(
      "checks-required",
      `The merged tree has no current evidence for ${missing.join(", ")}; ${steps}, then rerun worktree deliver`
    );
  }

  const owed = owedSyncReview(tx.fold, generatedPaths(plan));

  if (owed) {
    const prefix = syncReviewKeyPrefix(owed.merge);

    // An earlier note of this merge keeps its key, so a review owed again after a later repair takes the next number.
    const next =
      Math.max(
        0,
        ...tx.fold.records
          .filter((row) => row.kind === "note" && row.key.startsWith(prefix))
          .map((row) => Number(row.key.slice(prefix.length)))
          .filter(Number.isSafeInteger)
      ) + 1;

    refuse(
      "sync-review-required",
      `Sync merge ${owed.merge} needs a lite review; brief an explorer, rule on its claims, fill the skeleton text as "raised <n>; confirmed <n>; rejected <id: evidence | none>", append it, then rerun worktree deliver; owed for ${[
        ...owed.paths.map((file) => `resolved ${file}`),
        ...owed.repairs.map((commit) => `repair ${commit}`),
      ].join(", ")}`,
      {
        kind: "note",
        by: "orchestrator",
        key: `${prefix}${next}`,
        data: { text: "" },
      }
    );
  }
};

/** The policy gates a new delivery passes before any caller-branch write; a rerun of the same write skips them. */
export const deliveryGates = async (
  ctx: HandlerContext,
  tx: LedgerTransaction,
  cwd: string,
  opening: number
) => {
  await syncGates(ctx, tx, cwd);

  if (!currentRuntimeVerification(tx.fold, opening)) {
    refuse("verification-required");
  }

  // Both gates refuse before any caller-branch write, so a late fix or a missing focus never lands unproven.
  const plan = loadPlan(tx.fold, ctx.manifest);
  const unproven = await unaddressedRequiredFixes(ctx.deps, cwd, tx.fold, plan);

  if (unproven.length) {
    refuse(
      "verification-required",
      `Late fixes touch required paths with no re-check: ${unproven
        .map(({ commit, paths }) => `${commit} (${paths.join(", ")})`)
        .join(
          "; "
        )}; record a verification with covers <commit>, or a late-fix:<commit> unaffected ruling, then rerun worktree deliver`
    );
  }

  const focus = focusRefusal(tx.fold, plan);

  if (focus) {
    throw focus;
  }

  const c = coverageState(ctx.session, tx.fold, INTEGRATION_REVIEW);

  // The message follows launch admission, which can stop a rerun for a user decision once the coverage round is used.
  const budget = c.open.length
    ? admission(ctx.session, tx.fold, INTEGRATION_REVIEW, 0).budget
    : null;

  const user = budget?.state === "requires-coverage-decision";

  if (c.decision === "rerun" || c.decision === "user") {
    refuse(
      "coverage-required",
      `Review coverage: ${
        c.open.length
          ? `open slots ${c.open.join(", ")}${
              user
                ? `; needs a user decision: accept reduced coverage${
                    budget.nextRound > budget.ceiling
                      ? ""
                      : " or grant one more coverage round"
                  }`
                : "; rerun them"
            }`
          : `round ${c.incomplete} is incomplete`
      }`
    );
  }
};
