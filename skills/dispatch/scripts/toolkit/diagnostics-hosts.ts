import os from "node:os";

import type { PlatformId } from "../lib/platform-registry.ts";
import { isPlatformId } from "../lib/platform-registry.ts";
import { hostModel } from "../lib/platform.ts";
import { hostSessionId, validSessionId } from "../lib/session-id.ts";
import { readSessionTree } from "../lib/usage/adapters.ts";
import { mergeModelUsage } from "../lib/usage/bands.ts";
import {
  COUNTER_KEYS,
  pickActivity,
  pickCounters,
  usageKey,
} from "../lib/usage/counters.ts";
import type { DiagnosticModelUsage } from "../lib/usage/counters.ts";
import { mergeEvidence } from "../lib/usage/folds.ts";
import { readGap } from "../lib/usage/store.ts";
import type { CallEvidence, HostUnavailable } from "../lib/usage/store.ts";
import { hostThreadOf } from "./capture-store.ts";
import type { StoredCapture } from "./capture-store.ts";
import { readHostRaw } from "./diagnostics-host-read.ts";
import type { HostWindow } from "./diagnostics-host-read.ts";
import { opt } from "./domain/defined.ts";
import type { RoundWorkload } from "./domain/diagnostics-facts.ts";
import type { LaunchScope } from "./domain/dispatch-role.ts";
import type {
  RenderMark,
  UsageRow,
  HostUsageResult,
} from "./domain/host-calls.ts";
import { foldHostUsage } from "./domain/host-usage.ts";
import type {
  AliasSerials,
  HostUsageFacts,
  HostUsageRow,
  SubagentSpan,
} from "./domain/host-usage.ts";
import type { Milestone, PhaseMilestone } from "./domain/stages.ts";
import { billedTokens } from "./domain/usage-math.ts";
import type { CliDeps } from "./handler.ts";
import { present } from "./narrow.ts";

export type HostPorts = Pick<CliDeps, "env" | "clock" | "hostUsageFs">;

type HostInput = Parameters<typeof readHostRaw>[1];

export const hostAccess = (
  deps: HostPorts
): Pick<HostInput, "home" | "env"> => {
  const home =
    (process.platform === "win32"
      ? (deps.env["USERPROFILE"] ?? deps.env["HOME"])
      : (deps.env["HOME"] ?? deps.env["USERPROFILE"])) ?? os.homedir();

  return { home, env: (name) => deps.env[name] };
};

// SECTION: host sessions

interface HostSession {
  kind: "env" | "known" | "unread";
  platform: PlatformId | null;
  /** The raw host id stays in this render: records, facts and reports never hold it. */
  id?: string;
  /** A capture named this session's id, so a missing transcript is a lost session, not an absent one. */
  idCaptured: boolean;
  captures: StoredCapture[];
}

/** What one run read of its host sessions, for a report that holds several runs: the span of each session it consumed in full, and the rows it keeps of that session. In memory only. */
export type HostReadLog = readonly {
  window: HostWindow;
  rows: readonly UsageRow[];
}[];

/** The session stands for the actor when the platform names none. */
const fingerprintOf = ({ platform, hostId }: HostWindow, row: UsageRow) =>
  JSON.stringify([
    platform,
    row.responseActor ?? hostId,
    row.atMs,
    row.model,
    row.effort,
    ...COUNTER_KEYS.map((key) => row[key]),
  ]);

export const rowsInSeveralRuns = (logs: readonly HostReadLog[]) => {
  const held = logs.map(
    (log) =>
      new Set(
        log.flatMap(({ window, rows }) =>
          rows.map((row) => fingerprintOf(window, row))
        )
      )
  );

  const holders = new Map<string, number>();

  for (const fingerprint of held.flatMap((prints) => [...prints])) {
    holders.set(fingerprint, (holders.get(fingerprint) ?? 0) + 1);
  }

  return held.map(
    (prints) =>
      [...prints].filter((fingerprint) => (holders.get(fingerprint) ?? 0) > 1)
        .length
  );
};

interface SessionUsage {
  session: HostSession;
  facts: HostUsageFacts;
  roundRows?: ReadonlyMap<string, HostUsageRow[]>;
  spans?: SubagentSpan[];
}

const hostPlatform = (host: string | undefined) =>
  host !== undefined && isPlatformId(host) ? host : null;

const sessionKey = (...parts: unknown[]) => JSON.stringify(parts);

