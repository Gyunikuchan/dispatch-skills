// Working shapes the plan parser and the graph lint share before a plan is final; `draft` holds the parser-only fields, so one rest destructure leaves the parsed plan keys.
import type { PlanCriterion, PlanTask } from "./types.ts";

export type Criterion = PlanCriterion & {
  satisfies: readonly string[];
  draft: {
    verifyLines: number[];
    testsLine: number | null;
    integration: string | null;
    mapped: boolean;
    evidenceRaw: string | null;
    evidenceLine: number;
    parallelLine: number;
    reviewLines: number[];
    critical: boolean;
    valid: boolean;
  };
};

export type DraftTask = Omit<PlanTask, "constraints" | "behaviour"> & {
  constraints: string[];
  behaviour: string[];
  draft: {
    prerequisitesLine: number | null;
    criteriaLine: number | null;
    summaryLine: number;
    overlapLines: number[];
  };
};

export interface AuthoredTaskRow {
  id: string;
  title: string;
  outcome: string;
  prerequisites: string[];
  criteria: string[];
  line: number;
}
