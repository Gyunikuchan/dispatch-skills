import path from "node:path";

import type { Manifest } from "../lib/session.ts";
import { ToolError } from "../lib/tool-error.ts";
import { artifactKind, readSpec } from "./artifacts.ts";
import { normalizeBindPath } from "./bind-path.ts";
import { deliveryReadiness, followUpEmpty } from "./delivery-gates.ts";
import type { DeliveryBlock } from "./delivery-gates.ts";
import { lintLine } from "./domain/document-lint.ts";
import type { LintDefect } from "./domain/document-lint.ts";
import { isGitObjectId } from "./domain/ids.ts";
import type { ParsedPlan, RecoverySelection } from "./domain/types.ts";
import { firstLaunchBlock } from "./first-launch.ts";
import {
  codeReviewOwed,
  confirmGate,
  gateEvidence,
  planGate,
} from "./gates.ts";
import { headCommit, unmergedPaths } from "./git.ts";
import type { ActionRef, SessionScope } from "./handler.ts";
import { diagnosticsOn, phasesOf } from "./host-config.ts";
import { designGates, incrementBoard } from "./increments.ts";
import type { IncrementState } from "./increments.ts";
import {
  baseMoves,
  completionRecorded,
  currentBase,
  integrationCheckout,
  integrationClosed,
  integrationRecord,
  openFollowUp,
  reviewBase,
  unlandedWrite,
} from "./integration-state.ts";
import { foldLedger } from "./ledger.ts";
import type { OwedRound } from "./lite-debt.ts";
import { present } from "./narrow.ts";
import { clipBytes } from "./output.ts";
import { integrationHold } from "./pending-guards.ts";
import { boundPlan, checks } from "./plan-view.ts";
import { binding, bindPaths, latest, rowsOf } from "./records.ts";
import type { BoundPaths, Fold, LedgerRecord } from "./records.ts";
import {
  artifactReviewStep,
  EVIDENCE_MAX_CHARS,
  integrationReviewStep,
  owedLiteStep,
  unreadableStep,
} from "./review-resume.ts";
import type { ReviewStep } from "./review-resume.ts";
import {
  writerSection,
  integrationSection,
  observedCriteria,
  compactLateFixes,
} from "./status-view.ts";
import { entriesOrEmpty } from "./stored-file.ts";
import {
  currentRuntimeVerification,
  verifierOut,
} from "./verification-state.ts";
import type { WriterState, WriterStatus } from "./writer-state.ts";

// SECTION: resume guide
export const RESUME_GUIDES = {
  design: "references/verbs/design.md",
  designImplement: "references/verbs/design-implement.md",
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
  // a completed increment session still owes its design the `completed` record
  "increment-landed": {
    next: "continue",
    action: "ledger append",
    guide: "designImplement",
  },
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
    guide: "designImplement",
  },
  "increment-ready": {
    next: "continue",
    action: "session seed-increment",
    guide: "designImplement",
  },
  "increment-active": {
    next: "inspect",
    action: "status show",
    guide: "designImplement",
  },
  "increment-blocked": {
    next: "inspect",
    action: "session seed-increment",
    guide: "designImplement",
  },
  "final-integration-pending": {
    next: "continue",
    action: "ledger append",
    guide: "designImplement",
  },
  "design-complete": { next: "done", guide: "designImplement" },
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

/** Whether the session works on a design itself, not on an increment or a plan. */
const designRun = (
  { increment }: Pick<Manifest, "increment">,
  fold: Fold | undefined
) => {
  const bound = fold && binding(fold);

  return (
    increment === undefined &&
    bound?.design !== undefined &&
    bound.plan === undefined
  );
};

