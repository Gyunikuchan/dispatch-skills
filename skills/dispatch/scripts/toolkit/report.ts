import fs from "node:fs";
import path from "node:path";

import { nodeErrorCode } from "../lib/fs-ext.ts";
import { writeAtomic } from "../lib/node-fs-ext.ts";
import { boundRejections } from "./confirmations.ts";
import type { RejectionState } from "./confirmations.ts";
import { readRepositoryFile } from "./contained-path.ts";
import { coverageState } from "./coverage.ts";
import { diagnosticsEnabled } from "./diagnostics-capture.ts";
import {
  joinWarnings,
  optionalDiagnostics,
  retroWarning,
} from "./diagnostics.ts";
import { CEILING_ID, INTEGRATION_REVIEW } from "./domain/ids.ts";
import { structuralLines } from "./domain/markdown-structure.ts";
import { parseGlance } from "./domain/plan-parse.ts";
import { toPosixPath } from "./domain/relative-path.ts";
import type { ParsedPlan } from "./domain/types.ts";
import {
  criterionStatusCounts,
  criterionStatuses,
  inspectionSubjects,
  latestCleanup,
  verifiedStage,
} from "./evidence.ts";
import type { CriterionStatus } from "./evidence.ts";
import { git, gitOk, treeOf, splitPaths, testedTree } from "./git.ts";
import type { HandlerContext } from "./handler.ts";
import { preservedInspections } from "./inspection-sync.ts";
import {
  currentBase,
  integrationRecord,
  landedDelivery,
} from "./integration-state.ts";
import { currentHashes, foldLedger, withLedger } from "./ledger.ts";
import { present } from "./narrow.ts";
import { ToolError } from "./output.ts";
import { checks, loadPlan, ownedPaths } from "./plan-view.ts";
import {
  completionNote,
  focusRefusal,
  proofView,
  riskOf,
} from "./proof-view.ts";
import type { ProofView } from "./proof-view.ts";
import { latest, latestEscalations, rowsOf } from "./records.ts";
import type { Fold, LedgerRecord } from "./records.ts";
import { reviewRows } from "./review-findings.ts";
import { completedReviewRounds } from "./review-state.ts";
import { renderVerificationSummary, renderWalkthrough } from "./walkthrough.ts";
import type {
  ReviewFixReport,
  VerificationContext,
  WalkthroughView,
} from "./walkthrough.ts";
import { deliveredSourceRef } from "./writers.ts";

interface Current {
  headTree: string;
  testedTree: string;
}

interface Snapshot {
  risk: string;
  fold: Fold;
  bind: LedgerRecord<"bind">;
  plan: ParsedPlan;
  planPath: string;
  planHash: string;
  planStem: string;
  specPath: string;
  specHash: string;
  designHash: string | undefined;
  integration: ReturnType<typeof integrationRecord>;
  integrationPath: string | null;
  head: string | null;
  current: Current | null;
  statuses: CriterionStatus[];
  landed: ReturnType<typeof landedDelivery>;
  deliveredAtHead: boolean;
  integrated: number;
  rejectionConfirmations: RejectionState[];
  confirmationError: string | undefined;
  coverage: WalkthroughView["coverage"];
  reviewFixes: ReviewFixReport[];
  testCleanup: WalkthroughView["testCleanup"];
}

type ReportFacts = Snapshot & { view: WalkthroughView; otherProof?: ProofView };

const SUMMARY_FILE = "verification-summary.md";

const isDirectory = (directory: string) => {
  try {
    return fs.statSync(directory).isDirectory();
  } catch (error) {
    if (nodeErrorCode(error) === "ENOENT") {
      return false;
    }

    throw error;
  }
};

/** Heads of completed integration review rounds that reviewed their own target and kept a done slot; a missing or malformed file drops its round. */
const completedReviewHeads = (session: string) => [
  ...new Set(
    completedReviewRounds(session)
      .filter((round) => round.done)
      .map((round) => round.head)
  ),
];

