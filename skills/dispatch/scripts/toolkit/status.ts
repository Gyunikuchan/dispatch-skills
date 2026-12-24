import fs from "node:fs";

import type { PhasePolicy } from "../lib/config-types.ts";
import { inheritsModelEffort } from "../lib/platform-registry.ts";
import { pendingRejectionWarnings } from "./confirmations.ts";
import { storedPath } from "./contained-path.ts";
import type { StoredPath } from "./contained-path.ts";
import { deliveryReadiness, focusRefusal } from "./delivery-gates.ts";
import type { DeliveryBlock } from "./delivery-gates.ts";
import { diagnosticsOn } from "./diagnostics-capture.ts";
import type { LintDefect } from "./domain/document-lint.ts";
import { isGitObjectId } from "./domain/ids.ts";
import { specApproval, splitSpecStatus } from "./domain/spec.ts";
import type { ParsedPlan, RecoverySelection } from "./domain/types.ts";
import {
  currentTree,
  criterionStatuses,
  isProved,
  skipsCheckEvidence,
} from "./evidence.ts";
import type { CriterionStatus, CurrentTree } from "./evidence.ts";
import { codeReviewOwed, gate, recordedLevel } from "./gates.ts";
import { headCommit, isClean, treeOf, unmergedPaths } from "./git.ts";
import type { CliDeps, HandlerContext, SessionScope } from "./handler.ts";
import { designGates, incrementBoard } from "./increments.ts";
import type { IncrementState } from "./increments.ts";
import { preservedInspections } from "./inspection-sync.ts";
import {
  currentBase,
  integrationCheckout,
  integrationClosed,
  integrationRecord,
  landedDelivery,
  pendingIntegration,
  pendingSync,
  syncedRecords,
  unlandedWrite,
} from "./integration-state.ts";
import { checkoutLag } from "./integration.ts";
import { currentHashes, currentSnapshot, foldLedger } from "./ledger.ts";
import { lintLine } from "./lint.ts";
import { owedLite, owedLiteRound } from "./lite-debt.ts";
import type { OwedRound } from "./lite-debt.ts";
import { present } from "./narrow.ts";
import { ToolError } from "./output.ts";
import { boundPlan, checks } from "./plan-view.ts";
import { proofWarnings } from "./proof-view.ts";
import {
  binding,
  bindPaths,
  latest,
  openEscalations,
  rowsOf,
} from "./records.ts";
import type { Fold, LedgerRecord } from "./records.ts";
import { completionNote } from "./report.ts";
import { openRepositoryReports } from "./repository-reports.ts";
import { admission } from "./review-admission.ts";
import type { ReviewBudget } from "./review-admission.ts";
import {
  artifactReviewStep,
  EVIDENCE_MAX_CHARS,
  integrationReviewStep,
  openPlanReview,
  unreadableStep,
} from "./review-resume.ts";
import type { ReviewStep } from "./review-resume.ts";
import { reviewRoot } from "./review-state.ts";
import { entriesOrEmpty } from "./stored-file.ts";
import {
  currentRuntimeVerification,
  lateFixes,
  testedHeadSeq,
  verifierOut,
} from "./verification-state.ts";
import { writerReportFile, writerStates } from "./writer-state.ts";
import type { WriterState, WriterStatus } from "./writer-state.ts";

interface Unavailable {
  state: string;
  reason: string;
}

interface IntegrationView {
  source: string | null;
  to: null;
  path: string;
  branch: string;
  head: string | null;
  state: string;
  pendingConflict: Extract<
    LedgerRecord<"integrate">["data"],
    { phase: "conflict" }
  > | null;
  undelivered: boolean;
  closed: boolean;
}

interface WorktreeSections {
  writers: WriterStatus[] | Unavailable;
  integration: IntegrationView | Unavailable | null;
}

interface CriteriaResult {
  criteria: string[] | Unavailable;
  criterionStatuses: CriterionStatus[];
}

interface DerivedSections {
  plan: ParsedPlan | undefined;
  sections: WorktreeSections | undefined;
  writerPathRejected: boolean;
  loadCriteria: () => Promise<CriteriaResult> | CriteriaResult;
}

