import { hasText } from "../json.ts";
import { validSessionId } from "../session.ts";
import { USAGE_ADAPTERS } from "./adapters.ts";
import { boundModels, foldRows, OTHER_KEY } from "./bands.ts";
import { baseCounters } from "./read.ts";
import type {
  DelegateResponse,
  DiagnosticModelUsage,
  DiagnosticUsage,
  DelegateQuery,
  HostUsageQuery,
  HostUsageResult,
  UsageRow,
  ToolTally,
  ActivityKey,
} from "./rows.ts";
import {
  ACTIVITY_KEYS,
  mergeCopilot,
  MAX_RESPONSE_AGENTS,
  tallyRow,
  toolTally,
  toolTotals,
  usageKey,
} from "./rows.ts";

const copilotActors = (
  rows: HostUsageResult["rows"],
  models: Record<string, DiagnosticModelUsage>
) => {
  const aliases = new Map<string, string>();

  for (const r of rows) {
    if (
      hasText(r.responseActor) &&
      !aliases.has(r.responseActor) &&
      aliases.size < MAX_RESPONSE_AGENTS
    ) {
      aliases.set(r.responseActor, `actor-${aliases.size + 1}`);
    }
  }

  const groups = new Map<string, typeof rows>();

  for (const original of rows) {
    const r = Object.hasOwn(models, usageKey(original.model, original.effort))
      ? original
      : { ...original, model: OTHER_KEY, effort: null };

    const agent = aliases.get(r.responseActor ?? "");
    const key = JSON.stringify([r.role, agent, r.model, r.effort]);
    const group = groups.get(key) ?? [];
    group.push(r);
    groups.set(key, group);
  }

  return [...groups.values()].flatMap((group) => {
    const [r] = group;
    const copilot = mergeCopilot(group.map((row) => row.copilot));

    if (!r || !copilot) {
      return [];
    }

    const agent = aliases.get(r.responseActor ?? "");
    const parent = aliases.get(r.parentActor ?? "");

    if (agent === undefined) {
      copilot.actorCoverage = "partial";
      copilot.lineageCoverage = "unknown";
    }

    const folded = foldRows(group);
    const { total } = folded;
    const bands = folded.models[usageKey(r.model, r.effort)]?.bands;

    return {
      ...total,
      ...(bands && { bands }),
      turns: group.length,
      role: r.role,
      model: r.model,
      effort: r.effort,
      ...(agent !== undefined && { agent }),
      ...(agent !== undefined && parent !== undefined && { parent }),
      ...(agent !== undefined && r.depth !== undefined && { depth: r.depth }),
      copilot,
    };
  });
};

export interface SessionRead {
  /** With `complete: false`, set only when the platform's reader accepts partial coverage or with `unrecordedSteps`. */
  usage?: DiagnosticUsage;
  complete: boolean;
  /** The read's only defect is steps with no token record, so its usage is a lower bound. */
  unrecordedSteps?: true;
  invalidCounters?: true;
  responses?: DelegateResponse[];
}

const actors = new WeakMap<DelegateResponse, string>();

// Responses are returned by identity so that capture can copy the flag without a serialized field on the read.
const droppedAgents = new WeakSet<object>();

// Keep lineage out of serializable invocation rows.
export const delegateResponseActor = (response: DelegateResponse) =>
  actors.get(response);

export const delegateAgentsDropped = (
  responses: readonly DelegateResponse[] | undefined
) => responses !== undefined && droppedAgents.has(responses);

// oxlint-disable-next-line eslint/complexity -- response attribution mirrors every row role and coverage state; refactor deferred.
const responseCounts = (
  query: DelegateQuery,
  result: HostUsageResult,
  incomplete: boolean
) => {
  if (
    !result.response ||
    (query.resumed && result.rows.some((row) => row.wholeSecond))
  ) {
    return [];
  }

  const { basis, limited } = result.response;

  const groups = new Map<
    string,
    {
      response: DelegateResponse;
      activeCount: number;
      tools: ToolTally;
    }
  >();

  const named = new Set<string>();
  let capped = false;

  for (const row of result.rows) {
    if (
      row.role === "host" ||
      !baseCounters(row) ||
      (!row.wholeSecond && row.atMs < query.startMs)
    ) {
      continue;
    }

    const { role } = row;
    const identity = role === "delegate" ? query.sessionId : row.responseActor;

    const actor =
      hasText(identity) &&
      (named.has(identity) || named.size < MAX_RESPONSE_AGENTS)
        ? identity
        : undefined;

    if (actor !== undefined) {
      named.add(actor);
    } else if (hasText(identity)) {
      capped = true;
    }

    const key = JSON.stringify([role, actor]);
    let entry = groups.get(key);

    if (!entry) {
      const response: DelegateResponse = {
        role,
        basis,
        coverage:
          incomplete || limited || actor === undefined ? "partial" : "complete",
        observed: 0,
        uncachedInput: 0,
      };

      if (actor !== undefined) {
        actors.set(response, actor);
      }

      entry = { response, activeCount: 0, tools: toolTally() };
      groups.set(key, entry);
    }

    if (!row.skipResponse) {
      entry.activeCount += 1;
      tallyRow(entry.response, entry.tools, row);
    }
  }

  const out = [...groups.values()].map(({ response, activeCount, tools }) =>
    !incomplete && activeCount > 0
      ? Object.assign(response, toolTotals(tools))
      : response
  );

  if (incomplete) {
    if (!out.some((group) => group.role === "delegate")) {
      out.push({ role: "delegate", basis: "unavailable", coverage: "unknown" });
    }

    if (
      result.notes?.subagent &&
      !out.some((group) => group.role === "subagent")
    ) {
      out.push({ role: "subagent", basis: "unavailable", coverage: "unknown" });
    }
  }

  if (capped) {
    droppedAgents.add(out);
  }

  return out;
};

