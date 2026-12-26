import fs from "node:fs";
import zlib from "node:zlib";

import { nodeErrorCode } from "../fs-ext.ts";
import { hasText } from "../json.ts";
import type { PlatformId } from "../platform-registry.ts";
import { rawHostSessionId, validSessionId } from "../session-id.ts";
import { getSqlite } from "../sqlite.ts";
import { readSessionTree } from "./adapters.ts";
import {
  addRebuilds,
  boundedKeyOf,
  boundModels,
  cacheRebuilds,
  foldRows,
} from "./bands.ts";
import { dispatchRoleOf, launchesIn } from "./dispatch-role.ts";
import type { DispatchRole, LaunchScope } from "./dispatch-role.ts";
import { MAX_TOTAL_BYTES, phaseAt, readErrorReason, stageAt } from "./read.ts";
import {
  activitySum,
  followUpAt,
  mergeEvidence,
  foldResponses,
  HOST_ROLES,
  labelActors,
  MAX_RESPONSE_AGENTS,
  pickCounters,
  readGap,
  splitUsageKey,
  STAGE_ORDER,
  usageKey,
} from "./rows.ts";
import type {
  BandedCounters,
  CacheRebuilds,
  HostResponseAggregate,
  HostRole,
  HostStage,
  HostUsageFacts,
  HostUsageFs,
  HostUsageRow,
  HostUsageResult,
  HostWindow,
  Milestone,
  ModelCall,
  PhaseMilestone,
  SessionTree,
  StoreRead,
  UsageRow,
} from "./rows.ts";

// A verifier-lead turn belongs to verification wherever the clock puts it, since its re-checks also run inside implementation and code review.
const effectiveStageOf = (row: {
  stage: HostStage;
  dispatchRole?: DispatchRole;
}): HostStage =>
  row.dispatchRole === "verifier-lead" ? "verification" : row.stage;

/** Response labels already used by earlier host sessions of one report, per role. */
export interface AliasSerials {
  host: number;
  subagent: number;
}

/** Earlier sessions' labels count against the same cap, so every label passes the gate. */
const aliasesOf = (rows: readonly UsageRow[], start: AliasSerials) => {
  const serial = { ...start };

  const aliases = labelActors(
    rows,
    MAX_RESPONSE_AGENTS - start.host - start.subagent,
    ({ role }) => {
      serial[role] += 1;

      return `${role}-${serial[role]}`;
    }
  );

  return { aliases, serial };
};

const commonDispatchRole = (
  members: readonly { dispatchRole?: DispatchRole }[],
  labelled: boolean
): DispatchRole => {
  const roles = new Set<DispatchRole>(
    members.map((member) => member.dispatchRole ?? "unknown")
  );

  const [only] = roles;

  return labelled && roles.size === 1 && only !== undefined ? only : "unknown";
};

/** Undefined when a row has no tally, so an unmeasured call never counts as 0. */
const sumRebuilds = (
  rows: readonly UsageRow[],
  tallies: ReadonlyMap<UsageRow, CacheRebuilds>
): CacheRebuilds | undefined => {
  const total: CacheRebuilds = { count: 0, longestWaitMs: 0, bands: {} };

  for (const row of rows) {
    const tally = tallies.get(row);

    if (!tally) {
      return undefined;
    }

    addRebuilds(total, tally);
  }

  return total;
};

