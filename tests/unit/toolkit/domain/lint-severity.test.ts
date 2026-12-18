import assert from "node:assert/strict";
import { test } from "node:test";

import { lintCitations } from "../../../../skills/dispatch/scripts/toolkit/domain/citations.ts";
import { lintContextMap } from "../../../../skills/dispatch/scripts/toolkit/domain/context.ts";
import type { ContextPathStatus } from "../../../../skills/dispatch/scripts/toolkit/domain/context.ts";
import {
  parseDesign,
  validateApproachRequirements,
} from "../../../../skills/dispatch/scripts/toolkit/domain/design.ts";
import {
  lint,
  validateSpecTraceability,
} from "../../../../skills/dispatch/scripts/toolkit/domain/plan.ts";
import { parseSpec } from "../../../../skills/dispatch/scripts/toolkit/domain/spec.ts";
import type { ParsedPlan } from "../../../../skills/dispatch/scripts/toolkit/domain/types.ts";

type Severity = "defect" | "warning";

interface Finding {
  code: string;
  severity: string;
}

interface Parsed {
  defects?: readonly Finding[] | undefined;
  warnings: readonly Finding[];
}

const findings = (result: Parsed) => [
  ...(result.defects ?? []),
  ...result.warnings,
];

/** Every finding with `code` carries `severity`, and at least one exists. */
const assertSeverity = (
  label: string,
  found: readonly Finding[],
  code: string,
  severity: Severity
) => {
  const matched = found.filter((item) => item.code === code);

  assert.ok(
    matched.length > 0,
    `${label}: no ${code} in ${JSON.stringify(found)}`
  );
  assert.deepEqual(
    [...new Set(matched.map((item) => item.severity))],
    [severity],
    `${label}: ${code}`
  );
};

// SECTION: Plan

type PlanCode = Parameters<typeof lint>[0];

const PLAN_SEVERITIES: Readonly<Record<PlanCode, Severity>> = {
  "ambiguous-command": "warning",
  "automated-command": "defect",
  "automated-test-duplicates-check": "warning",
  "automated-tests": "defect",
  "automated-tests-owner": "defect",
  "automated-tests-unavailable": "warning",
  "change-heading": "defect",
  "change-path-excluded": "warning",
  "criterion-change-path": "defect",
  "criterion-check": "defect",
  "criterion-check-tests": "warning",
  "criterion-critical-review": "warning",
  "criterion-evidence": "defect",
  "criterion-format": "defect",
  "criterion-id": "defect",
  "criterion-mapping": "defect",
  "criterion-review": "warning",
  "criterion-task-changes": "defect",
  "criterion-tests-path": "warning",
  cycle: "warning",
  "design-traceability": "defect",
  "duplicate-change-path": "defect",
  "duplicate-id": "defect",
  "generated-command": "warning",
  "generated-inputs": "warning",
  "glance-restates-task-map": "warning",
  "governing-missing": "defect",
  "invalid-change-path": "defect",
  "missing-prerequisite": "warning",
  "missing-satisfies": "warning",
  "missing-seams": "warning",
  "missing-section": "warning",
  "missing-success-criteria": "defect",
  "missing-summary-box": "warning",
  "outside-increment": "warning",
  overlap: "warning",
  placeholder: "warning",
  "plan-id-in-test-name": "warning",
  "proposed-changes": "defect",
  "scoped-requirement-missing": "defect",
  "section-order": "warning",
  "success-criteria": "defect",
  "summary-label": "warning",
  "task-behaviour": "warning",
  "task-criteria": "defect",
  "task-heading": "defect",
  "task-map": "defect",
  "task-map-title": "warning",
  "task-overlap": "warning",
  "task-ownership": "defect",
  "task-summary": "warning",
  "unknown-change-marker": "defect",
  "unfolded-section": "warning",
  "unknown-requirement": "warning",
  "unsatisfied-requirement": "warning",
  "verification-plan": "defect",
};

const isPlanCode = (code: string): code is PlanCode =>
  Object.hasOwn(PLAN_SEVERITIES, code);

