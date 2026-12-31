import type { DatabaseSync } from "node:sqlite";

import type { PART_KEYS } from "../cost.ts";
import { PLATFORMS, responseBasis } from "../platform-registry.ts";
import type { Activity, Counters, Surcharges } from "./counters.ts";

export const HOST_ROLES = ["host", "subagent"] as const;

export type HostRole = (typeof HOST_ROLES)[number];

export const HOST_NOTES = [
  "zstd unavailable",
  "unparsed lines",
  "unrecorded steps",
  "unreadable files",
  "unverified candidates",
  "unmeasured compactions",
] as const;

export type HostNote = (typeof HOST_NOTES)[number];

export type HostNotes = Partial<
  Record<HostRole, Partial<Record<HostNote, number>>>
>;

/** What a noted fault costs a read: `partial` loses records; `unrecorded` loses only token counts, so the sums stay a lower bound. A `cost-only` fault is no `ReadGap`: it loses the cost of calls that are no turn, so only the cost is a lower bound. */
type ReadGap = "unrecorded" | "partial";

const NOTE_GAPS: Readonly<Record<HostNote, ReadGap | "cost-only">> = {
  "zstd unavailable": "partial",
  "unparsed lines": "partial",
  "unrecorded steps": "unrecorded",
  "unreadable files": "partial",
  "unverified candidates": "partial",
  "unmeasured compactions": "cost-only",
};

const GAP_ORDER: readonly ReadGap[] = ["partial", "unrecorded"];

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

export const hasCostOnlyGap = (notes: HostNotes | undefined) =>
  HOST_NOTES.some(
    (name) =>
      NOTE_GAPS[name] === "cost-only" &&
      HOST_ROLES.some((role) => notes?.[role]?.[name] !== undefined)
  );

