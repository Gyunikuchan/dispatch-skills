import fs from "node:fs";
import path from "node:path";

import { toPosixPath } from "../lib/fs-ext.ts";
import { writeAtomic } from "../lib/node-fs-ext.ts";
import { statePath } from "../lib/session-paths.ts";
import { ToolError } from "../lib/tool-error.ts";
import { writeBrief } from "./brief-shared.ts";
import { coldReadBrief } from "./cold-read.ts";
import { boundRejections } from "./confirmations.ts";
import type { RejectionState } from "./confirmations.ts";
import { sessionRegularFile } from "./contained-path.ts";
import { coverageState } from "./coverage.ts";
import { storyCause, storyRefusal } from "./delivery-gates.ts";
import { optionalDiagnostics } from "./diagnostics.ts";
import { joinWarnings } from "./domain/format.ts";
import { renderHtml, visibleText } from "./domain/html.ts";
import {
  CEILING_ID,
  DEVIATION_SUBJECT,
  INTEGRATION_REVIEW,
  parseReviewSubject,
  rejectionId,
} from "./domain/ids.ts";
import type { ParsedPlan } from "./domain/types.ts";
import {
  criterionStatusCounts,
  currentTree,
  inspectionSubjects,
  isCleanTree,
  verifiedStage,
} from "./evidence.ts";
import { commitPaths, headCommit, isAncestor } from "./git.ts";
import type { HandlerContext } from "./handler.ts";
import { diagnosticsOn } from "./host-config.ts";
import {
  completionNote,
  integratedTasks,
  integrationCheckout,
  integrationRecord,
  landedDelivery,
  liteCoveredCommits,
  openFollowUp,
  workHistory,
} from "./integration-state.ts";
import { lateFixScope } from "./late-fix-paths.ts";
import { withLedger } from "./ledger-append.ts";
import { foldLedger } from "./ledger.ts";
import { present } from "./narrow.ts";
import { checks, loadPlan, ownedPaths } from "./plan-view.ts";
import { proofView } from "./proof-view.ts";
import type { ProofView } from "./proof-view.ts";
import {
  binding,
  ceilingDecision,
  latestEscalations,
  rowsOf,
} from "./records.ts";
import type { BoundPaths, Fold, ReviewFix } from "./records.ts";
import { deliveredSourceRef } from "./refs.ts";
import { retroWarning } from "./retro.ts";
import { reviewRows } from "./review-findings.ts";
import { completedReviewRounds } from "./review-state.ts";
import { squashState } from "./squash.ts";
import { planStem, storyState, workState } from "./story-state.ts";
import { currentRuntimeVerification } from "./verification-state.ts";
import { renderVerificationSummary } from "./verification-summary.ts";
import { isScreenshot, walkthroughPage } from "./walkthrough-page.ts";
import type { WalkthroughView } from "./walkthrough-page.ts";

interface ReviewFixReport {
  commit: string;
  reason: string;
  metadata: ReviewFix;
  status: "re-reviewed" | "verified but not re-reviewed" | "not verified";
  paths: string[];
  verification?: {
    tree: string;
    criteria: string[];
    contract: string[];
  };
}

type Snapshot = Awaited<ReturnType<typeof capture>>;

type StoryState = Awaited<ReturnType<typeof storyState>>;

const SUMMARY_FILE = "verification-summary.md";

/** The completed integration review rounds that reviewed their own target and kept a done slot; a missing or malformed file drops its round. */
const doneReviewRounds = (session: string) =>
  completedReviewRounds(session).filter((round) => round.done);

const walkthroughPaths = (session: string, snapshot: Snapshot) => {
  const file = path.join(session, `${snapshot.planStem}.walkthrough.html`);

  return { file, relative: toPosixPath(path.relative(session, file)) };
};

