import fs from "node:fs";
import zlib from "node:zlib";

import { nodeErrorCode } from "../fs-ext.ts";
import { hasText } from "../json.ts";
import { sessionEnv } from "../platform-registry.ts";
import type { PlatformId } from "../platform-registry.ts";
import { validSessionId } from "../session.ts";
import { getSqlite } from "../sqlite.ts";
import { readSessionTree } from "./adapters.ts";
import {
  addRebuilds,
  boundModels,
  cacheRebuilds,
  foldRows,
  OTHER_KEY,
} from "./bands.ts";
import { dispatchRoleOf, launchesIn } from "./dispatch-role.ts";
import type { DispatchRole, LaunchScope } from "./dispatch-role.ts";
import { MAX_TOTAL_BYTES, phaseAt, readErrorReason, stageAt } from "./read.ts";
import {
  activitySum,
  mergeCopilot,
  HOST_ROLES,
  MAX_RESPONSE_AGENTS,
  splitUsageKey,
  STAGE_ORDER,
  tallyRow,
  toolTally,
  toolTotals,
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
  StoreRead,
  ToolTally,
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

/** Labels one read may still assign: earlier sessions' labels count against the same cap, so every label passes the gate. */
const aliasRoom = (start: AliasSerials) =>
  MAX_RESPONSE_AGENTS - start.host - start.subagent;

// One role across the members gives that role; mixed or missing roles, or an agent with no label, give `unknown`.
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

/** The sum of the rows' tallies; undefined when a row has none, so an unmeasured call never counts as 0. */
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
  rows: readonly (UsageRow & { stage: HostStage })[],
  phases: readonly PhaseMilestone[],
  hostComplete: boolean,
  subagentComplete: boolean,
  aliasStart: AliasSerials
) => {
  const aliases = new Map<string, string>();
  const serial = { ...aliasStart };
  const room = aliasRoom(aliasStart);

  for (const r of rows) {
    if (
      hasText(r.responseActor) &&
      !aliases.has(r.responseActor) &&
      aliases.size < room
    ) {
      serial[r.role] += 1;
      aliases.set(r.responseActor, `${r.role}-${serial[r.role]}`);
    }
  }

  const groups = new Map<
    string,
    {
      stage: HostStage;
      phase: string | undefined;
      role: HostRole;
      rows: UsageRow[];
      agent?: string;
      advisor: boolean;
    }
  >();

  for (const r of rows) {
    const phase = phaseAt(phases, r.atMs);
    const { role } = r;
    const agent = aliases.get(r.responseActor ?? "");
    // Agents of different Dispatch roles stay apart, so the row keeps the role that its tier needs.
    const stage = effectiveStageOf(r);
    const advisor = r.advisor === true;
    const gKey = `${stage}\0${phase ?? ""}\0${role}\0${agent ?? ""}\0${r.dispatchRole ?? ""}\0${advisor}`;

    const group = groups.get(gKey) ?? {
      stage,
      phase,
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
    const byKey = new Map<string, UsageRow[]>();

    for (const r of group.rows) {
      const k = usageKey(r.model, r.effort);
      const list = byKey.get(k) ?? [];
      list.push(r);
      byKey.set(k, list);
    }

    const perKey: Record<
      string,
      BandedCounters & { reasoningInOutput?: boolean }
    > = {};

    for (const [k, list] of byKey) {
      const folded = foldRows(list);
      const entry = folded.models[k];

      if (!entry) {
        continue;
      }

      perKey[k] = {
        ...entry,
        ...(!(folded.reasoningInOutput === undefined) && {
          reasoningInOutput: folded.reasoningInOutput,
        }),
      };
    }

    const bounded = boundModels(perKey);

    const roleComplete =
      group.role === "host" ? hostComplete : subagentComplete;

    for (const [k, value] of Object.entries(bounded)) {
      const { model, effort } = splitUsageKey(k);
      // SAFETY: `bounded` is produced by foldRows, which builds only BandedCounters values.
      const typed = value as BandedCounters & { reasoningInOutput?: boolean };

      const inputs =
        k === OTHER_KEY
          ? [...byKey].flatMap(([key, list]) =>
              key === OTHER_KEY || !Object.hasOwn(bounded, key) ? list : []
            )
          : (byKey.get(k) ?? []);

      const active = inputs.filter((r) => !r.skipResponse);

      // A model that only other contexts called (an advisor) made no tool call, which is a measured zero.
      const callsOnly =
        inputs.length > 0 &&
        inputs.every((r) => r.skipResponse === true && r.turns === 0);

      const turns = roleComplete ? activitySum(active, "turns") : undefined;
      const countsTools = roleComplete && (active.length > 0 || callsOnly);

      const toolCalls = countsTools
        ? activitySum(active, "toolCalls")
        : undefined;

      const toolTurns = countsTools
        ? activitySum(active, "toolTurns")
        : undefined;

      const labelled =
        !inputs.some((r) => r.copilot) || group.agent !== undefined;

      const precise = inputs.every((r) => r.depth !== undefined) && labelled;

      let maxDepth: number | undefined;

      if (
        (roleComplete || inputs.every((r) => r.copilot)) &&
        precise &&
        group.role === "subagent"
      ) {
        maxDepth = 0;

        for (const input of inputs) {
          maxDepth = Math.max(maxDepth, input.depth ?? 0);
        }
      }

      const copilot = mergeCopilot(inputs.map((r) => r.copilot));

      if (copilot !== undefined && group.agent === undefined) {
        copilot.actorCoverage = "partial";
        copilot.lineageCoverage = "unknown";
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
        ...(copilot !== undefined && { copilot }),
        ...(!(group.phase === undefined) && { phase: group.phase }),
        role: group.role,
        ...(group.role === "subagent" && {
          dispatchRole: commonDispatchRole(inputs, labelled),
        }),
        model,
        effort: hasText(effort) ? effort : null,
        input: typed.input,
        output: typed.output,
        ...(typed.cacheRead !== undefined && { cacheRead: typed.cacheRead }),
        ...(typed.cacheWrite !== undefined && { cacheWrite: typed.cacheWrite }),
        ...(typed.cacheWrite5m !== undefined && {
          cacheWrite5m: typed.cacheWrite5m,
        }),
        ...(typed.cacheWrite1h !== undefined && {
          cacheWrite1h: typed.cacheWrite1h,
        }),
        ...(typed.reasoning !== undefined && { reasoning: typed.reasoning }),
        ...(typed.bands !== undefined && { bands: typed.bands }),
        ...(typed.reasoningInOutput !== undefined && {
          reasoningInOutput: typed.reasoningInOutput,
        }),
      };

      out.push(row);
    }
  }

  const sorted = out.toSorted(
    (a, b) =>
      STAGE_ORDER.indexOf(a.stage) - STAGE_ORDER.indexOf(b.stage) ||
      (a.phase ?? "").localeCompare(b.phase ?? "") ||
      HOST_ROLES.indexOf(a.role) - HOST_ROLES.indexOf(b.role) ||
      usageKey(a.model, a.effort).localeCompare(usageKey(b.model, b.effort))
  );

  return { rows: sorted, serial };
};

// oxlint-disable-next-line eslint/complexity -- response grouping enumerates every agent/tool-coverage combination; refactor deferred.
const foldHostResponses = (
  result: HostUsageResult,
  stages: readonly Milestone[],
  aliasStart: AliasSerials
):
  | {
      responses: HostResponseAggregate[];
      agentsDropped: boolean;
      serial: AliasSerials;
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

  const aliases = new Map<string, string>();
  const serial = { ...aliasStart };
  const room = aliasRoom(aliasStart);
  const hasHostNotes = Object.keys(result.notes?.host ?? {}).length > 0;
  let agentsDropped = false;

  const groups = new Map<
    string,
    {
      aggregate: HostResponseAggregate;
      members: UsageRow[];
      tools: ToolTally;
    }
  >();

  for (const row of result.rows) {
    // A skipped row of turns 0 is a call of another context: its tokens count, and it is no response.
    if (row.skipResponse && row.turns !== 0) {
      continue;
    }

    const { role } = row;

    const stage =
      row.atMs >= firstMilestone ? effectiveStageOf(row) : "unattributed";

    const actor =
      row.responseActor === undefined
        ? undefined
        : `${role}\0${row.responseActor}`;

    if (actor !== undefined && !aliases.has(actor) && aliases.size < room) {
      serial[role] += 1;
      aliases.set(actor, `${role}-${serial[role]}`);
    } else if (actor !== undefined && !aliases.has(actor)) {
      agentsDropped = true;
    }

    const agent = actor === undefined ? undefined : aliases.get(actor);
    const key = `${stage}\0${role}\0${agent ?? ""}`;

    const coverage =
      source.limited === true ||
      hasText(result.unavailable) ||
      result.notes?.[role] !== undefined ||
      agent === undefined
        ? "partial"
        : "complete";

    let entry = groups.get(key);

    if (!entry) {
      entry = {
        aggregate: {
          stage,
          role,
          basis: source.basis,
          coverage,
          observed: 0,
          uncachedInput: 0,
          ...(!(agent === undefined) && { agent }),
        },
        members: [],
        tools: toolTally(),
      };
      groups.set(key, entry);
    }

    entry.members.push(row);

    if (!row.skipResponse) {
      tallyRow(entry.aggregate, entry.tools, row);
    }
  }

  const aggregates = [...groups.values()].map(
    ({ aggregate, members, tools }) => {
      if (aggregate.coverage === "complete" && !hasHostNotes) {
        Object.assign(aggregate, toolTotals(tools));
      }

      if (aggregate.role === "subagent") {
        aggregate.dispatchRole = commonDispatchRole(
          members,
          aggregate.agent !== undefined
        );
      }

      aggregate.models = boundModels(foldRows(members).models);

      return aggregate;
    }
  );

  for (const role of HOST_ROLES) {
    const incomplete =
      result.notes?.[role] !== undefined ||
      (role === "host"
        ? hasText(result.unavailable)
        : result.notes?.host?.["read budget reached"] !== undefined);

    if (incomplete && !aggregates.some((group) => group.role === role)) {
      aggregates.push({
        stage: "unattributed",
        role,
        basis: source.basis,
        coverage: "unknown",
      });
    }
  }

  return { responses: aggregates, agentsDropped, serial };
};

interface HostUsageInput {
  startMs: number;
  endMs: number;
  home: string;
  env: (name: string) => string | undefined;
  stages: readonly Milestone[];
  phases?: readonly PhaseMilestone[];
  /** The launch records of the reported session, which name the role of each subagent. */
  launches?: LaunchScope | undefined;
  /** The design session of an increment: its `child-orchestrator` launches also match. */
  parentLaunches?: LaunchScope | undefined;
  /** Spans of host sessions that other runs of the report already count; this read drops the rows inside them. */
  excludeWindows?: readonly HostWindow[] | undefined;
  /** Read this host session instead of the one the environment names; the same id checks apply. */
  sessionId?: string;
  /** The model that a transcript without one ran on; absent for another session than the rendering host's. */
  hostModel?: string | undefined;
  /** Labels earlier host sessions of the same report already used; this read numbers its labels after them. */
  aliasStart?: AliasSerials;
  /** Also fold the host rows by these phases, from the same read, into `roundRows`. */
  roundPhases?: readonly PhaseMilestone[];
}

export type HostSessionRead = HostUsageFacts & {
  /** The label counts after this read; the next session's `aliasStart`. */
  aliasNext: AliasSerials;
  roundRows?: HostUsageRow[];
};

/** The user turns of a session that was read in full, by the stage they fall in. */
const userTurnsOf = (
  { userMessages, unavailable, notes }: StoreRead,
  stages: readonly Milestone[]
) => {
  if (
    !userMessages ||
    unavailable !== undefined ||
    Object.keys(notes?.host ?? {}).length > 0
  ) {
    return {};
  }

  const userTurnsByStage: Partial<Record<HostStage, number>> = {};

  for (const atMs of userMessages) {
    const stage = stageAt(stages, atMs);
    userTurnsByStage[stage] = (userTurnsByStage[stage] ?? 0) + 1;
  }

  return { userTurns: userMessages.length, userTurnsByStage };
};

/** The wall span of each agent whose prompt names a launched file. Only a store that dates the start of a message can give one. */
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

/** Places the calls of one host session: the stage of each, and the Dispatch role that its agent was launched in. */
export const placeCalls = (
  read: StoreRead,
  {
    stages,
    launches,
    parentLaunches,
  }: Pick<HostUsageInput, "stages" | "launches" | "parentLaunches">
): HostUsageResult => {
  const { calls, agents = [], response, unavailable, notes } = read;

  const roles = new Map(
    agents.map(({ id, launchPrompt }) => [
      id,
      dispatchRoleOf(launchPrompt, [launches, parentLaunches]),
    ])
  );

  const spans = spansOf(agents, calls, launches);

  return {
    rows: calls.map((call) => ({
      ...call,
      stage: stageAt(stages, call.atMs),
      ...(call.role === "subagent" && {
        dispatchRole: roles.get(call.responseActor ?? "") ?? "unknown",
      }),
    })),
    ...(agents.length > 0 && { childSessionIds: agents.map(({ id }) => id) }),
    ...(spans.length > 0 && { subagentSpans: spans }),
    ...(response && { response }),
    ...userTurnsOf(read, stages),
    ...(unavailable !== undefined && { unavailable }),
    ...(notes && { notes }),
  };
};

/** Reads one host session's store once; a failed check or read gives a rowless result that names why. `childSessionIds` stays on this result and never reaches the folded facts. */
export const readHostRaw = (
  platform: PlatformId | null,
  input: HostUsageInput,
  fsPort: HostUsageFs
): HostUsageResult => {
  const { sessionId: namedSession, excludeWindows = [], ...query } = input;

  if (platform === null) {
    return { rows: [], unavailable: "no adapter" };
  }

  const sessionId =
    namedSession ?? sessionEnv(platform).map(input.env).find(Boolean);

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

    const placed = placeCalls(read, input);

    return { ...placed, rows: placed.rows.filter((row) => !owned(row)) };
  } catch (error) {
    return { rows: [], unavailable: readErrorReason(error) };
  }
};