// oxlint-disable-next-line eslint/complexity -- shared section derivation validates stored paths and observes writer, integration, and criteria state.
const deriveStatusSections = async (
  session: string,
  repositoryRoot: string,
  deps: CliDeps,
  fold: Fold
): Promise<DerivedSections> => {
  const opened = integrationRecord(fold);
  const hasWriters = fold.records.some((record) => record.kind === "writer");

  if (!opened && !hasWriters) {
    return {
      plan: undefined,
      sections: undefined,
      writerPathRejected: false,
      loadCriteria: () => ({ criteria: [], criterionStatuses: [] }),
    };
  }

  const read = boundPlan(fold, repositoryRoot);
  const plan = read.state === "ok" ? read.plan : undefined;
  const reason = read.state === "ok" ? "" : read.reason;
  const unavailable = { state: "unavailable", reason };

  const checkedWriters = new Map<string, StoredPath>();
  let rejectedWriterReason: string | undefined;

  for (const record of rowsOf(fold, "writer", "launched")) {
    const { path: relative } = record.data;

    if (checkedWriters.has(relative)) {
      continue;
    }

    const checked = storedPath(session, relative);
    checkedWriters.set(relative, checked);

    if (!checked.ok && rejectedWriterReason === undefined) {
      rejectedWriterReason = checked.reason;
    }
  }

  const observations = new Map<
    string,
    { exists: boolean; dirty: boolean; head: string }
  >();

  if (plan && rejectedWriterReason === undefined) {
    for (const [relative, checked] of checkedWriters) {
      if (!checked.ok) {
        continue;
      }

      const { file: cwd } = checked;
      const exists = checked.real !== null;
      observations.set(relative, {
        exists,
        dirty: exists
          ? // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
            !(await isClean(deps, cwd))
          : false,
        // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
        head: exists ? await headCommit(deps, cwd) : "",
      });
    }
  }

  let writers: WriterStatus[] | Unavailable;

  if (rejectedWriterReason !== undefined) {
    writers = { state: "unavailable", reason: rejectedWriterReason };
  } else if (plan) {
    writers = writerStates(
      fold,
      plan.tasks.map((task) => task.id),
      (relative, task, launch) => ({
        ...present(observations.get(relative), "the observed writer worktree"),
        reported: fs.existsSync(writerReportFile(session, task, launch)),
      })
    );
  } else {
    writers = unavailable;
  }

  let integration: IntegrationView | Unavailable | null = null;

  let loadCriteria: () => Promise<CriteriaResult> | CriteriaResult = () => ({
    criteria: plan ? checks(plan).map((check) => check.criterion) : unavailable,
    criterionStatuses: [],
  });

  if (opened) {
    const checkedIntegration = storedPath(session, opened.data.path);

    if (checkedIntegration.ok) {
      const { file: cwd } = checkedIntegration;
      const exists = checkedIntegration.real !== null;

      const head = exists ? await headCommit(deps, cwd) : null;

      const pending = pendingIntegration(fold);

      const conflict = pending
        ? (rowsOf(fold, "integrate", "conflict").findLast(
            (record) => record.seq > pending.seq
          )?.data ?? null)
        : null;

      const delivered = landedDelivery(fold)?.record;

      integration = {
        source: delivered?.data.source ?? null,
        to: null,
        path: opened.data.path,
        branch: opened.data.branch,
        head,
        state: exists ? "present" : "missing",
        pendingConflict: conflict,
        undelivered:
          head !== null &&
          head !== (delivered?.data.source ?? currentBase(fold)),
        closed: integrationClosed(fold),
      };

      if (exists && plan) {
        loadCriteria = async () => {
          const all = checks(plan);
          let tree: CurrentTree;

          try {
            tree = await currentTree(deps, session, cwd);
          } catch {
            return {
              criteria: all.map((c) => c.criterion),
              criterionStatuses: [],
            };
          }

          const evidenceStatuses = criterionStatuses(
            fold,
            all,
            tree,
            await preservedInspections(deps, cwd, fold, all, tree)
          );

          return {
            criteria: evidenceStatuses
              .filter((row) => !isProved(row))
              .map((row) => row.criterion),
            criterionStatuses: evidenceStatuses,
          };
        };
      }
    } else {
      const rejected = {
        state: "unavailable",
        reason: checkedIntegration.reason,
      };

      integration = rejected;

      loadCriteria = () => ({
        criteria: rejected,
        criterionStatuses: [],
      });
    }
  }

  return {
    plan,
    sections: { writers, integration },
    writerPathRejected: rejectedWriterReason !== undefined,
    loadCriteria,
  };
};

