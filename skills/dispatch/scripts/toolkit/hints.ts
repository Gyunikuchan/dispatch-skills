import path from "node:path";

import { strictlyWithin } from "../lib/fs-ext.ts";
import { isRecord } from "../lib/json.ts";
import type { Level } from "../lib/level.ts";
import type { Manifest } from "../lib/session.ts";
import { toPosixPath } from "./domain/relative-path.ts";
import { commandStates } from "./evidence.ts";
import { confirmGate, gate, levelGate } from "./gates.ts";
import type { Phases } from "./handler.ts";
import {
  integrationRecord,
  landedDelivery,
  pendingIntegration,
  pendingSync,
} from "./integration-state.ts";
import { present } from "./narrow.ts";
import { clipBytes } from "./output.ts";
import { loadPlan, taskSection } from "./plan-view.ts";
import {
  binding,
  isPhase,
  latest,
  openEscalations,
  rowsOf,
} from "./records.ts";
import type { BoundPaths, Fold, Hashes } from "./records.ts";
import { candidate, isStale } from "./writers.ts";

export const HINT_MAX_BYTES = 240;

/** The session after the call's writes, with the value that its handler returned. */
export interface HintView {
  readonly fold: Fold;
  readonly current: Hashes;
  readonly value: unknown;
  readonly session: string;
  readonly manifest: Manifest;
  readonly phases: Phases;
  /** The host's `coding` launch line at a level; undefined omits the level-change hint. */
  readonly codingLaunch: (level: Level) => string | undefined;
}

/** One action's step hint, for a call that no escalation or level gate holds up. */
export type HintRule = (view: HintView) => string | undefined;

const formatHint = (text: string) =>
  clipBytes(text.replaceAll(/[\r\n]+/gu, " "), HINT_MAX_BYTES);

const verifiedLiveTree = (value: unknown) => {
  const checked: unknown = isRecord(value) ? value["checks"] : undefined;

  if (!Array.isArray(checked) || checked.length === 0) {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the unchecked and verified branches.
    return undefined;
  }

  const rows: readonly unknown[] = checked;
  const [head] = rows;
  const first = isRecord(head) ? head["tree"] : undefined;

  return typeof first === "string" &&
    first &&
    rows.every(
      (row) =>
        isRecord(row) &&
        row["clean"] === true &&
        row["before"] === row["after"] &&
        row["tree"] === first
    )
    ? first
    : undefined;
};

const renderReview = (targetArg: string) =>
  `Run review — help review run — review run ${targetArg} --session <session> --host <platform> [--pins <pins>]`;

// A path that is unsafe or overflows `max` renders as its placeholder.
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

const SCOPE_ROUND =
  'Scope Round — help brief explorer — brief explorer --objective "<objective>" --questions "<questions>" --output-path <path> --session <session> --host <platform>';

const GROUND =
  'Ground — help brief explorer — brief explorer --objective "<objective>" --questions "<questions>" --output-path <path> --session <session> --host <platform>';

/** The `session init` hint: a new session starts grounding; a reused one resumes from the ledger. */
export const sessionInitHint = (reused: boolean) =>
  reused
    ? "Resume session — help status show — status show --resume --session <session>"
    : GROUND;

// A brief outside the session or beyond the hint bound renders as its placeholder.
const briefInSession = (session: string, briefPath: string) =>
  strictlyWithin(session, briefPath)
    ? toPosixPath(path.relative(session, briefPath))
    : "";

const FIX_VALUES = "(fix: proposed | alternative: <reason> if accepted)";

// A malformed owed value names no round.
const owedRound = (owedLite: unknown) =>
  isRecord(owedLite) &&
  typeof owedLite["review"] === "string" &&
  typeof owedLite["round"] === "number"
    ? {
        review: owedLite["review"].replaceAll(/[\r\n]+/gu, " "),
        round: owedLite["round"],
      }
    : undefined;

const OWED_PREFIX = "; owed fix-review-lite note: ";

// A name clipped to this many bytes still identifies the review.
const OWED_NAME_BYTES = 16;

