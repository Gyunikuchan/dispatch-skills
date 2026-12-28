import assert from "node:assert/strict";

import { COMPONENTS } from "../../skills/dispatch/scripts/toolkit/domain/components.ts";
import type {
  InvocationFacts,
  RunFacts,
} from "../../skills/dispatch/scripts/toolkit/domain/diagnostics-facts.ts";
import { heuristics } from "../../skills/dispatch/scripts/toolkit/domain/diagnostics-heuristics.ts";
import type { Finding } from "../../skills/dispatch/scripts/toolkit/domain/report-findings.ts";
import type { Category } from "../../skills/dispatch/scripts/toolkit/domain/retro-notes.ts";

export const EMPTY_RUN: RunFacts = {
  phases: [],
  invocations: [],
  reviews: [],
  provenance: [],
  collection: {
    completed: 0,
    partial: 0,
    corrupt: 0,
    unreadable: 0,
    incomplete: 0,
    storageFailed: 0,
  },
  retroState: "missing",
  relaunches: 0,
  os: "linux",
  outcome: "complete",
};

export const invocation = (
  overrides: Partial<InvocationFacts> = {}
): InvocationFacts => ({
  phase: "review",
  platform: "codex",
  model: "gpt-6-sol",
  effort: "medium",
  mode: "cli",
  surface: "cli",
  launched: true,
  durationMs: 60_000,
  outcome: "ok",
  usage: { input: 1000, cacheRead: 2000, cacheWrite: 300, output: 40 },
  ...overrides,
});

export const bare = (overrides: Partial<InvocationFacts> = {}) => {
  const { usage: _usage, ...rest } = invocation(overrides);

  return rest;
};

type ReviewRow = RunFacts["reviews"][number];

/** One review round; a count that the test omits is 0, and each ruled finding was raised as SHOULD. */
export const reviewRow = (
  row: Pick<ReviewRow, "phase" | "round" | "accepted" | "rejected"> &
    Partial<ReviewRow>
): ReviewRow => ({
  duplicate: 0,
  deferred: 0,
  open: 0,
  raised: { MUST: 0, SHOULD: row.accepted + row.rejected, CONSIDER: 0 },
  ...row,
});

export const capTiming = (review: string, cap: number) => [
  { review, round: 1, cap, slots: [] },
];

/** The facts of one complete review run on Windows. */
export const facts = (overrides: Partial<RunFacts> = {}): RunFacts => ({
  ...EMPTY_RUN,
  provenance: [{ version: "0.7.1", build: "ab".repeat(32) }],
  os: "windows",
  hosts: ["claude"],
  retroState: overrides.observations === undefined ? "missing" : "collected",
  verb: "review",
  level: "medium",
  outcome: "complete",
  phases: [
    {
      key: "review",
      name: "code review",
      outcome: "complete",
      wallMs: 3_723_000,
    },
  ],
  invocations: [invocation()],
  ...overrides,
});

export const unpricedFindings = (run: RunFacts) =>
  heuristics(run, 1, undefined, {
    total: { priced: false, reasons: new Set() },
    groups: [],
    agents: [],
    nameOf: (id) => id,
  });

export const only = (findings: readonly Finding[], source: string) =>
  findings.filter((f) => f.source === source);

export const assertStructure = (
  found: Finding | undefined,
  category: Category
) => {
  assert.ok(found, "finding expected");
  assert.equal(found.category, category);
  assert.ok(
    COMPONENTS.has(found.component),
    `dispatch component: ${found.component}`
  );

  for (const field of [found.evidence, found.impact, found.proposedFix]) {
    assert.ok(field.trim().length > 0);
  }

  return found;
};
