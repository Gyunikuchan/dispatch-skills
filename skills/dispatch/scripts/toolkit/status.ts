import fs from "node:fs";
import path from "node:path";

import type { PhasePolicy } from "../lib/config-types.ts";
import { inheritsModelEffort } from "../lib/platform-registry.ts";
import type { Manifest } from "../lib/session.ts";
import { ToolError } from "../lib/tool-error.ts";
import { artifactKind, readSpec } from "./artifacts.ts";
import { normalizeBindPath } from "./bind-path.ts";
import { pendingRejectionWarnings } from "./confirmations.ts";
import { storedPath } from "./contained-path.ts";
import type { StoredPath } from "./contained-path.ts";
import { deliveryReadiness, followUpEmpty } from "./delivery-gates.ts";
import type { DeliveryBlock } from "./delivery-gates.ts";
import { lintLine } from "./domain/document-lint.ts";
import type { LintDefect } from "./domain/document-lint.ts";
import { isGitObjectId } from "./domain/ids.ts";
import { specApproval, splitSpecStatus } from "./domain/spec.ts";
import type {
  CriterionStatus,
  ParsedPlan,
  RecoverySelection,
} from "./domain/types.ts";
import {
  currentTree,
  criterionStatuses,
  isProved,
  skipsCheckEvidence,
} from "./evidence.ts";
import type { CurrentTree } from "./evidence.ts";
import {
  codeReviewOwed,
  confirmGate,
  gate,
  planGate,
  recordedLevel,
} from "./gates.ts";
import { headCommit, isClean, treeOf, unmergedPaths } from "./git.ts";
import type {
  ActionRef,
  CliDeps,
  HandlerContext,
  SessionScope,
} from "./handler.ts";
import { diagnosticsOn, phasesOf } from "./host-config.ts";
import { designGates, incrementBoard } from "./increments.ts";
import type { IncrementState } from "./increments.ts";
import { preservedInspections } from "./inspection-sync.ts";
import {
  baseMoves,
  completionRecorded,
  currentBase,
  integrationCheckout,
  integrationClosed,
  integrationRecord,
  landedDelivery,
  openFollowUp,
  pendingIntegration,
  pendingMove,
  pendingSync,
  unlandedWrite,
} from "./integration-state.ts";
import { checkoutLag } from "./integration.ts";
import { currentSnapshot, foldLedger } from "./ledger.ts";
import { owedLite, owedLiteRound } from "./lite-debt.ts";
import type { OwedRound } from "./lite-debt.ts";
import { present } from "./narrow.ts";
import { clipBytes } from "./output.ts";
import { boundPlan, checks } from "./plan-view.ts";
import type { Check } from "./plan-view.ts";
import { proofWarnings } from "./proof-view.ts";
import {
  binding,
  bindPaths,
  latest,
  openEscalations,
  rowsOf,
} from "./records.ts";
import type { BoundPaths, Fold, LedgerRecord } from "./records.ts";
import { openRepositoryReports } from "./repository-reports.ts";
import { admission } from "./review-admission.ts";
import type { ReviewBudget } from "./review-admission.ts";
import {
  artifactReviewStep,
  EVIDENCE_MAX_CHARS,
  integrationReviewStep,
  openArtifactReview,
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

type PlanRead = ReturnType<typeof boundPlan>;

const unavailable = (reason: string): Unavailable => ({
  state: "unavailable",
  reason,
});

/** A launch path that leaves the session hides every task's state. */
const writerSection = async (
  session: string,
  deps: CliDeps,
  fold: Fold,
  read: PlanRead
): Promise<WriterStatus[] | Unavailable> => {
  const worktrees = new Map<string, Extract<StoredPath, { ok: true }>>();

  for (const { data } of rowsOf(fold, "writer", "launched")) {
    const stored = storedPath(session, data.path);

    if (!stored.ok) {
      return unavailable(stored.reason);
    }

    worktrees.set(data.path, stored);
  }

  if (read.state !== "ok") {
    return unavailable(read.reason);
  }

  const observations = new Map<
    string,
    { exists: boolean; dirty: boolean; head: string }
  >();

  for (const [relative, { file, real }] of worktrees) {
    observations.set(
      relative,
      real === null
        ? { exists: false, dirty: false, head: "" }
        : {
            exists: true,
            // oxlint-disable-next-line eslint/no-await-in-loop -- one Git process at a time.
            dirty: !(await isClean(deps, file)),
            // oxlint-disable-next-line eslint/no-await-in-loop -- one Git process at a time.
            head: await headCommit(deps, file),
          }
    );
  }

  return writerStates(
    fold,
    read.plan.tasks.map((task) => task.id),
    (relative, task, launch) => ({
      ...present(observations.get(relative), "the observed writer worktree"),
      reported: fs.existsSync(writerReportFile(session, task, launch)),
    })
  );
};

const integrationSection = async (
  session: string,
  deps: CliDeps,
  fold: Fold
): Promise<IntegrationView | Unavailable | null> => {
  const opened = integrationRecord(fold);

  if (!opened) {
    return null;
  }

  const stored = storedPath(session, opened.data.path);

  if (!stored.ok) {
    return unavailable(stored.reason);
  }

  const exists = stored.real !== null;
  const head = exists ? await headCommit(deps, stored.file) : null;
  const pending = pendingIntegration(fold);

  const conflict = pending
    ? rowsOf(fold, "integrate", "conflict").findLast(
        (record) => record.seq > pending.seq
      )
    : undefined;

  const source = landedDelivery(fold)?.record.data.source ?? null;

  return {
    source,
    path: opened.data.path,
    branch: opened.data.branch,
    head,
    state: exists ? "present" : "missing",
    pendingConflict: conflict?.data ?? null,
    undelivered: head !== null && head !== (source ?? currentBase(fold)),
    closed: integrationClosed(fold),
  };
};

/** Null when Git cannot read the tree of `cwd`. */
const observedCriteria = async (
  session: string,
  deps: CliDeps,
  fold: Fold,
  all: readonly Check[],
  cwd: string
): Promise<CriterionStatus[] | null> => {
  let tree: CurrentTree;

  try {
    tree = await currentTree(deps, session, cwd);
  } catch {
    return null;
  }

  return criterionStatuses(
    fold,
    all,
    tree,
    await preservedInspections(deps, cwd, fold, all, tree)
  );
};

const criteriaSection = async (
  session: string,
  deps: CliDeps,
  fold: Fold,
  read: PlanRead,
  integration: IntegrationView | Unavailable | null
) => {
  const unreadable =
    integration !== null && "reason" in integration ? integration : undefined;

  if (unreadable || read.state !== "ok") {
    return {
      criteria:
        unreadable ?? unavailable(read.state === "ok" ? "" : read.reason),
      criterionStatuses: [],
    };
  }

  const all = checks(read.plan);
  const cwd = integrationCheckout(session, fold);

  const rows =
    cwd === null ? null : await observedCriteria(session, deps, fold, all, cwd);

  return {
    criteria: (rows?.filter((row) => !isProved(row)) ?? all).map(
      ({ criterion }) => criterion
    ),
    criterionStatuses: rows ?? [],
  };
};

const worktreeSections = async (
  session: string,
  repositoryRoot: string,
  deps: CliDeps,
  fold: Fold
) => {
  if (!integrationRecord(fold) && rowsOf(fold, "writer").length === 0) {
    return {};
  }

  const read = boundPlan(fold, repositoryRoot);
  const writers = await writerSection(session, deps, fold, read);
  const integration = await integrationSection(session, deps, fold);

  return {
    writers,
    integration,
    ...(await criteriaSection(session, deps, fold, read, integration)),
  };
};

// SECTION: Late fixes
const LATE_FIX_DECISION = "re-check or record late-fix:<commit> unaffected";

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

const compactLateFixes = (fold: Fold) => {
  const { counts, fixes } = lateFixView(fold);

  return fixes.length > 0 ? { lateFixes: counts } : {};
};

const statusReport = async (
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

  const sections = await worktreeSections(session, repositoryRoot, deps, fold);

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
    gate: gate(fold, current, policy),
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
    ...sections,
  };
};

