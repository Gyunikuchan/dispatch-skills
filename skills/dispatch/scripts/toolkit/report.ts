import fs from "node:fs";
import path from "node:path";

import { toPosixPath } from "../lib/fs-ext.ts";
import { writeAtomic } from "../lib/node-fs-ext.ts";
import {
  statePath,
  SUMMARY_FILE,
  walkthroughName,
} from "../lib/session-paths.ts";
import { ToolError } from "../lib/tool-error.ts";
import { writeBrief } from "./brief-shared.ts";
import { coldReadBrief } from "./cold-read.ts";
import { boundRejections } from "./confirmations.ts";
import type { RejectionState } from "./confirmations.ts";
import { sessionRegularFile } from "./contained-path.ts";
import { coverageState } from "./coverage.ts";
import { rejectionBlock } from "./delivery-gates.ts";
import { keyOf as reviewKeyOf } from "./diagnostics-rounds.ts";
import { measureRun, writeMeasured } from "./diagnostics.ts";
import { opt } from "./domain/defined.ts";
import { yieldIssueKeyOf } from "./domain/diagnostic-events.ts";
import { joinWarnings } from "./domain/format.ts";
import { renderHtml, visibleText } from "./domain/html.ts";
import {
  CEILING_ID,
  DEVIATION_SUBJECT,
  INTEGRATION_REVIEW,
  rejectionId,
} from "./domain/ids.ts";
import { isTestFile } from "./domain/plan-paths.ts";
import { isScreenshot } from "./domain/relative-path.ts";
import type { ParsedPlan } from "./domain/types.ts";
import {
  criterionStatusCounts,
  currentTree,
  owedProof,
  isCleanTree,
  verifiedStage,
} from "./evidence.ts";
import { pendingSteeringCount } from "./follow-up.ts";
import { headCommit, isAncestor } from "./git.ts";
import type { HandlerContext } from "./handler.ts";
import { diagnosticsOn } from "./host-config.ts";
import {
  completionNote,
  integratedTasks,
  integrationCheckout,
  integrationRecord,
  landedDelivery,
  openFollowUp,
} from "./integration-state.ts";
import { lateFixScope } from "./late-fix-paths.ts";
import { withLedger } from "./ledger-append.ts";
import { foldLedger } from "./ledger.ts";
import { liteCoveredCommits, owedLite } from "./lite-debt.ts";
import { present } from "./narrow.ts";
import { checks, ownedPaths } from "./plan-view.ts";
import { proofView, proofWarnings } from "./proof-view.ts";
import type { ProofView } from "./proof-view.ts";
import {
  binding,
  ceilingDecision,
  latestEscalations,
  rowsOf,
} from "./records.ts";
import type { BoundPaths, Fold } from "./records.ts";
import { deliveredSourceRef } from "./refs.ts";
import { retroWarning } from "./retro.ts";
import { reviewRows } from "./review-findings.ts";
import { completedReviewRounds } from "./review-state.ts";
import { squashState } from "./squash.ts";
import {
  storyCause,
  storyRefusal,
  storyState,
  workState,
} from "./story-state.ts";
import {
  currentRuntimeVerification,
  lateFixes,
  openRechecks,
} from "./verification-state.ts";
import { renderVerificationSummary } from "./verification-summary.ts";
import { measuredSections } from "./walkthrough-measured.ts";
import { coldReadPage, walkthroughPage } from "./walkthrough-page.ts";
import type { WalkthroughView } from "./walkthrough-page.ts";

type Snapshot = Awaited<ReturnType<typeof capture>>;

type StoryState = Awaited<ReturnType<typeof storyState>>;

/** A missing or malformed file drops its round. */
const doneReviewRounds = (session: string) =>
  completedReviewRounds(session).filter((round) => round.done);

const walkthroughPaths = (session: string, snapshot: Snapshot) => {
  const file = path.join(session, walkthroughName(snapshot.planStem));

  return { file, relative: toPosixPath(path.relative(session, file)) };
};