const testCleanupView = ({
  data: { from, deleted, merged },
}: NonNullable<ReturnType<typeof latestCleanup>>) => ({
  from,
  deleted,
  merged,
});

/** Captures only the plan, ledger and Git facts needed to decide completion. */
// oxlint-disable-next-line eslint/complexity -- capture branches per bind state, integration presence, and fix-record kind.
const capture = async (ctx: HandlerContext, fold: Fold) => {
  const plan = loadPlan(fold, ctx.manifest);
  const bind = present(latest(fold, "bind"), "the bind record");
  const planPath = present(bind.data.plan, "the bound plan path");
  const specPath = bind.data.spec;
  const hashes = currentHashes(ctx.manifest.repositoryRoot, bind);
  const specHash = hashes.spec ?? "unavailable";
  const planHash = hashes.plan ?? "unavailable";
  const integration = integrationRecord(fold);
  let integrationPath: string | null = null;
  let head: string | null = null;
  let current: Current | null = null;

  if (integration) {
    const candidate = path.resolve(ctx.session, integration.data.path);

    if (isDirectory(candidate)) {
      integrationPath = candidate;
      head = await gitOk(ctx.deps, candidate, ["rev-parse", "HEAD"]);
      const headTreeValue = await treeOf(ctx.deps, candidate);

      const testedTreeValue = await testedTree(
        ctx.deps,
        ctx.session,
        candidate
      );

      current = { headTree: headTreeValue, testedTree: testedTreeValue };
    }
  }

  const checkRows = checks(plan);

  const cleanupRecord = latestCleanup(fold);

  const fixes = rowsOf(fold, "integrate", "fix").flatMap(
    ({ data: { commit, reason, reviewFix } }) =>
      reviewFix ? [{ commit, reason, metadata: reviewFix }] : []
  );

  const reviewHeads = fixes.length ? completedReviewHeads(ctx.session) : [];

  const hasCurrentVerification = Boolean(
    fixes.length &&
    current &&
    checkRows.length &&
    verifiedStage(fold, checkRows, current)
  );

  const reviewFixes: ReviewFixReport[] = [];
  const repository = ctx.manifest.repositoryRoot;

  for (const { commit, reason, metadata } of fixes) {
    const isAncestor = async (target: string) => {
      const ancestry = await git(ctx.deps, repository, [
        "merge-base",
        "--is-ancestor",
        commit,
        target,
      ]);

      return ancestry.exit === 0;
    };

    let reviewed = false;

    for (const target of reviewHeads) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
      if (await isAncestor(target)) {
        reviewed = true;
        break;
      }
    }

    const verification =
      !reviewed &&
      typeof head === "string" &&
      head !== "" &&
      hasCurrentVerification &&
      // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
      (await isAncestor(head))
        ? {
            tree: present(current, "the current integration trees").headTree,
            criteria: checkRows
              .filter((check) => check.criterion !== "contract")
              .map((check) => check.criterion),
            contract: checkRows
              .filter((check) => check.criterion === "contract")
              .map((check) => check.criterion),
          }
        : undefined;

    // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
    const names = await git(ctx.deps, repository, [
      "diff-tree",
      "--no-commit-id",
      "--name-only",
      "--no-renames",
      "-r",
      "-z",
      commit,
    ]);

    let status: ReviewFixReport["status"];

    if (reviewed) {
      status = "re-reviewed";
    } else if (verification === undefined) {
      status = "not verified";
    } else {
      status = "verified but not re-reviewed";
    }

    reviewFixes.push({
      commit,
      reason,
      metadata,
      status,
      paths: names.exit === 0 ? splitPaths(names.stdout) : [],
      ...(verification && { verification }),
    });
  }

  // The trees exist only for a readable checkout, which is also where the preservation walk reads Git.
  const preserved =
    current === null || integrationPath === null
      ? undefined
      : await preservedInspections(
          ctx.deps,
          integrationPath,
          fold,
          checkRows,
          current
        );

  const statusRows = criterionStatuses(fold, checkRows, current, preserved);

  const landed = landedDelivery(fold);

  const deliveredAtHead =
    landed !== undefined &&
    typeof head === "string" &&
    head !== "" &&
    landed.record.data.source === head;

  const planTaskIds = new Set(plan.tasks.map((task) => task.id));

  const integrated = new Set(
    rowsOf(fold, "integrate", "done")
      .map((record) => record.data.task)
      .filter((task) => planTaskIds.has(task))
  );

  const risk = riskOf(plan);

  const planStem =
    // oxlint-disable-next-line typescript/prefer-nullish-coalescing, typescript/strict-boolean-expressions -- empty stems and titles fall through to the walkthrough default.
    path.basename(planPath).replace(/\.plan\.md$/iu, "") ||
    // oxlint-disable-next-line typescript/prefer-nullish-coalescing, typescript/strict-boolean-expressions -- empty stems and titles fall through to the walkthrough default.
    plan.title ||
    "walkthrough";

  let rejectionConfirmations: RejectionState[] = [];
  let confirmationError: string | undefined;

  try {
    rejectionConfirmations = boundRejections(ctx, fold);
  } catch (error) {
    if (!(
      error instanceof ToolError &&
      error.reason === "review-confirmation-required"
    )) {
      throw error;
    }

    confirmationError = error.message;
  }

  let coverage: WalkthroughView["coverage"];

  try {
    coverage = coverageState(ctx.session, fold, INTEGRATION_REVIEW);
  } catch (error) {
    if (!(error instanceof ToolError && error.reason === "coverage-required")) {
      throw error;
    }

    coverage = "unreadable";
  }

  return {
    fold,
    bind,
    plan,
    planPath,
    planHash,
    planStem,
    specPath,
    specHash,
    designHash: hashes.design ?? undefined,
    risk,
    integration,
    integrationPath,
    head,
    current,
    statuses: statusRows,
    landed,
    deliveredAtHead,
    integrated: integrated.size,
    rejectionConfirmations,
    confirmationError,
    coverage,
    reviewFixes,
    testCleanup: cleanupRecord ? testCleanupView(cleanupRecord) : undefined,
  };
};

