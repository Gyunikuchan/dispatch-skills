// Fixed inputs for the brief goldens (`scripts/brief-golden.ts`); the review prompts take theirs from `review-prompt-inputs.ts`.

import { stateRel } from "../../skills/dispatch/scripts/lib/session-paths.ts";

const COMMIT = "a".repeat(40);

const SPEC = [
  "# Fixture mission",
  "",
  "> **Status:** draft",
  "",
  "## Requirements",
  "",
  "### REQ-1 — Fixture behaviour",
  "",
  "The fixture works.",
  "",
].join("\n");

const PLAN = [
  "# Fixture work",
  "",
  "Shared fixture context.",
  "",
  "## Task Map",
  "",
  "| ID | Title | Outcome | Prerequisites | Criteria |",
  "| --- | --- | --- | --- | --- |",
  "| T1 | First | First works | none | SC1 |",
  "| T2 | Second | Second works | T1 | SC2 |",
  "",
  "## Proposed Changes",
  "",
  "### T1 — First",
  "",
  "- Constraints: Preserve the first invariant.",
  "",
  "#### [NEW] src/first.ts",
  "",
  "- Purpose: First implementation detail.",
  "",
  "#### [NEW] tests/first.test.ts",
  "",
  "- Purpose: Prove the first behaviour.",
  "",
  "### T2 — Second",
  "",
  "#### [NEW] src/second.ts",
  "",
  "- Purpose: Private second detail.",
  "",
  "## Success Criteria",
  "",
  "- [SC1] First works",
  "- [SC2] Second works",
  "",
  "<details>",
  "<summary>Verification fields (2)</summary>",
  "",
  "- [SC1]",
  "  - Changes: src/first.ts, tests/first.test.ts",
  "  - Tests: tests/first.test.ts",
  "  - Check: `node first-check`",
  "  - Evidence: check",
  "- [SC2]",
  "  - Changes: src/second.ts",
  "  - Check: `node second-check`",
  "  - Evidence: check",
  "",
  "</details>",
  "",
  "## Agent Details",
  "",
  "<details>",
  "<summary>Worker constraints, automated tests & design traceability</summary>",
  "",
  "### Automated Tests & Seams",
  "",
  "- `node first-check`",
  "- `node second-check`",
  "- `node contract-check`",
  "",
  "</details>",
  "",
].join("\n");

export type IncrementRow = readonly [
  id: string,
  prerequisites: string,
  parallelWith: string,
  conflictsWith: string,
];

/** A design that `parseDesign` accepts; each row sets one increment's prerequisites and `Parallel with` and `Conflicts with` fields. */
export const incrementDesignSource = (rows: readonly IncrementRow[]) =>
  [
    "# Importer design",
    "",
    `> **Parent:** \`mission.spec.md\` · sha256:${"a".repeat(64)}`,
    "> **Decide:** none",
    "> **Risk:** med — touches ingestion",
    `> **Increments:** ${rows.length}`,
    "",
    "## At a Glance",
    "- Stage the importer.",
    "",
    "## Approach",
    "REQ-1 strategy",
    "What.",
    "",
    "## Architecture & Boundaries",
    "How.",
    "",
    "## Alternatives & Decisions",
    "Chosen.",
    "",
    "## Risks, Security & Operations",
    "Risks.",
    "",
    "## Increment Dependency Graph",
    "| ID | Summary | Prerequisites | Paths |",
    "| --- | --- | --- | --- |",
    ...rows.map(
      ([id, prerequisites]) =>
        `| ${id} | Step ${id} | ${prerequisites} | src/${id.toLowerCase()}.ts |`
    ),
    "",
    "## Increment Details",
    ...rows.flatMap(([id, , parallelWith, conflictsWith]) => [
      `### ${id} Step`,
      `- ${id} behaviour is implemented.`,
      "<details>",
      "<summary>Increment contract</summary>",
      "",
      `- Scope: src/${id.toLowerCase()}.ts`,
      "- Non-scope: other modules",
      `- Affected contracts: \`${id} contract\``,
      `- Validation: node --test ${id}`,
      `- Rollback boundary: revert \`${id} contract\``,
      `- Parallel with: ${parallelWith}`,
      `- Conflicts with: ${conflictsWith}`,
      "</details>",
      "",
    ]),
    "## Final Integration",
    "Run everything.",
    "",
    "## Review Findings & Resolutions",
    "*No reviews conducted yet.*",
    "",
  ].join("\n");