// oxlint-disable-next-line eslint/complexity -- host row folding mirrors every role/phase/coverage combination; refactor deferred.
const foldHostRows = (
  rows: HostUsageResult["rows"],
  phases: readonly PhaseMilestone[],
  hostComplete: boolean,
  subagentComplete: boolean,
  aliases: ReadonlyMap<string, string>
): HostUsageRow[] => {
  const groups = new Map<
    string,
    {
      stage: HostStage;
      phase: string | undefined;
      followUp: number | undefined;
      role: HostRole;
      rows: UsageRow[];
      agent?: string;
      advisor: boolean;
    }
  >();

  for (const r of rows) {
    const phase = phaseAt(phases, r.atMs);
    const { role, followUp } = r;
    const agent = aliases.get(r.responseActor ?? "");
    // Agents of different Dispatch roles stay apart, so the row keeps the role that its tier needs.
    const stage = effectiveStageOf(r);
    const advisor = r.advisor === true;
    const gKey = `${stage}\0${phase ?? ""}\0${role}\0${agent ?? ""}\0${r.dispatchRole ?? ""}\0${advisor}\0${followUp ?? ""}`;

    const group = groups.get(gKey) ?? {
      stage,
      phase,
      followUp,
      role,
      rows: [],
      advisor,
      ...(agent !== undefined && { agent }),
    };

    group.rows.push(r);
    groups.set(gKey, group);
  }

  // Rebuilds compare consecutive calls, so they are counted before grouping splits an agent's calls.
  const tallies = cacheRebuilds(rows);
  const out: HostUsageRow[] = [];

  for (const group of groups.values()) {
    const bounded = boundModels(foldRows(group.rows).models);
    const byKey = new Map<string, UsageRow[]>();

    for (const r of group.rows) {
      const k = boundedKeyOf(bounded, r);
      const list = byKey.get(k) ?? [];
      list.push(r);
      byKey.set(k, list);
    }

    const roleComplete =
      group.role === "host" ? hostComplete : subagentComplete;

    for (const [k, value] of Object.entries(bounded)) {
      const { model, effort } = splitUsageKey(k);
      // SAFETY: `bounded` is produced by foldRows, which builds only BandedCounters values.
      const typed = value as BandedCounters;

      const inputs = byKey.get(k) ?? [];

      const active = inputs.filter((r) => r.skip === undefined);

      // A model that only other contexts called (an advisor) made no tool call, which is a measured zero.
      const callsOnly =
        inputs.length > 0 && inputs.every((r) => r.skip === "other-context");

      const turns = roleComplete ? activitySum(active, "turns") : undefined;
      const countsTools = roleComplete && (active.length > 0 || callsOnly);

      const toolCalls = countsTools
        ? activitySum(active, "toolCalls")
        : undefined;

      const toolTurns = countsTools
        ? activitySum(active, "toolTurns")
        : undefined;

      const evidence = mergeEvidence(
        inputs.map((r) => r.evidence),
        group.agent !== undefined
      );

      const labelled = !evidence || group.agent !== undefined;

      const precise = inputs.every((r) => r.depth !== undefined) && labelled;

      let maxDepth: number | undefined;

      if (
        (roleComplete || inputs.every((r) => r.evidence)) &&
        precise &&
        group.role === "subagent"
      ) {
        maxDepth = 0;

        for (const input of inputs) {
          maxDepth = Math.max(maxDepth, input.depth ?? 0);
        }
      }

      const parents = new Set(
        inputs.map((r) =>
          hasText(r.parentActor) ? aliases.get(r.parentActor) : undefined
        )
      );

      const parent = parents.size === 1 ? [...parents][0] : undefined;

      const rebuilds = sumRebuilds(inputs, tallies);

      const row: HostUsageRow = {
        ...(rebuilds !== undefined && { rebuilds }),
        ...(!(turns === undefined) && { turns }),
        ...(!(toolCalls === undefined) && { toolCalls }),
        ...(!(toolTurns === undefined) && { toolTurns }),
        ...(!(maxDepth === undefined) && { maxDepth }),
        stage: group.stage,
        ...(group.agent !== undefined && { agent: group.agent }),
        ...(group.advisor && { advisor: true as const }),
        ...(parent !== undefined && group.agent !== undefined && { parent }),
        ...(evidence && { evidence }),
        ...(!(group.phase === undefined) && { phase: group.phase }),
        ...(group.followUp !== undefined && { followUp: group.followUp }),
        role: group.role,
        ...(group.role === "subagent" && {
          dispatchRole: commonDispatchRole(inputs, labelled),
        }),
        model,
        effort: hasText(effort) ? effort : null,
        ...pickCounters(typed),
        ...(typed.bands !== undefined && { bands: typed.bands }),
      };

      out.push(row);
    }
  }

  return out.toSorted(
    (a, b) =>
      STAGE_ORDER.indexOf(a.stage) - STAGE_ORDER.indexOf(b.stage) ||
      (a.phase ?? "").localeCompare(b.phase ?? "") ||
      HOST_ROLES.indexOf(a.role) - HOST_ROLES.indexOf(b.role) ||
      usageKey(a.model, a.effort).localeCompare(usageKey(b.model, b.effort))
  );
};

