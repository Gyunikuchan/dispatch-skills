import { isRecord } from "../../lib/json.ts";
import type { JsonObject } from "../../lib/json.ts";
import { boundModels } from "../../lib/usage/bands.ts";
import {
  ACTIVITY_KEYS,
  addCounters,
  BANDS,
  BASE_COUNTER_KEYS,
  COUNTER_KEYS,
  sameCounters,
  splitUsageKey,
  withoutActivity,
} from "../../lib/usage/counters.ts";
import type {
  Activity,
  Bands,
  CacheRebuilds,
  Counters,
  DiagnosticModelUsage,
} from "../../lib/usage/counters.ts";
import { MAX_RESPONSE_AGENTS } from "../../lib/usage/folds.ts";
import type { ActorUsage } from "../../lib/usage/launch-usage.ts";
import { baseCounters } from "../../lib/usage/read.ts";
import {
  billingCoverageOf,
  HOST_NOTES,
  HOST_RESPONSE_BASES,
  HOST_ROLES,
  HOST_UNAVAILABLE,
  MAX_BILLING_VALUES,
  RESPONSE_COVERAGES,
} from "../../lib/usage/store.ts";
import type { CallEvidence } from "../../lib/usage/store.ts";
import { COMPONENTS } from "./components.ts";
import { opt } from "./defined.ts";
import { DELEGATE_CHILD_PREFIX } from "./diagnostic-events.ts";
import {
  actorAgent,
  count,
  delegateAgent,
  millis,
  modelName,
  phaseKey,
  positive,
  responseAgent,
  factor,
  token,
} from "./diagnostics-gates.ts";
import { LAUNCH_ROLES } from "./dispatch-role.ts";
import { DASH } from "./format.ts";
import {
  boolean,
  flag,
  keyed,
  listOf,
  object,
  oneOf,
  optional,
  orElse,
  refine,
  someOf,
} from "./gate.ts";
import type { FieldsOf, Gate, Infer } from "./gate.ts";
import { TOOL_LABEL_NAMES } from "./host-context.ts";
import type { ContextRow, ContextSources } from "./host-context.ts";
import type {
  HostResponseAggregate,
  HostUsageFacts,
  HostUsageRow,
} from "./host-usage.ts";
import { RESPONSE_STAGES, STAGE_ORDER } from "./stages.ts";
import { isToolAction } from "./tool-actions.ts";

// SECTION: Counters

const isBand = (key: string): key is keyof Bands =>
  BANDS.some((band) => band === key);

export const mergeModelUsage = (
  a: DiagnosticModelUsage,
  b: DiagnosticModelUsage
) => {
  const merged: DiagnosticModelUsage = addCounters(withoutActivity(a), b);

  for (const key of ACTIVITY_KEYS) {
    const aValue = a[key];
    const bValue = b[key];

    if (
      aValue !== undefined &&
      bValue !== undefined &&
      Number.isSafeInteger(aValue + bValue)
    ) {
      merged[key] = aValue + bValue;
    }
  }

  if (a.bands && b.bands) {
    const bands: Bands = { ...a.bands };

    const added = Object.entries(b.bands).filter(
      (entry): entry is [keyof Bands, Counters] => isBand(entry[0])
    );

    for (const [band, bv] of added) {
      bands[band] = bands[band]
        ? addCounters({ ...bands[band] }, bv)
        : { ...bv };
    }

    merged.bands = bands;
  } else {
    delete merged.bands;
  }

  return merged;
};

/** All bands or none, so one bad band never skews a sum. */
const bandMap: Gate<Bands> = (raw) => {
  const entries = Object.entries(isRecord(raw) ? raw : {});
  const bands: Bands = {};

  for (const [key, value] of entries) {
    const part = baseCounters(value);

    if (isBand(key) && part) {
      bands[key] = part;
    }
  }

  return isRecord(raw) && Object.keys(bands).length === entries.length
    ? bands
    : undefined;
};

const bandsOf = (raw: unknown, expected: Counters) => {
  const bands = bandMap(raw);
  const summed: Counters = { input: 0, output: 0 };

  for (const part of Object.values(bands ?? {})) {
    addCounters(summed, part);
  }

  return bands !== undefined &&
    Object.keys(bands).length > 0 &&
    COUNTER_KEYS.every((key) => summed[key] === expected[key])
    ? bands
    : undefined;
};

const activity = object({
  turns: optional(count),
  toolCalls: optional(count),
  toolTurns: optional(count),
} satisfies FieldsOf<Activity>);

const counters: Gate<DiagnosticModelUsage> = (raw) => {
  const base = baseCounters(raw);

  return base && isRecord(raw)
    ? {
        ...base,
        ...opt("bands", bandsOf(raw["bands"], base)),
        ...activity(raw),
      }
    : undefined;
};

// A `<model>#<effort>` key keeps its own effort; an empty or refused part renders `—` but keeps its counters.
const modelKey: Gate<string> = (raw) => {
  const { model, effort } = splitUsageKey(typeof raw === "string" ? raw : "");
  const name = modelName(model);

  return effort === undefined ? name : `${name ?? ""}#${token(effort) ?? ""}`;
};