/* oxlint-disable eslint/complexity -- host usage completeness folds every adapter note and response signal; refactor deferred. */
/** Folds one raw read into the facts a report keeps, numbering agent labels after `aliasStart`. */
export const foldHostUsage = (
  platform: PlatformId | null,
  input: HostUsageInput,
  res: HostUsageResult
): HostSessionRead => {
  const { aliasStart = { host: 0, subagent: 0 }, roundPhases } = input;

  try {
    const { unavailable, notes } = res;

    const hostComplete =
      unavailable === undefined && Object.keys(notes?.host ?? {}).length === 0;

    const subagentComplete =
      hostComplete && Object.keys(notes?.subagent ?? {}).length === 0;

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

    const responseFold = foldHostResponses(res, input.stages, aliasStart);

    const folded = foldHostRows(
      res.rows,
      input.phases ?? [],
      hostComplete,
      subagentComplete,
      aliasStart
    );

    // Both folds label from the same start; the larger count keeps the next session's labels clear of either.
    const serials = [folded.serial, responseFold?.serial ?? aliasStart];

    const aliasNext = {
      host: Math.max(...serials.map((serial) => serial.host)),
      subagent: Math.max(...serials.map((serial) => serial.subagent)),
    };

    const roundRows = roundPhases
      ? foldHostRows(
          res.rows.filter((r) => r.role === "host"),
          roundPhases,
          hostComplete,
          subagentComplete,
          aliasStart
        ).rows
      : undefined;

    return {
      platform,
      rows: folded.rows,
      ...(roundRows !== undefined && { roundRows }),
      aliasNext,
      ...(res.userTurns !== undefined && { userTurns: res.userTurns }),
      ...(res.userTurnsByStage && { userTurnsByStage: res.userTurnsByStage }),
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