const parseNameStatus = (bytes: string) => {
  const parts = bytes.split("\0").filter(Boolean);
  const changes: { status: string; path: string }[] = [];

  for (let index = 0; index < parts.length;) {
    const token = present(parts[index], "a name-status token");

    index += 1;
    const tab = token.indexOf("\t");

    if (tab !== -1) {
      changes.push({ status: token.slice(0, tab), path: token.slice(tab + 1) });
    } else if (index < parts.length) {
      changes.push({
        status: token,
        path: present(parts[index], "a name-status path"),
      });

      index += 1;
    }
  }

  return changes;
};

const userDataSummary = (data: LedgerRecord["data"]) => {
  try {
    return JSON.stringify(data);
  } catch {
    return "[unavailable]";
  }
};

const RISK_REASON = /^(?:low|med|high)\s+—\s+(?<reason>.+)$/u;

/** Names each plan command as executed, waived by the user or unrun, from the `contract` row; only a passed command counts as executed, and the rest never read as run. An `inspect` or `review` criterion reads as inspected or declared but unrun. */
const verificationContextOf = (
  plan: ParsedPlan,
  statuses: readonly CriterionStatus[]
): VerificationContext => {
  const contract = statuses.find((row) => row.criterion === "contract");
  const waived = new Set(contract?.waived?.map(({ command }) => command));
  const unrun = new Set(contract?.commands);
  const inspected = new Set<string>();
  const states = new Map(statuses.map((row) => [row.criterion, row.state]));

  for (const check of checks(plan)) {
    const state = states.get(check.criterion);

    if (state === "inspected") {
      inspected.add(check.criterion);
    } else if (
      check.evidenceClass === "inspect" ||
      check.evidenceClass === "review"
    ) {
      unrun.add(`${check.criterion} (${state ?? "missing"})`);
    }
  }

  return {
    seams: plan.seams,
    executedChecks: contract
      ? plan.checks.filter(
          (command) => !waived.has(command) && !unrun.has(command)
        )
      : [],
    waivedChecks: [...waived],
    inspectedChecks: [...inspected],
    declaredUnrunChecks: [...unrun],
  };
};

