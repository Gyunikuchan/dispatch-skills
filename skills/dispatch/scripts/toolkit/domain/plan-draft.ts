// Working shapes the plan parser and the graph lint share before a plan is final.
import type { PlanCriterion, PlanTask } from "./types.ts";

export type Criterion = PlanCriterion & {
  satisfies: readonly string[];
  verifyLines: number[];
  testsLine: number | null;
  redCommandLine: number | null;
  integration: string | null;
  mapped: boolean;
  evidenceRaw: string | null;
  evidenceLine: number;
  parallelLine: number;
  redLine: number;
  reviewLine: number;
  critical: boolean;
  valid: boolean;
};

export type DraftTask = Omit<PlanTask, "constraints" | "behaviour"> & {
  constraints: string[];
  behaviour: string[];
  prerequisitesLine: number | null;
  criteriaLine: number | null;
  summaryLine: number;
  overlapLines: number[];
};

export interface AuthoredTaskRow {
  id: string;
  title: string;
  outcome: string;
  prerequisites: string[];
  criteria: string[];
  line: number;
}
