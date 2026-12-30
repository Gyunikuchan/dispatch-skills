import fs from "node:fs";
import path from "node:path";

import type { Phases } from "../lib/config-types.ts";
import { strictlyWithin, toPosixPath } from "../lib/fs-ext.ts";
import type { Level } from "../lib/level.ts";
import type { Manifest } from "../lib/session.ts";
import type { createWorktree } from "./brief.ts";
import type { checkAction } from "./check.ts";
import { canonical } from "./contained-path.ts";
import type { deliver } from "./deliver.ts";
import { parentPin, parseHeader } from "./domain/document-lint.ts";
import { structuralLines } from "./domain/markdown-structure.ts";
import { commandStates } from "./evidence.ts";
import type { drop, reopen } from "./follow-up.ts";
import { confirmGate, gate, levelGate } from "./gates.ts";
import type { Handler } from "./handler.ts";
import {
  completionRecorded,
  integrationClosed,
  integrationRecord,
  takesFollowUp,
} from "./integration-state.ts";
import type { land } from "./land.ts";
import type { ledgerAppend } from "./ledger-command.ts";
import { currentHashes } from "./ledger.ts";
import type { lintRun } from "./lint-command.ts";
import type { OwedRound } from "./lite-debt.ts";
import { present } from "./narrow.ts";
import { clipBytes } from "./output.ts";
import { integrationHold } from "./pending-guards.ts";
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
import { boundReviews } from "./review-binding.ts";
import { openArtifactReview } from "./review-resume.ts";
import { reviewDirectory, savedRounds } from "./review-state.ts";
import type { reviewRun } from "./review.ts";
import type { squash } from "./squash.ts";
import { candidate, isStale } from "./writer-state.ts";

export const HINT_MAX_BYTES = 240;

/** What `H` returns when a hint can follow it. */
export type ReplyValue<H extends Handler> = Exclude<
  Awaited<ReturnType<H>>,
  { ok: false }
>["value"];

export interface HintView<Value = unknown> {
  readonly fold: Fold;
  readonly current: Hashes;
  readonly value: Value;
  readonly args: readonly string[];
  readonly session: string;
  readonly manifest: Manifest;
  readonly phases: Phases;
  /** Undefined omits the level-change hint. */
  readonly codingLaunch: (level: Level) => string | undefined;
}

/** A reply's hint, alone or with a ledger record to send, whose empty strings the agent must fill in. */
type Hint = string | ReturnType<typeof offer>;

export type HintRule<H extends Handler = Handler> = {
  // oxlint-disable-next-line typescript/method-signature-style -- a method compares its parameter loosely, so one contract table can hold the rules of different handlers.
  rule(view: HintView<ReplyValue<H>>): Hint | undefined;
}["rule"];

const formatHint = (text: string) =>
  clipBytes(text.replaceAll(/[\r\n]+/gu, " "), HINT_MAX_BYTES);

const renderReview = (targetArg: string) =>
  `Run review — review run ${targetArg} --session <session> [--pins <pins>]`;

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
  'brief explorer --objective "<objective>" --questions "<questions>" --output-path <path> --session <session>';

const SCOPE_ROUND = `Scope Round map — wait for it, update it if the reply changed the spec; launch only if none started — ${EXPLORER_CALL}`;
const GROUND = `Ground — ${EXPLORER_CALL}`;

export const sessionInitHint = (reused: boolean) =>
  reused ? "Resume session — status show --resume --session <session>" : GROUND;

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
          ? `Record step-back — fill every ruling ${FIX_VALUES} and the step-back ruling, then ledger append ${file} --session <session>`
          : `Adjudicate findings — fill every ruling ${FIX_VALUES}, then ledger append ${file} --session <session>`,
      rulingsFile,
      "<rulingsFile>",
      HINT_MAX_BYTES - reserve
    );

    return owed === undefined ? hint : withOwedClause(hint, owed);
  }

  // NOTE: the owed round is behind this one, so no lite brief can address it; a clean round has no findings hint to keep.
  if (owed !== undefined) {
    return formatHint(
      `Fix-review-lite owed — skip a text-only round: brief fix-review-lite --skip --reason "<reason>" --session <session>; owed ${owed.review} round ${owed.round}`
    );
  }

  return bound.plan === undefined
    ? undefined
    : "Review clean — status show --resume --session <session>";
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