/** Joins captured facts with changes and review results to form a rendered report. */
// oxlint-disable-next-line eslint/complexity -- materialization branches per command exit, name-status action, and ledger kind.
const materialize = async (ctx: HandlerContext, snapshot: Snapshot) => {
  const changes: WalkthroughView["changes"][number][] = [];
  const unplannedPaths: string[] = [];

  if (
    typeof snapshot.integrationPath === "string" &&
    snapshot.integrationPath !== "" &&
    snapshot.integration
  ) {
    const result = await git(ctx.deps, snapshot.integrationPath, [
      "diff",
      "--name-status",
      "--no-renames",
      "-z",
      currentBase(snapshot.fold),
      snapshot.head ?? "HEAD",
    ]);

    if (result.exit !== 0) {
      throw new ToolError(
        2,
        "fault",
        result.stderr || result.stdout || "Git diff failed"
      );
    }

    for (const change of parseNameStatus(result.stdout)) {
      const relative = toPosixPath(change.path);

      const owners = snapshot.plan.tasks
        .filter((task) => ownedPaths(snapshot.plan, task.id).includes(relative))
        .map((task) => ({ id: task.id, title: task.title }));

      if (!owners.length) {
        unplannedPaths.push(relative);
      }

      let action: "NEW" | "DELETE" | "MODIFY";

      if (change.status === "A") {
        action = "NEW";
      } else if (change.status === "D") {
        action = "DELETE";
      } else {
        action = "MODIFY";
      }

      changes.push({
        action,
        path: relative,
        owners,
      });
    }
  }

  const root = ctx.manifest.repositoryRoot;
  let bindingAtEdit: LedgerRecord<"bind"> | undefined;

  const edits = snapshot.fold.records.flatMap((record) => {
    if (record.kind === "bind") {
      bindingAtEdit = record;
    }

    if (record.kind !== "edit") {
      return [];
    }

    const {
      artifact,
      class: editClass,
      rationale,
      diffRef,
      affects,
    } = record.data;

    const bound = bindingAtEdit?.data[artifact];
    const reported = snapshot.bind.data[artifact];

    return bound !== undefined &&
      reported !== undefined &&
      path.relative(path.resolve(root, reported), path.resolve(root, bound)) ===
        ""
      ? [
          {
            seq: record.seq,
            artifact,
            class: editClass,
            rationale,
            diffRef,
            affects,
          },
        ]
      : [];
  });

  const escalations = latestEscalations(snapshot.fold.records);

  const openEscalations = [...escalations.values()].flatMap(({ data }) =>
    data.state === "open" ? [{ id: data.id, summary: data.summary }] : []
  );

  const deferredEscalations = [...escalations.values()].flatMap(
    ({ data: { id, state, summary } }) =>
      state === "resolved" && CEILING_ID.has(id) && summary.startsWith("defer:")
        ? [{ id, summary }]
        : []
  );

  const rulings = new Map(
    rowsOf(snapshot.fold, "ruling").map((record) => [
      record.data.subject,
      record,
    ])
  );

  const deferredRulings = [...rulings.values()].flatMap((record) => {
    const match = /^review:(?<cap1>[^:]+):(?<cap2>.+)$/u.exec(
      record.data.subject
    );

    return record.data.ruling === "deferred" && match
      ? [
          {
            review: present(match[1], "the review ID"),
            finding: present(match[2], "the finding ID"),
          },
        ]
      : [];
  });

  const userRecords = snapshot.fold.records
    .filter((record) => record.by === "user")
    .map((record) => ({
      seq: record.seq,
      kind: record.kind,
      summary: userDataSummary(record.data),
      quote: record.quote ?? "",
    }));

  let review: ReturnType<typeof reviewRows>;

  try {
    review = reviewRows(
      ctx.session,
      snapshot.fold,
      snapshot.rejectionConfirmations
    );
  } catch (error) {
    if (
      snapshot.confirmationError === undefined ||
      snapshot.confirmationError === "" ||
      !(error instanceof ToolError && error.reason === "review-corrupt")
    ) {
      throw error;
    }

    snapshot.confirmationError += `; ${error.message}`;
    review = { rows: [], rounds: [] };
  }

  const { glance } = snapshot.plan;
  const focusRecord = latest(snapshot.fold, "focus");
  let visuals = glance?.visuals ?? "";
  const { design: designPath } = snapshot.bind.data;

  if (!visuals && designPath !== undefined) {
    const source = readRepositoryFile(ctx.manifest.repositoryRoot, designPath);

    if (source !== null) {
      visuals = parseGlance(structuralLines(source))?.visuals ?? "";
    }
  }

  const runtimeProof = proofView(
    snapshot.fold,
    "integration",
    snapshot.integration?.seq ?? 0
  );

  const riskReason = RISK_REASON.exec(
    snapshot.plan.box["Risk"]?.trim() ?? ""
  )?.groups?.["reason"]?.trim();

  const view: WalkthroughView = {
    // oxlint-disable-next-line typescript/prefer-nullish-coalescing, typescript/strict-boolean-expressions -- an empty plan title falls back to the plan stem.
    title: snapshot.plan.title || snapshot.planStem,
    specPath: snapshot.specPath,
    specHash: snapshot.specHash,
    planPath: snapshot.planPath,
    planHash: snapshot.planHash,
    risk: snapshot.risk,
    ...(riskReason !== undefined && riskReason !== "" && { riskReason }),
    verificationContext: verificationContextOf(
      snapshot.plan,
      snapshot.statuses
    ),
    delivered: snapshot.integration
      ? {
          integrated: snapshot.integrated,
          total: snapshot.plan.tasks.length,
          source: snapshot.landed?.record.data.source ?? null,
          commit: snapshot.landed?.commit ?? null,
          noop: snapshot.landed?.record.data.noop === true,
          branch: snapshot.integration.data.dest.branch,
          ref: deliveredSourceRef(ctx.manifest.safeSessionId),
        }
      : null,
    glance: glance ? { what: glance.what, visuals: glance.visuals } : null,
    repositoryRoot: ctx.manifest.repositoryRoot,
    ...(designPath !== undefined && {
      designPath,
      designHash: snapshot.designHash ?? "unavailable",
    }),
    ...(runtimeProof && { runtimeProof }),
    visuals,
    focus: focusRecord
      ? {
          bullets: focusRecord.data.bullets,
          ...(focusRecord.data.visual !== undefined && {
            visual: focusRecord.data.visual,
          }),
        }
      : null,
    tasks: snapshot.plan.tasks.map((task) => ({
      id: task.id,
      title: task.title,
      outcome: task.summary,
    })),
    statuses: snapshot.statuses,
    changes,
    edits,
    unplannedPaths,
    openEscalations,
    deferredRulings,
    deferredEscalations,
    userRecords,
    reviewRows: review.rows,
    reviewRounds: review.rounds,
    reviewFixes: snapshot.reviewFixes,
    ...(snapshot.coverage !== undefined && { coverage: snapshot.coverage }),
    ...(snapshot.testCleanup && { testCleanup: snapshot.testCleanup }),
  };

  const otherProof = proofView(snapshot.fold, "other", 0);

  return { ...snapshot, view, ...(otherProof && { otherProof }) };
};