const newHostSession = (
  kind: HostSession["kind"],
  platform: PlatformId | null,
  id?: string
): HostSession => ({
  kind,
  platform,
  ...(id !== undefined && { id }),
  idCaptured: false,
  captures: [],
});

/**
 * Resolves the host sessions of a render: the env session, sessions named by a captured id, and sessions only a hash or platform names, which cannot be read.
 * The env session counts only when it owns a capture or no capture names a host, so a re-render from another conversation adds none of that conversation's cost.
 * Records follow that order, with named sessions by first capture start.
 */
const hostSessionsOf = (
  session: string,
  captures: readonly StoredCapture[],
  env: { platform: PlatformId | null; id: string | undefined }
) => {
  const known = new Map<string, HostSession>();
  const unread = new Map<string, HostSession>();
  const owner = new Map<StoredCapture, HostSession>();
  const envSession = newHostSession("env", env.platform, env.id);

  if (env.id !== undefined) {
    known.set(sessionKey(env.platform, env.id), envSession);
  }

  for (const capture of captures) {
    if (capture.host !== undefined && capture.hostId !== undefined) {
      const platform = hostPlatform(capture.host);
      const key = sessionKey(platform, capture.hostId);

      const found =
        known.get(key) ?? newHostSession("known", platform, capture.hostId);

      found.idCaptured = true;
      known.set(key, found);
    }
  }

  const unreadOf = (capture: StoredCapture) => {
    const key = sessionKey(capture.host, capture.hostThread);

    const found =
      unread.get(key) ?? newHostSession("unread", hostPlatform(capture.host));

    unread.set(key, found);

    return found;
  };

  // A capture holds no host fields when its host was not detected; without a hashed id elsewhere, it belongs to the rendering host.
  const anyThread = captures.some((c) => c.hostThread !== undefined);

  const ownerOf = (capture: StoredCapture) => {
    if (capture.host !== undefined && capture.hostId !== undefined) {
      return known.get(sessionKey(hostPlatform(capture.host), capture.hostId));
    }

    if (capture.hostThread !== undefined) {
      const platform = hostPlatform(capture.host);

      return (
        [...known.values()].find(
          (s) =>
            s.platform !== null &&
            s.platform === platform &&
            s.id !== undefined &&
            hostThreadOf(s.platform, s.id, session) === capture.hostThread
        ) ?? unreadOf(capture)
      );
    }

    if (
      !anyThread &&
      (capture.host === undefined || capture.host === env.platform)
    ) {
      return envSession;
    }

    return capture.host === undefined ? undefined : unreadOf(capture);
  };

  for (const capture of captures) {
    const owned = ownerOf(capture);

    if (owned) {
      owned.captures.push(capture);
      owner.set(capture, owned);
    }
  }

  const firstStart = (s: HostSession) =>
    Math.min(...s.captures.map(({ start }) => start));

  const withEnv =
    !captures.some((c) => c.host !== undefined) ||
    (env.id !== undefined && envSession.captures.length > 0);

  const order = [
    ...(withEnv ? [envSession] : []),
    ...[...known.values()]
      .filter((s) => s.kind === "known")
      .toSorted((a, b) => firstStart(a) - firstStart(b) || 0),
    ...unread.values(),
  ];

  return { order, owner, envSession: withEnv ? envSession : undefined };
};

const sessionsOfRender = (
  session: string,
  captures: readonly StoredCapture[],
  platform: PlatformId | null,
  deps: HostPorts
) =>
  hostSessionsOf(session, captures, {
    platform,
    id:
      platform === null
        ? undefined
        : hostSessionId(platform, (name) => deps.env[name]),
  });

// SECTION: run request

/** The user's message that asked for the run, and the host session that holds it. */
interface RunRequest {
  platform: PlatformId;
  hostId: string;
  atMs: number;
}

/** A failed read, or a store without message times, gives none; a read without a host call still gives them. */
const userMessagesUpTo = (
  platform: PlatformId,
  sessionId: string,
  endMs: number,
  deps: HostPorts
) => {
  try {
    const { userMessages = [], unavailable } = readSessionTree(
      platform,
      { ...hostAccess(deps), sessionId, startMs: 0, endMs },
      deps.hostUsageFs
    );

    return unavailable === undefined || unavailable === "no usage records"
      ? userMessages
      : [];
  } catch {
    return [];
  }
};