test("plan lint codes keep their severity", () => {
  for (const [code, severity] of Object.entries(PLAN_SEVERITIES)) {
    assert.ok(isPlanCode(code), code);
    assert.equal(lint(code, null, "").severity, severity, code);
  }
});

// SECTION: Design

const detail = (id: string) => `### ${id}
- ${id} behaviour is implemented.
<details>
<summary>Increment contract</summary>

- Scope: src/${id}.ts
- Non-scope: other modules
- Affected contracts: \`${id} contract\`
- Validation: node --test ${id}
- Rollback boundary: revert \`${id} contract\`
- Parallel with: none
- Conflicts with: none
</details>
`;

const DESIGN = `# Importer design

> **Parent:** \`governing.spec.md\` · sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
> **Decide:** none
> **Risk:** med — touches ingestion
> **Increments:** 2

## At a Glance
- Stage the importer.

## Approach
- REQ-1 → parse then load in \`I01\`–\`I02\`

## Architecture & Boundaries
How.

## Alternatives & Decisions
Chosen.

## Risks, Security & Operations
Risks.

## Increment Dependency Graph
| ID | Summary | Prerequisites | Paths |
| --- | --- | --- | --- |
| I01 | Parser | none | src/parse.ts |
| I02 | Loader | I01 | src/load.ts |

## Increment Details
${detail("I01")}
${detail("I02")}
## Final Integration
Run everything.
`;

const ROW_2 = "| I02 | Loader | I01 | src/load.ts |";

const DESIGN_CASES: readonly [string, string, Severity][] = [
  [
    "missing-section",
    DESIGN.replace("## Final Integration\nRun everything.\n", ""),
    "defect",
  ],
  [
    "section-order",
    DESIGN.replace("## Risks, Security & Operations\nRisks.\n", "")
      .replace(
        "## Final Integration",
        "## Risks, Security & Operations\nRisks.\n\n## Final Integration"
      )
      .replace(
        "## Approach",
        "## Risks, Security & Operations\nRisks.\n\n## Approach"
      ),
    "warning",
  ],
  [
    "missing-requirement-ref",
    DESIGN.replace("- REQ-1 → parse", "- parse"),
    "defect",
  ],
  ["missing-increment-details", DESIGN.replace(detail("I02"), ""), "defect"],
  [
    "increment-behaviour",
    DESIGN.replace("- I01 behaviour is implemented.\n", ""),
    "warning",
  ],
  [
    "parallel-contract",
    DESIGN.replace("- Parallel with: none", "- Parallel with: I02"),
    "defect",
  ],
  [
    "missing-boundary-tokens",
    DESIGN.replace("revert `I01 contract`", "revert I01"),
    "defect",
  ],
  [
    "missing-increment-field",
    DESIGN.replace("- Validation: node --test I01\n", ""),
    "defect",
  ],
  [
    "unfolded-section",
    DESIGN.replace(
      detail("I01"),
      detail("I01")
        .replace(/<details>\n<summary>.*<\/summary>\n\n/u, "")
        .replace("</details>\n", "")
    ),
    "warning",
  ],
  ["missing-summary-box", DESIGN.replaceAll(/^> .*\n/gmu, ""), "defect"],
  ["summary-label", DESIGN.replace("> **Decide:** none\n", ""), "defect"],
  [
    "graph-header",
    DESIGN.replace(
      "| ID | Summary | Prerequisites | Paths |",
      "| ID | Prerequisites | Summary | Paths |"
    ),
    "defect",
  ],
  ["duplicate-id", DESIGN.replace(ROW_2, `${ROW_2}\n${ROW_2}`), "defect"],
  ["missing-increments", DESIGN.replaceAll(/^\| I0.*\n/gmu, ""), "defect"],
  [
    "invalid-id-sequence",
    DESIGN.replace(ROW_2, "| I03 | Loader | I01 | src/load.ts |"),
    "defect",
  ],
  [
    "missing-prerequisite",
    DESIGN.replace(ROW_2, "| I02 | Loader | I09 | src/load.ts |"),
    "defect",
  ],
  [
    "cycle",
    DESIGN.replace("| I01 | Parser | none |", "| I01 | Parser | I02 |"),
    "defect",
  ],
];

