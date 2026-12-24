import type { DatabaseSync } from "node:sqlite";

import { hasText } from "../json.ts";
import {
  hasLimitedResponses,
  PLATFORMS,
  responseBasis,
} from "../platform-registry.ts";
import type { PlatformId } from "../platform-registry.ts";
import type { DispatchRole } from "./dispatch-role.ts";

export const HOST_ROLES = ["host", "subagent"] as const;

export const HOST_NOTES = [
  "subagents over size cap",
  "read budget reached",
  "too many candidates",
  "zstd unavailable",
  "unparsed lines",
  "unrecorded steps",
  "unreadable files",
  "unverified candidates",
] as const;

/** What a noted fault costs a read: `stopped` ends it, so later sessions are missing too; `partial` loses records; `unrecorded` loses only token counts, so the sums stay a lower bound. */
type ReadGap = "unrecorded" | "partial" | "stopped";

const NOTE_GAPS: Readonly<Record<HostNote, ReadGap>> = {
  "subagents over size cap": "partial",
  "read budget reached": "stopped",
  "too many candidates": "partial",
  "zstd unavailable": "partial",
  "unparsed lines": "partial",
  "unrecorded steps": "unrecorded",
  "unreadable files": "partial",
  "unverified candidates": "partial",
};

const GAP_ORDER: readonly ReadGap[] = ["stopped", "partial", "unrecorded"];

/** The worst gap that the notes state for one role, or for the whole read; undefined when they state none. */
export const readGap = (
  notes: HostNotes | undefined,
  role?: HostRole
): ReadGap | undefined =>
  GAP_ORDER.find((gap) =>
    HOST_NOTES.some(
      (name) =>
        NOTE_GAPS[name] === gap &&
        (role === undefined ? HOST_ROLES : [role]).some(
          (of) => notes?.[of]?.[name] !== undefined
        )
    )
  );

export const HOST_UNAVAILABLE = [
  "no adapter",
  "no host id",
  "invalid host id",
  "invalid session start",
  "host id file missing",
  "transcript over size cap",
  "zstd unavailable",
  "no usage records",
  "host id not captured",
  "read-error:ENOENT",
  "read-error:EACCES",
  "read-error:EPERM",
  "read-error:EBUSY",
  "read-error:EMFILE",
  "read-error:EUNKNOWN",
] as const;

export const STAGE_ORDER = [
  "spec",
  "design",
  "design review",
  "plan",
  "plan review",
  "implementation",
  "verification",
  "code review",
  "delegate",
] as const;

export type HostStage = (typeof STAGE_ORDER)[number];

export type HostRole = (typeof HOST_ROLES)[number];

const CACHE_COUNTER_KEYS = ["cacheRead", "cacheWrite"] as const;

export const BASE_OPTIONAL_COUNTER_KEYS = [
  ...CACHE_COUNTER_KEYS,
  "reasoning",
] as const;

export const OPTIONAL_COUNTER_KEYS = [
  ...CACHE_COUNTER_KEYS,
  "cacheWrite5m",
  "cacheWrite1h",
  "reasoning",
] as const;

export const COUNTER_KEYS = [
  "input",
  "output",
  ...OPTIONAL_COUNTER_KEYS,
] as const;

/** The counters without the cache-write lifetime split, which a store can leave out or state wrongly. */
export const BASE_COUNTER_KEYS = [
  "input",
  "output",
  ...BASE_OPTIONAL_COUNTER_KEYS,
] as const;

/** Activity counters: summed only when both sides report them, and dropped from stdout usage, which holds no trusted call counts. */
export const ACTIVITY_KEYS = ["turns", "toolCalls", "toolTurns"] as const;

export type ActivityKey = (typeof ACTIVITY_KEYS)[number];

/** `usage` without its activity counters; the destructure names every `ACTIVITY_KEYS` entry. */
export const withoutActivity = <T extends Partial<Record<ActivityKey, number>>>(
  usage: T
) => {
  const { turns: _t, toolCalls: _c, toolTurns: _tt, ...rest } = usage;

  return rest;
};

export type Counters = { input: number; output: number } & Partial<
  Record<(typeof OPTIONAL_COUNTER_KEYS)[number], number>
>;

export const BANDS = ["le100k", "le200k", "le272k", "gt272k"] as const;