/** The last user message at or before session init, in the host session that ran it; earlier turns of that conversation are other work. */
export const runRequestOf = (
  session: string,
  captures: readonly StoredCapture[],
  {
    host,
    deps,
    sessionId,
    createdMs,
  }: {
    host: PlatformId | null;
    deps: HostPorts;
    /** The id of the host session that ran init; a later reactivation can rewrite the manifest's host, so only the id matches. */
    sessionId: string;
    createdMs: number;
  }
): RunRequest | undefined => {
  if (!Number.isFinite(createdMs) || validSessionId(sessionId) === null) {
    return undefined;
  }

  const requests = sessionsOfRender(
    session,
    captures,
    host,
    deps
  ).order.flatMap(({ platform, id }) =>
    platform === null || id !== sessionId
      ? []
      : userMessagesUpTo(platform, id, createdMs, deps).map((atMs) => ({
          platform,
          hostId: id,
          atMs,
        }))
  );

  return requests.toSorted((a, b) => b.atMs - a.atMs)[0];
};

/** The reasons that lose no recorded work: the read did not start, or the transcript holds no usage. */
const NOTHING_LOST: ReadonlySet<HostUnavailable> = new Set([
  "no adapter",
  "no host id",
  "invalid host id",
  "invalid session start",
  "no usage records",
]);

interface HostSlot {
  session: HostSession;
  startMs: number;
  endMs: number;
  raw: HostUsageResult;
  unreadable?: SessionUsage;
}

/** A conversation that joined the run can hold earlier work of its own, so it counts from the user's message that led to its first work on the run, else from that work. */
const joinedAt = ({ raw }: HostSlot, workMs: number) => {
  const before = (raw.userMessageTimes ?? []).filter((atMs) => atMs <= workMs);

  return before.length > 0 ? Math.max(...before) : workMs;
};

const holdsBefore = ({ raw }: HostSlot, ms: number) =>
  raw.rows.some(({ atMs }) => atMs < ms) ||
  (raw.userMessageTimes ?? []).some((atMs) => atMs < ms);

/** Runs after the absorption, because a subagent's first call can precede that of its parent. The conversation with the first work is the run's own and keeps its whole read. */
const dropEarlierWork = (
  slots: HostSlot[],
  rootOf: (index: number) => number,
  readRaw: (
    session: HostSession,
    endMs: number,
    startMs: number
  ) => HostUsageResult
) => {
  const workStarts = new Map<number, number>();

  for (const [index, { session }] of slots.entries()) {
    const root = rootOf(index);

    workStarts.set(
      root,
      Math.min(
        workStarts.get(root) ?? Infinity,
        ...session.captures.map(({ start }) => start)
      )
    );
  }

  const runStartMs = Math.min(...workStarts.values());

  for (const [root, workMs] of workStarts) {
    const slot = present(slots[root], "slot");

    if (
      slot.unreadable !== undefined ||
      workMs === runStartMs ||
      !Number.isFinite(workMs)
    ) {
      continue;
    }

    const startMs = Math.max(slot.startMs, joinedAt(slot, workMs));

    slots[root] = {
      ...slot,
      startMs,
      ...(holdsBefore(slot, startMs) && {
        raw: readRaw(slot.session, slot.endMs, startMs),
      }),
    };
  }
};

const verifiedCopilotChildren = (
  slot: HostSlot,
  endMs: number,
  raw: HostUsageResult,
  candidates: ReadonlyMap<string, { index: number; endMs: number }>,
  readRaw: (session: HostSession, endMs: number) => HostUsageResult
) => {
  if (raw.unavailable !== undefined) {
    return [];
  }

  return (raw.childSessionIds ?? []).flatMap((id) => {
    const child = candidates.get(id);

    if (!child || child.endMs <= slot.endMs) {
      return [];
    }

    const proof =
      child.endMs === endMs ? raw : readRaw(slot.session, child.endMs);

    return proof.unavailable === undefined &&
      proof.childSessionIds?.includes(id) === true
      ? [child.index]
      : [];
  });
};

