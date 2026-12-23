import { hasText } from "../../lib/json.ts";
import { sumCost } from "../../lib/pricing.ts";
import type { Cost, Pricer } from "../../lib/pricing.ts";
import { MAX_RESPONSE_AGENTS, splitUsageKey } from "../../lib/usage/rows.ts";
import type {
  DiagnosticModelUsage,
  ResponseCoverage,
} from "../../lib/usage/rows.ts";
import {
  hasRowOf,
  hostReasoningInOutput,
  hostRecordsOf,
  subagentGap,
} from "./cost-coverage.ts";
import type { HostRecord } from "./cost-coverage.ts";
import { defined, opt } from "./defined.ts";
import { DELEGATE_CHILD_PREFIX } from "./diagnostic-events.ts";
import type { InvocationFacts, RunFacts } from "./diagnostics-facts.ts";
import type {
  AgentResponseRowValues,
  AgentRow,
  AgentRowValues,
  CountValue,
  TextValue,
} from "./diagnostics-types.ts";
import type { DelegateResponseFacts } from "./diagnostics-usage.ts";
import { DASH } from "./format.ts";
import {
  costValueOf,
  countOf,
  exactOf,
  midOrNone,
  perTurnRatio,
} from "./report-values.ts";
import { billedTokens, sum } from "./usage-math.ts";
import {
  cacheHitOf,
  costsOf,
  groupDispatchRole,
  hostStageOfPhase,
  priceUnitFor,
  runPrefixOf,
  tokensOf,
  unitTurnsOf,
  unrecordedOf,
} from "./usage-units.ts";
import type { Unit } from "./usage-units.ts";

// NOTE: An agent row holds a cost only when its cost is priced; an unpriced agent has no cost key.
export const agentValuesOf = (agentRow: AgentRow): AgentRowValues => ({
  run: agentRow.run,
  id: agentRow.id,
  dispatchRole: agentRow.dispatchRole,
  ...(agentRow.cost?.priced === true && { cost: costValueOf(agentRow.cost) }),
  costPartial: agentRow.costPartial,
});

export type ResponseEvidence = Omit<DelegateResponseFacts, "role"> & {
  role: "host" | "subagent" | "delegate";
  models?: Record<string, DiagnosticModelUsage>;
  // NOTE: run and id are set only on a labelled identity; an unlabelled row has neither.
  run?: number;
  id?: string;
  // The `reasoningInOutput` that prices this entry: its host record's, or the run's first record's for a delegate entry.
  reasoningInOutput?: boolean;
  // The pricing day of the entry's run; set on every entry, labelled or not.
  startedAt?: string;
};

// NOTE: each label prefix numbers from 1 independently; MAX_RESPONSE_AGENTS still caps all aliases together.
const registerResponse = (
  entry: ResponseEvidence,
  aliases: Map<string, string>,
  ordinals: Map<string, number>,
  runCount: number,
  index: number
) => {
  const { agent, ...rest } = entry;

  if (agent === undefined || agent === "") {
    return rest;
  }

  let label = aliases.get(agent);

  if (
    (label === undefined || label === "") &&
    aliases.size < MAX_RESPONSE_AGENTS
  ) {
    const prefix = agent.startsWith(DELEGATE_CHILD_PREFIX)
      ? "delegate-child"
      : entry.role;

    const ordinal = (ordinals.get(prefix) ?? 0) + 1;

    ordinals.set(prefix, ordinal);
    label = `${prefix}-${ordinal}`;
    aliases.set(agent, label);
  }

  return label === undefined || label === ""
    ? {
        ...rest,
        coverage: entry.coverage === "complete" ? "partial" : entry.coverage,
      }
    : {
        ...rest,
        agent: `${runPrefixOf(index, runCount)}${label}`,
        run: index + 1,
        id: label,
      };
};

// NOTE: Rule 12: a record that holds agentsDropped true, or no such field, may hide an identity, whether or not it stored responses.
const recordsHidingAgentsOf = (run: RunFacts) => {
  const host = (run.hostUsages ?? []).filter(
    (h) => h.agentsDropped !== false
  ).length;

  return host + run.invocations.filter((i) => i.agentsDropped !== false).length;
};