type Band = (typeof BANDS)[number];

export type Bands = Partial<Record<Band, Counters>>;

export type BandedCounters = Counters & { bands?: Bands };

/** Calls that wrote cached content again: their count, the longest wait before one, and the rewritten tokens by the call's prompt-size band (`input` and `output` stay 0). */
export interface CacheRebuilds {
  count: number;
  longestWaitMs: number;
  bands: Bands;
}

export const MAX_RESPONSE_AGENTS = 32;

export const RESPONSE_STAGES = [...STAGE_ORDER, "unattributed"] as const;
export const RESPONSE_COVERAGES = ["complete", "partial", "unknown"] as const;

export const HOST_RESPONSE_BASES = PLATFORMS.map(responseBasis);

type HostResponseBasis = (typeof HOST_RESPONSE_BASES)[number];

/** The bases whose store cannot vouch for every response that it counts. */
export const LIMITED_RESPONSE_BASES: ReadonlySet<string> = new Set(
  PLATFORMS.filter(hasLimitedResponses).map(responseBasis)
);

type ResponseStage = (typeof RESPONSE_STAGES)[number];

export type ResponseCoverage = (typeof RESPONSE_COVERAGES)[number];

/** What the store itself proves about a call: its tokens, its place in the agent tree, its agent, and what it billed. */
export interface CallEvidence {
  tokens: ResponseCoverage;
  lineage: ResponseCoverage;
  actor: ResponseCoverage;
  billing: {
    coverage: ResponseCoverage;
    totalNanoAiu?: number;
    statuses?: string[];
    multipliers?: number[];
  };
}

export type ActorUsage = BandedCounters & {
  turns?: number;
  agent?: string;
  parent?: string;
  role: "host" | "delegate" | "subagent";
  model: string;
  effort: string | null;
  depth?: number;
  evidence: CallEvidence;
};

export interface DelegateResponse {
  role: "delegate" | "subagent";
  dispatchRole?: DispatchRole;
  basis: HostResponseBasis | "unavailable";
  coverage: ResponseCoverage;
  observed?: number;
  uncachedInput?: number;
  cacheWrite?: number;
  toolCalls?: number;
  toolTurns?: number;
  /** The platform's raw agent id; in memory only, so a writer drops it. */
  actor?: string;
}

export type DiagnosticModelUsage = Counters & {
  bands?: Bands;
  turns?: number;
  toolCalls?: number;
  toolTurns?: number;
};

/** The most models one launch names; a stored capture that names more reads as ambiguous. */
export const MAX_ACTUAL_MODELS = 8;

/** Counters of one launch or session with the models they belong to. */
export type MeasuredUsage = Counters & {
  evidence?: CallEvidence;
  actors?: ActorUsage[];
  actualModels?: string[];
  models?: Record<string, DiagnosticModelUsage>;
  actualEffort?: string | null;
  turns?: number;
  toolCalls?: number;
  toolTurns?: number;
};

/** Usage with its source: the platform's session store, or the CLI's own report on stdout. */
export type DiagnosticUsage = MeasuredUsage & { provenance: UsageSource };

/** Why a launched CLI invocation has no or incomplete measured usage; fixed enum so exception text never renders. */
export const COVERAGE_REASONS = [
  "no usage",
  "transcript unavailable",
  "invalid counters",
  "unverified zero",
  "unrecorded steps",
] as const;

export type CoverageReason = (typeof COVERAGE_REASONS)[number];

type UsageSource = "session" | "stdout";

export interface HostResponseAggregate {
  stage: ResponseStage;
  role: HostRole;
  agent?: string;
  dispatchRole?: DispatchRole;
  models?: Record<string, DiagnosticModelUsage>;
  basis: HostResponseBasis;
  coverage: ResponseCoverage;
  observed?: number;
  uncachedInput?: number;
  cacheWrite?: number;
  toolCalls?: number;
  toolTurns?: number;
}