// SECTION: Late fixes
const LATE_FIX_DECISION = "re-check or record late-fix:<commit> unaffected";

/** Counts of fix commits after the head that the current proof tested and of unaddressed ones; the list stays out of the compact view. */
const lateFixView = (fold: Fold) => {
  const { fixes } = lateFixes(fold);
  const proof = currentRuntimeVerification(fold);
  const tested = proof && testedHeadSeq(fold, proof);
  const unaddressed = fixes.filter((fix) => fix.state === "unaddressed").length;

  return {
    counts: {
      afterProof:
        tested === undefined
          ? null
          : fixes.filter((fix) => fix.seq > tested).length,
      unaddressed,
      ...(unaddressed > 0 && { decision: LATE_FIX_DECISION }),
    },
    fixes: fixes.map(({ commit, state }) => ({ commit, state })),
  };
};

/** The compact view carries the counts only, and only when a late fix exists. */
const compactLateFixes = (fold: Fold) => {
  const { counts, fixes } = lateFixView(fold);

  return fixes.length > 0 ? { lateFixes: counts } : {};
};

// oxlint-disable-next-line eslint/complexity -- status assembly branches per ledger-record kind, review directory entry, and admission outcome.
export const statusReport = async (
  session: string,
  repositoryRoot: string,
  deps: CliDeps,
  policy: PhasePolicy | undefined,
  fold: Fold
) => {
  const level = recordedLevel(fold);
  const bound = bindPaths(binding(fold) ?? {});
  const { hashes: current, bytes } = currentSnapshot(repositoryRoot, bound);
  const late = integrationRecord(fold) && lateFixView(fold);

  // Advisory and recomputed from the latest ledger by the launch admission policy; it opens and grants nothing.
  const reviews: Record<string, ReviewBudget> = {};

  const names = entriesOrEmpty(reviewRoot(session))
    .flatMap((entry) => (entry.isDirectory() ? [entry.name] : []))
    .toSorted();

  for (const review of names) {
    const { budget, rounds } = admission(session, fold, review);

    if (rounds) {
      reviews[review] = budget;
    }
  }

  const openRepositoryChanges = names.flatMap((review) =>
    openRepositoryReports(session, fold, review)
  );

  const derived = await deriveStatusSections(
    session,
    repositoryRoot,
    deps,
    fold
  );

  const rejectionWarnings = pendingRejectionWarnings(
    session,
    repositoryRoot,
    fold
  );

  const lite = owedLite(session, fold);

  // A crash between the `confirm` append and the stamp leaves the Status line without the quote.
  const confirm = latest(fold, "confirm");
  const specPath = bound.spec;

  const warnings = [
    lite.warning,
    specPath !== undefined &&
      confirm?.quote !== undefined &&
      confirm.data.spec === current.spec &&
      splitSpecStatus(bytes.spec ?? "")?.status.includes(
        specApproval(confirm.quote)
      ) !== true &&
      `spec-status-pending: ${specPath} Status line lacks the confirmed quote; rerun lint run ${specPath} --confirm "${confirm.quote}"`,
  ].filter((warning) => typeof warning === "string");

  return {
    level,
    bound,
    current,
    approved: latest(fold, "approval")?.data ?? {},
    gate: gate(fold, current, policy, level),
    escalations: openEscalations(fold).map((record) => record.data),
    reviews,
    recordCount: fold.records.length,
    ...(openRepositoryChanges.length > 0 && { openRepositoryChanges }),
    ...(late && { lateFixes: { ...late.counts, fixes: late.fixes } }),
    verificationWarnings: {
      integration: proofWarnings(fold, "integration"),
      other: proofWarnings(fold, "other"),
    },
    ...(rejectionWarnings.length > 0 && { rejectionWarnings }),
    ...(lite.owed && { owedLite: lite.owed }),
    ...(warnings.length > 0 && { warnings }),
    ...(derived.sections && {
      ...derived.sections,
      ...(await derived.loadCriteria()),
    }),
  };
};