test("design lint codes keep their severity", () => {
  assert.ok(parseDesign(DESIGN).ok, JSON.stringify(parseDesign(DESIGN)));

  for (const [code, source, severity] of DESIGN_CASES) {
    assertSeverity("design", findings(parseDesign(source)), code, severity);
  }
});

// SECTION: Spec

const SPEC_PARTS = {
  "At a Glance": "- Specs explain the work.",
  "Intent & Problem": "Why.",
  Background: "Facts.",
  Requirements: "### REQ-1 — Lint specs\n- Acceptance: lint runs.\n",
  "Non-goals": "- none",
  "Open Questions": "- none",
  Decisions: "### DEC-1 — Format (user)\n- Choice: hybrid\n",
  Constraints: "- portable",
  "Discussion Record": "- agreed",
};

const spec = (parts: Partial<Record<string, string | null>> = {}) => {
  const bodies = { ...SPEC_PARTS, ...parts };

  return `# Spec\n\n> **Status:** draft\n\n${Object.entries(bodies)
    .flatMap(([heading, body]) =>
      body === null || body === undefined ? [] : [`## ${heading}\n${body}\n`]
    )
    .join("\n")}`;
};

const SPEC_CASES: readonly [string, string, string, Severity][] = [
  [
    "missing Requirements",
    "missing-section",
    spec({ Requirements: null }),
    "defect",
  ],
  [
    "missing Constraints",
    "missing-section",
    spec({ Constraints: null }),
    "warning",
  ],
  [
    "missing Decisions beside a DEC",
    "missing-section",
    spec({ Decisions: null, Constraints: "- portable\n\n### DEC-1 — Format" }),
    "warning",
  ],
  [
    "order",
    "section-order",
    spec()
      .replace("## Background\nFacts.\n", "")
      .replace("## Constraints", "## Background\nFacts.\n\n## Constraints"),
    "warning",
  ],
  [
    "REQ malformed",
    "malformed-id",
    spec({
      Requirements: "### REQ-1 — Lint\n- Acceptance: a.\n\n### Lint more\n",
    }),
    "defect",
  ],
  [
    "DEC malformed",
    "malformed-id",
    spec({ Decisions: "### DEC-1 — Format\n\n### Other\n" }),
    "warning",
  ],
  [
    "REQ colliding",
    "colliding-id",
    spec({
      Requirements: "### REQ-1 — Lint\n- Acceptance: a.\n\n### T1 — task\n",
    }),
    "defect",
  ],
  [
    "DEC colliding",
    "colliding-id",
    spec({ Decisions: "### DEC-1 — Format\n\n### SC1 — criterion\n" }),
    "warning",
  ],
  [
    "REQ sequence",
    "id-sequence",
    spec({ Requirements: "### REQ-2 — Lint\n- Acceptance: a.\n" }),
    "defect",
  ],
  [
    "DEC sequence",
    "id-sequence",
    spec({ Decisions: "### DEC-2 — Format\n" }),
    "warning",
  ],
  [
    "duplicate Requirements",
    "duplicate-section",
    `${spec()}\n## Requirements\n### REQ-2 — More\n- Acceptance: b.\n`,
    "warning",
  ],
  [
    "no REQ",
    "missing-requirement",
    spec({ Requirements: "Nothing yet." }),
    "defect",
  ],
  [
    "no Status line",
    "missing-status",
    spec().replace("> **Status:** draft\n\n", ""),
    "defect",
  ],
  [
    "no acceptance",
    "missing-acceptance",
    spec({ Requirements: "### REQ-1 — Lint specs\n- Note: none.\n" }),
    "warning",
  ],
  ["unfolded Constraints", "unfolded-section", spec(), "warning"],
];

test("spec lint codes keep their severity per section", () => {
  assert.ok(parseSpec(spec()).ok);

  for (const [label, code, source, severity] of SPEC_CASES) {
    assertSeverity(
      `spec ${label}`,
      findings(parseSpec(source)),
      code,
      severity
    );
  }
});

// SECTION: Traceability, citations and context maps

