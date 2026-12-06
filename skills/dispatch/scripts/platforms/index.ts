// Platform registry: one declarative spec per platform over the shared runner.

import { agy } from "./agy.ts";
import { claude } from "./claude.ts";
import { codex } from "./codex.ts";
import { copilot } from "./copilot.ts";
import { opencode } from "./opencode.ts";
import type { PlatformId, PlatformSpec } from "./types.ts";

export const SPECS: Readonly<Record<PlatformId, PlatformSpec>> = {
  claude,
  agy,
  copilot,
  opencode,
  codex,
};

export const isPlatformId = (value: string): value is PlatformId =>
  Object.hasOwn(SPECS, value);
