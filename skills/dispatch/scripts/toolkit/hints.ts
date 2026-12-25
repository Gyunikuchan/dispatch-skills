import path from "node:path";

import type { Phases } from "../lib/config-types.ts";
import { strictlyWithin, toPosixPath } from "../lib/fs-ext.ts";
import type { Level } from "../lib/level.ts";
import type { Manifest } from "../lib/session.ts";
import type { createWorktree } from "./brief.ts";
import type { CheckRecord, checkAction } from "./check.ts";
import type { deliver } from "./deliver.ts";
import { commandStates } from "./evidence.ts";
import type { drop, reopen } from "./follow-up.ts";
import { confirmGate, gate, levelGate } from "./gates.ts";
import type { Handler } from "./handler.ts";
import {
  completionNote,
  integrationRecord,
  landedDelivery,
  pendingIntegration,
  pendingSync,
} from "./integration-state.ts";
import type { land } from "./land.ts";
import type { ledgerAppend } from "./ledger-command.ts";
import type { lintRun } from "./lint-command.ts";
import type { OwedRound } from "./lite-debt.ts";
import { present } from "./narrow.ts";
import { clipBytes } from "./output.ts";
import { loadPlan, taskSection } from "./plan-view.ts";
import {
  binding,
  latest,
  openEscalations,
  recordedHead,
  rowsOf,
} from "./records.ts";
import type { BoundPaths, Fold, Hashes } from "./records.ts";
import type { reportComplete } from "./report.ts";
import type { reviewRun } from "./review.ts";
import type { squash } from "./squash.ts";
import { candidate, isStale } from "./writer-state.ts";

export const HINT_MAX_BYTES = 240;

/** What `H` returns when a hint can follow it. */
type ReplyValue<H extends Handler> = Exclude<
  Awaited<ReturnType<H>>,
  { ok: false }
>["value"];

export interface HintView<Value = unknown> {
  readonly fold: Fold;
  readonly current: Hashes;
  readonly value: Value;
  readonly session: string;
  readonly manifest: Manifest;
  readonly phases: Phases;
  /** Undefined omits the level-change hint. */
  readonly codingLaunch: (level: Level) => string | undefined;
}

export type HintRule<H extends Handler = Handler> = {
  // oxlint-disable-next-line typescript/method-signature-style -- a method compares its parameter loosely, so one contract table can hold the rules of different handlers.
  rule(view: HintView<ReplyValue<H>>): string | undefined;
}["rule"];

const formatHint = (text: string) =>
  clipBytes(text.replaceAll(/[\r\n]+/gu, " "), HINT_MAX_BYTES);

const verifiedLiveTree = (checks: readonly CheckRecord[] = []) => {
  const tree = checks[0]?.tree;

  return checks.every(
    (row) => row.clean && row.before === row.after && row.tree === tree
  )
    ? tree
    : undefined;
};

const renderReview = (targetArg: string) =>
  `Run review — help review run — review run ${targetArg} --session <session> [--pins <pins>]`;

const boundedHint = (
  render: (target: string) => string,
  target: string,
  placeholder: string,
  max = HINT_MAX_BYTES
) => {
  const candidateHint = /^[A-Za-z0-9._/][A-Za-z0-9._/-]*$/u.test(target)
    ? render(target)
    : undefined;

  return candidateHint !== undefined &&
    Buffer.byteLength(candidateHint, "utf-8") <= max
    ? candidateHint
    : formatHint(render(placeholder));
};

const EXPLORER_CALL =
  'help brief explorer — brief explorer --objective "<objective>" --questions "<questions>" --output-path <path> --session <session>';

const SCOPE_ROUND = `Scope Round — ${EXPLORER_CALL}`;
const GROUND = `Ground — ${EXPLORER_CALL}`;

export const sessionInitHint = (reused: boolean) =>
  reused
    ? "Resume session — help status show — status show --resume --session <session>"
    : GROUND;

const briefInSession = (session: string, briefPath: string) =>
  strictlyWithin(session, briefPath)
    ? toPosixPath(path.relative(session, briefPath))
    : "";

const FIX_VALUES = "(fix: proposed | alternative: <reason> if accepted)";

const OWED_PREFIX = "; owed fix-review-lite note: ";

// A name clipped to this many bytes still identifies the review.
const OWED_NAME_BYTES = 16;

const withOwedClause = (hint: string, owed: OwedRound) => {
  const tail = ` round ${owed.round}`;
  const review = owed.review.replaceAll(/[\r\n]+/gu, " ");

  const room =
    HINT_MAX_BYTES - Buffer.byteLength(`${hint}${OWED_PREFIX}${tail}`, "utf-8");

  return `${hint}${OWED_PREFIX}${clipBytes(review, Math.max(room, 3))}${tail}`;
};