export const responseEvidence = (runs: readonly RunFacts[]) => {
  const rows: ResponseEvidence[] = [];

  let unlabelled = 0;
  let hiding = 0;

  // NOTE: Each gap unit (a run's host or subagent read, one launch without responses) is its own row; a gap-only group still prints `—`.
  const unknown = (
    role: ResponseEvidence["role"],
    stage: ResponseEvidence["stage"] = "unattributed"
  ) => {
    rows.push({ role, stage, basis: "unavailable", coverage: "unknown" });
  };

  const addHostGaps = (
    record: HostRecord,
    host: readonly { role: string }[],
    markUnknown: (
      role: ResponseEvidence["role"],
      stage?: ResponseEvidence["stage"]
    ) => void
  ) => {
    if (
      !host.some((entry) => entry.role === "host") ||
      Object.keys(record?.notes?.host ?? {}).length
    ) {
      markUnknown("host");
    }

    // NOTE: A record whose host read succeeded with no subagent usage has no subagent gap, so it gets no unknown row.
    if (
      subagentGap(record) ||
      (hasRowOf(record, "subagent") &&
        !host.some((entry) => entry.role === "subagent"))
    ) {
      markUnknown("subagent");
    }
  };

  const addInvocationResponses = (
    invocation: InvocationFacts,
    phaseNames: Map<string, string | undefined>,
    register: (entry: ResponseEvidence) => ResponseEvidence,
    markUnknown: (
      role: ResponseEvidence["role"],
      stage?: ResponseEvidence["stage"]
    ) => void,
    targetRows: ResponseEvidence[]
  ) => {
    if (invocation.surface !== "cli" || !invocation.launched) {
      return;
    }

    const phase = phaseNames.get(invocation.phase);

    const stage = hostStageOfPhase(phase) ?? "unattributed";

    const responses = invocation.responses ?? [];

    if (responses.length > 0) {
      targetRows.push(...responses.map(register));
    } else {
      markUnknown("delegate", stage);
    }
  };

  for (const [index, run] of runs.entries()) {
    const aliases = new Map<string, string>();
    const ordinals = new Map<string, number>();
    const identities = new Set<string>();

    // A delegate has no host record; its entries price with the run's first record, as the single record did.
    const delegateReasoning = hostReasoningInOutput(run.hostUsages?.[0]);

    const register = (entry: ResponseEvidence) => {
      if (hasText(entry.agent)) {
        identities.add(entry.agent);
      }

      return registerResponse(
        { ...entry, ...opt("startedAt", run.startedAt) },
        aliases,
        ordinals,
        runs.length,
        index
      );
    };

    // The responses of all the run's records pass one register loop, so every label stays unique.
    for (const record of run.hostUsages ?? []) {
      const reasoningInOutput = hostReasoningInOutput(record);

      rows.push(
        ...(record.responses ?? []).map((entry) =>
          register({ ...entry, ...opt("reasoningInOutput", reasoningInOutput) })
        )
      );
    }

    for (const record of hostRecordsOf(run)) {
      addHostGaps(record, record?.responses ?? [], unknown);
    }

    const phaseNames = new Map(
      run.phases.map((phase) => [phase.key, phase.name])
    );

    const registerDelegate = (entry: ResponseEvidence) =>
      register({ ...entry, ...opt("reasoningInOutput", delegateReasoning) });

    for (const invocation of run.invocations) {
      addInvocationResponses(
        invocation,
        phaseNames,
        registerDelegate,
        unknown,
        rows
      );
    }

    if ((run.collection?.partial ?? 0) > 0) {
      unknown("delegate");
    }

    // Each run labels its identities up to MAX_RESPONSE_AGENTS; a run's identities are never shared with another run.
    unlabelled += [...identities].filter((agent) => !aliases.has(agent)).length;
    hiding += recordsHidingAgentsOf(run);
  }

  const noLabel: CountValue =
    hiding === 0
      ? { state: "exact", value: unlabelled }
      : { state: "lowerBound", value: unlabelled, unmeasured: hiding };

  return { rows, noLabel };
};

export const responseTotals = (rows: readonly ResponseEvidence[]) => {
  const observed = sum(rows.map((entry) => entry.observed)) ?? null;

  const matched = rows.filter(
    (entry) =>
      entry.observed !== undefined &&
      entry.uncachedInput !== undefined &&
      (entry.observed > 0 || entry.uncachedInput === 0)
  );

  const matchedObserved = sum(matched.map((entry) => entry.observed)) ?? null;

  const matchedUncachedInput =
    sum(matched.map((entry) => entry.uncachedInput)) ?? null;

  // A matched entry that reports no cache-write counter adds none, so `New input / turn` then equals the uncached figure.
  const matchedCacheWrite = sum(matched.map((entry) => entry.cacheWrite)) ?? 0;

  const toolCalls =
    exactOf(countOf(rows.map((entry) => entry.toolCalls))) ?? null;

  const toolTurns =
    exactOf(countOf(rows.map((entry) => entry.toolTurns))) ?? null;

  let responseCoverage: ResponseCoverage = "partial";

  if (observed === null) {
    responseCoverage = "unknown";
  } else if (
    rows.every(
      (entry) => entry.coverage === "complete" && entry.observed !== undefined
    )
  ) {
    responseCoverage = "complete";
  }

  return {
    observed,
    matchedObserved,
    matchedUncachedInput,
    coverage: responseCoverage,
    toolCalls,
    toolTurns,
    newInputPerResponse:
      matchedObserved !== null &&
      matchedObserved !== 0 &&
      matchedUncachedInput !== null
        ? (matchedUncachedInput + matchedCacheWrite) / matchedObserved
        : null,
  };
};