const foldHostResponses = (
  result: HostUsageResult,
  stages: readonly Milestone[],
  aliases: ReadonlyMap<string, string>
):
  | {
      responses: HostResponseAggregate[];
      agentsDropped: boolean;
    }
  | undefined => {
  const source = result.response;

  if (source === undefined) {
    return undefined;
  }

  let firstMilestone = Infinity;

  for (const stage of stages) {
    firstMilestone = Math.min(firstMilestone, stage.atMs);
  }

  const hostGap = readGap(result.notes, "host");
  let agentsDropped = false;

  const groups = foldResponses(
    result.rows.filter((row) => row.skip !== "repeat"),
    (row) => {
      const { role } = row;
      const agent = aliases.get(row.responseActor ?? "");

      if (agent === undefined && hasText(row.responseActor)) {
        agentsDropped = true;
      }

      return {
        stage:
          row.atMs >= firstMilestone ? effectiveStageOf(row) : "unattributed",
        role,
        basis: source.basis,
        coverage:
          source.limited === true ||
          hasText(result.unavailable) ||
          readGap(result.notes, role) !== undefined ||
          agent === undefined
            ? "partial"
            : "complete",
        ...(agent !== undefined && { agent }),
      } as const;
    }
  );

  const aggregates = groups.map(
    ({ response, members, tools }): HostResponseAggregate => ({
      ...response,
      ...(response.coverage === "complete" && hostGap === undefined && tools),
      ...(response.role === "subagent" && {
        dispatchRole: commonDispatchRole(members, response.agent !== undefined),
      }),
      models: boundModels(foldRows(members).models),
    })
  );

  for (const role of HOST_ROLES) {
    const incomplete =
      readGap(result.notes, role) !== undefined ||
      (role === "host" ? hasText(result.unavailable) : hostGap === "stopped");

    if (incomplete && !aggregates.some((group) => group.role === role)) {
      aggregates.push({
        stage: "unattributed",
        role,
        basis: source.basis,
        coverage: "unknown",
      });
    }
  }

  return { responses: aggregates, agentsDropped };
};

/** A time at which an agent ran a render or wrote its story; `hostId` names the host session of that agent. */
export interface RenderMark {
  atMs: number;
  hostId?: string | undefined;
}

interface HostUsageInput {
  startMs: number;
  endMs: number;
  home: string;
  env: (name: string) => string | undefined;
  stages: readonly Milestone[];
  /** The follow-ups in time order, dropped ones included; `own` marks those that this host session reopened. */
  followUps?: readonly { reopenedMs: number; own: boolean }[];
  phases?: readonly PhaseMilestone[];
  launches?: LaunchScope | undefined;
  /** The design session of an increment: its `child-orchestrator` launches also match. */
  parentLaunches?: LaunchScope | undefined;
  /** The marks of this session's renders, and the launch records of the render calls, whose agents did walkthrough work. */
  renders?: { marks: readonly RenderMark[]; launches: LaunchScope } | undefined;
  /** Spans of host sessions that other runs of the report already count; this read drops the rows inside them. */
  excludeWindows?: readonly HostWindow[] | undefined;
  /** Read instead of the session that the environment names; the same id checks apply. */
  sessionId?: string;
  /** The model that a transcript without one ran on; absent for another session than the rendering host's. */
  hostModel?: string | undefined;
  /** This read numbers its labels after those of earlier host sessions. */
  aliasStart?: AliasSerials;
  /** Also fold the host rows by these phases, from the same read, into `roundRows`. */
  roundPhases?: readonly PhaseMilestone[];
}

type HostSessionRead = HostUsageFacts & {
  /** The next session's `aliasStart`. */
  aliasNext: AliasSerials;
  roundRows?: HostUsageRow[];
};

const userTurnsOf = (
  { userMessages, unavailable, notes }: StoreRead,
  stages: readonly Milestone[],
  followUpStartMs: readonly number[]
) => {
  if (
    !userMessages ||
    unavailable !== undefined ||
    readGap(notes, "host") !== undefined
  ) {
    return {};
  }

  const userTurnsByStage: Partial<Record<HostStage, number>> = {};

  for (const atMs of userMessages) {
    const stage = stageAt(stages, atMs);
    userTurnsByStage[stage] = (userTurnsByStage[stage] ?? 0) + 1;
  }

  const userTurnsByFollowUp = followUpStartMs.map(
    (_, index) =>
      userMessages.filter(
        (atMs) => followUpAt(followUpStartMs, atMs) === index + 1
      ).length
  );

  return {
    userTurns: userMessages.length,
    userTurnsByStage,
    ...(userTurnsByFollowUp.length > 0 && { userTurnsByFollowUp }),
  };
};