const completedReviewHint = (
  value: ReplyValue<typeof reviewRun>,
  bound: BoundPaths
) => {
  if (!("findingsCount" in value)) {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the skipped and hint branches.
    return undefined;
  }

  const {
    findingsCount,
    rulingsFile,
    stepBackDue: stepBack,
    owedLite: owed,
  } = value;

  if (stepBack || findingsCount > 0) {
    if (rulingsFile === undefined) {
      // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the skipped and hint branches.
      return undefined;
    }

    const reserve =
      owed === undefined
        ? 0
        : Buffer.byteLength(`${OWED_PREFIX} round ${owed.round}`, "utf-8") +
          Math.min(Buffer.byteLength(owed.review, "utf-8"), OWED_NAME_BYTES);

    const hint = boundedHint(
      (file) =>
        stepBack
          ? `Record step-back — help ruling — fill every ruling ${FIX_VALUES} and the step-back ruling, then ledger append ${file} --session <session>`
          : `Adjudicate findings — help ruling — fill every ruling ${FIX_VALUES}, then ledger append ${file} --session <session>`,
      rulingsFile,
      "<rulingsFile>",
      HINT_MAX_BYTES - reserve
    );

    return owed === undefined ? hint : withOwedClause(hint, owed);
  }

  // NOTE: the owed round is behind this one, so no lite brief can address it; a clean round has no findings hint to keep.
  if (owed !== undefined) {
    return formatHint(
      `Fix-review-lite owed — help brief fix-review-lite — skip a text-only round: brief fix-review-lite --skip --reason "<reason>" --session <session>; owed ${owed.review} round ${owed.round}`
    );
  }

  if (bound.plan !== undefined) {
    return "Review clean — help status show — status show --resume --session <session>";
  }

  return bound.design === undefined
    ? undefined
    : "Review clean — help approval — present the design for user approval";
};

// SECTION: Gates that a hint waits for

const confirmedBinding = ({ fold, current }: HintView) => {
  const bound = binding(fold);

  return bound && confirmGate(fold, current.spec).allowed ? bound : undefined;
};

const approvedBinding = (view: HintView) => {
  const bound = confirmedBinding(view);

  return bound &&
    gate(view.fold, view.current, view.phases["plan-review"]).allowed
    ? bound
    : undefined;
};

const runningIntegration = (view: HintView) => {
  const { fold } = view;

  return approvedBinding(view)?.plan === undefined ||
    latest(fold, "integrate")?.data.phase === "closed" ||
    pendingIntegration(fold) ||
    pendingSync(fold)
    ? undefined
    : integrationRecord(fold);
};

// SECTION: Hint rules

const landable = (fold: Fold, plan: ReturnType<typeof loadPlan>) => {
  const tasks = new Set(rowsOf(fold, "writer").map(({ data }) => data.task));

  const planEditedSince = (seq: number) =>
    rowsOf(fold, "edit").some(
      ({ seq: at, data }) => at > seq && data.artifact === "plan"
    );

  return [...tasks]
    .flatMap((task) => {
      const launch = candidate(fold, task);

      return launch &&
        !isStale(fold, launch.record, taskSection(plan, task)) &&
        !planEditedSince(launch.record.data.base.seq)
        ? [{ task, finished: launch.finished.seq }]
        : [];
    })
    .toSorted((left, right) => left.finished - right.finished);
};

const landedTreeProven = (
  fold: Fold,
  checks: readonly string[],
  checked: readonly CheckRecord[] | undefined
) => {
  if (checks.length === 0 || rowsOf(fold, "integrate", "done").length === 0) {
    return true;
  }

  const tree = verifiedLiveTree(checked);

  if (tree === undefined) {
    return false;
  }

  const lastCommit = present(
    rowsOf(fold, "integrate").findLast(
      (row) => recordedHead(row) !== undefined
    ),
    "the record of the last integration commit"
  );

  const { missing, passed } = commandStates(fold, checks, {
    headTree: tree,
    testedTree: tree,
  });

  return (
    missing.length === 0 && passed.every(({ seq }) => seq > lastCommit.seq)
  );
};

const landHint = (view: HintView, checked?: readonly CheckRecord[]) => {
  const { fold, manifest } = view;
  const integration = runningIntegration(view);
  const plan = integration && loadPlan(fold, manifest);

  const next =
    plan && landedTreeProven(fold, plan.checks, checked)
      ? landable(fold, plan)[0]
      : undefined;

  return (
    next &&
    formatHint(
      `Land ${next.task} — help worktree land — worktree land ${next.task} --session <session>`
    )
  );
};

export const checkRunHint: HintRule<typeof checkAction> = (view) =>
  landHint(view, "checks" in view.value ? view.value.checks : undefined);

export const landRunHint: HintRule<typeof land> = (view) =>
  landHint(view, view.value.check?.checks);