const resumeGuide = (
  reason: ResumeReason,
  manifest: Pick<Manifest, "increment">,
  fold: Fold | undefined,
  planReview: boolean
) => {
  const { guide: own } = RESUME_ROUTES[reason];
  let guide: string | undefined;

  if (own !== null) {
    // The finish guide starts a full verification and review, which a follow-up does not owe.
    const step =
      own === "finish" && fold && openFollowUp(fold) ? "followUp" : own;

    const phase = planReview ? "build" : step;
    const designPhase = own === "designImplement" ? own : "design";
    guide = RESUME_GUIDES[designRun(manifest, fold) ? designPhase : phase];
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
  documents?: string[];
  owedLite?: OwedRound;
  untouched?: true;
  increments?: readonly IncrementEntry[];
  designSession?: string;
}

// SECTION: design-session resume

interface IncrementEntry {
  id: string;
  state: IncrementState;
  action: string;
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

const SEED_COMMAND = (id: string) =>
  `session seed-increment --design-session <session> --increment ${id} --host <platform>`;

const incrementEntry = (
  { fold, repositoryRoot }: { fold: Fold; repositoryRoot: string },
  id: string,
  state: IncrementState,
  /** Whether this increment is one that may be seeded now. */
  offered: boolean
): IncrementEntry[] => {
  if (state === "completed" || state === "waiting") {
    return [];
  }

  const ofThis = (row: { data: { increment: string } }) =>
    row.data.increment === id;

  if (state === "seeded") {
    const seeded = present(
      rowsOf(fold, "increment", "seeded").findLast(ofThis),
      "the seeded increment record"
    );

    const session = path.resolve(repositoryRoot, seeded.data.sessionDir);

    return [
      {
        id,
        state,
        action: `status show --resume --session "${session}"`,
      },
    ];
  }

  return [
    {
      id,
      state,
      action: state === "missing" || offered ? SEED_COMMAND(id) : "wait",
      ...(state === "blocked" && {
        reason: present(
          rowsOf(fold, "increment", "blocked").findLast(ofThis),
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

  const { stateOf, inState, active } = incrementBoard(
    design,
    fold,
    manifest.repositoryRoot
  );

  const ready = inState("ready");
  const first = ready.length > 0 ? ready.slice(0, 1) : inState("blocked");
  const offered = active.length > 0 ? [] : first;

  const increments = ids.flatMap((id) =>
    incrementEntry(
      { fold, repositoryRoot: manifest.repositoryRoot },
      id,
      stateOf(id),
      offered.includes(id)
    )
  );

  if (inState("missing").length > 0) {
    return { reason: "increment-missing", increments };
  }

  if (inState("seeded").length > 0) {
    return { reason: "increment-active", increments };
  }

  if (ready.length > 0) {
    return { reason: "increment-ready", increments };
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
  writers: WriterStatus[]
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

const folderSpecs = (session: string) =>
  entriesOrEmpty(session)
    .filter((entry) => entry.isFile() && artifactKind(entry.name) === "spec")
    .map(({ name }) => name);

/** The specs, context maps, designs and draft plans at the session root, so a run without a bound plan finds them again. */
const sessionDocuments = (session: string) => {
  try {
    return entriesOrEmpty(session)
      .filter((entry) => entry.isFile() && artifactKind(entry.name) !== null)
      .map(({ name }) => name)
      .toSorted();
  } catch {
    // NOTE: the error path of `resumeStatus` lists them too, so a folder fault must not escape.
    return [];
  }
};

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

    const documents =
      postFold && binding(postFold)?.plan === undefined
        ? sessionDocuments(session)
        : [];

    return {
      value: {
        next: route.next,
        reason,
        ...(action !== undefined && { action }),
        ...(guide !== undefined && { guide }),
        ...fields,
        ...(manifest.designSession !== undefined && {
          designSession: path.resolve(
            manifest.repositoryRoot,
            manifest.designSession
          ),
        }),
        ...(postFold && compactLateFixes(postFold)),
        governing: governingDocuments(ctx, postFold),
        ...(documents.length > 0 && { documents }),
      },
      ...(recoverySelection !== undefined && { recoverySelection }),
      ...(postFold && { postFold }),
    };
  };

  const reviewResult = (
    {
      reason,
      ...rest
    }: ReviewStep | NonNullable<ReturnType<typeof owedLiteStep>>,
    planReview = false
  ) => result(reason, { ...rest, planReview });

  const planPhase = async (fold: Fold) => {
    const block = await firstLaunchBlock(ctx, fold);

    if (block?.state === "review") {
      return reviewResult(block.step, true);
    }

    if (block?.state === "approval") {
      const { decision } = block;

      // No approval clears these two, so asking for one would cost the user a turn.
      const blocked =
        decision.reason === "missing-confirmation" ||
        decision.reason === "level-unapproved";

      return result(blocked ? "gate-blocked" : "approval-pending", {
        evidence: gateEvidence(decision),
      });
    }

    return block && result("baseline-pending");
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
      if (designRun(manifest, fold)) {
        const { reason, ...rest } = await completedDesign(
          ctx,
          fold,
          designResume(ctx, fold)
        );

        const lite =
          reason === "spec-confirm-pending" || reason === "state-unreadable"
            ? null
            : owedLiteStep(ctx, fold);

        return lite ? reviewResult(lite) : result(reason, rest);
      }

      if (binding(fold)?.plan === undefined) {
        return result(unplannedReason(ctx, fold));
      }

      const held = await planPhase(fold);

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

    const hold = integrationHold(fold);

    if (hold?.state === "move") {
      return result("move-pending", { action: `worktree ${hold.action}` });
    }

    if (hold?.state === "sync") {
      return result(
        (await syncHasConflict(ctx, fold, hold.started))
          ? "sync-conflict"
          : "delivery-pending"
      );
    }

    if (hold?.state === "landed") {
      if (!completionRecorded(fold)) {
        return result("delivered");
      }

      return result(
        manifest.designSession === undefined ? "complete" : "increment-landed"
      );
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
    const base = reviewBase(fold);
    const cwd = integrationCheckout(session, fold);

    if (cwd === null || !isGitObjectId(head) || !isGitObjectId(base)) {
      return result("state-unreadable");
    }

    const early = await planPhase(fold);

    if (early) {
      return early;
    }

    const decision = planGate(ctx, fold);

    if (!decision.allowed) {
      return result("gate-blocked", { evidence: gateEvidence(decision) });
    }

    // `worktree land` and `worktree continue` pass the plan gate first, so the pick comes after it.
    if (hold?.state === "pick") {
      return result(
        integration.pendingConflict
          ? "integration-conflict"
          : "candidate-ready",
        { task: hold.task }
      );
    }

    const review = await integrationReviewStep(ctx, fold, {
      cwd,
      base,
      head,
      synced: moved,
    });

    if (review === null) {
      const taskOutcome = taskPhaseReason(plan, writers);

      if (taskOutcome === "state-unreadable") {
        return result("state-unreadable");
      }

      if (taskOutcome) {
        const { reason, ...named } = taskOutcome;

        return result(reason, named);
      }

      const rows =
        (await observedCriteria(session, deps, fold, checks(plan), cwd)) ?? [];

      // Only a missing automated row names commands; the rulings and the user's decisions come later.
      if (rows.some((row) => row.commands !== undefined)) {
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
      return result("gate-blocked", {
        evidence: `${error.reason}: ${error.message}`,
      });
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
