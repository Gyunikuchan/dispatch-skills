import fs from "node:fs";
import path from "node:path";

import { errorMessage, nodeErrorCode, within } from "../lib/fs-ext.ts";
import { isRecord } from "../lib/json.ts";
import type { PhasePolicy } from "../policy/roster.ts";
import { INHERITS_MODEL_EFFORT } from "./brief-orchestrator.ts";
import { hasCleanupCheckpoint } from "./cleanup-checkpoint.ts";
import {
  applicableReviewIds,
  boundRejections,
  loadRejections,
  pendingRejectionWarnings,
} from "./confirmations.ts";
import { containedSessionPath } from "./contained-path.ts";
import { deliveryReadiness } from "./delivery-gates.ts";
import type { DeliveryBlock } from "./delivery-gates.ts";
import { diagnosticsOn } from "./diagnostics-capture.ts";
import { incompatibleIncrements, parseDesign } from "./domain/design.ts";
import {
  ceilingIdPrefix,
  INTEGRATION_REVIEW as REVIEW,
  isGitObjectId,
  isSlotLabel,
} from "./domain/ids.ts";
import { safeRelativePath, toPosixPath } from "./domain/relative-path.ts";
import {
  currentSeverity,
  findingRulings,
  reviewRulings,
} from "./domain/severity.ts";
import { specApproval, specStatusLine } from "./domain/spec.ts";
import type {
  LintDefect,
  ParsedPlan,
  RecoverySelection,
} from "./domain/types.ts";
import {
  cleanupBinding,
  latestCleanup,
  criterionStatuses,
  eligibility,
  skipsCheckEvidence,
  strictEvidence,
} from "./evidence.ts";
import type { CriterionStatus } from "./evidence.ts";
import { parsePinsFlag } from "./fanout.ts";
import {
  parseAttemptId,
  readFanoutState,
  REPLIES_DIR,
  replyName,
} from "./fanout/state.ts";
import {
  admission,
  contentReports,
  closingNotesFor,
  rerunNotesFor,
  coversReport,
} from "./findings.ts";
import type { ReviewBudget } from "./findings.ts";
import { owedLite, owedLiteRound } from "./fix-review-lite.ts";
import type { OwedRound } from "./fix-review-lite.ts";
import { gitOk, headTree, testedTree } from "./git.ts";
import type { CliDeps, HandlerContext, SessionScope } from "./handler.ts";
import { incrementStates, latestIncrement } from "./increments.ts";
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
  taskIntegrated,
  unlandedWrite,
} from "./integration-state.ts";
import {
  approvalChain,
  bindPaths,
  confirmGate,
  currentHashes,
  currentSnapshot,
  codeReviewOwed,
  designApprovalCurrent,
  foldLedger,
  gate,
  levelGate,
  selectedLevel,
} from "./ledger.ts";
import { present, textValue } from "./narrow.ts";
import { ToolError } from "./output.ts";
import { boundPlan, boundPlanPath, checks, taskCriteria } from "./plan-view.ts";
import {
  completionNote,
  focusRefusal,
  pendingBriefWarnings,
  proofView,
} from "./proof-view.ts";
import { isPhase, latest, openEscalations } from "./records.ts";
import type { Fold, LedgerRecord } from "./records.ts";
import { captureReviewTarget } from "./review-capture.ts";
import {
  entriesOrEmpty,
  isFinalizedFindings,
  isFindingsFile,
  isRecoveryRound,
  isWholeTargetRound,
  listRounds,
  readRound,
  isSlotOutcome,
  recoveryTargetHash,
  reviewDirectory,
  reviewRoot,
  reviewRoundDirectory,
  reviewRoundFile,
  reviewFindingsFile,
  reviewGenerationDirectory,
  reviewPointer,
  roundMoved,
  reviewRulingSnapshot,
  reviewRoundEntries,
} from "./review-state.ts";
import type { Round } from "./review-state.ts";
import { writerStates } from "./writers.ts";

interface Unavailable {
  state: string;
  reason: string;
}

interface IntegrationView {
  source: unknown;
  to: null;
  path: unknown;
  branch: unknown;
  head: string | null;
  state: string;
  pendingConflict: unknown;
  undelivered: boolean;
  closed: boolean;
}

interface StatusSections {
  writers: ReturnType<typeof writerStates> | Unavailable;
  integration: IntegrationView | Unavailable | null;
  criteria: string[] | Unavailable;
  criterionStatuses: CriterionStatus[];
}

type StoredPathCheck =
  | { ok: true; cwd: string; exists: boolean }
  | { ok: false; reason: string };

const isContainedInside = (
  base: string,
  target: string,
  allowSelf: boolean
) => {
  if (path.relative(base, target) === "") {
    return allowSelf;
  }

  return within(base, target);
};