test("traceability codes keep their emitter severity before lint blocks them", () => {
  const plan: ParsedPlan = {
    title: null,
    box: {},
    glance: null,
    keyDecisions: [],
    criteria: [
      {
        id: "SC1",
        title: "Criterion 1",
        line: 3,
        satisfies: ["REQ-9"],
        changes: [],
        tests: [],
        verify: [],
        evidence: null,
        review: null,
        reviews: [],
        enforcementInfeasibility: null,
      },
    ],
    tasks: [],
    changes: [],
    verification: { automated: [], automatedLines: [], none: null, manual: [] },
    seams: [],
    warnings: [],
    traceability: null,
    governedText: "",
    planIds: [],
    sharedContext: "",
  };

  const planFindings = validateSpecTraceability(plan, ["REQ-1"]);

  assertSeverity("plan", planFindings, "unknown-requirement", "warning");
  assertSeverity("plan", planFindings, "unsatisfied-requirement", "warning");

  const parsed = parseDesign(DESIGN);

  assert.ok(parsed.ok);

  const design = validateApproachRequirements(
    { ...parsed.design, approachRequirements: ["REQ-9"] },
    ["REQ-1"]
  );

  assertSeverity("design", design, "unknown-requirement", "defect");
  assertSeverity("design", design, "unsatisfied-requirement", "defect");
});

test("citation and context-map codes keep their severity", () => {
  assertSeverity(
    "citation",
    lintCitations("# Plan\n\nSee `src/gone.ts:3`.\n", () => null),
    "broken-citation",
    "defect"
  );

  const files = new Map([["src/a.ts", "one\ntwo\n"]]);
  const read = (ref: string) => files.get(ref) ?? null;

  const MAP = [
    "# Context map: a",
    "",
    "> **Commit:** abcdef0",
    "",
    "## Map",
    "- A — `src/a.ts:1`",
    "",
    "## Flows",
    "- f: `src/a.ts:1`",
    "",
    "## Invariants",
    '- A holds — `src/a.ts:1` — "one"',
    "",
    "## Coverage",
    "- entry: `src/a.ts:1`",
    "",
    "## Precedent",
    "- helper: `src/a.ts`",
    "",
    "## Surprises",
    "- none — `src/a.ts:2`",
    "",
    "## Not covered",
    "- nothing",
    "",
  ].join("\n");

  const context = (source: string, status: ContextPathStatus = "committed") => {
    const result = lintContextMap(source, {
      readRepoFile: read,
      pathStatus: new Map([["src/a.ts", status]]),
    });

    return [...result.defects, ...result.warnings];
  };

  assert.deepEqual(context(MAP), []);

  const cases: readonly [string, string, Severity][] = [
    ["context-commit", MAP.replace("abcdef0", "zz"), "defect"],
    [
      "context-ref-unsafe",
      MAP.replace("- A — `src/a.ts:1`", "- A — `../a.ts:1`"),
      "defect",
    ],
    [
      "context-ref-missing",
      MAP.replace("- A — `src/a.ts:1`", "- A — `src/b.ts:1`"),
      "defect",
    ],
    [
      "context-ref-range",
      MAP.replace("- A — `src/a.ts:1`", "- A — `src/a.ts:9`"),
      "defect",
    ],
    ["context-quote-mismatch", MAP.replace('"one"', '"two"'), "defect"],
    ["context-quote-missing", MAP.replace(' — "one"', ""), "warning"],
    [
      "context-missing-section",
      MAP.replace("## Flows\n- f: `src/a.ts:1`\n", ""),
      "warning",
    ],
    [
      "context-missing-ref",
      MAP.replace("- f: `src/a.ts:1`", "- f: nothing"),
      "warning",
    ],
    ["context-size-warning", `${MAP}${"x".repeat(16_385)}`, "warning"],
    ["context-size", `${MAP}${"x".repeat(32_769)}`, "defect"],
  ];

  for (const [code, source, severity] of cases) {
    assertSeverity("context", context(source), code, severity);
  }

  assertSeverity(
    "context",
    context(MAP, "uncommitted"),
    "context-uncommitted",
    "defect"
  );
});
