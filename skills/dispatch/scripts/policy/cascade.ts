// Delegate failure cascade (spec §6.4, ADR 0001): model array inside one voice, then the platform-declared mode cascade.

import { FAILURE_RULES } from "../lib/failure-class.ts";
import type { FailureClass } from "../lib/failure-class.ts";

/** Indexes into a voice's configured models and its platform's launch modes. */
export interface Position {
  model: number;
  mode: number;
}

interface VoiceShape {
  models: readonly unknown[];
  modes: readonly unknown[];
  /** Classes the platform declares mode-cascadable (agy: quota/context-overflow/…; copilot: quota). */
  modeCascadeOn: readonly FailureClass[];
}

/** Where the voice launches after `cls` failed at `position`; `null` ends the voice. */
export const nextPosition = (
  position: Position,
  cls: FailureClass,
  { models, modes, modeCascadeOn }: VoiceShape
): Position | null => {
  if (FAILURE_RULES[cls].disposition !== "cascade") {
    return null;
  }

  // Every failure, auth and quota included, tries the next alias of the voice (ADR 0001): models maintain independent quotas.
  if (position.model + 1 < models.length) {
    return { model: position.model + 1, mode: position.mode };
  }

  return modeCascadeOn.includes(cls) && position.mode + 1 < modes.length
    ? { model: 0, mode: position.mode + 1 }
    : null;
};