/** Captures only the plan, ledger and Git facts needed to decide completion. */
// oxlint-disable-next-line eslint/complexity -- capture branches per bind state, integration presence, and fix-record kind.
const capture = async (ctx: HandlerContext, fold: Fold) => {
  const plan = loadPlan(fold, ctx.manifest);
  const bound = present(binding(fold), "the bind record");
  const planPath = present(bound.plan, "the bound plan path");
  const integration = integrationRecord(fold);
  const integrationPath = integrationCheckout(ctx.session, fold);

  const checkRows = checks(plan);

  const { content, criteria } = await workState(
    ctx,
    fold,
    integrationPath,
    checkRows
  );

  const head = content?.head ?? null;
  const current = content?.trees ?? null;

  const fixes = rowsOf(fold, "integrate", "fix").flatMap(
    ({ data: { commit, reason, reviewFix } }) =>
      reviewFix ? [{ commit, reason, metadata: reviewFix }] : []
  );

  const rounds = doneReviewRounds(ctx.session);
  const reviewHeads = [...new Set(rounds.map((round) => round.head))];
  const lightReviewed = liteCoveredCommits(fold);

  const hasCurrentVerification = Boolean(
    fixes.length &&
    current &&
    checkRows.length &&
    verifiedStage(fold, checkRows, current)
  );

  const reviewFixes: ReviewFixReport[] = [];
  const repository = ctx.manifest.repositoryRoot;

  for (const { commit, reason, metadata } of fixes) {
    let reviewed = lightReviewed.has(commit);

    for (const target of reviewed ? [] : reviewHeads) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
      if (await isAncestor(ctx.deps, repository, commit, target)) {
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
      (await isAncestor(ctx.deps, repository, commit, head))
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
      // oxlint-disable-next-line eslint/no-await-in-loop -- one Git read per recorded fix.
      paths: await commitPaths(ctx.deps, repository, commit),
      ...(verification && { verification }),
    });
  }

  const planTaskIds = new Set(plan.tasks.map((task) => task.id));

  const integrated = integratedTasks(fold).filter((task) =>
    planTaskIds.has(task)
  );

  const stem = planStem(planPath, plan.title);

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

  const coverage = coverageState(ctx.session, fold, INTEGRATION_REVIEW);

  return {
    fold,
    bound,
    plan,
    planStem: stem,
    integration,
    integrationPath,
    head,
    current,
    statuses: criteria,
    landed: landedDelivery(fold),
    // Without an integration there is no commit to start from.
    history: integration ? workHistory(fold) : undefined,
    integrated: integrated.length,
    rejectionConfirmations,
    confirmationError,
    coverage,
    reviewFixes,
    reviewRounds: rounds.length,
  };
};

const readEvidence = (session: string, entry: string) => {
  const file = sessionRegularFile(session, entry);

  if (file === undefined) {
    return null;
  }

  try {
    return fs.readFileSync(file);
  } catch {
    return null;
  }
};

const screenshotsOf = (session: string, proof: ProofView | undefined) =>
  new Map(
    (proof?.rows ?? [])
      .flatMap((row) => row.evidence.filter(isScreenshot))
      .map((entry) => [entry, readEvidence(session, entry)])
  );

const changeAction = {
  added: "NEW",
  deleted: "DELETE",
  changed: "MODIFY",
} as const;

