import path from "node:path";

import { strictlyWithin } from "../lib/fs-ext.ts";
import { isRecord } from "../lib/json.ts";
import type { Manifest } from "../lib/session.ts";
import { toPosixPath } from "./domain/relative-path.ts";
import { skipsCheckEvidence, strictEvidence } from "./evidence.ts";
import type { Phases } from "./handler.ts";
import {
  integrationRecord,
  landedDelivery,
  pendingIntegration,
  pendingSync,
} from "./integration-state.ts";
import { confirmGate, gate, levelGate } from "./ledger.ts";
import { present } from "./narrow.ts";
import { clipBytes } from "./output.ts";
import { checks, loadPlan, taskCriteria, taskSection } from "./plan-view.ts";
import { isPhase, latest, openEscalations } from "./records.ts";
import type { Fold, Hashes, LedgerRecord } from "./records.ts";
import { candidate, isStale } from "./writers.ts";

export const HINT_MAX_BYTES = 240;

export interface StepHintInput {
  fold: Fold;
  current: Hashes;
  action: string;
  result: { ok: boolean; reason?: string | undefined; value: unknown };
  session?: string;
  manifest?: Manifest;
  phases: Phases;
  /** The host's `coding` launch line at a level; absent or undefined omits the level-change hint. */
  codingLaunch?: (level: unknown) => string | undefined;
}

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
        row["exit"] === 0 &&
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
const briefInSession = (session: string | undefined, briefPath: string) =>
  session !== undefined && strictlyWithin(session, briefPath)
    ? toPosixPath(path.relative(session, briefPath))
    : "";