/** A follow-up starts at the user's request: the last message before its reopening, in the session that reopened it. */
const followUpStartsOf = (
  { userMessages = [] }: StoreRead,
  followUps: NonNullable<HostUsageInput["followUps"]>
) =>
  followUps.flatMap(({ reopenedMs, own }, index) => {
    const after = followUps[index - 1]?.reopenedMs ?? -Infinity;

    const requests = own
      ? userMessages.filter((atMs) => atMs > after && atMs <= reopenedMs)
      : [];

    return requests.length > 0
      ? [{ reopenedMs, startMs: Math.max(...requests) }]
      : [];
  });

const keepsItsStage = (stage: HostStage) =>
  stage === "verification" || stage === "lite review";

/**
 * From the first request to its reopening, only a verification or a lite review keeps its stage.
 * Before a later reopening the clock already reads `implementation`, so only the first follow-up changes it.
 */
const clockFromRequest = (
  clock: readonly Milestone[],
  [first]: NonNullable<HostUsageInput["followUps"]>,
  starts: ReturnType<typeof followUpStartsOf>
): readonly Milestone[] => {
  const request = starts.find(
    ({ reopenedMs }) => reopenedMs === first?.reopenedMs
  );

  if (!request) {
    return clock;
  }

  const { startMs, reopenedMs } = request;

  return [
    ...clock.map((milestone): Milestone =>
      milestone.atMs > startMs &&
      milestone.atMs < reopenedMs &&
      !keepsItsStage(milestone.stage)
        ? { ...milestone, stage: "implementation" }
        : milestone
    ),
    ...(keepsItsStage(stageAt(clock, startMs))
      ? []
      : [{ stage: "implementation" as const, atMs: startMs }]),
  ];
};

/** Only a store that dates the start of a message can give a span. */
const spansOf = (
  agents: NonNullable<StoreRead["agents"]>,
  calls: readonly ModelCall[],
  own: LaunchScope | undefined
) =>
  agents.flatMap(({ id, launchPrompt }) => {
    const files = new Set(
      launchesIn(launchPrompt ?? "", own).map((launch) => launch.file)
    );

    const times = calls.flatMap(({ responseActor, firstAtMs, atMs }) =>
      responseActor === id && firstAtMs !== undefined
        ? [{ firstAtMs, atMs }]
        : []
    );

    return files.size > 0 && times.length > 0
      ? {
          files: [...files],
          startMs: Math.min(...times.map((time) => time.firstAtMs)),
          endMs: Math.max(...times.map((time) => time.atMs)),
        }
      : [];
  });

/** A whole-second time counts from the end of its second: from its start, a mark in that second would often pick the next turn. */
const startOfCall = ({ firstAtMs, atMs, wholeSecond }: ModelCall) =>
  (firstAtMs ?? atMs) + (wholeSecond ? 999 : 0);

const messageKey = ({ role, responseActor, atMs }: ModelCall) =>
  JSON.stringify([role, responseActor, atMs]);

/** For each mark, the message of the latest call that the marking agent had started by then. A mark after the window marks nothing, because its turn was not read. */
const markedMessages = (
  calls: readonly ModelCall[],
  roles: ReadonlyMap<string, DispatchRole>,
  marks: readonly RenderMark[],
  { sessionId, endMs }: { sessionId: string; endMs: number }
) =>
  new Set(
    marks.flatMap(({ atMs, hostId }) => {
      if (atMs > endMs) {
        return [];
      }

      // The session's own id also covers a child orchestrator that shares it; another id names a child session of this read.
      const marking =
        hostId === undefined || hostId === sessionId
          ? ({ role, responseActor }: ModelCall) =>
              role === "host" ||
              roles.get(responseActor ?? "") === "child-orchestrator"
          : ({ responseActor }: ModelCall) => responseActor === hostId;

      let latest: ModelCall | undefined;

      for (const call of calls) {
        if (
          call.skip === undefined &&
          marking(call) &&
          startOfCall(call) <= atMs &&
          (latest === undefined || startOfCall(call) > startOfCall(latest))
        ) {
          latest = call;
        }
      }

      return latest ? [messageKey(latest)] : [];
    })
  );

