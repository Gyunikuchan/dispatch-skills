// Why a delegate run failed. Pure on purpose: `policy` imports it, under the same rule as `platform-registry.ts`.

export const FAILURE_CLASSES = [
  "quota",
  "context-overflow",
  "auth",
  "model-not-found",
  "cli-outdated",
  "model-not-loaded",
  "sandbox-unsupported",
  "not-found",
  "timeout",
  "buffer",
  "empty-output",
  "capacity",
  "refusal",
  "no-report",
  "blocked",
  "truncated",
  "launch-error",
  "integrity",
  "config",
] as const;

export type FailureClass = (typeof FAILURE_CLASSES)[number];

/** The classes that send a slot to its reserve after two rounds: it returns nothing, has no launchable binary or model, or stays silent until its window ends. `auth` stays out so a slot recovers once its login works. */
export const SLOT_SKIP_CLASSES = [
  "empty-output",
  "not-found",
  "model-not-found",
  "timeout",
] as const satisfies readonly FailureClass[];

export type SlotSkipClass = (typeof SLOT_SKIP_CLASSES)[number];

export const isSlotSkipClass = (value: unknown): value is SlotSkipClass =>
  SLOT_SKIP_CLASSES.some((cls) => cls === value);
