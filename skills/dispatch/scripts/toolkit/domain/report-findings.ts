import { bySeverity } from "./diagnostics-heuristics.ts";
import type {
  Category,
  Finding,
  FindingSources,
  FindingValues,
  RetroObservation,
  Stake,
} from "./diagnostics-types.ts";
import { addOmitted, midOf, sumCostValues } from "./report-values.ts";
import { sum } from "./usage-math.ts";

/** Attempt rows print only in the appendix and agent rows only in the agent table, so a report that drops one counts its cited rows as omitted. */
export const printedSourcesOf = (
  sources: FindingSources,
  appendixPrinted: boolean,
  agentsPrinted = true
): FindingSources => {
  if (sources.state === "notRecorded") {
    return sources;
  }

  const agents = agentsPrinted ? (sources.agents ?? []) : [];

  const dropped =
    (appendixPrinted ? 0 : sources.attempts.length) +
    (sources.agents?.length ?? 0) -
    agents.length;

  return dropped === 0
    ? sources
    : {
        ...sources,
        attempts: appendixPrinted ? sources.attempts : [],
        ...(sources.agents !== undefined && { agents }),
        omitted: addOmitted(sources.omitted, dropped),
      };
};

export const findingValuesOf = (f: Finding): FindingValues => ({
  ...f,
  code: f.source === "retro" ? (f.id ?? f.source) : f.source,
});

export const groundingPhaseOf = (o: RetroObservation) =>
  o.id.startsWith("grounding-") ? o.id.slice("grounding-".length) : undefined;

/** One printed finding: the causes that share a heuristic and component, and their summed stake. */
export interface PrintedFinding {
  category: Category;
  stake: Stake;
  causes: [Finding, ...Finding[]];
}

/** The summed costs of the causes, else their summed times. */
const stakeSumOf = (causes: readonly Finding[]): Stake => {
  const cost = sumCostValues(
    causes.flatMap((f) => ("low" in f.stake ? [f.stake] : []))
  );

  if ("low" in cost) {
    return cost;
  }

  const ms = sum(causes.map((f) => ("ms" in f.stake ? f.stake.ms : undefined)));

  return ms === undefined ? { state: "unavailable" } : { ms };
};

// Costs rank above times, and times above findings with neither.
const stakeRankOf = (stake: Stake): [number, number] => {
  if ("low" in stake) {
    return [2, midOf(stake)];
  }

  return "ms" in stake ? [1, stake.ms] : [0, 0];
};

const byStake = (a: { stake: Stake }, b: { stake: Stake }) => {
  const [kindA, sizeA] = stakeRankOf(a.stake);
  const [kindB, sizeB] = stakeRankOf(b.stake);

  return kindB - kindA || sizeB - sizeA;
};

const isNote = ({ causes }: PrintedFinding) => causes[0].source === "retro";

/** Merges the causes of one heuristic and component, the largest stake first and a retro finding standing alone. Retro notes rank first, by category; the other findings follow by stake, then category; equal ones keep the order raised. */
export const printedFindingsOf = (
  raised: readonly Finding[]
): PrintedFinding[] => {
  const groups = new Map<string, PrintedFinding["causes"]>();

  for (const [index, f] of raised.toSorted(byStake).entries()) {
    const key =
      f.source === "retro" ? String(index) : `${f.source}\0${f.component}`;

    const causes = groups.get(key);

    if (causes) {
      causes.push(f);
    } else {
      groups.set(key, [f]);
    }
  }

  return bySeverity(
    [...groups.values()].map((causes) => ({
      category: causes[0].category,
      stake: stakeSumOf(causes),
      causes,
    }))
  )
    .toSorted(byStake)
    .toSorted((a, b) => Number(isNote(b)) - Number(isNote(a)));
};
