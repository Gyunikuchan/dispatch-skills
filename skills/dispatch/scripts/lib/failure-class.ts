// Why a delegate run failed. Pure on purpose: `policy` imports it, under the same rule as `platform-registry.ts`.

interface FailureRule {
  /** Where the cascade goes: the voice's next model or mode, past the voice, or out of the run. */
  disposition: "cascade" | "skip-voice" | "terminal-run";
  /** Two rounds of it send a slot to its reserve: the CLI returns nothing, has no launchable binary or model, or stays silent until its window ends. */
  slotSkip?: true;
  /** After a resume it may only mean that the session is gone, so the slot asks once more in a fresh one. */
  resumeRetry?: true;
}

export const FAILURE_RULES = {
  quota: { disposition: "cascade" },
  "context-overflow": { disposition: "cascade", resumeRetry: true },
  // No slotSkip: a slot recovers once its login works.
  auth: { disposition: "cascade" },
  "model-not-found": { disposition: "cascade", slotSkip: true },
  "cli-outdated": { disposition: "cascade" },
  "model-not-loaded": { disposition: "cascade" },
  "sandbox-unsupported": { disposition: "skip-voice" },
  "not-found": { disposition: "cascade", slotSkip: true, resumeRetry: true },
  timeout: { disposition: "cascade", slotSkip: true },
  buffer: { disposition: "cascade" },
  "empty-output": { disposition: "cascade", slotSkip: true, resumeRetry: true },
  capacity: { disposition: "cascade" },
  refusal: { disposition: "cascade", resumeRetry: true },
  "no-report": { disposition: "cascade" },
  blocked: { disposition: "cascade" },
  truncated: { disposition: "cascade" },
  "launch-error": { disposition: "cascade", resumeRetry: true },
  integrity: { disposition: "terminal-run" },
  config: { disposition: "terminal-run" },
} as const satisfies Readonly<Record<string, FailureRule>>;

export type FailureClass = keyof typeof FAILURE_RULES;

export type SlotSkipClass = {
  [C in FailureClass]: (typeof FAILURE_RULES)[C] extends { slotSkip: true }
    ? C
    : never;
}[FailureClass];

export const isFailureClass = (value: unknown): value is FailureClass =>
  typeof value === "string" && Object.hasOwn(FAILURE_RULES, value);

export const isSlotSkipClass = (value: unknown): value is SlotSkipClass =>
  isFailureClass(value) && "slotSkip" in FAILURE_RULES[value];

export const retriesAfterResume = (cls: FailureClass) =>
  "resumeRetry" in FAILURE_RULES[cls];
