import type { FailureClass } from "../../lib/failure-class.ts";
import { sha256 } from "../../lib/hash.ts";
import { REFUSALS } from "../../lib/tool-error.ts";
import { MAX_RESPONSE_AGENTS } from "../../lib/usage/folds.ts";

export const SUBJECT_ID = /^[a-f0-9]{16}$/u;

export const diagnosticSubject = (directory: string) =>
  sha256(directory).slice(0, 16);

const REVIEW_KEY_FORM = "review-[a-f0-9]{16}";
export const REVIEW_KEY = new RegExp(`^${REVIEW_KEY_FORM}$`, "u");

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
export const DELEGATE_PREFIX = "delegate-";
export const DELEGATE_CHILD_PREFIX = `${DELEGATE_PREFIX}child-`;

const REVIEW_PREFIX = "review-";

export const reviewKey = (subject: string) => `${REVIEW_PREFIX}${subject}`;

export const reviewSubjectOf = (key: string) => key.slice(REVIEW_PREFIX.length);

export const UNRECORDED_NAME = "unavailable";

export const delegateAgentId = (child: boolean, hash: string) =>
  `${child ? DELEGATE_CHILD_PREFIX : DELEGATE_PREFIX}${hash}`;

export const isActorAgent = (value: string) => {
  const serial = /^actor-(?<n>[1-9]\d*)$/u.exec(value)?.groups?.["n"];

  return serial !== undefined && Number(serial) <= MAX_RESPONSE_AGENTS;
};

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

export const nativeOutcomeOf = (state: (typeof NATIVE_STATES)[number]) =>
  state === "completed" ? "ok" : `native-${state}`;

export const SLOT_STATES = ["done", "native", "failed"] as const;

export const FOLLOW_UP_STATES = ["landed", "dropped", "open"] as const;

export type FollowUpState = (typeof FOLLOW_UP_STATES)[number];

/** `outcome` is `ok` or a failure class. */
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

export const REFUSED_REQUESTS: ReadonlySet<string> = new Set(
  Object.entries(REFUSALS).flatMap(([reason, { avoidable }]) =>
    avoidable ? [reason] : []
  )
);
