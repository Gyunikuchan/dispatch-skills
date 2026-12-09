// Platform registry: one declarative spec per platform over the shared runner.

import type { PlatformId } from "../lib/platform-registry.ts";
import { agy } from "./agy.ts";
import { claude } from "./claude.ts";
import { codex } from "./codex.ts";
import { copilot } from "./copilot.ts";
import { opencode } from "./opencode.ts";
import type { SpecOf } from "./types.ts";

export const SPECS = {
  claude,
  agy,
  copilot,
  opencode,
  codex,
} as const satisfies { readonly [K in PlatformId]: SpecOf<K> };
