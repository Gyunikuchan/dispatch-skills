import { hasText } from "../../lib/json.ts";
import type { PlatformId } from "../../lib/platform-registry.ts";
import {
  addRebuilds,
  boundedKeyOf,
  boundModels,
  cacheRebuilds,
  foldRows,
} from "../../lib/usage/bands.ts";
import {
  pickCounters,
  usageKey,
  splitUsageKey,
} from "../../lib/usage/counters.ts";
import type {
  BandedCounters,
  DiagnosticModelUsage,
  CacheRebuilds,
  Surcharges,
} from "../../lib/usage/counters.ts";
import {
  MAX_RESPONSE_AGENTS,
  mergeEvidence,
  activitySum,
  foldResponses,
  labelActors,
} from "../../lib/usage/folds.ts";
import type { ResponseCounts } from "../../lib/usage/launch-usage.ts";
import { HOST_ROLES, readGap } from "../../lib/usage/store.ts";
import type {
  HostRole,
  HostUnavailable,
  HostNotes,
  HostResponseBasis,
  CallEvidence,
} from "../../lib/usage/store.ts";
import { agentIdOf } from "./agent-ids.ts";
import { opt } from "./defined.ts";
import { sharedRole } from "./dispatch-role.ts";
import type { DispatchRole } from "./dispatch-role.ts";
import type { UsageRow, HostUsageResult } from "./host-calls.ts";
import type { ContextSources } from "./host-context.ts";
import { STAGE_ORDER, phaseAt } from "./stages.ts";
import type {
  HostStage,
  ResponseStage,
  Milestone,
  PhaseMilestone,
} from "./stages.ts";

export interface HostResponseAggregate extends ResponseCounts {
  stage: ResponseStage;
  role: HostRole;
  dispatchRole?: DispatchRole;
  agent?: string;
  models?: Record<string, DiagnosticModelUsage & { evidence?: CallEvidence }>;
  basis: HostResponseBasis;
}

const responseModelsOf = (members: readonly UsageRow[]) => {
  const models = boundModels(foldRows(members).models);
  const groups = Map.groupBy(members, (row) => boundedKeyOf(models, row));

  return Object.fromEntries(
    Object.entries(models).map(([key, usage]) => {
      const evidence = mergeEvidence(
        (groups.get(key) ?? []).map((row) => row.evidence),
        false
      );

      return [key, { ...usage, ...(evidence && { evidence }) }];
    })
  );
};

export type HostUsageRow = DiagnosticModelUsage &
  Surcharges & {
    stage: HostStage;
    /** The ordinal of the follow-up after delivery that its calls fall in; absent before the first. */
    followUp?: number;
    role: HostRole;
    model: string;
    effort: string | null;
    maxDepth?: number;
    agent?: string;
    parent?: string;
    evidence?: CallEvidence;
    dispatchRole?: DispatchRole;
    advisor?: true;
    /** Absent when the records cannot show rebuilds. */
    rebuilds?: CacheRebuilds;
  };

export interface HostUsageFacts {
  platform: string | null;
  rows: HostUsageRow[];
  responses?: HostResponseAggregate[];
  agentsDropped?: boolean;
  userTurns?: number;
  userTurnsByStage?: Partial<Record<HostStage, number>>;
  /** One count per follow-up, in ordinal order. */
  userTurnsByFollowUp?: number[];
  contextSources?: ContextSources;
  subagentCount?: number;
  maxSubagentDepth?: number;
  unavailable?: HostUnavailable;
  notes?: HostNotes;
}

/** One host subagent that ran launched prompt files; `agent` is its label in the priced rows of the same read, `atMs` its first recorded call. */
export interface SubagentSpan {
  files: string[];
  agent?: string;
  atMs?: number;
  startMs?: number;
  endMs?: number;
}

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

      return agentIdOf(role, serial[role]);
    }
  );

  return { aliases, serial };
};

const commonDispatchRole = (
  members: readonly { dispatchRole?: DispatchRole }[],
  labelled: boolean
): DispatchRole =>
  labelled
    ? sharedRole(members.map((member) => member.dispatchRole ?? "unknown"))
    : "unknown";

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