// SECTION: resume guide
export const RESUME_GUIDES = {
  design: "references/verbs/design.md",
  build: "references/verbs/implement.md",
  finish: "references/verbs/implement-finish.md",
  followUp: "references/follow-up.md",
} as const;

/** A review reason names the finish guide, because its caller states a plan review; a blocker's `evidence` or `action` comes first, so it names no guide. */
export const RESUME_ROUTES = {
  // pre-integration
  "spec-missing": { next: "continue", guide: "build" },
  "spec-unconfirmed": { next: "continue", guide: "build" },
  "plan-pending": { next: "continue", action: "plan", guide: "build" },
  "fix-review-lite-pending": {
    next: "continue",
    action: "brief fix-review-lite",
    guide: "finish",
  },
  "approval-pending": { next: "inspect", action: "approval", guide: "build" },
  "baseline-pending": { next: "continue", action: "check run", guide: "build" },
  // open integration, no review round (task reasons append " <task>")
  "integration-conflict": {
    next: "inspect",
    action: "worktree continue",
    guide: "build",
  },
  "integration-abandoned": {
    next: "inspect",
    action: "worktree create",
    guide: "build",
  },
  "candidate-ready": {
    next: "continue",
    action: "worktree land",
    guide: "build",
  },
  "worktree-missing": {
    next: "continue",
    action: "worktree create",
    guide: "build",
  },
  "writer-open": { next: "inspect", action: "writer", guide: "build" },
  "task-ready": { next: "continue", action: "worktree create", guide: "build" },
  "checks-pending": { next: "continue", action: "check run", guide: "finish" },
  "inspection-pending": {
    next: "continue",
    action: "ledger append",
    guide: "finish",
  },
  "manual-complete-pending": {
    next: "inspect",
    action: "user manual-complete",
    guide: "finish",
  },
  "story-required": {
    next: "continue",
    action: "report render",
    guide: "finish",
  },
  "verification-pending": {
    next: "continue",
    action: "brief verifier",
    guide: "finish",
  },
  "review-pending": { next: "review", action: "review run", guide: "finish" },
  // integration ended
  "sync-conflict": {
    next: "inspect",
    action: "worktree deliver",
    guide: "finish",
  },
  "sync-review-pending": {
    next: "continue",
    action: "brief fix-review-lite",
    guide: "finish",
  },
  "delivery-pending": {
    next: "continue",
    action: "worktree deliver",
    guide: "finish",
  },
  delivered: { next: "continue", action: "report complete", guide: "finish" },
  complete: { next: "done", guide: "finish" },
  closed: { next: "inspect", action: "worktree cleanup", guide: "finish" },
  // follow-up of a delivered session
  "move-pending": { next: "continue", guide: "followUp" },
  "follow-up-empty": {
    next: "continue",
    action: "worktree commit",
    guide: "followUp",
  },
  // design session
  "spec-confirm-pending": {
    next: "inspect",
    action: "confirm",
    guide: "build",
  },
  "design-approval-pending": {
    next: "inspect",
    action: "approval",
    guide: "design",
  },
  "increment-missing": {
    next: "continue",
    action: "session seed-increment",
    guide: "design",
  },
  "increment-ready": {
    next: "continue",
    action: "session seed-increment",
    guide: "design",
  },
  "increment-active": {
    next: "inspect",
    action: "session seed-increment",
    guide: "design",
  },
  "increment-blocked": {
    next: "inspect",
    action: "increment",
    guide: "design",
  },
  "final-integration-pending": {
    next: "continue",
    action: "ledger append",
    guide: "design",
  },
  "design-complete": { next: "done", guide: "design" },
  "state-unreadable": { next: "inspect", action: "status show", guide: null },
  "gate-blocked": { next: "inspect", action: "status show", guide: null },
  "delivery-blocked": { next: "inspect", action: "status show", guide: null },
  "native-pending": { next: "inspect", action: "review run", guide: "finish" },
  "findings-pending": {
    next: "adjudicate",
    action: "adjudicate",
    guide: "finish",
  },
  "review-settled": { next: "continue", action: "re-check", guide: "finish" },
  "round-pending": { next: "review", action: "review run", guide: "finish" },
  "target-moved": { next: "review", action: "review run", guide: "finish" },
  "review-required": { next: "review", action: "review run", guide: "finish" },
} as const satisfies Record<
  string,
  {
    next: ResumeView["next"];
    action?: ActionRef;
    guide: keyof typeof RESUME_GUIDES | null;
  }
