import type { JsonObject } from "./json.ts";

/** The exit class of every reason that is not a gate refusal; `toolkit.md` documents the classes. */
const EXIT_CLASSES = {
  1: [
    "approval-stale",
    "increment-not-ready",
    "increment-not-seeded",
    "increment-unsafe",
    "invalid-input",
    "invalid-record",
    "invalid-review-fix",
    "design-approval-pending",
    "missing-key",
    "no-change",
    "usage",
    "user-only",
  ],
  2: [
    "config-invalid",
    "fault",
    "key-conflict",
    "ledger-corrupt",
    "review-corrupt",
    "review-failed",
    "state-unreadable",
  ],
  3: ["lock-held"],
};

const GATE_EXIT = 4;

const EXIT_CODES = new Map(
  Object.entries(EXIT_CLASSES).flatMap(([exit, reasons]) =>
    reasons.map((reason) => [reason, Number(exit)] as const)
  )
);

export class ToolError extends Error {
  readonly exit: number;
  readonly reason: string;
  readonly step: string | undefined;
  /** A ledger record to fill and append; the CLI returns it as `value.skeleton` and ends the summary with it. */
  readonly skeleton: JsonObject | undefined;
  constructor(
    reason: string,
    message: string,
    step?: string,
    skeleton?: JsonObject
  ) {
    super(message);
    this.name = "ToolError";
    this.exit = EXIT_CODES.get(reason) ?? GATE_EXIT;
    this.reason = reason;
    this.step = step;
    this.skeleton = skeleton;
  }
}