/** One model call as its store records it; the root session's calls have the role `host`. */
export type ModelCall = Counters & {
  model: string;
  effort: string | null;
  /** The store names no model for this call, so `model` is the caller's or a placeholder. */
  modelAssumed?: true;
  role: HostRole;
  depth?: number;
  atMs: number;
  /** The time of the message's first record, when the store writes one message in several. */
  firstAtMs?: number;
  wholeSecond?: true;
  turns?: number;
  toolCalls?: number;
  toolTurns?: number;
  // Adapter-local identity, projected to an alias before returning facts.
  responseActor?: string;
  parentActor?: string;
  evidence?: CallEvidence;
  /** Its tokens count, but it is no response of its agent. A call of another context has 0 turns; a repeated record of one response has none. */
  skipResponse?: true;
  /** A call of the advisor model that the main model made inside its own turn. */
  advisor?: true;
};

/** A model call with the role that Dispatch launched its agent in. */
export type UsageRow = ModelCall & { dispatchRole?: DispatchRole };

export type HostUsageRow = {
  stage: HostStage;
  phase?: string;
  role: HostRole;
  model: string;
  effort: string | null;
} & Counters & {
    bands?: Bands;
    turns?: number;
    toolCalls?: number;
    toolTurns?: number;
    maxDepth?: number;
    agent?: string;
    parent?: string;
    evidence?: CallEvidence;
    dispatchRole?: DispatchRole;
    advisor?: true;
    /** Absent when the records cannot show rebuilds. */
    rebuilds?: CacheRebuilds;
  };

export type HostUnavailable = (typeof HOST_UNAVAILABLE)[number];

export type HostNote = (typeof HOST_NOTES)[number];

export type HostNotes = Partial<
  Record<HostRole, Partial<Record<HostNote, number>>>
>;

export interface HostUsageFacts {
  platform: string | null;
  rows: HostUsageRow[];
  responses?: HostResponseAggregate[];
  agentsDropped?: boolean;
  userTurns?: number;
  userTurnsByStage?: Partial<Record<HostStage, number>>;
  subagentCount?: number;
  maxSubagentDepth?: number;
  unavailable?: HostUnavailable;
  notes?: HostNotes;
}

export interface Milestone {
  stage: HostStage;
  atMs: number;
}

export interface PhaseMilestone {
  phase: string;
  atMs: number;
}

/** One model call that a platform's store records apart from its transcript. */
export interface Generation {
  model: string | null;
  /** Null when the store names a model without an effort; absent when it does not tell. */
  effort?: string | null;
  counters?: Counters;
}

export interface ReadBudget {
  remaining: number;
}

/** Names one session tree in a platform's store and the time window its reader wants. */
export interface StoreQuery {
  sessionId: string;
  startMs: number;
  endMs: number;
  home: string;
  env: (name: string) => string | undefined;
  budget: ReadBudget;
  /** The model that a transcript without one ran on. */
  hostModel?: string | undefined;
  /** The folder the session ran in; without it, a reader searches the folders of its store. */
  cwd?: string;
  /** The session store of the launch, where it is not the host's own. */
  storeDir?: string;
}

/** The span of one host session that another run of the same report already counts. */
export interface HostWindow {
  platform: PlatformId | null;
  hostId: string;
  startMs: number;
  endMs: number;
}

export interface DelegateQuery extends StoreQuery {
  platform: PlatformId;
  resumed: boolean;
  cwd: string;
  fs: HostUsageFs;
}

export interface HostUsageFs {
  list: (dir: string) => string[];
  stat: (file: string) => { size: number; mtimeMs: number } | null;
  read: (file: string, maxBytes: number) => Buffer;
  decompress: ((data: Buffer, maxBytes: number) => Buffer) | null;
  /** Opens the database read-only for the call; a missing file throws ENOENT and stays missing. */
  readDb: <T>(file: string, use: (db: DatabaseSync) => T) => T;
}

/** How a store counts responses; `limited` when this read cannot vouch for every one of them. */
interface ResponseSource {
  basis: HostResponseBasis;
  limited?: true;
}

/** What a platform's store records of one session tree. */
export interface StoreRead {
  /** A reader may leave out calls that the query window cannot hold. */
  calls: ModelCall[];
  /** The times of the root session's user messages; absent when the store does not tell. */
  userMessages?: number[];
  /** The descendant sessions this read covered. */
  agents?: { id: string; launchPrompt?: string | undefined }[];
  /** Reads the model calls of the root session that its store keeps apart from the transcript, also when the transcript gives none. */
  generations?: () => Generation[];
  response?: ResponseSource;
  unavailable?: HostUnavailable;
  notes?: HostNotes;
}