export const RESUME_ROUTES = {
  // pre-integration
  "plan-pending": { next: "continue", action: "plan" },
  "fix-review-lite-pending": {
    next: "continue",
    action: "brief fix-review-lite",
  },
  "approval-pending": { next: "inspect", action: "approval" },
  "baseline-pending": { next: "continue", action: "check run" },
  // open integration, no review round (task reasons append " <task>")
  "integration-conflict": { next: "inspect", action: "worktree continue" },
  "integration-abandoned": { next: "inspect", action: "worktree create" },
  "candidate-ready": { next: "continue", action: "worktree land" },
  "worktree-missing": { next: "continue", action: "worktree create" },
  "writer-open": { next: "inspect", action: "writer" },
  "task-ready": { next: "continue", action: "worktree create" },
  "checks-pending": { next: "continue", action: "check run" },
  "inspection-pending": { next: "continue", action: "ledger append" },
  "manual-complete-pending": {
    next: "inspect",
    action: "user manual-complete",
  },
  "focus-required": { next: "continue", action: "ledger append" },
  "verification-pending": { next: "continue", action: "brief verifier" },
  "review-pending": { next: "review", action: "review run" },
  // integration ended
  "sync-conflict": { next: "inspect", action: "worktree deliver" },
  "sync-review-pending": { next: "continue", action: "brief fix-review-lite" },
  "delivery-pending": { next: "continue", action: "worktree deliver" },
  delivered: { next: "continue", action: "report complete" },
  complete: { next: "done" },
  closed: { next: "inspect", action: "worktree cleanup" },
  // design session
  "spec-confirm-pending": { next: "inspect", action: "confirm" },
  "design-approval-pending": { next: "inspect", action: "approval" },
  "increment-missing": { next: "continue", action: "session seed-increment" },
  "increment-ready": { next: "continue", action: "session seed-increment" },
  "increment-active": { next: "inspect", action: "session seed-increment" },
  "increment-blocked": { next: "inspect", action: "increment" },
  "final-integration-pending": { next: "continue", action: "ledger append" },
  "design-complete": { next: "done" },
  // existing reasons: next unchanged
  "state-unreadable": { next: "inspect", action: "status show" },
  "gate-blocked": { next: "inspect", action: "status show" },
  "delivery-blocked": { next: "inspect", action: "status show" },
  "native-pending": { next: "inspect", action: "review run" },
  "findings-pending": { next: "adjudicate", action: "adjudicate" },
  "review-settled": { next: "continue", action: "re-check" },
  "round-pending": { next: "review", action: "review run" },
  "target-moved": { next: "review", action: "review run" },
  "review-required": { next: "review", action: "review run" },
} as const;

type ResumeReason = keyof typeof RESUME_ROUTES;

interface ResumeView {
  next: "inspect" | "adjudicate" | "continue" | "review" | "done";
  reason: ResumeReason;
  action?: string;
  evidence?: string;
  round?: string;
  owedLite?: OwedRound;
  /** A `writer-open` row whose worktree is clean at its base with no report file. */
  untouched?: true;
  increments?: readonly IncrementEntry[];
}

// SECTION: design-session resume

interface IncrementEntry {
  id: string;
  state: IncrementState;
  action: string;
  blockedBy?: string[];
  reason?: string;
}

interface DesignView {
  reason: ResumeReason;
  action?: string;
  evidence?: string;
  round?: string;
  increments: IncrementEntry[];
}

const designBlock = (
  reason: ResumeReason,
  evidence?: string,
  round?: string
): DesignView => ({
  reason,
  ...(evidence !== undefined && { evidence }),
  ...(round !== undefined && { round }),
  increments: [],
});

const DEFECTS_LISTED = 3;

/** The first defects of a design that fails to parse, as `L<line|-> <code>: <message>`. */
const defectEvidence = (defects: readonly LintDefect[]) => {
  const listed = defects.slice(0, DEFECTS_LISTED).map(lintLine);

  const more = defects.length - listed.length;

  return `${listed.join("; ")}${more > 0 ? `; ${more} more` : ""}`.slice(
    0,
    EVIDENCE_MAX_CHARS
  );
};

