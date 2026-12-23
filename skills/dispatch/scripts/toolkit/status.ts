import fs from "node:fs";
import path from "node:path";

import type { PhasePolicy } from "../policy/roster.ts";
import { INHERITS_MODEL_EFFORT } from "./brief-orchestrator.ts";
import { hasCleanupCheckpoint, resumeLanes } from "./cleanup-checkpoint.ts";
import { pendingRejectionWarnings } from "./confirmations.ts";
import { storedPath } from "./contained-path.ts";
import type { StoredPath } from "./contained-path.ts";
import { deliveryReadiness } from "./delivery-gates.ts";
import type { DeliveryBlock } from "./delivery-gates.ts";
import { diagnosticsOn } from "./diagnostics-capture.ts";
import { isGitObjectId } from "./domain/ids.ts";
import { specApproval, specStatusLine } from "./domain/spec.ts";
import type {
  LintDefect,
  ParsedPlan,
  RecoverySelection,
} from "./domain/types.ts";
import {
  latestCleanup,
  criterionStatuses,
  skipsCheckEvidence,
} from "./evidence.ts";
import type { CriterionStatus, CurrentTree } from "./evidence.ts";
import { admission, openRepositoryChanges } from "./findings.ts";
import type { OpenRepositoryChanges, ReviewBudget } from "./findings.ts";
import { owedLite, owedLiteRound } from "./fix-review-lite.ts";
import type { OwedRound } from "./fix-review-lite.ts";
import { codeReviewOwed, gate, recordedLevel } from "./gates.ts";
import { gitOk, treeOf, testedTree } from "./git.ts";
import type { CliDeps, HandlerContext, SessionScope } from "./handler.ts";
import { designGates, incrementBoard } from "./increments.ts";
import type { IncrementState } from "./increments.ts";
import { preservedInspections } from "./inspection-sync.ts";
import {
  currentBase,
  currentRuntimeVerification,
  integrationClosed,
  integrationRecord,
  landedDelivery,
  lateFixes,
  openingSeq,
  pendingIntegration,
  pendingSync,
  syncedRecords,
  unlandedWrite,
  verifierOut,
  testedHeadSeq,
} from "./integration-state.ts";
import { currentHashes, currentSnapshot, foldLedger } from "./ledger.ts";
import { present } from "./narrow.ts";
import { ToolError } from "./output.ts";
import { boundPlan, checks } from "./plan-view.ts";
import {
  completionNote,
  focusRefusal,
  pendingBriefWarnings,
  proofView,
} from "./proof-view.ts";
import {
  binding,
  bindPaths,
  latest,
  openEscalations,
  rowsOf,
} from "./records.ts";
import type { Fold, LedgerRecord } from "./records.ts";
import {
  artifactReviewStep,
  EVIDENCE_MAX_CHARS,
  integrationReviewStep,
  unreadableStep,
} from "./review-resume.ts";
import type { ReviewStep } from "./review-resume.ts";
import { entriesOrEmpty, reviewRoot } from "./review-state.ts";
import { writerReportFile, writerStates } from "./writers.ts";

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

interface StatusSections {
  writers: ReturnType<typeof writerStates> | Unavailable;
  integration: IntegrationView | Unavailable | null;
  criteria: string[] | Unavailable;
  criterionStatuses: CriterionStatus[];
}

interface CriteriaResult {
  criteria: string[] | Unavailable;
  criterionStatuses: CriterionStatus[];
}

interface DerivedSections {
  plan: ParsedPlan | undefined;
  sections: Omit<StatusSections, "criteria" | "criterionStatuses"> | undefined;
  writerPathRejected: boolean;
  integrationPathRejected: boolean;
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
      integrationPathRejected: false,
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
            !!(await gitOk(deps, cwd, ["status", "--porcelain"]))
          : false,
        // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
        head: exists ? await gitOk(deps, cwd, ["rev-parse", "HEAD"]) : "",
      });
    }
  }

  let writers: ReturnType<typeof writerStates> | Unavailable;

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
  let integrationPathRejected = false;

  let loadCriteria: () => Promise<CriteriaResult> | CriteriaResult = () => ({
    criteria: plan ? checks(plan).map((check) => check.criterion) : unavailable,
    criterionStatuses: [],
  });

  if (opened) {
    const checkedIntegration = storedPath(session, opened.data.path);

    if (checkedIntegration.ok) {
      const { file: cwd } = checkedIntegration;
      const exists = checkedIntegration.real !== null;

      const head = exists
        ? await gitOk(deps, cwd, ["rev-parse", "HEAD"])
        : null;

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
            tree = {
              headTree: await treeOf(deps, cwd),
              testedTree: await testedTree(deps, session, cwd),
            };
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
              .filter(
                (row) => row.state !== "verified" && row.state !== "inspected"
              )
              .map((row) => row.criterion),
            criterionStatuses: evidenceStatuses,
          };
        };
      }
    } else {
      integrationPathRejected = true;

      const unavailableIntegration = {
        state: "unavailable",
        reason: checkedIntegration.reason,
      };

      integration = unavailableIntegration;

      loadCriteria = () => ({
        criteria: unavailableIntegration,
        criterionStatuses: [],
      });
    }
  }

  return {
    plan,
    sections: { writers, integration },
    writerPathRejected: rejectedWriterReason !== undefined,
    integrationPathRejected,
    loadCriteria,
  };
};