/** One host session's calls with the stage and Dispatch role of each. */
export interface HostUsageResult {
  rows: (UsageRow & { stage: HostStage })[];
  /** Raw platform ids of the descendant sessions this read covered; in memory only, so a dedup can drop them from the report. */
  childSessionIds?: string[];
  /** Per host subagent whose first prompt names launched prompt files: those files' digests and the subagent's first and last message time; in memory only, so a native slot can take its wall span. */
  subagentSpans?: { files: string[]; startMs: number; endMs: number }[];
  response?: ResponseSource;
  userTurns?: number;
  userTurnsByStage?: Partial<Record<HostStage, number>>;
  unavailable?: HostUnavailable;
  notes?: HostNotes;
}

export interface HostUsageAdapter {
  /** The directory that holds the platform's own session store. */
  storeRoot: (home: string, env: StoreQuery["env"]) => string;
  /** One file or database holds the whole tree, so a read of it stands also when the root made no call. */
  treeStore?: true;
  read: (query: StoreQuery, fs: HostUsageFs) => StoreRead;
}

export const addCounters = <T extends Counters>(total: T, part: Counters) => {
  total.input += part.input;
  total.output += part.output;

  for (const key of OPTIONAL_COUNTER_KEYS) {
    if (total[key] !== undefined || part[key] !== undefined) {
      total[key] = (total[key] ?? 0) + (part[key] ?? 0);
    }
  }

  return total;
};

export const tokenTotal = (u: Counters) =>
  u.input + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0) + u.output;

export const usageKey = (
  model: string | null | undefined,
  effort: string | null | undefined
) => `${model ?? ""}#${effort ?? ""}`;

export interface ModelMap<V> {
  [key: string]: V;
}

/** The token counters of a usage record without its other fields; an unreported counter stays absent. */
export const pickCounters = (usage: Counters): Counters => {
  const { input, output } = usage;
  const picked: Counters = { input, output };

  for (const key of OPTIONAL_COUNTER_KEYS) {
    if (usage[key] !== undefined) {
      picked[key] = usage[key];
    }
  }

  return picked;
};

/** Whether two usages agree on `keys`; an unreported counter counts as 0. */
export const sameCounters = (
  a: Counters,
  b: Counters,
  keys: readonly (keyof Counters)[] = COUNTER_KEYS
) => keys.every((key) => (a[key] ?? 0) === (b[key] ?? 0));

/** A prototype-free map, so a model named like an `Object.prototype` member stays an ordinary key. */
export const emptyModelMap = <V>() => {
  const map: ModelMap<V> = {};
  Object.setPrototypeOf(map, null);

  return map;
};

export const splitUsageKey = (key: string) => {
  const at = key.indexOf("#");

  return at === -1
    ? { model: key, effort: undefined }
    : { model: key.slice(0, at), effort: key.slice(at + 1) };
};

/** The evidence of a group; without a label for its agent, the group proves neither one agent nor its place. */
export const mergeEvidence = (
  parts: readonly (CallEvidence | undefined)[],
  labelled: boolean
): CallEvidence | undefined => {
  if (!parts.some(Boolean)) {
    return undefined;
  }

  const coverage = (key: "tokens" | "lineage" | "actor") => {
    if (parts.every((part) => part?.[key] === "complete")) {
      return "complete";
    }

    if (parts.every((part) => part === undefined || part[key] === "unknown")) {
      return "unknown";
    }

    return "partial";
  };

  const billing = parts.map((p) => p?.billing);

  const measured = billing.flatMap((b) =>
    b?.totalNanoAiu === undefined ? [] : [b.totalNanoAiu]
  );

  const total = measured.reduce((sum, nanoAiu) => sum + nanoAiu, 0);
  const allStatuses = [...new Set(billing.flatMap((b) => b?.statuses ?? []))];

  const allMultipliers = [
    ...new Set(billing.flatMap((b) => b?.multipliers ?? [])),
  ];

  const statuses = allStatuses.slice(0, 8);
  const multipliers = allMultipliers.slice(0, 8);

  const billingComplete =
    billing.every((part) => part?.coverage === "complete") &&
    Number.isSafeInteger(total) &&
    allStatuses.length <= 8 &&
    allMultipliers.length <= 8;

  const billingCoverage = () => {
    if (billingComplete) {
      return "complete";
    }

    if (measured.length > 0) {
      return "partial";
    }

    return "unknown";
  };

  return {
    tokens: coverage("tokens"),
    lineage: labelled ? coverage("lineage") : "unknown",
    actor: labelled ? coverage("actor") : "partial",
    billing: {
      coverage: billingCoverage(),
      ...(measured.length &&
        Number.isSafeInteger(total) && { totalNanoAiu: total }),
      ...(statuses.length && { statuses }),
      ...(multipliers.length && { multipliers }),
    },
  };
};