>;

type ResumeReason = keyof typeof RESUME_ROUTES;

const resumeGuide = (
  reason: ResumeReason,
  { increment }: Pick<Manifest, "increment">,
  fold: Fold | undefined,
  planReview: boolean
) => {
  const { guide: own } = RESUME_ROUTES[reason];
  let guide: string | undefined;

  if (own !== null) {
    const bound = fold && binding(fold);

    const designRun =
      increment === undefined &&
      bound?.design !== undefined &&
      bound.plan === undefined;

    // The finish guide starts a full verification and review, which a follow-up does not owe.
    const step =
      own === "finish" && fold && openFollowUp(fold) ? "followUp" : own;

    const phase = planReview ? "build" : step;
    guide = RESUME_GUIDES[designRun ? "design" : phase];
  }

  return guide;
};

interface ResumeView {
  next: "inspect" | "adjudicate" | "continue" | "review" | "done";
  reason: ResumeReason;
  action?: string;
  guide?: string;
  evidence?: string;
  round?: string;
  governing: BoundPaths | { objective: string };
  owedLite?: OwedRound;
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
  action?: ActionRef;
  evidence?: string;
  round?: string;
  increments: IncrementEntry[];
}

const designBlock = (reason: ResumeReason, evidence?: string): DesignView => ({
  reason,
  ...(evidence !== undefined && { evidence }),
  increments: [],
});