export const BRIEF_GOLDEN_INPUTS = {
  host: "claude",
  hostOs: "win32",
  level: "medium",
  task: "T1",
  at: "2026-01-01T00:00:00.000Z",
  commit: COMMIT,
  specFile: "fixture.spec.md",
  planFile: "fixture.plan.md",
  designFile: "fixture.design.md",
  spec: SPEC,
  plan: PLAN,
  design: "# Fixture strategy\n",
  // NOTE: a plan-review round whose only finding is accepted feeds the fix-review-lite brief.
  round: {
    findingId: "R1-F001",
    severity: "SHOULD",
    locus: "§ Plan: Proposed Changes",
    defect: "The first change names no owner for the shared state.",
    proposedFix: "Name the single owner of the shared state.",
    rationale: "The owner closes the gap.",
    input: "# Fixture work\n",
  },
  diff: [
    "--- a/fixture.plan.md",
    "+++ b/fixture.plan.md",
    "@@ -1 +1,2 @@",
    " # Fixture work",
    "+The first module owns the shared state.",
    "",
  ].join("\n"),
  // NOTE: `mapFile` ends in `.context.md`, not `.spec.context.md`, so it is a scope-round map; `preSpecMapFile` is the pre-spec map that only the pack report renders.
  explorer: {
    objective: "Map the fixture area before planning.",
    questions: ["Which module owns the fixture state?", "Who consumes it?"],
    mapFile: "fixture.context.md",
    preSpecMapFile: "fixture.spec.context.md",
  },
  // NOTE: the child orchestrator brief reads a fixture design session: I01 completed with a walkthrough, I02 seeded with one note, and an approval that holds the all-increments opt-in.
  orchestrator: {
    increment: "I02",
    parentModelEffort: "claude-sonnet, high",
    designFile: "fixture-increments.design.md",
    rows: [
      ["I01", "none", "I02", "none"],
      ["I02", "I01", "I01", "none"],
    ] satisfies readonly IncrementRow[],
    walkthroughFile: "docs/i01.walkthrough.md",
    note: "Keep the fixture state pure.",
  },
  verifier: { cycle: "1", focus: "The first module serves the fixture state." },
  delegate: {
    question: "Which module owns the fixture state?",
    context: "The fixture has one module.",
  },
} as const;

/** Ledger rows that open the writer gate: bind, user confirmation, level, open integration, approval, one launched task. */
export const goldenLedgerRecords = (
  hashes: { spec: string; plan: string; design: string },
  review: string,
  repo: string
) => [
  {
    kind: "bind",
    data: {
      spec: BRIEF_GOLDEN_INPUTS.specFile,
      plan: BRIEF_GOLDEN_INPUTS.planFile,
      design: BRIEF_GOLDEN_INPUTS.designFile,
    },
  },
  {
    kind: "confirm",
    by: "user",
    quote: "Approved",
    data: { spec: hashes.spec },
  },
  { kind: "level", data: { level: BRIEF_GOLDEN_INPUTS.level } },
  {
    kind: "integrate",
    by: "tool",
    data: {
      phase: "opened",
      path: stateRel("worktrees", "integration"),
      branch: "integration",
      base: COMMIT,
      dest: { path: repo, branch: "main" },
    },
  },
  { kind: "approval", by: "user", quote: "Approved", data: hashes },
  {
    kind: "writer",
    data: {
      phase: "launched",
      task: BRIEF_GOLDEN_INPUTS.task,
      path: stateRel("worktrees", `${BRIEF_GOLDEN_INPUTS.task}-1`),
      base: {
        commit: COMMIT,
        taskSection: `sha256:${"b".repeat(64)}`,
        seq: 1,
      },
    },
  },
  {
    kind: "ruling",
    data: {
      subject: `review:${review}:${BRIEF_GOLDEN_INPUTS.round.findingId}`,
      ruling: "accepted",
      rationale: BRIEF_GOLDEN_INPUTS.round.rationale,
      fix: "proposed",
    },
  },
];

/** Folder of a fixture increment session, relative to the repository. */
export const goldenIncrementFolder = (id: string) =>
  `.scratch/dispatch-skills/20260101T0002Z-${id.toLowerCase()}`;

interface CompletedData {
  commit?: string;
  walkthrough?: string;
}

const goldenIncrement = (
  id: string,
  phase: string,
  data: CompletedData = {}
) => ({
  kind: "increment",
  key: `increment:${id}:${phase}:1`,
  by: phase === "seeded" ? "tool" : "orchestrator",
  data: {
    phase,
    increment: id,
    sessionDir: goldenIncrementFolder(id),
    ...data,
  },
});

/** Ledger rows of the fixture design session: a current approval with the all-increments opt-in, I01 completed, I02 seeded and one I02 note. */
export const goldenDesignRecords = (hashes: {
  spec: string;
  design: string;
}) => {
  const { designFile, walkthroughFile, note } =
    BRIEF_GOLDEN_INPUTS.orchestrator;

  return [
    {
      kind: "bind",
      by: "tool",
      data: { spec: BRIEF_GOLDEN_INPUTS.specFile, design: designFile },
    },
    { kind: "level", data: { level: BRIEF_GOLDEN_INPUTS.level } },
    {
      kind: "confirm",
      by: "user",
      quote: "Approved",
      data: { spec: hashes.spec },
    },
    {
      kind: "approval",
      by: "user",
      quote: "Approved",
      data: { ...hashes, allIncrements: true },
    },
    goldenIncrement("I01", "seeded"),
    goldenIncrement("I01", "completed", {
      commit: COMMIT,
      walkthrough: walkthroughFile,
    }),
    goldenIncrement("I02", "seeded"),
    { kind: "note", key: "increment:I02:decision", data: { text: note } },
  ];
};
