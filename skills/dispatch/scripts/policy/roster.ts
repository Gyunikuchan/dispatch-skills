// Review roster (spec §6.5 step 1, §14): level → phase policy (`targets`, `only`) → pins → orchestrator
// demotion in config order → `-m`/`-e` collapse → native marking → reserves.

import { LEVELS } from "../lib/level.ts";
import type { Level } from "../lib/level.ts";
import {
  normalizePlatform,
  SANDBOX_PLATFORMS,
} from "../lib/platform-registry.ts";

/** One launch slot that the policy, level, host and pins select. */
export interface RosterSlot {
  slot: string;
  platform: string;
  index: number;
  model?: string | readonly string[];
  effort?: string;
  sandbox?: boolean;
  native: boolean;
  reserve: boolean;
}

// SECTION: Sparse level maps

export type LevelMap<T> = Partial<Record<Level, T>>;

/** Exact level, else the nearest defined below, else the lowest defined above. */
const selectLevel = (defined: readonly Level[], level: Level) => {
  const requested = LEVELS.indexOf(level);

  const ordered = [...defined].toSorted(
    (a, b) => LEVELS.indexOf(a) - LEVELS.indexOf(b)
  );

  return (
    ordered.findLast((item) => LEVELS.indexOf(item) <= requested) ??
    ordered.find((item) => LEVELS.indexOf(item) > requested)
  );
};

export const resolveLevel = <T>(
  map: LevelMap<T> | undefined,
  level: Level
): T | undefined => {
  if (map === undefined) {
    return undefined;
  }

  const chosen = selectLevel(
    LEVELS.filter((item) => map[item] !== undefined),
    level
  );

  return chosen === undefined ? undefined : map[chosen];
};

// SECTION: Utility tier

export interface SubagentEntry {
  model: string | string[];
  effort?: string;
}

export interface ResolvedSubagent {
  models: string[];
  effort: string | null;
}

export const resolveSubagent = (entry: SubagentEntry) => ({
  models: typeof entry.model === "string" ? [entry.model] : entry.model,
  effort: entry.effort ?? null,
});

export type UtilityEntry = SubagentEntry & { "context-limit": number };

export type ResolvedUtility = ResolvedSubagent & { contextLimit: number };

/** Per canonical platform: its utility entry; independent of run level. */
export const resolveUtility = (utility: Record<string, UtilityEntry>) =>
  Object.fromEntries(
    Object.entries(utility).flatMap(([key, entry]) =>
      typeof entry["context-limit"] === "number"
        ? [
            [
              normalizePlatform(key),
              {
                ...resolveSubagent(entry),
                contextLimit: entry["context-limit"],
              },
            ],
          ]
        : []
    )
  );

// SECTION: Pins

export type Pins =
  | { kind: "platforms"; keys: readonly string[] }
  | { kind: "count"; count: number }
  | { kind: "all" };

/** Parses `(a,b)`, `(3)`, or `(all)`; a count or `all` must stand alone. */
export const parsePins: (text: string) => Pins = (text) => {
  const inner = /^\(\s*(?<rg1>.*?)\s*\)$/u.exec(text.trim())?.[1];

  if (inner === undefined || !inner) {
    throw new Error(`Pins must be (a,b), (<count>), or (all); got ${text}`);
  }

  const items = inner
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

  const special = items.some(
    (item) => /^-?\d+$/u.test(item) || item.toLowerCase() === "all"
  );

  if (special) {
    if (items.length > 1) {
      throw new Error(
        `A count or "all" pin must stand alone: ${items.join(", ")}`
      );
    }

    const only = items[0] ?? "";

    if (only.toLowerCase() === "all") {
      return { kind: "all" };
    }

    const count = Number(only);

    if (!Number.isSafeInteger(count) || count < 1) {
      throw new Error("A count pin must be a positive integer");
    }

    return { kind: "count", count };
  }

  return {
    kind: "platforms",
    keys: [...new Set(items.map(normalizePlatform))],
  };
};

// SECTION: Roster

interface TargetEntry {
  model?: string | readonly string[];
  effort?: string;
}

export interface ReasoningEntry {
  targets?: readonly LevelMap<TargetEntry>[];
  nativeSubagentsOnly?: boolean;
  sandbox?: boolean;
}

export interface WrapUpEntry {
  floorMs: number;
  softCapMs: number;
  peerGraceFactor?: number;
  peerGraceMinMs?: number;
}

export type WrapUpPolicy = Required<WrapUpEntry>;

export interface PhasePolicy {
  targets?: LevelMap<number | "all">;
  rounds?: LevelMap<number>;
  only?: readonly string[];
  wrapUp?: LevelMap<WrapUpEntry | false> | false;
}

const WRAP_UP_DEFAULTS: LevelMap<WrapUpEntry | false> = {
  low: { floorMs: 240_000, softCapMs: 480_000 },
  medium: { floorMs: 360_000, softCapMs: 720_000 },
  high: false,
};