const resultValue = (facts: ReportFacts, relativePath: string) => ({
  path: relativePath,
  statuses: facts.statuses,
  changes: facts.view.changes,
  deviations: {
    edits: facts.view.edits,
    unplannedPaths: facts.view.unplannedPaths,
  },
  openEscalations: facts.view.openEscalations,
  deferredRulings: facts.view.deferredRulings,
  deferredEscalations: facts.view.deferredEscalations,
  userRecords: facts.view.userRecords,
  delivered: facts.view.delivered,
  rejectionConfirmations: facts.rejectionConfirmations,
  confirmationError: facts.confirmationError,
  reviewFixes: facts.reviewFixes,
});

const publishReport = (
  ctx: HandlerContext,
  facts: ReportFacts,
  outcome: "rendered" | "complete",
  diagnostics: boolean
) => {
  const walkthroughPath = path.join(
    ctx.session,
    `${facts.planStem}.walkthrough.md`
  );

  writeAtomic(walkthroughPath, renderWalkthrough(facts.view, ctx.session));

  // The walkthrough is written first; a failed summary write leaves it in place, and the next run rewrites both from the ledger.
  if (facts.otherProof) {
    writeAtomic(
      path.join(ctx.session, SUMMARY_FILE),
      renderVerificationSummary(facts.otherProof)
    );
  }

  const written = diagnostics
    ? optionalDiagnostics(ctx.session, facts.fold, outcome, {
        manifest: ctx.manifest,
        deps: ctx.deps,
      })
    : undefined;

  const diagnosticsPath = written?.path;

  const complete = outcome === "complete";

  const warning = joinWarnings(
    written?.jsonWarning,
    complete && diagnostics ? retroWarning(ctx.session) : undefined
  );

  const counts = criterionStatusCounts(facts.statuses);

  const relative = toPosixPath(path.relative(ctx.session, walkthroughPath));

  const deviations = facts.view.edits.length + facts.view.unplannedPaths.length;
  const summary = `walkthrough ${relative}; SC verified ${counts.verified}${counts.inspected > 0 ? `, inspected ${counts.inspected}` : ""}, manual ${counts.manual}, waived ${counts.waived}, missing ${counts.missing}; deviations ${deviations}; user records ${facts.view.userRecords.length}`;

  const confirmation =
    complete ||
    facts.confirmationError === undefined ||
    facts.confirmationError === ""
      ? ""
      : `; confirmation unavailable: ${facts.confirmationError}`;

  return {
    ok: true,
    exit: 0,
    summary:
      (complete ? "complete: " : "") +
      summary +
      confirmation +
      (warning === undefined || warning === "" ? "" : `; ${warning}`),
    value: {
      ...resultValue(facts, relative),
      ...(facts.otherProof && { summaryPath: SUMMARY_FILE }),
      ...(diagnosticsPath !== undefined &&
        diagnosticsPath !== "" && { diagnostics: diagnosticsPath }),
      ...(warning !== undefined && warning !== "" && { warning }),
    },
    postFold: facts.fold,
  };
};

