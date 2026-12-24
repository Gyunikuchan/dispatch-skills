// Review roster: level → phase policy (`targets`, `only`) → pins → the phase's
// `order` → `-m`/`-e` collapse → count cut → reserves.

import type {
  PhasePolicy,
  PlatformMap,
  ReasoningEntry,
  ReviewerOrder,
  WrapUpEntry,
} from "../lib/config-types.ts";
import { LEVELS } from "../lib/level.ts";
import type { Level, LevelMap } from "../lib/level.ts";
import { normalizePlatform } from "../lib/platform-registry.ts";
import type { PlatformId } from "../lib/platform-registry.ts";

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

export type WrapUpPolicy = Required<Omit<WrapUpEntry, "softCapMs">> &
  Pick<WrapUpEntry, "softCapMs">;

const WRAP_UP_DEFAULT: WrapUpEntry = { floorMs: 900_000 };

const WRAP_UP_DEFAULTS: LevelMap<WrapUpEntry | false> = {
  low: WRAP_UP_DEFAULT,
  medium: WRAP_UP_DEFAULT,
  high: WRAP_UP_DEFAULT,
};

/** Null when the early wrap-up is off at `level`. */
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
 * The phase value at `level`: an exact `0` disables the phase there, otherwise the nearest non-zero entry or 1.
 * Zero entries never cascade to other levels, so a sparse `{ low: 0 }` leaves every higher level at the default.
 */
const phaseValue = <T extends number | "all">(
  map: LevelMap<T> | undefined,
  level: Level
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

  return resolveLevel(nonZero, level) ?? 1;
};

const phasePlan = (policy: PhasePolicy | undefined, level: Level) => {
  const rounds = phaseValue(policy?.rounds, level);
  const targets = phaseValue(policy?.targets, level);

  return { rounds, targets, runs: rounds !== 0 && targets !== 0 };
};

/** Plan and design approval is skipped only when the exact level's `plan-review` targets entry is `0`. */
export const planApprovalRequired = (
  policy: PhasePolicy | undefined,
  level: Level
) => phasePlan(policy, level).targets !== 0;

/** Code review is required exactly when `resolveRoster` staffs an unpinned round. */
export const codeReviewRequired = (
  policy: PhasePolicy | undefined,
  level: Level
) => phasePlan(policy, level).runs;

export interface Overrides {
  model?: string;
  effort?: string;
}

export interface RosterInput {
  level: Level;
  reasoning: PlatformMap<ReasoningEntry>;
  /** Absent → standalone default: one target, one round. */
  policy?: PhasePolicy | undefined;
  pins?: Pins | null;
  overrides?: Overrides;
  host: PlatformId | null;
  /** Unpinned selection keeps only live platforms; absent means every platform is live. */
  liveness?: Readonly<Record<string, boolean>> | undefined;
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
  const only = input.policy?.only;

  return Object.entries(input.reasoning).flatMap(([platform, delegate]) =>
    only && !only.some((key) => key === platform)
      ? []
      : delegate.targets.map((map): Candidate => ({
          platform,
          native: delegate.nativeSubagentsOnly,
          ...resolveLevel(map, input.level),
          ...(delegate.sandbox !== undefined && { sandbox: delegate.sandbox }),
        }))
  );
};

const demote = (list: readonly Candidate[], host: PlatformId | null) => {
  const own = (item: Candidate) => hostOwns(host, item.platform);

  return [...list.filter((item) => !own(item)), ...list.filter(own)];
};

/** Every value keeps one platform's targets in written order, because `platform[index]` slot identity counts them by position. */
const arrange = (
  list: readonly Candidate[],
  host: PlatformId | null,
  order: ReviewerOrder = "config-order"
) => {
  if (order === "config-order") {
    return list;
  }

  const hostLast = demote(list, host);

  if (order === "diversity-deep") {
    return hostLast;
  }

  const taken = new Map<string, number>();

  // Round robin: the stable sort keeps the platform sequence inside each turn.
  return hostLast
    .map((item) => {
      const turn = taken.get(item.platform) ?? 0;
      taken.set(item.platform, turn + 1);

      return { item, turn };
    })
    .toSorted((a, b) => a.turn - b.turn)
    .map(({ item }) => item);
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

export const hostOwns = (host: PlatformId | null, platform: string) =>
  platform === host;

/** How `slot` launches: a native-only slot has no CLI, and the host answers its own platform's slots with a native subagent before any CLI. */
export const slotRoute = (
  slot: Pick<RosterSlot, "platform" | "native">,
  host: PlatformId | null
) => {
  if (slot.native) {
    return "native-only";
  }

  return hostOwns(host, slot.platform) ? "native-first" : "cli";
};

const pinnedBreadth = (pins: Pins | null) => {
  if (pins?.kind === "all") {
    return "all";
  }

  return pins?.kind === "count" ? pins.count : undefined;
};

const isLive = (
  item: Candidate,
  explicit: boolean,
  liveness: RosterInput["liveness"],
  host: PlatformId | null
) =>
  explicit ||
  liveness === undefined ||
  liveness[item.platform] === true ||
  item.native ||
  hostOwns(host, item.platform);

const isBlocked = (
  item: Candidate,
  explicit: boolean,
  host: PlatformId | null,
  sandboxSupported: RosterInput["sandboxSupported"]
) =>
  !explicit &&
  !item.native &&
  !hostOwns(host, item.platform) &&
  item.sandbox === true &&
  sandboxSupported?.[item.platform] === false;

export const sandboxBlockedPlatforms = (
  input: Pick<
    RosterInput,
    "level" | "reasoning" | "host" | "liveness" | "sandboxSupported"
  >
) => [
  ...new Set(
    candidates(input)
      .filter(
        (item) =>
          isLive(item, false, input.liveness, input.host) &&
          isBlocked(item, false, input.host, input.sandboxSupported)
      )
      .map((item) => item.platform)
  ),
];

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
  const {
    rounds,
    targets: breadth,
    runs,
  } = phasePlan(input.policy, input.level);

  const pins = input.pins ?? null;

  // A pin overrides breadth, so only `rounds: 0` turns a pinned phase off.
  if (pins ? rounds === 0 : !runs) {
    return { rounds: 0, targets: [], reserves: [] };
  }

  const wanted = pinnedBreadth(pins) ?? breadth;
  const { host } = input;

  const all = candidates(input);

  const usable = all.filter(
    (item) => !item.native || hostOwns(host, item.platform)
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

  const live = usable.filter((item) =>
    isLive(item, explicit, input.liveness, host)
  );

  const blocked = (item: Candidate) =>
    isBlocked(item, explicit, host, input.sandboxSupported);

  const ordered = collapse(
    arrange(
      live.filter((item) => !blocked(item)),
      host,
      input.policy?.order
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
        .filter((item) => item.native && !hostOwns(host, item.platform))
        .map((item) => item.platform)
    ),
  ];

  const short = wanted !== "all" && count < wanted;

  const sandboxUnsupported = explicit ? [] : sandboxBlockedPlatforms(input);

  const underfill = underfillFor(
    host,
    wanted,
    count,
    excluded,
    sandboxUnsupported,
    short
  );

  return { rounds, targets, reserves, ...(underfill && { underfill }) };
};
