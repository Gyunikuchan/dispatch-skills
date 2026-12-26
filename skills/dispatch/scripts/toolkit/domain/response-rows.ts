import { sumCostIfAll } from "../../lib/cost.ts";
import { hasText } from "../../lib/json.ts";
import type { Pricer } from "../../lib/pricing.ts";
import { splitUsageKey } from "../../lib/usage/counters.ts";
import type { DiagnosticModelUsage } from "../../lib/usage/counters.ts";
import type { ResponseCoverage } from "../../lib/usage/store.ts";
import { hostRecordsOf, hostCoverageOf } from "./cost-coverage.ts";
import type { HostRecord } from "./cost-coverage.ts";
import { defined, opt } from "./defined.ts";
import { DELEGATE_CHILD_PREFIX } from "./diagnostic-events.ts";
import type { RunFacts } from "./diagnostics-facts.ts";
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
  NOT_APPLICABLE_TEXT,
  costValueOf,
  countOf,
  exactOf,
  midOrNone,
  perTurnRatio,
} from "./report-values.ts";
import { isUnattributed, namedStage } from "./stages.ts";
import { billedTokens, sum, isLaunchedCli } from "./usage-math.ts";
import {
  cacheHitOf,
  groupDispatchRole,
  hostStageOfPhase,
  priceUnit,
  runPrefixOf,
  tokensOf,
  unitTurnsOf,
  unrecordedOf,
  agentLabelsOf,
} from "./usage-units.ts";
import type { Unit } from "./usage-units.ts";

export const agentValuesOf = (agentRow: AgentRow): AgentRowValues => ({
  run: agentRow.run,
  id: agentRow.id,
  dispatchRole: agentRow.dispatchRole,
  ...(agentRow.cost && { cost: costValueOf(agentRow.cost) }),
  costPartial: agentRow.costPartial,
});

export type ResponseEvidence = Omit<DelegateResponseFacts, "role"> & {
  role: "host" | "subagent" | "delegate";
  models?: Record<string, DiagnosticModelUsage>;
  run?: number;
  id?: string;
  // The platform of the entry's host record; a delegate entry has no counters to price.
  platform?: string | null;
  // The pricing day of the entry's run; set on every entry, labelled or not.
  startedAt?: string;
};

/** An identity past the label cap has no label, so its row is partial. */
const labelledEntry = (
  { agent, ...entry }: ResponseEvidence,
  labels: ReadonlyMap<string, string>,
  runCount: number,
  index: number
): ResponseEvidence => {
  if (!hasText(agent)) {
    return entry;
  }

  const id = labels.get(agent);

  return id === undefined
    ? {
        ...entry,
        coverage: entry.coverage === "complete" ? "partial" : entry.coverage,
      }
    : {
        ...entry,
        agent: `${runPrefixOf(index, runCount)}${id}`,
        run: index + 1,
        id,
      };
};

const recordsHidingAgentsOf = (run: RunFacts) =>
  [...(run.hostUsages ?? []), ...run.invocations].filter(
    (record) => record.agentsDropped === true
  ).length;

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

  const addHostGaps = (record: HostRecord) => {
    const { host, subagent } = hostCoverageOf(record);

    const responded = (role: string) =>
      record?.responses?.some((entry) => entry.role === role) === true;

    if (!responded("host") || host.notes.length > 0) {
      unknown("host");
    }

    if (subagent.gap || (subagent.measured && !responded("subagent"))) {
      unknown("subagent");
    }
  };

  for (const [index, run] of runs.entries()) {
    const agents = agentLabelsOf(run);

    const register = (entry: ResponseEvidence) =>
      labelledEntry(
        { ...entry, ...opt("startedAt", run.startedAt) },
        agents.labels,
        runs.length,
        index
      );

    for (const record of run.hostUsages ?? []) {
      rows.push(
        ...(record.responses ?? []).map((entry) =>
          register({ ...entry, platform: record.platform })
        )
      );
    }

    for (const record of hostRecordsOf(run)) {
      addHostGaps(record);
    }

    const phaseNames = new Map(
      run.phases.map((phase) => [phase.key, phase.name])
    );

    for (const { phase, responses = [] } of run.invocations.filter(
      isLaunchedCli
    )) {
      if (responses.length > 0) {
        rows.push(...responses.map(register));
      } else {
        unknown(
          "delegate",
          hostStageOfPhase(phaseNames.get(phase)) ?? "unattributed"
        );
      }
    }

    if (run.collection.partial > 0) {
      unknown("delegate");
    }

    unlabelled += agents.unlabelled;
    hiding += recordsHidingAgentsOf(run);
  }

  const noLabel: CountValue =
    hiding === 0
      ? { state: "exact", value: unlabelled }
      : { state: "lowerBound", value: unlabelled, unmeasured: hiding };

  return { rows, noLabel };
};