// A later capture can belong to a child whose only receipt lives in its parent.
const probeCopilotParents = (
  slots: readonly HostSlot[],
  parentOf: Map<number, number>,
  barred: ReadonlySet<number>,
  probedEnds: Map<number, number>,
  readRaw: (session: HostSession, endMs: number) => HostUsageResult
) => {
  const candidates = new Map<string, { index: number; endMs: number }>();

  for (const [index, { session, endMs, raw, unreadable }] of slots.entries()) {
    if (
      unreadable === undefined &&
      session.platform === "copilot" &&
      session.id !== undefined &&
      raw.unavailable !== undefined &&
      !parentOf.has(index)
    ) {
      candidates.set(session.id, { index, endMs });
    }
  }

  const endMs = Math.max(
    0,
    ...[...candidates.values()].map((child) => child.endMs)
  );

  for (const [index, slot] of slots.entries()) {
    if (
      slot.session.kind !== "known" ||
      slot.session.platform !== "copilot" ||
      slot.unreadable !== undefined ||
      endMs <= Math.max(slot.endMs, probedEnds.get(index) ?? 0) ||
      parentOf.has(index) ||
      barred.has(index)
    ) {
      continue;
    }

    probedEnds.set(index, endMs);

    const children = verifiedCopilotChildren(
      slot,
      endMs,
      readRaw(slot.session, endMs),
      candidates,
      readRaw
    );

    if (children.length > 0) {
      for (const child of children) {
        parentOf.set(child, index);
      }

      return true;
    }
  }

  return false;
};

/** A session whose read failed leaves no entry, so a later run keeps its spend. */
const readLogOf = (
  slots: readonly HostSlot[],
  absorbed: ReadonlyMap<number, number>
): HostReadLog =>
  slots.flatMap(
    ({ session: { platform, id }, startMs, endMs, raw, unreadable }, index) =>
      unreadable !== undefined ||
      raw.unavailable !== undefined ||
      id === undefined
        ? []
        : [
            {
              window: { platform, hostId: id, startMs, endMs },
              rows: absorbed.has(index) ? [] : raw.rows,
            },
          ]
  );

/** An absorbed session's first message is its parent's launch prompt, so only its activity counts. */
const timingOf = (
  slots: readonly HostSlot[],
  absorbed: ReadonlyMap<number, number>
) => {
  const roots = slots.filter((_, index) => !absorbed.has(index));

  const dated =
    roots.length > 0 &&
    roots.every(({ raw }) => raw.userMessageTimes !== undefined);

  const readEnds = slots.flatMap(({ endMs, raw, unreadable }) =>
    unreadable === undefined && raw.unavailable === undefined ? [endMs] : []
  );

  return {
    activity: slots.flatMap(({ raw }) => raw.activity ?? []),
    ...(dated && {
      userMessageTimes: roots.flatMap(({ raw }) => raw.userMessageTimes ?? []),
    }),
    ...(readEnds.length > 0 && { usageUntil: Math.max(...readEnds) }),
  };
};

interface HostRun {
  host: PlatformId | null;
  deps: HostPorts;
  startMs: number;
  /** Moves the read of its session back to the request. */
  request: RunRequest | undefined;
  stages: readonly Milestone[];
  followUps: NonNullable<HostInput["followUps"]>;
  launches: LaunchScope;
  parentLaunches: LaunchScope | undefined;
  /** `host` is the platform that ran the render, when it was detected. */
  renderMarks: readonly (RenderMark & { host?: string | undefined })[];
  excludeWindows: readonly HostWindow[] | undefined;
  roundPhases: readonly PhaseMilestone[];
}

/**
 * Reads the host sessions and folds the kept ones in order, so a later session's response labels start after the earlier ones' labels.
 * A session that an other session of its platform lists as a descendant is absorbed: its transcript already sits in that parent's read, so it is not a host session of its own.
 * The parent's window grows to the absorbed sessions' ends and its read repeats, since a window can reveal more descendants; `absorbed` maps each absorbed session to its kept root.
 */