const activityTotals = (
  rows: readonly UsageRow[],
  fallback?: Partial<Pick<UsageRow, ActivityKey>>
) => {
  const totals: Partial<Pick<UsageRow, ActivityKey>> = {};

  for (const key of ACTIVITY_KEYS) {
    if (rows.length && rows.every((row) => row[key] !== undefined)) {
      totals[key] = rows.reduce((sum, row) => sum + (row[key] ?? 0), 0);
    } else if (!rows.length && fallback?.[key] !== undefined) {
      totals[key] = 0;
    }
  }

  return totals;
};

/** Reads one delegate launch's own session data in its launch window and folds rows into banded counters. */
// oxlint-disable-next-line eslint/complexity -- delegate session fold enumerates host adapters and completeness checks; refactor deferred.
export const readDelegateSession = (query: DelegateQuery): SessionRead => {
  if (validSessionId(query.sessionId) === null) {
    return { complete: false };
  }

  if (!Number.isFinite(query.startMs) || !Number.isFinite(query.endMs)) {
    return { complete: false };
  }

  const adapter = USAGE_ADAPTERS[query.platform];

  const startMs =
    adapter.exactStart === true || query.resumed
      ? query.startMs
      : Math.floor(query.startMs / 1000) * 1000;

  const hostQuery: HostUsageQuery = {
    ...(query.collectResponses && { collectResponses: true }),
    sessionId: query.sessionId,
    startMs,
    endMs: query.endMs,
    home: query.home,
    env: query.env,
    stages: [{ stage: "implementation", atMs: 0 }],
    budget: query.budget,
  };

  let result: HostUsageResult;

  try {
    result = adapter.read(hostQuery, query.fs, query);
  } catch {
    return { complete: false };
  }

  const noteKeys = Object.values(result.notes ?? {}).flatMap((roleNotes) =>
    Object.keys(roleNotes ?? {})
  );

  const unrecorded = noteKeys.includes("unrecorded steps");

  const { rows } = result;

  // Descendant-only rows can still supply usage when the root has no accepted records.
  const incomplete =
    noteKeys.some((key) => key !== "unrecorded steps") ||
    (hasText(result.unavailable) &&
      result.unavailable !== "no usage records") ||
    (rows.length === 0 && !unrecorded) ||
    (query.resumed && rows.some((r) => r.wholeSecond));

  const invalidCounters = !incomplete && rows.some((r) => !baseCounters(r));

  const counts = responseCounts(
    query,
    result,
    incomplete || hasText(result.unavailable) || invalidCounters
  );

  const evidence = counts.length ? { responses: counts } : {};

  if (incomplete && (adapter.acceptPartial !== true || !rows.length)) {
    return { complete: false, ...evidence };
  }

  if (invalidCounters) {
    return { complete: false, invalidCounters: true, ...evidence };
  }

  const gap: Pick<SessionRead, "unrecordedSteps"> =
    unrecorded && !incomplete ? { unrecordedSteps: true } : {};

  if (gap.unrecordedSteps === true && rows.length === 0) {
    return { complete: false, ...gap, ...evidence };
  }

  const folded = foldRows(rows);

  if (!baseCounters(folded.total)) {
    return { complete: false, invalidCounters: true, ...evidence };
  }

  const actualModels: string[] = [];

  for (const r of rows) {
    if (r.model && !actualModels.includes(r.model)) {
      actualModels.push(r.model);
    }
  }

  // A row of another context (an advisor call) has no effort of the agent.
  const efforts = new Set(
    rows.filter((r) => r.turns !== 0).map((r) => r.effort)
  );

  const [onlyEffort] = efforts;
  const actualEffort = efforts.size === 1 ? (onlyEffort ?? null) : null;

  const models: Record<string, DiagnosticModelUsage> = boundModels(
    folded.models
  );

  const activeDelegateRows = rows.filter(
    (r) => r.role === "delegate" && !r.skipResponse
  );

  const activity = activityTotals(activeDelegateRows);

  if (activeDelegateRows.length) {
    const delegateByModel = new Map<string, typeof activeDelegateRows>();

    for (const r of activeDelegateRows) {
      const rawKey = usageKey(r.model, r.effort);
      const key = Object.hasOwn(models, rawKey) ? rawKey : OTHER_KEY;
      const list = delegateByModel.get(key) ?? [];
      list.push(r);
      delegateByModel.set(key, list);
    }

    for (const [key, model] of Object.entries(models)) {
      Object.assign(
        model,
        activityTotals(delegateByModel.get(key) ?? [], activity)
      );
    }
  }

  const copilot = mergeCopilot(rows.map((r) => r.copilot));

  return {
    complete: !incomplete && !unrecorded,
    ...gap,
    ...evidence,
    usage: {
      ...folded.total,
      ...activity,
      scope: "invocation",
      provenance: "session",
      inputSemantics: "uncached",
      models,
      ...(actualModels.length > 0 && {
        actualModels: actualModels.slice(0, 8),
      }),
      actualEffort,
      ...(copilot && { copilot, actors: copilotActors(rows, models) }),
      ...(!(folded.reasoningInOutput === undefined) && {
        reasoningInOutput: folded.reasoningInOutput,
      }),
    },
  };
};