const responseTotals = (rows: readonly ResponseEvidence[]) => {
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

const groupResponseRows = (
  rows: readonly ResponseEvidence[],
  agentDetail: boolean
) => {
  const agentOf = (entry: ResponseEvidence) =>
    agentDetail ? entry.agent : undefined;

  const groups = Map.groupBy(rows, (entry) =>
    [entry.stage, entry.role, entry.basis, agentOf(entry)].join("|")
  );

  return [...groups.values()].map((entries) => {
    const first = defined(entries[0]);

    return {
      stage: first.stage,
      role: first.role,
      basis: first.basis,
      ...opt("agent", agentOf(first)),
      entries,
    };
  });
};

const entriesCostOf = (
  entries: readonly ResponseEvidence[],
  pricer: Pricer | undefined
) =>
  sumCostIfAll(
    entries.map((entry) =>
      entry.coverage === "complete"
        ? sumCostIfAll(
            Object.entries(entry.models ?? {}).map(([model, usage]) =>
              priceUnit(pricer, model, usage, entry.platform, entry.startedAt)
            )
          )
        : undefined
    )
  );

const modelOfEntries = (entries: readonly ResponseEvidence[]): TextValue => {
  const tokens = new Map<string, number>();

  for (const entry of entries) {
    for (const [key, usage] of Object.entries(entry.models ?? {})) {
      const { model } = splitUsageKey(key);

      tokens.set(
        model,
        (tokens.get(model) ?? 0) + billedTokens(usage, entry.platform)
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

const turnsOf = (count: CountValue, unmeasured = 0) =>
  count.state === "exact" || count.state === "lowerBound"
    ? count.value
    : unmeasured;

const entriesUsageOf = (
  entries: readonly ResponseEvidence[],
  pricer: Pricer | undefined
) => {
  const samples = entries.map((entry) =>
    Object.values(entry.models ?? {}).map((usage) => ({
      usage,
      platform: entry.platform,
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
          ? own.reduce((n, s) => n + billedTokens(s.usage, s.platform), 0)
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

const launchUsageOf = (units: readonly Unit[]) => ({
  cost: sumCostIfAll(units.map((u) => u.cost)),
  tokens: countOf(
    units.map((u) => (u.usage ? tokensOf([u]) : undefined)),
    unrecordedOf(units)
  ),
  cacheHit: cacheHitOf(units),
  llmTurns: unitTurnsOf(units),
});

/** `entries` are the evidence of a row; `agent` is `notApplicable` in every row without `agentDetail`. */
export const responseTableRows = (
  rows: readonly ResponseEvidence[],
  agentDetail: boolean,
  pricer?: Pricer,
  units: readonly Unit[] = []
) => {
  const rowGroups = groupResponseRows(rows, agentDetail);

  const delegateUnitsOf = (agent: string | undefined, stage: string) => {
    const split =
      rowGroups.filter((g) => g.role === "delegate" && g.agent === agent)
        .length > 1;

    return units.filter(
      (u) =>
        u.launch !== undefined &&
        u.agent !== undefined &&
        u.agent === agent &&
        (!split || namedStage(u.stage) === stage)
    );
  };

  const valueOf = ({
    stage,
    role,
    basis,
    agent,
    entries,
  }: (typeof rowGroups)[number]): AgentResponseRowValues => {
    const matched = responseTotals(entries);

    const usage =
      role === "delegate"
        ? launchUsageOf(delegateUnitsOf(agent, stage))
        : entriesUsageOf(entries, pricer);

    return {
      stage,
      role,
      basis,
      agent:
        agent === undefined
          ? NOT_APPLICABLE_TEXT
          : { state: "value", value: agent },
      dispatchRole: groupDispatchRole(entries),
      observed: countOf(entries.map((entry) => entry.observed)),
      coverage: matched.coverage,
      matchedObserved: countOf([matched.matchedObserved ?? undefined]),
      matchedUncachedInput: countOf([
        matched.matchedUncachedInput ?? undefined,
      ]),
      newInputPerTurn: perTurnRatio(
        matched.newInputPerResponse,
        matched.coverage
      ),
      model: modelOfEntries(entries),
      cost: costValueOf(usage.cost),
      tokens: usage.tokens,
      cacheHit: usage.cacheHit,
      llmTurns: usage.llmTurns,
      toolCalls: countOf(entries.map((entry) => entry.toolCalls)),
      toolTurns: countOf(entries.map((entry) => entry.toolTurns)),
    };
  };

  return rowGroups
    .map((group) => ({ value: valueOf(group), entries: group.entries }))
    .toSorted(
      agentDetail
        ? ({ value: a }, { value: b }) =>
            (midOrNone(b.cost) ?? -1) - (midOrNone(a.cost) ?? -1) ||
            turnsOf(b.observed) - turnsOf(a.observed)
        : ({ value: a }, { value: b }) =>
            Number(isUnattributed(a.stage)) - Number(isUnattributed(b.stage)) ||
            turnsOf(b.observed, -1) - turnsOf(a.observed, -1)
    );
};

export type ResponseRow = ReturnType<typeof responseTableRows>[number];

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

/** A delegate's subagent has no cost. */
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