/** The early wrap-up numbers at `level`, or null when it is off there. */
export const resolveWrapUp = (
  policy: PhasePolicy | undefined,
  level: Level
): WrapUpPolicy | null => {
  if (policy?.wrapUp === false) {
    return null;
  }

  const entry = resolveLevel({ ...WRAP_UP_DEFAULTS, ...policy?.wrapUp }, level);

  return typeof entry === "object"
    ? { peerGraceFactor: 1.5, peerGraceMinMs: 120_000, ...entry }
    : null;
};

/**
 * The phase value at `level`: an exact `0` disables the phase there, otherwise the nearest non-zero entry or `defaultValue`.
 * Zero entries never cascade to other levels, so a sparse `{ low: 0 }` leaves every higher level at the default.
 */
export const resolvePhaseValue = <T extends number | "all">(
  map: LevelMap<T> | undefined,
  level: Level,
  defaultValue: number
): T | number => {
  if (map?.[level] === 0) {
    return 0;
  }

  const nonZero: LevelMap<T> = {};

  for (const item of LEVELS) {
    const value = map?.[item];

    if (value !== undefined && value !== 0) {
      nonZero[item] = value;
    }
  }

  return resolveLevel(nonZero, level) ?? defaultValue;
};

/** Plan and design approval is skipped only when the exact level's `plan-review` targets entry is `0`. */
export const planApprovalRequired = (
  policy: PhasePolicy | undefined,
  level: Level
) => resolvePhaseValue(policy?.targets, level, 1) !== 0;

/** Code review is required exactly when `resolveRoster` staffs a round: the unpinned `rounds` and `targets` values at `level` are both nonzero. */
export const codeReviewRequired = (
  policy: PhasePolicy | undefined,
  level: Level
) =>
  resolvePhaseValue(policy?.rounds, level, 1) !== 0 &&
  resolvePhaseValue(policy?.targets, level, 1) !== 0;

interface Overrides {
  model?: string;
  effort?: string;
}

export interface Orchestrator {
  platform: string;
}

export interface RosterInput {
  level: Level;
  reasoning: Readonly<Record<string, ReasoningEntry>>;
  /** Absent → standalone default: one target, one round. */
  policy?: PhasePolicy;
  pins?: Pins | null;
  overrides?: Overrides;
  orchestrator: Orchestrator | null;
  /** Unpinned selection keeps only live platforms; absent means every platform is live. */
  liveness?: Readonly<Record<string, boolean>>;
  /** Unpinned selection drops a sandboxed platform marked false; absent means every platform is supported. */
  sandboxSupported?: Readonly<Record<string, boolean>>;
}

export interface Underfill {
  host: string | null;
  configured: number | "all";
  resolved: number;
  excluded: string[];
  sandboxUnsupported?: string[];
}

/** `underfill` is present when native-only platforms were excluded, sandbox-unsupported platforms were dropped or breadth fell short of a numeric configuration. */
export interface Roster {
  rounds: number;
  targets: readonly RosterSlot[];
  reserves: readonly RosterSlot[];
  underfill?: Underfill;
}

type Candidate = Omit<RosterSlot, "slot" | "index" | "reserve">;

const candidates = (input: RosterInput) => {
  const only = input.policy?.only
    ? new Set(input.policy.only.map(normalizePlatform))
    : null;

  return Object.entries(input.reasoning).flatMap(([key, delegate]) => {
    const platform = normalizePlatform(key);

    if (only && !only.has(platform)) {
      return [];
    }

    const sandbox = SANDBOX_PLATFORMS.has(platform)
      ? (delegate.sandbox ?? true)
      : undefined;

    return (delegate.targets ?? []).map((map) => {
      const entry = resolveLevel(map, input.level) ?? {};

      const candidate: Candidate = {
        platform,
        native: delegate.nativeSubagentsOnly === true,
      };

      if (entry.model !== undefined) {
        candidate.model = entry.model;
      }

      if (entry.effort !== undefined) {
        candidate.effort = entry.effort;
      }

      if (sandbox !== undefined) {
        candidate.sandbox = sandbox;
      }

      return candidate;
    });
  });
};

/** Alternatives first, then the orchestrator platform; config order preserved. */
const demote = (
  list: readonly Candidate[],
  orchestrator: Orchestrator | null
) => {
  if (!orchestrator) {
    return [...list];
  }

  const own = (item: Candidate) => item.platform === orchestrator.platform;

  return [...list.filter((item) => !own(item)), ...list.filter(own)];
};

/** `-m`/`-e` collapse each platform to its first candidate carrying the override. */
const collapse = (
  list: readonly Candidate[],
  overrides: Overrides | undefined
) => {
  if (overrides?.model === undefined && overrides?.effort === undefined) {
    return [...list];
  }

  const seen = new Set<string>();

  return list.flatMap((item) => {
    if (seen.has(item.platform)) {
      return [];
    }

    seen.add(item.platform);
    const next: Candidate = { ...item };

    if (overrides.model !== undefined) {
      next.model = overrides.model;
    }

    if (overrides.effort !== undefined) {
      next.effort = overrides.effort;
    }

    return [next];
  });
};