export const reviewRunHint: HintRule<typeof reviewRun> = (view) => {
  const bound = confirmedBinding(view);

  return bound && completedReviewHint(view.value, bound);
};

/** A confirmed spec has no bind yet, so this reads no artifact hash. */
const startsScopeRound = (fold: Fold) => {
  const last = fold.records.at(-1);

  return last?.kind === "confirm" && last.by === "user" && !binding(fold);
};

export const lintRunHint: HintRule<typeof lintRun> = (view) => {
  const step = "confirm" in view.value ? view.value.confirm : undefined;

  return step?.deduped === false && startsScopeRound(view.fold)
    ? SCOPE_ROUND
    : landHint(view);
};

const freshRecordHint = (view: HintView) => {
  const { fold, codingLaunch } = view;
  const last = fold.records.at(-1);

  // A level change names the coding tier at the new level, since `session init` prints no per-level table.
  if (last?.kind === "level") {
    const { level } = last.data;

    const previous = rowsOf(fold, "level").findLast(
      ({ seq }) => seq < last.seq
    );

    const launch =
      previous?.data.level === level ? undefined : codingLaunch(level);

    return launch === undefined
      ? undefined
      : formatHint(`Coding tier at ${level} — ${launch}`);
  }

  const target =
    last?.kind === "bind" && latest(fold, "level") && confirmedBinding(view)
      ? (last.data.plan ?? last.data.design)
      : undefined;

  if (target !== undefined) {
    return boundedHint(renderReview, target, "<artifact>");
  }

  return startsScopeRound(fold) ? SCOPE_ROUND : undefined;
};

const approvalHint = (view: HintView) => {
  const bound =
    view.fold.records.at(-1)?.kind === "approval"
      ? approvedBinding(view)
      : undefined;

  if (bound?.plan !== undefined) {
    return "Start writer — help worktree create — worktree create <task> --brief --session <session>";
  }

  return bound?.design === undefined
    ? undefined
    : "Seed increments — help increment — status show --resume --session <session>";
};

export const ledgerAppendHint: HintRule<typeof ledgerAppend> = (view) =>
  (view.value.deduped ? undefined : freshRecordHint(view)) ??
  approvalHint(view) ??
  landHint(view);

export const worktreeCreateHint: HintRule<typeof createWorktree> = (view) => {
  const { value, session } = view;

  if (!runningIntegration(view)) {
    return landHint(view);
  }

  return "briefPath" in value
    ? boundedHint(
        (file) =>
          `Launch writer — help worktree create — launch the writer on ${file} under <session>`,
        briefInSession(session, value.briefPath),
        "<briefPath>"
      )
    : boundedHint(
        (name) =>
          `Render brief — help brief render — brief render ${name} --session <session>`,
        value.task,
        "<task>"
      );
};

const COMPLETE_REPORT =
  "Complete report — help report complete — report complete --session <session>";

const CLEAN_UP =
  "Clean up worktrees — help worktree cleanup — worktree cleanup --session <session>";

export const worktreeDeliverHint: HintRule<typeof deliver> = (view) => {
  const { value } = view;

  return (value.committed || ("noop" in value && value.noop)) &&
    runningIntegration(view)
    ? COMPLETE_REPORT
    : landHint(view);
};

export const worktreeReopenHint: HintRule<typeof reopen> = ({ value }) =>
  formatHint(
    `Change ${value.path} under <session> — help worktree commit — worktree commit --reason "<reason>" --session <session>`
  );

/** A drop returns the session to its delivered state, completed or not. */
export const worktreeDropHint: HintRule<typeof drop> = ({ fold }) => {
  const { key } = completionNote(fold);

  return fold.records.some((row) => row.key === key)
    ? CLEAN_UP
    : COMPLETE_REPORT;
};

/** The page names the replaced commits until the report is complete again. */
export const worktreeSquashHint: HintRule<typeof squash> = () =>
  COMPLETE_REPORT;

export const reportCompleteHint: HintRule<typeof reportComplete> = (view) => {
  if (!landedDelivery(view.fold) || !runningIntegration(view)) {
    return landHint(view);
  }

  const { value } = view;

  return "squash" in value
    ? formatHint(
        `${CLEAN_UP}; then offer the user in one line of the final report to squash the ${value.squash.commits} commits (help worktree squash)`
      )
    : CLEAN_UP;
};

export const stepHint = (
  rule: false | HintRule | undefined,
  ok: boolean,
  read: () => HintView
) => {
  let hint: string | undefined;

  if (rule !== false && ok) {
    try {
      const view = read();

      if (
        openEscalations(view.fold).length === 0 &&
        levelGate(view.fold).allowed
      ) {
        hint = (rule ?? landHint)(view);
      }
    } catch {
      // A hint fault after the durable write must not fail the call.
    }
  }

  return hint;
};