// SECTION: Late fixes
const LATE_FIX_DECISION = "re-check or record late-fix:<commit> unaffected";

/** Counts of fix commits after the head that the current proof tested and of unaddressed ones; the list stays out of the compact view. */
const lateFixView = (fold: Fold, opening: number) => {
  const { fixes } = lateFixes(fold);
  const proof = currentRuntimeVerification(fold, opening);
  const tested = proof && testedHeadSeq(fold, opening, proof);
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
  const opening = integrationRecord(fold);
  const view = opening && lateFixView(fold, opening.seq);

  return view && view.fixes.length > 0 ? { lateFixes: view.counts } : {};
};

/** The warnings of the latest record of each target kind, with the late-fix warnings that need no proof record. */
const verificationWarnings = (fold: Fold, opening: number) => {
  const { warnings } = lateFixes(fold);

  const ofKind = (kind: "integration" | "other") => [
    ...new Set([
      ...(proofView(fold, kind, opening)?.warnings ?? []),
      ...pendingBriefWarnings(fold, kind, opening),
      ...warnings[kind],
    ]),
  ];

  return { integration: ofKind("integration"), other: ofKind("other") };
};

// oxlint-disable-next-line eslint/complexity -- status assembly branches per ledger-record kind, review directory entry, and admission outcome.
export const statusReport = async (
  session: string,
  repositoryRoot: string,
  deps: CliDeps,
  policy: PhasePolicy | undefined,
  fold: Fold = foldLedger(session)
) => {
  const level = recordedLevel(fold);
  const bound = bindPaths(binding(fold) ?? {});
  const { hashes: current, bytes } = currentSnapshot(repositoryRoot, bound);
  const opening = integrationRecord(fold);
  const late = opening && lateFixView(fold, opening.seq);

  // Advisory and recomputed from the latest ledger by the launch admission policy; it opens and grants nothing.
  const root = reviewRoot(session);
  const reviews: Record<string, ReviewBudget> = {};

  const repositoryChanges: OpenRepositoryChanges[] = [];

  const names = entriesOrEmpty(root).flatMap((entry) =>
    entry.isDirectory() ? [entry.name] : []
  );

  for (const review of names.toSorted()) {
    const { budget, rounds } = admission(session, fold, review, 0);

    if (rounds) {
      reviews[review] = budget;
    }

    repositoryChanges.push(...openRepositoryChanges(session, fold, review));
  }

  const derived = await deriveStatusSections(
    session,
    repositoryRoot,
    deps,
    fold
  );

  const rejectionWarnings = pendingRejectionWarnings(session, fold);
  const lite = owedLite(session, fold);

  // A crash between the `confirm` append and the stamp leaves the Status line without the quote.
  const confirm = latest(fold, "confirm");
  const specPath = bound.spec;

  const warnings = [
    lite.warning,
    specPath !== undefined &&
      confirm?.quote !== undefined &&
      confirm.data.spec === current.spec &&
      specStatusLine(bytes.spec ?? "")?.includes(
        specApproval(confirm.quote)
      ) !== true &&
      `spec-status-pending: ${specPath} Status line lacks the confirmed quote; rerun lint run ${specPath} --confirm "${confirm.quote}"`,
  ].filter((warning) => typeof warning === "string");

  const sections: StatusSections | undefined = derived.sections
    ? { ...derived.sections, ...(await derived.loadCriteria()) }
    : undefined;

  const cleanup = latestCleanup(fold);

  return {
    level,
    bound,
    current,
    approved: latest(fold, "approval")?.data ?? {},
    gate: gate(fold, current, policy, level),
    escalations: openEscalations(fold).map((record) => record.data),
    reviews,
    recordCount: fold.records.length,
    ...(repositoryChanges.length > 0 && {
      openRepositoryChanges: repositoryChanges,
    }),
    testCleanup: cleanup
      ? {
          from: cleanup.data.from,
          deleted: cleanup.data.deleted,
          merged: cleanup.data.merged,
        }
      : null,
    ...(late && { lateFixes: { ...late.counts, fixes: late.fixes } }),
    verificationWarnings: verificationWarnings(fold, openingSeq(fold)),
    ...(rejectionWarnings.length > 0 && { rejectionWarnings }),
    ...(lite.owed && { owedLite: lite.owed }),
    ...(warnings.length > 0 && { warnings }),
    ...sections,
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
  "cleanup-pending": { next: "continue", action: "test-cleanup" },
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
  openLanes?: Extract<
    Awaited<ReturnType<typeof resumeLanes>>,
    { openLanes: unknown }
  >["openLanes"];
  cleanup?: "checkpoint" | "unbound";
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
  const listed = defects
    .slice(0, DEFECTS_LISTED)
    .map(({ line, code, message }) => `L${line ?? "-"} ${code}: ${message}`);

  const more = defects.length - listed.length;

  return `${listed.join("; ")}${more > 0 ? `; ${more} more` : ""}`.slice(
    0,
    EVIDENCE_MAX_CHARS
  );
};

/** The seed action; a host that does not inherit the parent's model and effort needs the flag for the brief, so the action names it. */
const SEED_COMMAND = (id: string, host: string | undefined) =>
  `session seed-increment --design-session <session> --increment ${id} --host <platform> --brief${
    host === undefined || INHERITS_MODEL_EFFORT.has(host)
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

  const head = await gitOk(deps, manifest.repositoryRoot, [
    "rev-parse",
    "HEAD",
  ]);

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
  writers: ReturnType<typeof writerStates>,
  integration: IntegrationView
):
  | { reason: ResumeReason; task: string; untouched?: true }
  | "state-unreadable"
  | undefined => {
  const latestByTask = new Map<string, (typeof writers)[number]>();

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

  const firstIn = (reason: ResumeReason, ...states: string[]) => {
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
      ...(row && "untouched" in row && { untouched: true as const }),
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
  started: LedgerRecord,
  opened: NonNullable<ReturnType<typeof integrationRecord>>
) => {
  if (
    rowsOf(fold, "integrate", "sync-conflict").some(
      (row) => row.seq > started.seq
    )
  ) {
    return true;
  }

  const cwd = path.resolve(ctx.session, opened.data.path);

  if (!fs.existsSync(cwd)) {
    return false;
  }

  const unmerged = await gitOk(ctx.deps, cwd, [
    "diff",
    "--name-only",
    "--diff-filter=U",
  ]);

  return unmerged.length > 0;
};

// oxlint-disable-next-line eslint/complexity -- resume branches per fold tear, integration open state, and checkpoint ancestry.
export const resumeStatus = async (ctx: SessionScope) => {
  const { session, manifest, deps } = ctx;
  let cleanup: ResumeView["cleanup"];
  let postFold: Fold | undefined;

  const result = (
    reason: ResumeReason,
    options: Pick<
      ResumeView,
      | "round"
      | "evidence"
      | "increments"
      | "owedLite"
      | "openLanes"
      | "untouched"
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
        ...(cleanup && { cleanup }),
        ...(postFold && compactLateFixes(postFold)),
      },
      ...(recoverySelection !== undefined && { recoverySelection }),
      ...(postFold && { postFold }),
    };
  };

  const reviewResult = ({ reason, ...rest }: ReviewStep) =>
    result(reason, rest);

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
      const { owed, followup } = owedLiteRound(session, fold);

      if (bound?.plan === undefined) {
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

      if (owed) {
        return result("fix-review-lite-pending", { owedLite: owed });
      }

      if (followup) {
        return result("review-required");
      }

      const current = currentHashes(manifest.repositoryRoot, bound);

      if (gate(fold, current, ctx.phases["plan-review"]).allowed) {
        return result("baseline-pending");
      }

      const step = artifactReviewStep(ctx, fold, "plan", current.plan);

      return step ? reviewResult(step) : result("approval-pending");
    }

    cleanup = "unbound";

    if (integrationClosed(fold)) {
      return result("closed");
    }

    const syncing = pendingSync(fold);

    if (syncing) {
      return result(
        (await syncHasConflict(ctx, fold, syncing, opened))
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
      derived.integrationPathRejected ||
      derived.writerPathRejected ||
      !integrationView ||
      !("head" in integrationView) ||
      integrationView.state !== "present"
    ) {
      return result("state-unreadable");
    }

    const { head } = integrationView;
    const base = currentBase(fold);

    if (!isGitObjectId(head) || !isGitObjectId(base)) {
      return result("state-unreadable");
    }

    const cwd = path.resolve(session, opened.data.path);

    if (await hasCleanupCheckpoint(fold, deps, cwd, head)) {
      cleanup = "checkpoint";
    }

    if (!derived.plan) {
      return result("state-unreadable");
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

      if (cleanup !== "checkpoint") {
        return result(
          "cleanup-pending",
          await resumeLanes(session, fold, deps, cwd, head)
        );
      }

      // A verifier that is out runs beside the review, so only a missing one comes first.
      if (
        !currentRuntimeVerification(fold, opened.seq) &&
        !verifierOut(fold, opened.seq)
      ) {
        return result("verification-pending");
      }

      // A level that staffs no code round owes none, so the delivery gates name the next step.
      if (codeReviewOwed(fold, ctx.phases["code-review"])) {
        return result("review-pending");
      }

      const block = await deliveryReadiness(ctx, fold, cwd, opened.seq);

      return block ? routed(block) : deliverable(fold, derived.plan);
    }

    if (review.held) {
      return reviewResult(review.held);
    }

    // After the findings are adjudicated, the delivery predicate names the first gate that `worktree deliver` would refuse. Only a `review` route depends on the round state.
    const block = await deliveryReadiness(ctx, fold, cwd, opened.seq);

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