/** The seed action; a host that does not inherit the parent's model and effort needs the flag for the brief, so the action names it. */
const SEED_COMMAND = (id: string, host: string | undefined) =>
  `session seed-increment --design-session <session> --increment ${id} --host <platform> --brief${
    host === undefined || inheritsModelEffort(host)
      ? ""
      : " --parent-model-effort <text>"
  }`;

/** The listed entry of an increment that is not `completed` or `waiting`; `waits` names what keeps an unadmitted one back. */
const incrementEntry = (
  id: string,
  state: IncrementState,
  fold: Fold,
  waits: string[] | undefined,
  host: string | undefined
): IncrementEntry[] => {
  if (state === "completed" || state === "waiting") {
    return [];
  }

  const action = {
    seeded: SEED_COMMAND(id, host),
    launched: "increment",
    blocked: "increment",
    missing: waits ? "wait" : SEED_COMMAND(id, host),
    ready: waits ? "wait" : SEED_COMMAND(id, host),
  }[state];

  return [
    {
      id,
      state,
      action,
      ...(waits && { blockedBy: waits }),
      ...(state === "blocked" && {
        reason: present(
          rowsOf(fold, "increment", "blocked").findLast(
            (row) => row.data.increment === id
          ),
          "the blocked increment record"
        ).data.reason,
      }),
    },
  ];
};

/** Reason and per-increment entries of a design session that no plan binds. */
const designResume = (ctx: SessionScope, fold: Fold): DesignView => {
  const { manifest } = ctx;

  const { hashes, parsed, confirmed, approved } = designGates(
    fold,
    manifest.repositoryRoot,
    ctx.phases["plan-review"]
  );

  if (parsed === null) {
    return designBlock("state-unreadable", "the bound design is unreadable");
  }

  if (!parsed.ok) {
    return designBlock("state-unreadable", defectEvidence(parsed.defects));
  }

  if (!confirmed) {
    return designBlock("spec-confirm-pending");
  }

  if (!approved) {
    const step = artifactReviewStep(ctx, fold, "design", hashes.design);

    return {
      ...(step ?? { reason: "design-approval-pending" }),
      increments: [],
    };
  }

  const { design } = parsed;
  const ids = design.increments.map((row) => row.id);

  const { stateOf, inState, clashes } = incrementBoard(
    design,
    fold,
    manifest.repositoryRoot
  );

  const admitted: string[] = [];
  const blockedBy = new Map<string, string[]>();

  for (const id of [...inState("missing"), ...inState("ready")]) {
    const beside = clashes(id, admitted);

    if (beside.length > 0) {
      blockedBy.set(id, beside);
    } else {
      admitted.push(id);
    }
  }

  const increments = ids.flatMap((id) =>
    incrementEntry(id, stateOf(id), fold, blockedBy.get(id), manifest.host)
  );

  const reseedable = (state: IncrementState) =>
    admitted.some((id) => stateOf(id) === state);

  // An unlaunched seeded brief comes before `ready` work, and `ready` work before the wait on a launched child, so a long-running increment never starves parallel work.
  if (reseedable("missing")) {
    return { reason: "increment-missing", increments };
  }

  if (inState("seeded").length > 0) {
    return { reason: "increment-active", increments };
  }

  if (reseedable("ready")) {
    return { reason: "increment-ready", increments };
  }

  if (inState("launched").length > 0) {
    return { reason: "increment-active", action: "increment", increments };
  }

  if (inState("blocked").length > 0) {
    return { reason: "increment-blocked", increments };
  }

  return designBlock(
    inState("completed").length === ids.length
      ? "design-complete"
      : "state-unreadable"
  );
};

/** A design whose increments are all `completed` is complete only once a `final-integration` record names the repository HEAD; with diagnostics on, completion then names `diagnostics render`. */
const completedDesign = async (
  { deps, manifest }: SessionScope,
  fold: Fold,
  view: DesignView
): Promise<DesignView> => {
  if (view.reason !== "design-complete") {
    return view;
  }

  const head = await headCommit(deps, manifest.repositoryRoot);

  const integrated = rowsOf(fold, "integrate", "final-integration").some(
    (row) => row.data.head === head
  );

  if (!integrated) {
    return { ...view, reason: "final-integration-pending" };
  }

  return diagnosticsOn(deps.skillRoot)
    ? { ...view, action: "diagnostics render" }
    : view;
};