const worktreeCreateHint = (value: unknown, session: string | undefined) => {
  const task = isRecord(value) ? value["task"] : undefined;
  const briefPath = isRecord(value) ? value["briefPath"] : undefined;

  if (typeof task !== "string") {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the hint and skipped branches.
    return undefined;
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

const bindHolds = (bind: LedgerRecord, key: string) => {
  const value = bind.data?.[key];

  return typeof value === "string" && value !== "";
};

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
const reviewRunHint = (value: unknown, bind: LedgerRecord) => {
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

  if (bindHolds(bind, "plan")) {
    return "Review clean — help status show — status show --resume --session <session>";
  }

  return bindHolds(bind, "design")
    ? "Review clean — help approval — present the design for user approval"
    : // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the skipped and hint branches.
      undefined;
};

/** Derives a bounded one-line advisory next-step hint from the post-write fold and current hashes. */
// oxlint-disable-next-line eslint/complexity -- hint branches per gate outcome, escalation presence, and bind state.
export const stepHint = ({
  fold,
  current,
  action,
  result,
  session,
  manifest,
  phases,
  codingLaunch,
}: StepHintInput) => {
  // Row 1: failed calls and native-pending pauses omit hints.
  if (!result.ok || result.reason === "native-pending") {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the skipped and hint branches.
    return undefined;
  }

  // Row 2: actions whose contract sets `hint: false` never reach this pass.
  // Row 3: open escalations block downstream guidance until resolved.
  if (openEscalations(fold).length > 0) {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the skipped and hint branches.
    return undefined;
  }

  // Row 4: unapproved extreme run level requires user selection.
  if (!levelGate(fold).allowed) {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the skipped and hint branches.
    return undefined;
  }

  const last = fold.records.at(-1);
  const deduped = isRecord(result.value) && result.value["deduped"] === true;

  // Row 4a: a level change names the coding tier at the new level, since `session init` prints no per-level table.
  if (action === "ledger append" && !deduped && last?.kind === "level") {
    const { level } = last.data;

    const previous = fold.records.findLast(
      (record) => record.kind === "level" && record.seq < last.seq
    );

    const launch =
      previous?.data["level"] === level ? undefined : codingLaunch?.(level);

    if (launch !== undefined) {
      // oxlint-disable-next-line typescript/no-base-to-string -- the level record data is a schema-validated scalar.
      return formatHint(`Coding tier at ${String(level)} — ${launch}`);
    }
  }

  // Row 4b: a new user confirm before any bind starts the Scope Round; it reads no artifact hash, since a confirmed spec has no bind yet.
  const bind = latest(fold, "bind");

  const step = isRecord(result.value) ? result.value["confirm"] : undefined;

  if (
    (action === "ledger append"
      ? !deduped
      : action === "lint run" && isRecord(step) && step["deduped"] === false) &&
    last?.kind === "confirm" &&
    last.by === "user" &&
    !bind
  ) {
    return SCOPE_ROUND;
  }

  // Row 5: bind precedes review and implementation hints.
  if (!bind) {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the skipped and hint branches.
    return undefined;
  }

  // Row 6: intent confirmation gate precedes review and implementation hints.
  if (!confirmGate(fold, current.spec).allowed) {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the skipped and hint branches.
    return undefined;
  }

  // Review rows precede the bind-review and task rows; no row means no hint.
  if (action === "review run") {
    return reviewRunHint(result.value, bind);
  }

  // Row 7: freshly appended non-deduped plan/design bind after level selection, with no subsequent approval or ruling.
  const boundTarget: unknown =
    last?.kind === "bind"
      ? // oxlint-disable-next-line typescript/prefer-nullish-coalescing, typescript/strict-boolean-expressions -- an empty plan path falls through to the design path.
        last.data?.["plan"] || last.data?.["design"]
      : undefined;

  if (
    action === "ledger append" &&
    !deduped &&
    latest(fold, "level") &&
    last?.kind === "bind" &&
    typeof boundTarget === "string" &&
    boundTarget.length > 0 &&
    !fold.records.some(
      (record) =>
        (record.kind === "approval" || record.kind === "ruling") &&
        record.seq > last.seq
    )
  ) {
    return boundedHint(renderReview, boundTarget, "<artifact>");
  }

  // Row 8: full gate (approval + non-intent edit chain).
  if (!gate(fold, current, phases["plan-review"]).allowed) {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the skipped and hint branches.
    return undefined;
  }

  // Row 8b: a fresh approval starts the writer for a bound plan, or the increment seeding for a design-only bind.
  if (action === "ledger append" && last?.kind === "approval") {
    if (bindHolds(bind, "plan")) {
      return "Start writer — help worktree create — worktree create <task> --brief --host <platform> --session <session>";
    }

    if (bindHolds(bind, "design")) {
      return "Seed increments — help status show — status show --resume --session <session>";
    }
  }

  // Row 9: bound plan and opened integration worktree precede implementation hints.
  const integration = integrationRecord(fold);

  if (
    typeof bind?.data?.["plan"] !== "string" ||
    bind.data["plan"] === "" ||
    integration === undefined
  ) {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the skipped and hint branches.
    return undefined;
  }

  // Row 10: closed integration emits no hint.
  const integratePhase: unknown = latest(fold, "integrate")?.data?.phase;

  if (integratePhase === "closed") {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the skipped and hint branches.
    return undefined;
  }

  // Row 11: pending integration conflict, in-progress pick or pending caller sync requires orchestrator decision.
  if (pendingIntegration(fold) || pendingSync(fold)) {
    // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the skipped and hint branches.
    return undefined;
  }

  // Row 12: a created worktree needs its brief or its launch; a landed delivery needs the report.
  if (action === "worktree create") {
    const created = worktreeCreateHint(result.value, session);

    if (created !== undefined) {
      return created;
    }
  }

  if (
    action === "worktree deliver" &&
    isRecord(result.value) &&
    (result.value["committed"] === true || result.value["noop"] === true)
  ) {
    return "Complete report — help report complete — report complete --session <session>";
  }

  // Row 13: report complete after a landed delivery points to worktree cleanup.
  if (action === "report complete" && landedDelivery(fold)) {
    return formatHint(
      "Clean up worktrees — help worktree cleanup — worktree cleanup --session <session>"
    );
  }

  // Row 14: non-stale finished candidate ready after the last integrated task's automated criteria have passing clean check evidence on the verified check run tree after its done record and any fix or test-cleanup.
  const tasks = [
    ...new Set(
      fold.records
        .filter((record) => record.kind === "writer")
        // oxlint-disable-next-line typescript/no-base-to-string -- record data fields are schema-validated scalars; stringification renders their scalar text.
        .map((record) => String(record.data["task"]))
    ),
  ];

  const candidates = tasks.flatMap((task) => {
    const launch = candidate(fold, task);

    return launch ? [{ task, launch }] : [];
  });

  if (candidates.length > 0) {
    if (session === undefined || session === "" || manifest === undefined) {
      // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the skipped and hint branches.
      return undefined;
    }

    try {
      const plan = loadPlan(fold, manifest);

      const lastDone = fold.records.findLast(
        (record) =>
          record.seq > integration.seq && isPhase(record, "integrate", "done")
      );

      if (lastDone) {
        const taskCritIds = new Set(
          // oxlint-disable-next-line typescript/no-base-to-string -- record data fields are schema-validated scalars; stringification renders their scalar text.
          taskCriteria(plan, String(lastDone.data["task"] ?? ""))
        );

        const autoChecks = checks(plan).filter(
          (check) =>
            taskCritIds.has(check.criterion) && !skipsCheckEvidence(check)
        );

        if (autoChecks.length > 0) {
          if (action !== "check run" && action !== "worktree land") {
            // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the skipped and hint branches.
            return undefined;
          }

          // Land nests the check run value under `check`.
          const liveTree = verifiedLiveTree(
            action === "worktree land" && isRecord(result.value)
              ? result.value["check"]
              : result.value
          );

          if (liveTree === undefined || liveTree === "") {
            // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the skipped and hint branches.
            return undefined;
          }

          const lastFix = fold.records.findLast(
            (record) =>
              record.seq > lastDone.seq &&
              isPhase(record, "integrate", "fix", "test-cleanup")
          );

          const minSeq = lastFix?.seq ?? lastDone.seq;
          const evs = autoChecks.map((check) => strictEvidence(fold, check));

          if (
            evs.some(
              (ev) => !ev || ev.seq <= minSeq || ev.data["tree"] !== liveTree
            )
          ) {
            // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the skipped and hint branches.
            return undefined;
          }
        }
      }

      const hasPlanOrTaskEdit = (baseSeq: number, task: string) =>
        fold.records.some(
          (record) =>
            record.kind === "edit" &&
            record.seq > baseSeq &&
            (record.data["artifact"] === "plan" ||
              (Array.isArray(record.data["affects"]) &&
                record.data["affects"].includes(task)))
        );

      const nonStale = candidates
        .filter(({ task, launch }) => {
          if (isStale(fold, launch.record, taskSection(plan, task))) {
            return false;
          }

          const base: unknown = launch.record.data["base"];

          return !hasPlanOrTaskEdit(
            Number(isRecord(base) ? base["seq"] : undefined),
            task
          );
        })
        .toSorted(
          (left, right) =>
            present(left.launch.finished, "finished record").seq -
              present(right.launch.finished, "finished record").seq ||
            left.task.localeCompare(right.task)
        );

      const [first] = nonStale;

      if (first) {
        const chosen = first.task;

        return formatHint(
          `Land ${chosen} — help worktree land — worktree land ${chosen} --session <session>`
        );
      }
    } catch {
      // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the hint and skipped branches.
      return undefined;
    }
  }

  // Row 15: default omit for all remaining states.
  // oxlint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps consistent-return satisfied across the hint and skipped branches.
  return undefined;
};