export const HOST_UNAVAILABLE = [
  "no adapter",
  "no host id",
  "invalid host id",
  "invalid session start",
  "host id file missing",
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

export type HostUnavailable = (typeof HOST_UNAVAILABLE)[number];

export const RESPONSE_COVERAGES = ["complete", "partial", "unknown"] as const;

export type ResponseCoverage = (typeof RESPONSE_COVERAGES)[number];

export const HOST_RESPONSE_BASES = PLATFORMS.map(responseBasis);

export type HostResponseBasis = (typeof HOST_RESPONSE_BASES)[number];

/** The most values one billing record keeps of each kind; a record that saw more is not complete. */
export const MAX_BILLING_VALUES = 8;

export type BillingParts = Record<(typeof PART_KEYS)[number], number>;

export type BillingRates = Partial<Record<keyof BillingParts, number | null>>;

export interface BillingFacts {
  parts?: BillingParts;
  rates?: BillingRates;
  totalNanoAiu?: number;
  statuses?: string[];
  multipliers?: number[];
}

export const billingCoverageOf = ({
  totalNanoAiu,
  statuses,
  multipliers,
}: BillingFacts): ResponseCoverage => {
  if (totalNanoAiu === undefined) {
    return "unknown";
  }

  return multipliers !== undefined &&
    statuses?.every((status) => status === "complete") === true
    ? "complete"
    : "partial";
};

export interface CallEvidence {
  tokens: ResponseCoverage;
  lineage: ResponseCoverage;
  actor: ResponseCoverage;
  billing: BillingFacts & { coverage: ResponseCoverage };
}

/** The root session's calls have the role `host`. */
export type ModelCall = Counters &
  Activity &
  Surcharges & {
    model: string;
    effort: string | null;
    /** The store names no model for this call, so `model` is the caller's or a placeholder. */
    modelAssumed?: true;
    role: HostRole;
    depth?: number;
    atMs: number;
    /** The time of the message's first record, when the store writes one message in several; on Codex, of the first item that the model produced for the response. */
    firstAtMs?: number;
    wholeSecond?: true;
    responseActor?: string;
    sourceSessionId?: string;
    parentActor?: string;
    evidence?: CallEvidence;
    /** Why its tokens count although it is no response of its agent: it is a call of another context, a repeated record of one response, or a message that crosses the launch boundary. */
    skip?: "other-context" | "repeat" | "outside-launch";
    /** A call of the advisor model that the main model made inside its own turn. */
    advisor?: true;
  };

/** One model call that a platform's store records apart from its transcript. */
export interface Generation {
  model: string | null;
  /** Null when the store names a model without an effort; absent when it does not tell. */
  effort?: string | null;
  counters?: Counters;
}

export interface StoreQuery {
  sessionId: string;
  startMs: number;
  endMs: number;
  home: string;
  env: (name: string) => string | undefined;
  /** The model that a transcript without one ran on. */
  hostModel?: string | undefined;
  /** The folder the session ran in; without it, a reader searches the folders of its store. */
  cwd?: string;
  /** The session store of the launch, where it is not the host's own. */
  storeDir?: string;
}

export interface HostUsageFs {
  list: (dir: string) => string[];
  stat: (file: string) => { size: number; mtimeMs: number } | null;
  read: (file: string) => Buffer;
  decompress: ((data: Buffer) => Buffer) | null;
  /** A missing file throws ENOENT and stays missing. */
  readDb: <T>(file: string, use: (db: DatabaseSync) => T) => T;
}

/** What the tool of a result does, in words that no platform owns. */
export const TOOL_LABELS = [
  "shell",
  "file reads",
  "file edits",
  "searches",
  "web",
  "skills",
  "task tracking",
  "user questions",
] as const;

export type ToolLabel = (typeof TOOL_LABELS)[number];

/** What brought text into a session. `skill` and `target` are text of the record, so a cause stays in memory and a stored fact names only what Dispatch itself ships. */
export interface ContextCause {
  kind: "tool-result" | "agent-reply" | "user-message" | "other";
  /** The skill whose text entered. */
  skill?: string;
  /** The shell command that ran, or the path of the file read. */
  target?: string;
  /** The kind of tool whose result it is; absent for another tool. */
  tool?: ToolLabel;
  /** The length of its text, which weighs its share of the new context. */
  textLength: number;
}

/** What one message of the root session read and wrote; in memory only. */
export interface ContextMessage {
  atMs: number;
  prompt: number;
  cacheWrite: number;
  cacheRead: number;
  previousOutput: number;
  toolCalls: number;
  /** The transcript marks a compaction between the previous message and this one. */
  compacted: boolean;
  /** What entered the session since the previous message. */
  causes: ContextCause[];
}

export interface ResponseSource {
  basis: HostResponseBasis;
  limited?: true;
}

export interface StoreRead {
  /** A reader may leave out calls that the query window cannot hold. */
  calls: ModelCall[];
  /** Absent when the store does not tell. */
  userMessages?: number[];
  /** When the user answered a question of the host's question tool; an answer is no message of its own. */
  questionAnswers?: number[];
  agents?: { id: string; launchPrompt?: string | undefined }[];
  /** Every message of the root session in order, also outside the query window; absent when the store does not tell. */
  contextMessages?: ContextMessage[];
  /** Calls of the root session that its store keeps apart from the transcript, also when the transcript gives none. */
  generations?: () => Generation[];
  /** This read cannot vouch for every response. */
  limited?: true;
  unavailable?: HostUnavailable;
  notes?: HostNotes;
}

export type SessionTree = Omit<StoreRead, "limited"> & {
  response: ResponseSource;
};

export interface HostUsageAdapter {
  /** One file or database holds the whole tree, so a read of it stands also when the root made no call. */
  treeStore?: true;
  read: (query: StoreQuery, fs: HostUsageFs) => StoreRead;
  /** When the session's own record last marks a finished compaction, null without one; a subagent's does not count. A read fault may throw. */
  lastCompaction: (
    query: Pick<StoreQuery, "sessionId" | "home" | "env">,
    fs: HostUsageFs
  ) => number | null;
}