/** A landed delivery still counts, because its report and cleanup follow. */
const runningIntegration = (view: HintView) => {
  const { fold } = view;
  const hold = integrationHold(fold);

  return approvedBinding(view)?.plan === undefined ||
    integrationClosed(fold) ||
    (hold && hold.state !== "landed")
    ? undefined
    : integrationRecord(fold);
};

// SECTION: Records that a hint hands over

/** The next ledger position keys the record, so no earlier one holds its key. */
const offer = (
  { lastSeq }: Fold,
  hint: string,
  record: { kind: string; by: string; quote?: ""; data: object }
) => ({
  hint,
  record: { ...record, key: `${record.kind}:${lastSeq + 1}` },
});

const bindOffer = ({
  fold,
  manifest,
  args: [target = ""],
  value: { kind, errors, warnings },
}: HintView<ReplyValue<typeof lintRun>>): Hint | undefined => {
  const bound = binding(fold);

  if (
    (kind !== "plan" && kind !== "design") ||
    errors.length > 0 ||
    (bound?.plan ?? bound?.[kind]) !== undefined
  ) {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied.
    return undefined;
  }

  const root = canonical(manifest.repositoryRoot);
  const file = canonical(target);

  const pin = parentPin(
    parseHeader(structuralLines(fs.readFileSync(file, "utf-8")))
  );

  const spec = bound?.spec ?? (pin?.kind === "spec" ? pin.path : undefined);

  return spec !== undefined &&
    strictlyWithin(root, file) &&
    confirmGate(fold, currentHashes(root, { spec }).spec).allowed
    ? offer(
        fold,
        `Bind — ${warnings.length > 0 ? "weigh the warnings, then " : ""}save record to a file, then ledger append <file> --session <session>`,
        {
          kind: "bind",
          by: "orchestrator",
          data: {
            spec,
            ...(bound?.design !== undefined && { design: bound.design }),
            [kind]: toPosixPath(path.relative(root, file)),
          },
        }
      )
    : undefined;
};

const APPROVAL_CLAUSE =
  "; append record only after the user approves this version, with the user's own words in quote";

const APPROVAL_ROOM = HINT_MAX_BYTES - Buffer.byteLength(APPROVAL_CLAUSE);

/** Adds the approval record to `hint` while approval is the next step. */
const withApproval = (
  view: HintView,
  hint: Hint | undefined
): Hint | undefined => {
  const { fold, current, manifest, phases, session } = view;
  const bound = confirmedBinding(view);
  const document = bound && boundReviews(bound, manifest.repositoryRoot).at(0);

  // A plan's approval is asked as its review starts; a design's review ends first. An increment's parent owns its approval.
  if (
    typeof hint === "object" ||
    !document ||
    !latest(fold, "level") ||
    manifest.increment !== undefined ||
    gate(fold, current, phases["plan-review"]).allowed ||
    (document.kind === "design" &&
      savedRounds(reviewDirectory(session, document.review)).length === 0) ||
    openArtifactReview(view, fold, document.kind) !== null
  ) {
    return hint;
  }

  return offer(
    fold,
    `${clipBytes(hint ?? "Approval — save record to a file, ledger append <file> --session <session>", APPROVAL_ROOM)}${APPROVAL_CLAUSE}`,
    { kind: "approval", by: "user", quote: "", data: current }
  );
};

const changes = (count: number) => `${count} change${count === 1 ? "" : "s"}`;

/** The offer words the trigger exactly, because the guide of the follow-up listens for it. */
const FINALISE = '"finalise the walkthrough"';

// SECTION: Hint rules