// oxlint-disable-next-line eslint/complexity -- task phase precedence scans seven ordered tiers across plan tasks.
const taskPhaseReason = (
  fold: Fold,
  plan: ParsedPlan,
  writers: WriterStatus[],
  integration: IntegrationView
):
  | { reason: ResumeReason; task: string; untouched?: true }
  | "state-unreadable"
  | undefined => {
  const latestByTask = new Map<string, WriterStatus>();

  for (const row of writers) {
    latestByTask.set(row.task, row);
  }

  if (
    plan.tasks.every(
      (task) => latestByTask.get(task.id)?.state === "integrated"
    )
  ) {
    return undefined;
  }

  const conflictTask = integration.pendingConflict?.task;

  for (const task of plan.tasks) {
    if (conflictTask === task.id) {
      return { reason: "integration-conflict", task: task.id };
    }
  }

  const firstIn = (reason: ResumeReason, ...states: WriterState[]) => {
    const task = plan.tasks.find((candidate) =>
      states.some((state) => state === latestByTask.get(candidate.id)?.state)
    );

    return task && { reason, task: task.id };
  };

  const abandoned = firstIn("integration-abandoned", "integration-abandoned");

  if (abandoned) {
    return abandoned;
  }

  const open =
    firstIn("candidate-ready", "candidate-unintegrated") ??
    firstIn("worktree-missing", "missing-worktree") ??
    firstIn("writer-open", "no-progress", "ready-to-submit");

  if (open) {
    const row = latestByTask.get(open.task);

    return {
      ...open,
      ...(row?.untouched && { untouched: row.untouched }),
    };
  }

  for (const task of plan.tasks) {
    const state = latestByTask.get(task.id)?.state;

    if (
      (state === "unlaunched" || state === "launch-abandoned") &&
      task.prerequisites.every(
        (prereq) => latestByTask.get(prereq)?.state === "integrated"
      )
    ) {
      return { reason: "task-ready", task: task.id };
    }
  }

  return "state-unreadable";
};

// A recorded conflict of the pending sync, or a path that the integration worktree still holds unmerged.
const syncHasConflict = async (
  ctx: SessionScope,
  fold: Fold,
  started: LedgerRecord
) => {
  if (
    rowsOf(fold, "integrate", "sync-conflict").some(
      (row) => row.seq > started.seq
    )
  ) {
    return true;
  }

  const cwd = integrationCheckout(ctx.session, fold);

  const unmerged = cwd === null ? [] : await unmergedPaths(ctx.deps, cwd);

  return unmerged.length > 0;
};

/** Whether the baseline still owes a run: a plan with commands and no checkout, a checkout that the caller left behind, or a command without a recorded run, passed or failed, on the clean tree of the integration HEAD. A plan that does not read owes one, so that `check run` reports why. */
const baselineIncomplete = async (
  { deps, manifest }: SessionScope,
  fold: Fold,
  cwd: string | null
) => {
  const read = boundPlan(fold, manifest.repositoryRoot);

  if (read.state !== "ok") {
    return true;
  }

  const { checks: commands } = read.plan;

  if (commands.length === 0) {
    return false;
  }

  if (
    cwd === null ||
    (await checkoutLag(deps, manifest.repositoryRoot, fold, cwd))
  ) {
    return true;
  }

  const tree = await treeOf(deps, cwd);
  const runs = rowsOf(fold, "evidence");

  return commands.some(
    (command) =>
      !runs.some(
        ({ data }) =>
          data.command === command && data.clean && data.tree === tree
      )
  );
};