// oxlint-disable-next-line eslint/complexity -- host row folding mirrors every role/stage/coverage combination; refactor deferred.
const foldHostRows = (
  rows: HostUsageResult["rows"],
  hostComplete: boolean,
  subagentComplete: boolean,
  aliases: ReadonlyMap<string, string>
): HostUsageRow[] => {
  const groups = new Map<
    string,
    {
      stage: HostStage;
      followUp: number | undefined;
      role: HostRole;
      rows: UsageRow[];
      agent?: string;
      advisor: boolean;
    }
  >();

  for (const r of rows) {
    const { role, stage, followUp } = r;
    const agent = aliases.get(r.responseActor ?? "");
    // Agents of different Dispatch roles stay apart, so the row keeps the role that its tier needs.
    const advisor = r.advisor === true;
    const gKey = `${stage}\0${role}\0${agent ?? ""}\0${r.dispatchRole ?? ""}\0${advisor}\0${followUp ?? ""}`;

    const group = groups.get(gKey) ?? {
      stage,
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
      const surchargedCalls = activitySum(inputs, "surchargedCalls");

      const row: HostUsageRow = {
        ...(rebuilds !== undefined && { rebuilds }),
        ...(!(turns === undefined) && { turns }),
        ...(!(toolCalls === undefined) && { toolCalls }),
        ...(!(toolTurns === undefined) && { toolTurns }),
        ...(!(maxDepth === undefined) && { maxDepth }),
        ...(surchargedCalls !== undefined && { surchargedCalls }),
        stage: group.stage,
        ...(group.agent !== undefined && { agent: group.agent }),
        ...(group.advisor && { advisor: true as const }),
        ...(parent !== undefined && group.agent !== undefined && { parent }),
        ...(evidence && { evidence }),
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
        stage: row.atMs >= firstMilestone ? row.stage : "unattributed",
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
      models: responseModelsOf(members),
    })
  );

  for (const role of HOST_ROLES) {
    const incomplete =
      readGap(result.notes, role) !== undefined ||
      (role === "host" && hasText(result.unavailable));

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

interface HostFoldInput {
  stages: readonly Milestone[];
  /** This read numbers its labels after those of earlier host sessions. */
  aliasStart?: AliasSerials;
  /** Also fold the host rows of each of these phases, from the same read, into `roundRows`. */
  roundPhases?: readonly PhaseMilestone[];
}

type HostSessionRead = HostUsageFacts & {
  /** The next session's `aliasStart`. */
  aliasNext: AliasSerials;
  /** The host rows per round phase. */
  roundRows: ReadonlyMap<string, HostUsageRow[]>;
  subagentSpans?: SubagentSpan[];
};

const labelledSpans = (
  { subagentSpans = [], rows }: HostUsageResult,
  aliases: ReadonlyMap<string, string>
): SubagentSpan[] =>
  subagentSpans.map(({ actor, ...span }) => ({
    ...span,
    ...opt("agent", aliases.get(actor)),
    ...opt("atMs", rows.find((row) => row.responseActor === actor)?.atMs),
  }));

/* oxlint-disable eslint/complexity -- host usage completeness folds every adapter note and response signal; refactor deferred. */
export const foldHostUsage = (
  platform: PlatformId | null,
  input: HostFoldInput,
  res: HostUsageResult
): HostSessionRead => {
  const { aliasStart = { host: 0, subagent: 0 }, roundPhases = [] } = input;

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

  const fold = (rows: HostUsageResult["rows"]) =>
    foldHostRows(rows, hostComplete, subagentComplete, aliases);

  const roundRows = new Map(
    [...new Set(roundPhases.map(({ phase }) => phase))].map((phase) => [
      phase,
      fold(
        res.rows.filter(
          (r) => r.role === "host" && phaseAt(roundPhases, r.atMs) === phase
        )
      ),
    ])
  );

  const subagentSpans = labelledSpans(res, aliases);

  return {
    platform,
    rows: fold(res.rows),
    ...(subagentSpans.length > 0 && { subagentSpans }),
    roundRows,
    aliasNext,
    ...(res.userTurns !== undefined && { userTurns: res.userTurns }),
    ...(res.userTurnsByStage && { userTurnsByStage: res.userTurnsByStage }),
    ...(res.userTurnsByFollowUp && {
      userTurnsByFollowUp: res.userTurnsByFollowUp,
    }),
    ...(res.contextSources && { contextSources: res.contextSources }),
    ...(!(subagentCount === undefined) && { subagentCount }),
    ...(!(maxSubagentDepth === undefined) && { maxSubagentDepth }),
    ...(!(unavailable === undefined) && { unavailable }),
    ...(!(notes === undefined) && { notes }),
    ...(responseFold !== undefined && { responses: responseFold.responses }),
    agentsDropped: responseFold?.agentsDropped === true,
  };
};
/* oxlint-enable eslint/complexity */
