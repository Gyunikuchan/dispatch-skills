// Fixed inputs for the brief goldens (`scripts/brief-golden.ts`); the review prompts take theirs from `review-prompt-inputs.ts`.

const COMMIT = "a".repeat(40);

const SPEC = [
  "# Fixture mission",
  "",
  "## Requirements",
  "",
  "### REQ-1 — Fixture behaviour",
  "",
  "The fixture works.",
  "",
].join("\n");

// NOTE: the first criterion carries `Evidence: red` with a `{files}` RED command, so the writer golden shows the RED capture section.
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
  "  - Changes: src/first.ts, tests/first.test.ts",
  "  - Tests: tests/first.test.ts",
  "  - Check: `node first-check`",
  "  - RED: `node first-red {files}`",
  "  - Evidence: red",
  "- [SC2] Second works",
  "  - Changes: src/second.ts",
  "  - Check: `node second-check`",
  "  - Evidence: check",
  "",
  "## Verification Plan",
  "",
  "### Automated Tests",
  "",
  "- `node first-check`",
  "- `node second-check`",
  "- `node contract-check`",
  "",
].join("\n");

export const BRIEF_GOLDEN_INPUTS = {
  host: "claude",
  osPlatform: "win32",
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
  // NOTE: the map file ends in `.context.md`, not `.spec.context.md`, so the map is a scope-round map.
  explorer: {
    objective: "Map the fixture area before planning.",
    questions: ["Which module owns the fixture state?", "Who consumes it?"],
    mapFile: "fixture.context.md",
  },
  orchestrator: {
    controllerPaths: "`skills/dispatch` (fixed controller paths)",
    designSession: "`docs/design-session` with `design.md`",
    specPath: "`docs/design-session/spec.md`",
    incrementSession: "`docs/increment-session` (increment `one`)",
    level: "medium",
    parentModelEffort: "claude-sonnet, high",
    priorWalkthroughs: "none",
    launchAuthority: "native subagents, inherited from the parent",
    incrementFacts: [
      "Plan pinned at governed hash sha256:abc",
      "Scope: brief actions",
    ],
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
      path: ".state/worktrees/integration",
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
      path: `.state/worktrees/${BRIEF_GOLDEN_INPUTS.task}-1`,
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
