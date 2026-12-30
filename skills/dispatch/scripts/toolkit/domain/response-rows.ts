import { sumCostIfAll } from "../../lib/cost.ts";
import type { PricedCost } from "../../lib/cost.ts";
import { hasText } from "../../lib/json.ts";
import type { OverridePricer, Pricer } from "../../lib/pricing.ts";
import { splitUsageKey } from "../../lib/usage/counters.ts";
import { readGap } from "../../lib/usage/store.ts";
import type { ResponseCoverage } from "../../lib/usage/store.ts";
import { isDelegateChild } from "./agent-ids.ts";
import { agentKeyOf, agentLabelOf } from "./agent-names.ts";
import type { AgentRef } from "./agent-names.ts";
import {
  hasPartialCaptures,
  hostRecordsOf,
  hostCoverageOf,
} from "./cost-coverage.ts";
import type { HostRecord } from "./cost-coverage.ts";
import { defined, opt } from "./defined.ts";
import type { RunFacts } from "./diagnostics-facts.ts";
import type { DelegateResponseFacts } from "./diagnostics-usage.ts";
import type { RoleLabel } from "./dispatch-role.ts";
import { DASH } from "./format.ts";
import { couldSpend } from "./launch-facts.ts";
import {
  NOT_APPLICABLE_TEXT,
  costValueOf,
  byCostValue,
  countFrom,
  countOf,
  numberOf,
  perTurnRatio,
  textOf,
} from "./report-values.ts";
import type { TextValue } from "./report-values.ts";
import { isUnattributed, namedStage } from "./stages.ts";
import { billedTokens, sum } from "./usage-math.ts";
import {
  cacheHitOf,
  groupDispatchRole,
  hostStageOfPhase,
  priceUnit,
  tokensOf,
  unitTurnsOf,
  unrecordedOf,
  agentLabelsOf,
} from "./usage-units.ts";
import type { Unit } from "./usage-units.ts";

export interface AgentRow {
  run: number;
  id: string;
  dispatchRole: RoleLabel;
  cost?: PricedCost;
  /** An uncounted or unmeasured entry of this agent lies outside `cost`. */
  costPartial: boolean;
}

/** `cost` is present only where every counted record is priced. */
export const agentValuesOf = (agentRow: AgentRow) => ({
  run: agentRow.run,
  id: agentRow.id,
  dispatchRole: agentRow.dispatchRole,
  ...(agentRow.cost && { cost: costValueOf(agentRow.cost) }),
  costPartial: agentRow.costPartial,
});

export type ResponseEvidence = Omit<DelegateResponseFacts, "role" | "agent"> & {
  role: "host" | "subagent" | "delegate";
  models?: import("./host-usage.ts").HostResponseAggregate["models"];
  /** Absent without a label. */
  ref?: AgentRef;
  // The platform of the entry's host record; a delegate entry has no counters to price.
  platform?: string | null;
  // The pricing day of the entry's run; set on every entry, labelled or not.
  startedAt?: string;
};

/** An identity past the label cap has no label, so its row is partial. */
const labelledEntry = (
  { agent, ...entry }: ResponseEvidence & { agent?: string },
  labels: ReadonlyMap<string, string>,
  run: number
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
    : { ...entry, ref: { run, id } };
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
    const { subagent } = hostCoverageOf(record);

    const responded = (role: string) =>
      record?.responses?.some((entry) => entry.role === role) === true;

    if (!responded("host") || readGap(record?.notes, "host") !== undefined) {
      unknown("host");
    }

    if (subagent.gap || (subagent.measured && !responded("subagent"))) {
      unknown("subagent");
    }
  };

  for (const [index, run] of runs.entries()) {
    const agents = agentLabelsOf(run);

    const register = (entry: Parameters<typeof labelledEntry>[0]) =>
      labelledEntry(
        { ...entry, ...opt("startedAt", run.startedAt) },
        agents.labels,
        index + 1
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
      couldSpend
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

    if (hasPartialCaptures([run])) {
      unknown("delegate");
    }

    unlabelled += agents.unlabelled;
    hiding += recordsHidingAgentsOf(run);
  }

  return { rows, noLabel: countFrom(unlabelled, hiding) };
};