/** The reasons of the fix commits that name this finding, oldest first. */
const fixesMade = (
  fold: Fold,
  {
    review,
    generation,
    id,
  }: Pick<
    ReturnType<typeof reviewRows>["rows"][number],
    "review" | "generation" | "id"
  >
) =>
  rowsOf(fold, "integrate", "fix").flatMap(({ data: { reason, reviewFix } }) =>
    reviewFix?.review === review &&
    reviewFix.generation === generation &&
    reviewFix.findings.includes(id)
      ? [reason]
      : []
  );

// oxlint-disable-next-line eslint/complexity -- capture branches per bind state, integration presence, and fix-record kind.
const capture = async (ctx: HandlerContext, fold: Fold) => {
  const integrationPath = integrationCheckout(ctx.session, fold);
  const work = await workState(ctx, fold, integrationPath);
  const { plan, planChecks: checkRows, content } = work;
  const head = content?.head ?? null;
  const current = content?.trees ?? null;

  const fixes = rowsOf(fold, "integrate", "fix").flatMap(
    ({ data: { commit, reason, reviewFix } }) =>
      reviewFix ? [{ commit, reason }] : []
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

  const reviewFixes: WalkthroughView["reviewFixes"][number][] = [];
  const repository = ctx.manifest.repositoryRoot;

  for (const { commit, reason } of fixes) {
    let reviewed = lightReviewed.has(commit);

    for (const target of reviewed ? [] : reviewHeads) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
      if (await isAncestor(ctx.deps, repository, commit, target)) {
        reviewed = true;
        break;
      }
    }

    const verified =
      !reviewed &&
      head !== null &&
      hasCurrentVerification &&
      // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
      (await isAncestor(ctx.deps, repository, commit, head));

    let status: (typeof reviewFixes)[number]["status"] = "not verified";

    if (reviewed) {
      status = "re-reviewed";
    } else if (verified) {
      status = "verified but not re-reviewed";
    }

    reviewFixes.push({ commit, reason, status });
  }

  const planTaskIds = new Set(plan.tasks.map((task) => task.id));

  const integrated = integratedTasks(fold).filter((task) =>
    planTaskIds.has(task)
  );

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
    ...work,
    bound: present(binding(fold), "the bind record"),
    integration: integrationRecord(fold),
    integrationPath,
    landed: landedDelivery(fold),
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

// oxlint-disable-next-line eslint/complexity -- materialization branches per ledger kind and view field.
const materialize = (
  ctx: HandlerContext,
  snapshot: Snapshot,
  story: StoryState,
  foundBy: ReadonlyMap<string, readonly string[]>
) => {
  const { plan, landed, integration, history } = snapshot;

  const owned = story.files.map(({ path: file }) => ({
    path: file,
    owners: plan.tasks
      .map((task) => task.id)
      .filter((id) => ownedPaths(plan, id).includes(file)),
  }));

  const unowned = owned
    .filter(({ owners }) => owners.length === 0)
    .map((file) => file.path);

  // An undeclared test is no departure from the plan, but stays among the changed files.
  const unplanned = unowned.filter(
    (file) => !isTestFile(file, plan.testPaths ?? [])
  );

  const taskGroups =
    plan.tasks.length > 1
      ? [
          ...plan.tasks.map((task) => ({
            title: task.title,
            files: owned
              .filter(({ owners }) => owners[0] === task.id)
              .map((file) => file.path),
          })),
          { title: "Other changes", files: unowned },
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

  const deferred = [...escalations.values()].flatMap(
    ({ data: { id, state, summary } }) =>
      state === "resolved" &&
      CEILING_ID.has(id) &&
      ceilingDecision(summary) === "defer"
        ? [summary]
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

  const deviations = rulings.flatMap(({ data }) =>
    data.ruling === "accepted" && DEVIATION_SUBJECT.has(data.subject)
      ? [data.rationale]
      : []
  );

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

  // The page shows a rejected finding in place of its escalation.
  const rejections = new Set(
    review.rows.map((row) => rejectionId(row.review, row.id))
  );

  const proof = story.proofs.integration;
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
      commit: commit ?? snapshot.content?.head ?? "HEAD",
    },
    risk: { tier: plan.risk.level, reason: plan.risk.reason },
    story: story.story ?? null,
    storyProblems: story.problems,
    files: story.files,
    shared: story.shared,
    scope: lateFixScope(plan),
    criteria: snapshot.criteria,
    ...(proof && { proof }),
    proofFinal:
      !proof || currentRuntimeVerification(snapshot.fold) !== undefined,
    owedRechecks: proof
      ? openRechecks(snapshot.fold).map(({ data }) => data.reason)
      : [],
    uncoveredFixes: proof
      ? lateFixes(snapshot.fold).fixes.filter(
          (fix) => fix.state === "unaddressed"
        )
      : [],
    screenshots: screenshotsOf(ctx.session, proof),
    openEscalations: openEscalations.filter(({ id }) => !rejections.has(id)),
    ids: story.ids,
    taskGroups,
    reviewRounds: snapshot.reviewRounds,
    completedRounds: review.rounds.map(({ review: name, round, startSeq }) => ({
      review: name,
      round,
      ...(startSeq !== undefined && { startSeq }),
    })),
    findings: review.rows.map((row) => ({
      review: row.review,
      round: row.round,
      ...(row.category !== undefined && { category: row.category }),
      ...(row.locus !== undefined && { locus: row.locus }),
      integration: row.review === INTEGRATION_REVIEW,
      escalated: openEscalations.some(
        ({ id }) => id === rejectionId(row.review, row.id)
      ),
      summary: row.summary,
      severity: row.severity,
      ruling: row.ruling,
      rationale: row.rationale,
      ...(row.fix !== undefined && { fix: row.fix }),
      ...(row.ruling === "accepted" && {
        fixesMade: fixesMade(snapshot.fold, row),
      }),
      ...(row.downgradedFrom !== undefined && {
        downgradedFrom: row.downgradedFrom,
      }),
      ...opt(
        "reviewers",
        foundBy.get(
          yieldIssueKeyOf(
            reviewKeyOf(ctx.session, row.review),
            row.round,
            row.generation,
            row.id
          )
        )
      ),
      confirmed: row.confirmation === "confirmed",
    })),
    reviewsUnreadable: confirmationError !== undefined,
    coverage: snapshot.coverage,
    reviewFixes: snapshot.reviewFixes,
    unplanned,
    edits,
    deviations,
    deferred,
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

  const { path: storyFile, state, problems, notice } = story;

  const value = {
    statuses: snapshot.statuses,
    deviations: { edits, unplannedPaths: unplanned },
    openEscalations,
    delivered,
    rejectionConfirmations: snapshot.rejectionConfirmations,
    confirmationError,
    reviewFixes: snapshot.reviewFixes,
    story: { path: storyFile, state, problems, notice },
  };

  return { view, value };
};

/** Writes the brief of the one cold read, which a plan above low Risk gets before its first delivery. */
const writeColdRead = (
  ctx: HandlerContext,
  snapshot: Snapshot,
  story: StoryState,
  view: WalkthroughView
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
    coldReadBrief(ctx.deps.skillRoot, visibleText(coldReadPage(view)))
  );

  return file;
};

const writeSummary = (session: string, fold: Fold, proof: ProofView) => {
  writeAtomic(
    path.join(session, SUMMARY_FILE),
    renderVerificationSummary(proof, proofWarnings(fold, "other"))
  );
};

const storySummary = (story: StoryState) =>
  `story ${story.state}${story.state === "invalid" ? `: ${storyCause(story)}` : ""}${story.notice === undefined ? "" : `; ${story.notice}`}`;

/** The page is written first, so a failed later write leaves it in place and the next run rewrites all of them from the ledger. */
const publishReport = (
  ctx: HandlerContext,
  snapshot: Snapshot,
  story: StoryState,
  outcome: "rendered" | "complete",
  squash?: { commits: number }
) => {
  const diagnostics = diagnosticsOn(ctx.config);

  const measurement = measureRun(ctx.session, snapshot.fold, outcome, {
    manifest: ctx.manifest,
    host: ctx.host,
    config: ctx.config,
    deps: ctx.deps,
    ...(snapshot.landed && { delivered: story.files }),
  });

  const { sections, reviewers } = measuredSections(measurement);
  const { view, value } = materialize(ctx, snapshot, story, reviewers);
  const { file, relative } = walkthroughPaths(ctx.session, snapshot);
  const page = walkthroughPage(view, sections);

  writeAtomic(file, `<!doctype html>${renderHtml(page)}`);

  const otherProof = story.proofs.other;

  if (otherProof) {
    writeSummary(ctx.session, snapshot.fold, otherProof);
  }

  const coldRead = writeColdRead(ctx, snapshot, story, view);

  const written = diagnostics
    ? writeMeasured(ctx.session, measurement)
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

  const userRecords = snapshot.fold.records.filter(
    (record) => record.by === "user"
  ).length;

  const summary = `walkthrough ${relative}; SC verified ${counts.verified}${counts.inspected > 0 ? `, inspected ${counts.inspected}` : ""}, manual ${counts.manual}, waived ${counts.waived}, missing ${counts.missing}; deviations ${deviations}; user records ${userRecords}; ${storySummary(story)}${coldRead === undefined ? "" : `; cold read ${coldRead}`}`;

  const confirmation =
    complete || value.confirmationError === undefined
      ? ""
      : `; confirmation unavailable: ${value.confirmationError}`;

  return {
    ok: true as const,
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

  writeSummary(ctx.session, fold, proof);

  return {
    ok: true as const,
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

  const snapshot = await capture(ctx, fold);

  if (snapshot.integration && !hasContent(snapshot)) {
    throw noIntegration();
  }

  const story = await storyState(ctx, snapshot);
  ctx.observer?.walkthrough(writtenAt(story.path));

  return publishReport(ctx, snapshot, story, "rendered");
};

const nextActions = (plan: ParsedPlan, missing: readonly string[]) => {
  const owed = owedProof(checks(plan), missing);

  return [
    owed.inspections.length > 0 &&
      `ruling ${owed.inspections.join(", ")} on the current tree`,
    owed.reviews.length > 0 &&
      `user manual-complete for ${owed.reviews.join(", ")}`,
    owed.checks.length > 0 && "check run",
  ]
    .filter((step) => step !== false)
    .join("; ");
};

const undelivered = async (
  ctx: HandlerContext,
  snapshot: Snapshot
): Promise<string | undefined> => {
  const { landed, integrationPath, content } = snapshot;

  if (!landed) {
    return `No landed delivery matches integration HEAD ${content?.head ?? "unknown"}; run worktree deliver`;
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

  const rejection = rejectionBlock(snapshot.rejectionConfirmations);

  if (rejection) {
    return new ToolError(rejection.reason, rejection.message);
  }

  if (!hasContent(snapshot)) {
    return noIntegration();
  }

  const missing = snapshot.statuses
    .filter((status) => status.state === "missing")
    .map((status) => status.criterion);

  const dirty =
    snapshot.content !== null && !isCleanTree(snapshot.content.trees);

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

    if (blocked) {
      return { snapshot, refusal: blocked };
    }

    const story = await storyState(ctx, snapshot);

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
      ok: false as const,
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
    captured.squash
  );

  // The note follows the publish so a failed append leaves resume at `delivered` and a rerun republishes.
  await withLedger(
    ctx.session,
    ctx.deps,
    async (tx) => await tx.append(completionNote(snapshot.fold))
  );

  const pendingSteering = await pendingSteeringCount(
    ctx.deps,
    ctx.manifest,
    snapshot.fold
  );

  // A plan or design debt refuses no completion, so the reply is where it shows.
  const { owed } = owedLite(ctx.session, snapshot.fold);

  return {
    ...published,
    value: {
      ...published.value,
      ...(owed && { owedLite: owed }),
      ...(pendingSteering !== null && { pendingSteering }),
    },
  };
};
