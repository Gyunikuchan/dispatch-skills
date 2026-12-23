import { isRecord } from "../../lib/json.ts";
import type { JsonObject } from "../../lib/json.ts";
import { boundModels } from "../../lib/usage/bands.ts";
import { LAUNCH_ROLES } from "../../lib/usage/dispatch-role.ts";
import { baseCounters } from "../../lib/usage/read.ts";
import {
  addCounters,
  BASE_OPTIONAL_COUNTER_KEYS,
  HOST_NOTES,
  HOST_RESPONSE_BASES,
  HOST_ROLES,
  HOST_UNAVAILABLE,
  MAX_RESPONSE_AGENTS,
  OPTIONAL_COUNTER_KEYS,
  RESPONSE_COVERAGES,
  RESPONSE_STAGES,
  splitUsageKey,
  STAGE_ORDER,
} from "../../lib/usage/rows.ts";
import type {
  Bands,
  CacheRebuilds,
  CopilotActor,
  CopilotEvidence,
  Counters,
  DiagnosticModelUsage,
  HostResponseAggregate,
  HostUsageFacts,
  HostUsageRow,
} from "../../lib/usage/rows.ts";
import { opt } from "./defined.ts";
import { DELEGATE_CHILD_PREFIX } from "./diagnostic-events.ts";
import {
  actorAgent,
  count,
  delegateAgent,
  millis,
  modelName,
  phaseKey,
  responseAgent,
  factor,
  token,
} from "./diagnostics-gates.ts";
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
import { isBand, mergeModelUsage } from "./usage-math.ts";

export type ModelUsage = DiagnosticModelUsage;

// SECTION: Counters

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

/** Bands whose sum is the row's own counters. */
const bandsOf = (raw: unknown, expected: Counters) => {
  const bands = bandMap(raw);
  const summed: Counters = { input: 0, output: 0 };

  for (const part of Object.values(bands ?? {})) {
    addCounters(summed, part);
  }

  return bands !== undefined &&
    Object.keys(bands).length > 0 &&
    (["input", "output", ...OPTIONAL_COUNTER_KEYS] as const).every(
      (key) => summed[key] === expected[key]
    )
    ? bands
    : undefined;
};

const activity = object({
  turns: optional(count),
  toolCalls: optional(count),
  toolTurns: optional(count),
});

const counters: Gate<ModelUsage> = (raw) => {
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
export const modelMap: Gate<Record<string, ModelUsage>> = (raw) => {
  const entries = Object.entries(isRecord(raw) ? raw : {});
  const models = new Map<string, ModelUsage>();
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

// SECTION: Copilot evidence

const responseCoverage = orElse(oneOf(RESPONSE_COVERAGES), "unknown");

const billing = refine(
  object({
    coverage: responseCoverage,
    totalNanoAiu: optional(count),
    statuses: optional(someOf(token, 8)),
    multipliers: optional(someOf(factor, 8)),
  }),
  (bill) => {
    const complete =
      bill.totalNanoAiu !== undefined &&
      bill.multipliers !== undefined &&
      bill.statuses?.every((status) => status === "complete") === true;

    return bill.coverage !== "complete" || complete
      ? bill
      : {
          ...bill,
          coverage:
            bill.totalNanoAiu === undefined
              ? ("unknown" as const)
              : ("partial" as const),
        };
  }
);

const copilotEvidence: Gate<CopilotEvidence> = object({
  tokenCoverage: responseCoverage,
  lineageCoverage: responseCoverage,
  actorCoverage: responseCoverage,
  billing,
} satisfies FieldsOf<CopilotEvidence>);

const DELEGATE_ROLES = ["delegate", "subagent"] as const;

const copilotActor: Gate<CopilotActor> = refine(
  object({
    role: oneOf(DELEGATE_ROLES),
    model: orElse(modelName, DASH),
    effort: orElse(token, null),
    copilot: copilotEvidence,
    agent: optional(actorAgent),
    parent: optional(actorAgent),
    depth: optional(count),
  } satisfies FieldsOf<Omit<CopilotActor, keyof ModelUsage>>),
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
          known && actor.copilot.lineageCoverage === "complete"
            ? depth
            : undefined
        ),
      }
    );
  }
);

/** Actors that miss a part of the row they split would understate it. */
const addUpTo = (actors: readonly CopilotActor[], base: Counters) => {
  const total: Counters = { input: 0, output: 0 };

  for (const actor of actors) {
    addCounters(total, actor);
  }

  return (
    actors.length > 0 &&
    (["input", "output", ...BASE_OPTIONAL_COUNTER_KEYS] as const).every(
      (key) => (total[key] ?? 0) === (base[key] ?? 0)
    )
  );
};

// SECTION: Usage

/** `input` is canonical uncached input; `models` holds per-model counters, with `<model>#<effort>` keys when effort varies. */
export const usage = refine(
  object({
    reasoningInOutput: optional(boolean),
    copilot: optional(copilotEvidence),
    actors: optional(listOf(copilotActor)),
    models: optional(modelMap),
  }),
  ({ actors, ...details }, raw) => {
    const base = counters(raw);

    return (
      base && {
        ...base,
        ...details,
        ...opt(
          "actors",
          details.copilot && actors && addUpTo(actors, base)
            ? actors
            : undefined
        ),
      }
    );
  }
);

export type Usage = Infer<typeof usage>;

const withoutCacheReads = <T extends Counters>(row: T): T => ({
  ...row,
  input: Math.max(0, row.input - (row.cacheRead ?? 0)),
});

const canonical = (row: ModelUsage): ModelUsage => ({
  ...withoutCacheReads(row),
  ...(row.bands && {
    bands: Object.fromEntries(
      Object.entries(row.bands).map(([band, part]) => [
        band,
        withoutCacheReads(part),
      ])
    ),
  }),
});

/** Canonical counters: `input` excludes cache reads, so platforms that count them inside input (Codex) compare equally. */
export const normalizeUsage = (
  raw: unknown,
  inputSemantics: "includes-cache" | "uncached"
) => {
  const clean = usage(raw);

  return clean === undefined || inputSemantics === "uncached"
    ? clean
    : {
        ...clean,
        ...canonical(clean),
        ...(clean.models && {
          models: Object.fromEntries(
            Object.entries(clean.models).map(([key, row]) => [
              key,
              canonical(row),
            ])
          ),
        }),
      };
};

// SECTION: Responses

export const dispatchRole = oneOf([...LAUNCH_ROLES, "unknown"] as const);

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
    role: oneOf(HOST_ROLES),
    model: orElse(modelName, DASH),
    effort: orElse(token, null),
    copilot: optional(copilotEvidence),
    agent: optional(responseAgent),
    advisor: optional(flag),
    parent: optional(responseAgent),
    dispatchRole: optional(dispatchRole),
    maxDepth: optional(count),
    reasoningInOutput: optional(boolean),
    rebuilds: optional(cacheRebuilds),
  } satisfies FieldsOf<Omit<HostUsageRow, keyof ModelUsage>>),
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

export const hostUsage: Gate<HostUsageFacts> = refine(
  object({
    platform: orElse(token, null),
    rows: listOf(hostRow),
    agentsDropped: optional(boolean),
    userTurns: optional(count),
    userTurnsByStage: optional(keyed(STAGE_ORDER, count)),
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
