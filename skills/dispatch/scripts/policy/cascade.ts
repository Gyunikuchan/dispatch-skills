// Delegate failure cascade (ADR 0001): model array inside one voice, then the platform-declared mode cascade.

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

  // Auth and quota failures too: models maintain independent quotas (ADR 0001).
  if (position.model + 1 < models.length) {
    return { model: position.model + 1, mode: position.mode };
  }

  return modeCascadeOn.includes(cls) && position.mode + 1 < modes.length
    ? { model: 0, mode: position.mode + 1 }
    : null;
};