const readHostSessions = (sessions: readonly HostSession[], run: HostRun) => {
  const startOfRead = ({ platform, id }: HostSession) =>
    run.request?.platform === platform && run.request.hostId === id
      ? run.request.atMs
      : run.startMs;

  const inputOf = (
    session: HostSession,
    endMs: number,
    startMs: number
  ): HostInput => ({
    ...hostAccess(run.deps),
    startMs,
    endMs,
    stages: run.stages,
    followUps: run.followUps,
    launches: run.launches,
    parentLaunches: run.parentLaunches,
    // A mark without a host id belongs to the rendering host's session.
    renderMarks: run.renderMarks.filter(
      ({ host, hostId }) =>
        (host === undefined || host === session.platform) &&
        (hostId !== undefined || session.kind === "env")
    ),
    excludeWindows: run.excludeWindows,
    // NOTE: the rendering host's model variables name no model of another host session.
    ...(session.kind === "known" && session.id !== undefined
      ? { sessionId: session.id }
      : {
          hostModel:
            session.platform === null
              ? undefined
              : hostModel(session.platform, (name) => run.deps.env[name]),
        }),
  });

  const readRaw = (
    session: HostSession,
    endMs: number,
    startMs = startOfRead(session)
  ) =>
    readHostRaw(
      session.platform,
      inputOf(session, endMs, startMs),
      run.deps.hostUsageFs
    );

  // SECTION: raw reads

  const slots = sessions.map((session): HostSlot => {
    const { platform } = session;
    const startMs = startOfRead(session);
    const none = { session, startMs, endMs: run.startMs, raw: { rows: [] } };

    if (session.kind === "unread") {
      return {
        ...none,
        unreadable: {
          session,
          facts: {
            platform,
            rows: [],
            unavailable: "host id not captured",
            agentsDropped: false,
          },
        },
      };
    }

    if (!Number.isFinite(run.startMs)) {
      return {
        ...none,
        unreadable: {
          session,
          facts: { platform, rows: [], unavailable: "invalid session start" },
        },
      };
    }

    const ends = session.captures.map(
      ({ start, result }) => result?.end ?? start
    );

    let endMs = run.deps.clock();

    if (session.kind === "known") {
      endMs = ends.length ? Math.max(...ends) : run.startMs;
    }

    return { session, startMs, endMs, raw: readRaw(session, endMs) };
  });

  // SECTION: absorption

  const indexOfId = new Map<string, number>();

  for (const [index, { session, unreadable }] of slots.entries()) {
    if (unreadable === undefined && session.id !== undefined) {
      indexOfId.set(sessionKey(session.platform, session.id), index);
    }
  }

  const parentOf = new Map<number, number>();
  // A parent whose extended read failed claims no more: its descendants stay host sessions rather than lose their tokens.
  const barred = new Set<number>();
  const probedEnds = new Map<number, number>();

  const rootOf = (index: number) => {
    let root = index;

    while (parentOf.has(root)) {
      root = present(parentOf.get(root), "parent");
    }

    return root;
  };

  const releaseChildren = (root: number) => {
    barred.add(root);

    const group = [...parentOf.keys()].filter(
      (child) => rootOf(child) === root
    );

    for (const child of group) {
      parentOf.delete(child);
    }
  };

  for (let changed = true; changed;) {
    changed = false;

    for (const [index, { session, raw }] of slots.entries()) {
      if (raw.unavailable !== undefined || barred.has(index)) {
        continue;
      }

      for (const id of raw.childSessionIds ?? []) {
        const child = indexOfId.get(sessionKey(session.platform, id));

        // A link that closes a cycle is skipped.
        if (
          child !== undefined &&
          child !== index &&
          !parentOf.has(child) &&
          rootOf(index) !== child
        ) {
          parentOf.set(child, index);
        }
      }
    }

    const reach = new Map<number, number>();

    for (const child of parentOf.keys()) {
      const root = rootOf(child);

      reach.set(
        root,
        Math.max(reach.get(root) ?? 0, present(slots[child], "slot").endMs)
      );
    }

    for (const [root, endMs] of reach) {
      const slot = present(slots[root], "slot");

      if (endMs <= slot.endMs) {
        continue;
      }

      const raw = readRaw(slot.session, endMs);

      changed = true;

      if (raw.unavailable === undefined) {
        slots[root] = { ...slot, endMs, raw };
      } else {
        releaseChildren(root);
      }
    }

    changed ||= probeCopilotParents(
      slots,
      parentOf,
      barred,
      probedEnds,
      readRaw
    );
  }

  dropEarlierWork(slots, rootOf, readRaw);

  // SECTION: fold

  let aliasStart: AliasSerials = { host: 0, subagent: 0 };

  const reads = slots.flatMap(
    ({ session, raw, unreadable }, index): SessionUsage[] => {
      if (unreadable !== undefined) {
        return [unreadable];
      }

      if (parentOf.has(index)) {
        return [];
      }

      const { aliasNext, roundRows, subagentSpans, ...facts } = foldHostUsage(
        session.platform,
        {
          stages: run.stages,
          aliasStart,
          roundPhases: run.roundPhases,
        },
        raw
      );

      aliasStart = aliasNext;

      return [
        {
          session,
          facts,
          roundRows,
          ...(subagentSpans && { spans: subagentSpans }),
        },
      ];
    }
  );

  const absorbed = new Map<HostSession, HostSession>(
    [...parentOf.keys()].map((index) => [
      present(slots[index], "slot").session,
      present(slots[rootOf(index)], "slot").session,
    ])
  );

  // An absorbed session has no read of its own: its subagents already sit in its root's read.
  const spans = reads.flatMap((read) => read.spans ?? []);

  const followUpStarts = slots.flatMap(({ raw }, index) =>
    parentOf.has(index) ? [] : (raw.followUpStarts ?? [])
  );

  return {
    reads,
    absorbed,
    spans,
    followUpStarts,
    ...timingOf(slots, parentOf),
    log: readLogOf(slots, parentOf),
  };
};