/** Per-`model#effort` counters of a saved map; all or none, so one bad entry never skews the sums. */
export const modelMap: Gate<Record<string, DiagnosticModelUsage>> = (raw) => {
  const entries = Object.entries(isRecord(raw) ? raw : {});
  const models = new Map<string, DiagnosticModelUsage>();
  let kept = 0;

  for (const [key, value] of entries) {
    const name = modelKey(key);
    const row = counters(value);

    if (name !== undefined && row !== undefined) {
      const current = models.get(name);
      models.set(name, current ? mergeModelUsage(current, row) : row);
      kept += 1;
    }
  }

  return kept > 0 && kept === entries.length
    ? boundModels(Object.fromEntries(models))
    : undefined;
};

// SECTION: Store evidence

const responseCoverage = orElse(oneOf(RESPONSE_COVERAGES), "unknown");

const billing = refine(
  object({
    coverage: responseCoverage,
    totalNanoAiu: optional(count),
    statuses: optional(someOf(token, MAX_BILLING_VALUES)),
    multipliers: optional(someOf(factor, MAX_BILLING_VALUES)),
  }),
  (bill) =>
    bill.coverage === "complete"
      ? { ...bill, coverage: billingCoverageOf(bill) }
      : bill
);

const callEvidence: Gate<CallEvidence> = object({
  tokens: responseCoverage,
  lineage: responseCoverage,
  actor: responseCoverage,
  billing,
} satisfies FieldsOf<CallEvidence>);

const DELEGATE_ROLES = ["delegate", "subagent"] as const;

const actorUsage: Gate<ActorUsage> = refine(
  object({
    role: oneOf(DELEGATE_ROLES),
    model: orElse(modelName, DASH),
    effort: orElse(token, null),
    evidence: callEvidence,
    agent: optional(actorAgent),
    parent: optional(actorAgent),
    depth: optional(count),
  } satisfies FieldsOf<Omit<ActorUsage, keyof DiagnosticModelUsage>>),
  ({ parent, depth, ...actor }, raw) => {
    const tokens = counters(raw);
    const known = actor.agent !== undefined;

    return (
      tokens && {
        ...tokens,
        ...actor,
        ...opt("parent", known ? parent : undefined),
        ...opt(
          "depth",
          known && actor.evidence.lineage === "complete" ? depth : undefined
        ),
      }
    );
  }
);

/** Actors that miss a part of the row they split would understate it. */
const addUpTo = (actors: readonly ActorUsage[], base: Counters) => {
  const total: Counters = { input: 0, output: 0 };

  for (const actor of actors) {
    addCounters(total, actor);
  }

  return actors.length > 0 && sameCounters(total, base, BASE_COUNTER_KEYS);
};

// SECTION: Usage

/** Saved usage whose counters validate; `input` excludes cache reads on every platform; `models` holds per-model counters, with `<model>#<effort>` keys when effort varies. */
export const normalizeUsage = refine(
  object({
    evidence: optional(callEvidence),
    actors: optional(listOf(actorUsage)),
    models: optional(modelMap),
    surchargedCalls: optional(count),
  }),
  ({ actors, ...details }, raw) => {
    const base = counters(raw);

    return (
      base && {
        ...base,
        ...details,
        ...opt(
          "actors",
          details.evidence && actors && addUpTo(actors, base)
            ? actors
            : undefined
        ),
      }
    );
  }
);

export type Usage = Infer<typeof normalizeUsage>;

// SECTION: Responses

export const dispatchRole = oneOf([
  ...LAUNCH_ROLES,
  "ad hoc",
  "unknown",
] as const);

/** Without a response count, the other counts have no meaning. */
const responseCounts = object({
  observed: count,
  uncachedInput: optional(count),
  cacheWrite: optional(count),
  toolCalls: optional(count),
  toolTurns: optional(count),
});

type ResponseCounts = Partial<Infer<typeof responseCounts>>;

const withCounts = <T>(row: T, raw: JsonObject): T & ResponseCounts => ({
  ...row,
  ...responseCounts(raw),
});

const RESPONSE = {
  stage: oneOf(RESPONSE_STAGES),
  coverage: oneOf(RESPONSE_COVERAGES),
  dispatchRole: optional(dispatchRole),
};

const hostResponse: Gate<HostResponseAggregate> = refine(
  object({
    ...RESPONSE,
    role: oneOf(HOST_ROLES),
    basis: oneOf(HOST_RESPONSE_BASES),
    agent: optional(responseAgent),
    models: optional(modelMap),
  } satisfies FieldsOf<Omit<HostResponseAggregate, keyof ResponseCounts>>),
  withCounts
);

const delegateResponse = refine(
  object({
    ...RESPONSE,
    role: oneOf(DELEGATE_ROLES),
    basis: oneOf([...HOST_RESPONSE_BASES, "unavailable"] as const),
    agent: optional(delegateAgent),
  }),
  withCounts
);

export type DelegateResponseFacts = Infer<typeof delegateResponse>;

type Response = DelegateResponseFacts | HostResponseAggregate;

