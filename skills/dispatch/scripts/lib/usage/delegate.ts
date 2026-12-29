import { hasText } from "../json.ts";
import { validSessionId } from "../session-id.ts";
import { readSessionTree } from "./adapters.ts";
import { boundedKeyOf, boundModels, foldRows, OTHER_KEY } from "./bands.ts";
import { ACTIVITY_KEYS, usageKey } from "./counters.ts";
import type { Activity, DiagnosticModelUsage } from "./counters.ts";
import {
  actorIdOf,
  foldResponses,
  labelActors,
  mergeEvidence,
  MAX_RESPONSE_AGENTS,
  activitySum,
} from "./folds.ts";
import type {
  DelegateResponse,
  DelegateQuery,
  MeasuredUsage,
} from "./launch-usage.ts";
import { baseCounters } from "./read.ts";
import { hasCostOnlyGap, readGap } from "./store.ts";
import type { HostRole, Generation, ModelCall, SessionTree } from "./store.ts";

// The root session of a delegate read is the delegate itself.
const delegateRole = (role: HostRole): DelegateResponse["role"] =>
  role === "host" ? "delegate" : role;

const actorUsages = (
  rows: readonly ModelCall[],
  models: Record<string, DiagnosticModelUsage>
) => {
  let serial = 0;

  const aliases = labelActors(rows, MAX_RESPONSE_AGENTS, () => {
    serial += 1;

    return actorIdOf(serial);
  });

  const groups = new Map<string, ModelCall[]>();

  for (const original of rows) {
    const r =
      boundedKeyOf(models, original) === OTHER_KEY
        ? { ...original, model: OTHER_KEY, effort: null }
        : original;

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
  /** The read's only defect is steps or compactions with no token record, so its usage is a lower bound. */
  unrecordedSteps?: true;
  invalidCounters?: true;
  responses?: DelegateResponse[];
  /** More agents answered than the responses can name. */
  agentsDropped?: true;
  generations?: Generation[];
  /** The session was read whole and holds no call in the window. */
  noCalls?: boolean;
}

const responseCounts = (
  query: DelegateQuery,
  result: SessionTree,
  incomplete: boolean
): Pick<SessionRead, "responses" | "agentsDropped"> => {
  if (query.resumed && result.calls.some((call) => call.wholeSecond)) {
    return {};
  }

  const { basis, limited } = result.response;

  const calls = result.calls.filter((row) => baseCounters(row));

  const identityOf = (row: ModelCall) =>
    row.role === "host" ? query.sessionId : row.responseActor;

  const identities = new Set(calls.map(identityOf).filter(hasText));
  const named = new Set([...identities].slice(0, MAX_RESPONSE_AGENTS));

  const groups = foldResponses(calls, (row): DelegateResponse => {
    const identity = identityOf(row);

    const actor =
      identity !== undefined && named.has(identity) ? identity : undefined;

    return {
      role: delegateRole(row.role),
      basis,
      coverage:
        incomplete || limited || actor === undefined ? "partial" : "complete",
      ...(actor !== undefined && { actor }),
    };
  });

  const out = groups.map(({ response, counted, tools }): DelegateResponse => ({
    ...response,
    ...(!incomplete && counted > 0 && tools),
  }));

  if (incomplete) {
    if (!out.some((group) => group.role === "delegate")) {
      out.push({ role: "delegate", basis: "unavailable", coverage: "unknown" });
    }

    if (
      readGap(result.notes, "subagent") !== undefined &&
      !out.some((group) => group.role === "subagent")
    ) {
      out.push({ role: "subagent", basis: "unavailable", coverage: "unknown" });
    }
  }

  return {
    ...(out.length > 0 && { responses: out }),
    ...(identities.size > named.size && { agentsDropped: true }),
  };
};

/** A model without a row has a zero share of each key that `whole` knows. */
const activityTotals = (rows: readonly ModelCall[], whole: Activity = {}) => {
  const totals: Activity = {};

  for (const key of ACTIVITY_KEYS) {
    const known = rows.length > 0 || whole[key] !== undefined;
    const sum = known ? activitySum(rows, key) : undefined;

    if (sum !== undefined) {
      totals[key] = sum;
    }
  }

  return totals;
};

// oxlint-disable-next-line eslint/complexity -- delegate session fold enumerates host adapters and completeness checks; refactor deferred.
export const readDelegateSession = (query: DelegateQuery): SessionRead => {
  if (validSessionId(query.sessionId) === null) {
    return { complete: false };
  }

  if (!Number.isFinite(query.startMs) || !Number.isFinite(query.endMs)) {
    return { complete: false };
  }

  let result: SessionTree;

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
          ? { ...call, skip: call.skip ?? "outside-launch" }
          : call
      ),
    };
  } catch {
    return { complete: false };
  }

  const gap = readGap(result.notes);

  const unrecorded =
    gap === "unrecorded" || (gap === undefined && hasCostOnlyGap(result.notes));

  const { calls: rows } = result;

  // Descendant-only rows can still supply usage when the root has no accepted records.
  const incomplete =
    (gap !== undefined && !unrecorded) ||
    (hasText(result.unavailable) &&
      result.unavailable !== "no usage records") ||
    (rows.length === 0 && !unrecorded) ||
    rows.some(
      (r) =>
        r.modelAssumed === true || (query.resumed && r.wholeSecond === true)
    );

  const invalidCounters = !incomplete && rows.some((r) => !baseCounters(r));

  const noCalls =
    rows.length === 0 &&
    gap === undefined &&
    !unrecorded &&
    (result.unavailable ?? "no usage records") === "no usage records";

  const attributed: Pick<
    SessionRead,
    "responses" | "agentsDropped" | "generations" | "noCalls"
  > = {
    ...(noCalls && { noCalls }),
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

  const lowerBound: Pick<SessionRead, "unrecordedSteps"> =
    unrecorded && !incomplete ? { unrecordedSteps: true } : {};

  if (lowerBound.unrecordedSteps === true && rows.length === 0) {
    return { complete: false, ...lowerBound, ...attributed };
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
    rows.filter((r) => r.skip !== "other-context").map((r) => r.effort)
  );

  const [onlyEffort] = efforts;
  const actualEffort = efforts.size === 1 ? (onlyEffort ?? null) : null;

  const models: Record<string, DiagnosticModelUsage> = boundModels(
    folded.models
  );

  const activeDelegateRows = rows.filter(
    (r) => r.role === "host" && r.skip === undefined
  );

  const activity = activityTotals(activeDelegateRows);
  const surchargedCalls = activitySum(rows, "surchargedCalls");

  if (activeDelegateRows.length) {
    const delegateByModel = new Map<string, typeof activeDelegateRows>();

    for (const r of activeDelegateRows) {
      const key = boundedKeyOf(models, r);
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
    ...lowerBound,
    ...attributed,
    usage: {
      ...folded.total,
      ...activity,
      ...(surchargedCalls !== undefined && { surchargedCalls }),
      models,
      ...(actualModels.length > 0 && { actualModels }),
      actualEffort,
      ...(evidence && { evidence, actors: actorUsages(rows, models) }),
    },
  };
};