/** Host sessions that recorded work but yielded no host usage: hash-only or host-only captures, and captured ids whose transcript is missing or unreadable. */
const unreadHostSessionCount = (reads: readonly SessionUsage[]) =>
  reads.filter(
    ({ session, facts }) =>
      session.kind === "unread" ||
      (session.idCaptured &&
        facts.unavailable !== undefined &&
        !NOTHING_LOST.has(facts.unavailable) &&
        !facts.rows.some((row) => row.role === "host"))
  ).length;

/** A row without bands drops the bands of its key, since a partial band split would misprice. */
const hostModelsOf = (rows: readonly HostUsageRow[]) => {
  const models = new Map<
    string,
    DiagnosticModelUsage & { evidence?: CallEvidence }
  >();

  for (const row of rows) {
    const usage = {
      ...pickCounters(row),
      ...opt("bands", row.bands),
      ...pickActivity(row),
      ...opt("evidence", row.evidence),
    };

    const key = usageKey(row.model, row.effort);
    const current = models.get(key);
    models.set(
      key,
      current
        ? {
            ...mergeModelUsage(current, usage),
            ...opt(
              "evidence",
              mergeEvidence([current.evidence, row.evidence], false)
            ),
          }
        : usage
    );
  }

  return models.size > 0 && { hostModels: Object.fromEntries(models) };
};

export interface HostReads {
  usages: HostUsageFacts[];
  unread: number;
  spans: readonly SubagentSpan[];
  followUpStarts: NonNullable<HostUsageResult["followUpStarts"]>;
  activity: NonNullable<HostUsageResult["activity"]>;
  /** The user's messages of every session; absent when one was unread or does not date them. */
  userMessageTimes?: number[];
  /** The latest time up to which a session was read; absent when none was. */
  usageUntil?: number;
  log: HostReadLog;
  /** A round's host tokens: those of the one session that ran all its captures; none when they span sessions or reach an unread one. */
  tokensOf: (
    captures: readonly StoredCapture[],
    phase: string
  ) => Pick<
    RoundWorkload,
    "hostTokens" | "hostModels" | "hostPlatform" | "hostTurns"
  >;
}

export const readHosts = (
  session: string,
  captures: readonly StoredCapture[],
  run: HostRun
): HostReads => {
  const { order, owner, envSession } = sessionsOfRender(
    session,
    captures,
    run.host,
    run.deps
  );

  const { reads, absorbed, ...found } = readHostSessions(order, run);

  const readOf = (owned: HostSession | undefined) => {
    const kept = owned && (absorbed.get(owned) ?? owned);

    return reads.find((read) => read.session === kept);
  };

  return {
    usages: reads.map(({ facts }) => facts),
    unread: unreadHostSessionCount(reads),
    ...found,
    tokensOf: (called, phase) => {
      const [usage, ...others] = new Set(
        called.length > 0
          ? called.map((capture) => readOf(owner.get(capture)))
          : [readOf(envSession)]
      );

      if (
        others.length > 0 ||
        usage?.roundRows === undefined ||
        usage.facts.unavailable !== undefined
      ) {
        return {};
      }

      const mine = usage.roundRows.get(phase) ?? [];

      return {
        hostTokens: mine.reduce(
          (sum, row) => sum + billedTokens(row, usage.facts.platform),
          0
        ),
        ...hostModelsOf(mine),
        ...(usage.facts.platform !== null && {
          hostPlatform: usage.facts.platform,
        }),
        ...(readGap(usage.facts.notes, "host") === undefined &&
          mine.every((row) => row.turns !== undefined) && {
            hostTurns: mine.reduce((sum, row) => sum + (row.turns ?? 0), 0),
          }),
      };
    },
  };
};
