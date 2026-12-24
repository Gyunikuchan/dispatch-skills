import { hasText } from "../json.ts";
import { validSessionId } from "../session-id.ts";
import { readSessionTree } from "./adapters.ts";
import { boundModels, foldRows, OTHER_KEY } from "./bands.ts";
import { baseCounters } from "./read.ts";
import type {
  HostRole,
  DelegateResponse,
  DiagnosticModelUsage,
  DelegateQuery,
  Generation,
  MeasuredUsage,
  ModelCall,
  StoreRead,
  ToolTally,
  ActivityKey,
} from "./rows.ts";
import {
  ACTIVITY_KEYS,
  mergeEvidence,
  MAX_ACTUAL_MODELS,
  MAX_RESPONSE_AGENTS,
  tallyRow,
  toolTally,
  toolTotals,
  usageKey,
  activitySum,
} from "./rows.ts";

// The root session of a delegate read is the delegate itself.
const delegateRole = (role: HostRole): DelegateResponse["role"] =>
  role === "host" ? "delegate" : role;

const actorUsages = (
  rows: readonly ModelCall[],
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

  const groups = new Map<string, ModelCall[]>();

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
    const agent = aliases.get(r?.responseActor ?? "");

    const evidence = mergeEvidence(
      group.map((row) => row.evidence),
      agent !== undefined
    );

    if (!r || !evidence) {
      return [];
    }

    const parent = aliases.get(r.parentActor ?? "");

    const folded = foldRows(group);
    const { total } = folded;
    const bands = folded.models[usageKey(r.model, r.effort)]?.bands;

    return {
      ...total,
      ...(bands && { bands }),
      turns: group.length,
      role: delegateRole(r.role),
      model: r.model,
      effort: r.effort,
      ...(agent !== undefined && { agent }),
      ...(agent !== undefined && parent !== undefined && { parent }),
      ...(agent !== undefined && r.depth !== undefined && { depth: r.depth }),
      evidence,
    };
  });
};

export interface SessionRead {
  /** With `complete: false`, set only when the platform's reader accepts partial coverage or with `unrecordedSteps`. */
  usage?: MeasuredUsage;
  complete: boolean;
  /** The read's only defect is steps with no token record, so its usage is a lower bound. */
  unrecordedSteps?: true;
  invalidCounters?: true;
  responses?: DelegateResponse[];
  /** More agents answered than the responses can name. */
  agentsDropped?: true;
  generations?: Generation[];
}

// oxlint-disable-next-line eslint/complexity -- response attribution mirrors every row role and coverage state; refactor deferred.
const responseCounts = (
  query: DelegateQuery,
  result: StoreRead,
  incomplete: boolean
): Pick<SessionRead, "responses" | "agentsDropped"> => {
  if (
    !result.response ||
    (query.resumed && result.calls.some((call) => call.wholeSecond))
  ) {
    return {};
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

  for (const row of result.calls) {
    if (!baseCounters(row)) {
      continue;
    }

    const role = delegateRole(row.role);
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
        ...(actor !== undefined && { actor }),
      };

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

  return {
    ...(out.length > 0 && { responses: out }),
    ...(capped && { agentsDropped: true }),
  };
};

/** `whole` is the sum of all rows: a model without a row has a zero share of each key it knows. */
const activityTotals = (
  rows: readonly ModelCall[],
  whole: Partial<Pick<ModelCall, ActivityKey>> = {}
) => {
  const totals: Partial<Pick<ModelCall, ActivityKey>> = {};

  for (const key of ACTIVITY_KEYS) {
    const known = rows.length > 0 || whole[key] !== undefined;
    const sum = known ? activitySum(rows, key) : undefined;

    if (sum !== undefined) {
      totals[key] = sum;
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

  let result: StoreRead;

  try {
    const read = readSessionTree(
      query.platform,
      query,
      query.fs,
      !query.resumed
    );

    result = {
      ...read,
      // A streaming update can cross the boundary of the launch that owns the message.
      calls: read.calls.map((call) =>
        call.firstAtMs !== undefined &&
        (call.firstAtMs < query.startMs || call.firstAtMs > query.endMs)
          ? { ...call, skipResponse: true }
          : call
      ),
    };
  } catch {
    return { complete: false };
  }

  const noteKeys = Object.values(result.notes ?? {}).flatMap((roleNotes) =>
    Object.keys(roleNotes ?? {})
  );

  const unrecorded = noteKeys.includes("unrecorded steps");

  const { calls: rows } = result;

  // Descendant-only rows can still supply usage when the root has no accepted records.
  const incomplete =
    noteKeys.some((key) => key !== "unrecorded steps") ||
    (hasText(result.unavailable) &&
      result.unavailable !== "no usage records") ||
    (rows.length === 0 && !unrecorded) ||
    rows.some(
      (r) =>
        r.modelAssumed === true || (query.resumed && r.wholeSecond === true)
    );

  const invalidCounters = !incomplete && rows.some((r) => !baseCounters(r));

  const attributed: Pick<
    SessionRead,
    "responses" | "agentsDropped" | "generations"
  > = {
    ...responseCounts(
      query,
      result,
      incomplete || hasText(result.unavailable) || invalidCounters
    ),
    ...(result.generations && { generations: result.generations() }),
  };

  // Rows with evidence state their own coverage, so a partial read still counts.
  if (incomplete && !rows.some((r) => r.evidence)) {
    return { complete: false, ...attributed };
  }

  if (invalidCounters) {
    return { complete: false, invalidCounters: true, ...attributed };
  }

  const gap: Pick<SessionRead, "unrecordedSteps"> =
    unrecorded && !incomplete ? { unrecordedSteps: true } : {};

  if (gap.unrecordedSteps === true && rows.length === 0) {
    return { complete: false, ...gap, ...attributed };
  }

  const folded = foldRows(rows);

  if (!baseCounters(folded.total)) {
    return { complete: false, invalidCounters: true, ...attributed };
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
    (r) => r.role === "host" && !r.skipResponse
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

  const evidence = mergeEvidence(
    rows.map((r) => r.evidence),
    true
  );

  return {
    complete: !incomplete && !unrecorded,
    ...gap,
    ...attributed,
    usage: {
      ...folded.total,
      ...activity,
      models,
      ...(actualModels.length > 0 && {
        actualModels: actualModels.slice(0, MAX_ACTUAL_MODELS),
      }),
      actualEffort,
      ...(evidence && { evidence, actors: actorUsages(rows, models) }),
      ...(!(folded.reasoningInOutput === undefined) && {
        reasoningInOutput: folded.reasoningInOutput,
      }),
    },
  };
};
