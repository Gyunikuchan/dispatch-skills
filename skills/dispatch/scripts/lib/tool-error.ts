import type { JsonObject } from "./json.ts";

interface Refusal {
  /** `toolkit.md` documents the exit classes. */
  readonly exit: 1 | 2 | 3 | 4;
  /** Whether the host could have avoided the refusal by checking a documented precondition before the call; H8 counts these. Waits, faults, work outcomes and user-gate stops are not avoidable. */
  readonly avoidable: boolean;
}

export const REFUSALS = {
  "approval-stale": { exit: 1, avoidable: true },
  "design-approval-pending": { exit: 1, avoidable: false },
  "increment-not-ready": { exit: 1, avoidable: false },
  "increment-not-seeded": { exit: 1, avoidable: false },
  "increment-unsafe": { exit: 1, avoidable: false },
  "invalid-input": { exit: 1, avoidable: true },
  "invalid-record": { exit: 1, avoidable: true },
  "invalid-review-fix": { exit: 1, avoidable: true },
  "missing-key": { exit: 1, avoidable: true },
  "no-change": { exit: 1, avoidable: false },
  usage: { exit: 1, avoidable: true },
  "user-only": { exit: 1, avoidable: true },
  "config-invalid": { exit: 2, avoidable: false },
  fault: { exit: 2, avoidable: false },
  "key-conflict": { exit: 2, avoidable: true },
  "ledger-corrupt": { exit: 2, avoidable: false },
  "review-corrupt": { exit: 2, avoidable: false },
  "review-failed": { exit: 2, avoidable: false },
  "state-unreadable": { exit: 2, avoidable: false },
  "lock-held": { exit: 3, avoidable: false },
  "already-integrated": { exit: 4, avoidable: false },
  "baseline-pending": { exit: 4, avoidable: true },
  "caller-detached": { exit: 4, avoidable: false },
  "caller-dirty": { exit: 4, avoidable: true },
  "caller-moved": { exit: 4, avoidable: true },
  "candidate-pending": { exit: 4, avoidable: false },
  "checks-required": { exit: 4, avoidable: false },
  "commit-differs": { exit: 4, avoidable: false },
  "commit-failed": { exit: 4, avoidable: false },
  "coverage-decision": { exit: 4, avoidable: false },
  "coverage-required": { exit: 4, avoidable: false },
  "findings-pending": { exit: 4, avoidable: true },
  "criteria-unmet": { exit: 4, avoidable: false },
  "delivered-content-changed": { exit: 4, avoidable: false },
  "escalation-open": { exit: 4, avoidable: false },
  "fix-review-lite-required": { exit: 4, avoidable: true },
  "follow-up-empty": { exit: 4, avoidable: true },
  "host-sandboxed": { exit: 4, avoidable: false },
  "integration-dirty": { exit: 4, avoidable: false },
  "intent-change": { exit: 4, avoidable: false },
  "integration-pending": { exit: 4, avoidable: false },
  "legacy-session": { exit: 4, avoidable: false },
  "level-unapproved": { exit: 4, avoidable: false },
  "lint-errors": { exit: 4, avoidable: false },
  "missing-approval": { exit: 4, avoidable: false },
  "missing-confirmation": { exit: 4, avoidable: false },
  "missing-worktree": { exit: 4, avoidable: true },
  "move-pending": { exit: 4, avoidable: false },
  "no-candidate": { exit: 4, avoidable: true },
  "no-changes": { exit: 4, avoidable: false },
  "no-integration": { exit: 4, avoidable: true },
  "no-open-launch": { exit: 4, avoidable: true },
  "no-pending-integration": { exit: 4, avoidable: true },
  "nothing-to-review": { exit: 4, avoidable: false },
  "out-of-scope": { exit: 4, avoidable: true },
  "plan-review-open": { exit: 4, avoidable: true },
  "prerequisite-pending": { exit: 4, avoidable: true },
  "recovery-blocked": { exit: 4, avoidable: false },
  "reopen-required": { exit: 4, avoidable: true },
  "review-ceiling": { exit: 4, avoidable: false },
  "review-confirmation-required": { exit: 4, avoidable: false },
  "review-required": { exit: 4, avoidable: true },
  "staged-changes": { exit: 4, avoidable: true },
  "stale-candidate": { exit: 4, avoidable: false },
  "stale-worktree": { exit: 4, avoidable: true },
  "submit-pending": { exit: 4, avoidable: false },
  "story-required": { exit: 4, avoidable: true },
  "sync-conflict": { exit: 4, avoidable: false },
  "sync-pending": { exit: 4, avoidable: false },
  "sync-review-required": { exit: 4, avoidable: true },
  "target-moved": { exit: 4, avoidable: false },
  undelivered: { exit: 4, avoidable: false },
  "unrecorded-change": { exit: 4, avoidable: true },
  "unresolved-conflict": { exit: 4, avoidable: false },
  "unsupported-entry": { exit: 4, avoidable: false },
  "unsupported-sparse": { exit: 4, avoidable: false },
  "verification-required": { exit: 4, avoidable: true },
  "writer-open": { exit: 4, avoidable: true },
  "wrong-task": { exit: 4, avoidable: true },
} as const satisfies Record<string, Refusal>;

export type RefusalReason = keyof typeof REFUSALS;

/** The reasons that only a returned reply carries: exit 0 marks an answer that the host acts on, and 4 one that must stop a chained command. */
const OUTCOMES = {
  conflict: { exit: 0 },
  "integration-abandoned": { exit: 0 },
  "integrity-drift": { exit: 0 },
  "integrity-fault": { exit: 0 },
  "probe-failed": { exit: 0 },
  "cleanup-incomplete": { exit: 2 },
  "delegate-failed": { exit: 2 },
  "checks-failed": { exit: 4 },
  "diagnostics-failed": { exit: 4 },
  dirty: { exit: 4 },
  mutated: { exit: 4 },
  "native-pending": { exit: 4 },
} as const satisfies Record<string, { readonly exit: 0 | Refusal["exit"] }>;

/** Every reason that a reply with `ok: false` can carry. */
export const REPLY_REASONS = { ...REFUSALS, ...OUTCOMES } as const;

export type ReplyReason = keyof typeof REPLY_REASONS;

/** The part of a combined action that a reply names in `step` and at the head of its summary. */
export type StepName =
  | "check"
  | "edit"
  | "fix-review-lite"
  | "integrate"
  | "note"
  | "review"
  | "submit";

export class ToolError extends Error {
  readonly exit: number;
  readonly reason: RefusalReason;
  readonly step: StepName | undefined;
  /** A ledger record to fill and append; the CLI returns it as `value.skeleton` and ends the summary with it. */
  readonly skeleton: JsonObject | undefined;
  constructor(
    reason: RefusalReason,
    message: string,
    step?: StepName,
    skeleton?: JsonObject
  ) {
    super(message);
    this.name = "ToolError";
    this.exit = REFUSALS[reason].exit;
    this.reason = reason;
    this.step = step;
    this.skeleton = skeleton;
  }
}