export const groupResponseRows = (
  rows: readonly ResponseEvidence[],
  agentDetail: boolean
) => {
  const groups = new Map<string, ResponseEvidence[]>();

  for (const entry of rows) {
    const key = [
      entry.stage,
      entry.role,
      entry.basis,
      agentDetail ? (entry.agent ?? UNNAMED_AGENT) : "",
    ].join("|");

    const group = groups.get(key);

    if (group) {
      group.push(entry);
    } else {
      groups.set(key, [entry]);
    }
  }

  return [...groups.entries()].map(([key, entries]) => {
    const [stage = "", role = "", basis = "", agent] = key.split("|");

    return {
      stage,
      role,
      basis,
      ...opt("agent", agent === undefined || agent === "" ? undefined : agent),
      entries,
    };
  });
};

/** The entries' summed cost; `undefined` unless each entry has complete counters and every model priced. */
const entriesCostOf = (
  entries: readonly ResponseEvidence[],
  pricer: Pricer | undefined
): Cost | undefined => {
  if (pricer === undefined || entries.length === 0) {
    return undefined;
  }

  const costs = entries.flatMap((entry) => {
    const models = Object.entries(entry.models ?? {});

    if (entry.coverage !== "complete" || models.length === 0) {
      return [];
    }

    const unitCosts = models.map(([model, usage]) =>
      priceUnitFor(
        pricer,
        model,
        usage,
        entry.reasoningInOutput,
        entry.startedAt
      )
    );

    return unitCosts.every((cost) => cost.priced) ? [sumCost(unitCosts)] : [];
  });

  return costs.length === entries.length ? sumCost(costs) : undefined;
};

/** The model with the largest billed-token share over the entries, whatever its effort. */
const modelOfEntries = (entries: readonly ResponseEvidence[]): TextValue => {
  const tokens = new Map<string, number>();

  for (const entry of entries) {
    for (const [key, usage] of Object.entries(entry.models ?? {})) {
      const { model } = splitUsageKey(key);

      tokens.set(
        model,
        (tokens.get(model) ?? 0) + billedTokens(usage, entry.reasoningInOutput)
      );
    }
  }

  const [best] = [...tokens].toSorted(
    ([a, x], [b, y]) => y - x || (a < b ? -1 : 1)
  );

  return best === undefined
    ? { state: "unavailable" }
    : { state: "value", value: best[0] || DASH };
};

const turnsOf = (count: CountValue) =>
  count.state === "exact" || count.state === "lowerBound" ? count.value : 0;

/** The cost and usage values of a host or subagent agent row, from its own entries. */
const entriesUsageOf = (
  entries: readonly ResponseEvidence[],
  pricer: Pricer | undefined
) => {
  const samples = entries.map((entry) =>
    Object.values(entry.models ?? {}).map((usage) => ({
      usage,
      reasoningInOutput: entry.reasoningInOutput,
    }))
  );

  const incomplete = entries.filter(
    (entry, i) =>
      entry.coverage !== "complete" && defined(samples[i]).length > 0
  ).length;

  return {
    cost: entriesCostOf(entries, pricer),
    tokens: countOf(
      samples.map((own) =>
        own.length > 0
          ? own.reduce(
              (n, s) => n + billedTokens(s.usage, s.reasoningInOutput),
              0
            )
          : undefined
      ),
      incomplete
    ),
    cacheHit: cacheHitOf(
      samples.flat(),
      entries.some((entry) => entry.coverage !== "complete")
    ),
    llmTurns: countOf(entries.map((entry) => entry.observed)),
  };
};