/** Without a bound plan, only the standalone summary of a record of another tree can render. */
const unboundSummary = (ctx: HandlerContext, fold: Fold) => {
  const proof = proofView(fold, "other", 0);

  if (!proof) {
    throw new ToolError(
      4,
      "lint-errors",
      "No bound plan and no verification record of another tree"
    );
  }

  writeAtomic(
    path.join(ctx.session, SUMMARY_FILE),
    renderVerificationSummary(proof)
  );

  return {
    ok: true,
    exit: 0,
    summary: `verification summary ${SUMMARY_FILE}; target other; cycle ${proof.cycle}; outcome ${proof.outcome}`,
    value: {
      path: SUMMARY_FILE,
      target: "other",
      cycle: proof.cycle,
      outcome: proof.outcome,
    },
    postFold: fold,
  };
};

export const reportRender = async (ctx: HandlerContext) => {
  if (ctx.args.length) {
    throw new ToolError(
      1,
      "invalid-input",
      "report render takes no positional arguments"
    );
  }

  const fold = foldLedger(ctx.session);

  if (latest(fold, "bind")?.data.plan === undefined) {
    return unboundSummary(ctx, fold);
  }

  const diagnostics = diagnosticsEnabled(ctx.deps.skillRoot);
  const facts = await materialize(ctx, await capture(ctx, fold));

  return publishReport(ctx, facts, "rendered", diagnostics);
};