// oxlint-disable-next-line eslint/complexity -- materialization branches per ledger kind and view field.
const materialize = (
  ctx: HandlerContext,
  snapshot: Snapshot,
  story: StoryState
) => {
  const { plan, landed, integration, history } = snapshot;

  const changes = story.files.map((file) => ({
    action: changeAction[file.action],
    path: file.path,
    owners: plan.tasks
      .filter((task) => ownedPaths(plan, task.id).includes(file.path))
      .map((task) => ({ id: task.id, title: task.title })),
  }));

  const unplanned = changes
    .filter((change) => change.owners.length === 0)
    .map((change) => change.path);

  // A file goes to its first owner in plan order.
  const taskGroups =
    plan.tasks.length > 1
      ? [
          ...plan.tasks.map((task) => ({
            title: task.title,
            files: changes
              .filter((change) => change.owners[0]?.id === task.id)
              .map((change) => change.path),
          })),
          { title: "Other changes", files: unplanned },
        ]
      : [];

  const root = ctx.manifest.repositoryRoot;
  let bindingAtEdit: BoundPaths = {};

  const edits = snapshot.fold.records.flatMap((record) => {
    if (record.kind === "bind") {
      bindingAtEdit = record.data;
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

    const bound = bindingAtEdit[artifact];
    const reported = snapshot.bound[artifact];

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
      state === "resolved" &&
      CEILING_ID.has(id) &&
      ceilingDecision(summary) === "defer"
        ? [{ id, summary }]
        : []
  );

  const rulings = [
    ...new Map(
      rowsOf(snapshot.fold, "ruling").map((record) => [
        record.data.subject,
        record,
      ])
    ).values(),
  ];

  const deferredRulings = rulings.flatMap((record) => {
    const reviewed = parseReviewSubject(record.data.subject);

    return record.data.ruling === "deferred" && reviewed
      ? [{ review: reviewed.review, finding: reviewed.finding }]
      : [];
  });

  const deviations = rulings.flatMap(({ data }) =>
    data.ruling === "accepted" && DEVIATION_SUBJECT.has(data.subject)
      ? [data.rationale]
      : []
  );

  const userRecords = snapshot.fold.records
    .filter((record) => record.by === "user")
    .map((record) => ({
      seq: record.seq,
      kind: record.kind,
      summary: JSON.stringify(record.data),
      quote: record.quote ?? "",
    }));

  let review: ReturnType<typeof reviewRows>;
  let { confirmationError } = snapshot;

  try {
    review = reviewRows(
      ctx.session,
      snapshot.fold,
      snapshot.rejectionConfirmations
    );
  } catch (error) {
    if (
      confirmationError === undefined ||
      !(error instanceof ToolError && error.reason === "review-corrupt")
    ) {
      throw error;
    }

    confirmationError += `; ${error.message}`;
    review = { rows: [], rounds: [] };
  }

  const proof = proofView(snapshot.fold, "integration");
  const commit = landed?.commit ?? null;

  const view: WalkthroughView = {
    // oxlint-disable-next-line typescript/prefer-nullish-coalescing, typescript/strict-boolean-expressions -- an empty plan title falls back to the plan stem.
    planTitle: plan.title || snapshot.planStem,
    repositoryRoot: root,
    session: ctx.session,
    branch: integration?.data.dest.branch ?? null,
    noop: landed?.record.data.noop === true,
    commits: story.commits,
    updates: history?.perUpdate.slice(1) ?? [],
    followUpOpen: openFollowUp(snapshot.fold) !== undefined,
    diffRange: {
      // NOTE: without an integration there is no base, and no file to diff.
      base: history?.base ?? "HEAD",
      commit: commit ?? snapshot.head ?? "HEAD",
    },
    risk: { tier: plan.risk.level, reason: plan.risk.reason },
    story: story.story ?? null,
    storyProblems: story.problems,
    files: story.files,
    shared: story.shared,
    scope: lateFixScope(plan),
    criteria: snapshot.statuses.map((row) => ({
      ...row,
      title:
        plan.criteria.find((criterion) => criterion.id === row.criterion)
          ?.title ?? row.criterion,
    })),
    ...(proof && { proof }),
    proofFinal:
      !proof || currentRuntimeVerification(snapshot.fold) !== undefined,
    screenshots: screenshotsOf(ctx.session, proof),
    openEscalations,
    ids: story.ids,
    taskGroups,
    reviewRounds: snapshot.reviewRounds,
    findings: review.rows.map((row) => ({
      integration: row.review === INTEGRATION_REVIEW,
      // The open escalation of a disputed rejection already names this finding.
      escalated: openEscalations.some(
        ({ id }) => id === rejectionId(row.review, row.id)
      ),
      summary: row.summary,
      severity: row.severity,
      ruling: row.ruling,
      rationale: row.rationale,
      ...(row.downgradedFrom !== undefined && {
        downgradedFrom: row.downgradedFrom,
      }),
      confirmed: snapshot.rejectionConfirmations.some(
        (state) =>
          state.state === "confirmed" &&
          state.request.review === row.review &&
          state.request.finding === row.id
      ),
    })),
    reviewsUnreadable: confirmationError !== undefined,
    ...(snapshot.coverage !== undefined && { coverage: snapshot.coverage }),
    reviewFixes: snapshot.reviewFixes,
    unplanned,
    edits,
    deviations,
    deferred: deferredEscalations.map((item) => item.summary),
  };

  const delivered = integration
    ? {
        integrated: snapshot.integrated,
        total: plan.tasks.length,
        source: landed?.record.data.source ?? null,
        commit,
        noop: view.noop,
        branch: integration.data.dest.branch,
        ref: deliveredSourceRef(ctx.manifest.safeSessionId),
      }
    : null;

  const value = {
    statuses: snapshot.statuses,
    changes,
    deviations: { edits, unplannedPaths: unplanned },
    openEscalations,
    deferredRulings,
    deferredEscalations,
    userRecords,
    delivered,
    rejectionConfirmations: snapshot.rejectionConfirmations,
    confirmationError,
    reviewFixes: snapshot.reviewFixes,
    story: { path: story.path, state: story.state, problems: story.problems },
  };

  return { view, value };
};

/** Writes the brief of the one cold read, which a plan above low Risk gets before its first delivery. */
const writeColdRead = (
  ctx: HandlerContext,
  snapshot: Snapshot,
  story: StoryState,
  page: ReturnType<typeof walkthroughPage>
): string | undefined => {
  const delivered = (snapshot.history?.landings ?? []).length > 0;

  if (
    story.state !== "valid" ||
    snapshot.plan.risk.level === "low" ||
    delivered
  ) {
    return undefined;
  }

  const file = statePath(ctx.session, "briefs", "cold-read.md");

  writeBrief(
    ctx,
    file,
    "utility",
    coldReadBrief(ctx.deps.skillRoot, visibleText(page))
  );

  return file;
};

/** The page is written first, so a failed later write leaves it in place and the next run rewrites all of them from the ledger. */
const publishReport = (
  ctx: HandlerContext,
  snapshot: Snapshot,
  story: StoryState,
  outcome: "rendered" | "complete",
  diagnostics: boolean,
  squash?: { commits: number }
) => {
  const { view, value } = materialize(ctx, snapshot, story);
  const { file, relative } = walkthroughPaths(ctx.session, snapshot);
  const page = walkthroughPage(view);

  writeAtomic(file, `<!doctype html>${renderHtml(page)}`);

  const otherProof = proofView(snapshot.fold, "other");

  if (otherProof) {
    writeAtomic(
      path.join(ctx.session, SUMMARY_FILE),
      renderVerificationSummary(otherProof)
    );
  }

  const coldRead = writeColdRead(ctx, snapshot, story, page);

  const written = diagnostics
    ? optionalDiagnostics(ctx.session, snapshot.fold, outcome, {
        manifest: ctx.manifest,
        host: ctx.host,
        config: ctx.config,
        deps: ctx.deps,
      })
    : undefined;

  const complete = outcome === "complete";

  const warning = joinWarnings(
    written?.warning,
    complete && diagnostics
      ? retroWarning(ctx.session, ctx.deps.skillRoot)
      : undefined
  );

  const counts = criterionStatusCounts(snapshot.statuses);

  const deviations =
    value.deviations.edits.length + value.deviations.unplannedPaths.length;

  const summary = `walkthrough ${relative}; SC verified ${counts.verified}${counts.inspected > 0 ? `, inspected ${counts.inspected}` : ""}, manual ${counts.manual}, waived ${counts.waived}, missing ${counts.missing}; deviations ${deviations}; user records ${value.userRecords.length}; story ${story.state}${story.state === "invalid" ? `: ${storyCause(story)}` : ""}${coldRead === undefined ? "" : `; cold read ${coldRead}`}`;

  const confirmation =
    complete || value.confirmationError === undefined
      ? ""
      : `; confirmation unavailable: ${value.confirmationError}`;

  return {
    ok: true,
    exit: 0,
    summary:
      (complete ? "complete: " : "") +
      summary +
      confirmation +
      (warning === undefined ? "" : `; ${warning}`),
    value: {
      path: relative,
      ...value,
      ...(coldRead !== undefined && { coldRead }),
      ...(otherProof && { summaryPath: SUMMARY_FILE }),
      ...(written?.path !== undefined && { diagnostics: written.path }),
      ...(warning !== undefined && { warning }),
      ...(squash && { squash }),
    },
    postFold: snapshot.fold,
  };
};

const hasContent = (snapshot: Snapshot) =>
  snapshot.landed !== undefined || snapshot.integrationPath !== null;

const noIntegration = () =>
  new ToolError("no-integration", "No integration worktree is available");

/** Without a bound plan, only the standalone summary of a record of another tree can render. */
const unboundSummary = (ctx: HandlerContext, fold: Fold) => {
  const proof = proofView(fold, "other");

  if (!proof) {
    throw new ToolError(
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

/** Undefined for a file that cannot be read. */
const writtenAt = (file: string) => {
  try {
    return Math.floor(fs.statSync(file).mtimeMs);
  } catch {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- consistent-return needs a value here.
    return undefined;
  }
};

export const reportRender = async (ctx: HandlerContext) => {
  const fold = foldLedger(ctx.session);

  if (binding(fold)?.plan === undefined) {
    return unboundSummary(ctx, fold);
  }

  const diagnostics = diagnosticsOn(ctx.config);
  const snapshot = await capture(ctx, fold);

  if (snapshot.integration && !hasContent(snapshot)) {
    throw noIntegration();
  }

  const story = await storyState(ctx, fold, snapshot.integrationPath);
  ctx.observer?.walkthrough(writtenAt(story.path));

  return publishReport(ctx, snapshot, story, "rendered", diagnostics);
};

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

/** Why no delivery holds the work: none landed, or the checkout, when there is one, moved on from the delivered source. */
const undelivered = async (
  ctx: HandlerContext,
  snapshot: Snapshot
): Promise<string | undefined> => {
  const { landed, integrationPath, head } = snapshot;

  if (!landed) {
    return `No landed delivery matches integration HEAD ${head ?? "unknown"}; run worktree deliver`;
  }

  if (integrationPath === null) {
    return undefined;
  }

  const { source } = landed.record.data;
  const at = await headCommit(ctx.deps, integrationPath);

  if (at !== source) {
    return `The integration checkout is at ${at}, not at the delivered source ${source}; keep that work elsewhere, then put the checkout back at the source`;
  }

  return isCleanTree(await currentTree(ctx.deps, ctx.session, integrationPath))
    ? undefined
    : `The integration checkout has changes that the delivery of ${source} does not hold; keep them elsewhere, then make the checkout clean`;
};

const refusal = async (ctx: HandlerContext, snapshot: Snapshot) => {
  if (snapshot.confirmationError !== undefined) {
    return new ToolError(
      "review-confirmation-required",
      snapshot.confirmationError
    );
  }

  if (
    snapshot.rejectionConfirmations.some((state) => state.state !== "confirmed")
  ) {
    return new ToolError(
      "review-confirmation-required",
      "Rejected MUST findings need explicit reviewer confirmation"
    );
  }

  if (!hasContent(snapshot)) {
    return noIntegration();
  }

  const missing = snapshot.statuses
    .filter((status) => status.state === "missing")
    .map((status) => status.criterion);

  const dirty =
    snapshot.current !== null &&
    snapshot.current.testedTree !== snapshot.current.headTree;

  if (missing.length) {
    return new ToolError(
      "criteria-unmet",
      `Missing criteria: ${missing.join(", ")}${dirty ? "; dirty checkout (integration tree differs from HEAD tree)" : ""}; next: ${nextActions(snapshot.plan, missing)}`
    );
  }

  const open = await undelivered(ctx, snapshot);

  return open === undefined ? null : new ToolError("undelivered", open);
};

export const reportComplete = async (ctx: HandlerContext) => {
  const captured = await withLedger(ctx.session, ctx.deps, async (tx) => {
    const snapshot = await capture(ctx, tx.fold);
    const blocked = await refusal(ctx, snapshot);

    // The diff is read only when every other delivery gate passes.
    if (blocked) {
      return { snapshot, refusal: blocked };
    }

    const story = await storyState(ctx, tx.fold, snapshot.integrationPath);

    const refused = storyRefusal(story);

    if (refused) {
      return { snapshot, refusal: refused };
    }

    const root = present(snapshot.integration, "the integration record").data
      .dest.path;

    const squash = await squashState(ctx.deps, root, tx.fold);

    return {
      snapshot,
      story,
      ...(squash.possible && { squash: { commits: squash.commits.length } }),
    };
  });

  const { snapshot } = captured;

  if (captured.refusal) {
    return {
      ok: false,
      exit: captured.refusal.exit,
      reason: captured.refusal.reason,
      summary: captured.refusal.message,
      value: {
        path: walkthroughPaths(ctx.session, snapshot).relative,
        statuses: snapshot.statuses,
        reviewFixes: snapshot.reviewFixes,
        reason: captured.refusal.reason,
        message: captured.refusal.message,
      },
    };
  }

  const published = publishReport(
    ctx,
    snapshot,
    captured.story,
    "complete",
    diagnosticsOn(ctx.config),
    captured.squash
  );

  // The note follows the publish so a failed append leaves resume at `delivered` and a rerun republishes.
  await withLedger(
    ctx.session,
    ctx.deps,
    async (tx) => await tx.append(completionNote(snapshot.fold))
  );

  return published;
};