const DEFECTS_LISTED = 3;

const defectEvidence = (defects: readonly LintDefect[]) => {
  const listed = defects.slice(0, DEFECTS_LISTED).map(lintLine);

  const more = defects.length - listed.length;

  return `${listed.join("; ")}${more > 0 ? `; ${more} more` : ""}`.slice(
    0,
    EVIDENCE_MAX_CHARS
  );
};

/** A host that does not inherit the parent's model and effort needs the flag for the brief. */
const SEED_COMMAND = (id: string, host: string | undefined) =>
  `session seed-increment --design-session <session> --increment ${id} --host <platform> --brief${
    host === undefined || inheritsModelEffort(host)
      ? ""
      : " --parent-model-effort <text>"
  }`;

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

const designResume = (ctx: SessionScope, fold: Fold): DesignView => {
  const { manifest } = ctx;

  const { hashes, parsed, confirmed, approved } = designGates(
    fold,
    manifest.repositoryRoot,
    phasesOf(ctx.config)["plan-review"]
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

const completedDesign = async (
  { config, deps, manifest }: SessionScope,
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

  return diagnosticsOn(config)
    ? { ...view, action: "diagnostics render" }
    : view;
};

const taskPhaseReason = (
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

  if (
    conflictTask !== undefined &&
    plan.tasks.some((task) => task.id === conflictTask)
  ) {
    return { reason: "integration-conflict", task: conflictTask };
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

/** A plan that does not read owes a run, so that `check run` reports why. */
export const baselineIncomplete = async (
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

const folderSpecs = (session: string) =>
  entriesOrEmpty(session)
    .filter((entry) => entry.isFile() && artifactKind(entry.name) === "spec")
    .map(({ name }) => name);

const confirmedSpec = (session: string, specs: readonly string[], fold: Fold) =>
  specs.find(
    (name) => confirmGate(fold, readSpec(session, name)?.hash).allowed
  );

const OBJECTIVE_MAX_BYTES = 300;

/** The documents that rule the run, as repository-relative paths; the objective stands in while no spec can be named. */
const governingDocuments = (
  { session, manifest }: SessionScope,
  fold: Fold | undefined
): ResumeView["governing"] => {
  const bound = fold && binding(fold);

  if (bound) {
    return bindPaths(bound);
  }

  try {
    const specs = folderSpecs(session);

    const name =
      (fold && confirmedSpec(session, specs, fold)) ??
      (specs.length === 1 ? specs[0] : undefined);

    if (name !== undefined) {
      const spec = normalizeBindPath(
        path.resolve(session, name),
        manifest.repositoryRoot,
        process.platform
      );

      if ("path" in spec) {
        return { spec: spec.path };
      }
    }
  } catch {
    // NOTE: the error path of `resumeStatus` calls this too, so a folder fault must not escape.
  }

  // NOTE: the manifest gate does not check `objective`, so a manifest without one must still resume.
  return {
    objective: clipBytes(manifest.objective ?? "", OBJECTIVE_MAX_BYTES),
  };
};

/** A session with no bound plan or design has no bound spec, so its own files and records tell its state; a confirmed spec can lie outside the folder. */
const unplannedReason = (
  { session, manifest }: SessionScope,
  fold: Fold
): ResumeReason => {
  if (manifest.increment !== undefined) {
    return "plan-pending";
  }

  const specs = folderSpecs(session);

  if (specs.length === 0) {
    return latest(fold, "confirm") ? "plan-pending" : "spec-missing";
  }

  return confirmedSpec(session, specs, fold) === undefined
    ? "spec-unconfirmed"
    : "plan-pending";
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
      action?: ActionRef;
      recoverySelection?: RecoverySelection | undefined;
      planReview?: boolean;
    } = {}
  ) => {
    const route = RESUME_ROUTES[reason];

    const {
      task,
      recoverySelection,
      planReview = false,
      action: override,
      ...fields
    } = options;

    const guide = resumeGuide(reason, manifest, postFold, planReview);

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
        ...(guide !== undefined && { guide }),
        ...fields,
        ...(postFold && compactLateFixes(postFold)),
        governing: governingDocuments(ctx, postFold),
      },
      ...(recoverySelection !== undefined && { recoverySelection }),
      ...(postFold && { postFold }),
    };
  };

  const reviewResult = (
    {
      reason,
      ...rest
    }: ReviewStep | NonNullable<ReturnType<typeof openArtifactReview>>,
    planReview = false
  ) => result(reason, { ...rest, planReview });

  const planPhase = async (fold: Fold, cwd: string | null) => {
    const review = openArtifactReview(ctx, fold, "plan");

    if (review) {
      return reviewResult(review, true);
    }

    if (!planGate(ctx, fold).allowed) {
      return result("approval-pending");
    }

    return (await baselineIncomplete(ctx, fold, cwd))
      ? result("baseline-pending")
      : null;
  };

  const routed = (block: DeliveryBlock) =>
    block.route === "review"
      ? result("delivery-blocked", {
          evidence: `${block.reason}: ${block.message}`,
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

        return result(unplannedReason(ctx, fold));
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

    const move = pendingMove(fold);

    if (move) {
      return result("move-pending", { action: `worktree ${move.data.action}` });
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
      return result(completionRecorded(fold) ? "complete" : "delivered");
    }

    const write = unlandedWrite(fold);
    const moved = baseMoves(fold).length > 0;

    // A write that an earlier base produced is stale after a sync; its checks and review come first.
    if (write && !(moved && write.data.from !== currentBase(fold))) {
      return result("delivery-pending");
    }

    if (followUpEmpty(fold)) {
      return result("follow-up-empty");
    }

    const read = boundPlan(fold, manifest.repositoryRoot);
    const writers = await writerSection(session, deps, fold, read);
    const integration = await integrationSection(session, deps, fold);

    if (
      read.state !== "ok" ||
      !Array.isArray(writers) ||
      !integration ||
      !("head" in integration) ||
      integration.state !== "present"
    ) {
      return result("state-unreadable");
    }

    const { plan } = read;
    const { head } = integration;
    const base = currentBase(fold);
    const cwd = integrationCheckout(session, fold);

    if (cwd === null || !isGitObjectId(head) || !isGitObjectId(base)) {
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
      synced: moved,
    });

    if (review === null) {
      if (!planGate(ctx, fold).allowed) {
        return result("gate-blocked", { evidence: "approval" });
      }

      const taskOutcome = taskPhaseReason(plan, writers, integration);

      if (taskOutcome === "state-unreadable") {
        return result("state-unreadable");
      }

      if (taskOutcome) {
        const { reason, ...named } = taskOutcome;

        return result(reason, named);
      }

      const all = checks(plan);

      const rows =
        (await observedCriteria(session, deps, fold, all, cwd)) ?? [];

      // A waived command no longer holds the run: only a missing automated row does.
      const automated = new Set(
        all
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
      if (codeReviewOwed(fold, phasesOf(ctx.config)["code-review"])) {
        return result("review-pending");
      }
    }

    if (review?.held) {
      return reviewResult(review.held);
    }

    // After the findings are adjudicated, the delivery predicate names the first gate that `worktree deliver` would refuse. Only a `review` route depends on the round state.
    const block = await deliveryReadiness(ctx, fold, cwd);

    if (!block) {
      return result("delivery-pending");
    }

    return block.route === "review" && review?.next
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
      ok: true as const,
      ...result,
      summary: [result.value.reason, result.value.action]
        .filter(Boolean)
        .join("; "),
    };
  }

  const fold = foldLedger(session);

  const value = await statusReport(
    session,
    manifest.repositoryRoot,
    deps,
    phasesOf(ctx.config)["plan-review"],
    fold
  );

  return {
    ok: true as const,
    value,
    summary: `level ${value.level ?? "unset"}`,
    postFold: fold,
  };
};
