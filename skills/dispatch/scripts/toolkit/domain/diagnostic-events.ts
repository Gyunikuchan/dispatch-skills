import type { FailureClass } from "../../lib/failure-class.ts";
import { MAX_RESPONSE_AGENTS } from "../../lib/usage/rows.ts";
import { DELIVERY_REASONS } from "./delivery-reasons.ts";

/** Diagnostic id grammar: the capture and diagnostics modules mint these ids, and the sanitizer accepts exactly these shapes. */
export const SUBJECT_ID = /^[a-f0-9]{16}$/u;
const REVIEW_KEY_FORM = "review-[a-f0-9]{16}";
export const REVIEW_KEY = new RegExp(`^${REVIEW_KEY_FORM}$`, "u");

/** An issue of one review generation: `<review key>/<round>/g<generation>/<issue id>`. */
export const YIELD_ISSUE_KEY = new RegExp(
  `^${REVIEW_KEY_FORM}/[0-9]{1,6}/g[0-9]{1,6}/[A-Za-z0-9._-]{1,40}$`,
  "u"
);

export const yieldIssueKeyOf = (
  review: string,
  round: number,
  generation: number,
  issue: string
) => `${review}/${round}/g${generation}/${issue}`;

export const DELEGATE_AGENT = /^delegate-(?:child-)?[a-f0-9]{16}$/u;
export const DELEGATE_CHILD_PREFIX = "delegate-child-";

const REVIEW_PREFIX = "review-";

export const reviewKey = (subject: string) => `${REVIEW_PREFIX}${subject}`;

export const reviewSubjectOf = (key: string) => key.slice(REVIEW_PREFIX.length);

export const UNRECORDED_NAME = "unavailable";

export const delegateAgentId = (child: boolean, hash: string) =>
  `${child ? DELEGATE_CHILD_PREFIX : "delegate-"}${hash}`;

export const isActorAgent = (value: string) => {
  const serial = /^actor-(?<n>[1-9]\d*)$/u.exec(value)?.groups?.["n"];

  return serial !== undefined && Number(serial) <= MAX_RESPONSE_AGENTS;
};

/** Event state vocabularies: the event types derive from them and the sanitizer accepts exactly them. */
export const ROUTING_STATES = [
  "next-model",
  "next-mode",
  "reserve",
  "stop",
] as const;

export const NATIVE_STATES = [
  "pending",
  "completed",
  "invalid",
  "failed",
] as const;

export const SLOT_STATES = ["done", "native", "failed"] as const;

/** One launch attempt; `outcome` is `ok` or a failure class. */
export type DiagnosticEvent = {
  subject: string;
  slot: string;
  platform?: string;
  model?: string;
  effort?: string;
  attempt: number;
  targetSlot?: string;
} & (
  | { kind: "validation"; outcome: string; surface: "cli" | "native" }
  | {
      kind: "routing";
      cls?: FailureClass;
      state: (typeof ROUTING_STATES)[number];
    }
  | {
      kind: "native";
      state: (typeof NATIVE_STATES)[number];
      replay?: boolean;
    }
  | {
      kind: "slot";
      cls?: FailureClass;
      state: (typeof SLOT_STATES)[number];
      replay?: boolean;
    }
);

/**
 * Refusals a host could have avoided by checking a documented precondition before the call: the
 * refusal-reason set for capture and H8. Waits, faults, work outcomes and user-gate stops are excluded.
 * A reason outside this set is not counted; only the delivery reasons are checked for completeness.
 */
export const REFUSED_REQUESTS: ReadonlySet<string> = new Set([
  // Input
  "invalid-input",
  "invalid-record",
  "invalid-review-fix",
  "usage",
  "key-conflict",
  "missing-key",
  // Record authority
  "approval-stale",
  "user-only",
  // Call order
  "out-of-scope",
  "plan-review-open",
  "unrecorded-change",
  "wrong-task",
  "no-open-launch",
  "no-candidate",
  "no-pending-integration",
  "no-integration",
  "prerequisite-pending",
  "caller-dirty",
  "caller-moved",
  "staged-changes",
  "stale-worktree",
  "writer-open",
  "missing-worktree",
  // Delivery gates
  ...Object.entries(DELIVERY_REASONS).flatMap(([reason, avoidable]) =>
    avoidable ? [reason] : []
  ),
]);