/** The cost and usage values of a delegate agent row, from the units of its launches; its cost needs every unit priced. */
const launchUsageOf = (units: readonly Unit[]) => {
  const costs = costsOf(units);

  return {
    cost:
      units.length > 0 &&
      costs.length === units.length &&
      costs.every((c) => c.priced)
        ? sumCost(costs)
        : undefined,
    tokens: countOf(
      units.map((u) => (u.usage ? tokensOf([u]) : undefined)),
      unrecordedOf(units)
    ),
    cacheHit: cacheHitOf(units),
    llmTurns: unitTurnsOf(units),
  };
};

/** The rendered response groups: the stored totals, with each count as a count value over the group's rows. An agent-detail group also holds its model, cost and usage, and those groups sort by cost midpoint (unpriced last), then observed turns. */
export const responseTableGroups = (
  rows: readonly ResponseEvidence[],
  agentDetail: boolean,
  pricer?: Pricer,
  units: readonly Unit[] = []
) => {
  const rowGroups = groupResponseRows(rows, agentDetail);

  // A label with one delegate group takes all its units; a label with several splits them by stage.
  const delegateUnitsOf = (agent: string | undefined, stage: string) => {
    const split =
      rowGroups.filter((g) => g.role === "delegate" && g.agent === agent)
        .length > 1;

    return units.filter(
      (u) =>
        u.launch !== undefined &&
        u.agent !== undefined &&
        u.agent === agent &&
        (!split || (u.stage === DASH ? "unattributed" : u.stage) === stage)
    );
  };

  const groups = rowGroups.map(({ entries, ...group }) => ({
    ...group,
    ...responseTotals(entries),
    observed: countOf(entries.map((entry) => entry.observed)),
    toolCalls: countOf(entries.map((entry) => entry.toolCalls)),
    toolTurns: countOf(entries.map((entry) => entry.toolTurns)),
    dispatchRole: groupDispatchRole(entries),
    model: modelOfEntries(entries),
    ...(group.role === "delegate"
      ? launchUsageOf(delegateUnitsOf(group.agent, group.stage))
      : entriesUsageOf(entries, pricer)),
    entries,
  }));

  return agentDetail
    ? groups.toSorted(
        (a, b) =>
          (midOrNone(b.cost) ?? -1) - (midOrNone(a.cost) ?? -1) ||
          turnsOf(b.observed) - turnsOf(a.observed)
      )
    : groups;
};

/** The labelled identities of the rows, each with its records, in first-seen order. */
const identityGroupsOf = (rows: readonly ResponseEvidence[]) => {
  const identities = new Map<
    string,
    { run: number; id: string; entries: ResponseEvidence[] }
  >();

  for (const entry of rows) {
    if (entry.run === undefined || entry.id === undefined) {
      continue;
    }

    const key = `${entry.run}\0${entry.id}`;

    const identity = identities.get(key) ?? {
      run: entry.run,
      id: entry.id,
      entries: [],
    };

    identity.entries.push(entry);
    identities.set(key, identity);
  }

  return [...identities.values()];
};

/** Each labelled identity of each run: its Dispatch role, and its cost over all its records when every one is priced. A delegate's subagent has no cost. */
export const agentRowsOf = (
  rows: readonly ResponseEvidence[],
  pricer: Pricer | undefined
): AgentRow[] =>
  identityGroupsOf(rows).map(({ run, id, entries }) => {
    const counted = entries.filter(
      (entry) => entry.id?.startsWith(DELEGATE_CHILD_PREFIX) !== true
    );

    const cost = entriesCostOf(counted, pricer);

    return {
      run,
      id,
      dispatchRole: groupDispatchRole(entries),
      ...opt("cost", cost),
      costPartial: cost === undefined || counted.length < entries.length,
    };
  });

const UNNAMED_AGENT = "Unnamed or folded";

/** The values of one agent-table row, from the same group that `responseCells` formats. */
export const agentResponseValuesOf = (
  g: ReturnType<typeof responseTableGroups>[number]
): AgentResponseRowValues => ({
  stage: g.stage,
  role: g.role,
  basis: g.basis,
  agent:
    g.agent === undefined || g.agent === UNNAMED_AGENT
      ? { state: "notApplicable" }
      : { state: "value", value: g.agent },
  dispatchRole: g.dispatchRole,
  observed: g.observed,
  coverage: g.coverage,
  matchedObserved: countOf([g.matchedObserved ?? undefined]),
  matchedUncachedInput: countOf([g.matchedUncachedInput ?? undefined]),
  newInputPerTurn: perTurnRatio(g.newInputPerResponse, g.coverage),
  model: g.model,
  cost: costValueOf(g.cost),
  tokens: g.tokens,
  cacheHit: g.cacheHit,
  llmTurns: g.llmTurns,
  toolCalls: g.toolCalls,
  toolTurns: g.toolTurns,
});