const landable = (fold: Fold, plan: ReturnType<typeof loadPlan>) => {
  const tasks = new Set(rowsOf(fold, "writer").map(({ data }) => data.task));

  return [...tasks]
    .flatMap((task) => {
      const launch = candidate(fold, task);

      return launch && !isStale(fold, launch.record, taskSection(plan, task))
        ? [{ task, finished: launch.finished.seq }]
        : [];
    })
    .toSorted((left, right) => left.finished - right.finished);
};

const landedTreeProven = (fold: Fold, checks: readonly string[]) => {
  if (checks.length === 0 || rowsOf(fold, "integrate", "done").length === 0) {
    return true;
  }

  const lastCommit = present(
    rowsOf(fold, "integrate").findLast(
      (row) => recordedHead(row) !== undefined
    ),
    "the record of the last integration commit"
  );

  // The newest record stands for the live tree, so a run before the last commit or one that left the tree unclean proves nothing.
  const newest = rowsOf(fold, "evidence").at(-1);

  if (
    newest === undefined ||
    newest.seq < lastCommit.seq ||
    !newest.data.clean ||
    newest.data.before !== newest.data.after
  ) {
    return false;
  }

  const { tree } = newest.data;

  const { missing, passed } = commandStates(fold, checks, {
    headTree: tree,
    testedTree: tree,
  });

  return (
    missing.length === 0 && passed.every(({ seq }) => seq > lastCommit.seq)
  );
};

const landHint = (view: HintView) => {
  const { fold, manifest } = view;

  const plan =
    runningIntegration(view) && !integrationHold(fold)
      ? loadPlan(fold, manifest)
      : undefined;

  const next =
    plan && landedTreeProven(fold, plan.checks)
      ? landable(fold, plan)[0]
      : undefined;

  return (
    next &&
    formatHint(
      `Land ${next.task} — worktree land ${next.task} --session <session>`
    )
  );
};

export const checkRunHint: HintRule<typeof checkAction> = (view) =>
  landHint(view);

export const landRunHint: HintRule<typeof land> = (view) => landHint(view);

export const reviewRunHint: HintRule<typeof reviewRun> = (view) => {
  const bound = confirmedBinding(view);
  const hint = bound && completedReviewHint(view.value, bound);

  return "findingsCount" in view.value ? withApproval(view, hint) : hint;
};

/** A confirmed spec has no bind yet, so this reads no artifact hash. */
const startsScopeRound = (fold: Fold) => {
  const last = fold.records.at(-1);

  return last?.kind === "confirm" && !binding(fold);
};

export const verifierBriefHint: HintRule = () =>
  "Close the cycle — after the lead returns, fill head, reason and open (accepted unfixed issue IDs, else []) in value.record, add its later claims files to claims, save it, then ledger append <file> --session <session>";

export const lintRunHint: HintRule<typeof lintRun> = (view) => {
  const step = "confirm" in view.value ? view.value.confirm : undefined;

  return step?.deduped === false && startsScopeRound(view.fold)
    ? SCOPE_ROUND
    : (bindOffer(view) ?? landHint(view));
};

const freshRecordHint = (view: HintView): Hint | undefined => {
  const { fold, codingLaunch } = view;
  const last = fold.records.at(-1);

  if (last?.kind === "bind" && !latest(fold, "level")) {
    return offer(
      fold,
      'Set level — fill data.level in record (xhigh and max also need by "user" and the user\'s quote), save it to a file, then ledger append <file> --session <session>',
      { kind: "level", by: "orchestrator", data: { level: "" } }
    );
  }

  // A level change names the coding tier at the new level, since `session init` prints no per-level table.
  if (last?.kind === "level") {
    const { level } = last.data;

    const previous = rowsOf(fold, "level").at(-2);

    const launch =
      previous?.data.level === level ? undefined : codingLaunch(level);

    return launch === undefined
      ? undefined
      : formatHint(`Coding tier at ${level} — ${launch}`);
  }

  const target =
    last?.kind === "bind" && confirmedBinding(view)
      ? (last.data.plan ?? last.data.design)
      : undefined;

  if (target !== undefined) {
    return boundedHint(renderReview, target, "<artifact>", APPROVAL_ROOM);
  }

  return startsScopeRound(fold) ? SCOPE_ROUND : undefined;
};

