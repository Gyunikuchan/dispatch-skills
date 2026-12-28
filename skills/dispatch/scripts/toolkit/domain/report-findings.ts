import { midOf, sumCostValues } from "./report-values.ts";
import type { CostValue } from "./report-values.ts";
import { CATEGORIES } from "./retro-notes.ts";
import type { Category } from "./retro-notes.ts";
import { sum } from "./usage-math.ts";

/** The record a heuristic reads with no report row. */
export type RecordKind = "toolkit refusals" | "writer launches" | "host usage";

interface SourceRef {
  run: number;
  id: string;
}

/** `notRecorded` is a retro finding. */
export type FindingSources =
  | { state: "notRecorded" }
  | {
      state: "listed";
      reviews: SourceRef[];
      attempts: SourceRef[];
      agents?: SourceRef[];
      recordKind?: RecordKind;
    };

export type Stake = CostValue | { ms: number };

/** `source` is a heuristic id (`H1`…) or `retro`. */
export interface Finding {
  source: string;
  run?: number;
  id?: string;
  category: Category;
  component: string;
  rule?: string;
  stake: Stake;
  evidence: string;
  impact: string;
  proposedFix: string;
  sources: FindingSources;
}

export const findingValuesOf = (f: Finding) => ({
  ...f,
  /** The heuristic id, or the id of the retro note. */
  code: f.source === "retro" ? (f.id ?? f.source) : f.source,
});

export interface PrintedFinding {
  category: Category;
  stake: Stake;
  causes: [Finding, ...Finding[]];
}

const RANK = Object.keys(CATEGORIES);

const bySeverity = (a: PrintedFinding, b: PrintedFinding) =>
  RANK.indexOf(a.category) - RANK.indexOf(b.category);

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

  return [...groups.values()]
    .map((causes) => ({
      category: causes[0].category,
      stake: stakeSumOf(causes),
      causes,
    }))
    .toSorted(bySeverity)
    .toSorted(byStake)
    .toSorted((a, b) => Number(isNote(b)) - Number(isNote(a)));
};