/** Positional identity `${platform}[${index}]`, counted per platform across targets then reserves. */
const identify = (
  targets: readonly Candidate[],
  reserves: readonly Candidate[]
) => {
  const counters = new Map<string, number>();

  const slot = (reserve: boolean) => (item: Candidate) => {
    const index = counters.get(item.platform) ?? 0;
    counters.set(item.platform, index + 1);
    const id = `${item.platform}[${index}]`;

    return { ...item, slot: id, index, reserve };
  };

  return [targets.map(slot(false)), reserves.map(slot(true))];
};

/** Whether `platform` is the host's own, so a native subagent answers its slots. */
export const hostOwns = (
  host: Pick<Orchestrator, "platform"> | null,
  platform: string
) =>
  host !== null &&
  normalizePlatform(platform) === normalizePlatform(host.platform);

/** How `slot` launches: a native-only slot has no CLI, and the host answers its own platform's slots with a native subagent before any CLI. */
export const slotRoute = (
  slot: Pick<RosterSlot, "platform" | "native">,
  host: Pick<Orchestrator, "platform"> | null
) => {
  if (slot.native) {
    return "native-only";
  }

  return hostOwns(host, slot.platform) ? "native-first" : "cli";
};

const resolveWanted = (input: RosterInput, pins: Pins | null) => {
  if (pins?.kind === "all") {
    return "all";
  }

  if (pins?.kind === "count") {
    return pins.count;
  }

  return resolvePhaseValue(input.policy?.targets, input.level, 1);
};

const isLive = (
  item: Candidate,
  explicit: boolean,
  liveness: RosterInput["liveness"],
  hostPlatform: string | null
) =>
  explicit ||
  liveness === undefined ||
  liveness[item.platform] === true ||
  item.native ||
  item.platform === hostPlatform;

const isBlocked = (
  item: Candidate,
  explicit: boolean,
  hostPlatform: string | null,
  sandboxSupported: RosterInput["sandboxSupported"]
) =>
  !explicit &&
  !item.native &&
  item.platform !== hostPlatform &&
  item.sandbox === true &&
  sandboxSupported?.[item.platform] === false;

const underfillFor = (
  host: string | null,
  configured: number | "all",
  resolved: number,
  excluded: string[],
  sandboxUnsupported: string[],
  short: boolean
) =>
  excluded.length > 0 || short || sandboxUnsupported.length > 0
    ? {
        host,
        configured,
        resolved,
        excluded,
        ...(sandboxUnsupported.length > 0 && { sandboxUnsupported }),
      }
    : undefined;

export const resolveRoster = (input: RosterInput): Roster => {
  const rounds = resolvePhaseValue(input.policy?.rounds, input.level, 1);
  const pins = input.pins ?? null;
  const wanted = resolveWanted(input, pins);

  // `targets: 0` disables the phase like `rounds: 0`, unless a pin overrides breadth.
  if (rounds <= 0 || (!pins && wanted === 0)) {
    return { rounds: 0, targets: [], reserves: [] };
  }

  const orchestrator = input.orchestrator
    ? {
        ...input.orchestrator,
        platform: normalizePlatform(input.orchestrator.platform),
      }
    : null;

  // A native-subagents-only platform serves only as the orchestrator's own native subagents.
  const all = candidates(input);

  const usable = all.filter(
    (item) => !item.native || item.platform === orchestrator?.platform
  );

  if (pins?.kind === "platforms") {
    const unknown = pins.keys.filter(
      (key) => !usable.some((item) => item.platform === key)
    );

    if (unknown.length > 0) {
      throw new Error(`Pinned platform not available: ${unknown.join(", ")}`);
    }

    const pinned = pins.keys.flatMap((key) =>
      usable.filter((item) => item.platform === key)
    );

    const [targets = []] = identify(collapse(pinned, input.overrides), []);

    return { rounds, targets, reserves: [] };
  }

  const explicit = pins !== null;
  const hostPlatform = orchestrator?.platform ?? null;

  const live = usable.filter((item) =>
    isLive(item, explicit, input.liveness, hostPlatform)
  );

  const blocked = (item: Candidate) =>
    isBlocked(item, explicit, hostPlatform, input.sandboxSupported);

  const ordered = collapse(
    demote(
      live.filter((item) => !blocked(item)),
      orchestrator
    ),
    input.overrides
  );

  const count =
    wanted === "all" ? ordered.length : Math.min(wanted, ordered.length);

  const [targets = [], reserves = []] = identify(
    ordered.slice(0, count),
    ordered.slice(count)
  );

  const excluded = [
    ...new Set(
      all
        .filter(
          (item) => item.native && item.platform !== orchestrator?.platform
        )
        .map((item) => item.platform)
    ),
  ];

  const short = wanted !== "all" && count < wanted;

  const sandboxUnsupported = [
    ...new Set(live.filter(blocked).map((item) => item.platform)),
  ];

  const underfill = underfillFor(
    orchestrator?.platform ?? null,
    wanted,
    count,
    excluded,
    sandboxUnsupported,
    short
  );

  return { rounds, targets, reserves, ...(underfill && { underfill }) };
};
