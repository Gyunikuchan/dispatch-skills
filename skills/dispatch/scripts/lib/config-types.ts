// The config as every reader sees it: canonical platform keys, checked entries and filled defaults. Pure on purpose:
// `policy` imports it, under the same rule as `platform-registry.ts`; `config.ts` parses a file into it.

import type { JsonValue } from "./json.ts";
import type { LevelMap } from "./level.ts";
import { isPlatformId } from "./platform-registry.ts";
import type { PlatformId } from "./platform-registry.ts";

export type PlatformMap<T> = Readonly<Partial<Record<PlatformId, T>>>;

/** The entries in written order, which `Object.entries` types by plain strings. */
export const platformEntries = <T>(map: PlatformMap<T>) =>
  Object.entries(map).filter((entry): entry is [PlatformId, T] =>
    isPlatformId(entry[0])
  );

/** Only an invalid config omits `model`. */
export interface TargetEntry {
  model?: string | readonly string[];
  effort?: string;
}

export interface ReasoningEntry {
  targets: readonly LevelMap<TargetEntry>[];
  nativeSubagentsOnly: boolean;
  /** Set exactly for a platform whose runner accepts the setting. */
  sandbox?: boolean;
}

export interface LaunchEntry {
  models: readonly string[];
  effort: string | null;
}

export interface UtilityEntry extends LaunchEntry {
  contextLimit: number;
}

export interface WrapUpEntry {
  floorMs: number;
  softCapMs?: number;
  peerGraceFactor?: number;
  peerGraceMinMs?: number;
}

export const REVIEWER_ORDERS = [
  "config-order",
  "diversity-deep",
  "diversity-broad",
] as const;

export type ReviewerOrder = (typeof REVIEWER_ORDERS)[number];

/** Only an invalid config, or `delegate run`, omits `targets` or `rounds`. */
export interface PhasePolicy {
  targets?: LevelMap<number | "all">;
  rounds?: LevelMap<number>;
  only?: readonly PlatformId[];
  wrapUp?: LevelMap<WrapUpEntry | false> | false;
  order?: ReviewerOrder;
}

export const PHASES = ["plan-review", "code-review"] as const;

export type PhaseName = (typeof PHASES)[number];

export type Phases = Readonly<Partial<Record<PhaseName, PhasePolicy>>>;

export interface DispatchConfig {
  diagnostics: boolean;
  writeConcurrency: number;
  reasoning: PlatformMap<ReasoningEntry>;
  coding: PlatformMap<LevelMap<LaunchEntry>>;
  utility: PlatformMap<UtilityEntry>;
  phases: Phases;
  /** The rate overrides as written: `pricing.ts` owns their shape, and a fault there is a warning. */
  pricing?: JsonValue;
}