// oxlint-disable-next-line eslint/complexity -- resume branches per fold tear, integration open state, and checkpoint ancestry.
export const resumeStatus = async (ctx: SessionScope) => {
  const { session, manifest, deps } = ctx;
  let postFold: Fold | undefined;

  const result = (
    reason: ResumeReason,
    options: Pick<
      ResumeView,
      "round" | "evidence" | "increments" | "owedLite" | "untouched"
    > & {
      task?: string;
      action?: string;
      recoverySelection?: RecoverySelection | undefined;
    } = {}
  ) => {
    const route = RESUME_ROUTES[reason];
    const { task, recoverySelection, action: override, ...fields } = options;

    const routeAction =
      override ?? ("action" in route ? route.action : undefined);

    const action =
      task !== undefined && task !== "" && routeAction !== undefined
        ? `${routeAction} ${task}`
        : routeAction;

    return {
      value: {
        next: route.next,
        reason,
        ...(action !== undefined && { action }),
        ...fields,
        ...(postFold && compactLateFixes(postFold)),
      },
      ...(recoverySelection !== undefined && { recoverySelection }),
      ...(postFold && { postFold }),
    };
  };

  const reviewResult = ({ reason, ...rest }: ReviewStep) =>
    result(reason, rest);

  // Before the first writer launch, the open plan review, the approval gate and the baseline hold the run in that order; null when none does.
  const planPhase = async (fold: Fold, cwd: string | null) => {
    const review = openPlanReview(ctx, fold);

    if (review) {
      const { reason, ...rest } = review;

      return result(reason, rest);
    }

    const current = currentHashes(manifest.repositoryRoot, binding(fold));

    if (!gate(fold, current, ctx.phases["plan-review"]).allowed) {
      return result("approval-pending");
    }

    return (await baselineIncomplete(ctx, fold, cwd))
      ? result("baseline-pending")
      : null;
  };

  // Every gate of the predicate passed, so only focus, which moves no tree, can still hold the delivery.
  const deliverable = (fold: Fold, plan: ParsedPlan) =>
    focusRefusal(fold, plan) === undefined
      ? result("delivery-pending")
      : result("focus-required");

  const routed = (block: DeliveryBlock) =>
    block.route === "review"
      ? result("delivery-blocked", {
          evidence: `${block.reason}: ${block.message ?? block.evidence}`,
        })
      : result(block.route, {
          ...(block.evidence !== undefined && { evidence: block.evidence }),
          ...(block.owedLite && { owedLite: block.owedLite }),
        });

  try {
    const fold = foldLedger(session);

    postFold = fold;

    const opened = integrationRecord(fold);

    if (!opened) {
      const bound = binding(fold);

      if (bound?.plan === undefined) {
        const { owed, followup } = owedLiteRound(session, fold);

        if (manifest.increment === undefined && bound?.design !== undefined) {
          const { reason, ...rest } = await completedDesign(
            ctx,
            fold,
            designResume(ctx, fold)
          );

          // The gates that hold the spec or the design come first; the owed check and the review of an accepted batch precede design approval and the increments.
          if (
            reason === "spec-confirm-pending" ||
            reason === "state-unreadable"
          ) {
            return result(reason, rest);
          }

          if (owed) {
            return result("fix-review-lite-pending", { owedLite: owed });
          }

          return followup ? result("review-required") : result(reason, rest);
        }

        return result("plan-pending");
      }

      const held = await planPhase(fold, null);

      if (held) {
        return held;
      }

      // Only a plan without commands passes the plan phase before a checkout exists.
      const read = boundPlan(fold, manifest.repositoryRoot);

      const ready =
        read.state === "ok"
          ? read.plan.tasks.find((task) => task.prerequisites.length === 0)
          : undefined;

      return ready
        ? result("task-ready", { task: ready.id })
        : result("state-unreadable");
    }

    if (integrationClosed(fold)) {
      return result("closed");
    }

    const syncing = pendingSync(fold);

    if (syncing) {
      return result(
        (await syncHasConflict(ctx, fold, syncing))
          ? "sync-conflict"
          : "delivery-pending"
      );
    }

    if (landedDelivery(fold)) {
      const { key } = completionNote(fold);

      if (fold.records.some((row) => row.key === key)) {
        return result("complete");
      }

      // A fix after the last round still wants its lite review before the report.
      const { owed } = owedLite(session, fold);

      return owed?.kind === "code"
        ? result("fix-review-lite-pending", { owedLite: owed })
        : result("delivered");
    }

    const write = unlandedWrite(fold);
    const synced = syncedRecords(fold).length > 0;

    // A write that an earlier base produced is stale after a sync; its checks and review come first.
    if (write && !(synced && write.data.from !== currentBase(fold))) {
      return result("delivery-pending");
    }

    const derived = await deriveStatusSections(
      session,
      manifest.repositoryRoot,
      deps,
      fold
    );

    const integrationView = derived.sections?.integration;

    if (
      derived.writerPathRejected ||
      !integrationView ||
      !("head" in integrationView) ||
      integrationView.state !== "present"
    ) {
      return result("state-unreadable");
    }

    const { head } = integrationView;
    const base = currentBase(fold);
    const cwd = integrationCheckout(session, fold);

    if (cwd === null || !isGitObjectId(head) || !isGitObjectId(base)) {
      return result("state-unreadable");
    }

    if (!derived.plan) {
      return result("state-unreadable");
    }

    if (rowsOf(fold, "writer", "launched").length === 0) {
      const held = await planPhase(fold, cwd);

      if (held) {
        return held;
      }
    }

    const review = await integrationReviewStep(ctx, fold, {
      cwd,
      base,
      head,
      synced,
    });

    if (review === null) {
      const current = currentHashes(manifest.repositoryRoot, binding(fold));

      if (!gate(fold, current, ctx.phases["plan-review"]).allowed) {
        return result("gate-blocked", { evidence: "approval" });
      }

      if (!Array.isArray(derived.sections?.writers)) {
        return result("state-unreadable");
      }

      const taskOutcome = taskPhaseReason(
        fold,
        derived.plan,
        derived.sections.writers,
        integrationView
      );

      if (taskOutcome === "state-unreadable") {
        return result("state-unreadable");
      }

      if (taskOutcome) {
        const { reason, ...named } = taskOutcome;

        return result(reason, named);
      }

      const { criteria, criterionStatuses: rows } =
        await derived.loadCriteria();

      if (!Array.isArray(criteria)) {
        return result("state-unreadable");
      }

      // A waived command no longer holds the run: only a missing automated row does.
      const automated = new Set(
        checks(derived.plan)
          .filter((check) => !skipsCheckEvidence(check))
          .map((check) => check.criterion)
      );

      if (
        rows.some(
          (row) => automated.has(row.criterion) && row.state === "missing"
        )
      ) {
        return result("checks-pending");
      }

      // A verifier that is out runs beside the review, so only a missing one comes first.
      if (!currentRuntimeVerification(fold) && !verifierOut(fold)) {
        return result("verification-pending");
      }

      // A level that staffs no code round owes none, so the delivery gates name the next step.
      if (codeReviewOwed(fold, ctx.phases["code-review"])) {
        return result("review-pending");
      }

      const block = await deliveryReadiness(ctx, fold, cwd);

      return block ? routed(block) : deliverable(fold, derived.plan);
    }

    if (review.held) {
      return reviewResult(review.held);
    }

    // After the findings are adjudicated, the delivery predicate names the first gate that `worktree deliver` would refuse. Only a `review` route depends on the round state.
    const block = await deliveryReadiness(ctx, fold, cwd);

    if (!block) {
      return deliverable(fold, derived.plan);
    }

    return block.route === "review" && review.next
      ? reviewResult(review.next)
      : routed(block);
  } catch (error) {
    if (error instanceof ToolError && error.reason === "nothing-to-review") {
      return result("gate-blocked");
    }

    if (
      error instanceof ToolError &&
      error.reason === "review-confirmation-required"
    ) {
      return result("delivery-blocked", {
        evidence: `${error.reason}: ${error.message}`,
      });
    }

    return reviewResult(unreadableStep(error));
  }
};

export const statusShow = async (ctx: HandlerContext) => {
  const { session, manifest, deps } = ctx;

  if (ctx.values["resume"] === true) {
    const result = await resumeStatus(ctx);

    return {
      ok: true,
      ...result,
      summary: JSON.stringify(result.value),
      exit: 0,
    };
  }

  const fold = foldLedger(session);

  const value = await statusReport(
    session,
    manifest.repositoryRoot,
    deps,
    ctx.phases["plan-review"],
    fold
  );

  return {
    ok: true,
    value,
    summary: JSON.stringify(value),
    exit: 0,
    postFold: fold,
  };
};