/** Coverage `unknown` states that nothing was counted, so a count beside it is a bad record. */
const hasSoundCounts = (row: Response) =>
  row.coverage === "unknown"
    ? row.observed === undefined
    : row.observed !== undefined &&
      row.basis !== "unavailable" &&
      (row.coverage !== "complete" || row.agent !== undefined);

/** One row per stage, role, basis and agent; `capped` when a new agent exceeds `MAX_RESPONSE_AGENTS`. */
const responsesOf =
  <T extends Response>(
    gate: Gate<T>,
    owns: (agent: string, role: string) => boolean
  ) =>
  (raw: unknown) => {
    const agents = new Set<string>();
    const keys = new Set<string>();
    let capped = false;

    const item = refine(gate, (row, source) => {
      const { agent } = row;

      return hasSoundCounts(row) &&
        (agent === undefined
          ? source["agent"] === undefined
          : owns(agent, row.role))
        ? row
        : undefined;
    });

    const responses = listOf(item)(raw).filter((row) => {
      const { stage, role, basis, agent } = row;
      const key = JSON.stringify([stage, role, basis, agent]);

      if (agent !== undefined && !agents.has(agent)) {
        if (agents.size >= MAX_RESPONSE_AGENTS) {
          capped = true;

          return false;
        }

        agents.add(agent);
      }

      const isNew = !keys.has(key);
      keys.add(key);

      return isNew;
    });

    return { responses, capped };
  };

export const delegateResponsesOf = responsesOf(
  delegateResponse,
  (agent, role) =>
    agent.startsWith(DELEGATE_CHILD_PREFIX) === (role === "subagent")
);

const hostResponsesOf = responsesOf(hostResponse, (agent, role) =>
  agent.startsWith(`${role}-`)
);

// SECTION: Host usage

// A malformed tally is dropped whole, so a partial one never reads as measured.
const cacheRebuilds: Gate<CacheRebuilds> = object({
  count,
  longestWaitMs: millis,
  bands: bandMap,
} satisfies FieldsOf<CacheRebuilds>);

const hostRow: Gate<HostUsageRow> = refine(
  object({
    stage: oneOf(STAGE_ORDER),
    phase: optional(phaseKey),
    followUp: optional(positive),
    role: oneOf(HOST_ROLES),
    model: orElse(modelName, DASH),
    effort: orElse(token, null),
    evidence: optional(callEvidence),
    agent: optional(responseAgent),
    advisor: optional(flag),
    parent: optional(responseAgent),
    dispatchRole: optional(dispatchRole),
    maxDepth: optional(count),
    rebuilds: optional(cacheRebuilds),
    surchargedCalls: optional(count),
  } satisfies FieldsOf<Omit<HostUsageRow, keyof DiagnosticModelUsage>>),
  ({ dispatchRole: launched, maxDepth, ...row }, raw) => {
    const tokens = counters(raw);
    const child = row.role === "subagent";

    return (
      tokens && {
        ...tokens,
        ...row,
        ...opt("dispatchRole", child ? launched : undefined),
        ...opt("maxDepth", child ? maxDepth : undefined),
      }
    );
  }
);

const CONTEXT_GROUPS = [
  "dispatch-rules",
  "toolkit-results",
  "other-tool-results",
  "agent-replies",
  "user-messages",
  "own-output",
  "mixed-or-unknown",
] as const;

/** Only a toolkit action, a shipped rule path or a tool label can be a name, so no other text reaches the report. */
const contextName: Gate<string> = (raw) =>
  typeof raw === "string" &&
  (isToolAction(raw) || COMPONENTS.has(raw) || TOOL_LABEL_NAMES.has(raw))
    ? raw
    : undefined;

const contextRow: Gate<ContextRow> = object({
  group: oneOf(CONTEXT_GROUPS),
  name: optional(contextName),
  tokens: count,
  calls: count,
  rereadTokens: count,
} satisfies FieldsOf<ContextRow>);

const contextSources: Gate<ContextSources> = object({
  rows: listOf(contextRow),
  rewritten: count,
  turns: count,
  averageContext: count,
  largestContext: count,
  compactions: count,
  toolTurns: count,
  singleCallTurns: count,
} satisfies FieldsOf<ContextSources>);

export const hostUsage: Gate<HostUsageFacts> = refine(
  object({
    platform: orElse(token, null),
    rows: listOf(hostRow),
    agentsDropped: optional(boolean),
    userTurns: optional(count),
    userTurnsByStage: optional(keyed(STAGE_ORDER, count)),
    userTurnsByFollowUp: optional(listOf(count)),
    contextSources: optional(contextSources),
    subagentCount: optional(count),
    maxSubagentDepth: optional(count),
    unavailable: optional(oneOf(HOST_UNAVAILABLE)),
    notes: optional(keyed(HOST_ROLES, keyed(HOST_NOTES, count))),
  } satisfies FieldsOf<Omit<HostUsageFacts, "responses">>),
  (host, raw) => {
    if (!Array.isArray(raw["responses"])) {
      return host;
    }

    const { responses, capped } = hostResponsesOf(raw["responses"]);

    return { ...host, responses, ...(capped && { agentsDropped: true }) };
  }
);
