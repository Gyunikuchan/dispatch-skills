import fs from "node:fs";
import path from "node:path";

import { SESSION_DB } from "../lib/session-db.ts";
import { loadRejections } from "./confirmations.ts";
import { repositoryFile } from "./contained-path.ts";
import { reviewId } from "./domain/ids.ts";
import {
  effectiveSeverity,
  findingRulings,
  gatingSeverity,
} from "./domain/severity.ts";
import {
  approvalChain,
  designApprovalCurrent,
  latestDesignApproval,
} from "./gates.ts";
import { foldLedger } from "./ledger.ts";
import { lintArtifact } from "./lint.ts";
import { present } from "./narrow.ts";
import { ToolError } from "./output.ts";
import { openEscalations, rowsOf } from "./records.ts";
import type { BoundPaths, Fold, Hashes, RecordInput } from "./records.ts";
import { finishedPlanRound } from "./review-state.ts";

const delegationRefusal = (why: string) =>
  new ToolError(1, "invalid-record", `delegated approval refused: ${why}`);

/** The canonical real directory of the session at a repository-relative path; undefined without a session database file inside the repository. The native form fixes the letter case that Windows leaves free, so two paths to one directory compare equal. */
const sessionAt = (root: string, relative: string) => {
  const file = repositoryFile(root, `${relative}/${SESSION_DB}`);

  return file === undefined
    ? undefined
    : fs.realpathSync.native(path.dirname(file));
};

/** Why no settled plan review covers the plan, or undefined when one does: the last finished round that reaches the plan hash through recorded non-intent edits leaves no MUST finding open, and only a rejection that the review confirmed settles a MUST. */
const planReviewGap = (
  session: string,
  fold: Fold,
  plan: string,
  planHash: string | null | undefined
) => {
  const round = finishedPlanRound(
    session,
    plan,
    (reviewed) => approvalChain(fold, "plan", reviewed, planHash).allowed
  );

  if (round === undefined) {
    return "no finished plan review round covers the bound plan";
  }

  const review = reviewId("plan", plan);

  const confirmed = new Set(
    loadRejections(session, fold, [review])
      .filter(({ state }) => state === "confirmed")
      .map(({ request }) => request.finding)
  );

  const rulings = rowsOf(fold, "ruling");

  const open = round.findings.find((finding) => {
    const history = findingRulings(rulings, review, finding.id);
    const ruling = history.at(-1);

    return (
      gatingSeverity(finding, history) === "MUST" &&
      !(
        ruling?.data.ruling === "rejected" &&
        ruling.data.rationale.trim() !== "" &&
        (effectiveSeverity(finding, history) !== "MUST" ||
          confirmed.has(finding.id))
      )
    );
  });

  return open === undefined
    ? undefined
    : `MUST finding ${open.id} of plan review round ${round.number} is not settled`;
};

/** Judges only an approval with `delegatedFrom`: refuses a delegated child plan approval unless the seeding design session holds the user's `allIncrements` approval with the same quote, the bound plan lints without errors, no escalation is open and a settled plan review covers the plan. */
export const checkDelegatedApproval = (
  session: string,
  root: string,
  fold: Fold,
  bound: BoundPaths,
  approval: RecordInput<"approval">,
  hashes: Hashes
) => {
  const { delegatedFrom: from } = approval.data;

  if (from === undefined) {
    return;
  }

  const parentSession = sessionAt(root, from);

  if (parentSession === undefined) {
    throw delegationRefusal(
      `${from} holds no session database inside the repository`
    );
  }

  const parent = foldLedger(parentSession);
  const child = fs.realpathSync.native(session);

  if (
    !rowsOf(parent, "increment", "seeded").some(
      (row) => sessionAt(root, row.data.sessionDir) === child
    )
  ) {
    throw delegationRefusal(`${from} never seeded this session`);
  }

  const design = latestDesignApproval(parent);

  if (
    design?.by !== "user" ||
    design.data.allIncrements !== true ||
    design.quote !== approval.quote ||
    !designApprovalCurrent(parent, hashes.spec, hashes.design, undefined)
  ) {
    throw delegationRefusal(
      `${from} holds no current user design approval with allIncrements and this quote`
    );
  }

  const plan = repositoryFile(root, present(bound.plan, "the bound plan"));

  if (plan === undefined) {
    throw delegationRefusal("the bound plan is not a repository file");
  }

  const lint = lintArtifact(plan, { repositoryRoot: root, binding: bound });

  if (lint.errors.length > 0) {
    throw delegationRefusal(
      `the bound plan lints with ${lint.errors.length} errors; it needs none`
    );
  }

  const open = openEscalations(fold);

  if (open.length > 0) {
    throw delegationRefusal(
      `open escalation ${open.map((row) => row.data.id).join(", ")}`
    );
  }

  const gap = planReviewGap(session, fold, plan, hashes.plan);

  if (gap !== undefined) {
    throw delegationRefusal(gap);
  }
};