export const placeCalls = (
  read: SessionTree,
  {
    stages: clock,
    followUps = [],
    launches,
    parentLaunches,
    renders,
    sessionId,
    endMs,
  }: Pick<
    HostUsageInput,
    "stages" | "followUps" | "launches" | "parentLaunches" | "renders" | "endMs"
  > & { sessionId: string }
): HostUsageResult => {
  const { calls, agents = [], response, unavailable, notes } = read;

  const roles = new Map(
    agents.map(({ id, launchPrompt }) => [
      id,
      dispatchRoleOf(launchPrompt, [launches, parentLaunches]),
    ])
  );

  const followUpStarts = followUpStartsOf(read, followUps);

  const stages = clockFromRequest(clock, followUps, followUpStarts);

  // A session that dated no request for a follow-up counts it from the reopening.
  const followUpStartMs = followUps.map(
    ({ reopenedMs }) =>
      followUpStarts.find((start) => start.reopenedMs === reopenedMs)
        ?.startMs ?? reopenedMs
  );

  const spans = spansOf(agents, calls, launches);

  const marked = markedMessages(calls, roles, renders?.marks ?? [], {
    sessionId,
    endMs,
  });

  const renderAgents = new Set(
    agents.flatMap(({ id, launchPrompt }) =>
      launchesIn(launchPrompt ?? "", renders?.launches).length > 0 ? [id] : []
    )
  );

  return {
    rows: calls.map((call) => {
      const followUp = followUpAt(followUpStartMs, call.atMs);

      return {
        ...call,
        ...(followUp !== undefined && { followUp }),
        stage:
          marked.has(messageKey(call)) ||
          renderAgents.has(call.responseActor ?? "")
            ? "walkthrough"
            : stageAt(stages, call.atMs),
        ...(call.role === "subagent" && {
          dispatchRole: roles.get(call.responseActor ?? "") ?? "unknown",
        }),
      };
    }),
    ...(agents.length > 0 && { childSessionIds: agents.map(({ id }) => id) }),
    ...(spans.length > 0 && { subagentSpans: spans }),
    ...(followUpStarts.length > 0 && { followUpStarts }),
    response,
    ...userTurnsOf(read, stages, followUpStartMs),
    ...(unavailable !== undefined && { unavailable }),
    ...(notes && { notes }),
  };
};

/** A failed check or read gives a rowless result that names why. `childSessionIds` and `followUpStarts` never reach the folded facts. */
export const readHostRaw = (
  platform: PlatformId | null,
  input: HostUsageInput,
  fsPort: HostUsageFs
): HostUsageResult => {
  const { sessionId: namedSession, excludeWindows = [], ...query } = input;

  if (platform === null) {
    return { rows: [], unavailable: "no adapter" };
  }

  const sessionId = namedSession ?? rawHostSessionId(platform, input.env);

  if (!hasText(sessionId)) {
    return { rows: [], unavailable: "no host id" };
  }

  if (validSessionId(sessionId) === null) {
    return { rows: [], unavailable: "invalid host id" };
  }

  if (!Number.isFinite(input.startMs)) {
    return { rows: [], unavailable: "invalid session start" };
  }

  // A window names a host session by its own id or by a descendant's actor id, since Codex and OpenCode read children through the parent.
  const owned = (row: UsageRow) =>
    excludeWindows.some(
      (window) =>
        window.platform === platform &&
        (window.hostId === sessionId || window.hostId === row.responseActor) &&
        row.atMs >= window.startMs &&
        row.atMs <= window.endMs
    );

  try {
    const read = readSessionTree(
      platform,
      {
        sessionId,
        startMs: query.startMs,
        endMs: query.endMs,
        home: query.home,
        env: query.env,
        hostModel: query.hostModel,
        budget: { remaining: MAX_TOTAL_BYTES },
      },
      fsPort
    );

    const placed = placeCalls(read, { ...input, sessionId });

    return { ...placed, rows: placed.rows.filter((row) => !owned(row)) };
  } catch (error) {
    return { rows: [], unavailable: readErrorReason(error) };
  }
};

