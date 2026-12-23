import fs from "node:fs";
import zlib from "node:zlib";

import { nodeErrorCode } from "../fs-ext.ts";
import { hasText } from "../json.ts";
import { readOpencodeMessages } from "../opencode-db.ts";
import type { PlatformId } from "../platform-registry.ts";
import { validSessionId } from "../session.ts";
import { USAGE_ADAPTERS } from "./adapters.ts";
import { readAgySqliteGenMetadata } from "./agy.ts";
import {
  addRebuilds,
  boundModels,
  cacheRebuilds,
  foldRows,
  OTHER_KEY,
} from "./bands.ts";
import type {
  DispatchRole,
  LaunchRecord,
  LaunchScope,
} from "./dispatch-role.ts";
import { MAX_TOTAL_BYTES, phaseAt, readErrorReason } from "./read.ts";
import {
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
  HostUsageAdapter,
  HostUsageFacts,
  HostUsageFs,
  HostUsageRow,
  HostUsageResult,
  HostWindow,
  Milestone,
  PhaseMilestone,
  ToolTally,
  UsageRow,
} from "./rows.ts";

// Host collection never yields delegate rows; they count with the host, as the Copilot notes do.
const hostRoleOf = (role: UsageRow["role"]) =>
  role === "subagent" ? "subagent" : "host";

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
      const serialKey = hostRoleOf(r.role);
      serial[serialKey] += 1;
      aliases.set(r.responseActor, `${r.role}-${serial[serialKey]}`);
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
    const role = hostRoleOf(r.role);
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

      const turns =
        roleComplete && active.every((r) => r.turns !== undefined)
          ? active.reduce((total, r) => total + (r.turns ?? 0), 0)
          : undefined;

      const toolCalls =
        roleComplete &&
        (active.length > 0 || callsOnly) &&
        active.every((r) => r.toolCalls !== undefined)
          ? active.reduce((total, r) => total + (r.toolCalls ?? 0), 0)
          : undefined;

      const toolTurns =
        roleComplete &&
        (active.length > 0 || callsOnly) &&
        active.every((r) => r.toolTurns !== undefined)
          ? active.reduce((total, r) => total + (r.toolTurns ?? 0), 0)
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
    if (row.role === "delegate" || (row.skipResponse && row.turns !== 0)) {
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

export const hostSessionId = (
  platform: PlatformId | null,
  env: (name: string) => string | undefined
) => {
  const adapter = platform ? USAGE_ADAPTERS[platform] : undefined;
  const sessionId = adapter?.sessionEnv.map(env).find(Boolean);

  return hasText(sessionId) && validSessionId(sessionId) !== null
    ? sessionId
    : undefined;
};

interface HostUsageInput {
  startMs: number;
  endMs: number;
  home: string;
  env: (name: string) => string | undefined;
  stages: readonly Milestone[];
  phases?: readonly PhaseMilestone[];
  launches?: readonly LaunchRecord[];
  sessionName?: string;
  /** The design session of an increment: its `child-orchestrator` launches also match. */
  parentLaunches?: LaunchScope | undefined;
  /** Spans of host sessions that other runs of the report already count; this read drops the rows inside them. */
  excludeWindows?: readonly HostWindow[] | undefined;
  /** Read this host session instead of the one the environment names; the same id checks apply. */
  sessionId?: string;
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

type HostAdapters = Partial<
  Record<PlatformId, Omit<HostUsageAdapter, "storeRoot">>
>;

/** Runs the adapter once; a failed check or read gives a rowless result that names why. `childSessionIds` stays on this result and never reaches the folded facts. */
export const readHostRaw = (
  platform: PlatformId | null,
  input: HostUsageInput,
  fsPort: HostUsageFs,
  adapters: HostAdapters = USAGE_ADAPTERS
): HostUsageResult => {
  const {
    sessionId: namedSession,
    aliasStart,
    roundPhases,
    excludeWindows = [],
    ...query
  } = input;

  const adapter = platform ? adapters[platform] : undefined;

  if (!adapter) {
    return { rows: [], unavailable: "no adapter" };
  }

  const sessionId =
    namedSession ?? adapter.sessionEnv.map(input.env).find(Boolean);

  if (!hasText(sessionId)) {
    return { rows: [], unavailable: "no host id" };
  }

  if (validSessionId(sessionId) === null) {
    return { rows: [], unavailable: "invalid host id" };
  }

  if (!Number.isFinite(input.startMs)) {
    return { rows: [], unavailable: "invalid session start" };
  }

  try {
    const result = adapter.read(
      {
        ...query,
        sessionId,
        collectResponses: true,
        budget: { remaining: MAX_TOTAL_BYTES },
      },
      fsPort
    );

    // A window names a host session by its own id or by a descendant's actor id, since Codex and OpenCode read children through the parent.
    const owned = (row: UsageRow) =>
      excludeWindows.some(
        (window) =>
          window.platform === platform &&
          (window.hostId === sessionId ||
            window.hostId === row.responseActor) &&
          row.atMs >= window.startMs &&
          row.atMs <= window.endMs
      );

    return excludeWindows.length > 0
      ? { ...result, rows: result.rows.filter((row) => !owned(row)) }
      : result;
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
          res.rows.filter((r) => hostRoleOf(r.role) === "host"),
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
      ...(hostComplete &&
        res.userTurns !== undefined && { userTurns: res.userTurns }),
      ...(hostComplete &&
        res.userTurns !== undefined &&
        res.userTurnsByStage !== undefined && {
          userTurnsByStage: res.userTurnsByStage,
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

export const readHostUsage = (
  platform: PlatformId | null,
  input: HostUsageInput,
  fsPort: HostUsageFs,
  adapters: HostAdapters = USAGE_ADAPTERS
) =>
  foldHostUsage(
    platform,
    input,
    readHostRaw(platform, input, fsPort, adapters)
  );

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
  sqliteGenMetadata: (file) =>
    readAgySqliteGenMetadata(file, { throwOnError: true }),
  opencodeMessages: readOpencodeMessages,
};