const responseTotals = (rows: readonly ResponseEvidence[]) => {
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

  let responseCoverage: ResponseCoverage = "partial";

  if (rows.every((entry) => entry.observed === undefined)) {
    responseCoverage = "unknown";
  } else if (
    rows.every(
      (entry) => entry.coverage === "complete" && entry.observed !== undefined
    )
  ) {
    responseCoverage = "complete";
  }

  return {
    matchedObserved,
    matchedUncachedInput,
    coverage: responseCoverage,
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
  const refOf = (entry: ResponseEvidence) =>
    agentDetail ? entry.ref : undefined;

  const groups = Map.groupBy(rows, (entry) => {
    const ref = refOf(entry);

    return [entry.stage, entry.role, entry.basis, ref?.run, ref?.id].join("|");
  });

  return [...groups.values()].map((entries) => {
    const first = defined(entries[0]);

    return {
      stage: first.stage,
      role: first.role,
      basis: first.basis,
      ...opt("ref", refOf(first)),
      entries,
    };
  });
};

const entriesCostOf = (
  entries: readonly ResponseEvidence[],
  pricer: Pricer | undefined,
  overridePricer?: OverridePricer
) =>
  sumCostIfAll(
    entries.map((entry) =>
      entry.coverage === "complete"
        ? sumCostIfAll(
            Object.entries(entry.models ?? {}).map(([model, usage]) =>
              priceUnit(
                pricer,
                model,
                usage,
                entry.platform,
                entry.startedAt,
                usage.evidence,
                overridePricer
              )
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

const entriesUsageOf = (
  entries: readonly ResponseEvidence[],
  pricer: Pricer | undefined,
  overridePricer?: OverridePricer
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
    cost: entriesCostOf(entries, pricer, overridePricer),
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

/** Without `agents`, the rows of all agents fold into one per stage, role and basis. */
export const responseTableRows = (
  rows: readonly ResponseEvidence[],
  agents?: {
    pricer: Pricer | undefined;
    overridePricer?: OverridePricer | undefined;
    units: readonly Unit[];
    runCount: number;
  }
) => {
  const rowGroups = groupResponseRows(rows, agents !== undefined);

  const delegateUnitsOf = (ref: AgentRef | undefined, stage: string) => {
    if (agents === undefined || ref === undefined) {
      return [];
    }

    const split =
      rowGroups.filter(
        (g) =>
          g.role === "delegate" && g.ref?.run === ref.run && g.ref.id === ref.id
      ).length > 1;

    return agents.units.filter(
      (u) =>
        u.launch !== undefined &&
        u.run === ref.run &&
        u.agent === ref.id &&
        (!split || namedStage(u.stage) === stage)
    );
  };

  const valueOf = ({
    stage,
    role,
    basis,
    ref,
    entries,
  }: (typeof rowGroups)[number]) => {
    const matched = responseTotals(entries);

    const usage =
      role === "delegate"
        ? launchUsageOf(delegateUnitsOf(ref, stage))
        : entriesUsageOf(entries, agents?.pricer, agents?.overridePricer);

    return {
      stage,
      role,
      basis,
      agent:
        agents === undefined || ref === undefined
          ? NOT_APPLICABLE_TEXT
          : textOf(agentLabelOf(ref, agents.runCount)),
      dispatchRole: groupDispatchRole(entries),
      observed: countOf(entries.map((entry) => entry.observed)),
      coverage: matched.coverage,
      matchedObserved: countOf([matched.matchedObserved ?? undefined]),
      matchedUncachedInput: countOf([
        matched.matchedUncachedInput ?? undefined,
      ]),
      /** Uncached input plus cache writes per matched turn. */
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
    .map(valueOf)
    .toSorted(
      agents
        ? (a, b) =>
            byCostValue(a, b) ||
            (numberOf(b.observed) ?? 0) - (numberOf(a.observed) ?? 0)
        : (a, b) =>
            Number(isUnattributed(a.stage)) - Number(isUnattributed(b.stage)) ||
            (numberOf(b.observed) ?? -1) - (numberOf(a.observed) ?? -1)
    );
};

/** A delegate's subagent has no cost. */
export const agentRowsOf = (
  rows: readonly ResponseEvidence[],
  pricer: Pricer | undefined,
  overridePricer?: OverridePricer
): AgentRow[] =>
  [
    ...Map.groupBy(
      rows.flatMap((entry) => (entry.ref ? [{ entry, ref: entry.ref }] : [])),
      ({ ref }) => agentKeyOf(ref)
    ).values(),
  ].map((labelled) => {
    const { ref } = defined(labelled[0]);
    const entries = labelled.map(({ entry }) => entry);

    const cost = isDelegateChild(ref.id)
      ? undefined
      : entriesCostOf(entries, pricer, overridePricer);

    return {
      ...ref,
      dispatchRole: groupDispatchRole(entries),
      ...opt("cost", cost),
      costPartial: cost === undefined,
    };
  });