/* oxlint-disable eslint/complexity -- host usage completeness folds every adapter note and response signal; refactor deferred. */
export const foldHostUsage = (
  platform: PlatformId | null,
  input: HostUsageInput,
  res: HostUsageResult
): HostSessionRead => {
  const { aliasStart = { host: 0, subagent: 0 }, roundPhases } = input;

  try {
    const { unavailable, notes } = res;

    const hostComplete =
      unavailable === undefined && readGap(notes, "host") === undefined;

    const subagentComplete =
      hostComplete && readGap(notes, "subagent") === undefined;

    const subagentRows = res.rows.filter((r) => r.role === "subagent");

    const subagentActorsComplete =
      subagentComplete &&
      subagentRows.every((r) => r.responseActor !== undefined);

    const subagentCount = subagentActorsComplete
      ? new Set(subagentRows.map((r) => r.responseActor)).size
      : undefined;

    let maxSubagentDepth: number | undefined;

    if (
      subagentActorsComplete &&
      subagentRows.every((r) => r.depth !== undefined)
    ) {
      maxSubagentDepth = 0;

      for (const row of subagentRows) {
        maxSubagentDepth = Math.max(maxSubagentDepth, row.depth ?? 0);
      }
    }

    const { aliases, serial: aliasNext } = aliasesOf(res.rows, aliasStart);
    const responseFold = foldHostResponses(res, input.stages, aliases);

    const rows = foldHostRows(
      res.rows,
      input.phases ?? [],
      hostComplete,
      subagentComplete,
      aliases
    );

    const roundRows = roundPhases
      ? foldHostRows(
          res.rows.filter((r) => r.role === "host"),
          roundPhases,
          hostComplete,
          subagentComplete,
          aliases
        )
      : undefined;

    return {
      platform,
      rows,
      ...(roundRows !== undefined && { roundRows }),
      aliasNext,
      ...(res.userTurns !== undefined && { userTurns: res.userTurns }),
      ...(res.userTurnsByStage && { userTurnsByStage: res.userTurnsByStage }),
      ...(res.userTurnsByFollowUp && {
        userTurnsByFollowUp: res.userTurnsByFollowUp,
      }),
      ...(!(subagentCount === undefined) && { subagentCount }),
      ...(!(maxSubagentDepth === undefined) && { maxSubagentDepth }),
      ...(!(unavailable === undefined) && { unavailable }),
      ...(!(notes === undefined) && { notes }),
      ...(responseFold !== undefined && { responses: responseFold.responses }),
      agentsDropped: responseFold?.agentsDropped === true,
    };
  } catch (error) {
    return {
      platform,
      rows: [],
      agentsDropped: false,
      aliasNext: aliasStart,
      unavailable: readErrorReason(error),
    };
  }
};
/* oxlint-enable eslint/complexity */

export const nodeHostUsageFs: HostUsageFs = {
  list(dir) {
    try {
      return fs.readdirSync(dir);
    } catch (error) {
      if (["ENOENT", "ENOTDIR"].includes(nodeErrorCode(error) ?? "")) {
        return [];
      }

      throw error;
    }
  },
  stat(file) {
    try {
      const s = fs.statSync(file);

      return { size: s.size, mtimeMs: s.mtimeMs };
    } catch (error) {
      if (["ENOENT", "ENOTDIR"].includes(nodeErrorCode(error) ?? "")) {
        return null;
      }

      throw error;
    }
  },
  read(file, maxBytes) {
    const fd = fs.openSync(file, "r");

    try {
      const chunks: Buffer[] = [];
      let total = 0;

      while (total < maxBytes) {
        const data = Buffer.allocUnsafe(
          Math.min(1024 * 1024, maxBytes - total)
        );

        const count = fs.readSync(fd, data, 0, data.length, null);

        if (!count) {
          break;
        }

        chunks.push(data.subarray(0, count));
        total += count;
      }

      return Buffer.concat(chunks, total);
    } finally {
      fs.closeSync(fd);
    }
  },
  decompress:
    typeof zlib.zstdDecompressSync === "function"
      ? (data, maxBytes) =>
          zlib.zstdDecompressSync(data, { maxOutputLength: maxBytes })
      : null,
  readDb(file, use) {
    // NOTE: SQLite reports a missing file without its native code.
    fs.statSync(file);
    const { DatabaseSync } = getSqlite();
    const db = new DatabaseSync(file, { readOnly: true });

    try {
      return use(db);
    } finally {
      db.close();
    }
  },
};