const escapedPath = (relative: string): StoredPathCheck => ({
  ok: false,
  reason: `Stored path escapes session: ${relative}`,
});

const unreadablePath = (label: string, error: unknown): StoredPathCheck => ({
  ok: false,
  reason: `${label}: ${errorMessage(error)}`,
});

// Check lexical bounds and realpath containment before any Git call; ENOENT means absent, not an escape, unless a symlink exists.
const inspectStoredPath = (
  session: string,
  relative: string
): StoredPathCheck => {
  if (
    !safeRelativePath(relative) ||
    relative !== path.posix.normalize(relative)
  ) {
    return escapedPath(relative);
  }

  const resolvedSession = path.resolve(session);
  const resolved = path.resolve(resolvedSession, relative);

  if (!isContainedInside(resolvedSession, resolved, false)) {
    return escapedPath(relative);
  }

  let realSession: string;

  try {
    realSession = fs.realpathSync(resolvedSession);
  } catch (error) {
    return unreadablePath(`Session path unreadable for ${relative}`, error);
  }

  try {
    const realTarget = fs.realpathSync(resolved);

    if (!isContainedInside(realSession, realTarget, false)) {
      return escapedPath(relative);
    }

    return { ok: true, cwd: resolved, exists: true };
  } catch (error) {
    if (nodeErrorCode(error) !== "ENOENT") {
      return unreadablePath(`Stored path unreadable (${relative})`, error);
    }
  }

  // A broken symlink fails realpath with ENOENT while lstat still sees the link entry.
  for (
    let probe = resolved;
    probe !== resolvedSession &&
    isContainedInside(resolvedSession, probe, false);
    probe = path.dirname(probe)
  ) {
    if (probe !== resolved) {
      try {
        const realAncestor = fs.realpathSync(probe);

        if (!isContainedInside(realSession, realAncestor, true)) {
          return escapedPath(relative);
        }

        break;
      } catch (error) {
        if (nodeErrorCode(error) !== "ENOENT") {
          return unreadablePath(`Stored path unreadable (${relative})`, error);
        }
      }
    }

    try {
      fs.lstatSync(probe);

      return {
        ok: false,
        reason: `Stored path is a broken symlink: ${relative}`,
      };
    } catch (error) {
      if (nodeErrorCode(error) !== "ENOENT") {
        return unreadablePath(`Stored path unreadable (${relative})`, error);
      }
    }
  }

  return { ok: true, cwd: resolved, exists: false };
};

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

  const checkedWriters = new Map<string, StoredPathCheck>();
  let rejectedWriterReason: string | undefined;

  for (const record of fold.records) {
    if (record.kind !== "writer" || record.data.phase !== "launched") {
      continue;
    }

    const relative = textValue(record.data["path"]);

    if (checkedWriters.has(relative)) {
      continue;
    }

    const checked = inspectStoredPath(session, relative);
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

      const { cwd, exists } = checked;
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
      (relative) =>
        present(observations.get(relative), "the observed writer worktree")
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
    const checkedIntegration = inspectStoredPath(
      session,
      textValue(opened.data["path"])
    );

    if (checkedIntegration.ok) {
      const { cwd, exists } = checkedIntegration;

      const head = exists
        ? await gitOk(deps, cwd, ["rev-parse", "HEAD"])
        : null;

      const pending = pendingIntegration(fold);

      const conflict = pending
        ? (fold.records.findLast(
            (record) =>
              isPhase(record, "integrate", "conflict") &&
              record.seq > pending.seq
          )?.data ?? null)
        : null;

      const delivered = landedDelivery(fold)?.record;

      integration = {
        source: delivered?.data["source"] ?? null,
        to: null,
        path: opened.data["path"],
        branch: opened.data["branch"],
        head,
        state: exists ? "present" : "missing",
        pendingConflict: conflict,
        undelivered:
          head !== null &&
          head !== (delivered?.data["source"] ?? currentBase(fold)),
        closed: integrationClosed(fold),
      };

      if (exists && plan) {
        loadCriteria = async () => {
          let tree;

          try {
            tree = {
              headTree: await headTree(deps, cwd),
              testedTree: await testedTree(deps, session, cwd),
            };
          } catch {
            return {
              criteria: checks(plan).map((c) => c.criterion),
              criterionStatuses: [],
            };
          }

          const cleanup = cleanupBinding(fold);
          const all = checks(plan);

          const evidenceStatuses = criterionStatuses(
            fold,
            all,
            tree,
            cleanup,
            await preservedInspections(deps, cwd, fold, all, tree)
          );

          const kept = eligibility(
            fold,
            all.filter(
              (check) => cleanup?.removed.includes(check.criterion) !== true
            ),
            tree
          );

          // The eligibility rows never read `inspected`, so an inspected criterion takes its status row.
          const criteria = all
            .map(
              (check) =>
                evidenceStatuses.find(
                  (row) =>
                    row.criterion === check.criterion &&
                    (row.state === "inspected" ||
                      cleanup?.removed.includes(check.criterion) === true)
                ) ??
                present(
                  kept.find((row) => row.criterion === check.criterion),
                  "the criterion eligibility"
                )
            )
            .filter(
              (row) => row.state !== "verified" && row.state !== "inspected"
            )
            .map((row) => row.criterion);

          return { criteria, criterionStatuses: evidenceStatuses };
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

/** Counts of fix commits after the current proof and of unaddressed ones; the list stays out of the compact view. */
const lateFixView = (fold: Fold, opening: number) => {
  const { fixes } = lateFixes(fold);
  const proof = currentRuntimeVerification(fold, opening);
  const unaddressed = fixes.filter((fix) => fix.state === "unaddressed").length;

  return {
    counts: {
      afterProof: proof
        ? fixes.filter((fix) => fix.seq > proof.seq).length
        : null,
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
  const level = textValue(selectedLevel(fold));
  const bound = bindPaths(latest(fold, "bind")?.data ?? {});
  const { hashes: current, bytes } = currentSnapshot(repositoryRoot, bound);
  const opening = integrationRecord(fold);
  const late = opening && lateFixView(fold, opening.seq);

  // Advisory and recomputed from the latest ledger by the launch admission policy; it opens and grants nothing.
  const root = reviewRoot(session);
  const reviews: Record<string, ReviewBudget> = {};

  const openRepositoryChanges: {
    review: string;
    round: number;
    reportSeq: number;
    repositoryChanges?: unknown;
    repositoryCheck?: unknown;
    rerunPending?: true;
  }[] = [];

  const names = entriesOrEmpty(root).flatMap((entry) =>
    entry.isDirectory() ? [entry.name] : []
  );

  for (const review of names.toSorted()) {
    const { budget, rounds } = admission(session, fold, review, 0);

    if (rounds) {
      reviews[review] = budget;
    }

    const reviewDir = path.join(root, review);

    // A corrupt round.json opens no rerun; other read errors surface.
    const readRoundMeta = (round: number) => {
      try {
        return readRound(reviewRoundDirectory(reviewDir, round)) ?? undefined;
      } catch (error) {
        if (error instanceof ToolError && error.reason === "review-corrupt") {
          // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the parsed and corrupt branches.
          return undefined;
        }

        throw error;
      }
    };

    for (const { number: round } of listRounds(reviewDir)) {
      // Every content report carries its own identity; covered reports drop
      // out before the merge, so one map accumulates every unacknowledged
      // attempt and generation together with the finalized findings report.
      const contents = contentReports(session, review, round);

      if (!contents.length) {
        continue;
      }

      const covered = (seq: number) =>
        closingNotesFor(fold, review, round).some((note) =>
          coversReport(note, seq)
        );

      const satisfiedFor = (seq: number) => {
        if (
          !rerunNotesFor(fold, review, round).some(
            (note) => note.reportSeq === seq
          )
        ) {
          return false;
        }

        if (
          !fs.existsSync(
            reviewFindingsFile(reviewRoundDirectory(reviewDir, round + 1))
          )
        ) {
          return false;
        }

        const opened = readRoundMeta(round + 1);

        const required = readRoundMeta(round)
          ?.roster.filter((slot) => !slot.reserve)
          .map((slot) => slot.slot);

        return (
          opened !== undefined &&
          required !== undefined &&
          isWholeTargetRound(opened) &&
          opened.startSeq >=
            Math.max(
              ...rerunNotesFor(fold, review, round)
                .filter((note) => note.reportSeq === seq)
                .map((note) => note.seq)
            ) &&
          required.every((target) =>
            opened.roster.some((slot) => !slot.reserve && slot.slot === target)
          )
        );
      };

      const uncovered = contents.filter(
        (report) => !covered(report.seq) && !satisfiedFor(report.seq)
      );

      if (!uncovered.length) {
        continue;
      }

      const pathsByCwd = new Map<string, Set<string>>();

      for (const report of uncovered) {
        if (!Array.isArray(report.repositoryChanges)) {
          continue;
        }

        // SAFETY: the Array.isArray guard above narrows repositoryChanges to an array; the assertion only names the element fields validated below.
        for (const change of report.repositoryChanges as {
          cwd?: unknown;
          paths?: unknown;
        }[]) {
          if (
            typeof change?.cwd !== "string" ||
            !Array.isArray(change?.paths)
          ) {
            continue;
          }

          const paths = pathsByCwd.get(change.cwd) ?? new Set<string>();

          for (const file of change.paths) {
            if (typeof file === "string") {
              paths.add(file);
            }
          }

          pathsByCwd.set(change.cwd, paths);
        }
      }

      const check = uncovered.findLast(
        (report) => report.repositoryCheck
      )?.repositoryCheck;

      const reportSeq = Math.max(...uncovered.map((report) => report.seq));

      // A rerun decision binds only its covered report, and only while round
      // r+1 is unfinalized: past that window the report stays open for a
      // repository-changes note, with no lingering rerunPending.
      const nextOpen = !fs.existsSync(
        reviewFindingsFile(reviewRoundDirectory(reviewDir, round + 1))
      );

      const covering =
        nextOpen &&
        rerunNotesFor(fold, review, round).some(
          (note) => note.reportSeq === reportSeq
        );

      const rerunPending = covering ? { rerunPending: true as const } : {};
      openRepositoryChanges.push({
        review,
        round,
        reportSeq,
        ...(pathsByCwd.size && {
          repositoryChanges: [...pathsByCwd].map(([cwd, paths]) => ({
            cwd,
            paths: [...paths].toSorted(),
          })),
        }),
        ...(Boolean(check) && { repositoryCheck: check }),
        ...rerunPending,
      });
    }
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
  const specPath = bound["spec"];

  const warnings = [
    lite.warning,
    typeof specPath === "string" &&
      confirm?.quote !== undefined &&
      confirm.data["spec"] === current.spec &&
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
    ...(openRepositoryChanges.length && { openRepositoryChanges }),
    testCleanup: cleanup
      ? {
          from: cleanup.data["from"],
          trees: cleanup.data["trees"],
          removed: cleanup.data["removed"],
          deleted: cleanup.data["deleted"],
          merged: cleanup.data["merged"],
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
  "task-check-pending": { next: "inspect", action: "check run --task" },
  "candidate-ready": { next: "continue", action: "worktree land" },
  "worktree-missing": { next: "continue", action: "worktree create" },
  "writer-open": { next: "inspect", action: "writer" },
  "task-ready": { next: "continue", action: "worktree create" },
  "checks-pending": { next: "continue", action: "check run" },
  "inspection-pending": { next: "continue", action: "ledger append" },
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
  "arguments-unavailable": { next: "inspect", action: "arguments" },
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
  cleanup?: "checkpoint" | "unbound";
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

const EVIDENCE_MAX_CHARS = 300;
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
        reason: textValue(latestIncrement(fold, id)?.data["reason"]),
      }),
    },
  ];
};

/** Reason and per-increment entries of a design session that no plan binds. */
const designResume = (
  ctx: SessionScope,
  fold: Fold,
  bind: LedgerRecord
): DesignView => {
  const { manifest } = ctx;
  const { repositoryRoot } = manifest;
  const { hashes, bytes } = currentSnapshot(repositoryRoot, bind);

  const parsed =
    typeof bytes.design === "string" ? parseDesign(bytes.design) : null;

  if (parsed === null) {
    return designBlock("state-unreadable", "the bound design is unreadable");
  }

  if (!parsed.ok) {
    return designBlock("state-unreadable", defectEvidence(parsed.defects));
  }

  if (!confirmGate(fold, hashes.spec).allowed) {
    return designBlock("spec-confirm-pending");
  }

  if (
    !designApprovalCurrent(
      fold,
      hashes.spec,
      hashes.design,
      ctx.phases["plan-review"]
    )
  ) {
    return designReview(ctx, fold, hashes.design);
  }

  const { design } = parsed;
  const states = incrementStates(design, fold, repositoryRoot);
  const ids = design.increments.map((row) => row.id);

  const inState = (...wanted: IncrementState[]) =>
    ids.filter((id) => wanted.includes(states.get(id) ?? "waiting"));

  const active = inState("seeded", "launched");
  const admitted: string[] = [];
  const blockedBy = new Map<string, string[]>();

  for (const id of [...inState("missing"), ...inState("ready")]) {
    const clashes = incompatibleIncrements(design, id, [
      ...active,
      ...admitted,
    ]);

    if (clashes.length > 0) {
      blockedBy.set(id, clashes);
    } else {
      admitted.push(id);
    }
  }

  const increments = ids.flatMap((id) =>
    incrementEntry(
      id,
      states.get(id) ?? "waiting",
      fold,
      blockedBy.get(id),
      manifest.host
    )
  );

  const reseedable = (state: IncrementState) =>
    admitted.some((id) => states.get(id) === state);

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

  const integrated = fold.records.some(
    (row) =>
      isPhase(row, "integrate", "final-integration") &&
      row.data["head"] === head
  );

  if (!integrated) {
    return { ...view, reason: "final-integration-pending" };
  }

  return diagnosticsOn(deps.skillRoot)
    ? { ...view, action: "diagnostics render" }
    : view;
};

const existingRecoveryPath = (
  session: string,
  relative: string,
  kind: "file" | "directory" = "file"
) => {
  try {
    fs.lstatSync(path.join(session, relative));
  } catch (error) {
    if (nodeErrorCode(error) === "ENOENT") {
      // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the missing-path and resolved branches.
      return undefined;
    }

    throw error;
  }

  const file = containedSessionPath(session, relative);
  const info = fs.statSync(file);

  if (
    Buffer.byteLength(JSON.stringify(relative)) > 512 ||
    !(kind === "directory" ? info.isDirectory() : info.isFile())
  ) {
    throw new Error("Invalid recovery pointer");
  }

  return file;
};

// A saved file that fails its guard is unreadable state, which the caller's catch reports.
const readOptional = <T>(
  session: string,
  relative: string,
  guard: (value: unknown) => value is T
) => {
  const file = existingRecoveryPath(session, relative);

  if (file === undefined || file === "") {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the missing-file and guarded branches.
    return undefined;
  }

  const value: unknown = JSON.parse(fs.readFileSync(file, "utf-8"));

  if (!guard(value)) {
    throw new Error("Invalid recovery state");
  }

  return value;
};

/** Unlike the delivery gate's `settled` (delivery-gates.ts), this asks only whether the orchestrator owes a ruling or, with `fixOwed`, a fix: an accepted finding at MUST or SHOULD waits until the target moves. */
const awaitsAdjudication = (
  rows: readonly LedgerRecord[],
  review: string,
  finding: { id: string } & Parameters<typeof currentSeverity>[0],
  fixOwed: boolean
) => {
  const history = findingRulings(rows, review, finding.id);
  const ruling = history.at(-1);

  if (!ruling || !textValue(ruling.data["rationale"] ?? "").trim()) {
    return true;
  }

  return (
    fixOwed &&
    ruling.data["ruling"] === "accepted" &&
    (finding.severity !== "CONSIDER" ||
      currentSeverity(finding, history) !== "CONSIDER")
  );
};

/** The slot file of the first native reviewer that still owes a reply in the round's generation, else null; a torn slot or reply path is unreadable state, which the caller's catch reports. */
// oxlint-disable-next-line eslint/complexity -- slot scan branches per file name, slot state, roster match, and reply path.
const openNativeSlot = (session: string, saved: Round, roundDir: string) => {
  const generation = reviewPointer(
    session,
    reviewGenerationDirectory(roundDir, saved.generation)
  );

  const slots = `${generation}/slots`;

  const reserveUsedBy = () => {
    existingRecoveryPath(session, `${generation}/fanout.json`);
    const read = readFanoutState(path.join(session, generation));

    if (read.state === "unreadable") {
      throw new Error("Invalid recovery state");
    }

    return read.state === "ok" ? read.value.reserveUsedBy : undefined;
  };

  const slotsDir = existingRecoveryPath(session, slots, "directory");

  if (slotsDir === undefined || slotsDir === "") {
    return null;
  }

  for (const name of fs.readdirSync(slotsDir).toSorted()) {
    if (!name.endsWith(".json") || !isSlotLabel(name.slice(0, -5))) {
      continue;
    }

    const pointer = `${slots}/${name}`;
    const slot = readOptional(session, pointer, isSlotOutcome);

    if (!slot || slot.slot !== name.slice(0, -5)) {
      throw new Error("Invalid recovery state");
    }

    if (slot.state !== "native" || slot.cliFallback) {
      continue;
    }

    const reply =
      typeof slot.replyPath === "string" && path.isAbsolute(slot.replyPath)
        ? toPosixPath(path.relative(session, slot.replyPath))
        : "";

    const parent = `${generation}/${REPLIES_DIR}`;
    const attempt = parseAttemptId(slot.attempt);

    const physical = saved.roster.find((entry) => entry.slot === attempt?.slot);

    const logical = saved.roster.find(
      (entry) => entry.slot === slot.slot && !entry.reserve
    );

    if (
      !attempt ||
      !logical ||
      !physical ||
      physical.platform !== slot.platform ||
      (physical !== logical &&
        (physical !== saved.roster.find((entry) => entry.reserve) ||
          reserveUsedBy() !== slot.slot)) ||
      path.posix.dirname(reply) !== parent ||
      ![replyName(slot.slot, attempt.nonce), replyName(slot.slot)].includes(
        path.posix.basename(reply)
      )
    ) {
      throw new Error("Invalid recovery state");
    }

    containedSessionPath(session, parent);
    existingRecoveryPath(session, reply);

    return pointer;
  }

  return null;
};

/** The first open step of the bound design's review, else `design-approval-pending`. A round that holds an accepted finding stays out of `target-moved`: the fix rows of `resumeStatus` judge it. */
const designReview = (
  { session, manifest }: SessionScope,
  fold: Fold,
  design: string | null | undefined
): DesignView => {
  const [review, applies] = present(
    [...applicableReviewIds(manifest, fold)][0],
    "design review"
  );

  const directory = reviewDirectory(session, review);

  try {
    const rounds = listRounds(directory, "canonical").flatMap(({ number }) => {
      const roundDir = reviewRoundDirectory(directory, number);
      const metadata = readRound(roundDir);

      return metadata !== null && applies(metadata)
        ? [
            {
              roundDir,
              metadata,
              findings: readOptional(
                session,
                reviewPointer(session, reviewFindingsFile(roundDir)),
                isFindingsFile
              ),
            },
          ]
        : [];
    });

    const last = rounds.at(-1);

    if (!last) {
      return designBlock("design-approval-pending");
    }

    const { roundDir, metadata, findings } = last;
    const round = reviewPointer(session, reviewRoundFile(roundDir));
    const rejections = boundRejections({ session, manifest }, fold);

    if (rejections.some(({ state }) => state === "escalated")) {
      return designBlock("gate-blocked", "escalated-rejection");
    }

    if (
      openEscalations(fold).some(({ data }) =>
        textValue(data["id"]).startsWith(ceilingIdPrefix(review))
      )
    ) {
      return designBlock("gate-blocked", "escalation-open");
    }

    const moved = metadata.target !== design;

    if (!findings) {
      if (moved) {
        return designBlock("target-moved", undefined, round);
      }

      const slot = openNativeSlot(session, metadata, roundDir);

      return slot === null
        ? designBlock("round-pending", undefined, round)
        : designBlock("native-pending", slot, round);
    }

    const unruled = rounds.findLast(
      (entry) =>
        entry.findings?.findings.some((finding) =>
          awaitsAdjudication(
            fold.records,
            review,
            finding,
            entry === last && !moved
          )
        ) === true
    );

    if (unruled) {
      return designBlock(
        "findings-pending",
        reviewPointer(session, reviewFindingsFile(unruled.roundDir))
      );
    }

    if (rejections.some(({ state }) => state === "pending")) {
      return designBlock("review-required");
    }

    const accepted = findings.findings.some(
      ({ id }) =>
        findingRulings(fold.records, review, id).at(-1)?.data["ruling"] ===
        "accepted"
    );

    return moved &&
      !accepted &&
      !approvalChain(fold, "design", textValue(metadata.target), design).allowed
      ? designBlock("target-moved", undefined, round)
      : designBlock("design-approval-pending");
  } catch (error) {
    return designBlock(
      "state-unreadable",
      errorMessage(error).slice(0, EVIDENCE_MAX_CHARS)
    );
  }
};

// SECTION: Recovery state guards
const isRoundRecord = (value: unknown): value is Round =>
  isRecord(value) && isRecord(value["spec"]);

const keptAutomatedChecks = (fold: Fold, plan: ParsedPlan) => {
  const removed = new Set(cleanupBinding(fold)?.removed);

  return checks(plan).filter(
    (check) => !skipsCheckEvidence(check) && !removed.has(check.criterion)
  );
};

// oxlint-disable-next-line eslint/complexity -- task phase precedence scans seven ordered tiers across plan tasks.
const taskPhaseReason = (
  fold: Fold,
  plan: ParsedPlan,
  writers: ReturnType<typeof writerStates>,
  integration: IntegrationView
): { reason: ResumeReason; task: string } | "state-unreadable" | undefined => {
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

  const conflictTask = isRecord(integration.pendingConflict)
    ? textValue(integration.pendingConflict["task"])
    : "";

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

  const checkById = new Map(
    keptAutomatedChecks(fold, plan).map((check) => [check.criterion, check])
  );

  for (const task of plan.tasks) {
    if (latestByTask.get(task.id)?.state !== "integrated") {
      continue;
    }

    const latestDone = taskIntegrated(fold, task.id);

    if (!latestDone) {
      return "state-unreadable";
    }

    const taskChecks = taskCriteria(plan, task.id).flatMap((id) => {
      const check = checkById.get(id);

      return check ? [check] : [];
    });

    const missingEvidence = taskChecks.some((check) => {
      const row = strictEvidence(fold, check);

      return !row || row.seq <= latestDone.seq;
    });

    if (missingEvidence) {
      return { reason: "task-check-pending", task: task.id };
    }
  }

  const open =
    firstIn("candidate-ready", "candidate-unintegrated") ??
    firstIn("worktree-missing", "missing-worktree") ??
    firstIn("writer-open", "no-progress", "ready-to-submit");

  if (open) {
    return open;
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
  opened: LedgerRecord
) => {
  if (
    fold.records.some(
      (row) =>
        row.seq > started.seq && isPhase(row, "integrate", "sync-conflict")
    )
  ) {
    return true;
  }

  const cwd = path.resolve(ctx.session, textValue(opened.data["path"]));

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
      "round" | "evidence" | "increments" | "owedLite"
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
      const bind = latest(fold, "bind");
      const { owed, followup } = owedLiteRound(session, fold);

      if (boundPlanPath(fold) === undefined) {
        if (
          bind !== undefined &&
          manifest.increment === undefined &&
          typeof bind.data["design"] === "string" &&
          bind.data["design"] !== ""
        ) {
          const { reason, ...rest } = await completedDesign(
            ctx,
            fold,
            designResume(ctx, fold, bind)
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

      const current = currentHashes(manifest.repositoryRoot, bind);

      return result(
        gate(fold, current, ctx.phases["plan-review"]).allowed
          ? "baseline-pending"
          : "approval-pending"
      );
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

      // A review fix after the last round still wants its lite review before the report.
      const { owed } = owedLite(session, fold);

      return owed?.kind === "code"
        ? result("fix-review-lite-pending", { owedLite: owed })
        : result("delivered");
    }

    const write = unlandedWrite(fold);
    const synced = syncedRecords(fold).length > 0;

    // A write that an earlier base produced is stale after a sync; its checks and review come first.
    if (write && !(synced && write.data["from"] !== currentBase(fold))) {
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
    const base: unknown = currentBase(fold);

    if (!isGitObjectId(head) || !isGitObjectId(base)) {
      return result("state-unreadable");
    }

    const cwd = path.resolve(session, textValue(opened.data["path"]));

    if (await hasCleanupCheckpoint(fold, deps, cwd, head)) {
      cleanup = "checkpoint";
    }

    if (!derived.plan) {
      return result("state-unreadable");
    }

    const reviewDir = reviewDirectory(session, REVIEW);

    const directory = existingRecoveryPath(
      session,
      reviewPointer(session, reviewDir),
      "directory"
    );

    const numbers =
      directory !== undefined && directory !== ""
        ? reviewRoundEntries(fs.readdirSync(directory), "canonical").map(
            (entry) => entry.number
          )
        : [];

    const last = numbers.at(-1);

    if (last === undefined) {
      const current = currentHashes(
        manifest.repositoryRoot,
        latest(fold, "bind")
      );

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
        return result(taskOutcome.reason, { task: taskOutcome.task });
      }

      const { criteria } = await derived.loadCriteria();

      if (!Array.isArray(criteria)) {
        return result("state-unreadable");
      }

      const keptAutomated = new Set(
        keptAutomatedChecks(fold, derived.plan).map((check) => check.criterion)
      );

      if (criteria.some((criterion) => keptAutomated.has(criterion))) {
        return result("checks-pending");
      }

      if (!currentRuntimeVerification(fold, opened.seq)) {
        return result("verification-pending");
      }

      if (cleanup !== "checkpoint") {
        return result("cleanup-pending");
      }

      // A level that staffs no code round owes none, so the delivery gates name the next step.
      if (codeReviewOwed(fold, ctx.phases["code-review"])) {
        return result("review-pending");
      }

      const block = await deliveryReadiness(ctx, fold, cwd, opened.seq);

      return block ? routed(block) : deliverable(fold, derived.plan);
    }

    const roundDir = reviewRoundDirectory(reviewDir, last);
    const round = reviewPointer(session, reviewRoundFile(roundDir));
    const saved = readOptional(session, round, isRecoveryRound);

    if (!saved || !Number.isSafeInteger(last) || saved.round !== last) {
      return result("state-unreadable");
    }

    const legacy = !Object.hasOwn(saved, "pins");

    if (!legacy && saved.pins !== null && typeof saved.pins !== "string") {
      return result("state-unreadable");
    }

    parsePinsFlag(saved.pins);
    const evidence = reviewPointer(session, reviewFindingsFile(roundDir));
    const findings = readOptional(session, evidence, isFinalizedFindings);

    const bind = latest(fold, "bind");
    const current = currentHashes(manifest.repositoryRoot, bind);

    if (
      boundPlanPath(fold) === undefined ||
      (current.plan ?? "") === "" ||
      (current.spec ?? "") === ""
    ) {
      return result("gate-blocked");
    }

    if (!gate(fold, current, ctx.phases["plan-review"]).allowed) {
      return result("gate-blocked", { evidence: "approval" });
    }

    if (!levelGate(fold, saved.level).allowed) {
      return result("gate-blocked", { evidence: "level" });
    }

    const applies = applicableReviewIds(manifest, fold).get(REVIEW);
    const { budget } = admission(session, fold, REVIEW, saved.cap);

    if (budget.coverage?.state === "unreadable") {
      return result("state-unreadable");
    }

    const rejections = loadRejections(session, fold, [REVIEW]);

    if (rejections.some((state) => state.state === "escalated")) {
      return result("gate-blocked", { evidence: "escalated-rejection" });
    }

    if (budget.state === "escalation-open") {
      return result("gate-blocked", { evidence: "escalation-open" });
    }

    const target = { base, head };

    // A sync that leaves the tree of the base unchanged has nothing to capture.
    const trees = synced
      ? await gitOk(deps, cwd, [
          "rev-parse",
          `${base}^{tree}`,
          `${head}^{tree}`,
        ])
      : "";

    const sameTree = synced && new Set(trees.split(/\r?\n/u)).size === 1;

    const capture = sameTree
      ? undefined
      : await captureReviewTarget(
          ctx,
          "code",
          "integration",
          "integration",
          "integration"
        );

    if (
      capture !== undefined &&
      JSON.stringify(capture.target) !== JSON.stringify(target)
    ) {
      return result("state-unreadable");
    }

    const prior = numbers
      .filter((n) => n < last)
      .flatMap((n) => {
        const priorRoundDir = reviewRoundDirectory(reviewDir, n);

        const pointer = reviewPointer(
          session,
          reviewFindingsFile(priorRoundDir)
        );

        const value = readOptional(session, pointer, isFinalizedFindings);

        const metadata =
          value &&
          readOptional(
            session,
            reviewPointer(session, reviewRoundFile(priorRoundDir)),
            isRoundRecord
          );

        return value && metadata ? [{ value, metadata, pointer }] : [];
      });

    const rulingRows = reviewRulings(fold.records, REVIEW);

    // A finalized round's rulings do not move it; only an open round restarts on a ruling change.
    const moved =
      capture === undefined ||
      roundMoved(
        saved,
        capture,
        findings
          ? null
          : reviewRulingSnapshot(
              REVIEW,
              prior.map((row) => row.value),
              rulingRows
            )
      );

    const incomplete = budget.nextRound === last;

    const selection = (): RecoverySelection => ({
      review: REVIEW,
      targetHash: recoveryTargetHash(target),
      round: budget.nextRound,
      generation: incomplete ? saved.generation + (moved ? 1 : 0) : 1,
    });

    if (incomplete && !moved && budget.state === "allowed") {
      const open = openNativeSlot(session, saved, roundDir);

      if (open !== null) {
        return result("native-pending", {
          round,
          evidence: open,
          recoverySelection: legacy ? undefined : selection(),
        });
      }
    }

    if ((!findings || moved) && legacy && budget.state === "allowed") {
      return result("arguments-unavailable", { round });
    }

    const published = findings
      ? [...prior, { value: findings, metadata: saved, pointer: evidence }]
      : prior;

    const pending = published.findLast(
      ({ value, metadata }) =>
        applies?.(metadata) === true &&
        metadata.spec.hash === current.spec &&
        value.findings.some((finding) =>
          awaitsAdjudication(
            rulingRows,
            REVIEW,
            finding,
            metadata.round === last && !moved
          )
        )
    );

    if (pending) {
      return result("findings-pending", { evidence: pending.pointer });
    }

    // After the findings are adjudicated, the delivery predicate names the first gate that `worktree deliver` would refuse. Only a `review` route depends on the round state.
    const block = await deliveryReadiness(ctx, fold, cwd, opened.seq);

    if (!block) {
      return deliverable(fold, derived.plan);
    }

    if (block.route !== "review" || budget.state !== "allowed") {
      return routed(block);
    }

    if (legacy) {
      return result("arguments-unavailable", { round });
    }

    let finding: ResumeView["reason"];

    if (moved) {
      finding = "target-moved";
    } else if (incomplete) {
      finding = "round-pending";
    } else {
      finding = "review-required";
    }

    return result(finding, { round, recoverySelection: selection() });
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

    return result("state-unreadable", {
      evidence: errorMessage(error).slice(0, EVIDENCE_MAX_CHARS),
    });
  }
};

export const statusShow = async (ctx: HandlerContext) => {
  const { session, manifest, args, deps } = ctx;

  if (args.length) {
    throw new ToolError(1, "invalid-input", "status takes no arguments");
  }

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