/** The sum of one activity counter; undefined when a row does not report it. */
export const activitySum = (rows: readonly ModelCall[], key: ActivityKey) =>
  rows.every((row) => row[key] !== undefined)
    ? rows.reduce((sum, row) => sum + (row[key] ?? 0), 0)
    : undefined;

/** A response group's tool totals; each stays reportable only while every row in the group reports it. */
interface ToolTally {
  toolCalls: number;
  toolTurns: number;
  allToolCalls: boolean;
  allToolTurns: boolean;
}

/** Counts one row into a response group: its turns as observed (an absent count is one turn), the uncached input and cache-write sums (both dropped once either is not a safe integer) and the tool totals. */
const tallyRow = (
  group: { observed?: number; uncachedInput?: number; cacheWrite?: number },
  tally: ToolTally,
  row: Pick<
    UsageRow,
    "input" | "cacheWrite" | "turns" | "toolCalls" | "toolTurns"
  >
) => {
  group.observed = (group.observed ?? 0) + (row.turns ?? 1);
  const input = (group.uncachedInput ?? Number.NaN) + row.input;

  const written =
    row.cacheWrite === undefined
      ? group.cacheWrite
      : (group.cacheWrite ?? 0) + row.cacheWrite;

  if (Number.isSafeInteger(input) && Number.isSafeInteger(written ?? 0)) {
    group.uncachedInput = input;

    if (written !== undefined) {
      group.cacheWrite = written;
    }
  } else {
    delete group.uncachedInput;
    delete group.cacheWrite;
  }

  if (row.toolCalls === undefined) {
    tally.allToolCalls = false;
  } else {
    tally.toolCalls += row.toolCalls;
  }

  if (row.toolTurns === undefined) {
    tally.allToolTurns = false;
  } else {
    tally.toolTurns += row.toolTurns;
  }
};

interface ResponseGroup<R, H> {
  response: H & Parameters<typeof tallyRow>[0];
  members: R[];
  counted: number;
  tally: ToolTally;
}

/** Folds rows into one response group per distinct head. A skipped row opens and joins its group, but counts no response. */
export const foldResponses = <R extends ModelCall, H extends object>(
  rows: readonly R[],
  headOf: (row: R) => H
) => {
  const groups = new Map<string, ResponseGroup<R, H>>();

  for (const row of rows) {
    const head = headOf(row);
    const key = JSON.stringify(head);

    const group: ResponseGroup<R, H> = groups.get(key) ?? {
      response: { ...head, observed: 0, uncachedInput: 0 },
      members: [],
      counted: 0,
      tally: {
        toolCalls: 0,
        toolTurns: 0,
        allToolCalls: true,
        allToolTurns: true,
      },
    };

    groups.set(key, group);
    group.members.push(row);

    if (!row.skipResponse) {
      group.counted += 1;
      tallyRow(group.response, group.tally, row);
    }
  }

  return [...groups.values()].map(({ tally, ...group }) => ({
    ...group,
    /** The tool totals that every counted row reports. */
    tools: {
      ...(tally.allToolCalls && { toolCalls: tally.toolCalls }),
      ...(tally.allToolTurns && { toolTurns: tally.toolTurns }),
    },
  }));
};

/** A label for each of the first `room` agents of the rows, in row order. */
export const labelActors = <R extends ModelCall>(
  rows: readonly R[],
  room: number,
  nextLabel: (row: R) => string
) => {
  const labels = new Map<string, string>();

  for (const row of rows) {
    if (
      hasText(row.responseActor) &&
      !labels.has(row.responseActor) &&
      labels.size < room
    ) {
      labels.set(row.responseActor, nextLabel(row));
    }
  }

  return labels;
};