/** The step that completes each missing criterion, by evidence class; `check run` covers all the others. */
const nextActions = (plan: ParsedPlan, missing: readonly string[]) => {
  const rows = checks(plan).filter((row) => missing.includes(row.criterion));
  const rulings = inspectionSubjects(rows, missing);

  const reviews = rows
    .filter((row) => row.evidenceClass === "review")
    .map((row) => row.criterion);

  return [
    rulings.length > 0 && `ruling ${rulings.join(", ")} on the current tree`,
    reviews.length > 0 && `user manual-complete for ${reviews.join(", ")}`,
    rulings.length + reviews.length < rows.length && "check run",
  ]
    .filter((step) => step !== false)
    .join("; ");
};

const refusal = (snapshot: Snapshot) => {
  if (
    snapshot.confirmationError !== undefined &&
    snapshot.confirmationError !== ""
  ) {
    return new ToolError(
      4,
      "review-confirmation-required",
      snapshot.confirmationError
    );
  }

  if (
    snapshot.rejectionConfirmations.some((state) => state.state !== "confirmed")
  ) {
    return new ToolError(
      4,
      "review-confirmation-required",
      "Rejected MUST findings need explicit reviewer confirmation"
    );
  }

  if (
    snapshot.integration === undefined ||
    snapshot.integrationPath === null ||
    snapshot.integrationPath === ""
  ) {
    return new ToolError(
      4,
      "no-integration",
      "No integration worktree is available"
    );
  }

  const missing = snapshot.statuses
    .filter((status) => status.state === "missing")
    .map((status) => status.criterion);

  const dirty =
    snapshot.current !== null &&
    snapshot.current.testedTree !== snapshot.current.headTree;

  if (missing.length) {
    return new ToolError(
      4,
      "criteria-unmet",
      `Missing criteria: ${missing.join(", ")}${dirty ? "; dirty checkout (integration tree differs from HEAD tree)" : ""}; next: ${nextActions(snapshot.plan, missing)}`
    );
  }

  if (!snapshot.deliveredAtHead) {
    return new ToolError(
      4,
      "undelivered",
      `No landed delivery matches integration HEAD ${snapshot.head ?? "unknown"}; run worktree deliver`
    );
  }

  return focusRefusal(snapshot.fold, snapshot.plan) ?? null;
};

export const reportComplete = async (ctx: HandlerContext) => {
  if (ctx.args.length) {
    throw new ToolError(
      1,
      "invalid-input",
      "report complete takes no positional arguments"
    );
  }

  const captured = await withLedger(ctx.session, ctx.deps, async (tx) => {
    const snapshot = await capture(ctx, tx.fold);

    return { snapshot, refusal: refusal(snapshot) };
  });

  if (captured.refusal) {
    const { snapshot } = captured;

    const walkthroughPath = path.join(
      ctx.session,
      `${snapshot.planStem}.walkthrough.md`
    );

    return {
      ok: false,
      exit: captured.refusal.exit,
      reason: captured.refusal.reason,
      summary: captured.refusal.message,
      value: {
        path: toPosixPath(path.relative(ctx.session, walkthroughPath)),
        statuses: snapshot.statuses,
        reviewFixes: snapshot.reviewFixes,
        reason: captured.refusal.reason,
        message: captured.refusal.message,
      },
    };
  }

  const facts = await materialize(ctx, captured.snapshot);

  const published = publishReport(
    ctx,
    facts,
    "complete",
    diagnosticsEnabled(ctx.deps.skillRoot)
  );

  // The note follows the publish so a failed append leaves resume at `delivered` and a rerun republishes.
  await withLedger(
    ctx.session,
    ctx.deps,
    async (tx) => await tx.append(completionNote(facts.fold))
  );

  return published;
};