// Clips only the review name, so the owed round survives the hint bound.
const withOwedClause = (
  hint: string,
  owed: { review: string; round: number }
) => {
  const tail = ` round ${owed.round}`;

  const room =
    HINT_MAX_BYTES - Buffer.byteLength(`${hint}${OWED_PREFIX}${tail}`, "utf-8");

  return `${hint}${OWED_PREFIX}${clipBytes(owed.review, Math.max(room, 3))}${tail}`;
};

// Review rows: a completed round names its rulings file or its clean next step.
const completedReviewHint = (value: unknown, bound: BoundPaths) => {
  if (!isRecord(value) || value["skipped"] === true) {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the skipped and hint branches.
    return undefined;
  }

  const { findingsCount, rulingsFile, stepBackDue, owedLite } = value;

  const stepBack = stepBackDue === true;

  const owed = owedRound(owedLite);

  if (stepBack || Number(findingsCount) > 0) {
    if (typeof rulingsFile !== "string") {
      // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the skipped and hint branches.
      return undefined;
    }

    // A rulings path stays when the owed clause still fits after it with at least a short name; withOwedClause clips the rest.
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

  if (findingsCount !== 0) {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the skipped and hint branches.
    return undefined;
  }

  // NOTE: the owed round is behind this one, so no lite brief can address it; a clean round has no findings hint to keep.
  if (owed !== undefined) {
    return formatHint(
      `Fix-review-lite owed — help brief fix-review-lite — skip a text-only round: brief fix-review-lite --skip --reason "<reason>" --session <session> --host <platform>; owed ${owed.review} round ${owed.round}`
    );
  }

  if (bound.plan !== undefined) {
    return "Review clean — help status show — status show --resume --session <session>";
  }

  return bound.design === undefined
    ? // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the skipped and hint branches.
      undefined
    : "Review clean — help approval — present the design for user approval";
};

// SECTION: Gates that a hint waits for

/** The bound paths once the user confirmed the bound spec. */
const confirmedBinding = ({ fold, current }: HintView) => {
  const bound = binding(fold);

  return bound && confirmGate(fold, current.spec).allowed ? bound : undefined;
};

/** The bound paths once the full gate allows implementation: a current approval, or one followed by non-intent edits only. */
const approvedBinding = (view: HintView) => {
  const bound = confirmedBinding(view);

  return bound &&
    gate(view.fold, view.current, view.phases["plan-review"]).allowed
    ? bound
    : undefined;
};

/** The opening record of the integration that runs the approved plan; none while it is closed or a conflict, an in-progress pick or a pending caller sync needs the orchestrator. */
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

/** The finished candidates in finish order that no later edit made stale. */
const landable = (fold: Fold, plan: ReturnType<typeof loadPlan>) => {
  const tasks = new Set(rowsOf(fold, "writer").map(({ data }) => data.task));

  const editedSince = (seq: number, task: string) =>
    rowsOf(fold, "edit").some(
      ({ seq: at, data }) =>
        at > seq && (data.artifact === "plan" || data.affects.includes(task))
    );

  return [...tasks]
    .flatMap((task) => {
      const launch = candidate(fold, task);

      return launch &&
        !isStale(fold, launch.record, taskSection(plan, task)) &&
        !editedSince(launch.record.data.base.seq, task)
        ? [{ task, finished: present(launch.finished, "finished record").seq }]
        : [];
    })
    .toSorted(
      (left, right) =>
        left.finished - right.finished || left.task.localeCompare(right.task)
    );
};

/** Whether `checked` proves the live tree: every plan check has a pass there or a waiver by name, and the pass is later than the last landed task and any fix or test cleanup after it. A plan with no command, or no landed task, needs no proof. */
const landedTreeProven = (
  fold: Fold,
  openedSeq: number,
  checks: readonly string[],
  checked: unknown
) => {
  const lastDone = fold.records.findLast(
    (record) => record.seq > openedSeq && isPhase(record, "integrate", "done")
  );

  if (!lastDone || checks.length === 0) {
    return true;
  }

  const tree = verifiedLiveTree(checked);

  if (tree === undefined) {
    return false;
  }

  const lastFix = fold.records.findLast(
    (record) =>
      record.seq > lastDone.seq &&
      isPhase(record, "integrate", "fix", "test-cleanup")
  );

  const { missing, passed } = commandStates(fold, checks, {
    headTree: tree,
    testedTree: tree,
  });

  return (
    missing.length === 0 &&
    passed.every(({ seq }) => seq > (lastFix ?? lastDone).seq)
  );
};

/** Names the next finished candidate to land; `checked` is the check result of the call, if it ran any. */
const landHint = (view: HintView, checked?: unknown) => {
  const { fold, manifest } = view;
  const integration = runningIntegration(view);
  const plan = integration && loadPlan(fold, manifest);

  const next =
    plan && landedTreeProven(fold, integration.seq, plan.checks, checked)
      ? landable(fold, plan)[0]
      : undefined;

  return (
    next &&
    formatHint(
      `Land ${next.task} — help worktree land — worktree land ${next.task} --session <session>`
    )
  );
};

export const checkRunHint: HintRule = (view) => landHint(view, view.value);

export const landRunHint: HintRule = (view) =>
  landHint(view, isRecord(view.value) ? view.value["check"] : undefined);

export const reviewRunHint: HintRule = (view) => {
  const bound = confirmedBinding(view);

  return bound && completedReviewHint(view.value, bound);
};

/** A user confirm before any bind starts the Scope Round; it reads no artifact hash, since a confirmed spec has no bind yet. */
const startsScopeRound = (fold: Fold) => {
  const last = fold.records.at(-1);

  return last?.kind === "confirm" && last.by === "user" && !binding(fold);
};

export const lintRunHint: HintRule = (view) => {
  const step = isRecord(view.value) ? view.value["confirm"] : undefined;

  return isRecord(step) &&
    step["deduped"] === false &&
    startsScopeRound(view.fold)
    ? SCOPE_ROUND
    : landHint(view);
};

/** The hint of the record that this append added. */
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

/** A current approval starts the writer of a bound plan, or the increment seeding of a design-only bind. */
const approvalHint = (view: HintView) => {
  const bound =
    view.fold.records.at(-1)?.kind === "approval"
      ? approvedBinding(view)
      : undefined;

  if (bound?.plan !== undefined) {
    return "Start writer — help worktree create — worktree create <task> --brief --host <platform> --session <session>";
  }

  return bound?.design === undefined
    ? undefined
    : "Seed increments — help status show — status show --resume --session <session>";
};

export const ledgerAppendHint: HintRule = (view) => {
  const deduped = isRecord(view.value) && view.value["deduped"] === true;

  return (
    (deduped ? undefined : freshRecordHint(view)) ??
    approvalHint(view) ??
    landHint(view)
  );
};

/** A created worktree needs its brief, or the launch of the brief it already has. */
export const worktreeCreateHint: HintRule = (view) => {
  const { value, session } = view;
  const task = isRecord(value) ? value["task"] : undefined;
  const briefPath = isRecord(value) ? value["briefPath"] : undefined;

  if (typeof task !== "string" || !runningIntegration(view)) {
    return landHint(view);
  }

  return typeof briefPath === "string"
    ? boundedHint(
        (file) =>
          `Launch writer — help worktree create — launch the writer on ${file} under <session>`,
        briefInSession(session, briefPath),
        "<briefPath>"
      )
    : boundedHint(
        (name) =>
          `Render brief — help brief render — brief render ${name} --session <session> --host <platform>`,
        task,
        "<task>"
      );
};

export const worktreeDeliverHint: HintRule = (view) => {
  const { value } = view;

  return isRecord(value) &&
    (value["committed"] === true || value["noop"] === true) &&
    runningIntegration(view)
    ? "Complete report — help report complete — report complete --session <session>"
    : landHint(view);
};

export const reportCompleteHint: HintRule = (view) =>
  landedDelivery(view.fold) && runningIntegration(view)
    ? "Clean up worktrees — help worktree cleanup — worktree cleanup --session <session>"
    : landHint(view);

/** The bounded one-line next step of a call, or undefined when its contract sets no hint, it failed, it waits for a native slot, or the session waits for the user. `read` runs only for a call that can have a hint. */
export const stepHint = (
  rule: false | HintRule | undefined,
  { ok, reason }: { ok: boolean; reason?: string | undefined },
  read: () => HintView
) => {
  let hint: string | undefined;

  if (rule !== false && ok && reason !== "native-pending") {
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