const approvalHint = (view: HintView) => {
  const bound =
    view.fold.records.at(-1)?.kind === "approval"
      ? approvedBinding(view)
      : undefined;

  if (bound?.plan !== undefined) {
    return "Start writer — worktree create <task> --brief --session <session>";
  }

  return bound?.design === undefined
    ? undefined
    : "Seed increments — status show --resume --session <session>";
};

export const ledgerAppendHint: HintRule<typeof ledgerAppend> = (view) => {
  const behind =
    "pendingSteering" in view.value ? view.value.pendingSteering : 0;

  if (behind > 0) {
    return formatHint(
      `Tell the user: the page is ${changes(behind)} behind, steering can go on, and ${FINALISE} updates it before it is shared`
    );
  }

  const hint =
    (view.value.deduped ? undefined : freshRecordHint(view)) ??
    approvalHint(view) ??
    landHint(view);

  return view.value.deduped ? hint : withApproval(view, hint);
};

export const worktreeCreateHint: HintRule<typeof createWorktree> = (view) => {
  const { value, session } = view;

  if (!runningIntegration(view)) {
    return landHint(view);
  }

  return "briefPath" in value
    ? boundedHint(
        (file) =>
          `Launch writer — launch the writer on ${file} under <session>`,
        briefInSession(session, value.briefPath),
        "<briefPath>"
      )
    : boundedHint(
        (name) => `Render brief — brief render ${name} --session <session>`,
        value.task,
        "<task>"
      );
};

const COMPLETE_REPORT = "Complete report — report complete --session <session>";

const CLEAN_UP = "Clean up worktrees — worktree cleanup --session <session>";

export const worktreeDeliverHint: HintRule<typeof deliver> = (view) => {
  const { value } = view;

  return (value.committed || ("noop" in value && value.noop)) &&
    runningIntegration(view)
    ? COMPLETE_REPORT
    : landHint(view);
};

export const worktreeReopenHint: HintRule<typeof reopen> = ({ value }) => {
  const change = `Change ${value.path} under <session> — worktree commit --reason "<reason>" --session <session>`;

  // A commit joins at the reopening only, so one that was left out needs a drop first.
  return formatHint(
    value.reused !== true && value.othersTotal > 0
      ? `${change}; one of others can join before any change: worktree drop --reason "<reason>", then worktree reopen --include <commit>`
      : change
  );
};

/** A drop returns the session to its delivered state, completed or not. */
export const worktreeDropHint: HintRule<typeof drop> = ({ fold }) =>
  completionRecorded(fold) ? CLEAN_UP : COMPLETE_REPORT;

/** The page names the replaced commits until the report is complete again. */
export const worktreeSquashHint: HintRule<typeof squash> = () =>
  COMPLETE_REPORT;

export const reportCompleteHint: HintRule<typeof reportComplete> = (view) => {
  if (
    integrationHold(view.fold)?.state !== "landed" ||
    !runningIntegration(view)
  ) {
    return landHint(view);
  }

  const { value, fold, manifest } = view;
  const behind = "pendingSteering" in value ? value.pendingSteering : 0;

  const state = behind > 0 ? `the page is ${changes(behind)} behind, ` : "";

  const offered = takesFollowUp(fold, manifest)
    ? `; end the final report with one line: ${state}steering can go on, ${FINALISE} updates the page before sharing`
    : "";

  const squash =
    "squash" in value
      ? `; offer to squash ${value.squash.commits} commits (help worktree squash)`
      : "";

  return formatHint(`${CLEAN_UP}${offered}${squash}`);
};

export const stepHint = (
  rule: false | HintRule | undefined,
  ok: boolean,
  read: () => HintView
) => {
  let hint: Hint | undefined;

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
