import assert from "node:assert/strict";
import { test } from "node:test";

import {
  incrementRequirements,
  parseDesign,
  parseIncrementGraph,
  validateApproachRequirements,
  validateIncrementRequirements,
} from "../../../../skills/dispatch/scripts/toolkit/domain/design.ts";
import { governedText } from "../../../../skills/dispatch/scripts/toolkit/domain/document-lint.ts";
import { structuralLines } from "../../../../skills/dispatch/scripts/toolkit/domain/markdown-structure.ts";
import {
  validateSpecTraceability,
  validateDesignTraceability,
} from "../../../../skills/dispatch/scripts/toolkit/domain/plan.ts";
import type {
  LintDefect,
  ParsedPlan,
} from "../../../../skills/dispatch/scripts/toolkit/domain/types.ts";
import { defined } from "../../../helpers/guards.ts";

const hasDefects = (
  result: ReturnType<typeof parseDesign>
): result is ReturnType<typeof parseDesign> & { defects: LintDefect[] } =>
  "defects" in result;

const detail = (
  id: string,
  joins = "none",
  conflicts = "none"
) => `### ${id} Step
- ${id} behaviour is implemented.
<details>
<summary>Increment contract</summary>

- Scope: src/${id}.ts
- Non-scope: other modules
- Affected contracts: \`${id} contract\`
- Validation: node --test ${id}
- Rollback boundary: revert \`${id} contract\`
- Parallel with: ${joins}
- Conflicts with: ${conflicts}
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
REQ-1 strategy
What.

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
| I02 | Loader | I01 | src/load.ts, src/db.ts |

## Increment Details
${detail("I01")}
${detail("I02")}
## Final Integration
Run everything.

## Review Findings & Resolutions
*No reviews conducted yet.*
`;

const codes = (source: string) => {
  const result = parseDesign(source);

  const defects = !result.ok && hasDefects(result) ? result.defects : [];

  return [...defects, ...("warnings" in result ? result.warnings : [])].map(
    (item) => item.code
  );
};

const designResult = parseDesign(DESIGN);

assert.ok(designResult.ok);

const { design } = designResult;

test("design increments parse behaviour bullets and warn on missing or file-count-only behaviour", () => {
  const source = DESIGN.replace(
    "<summary>Increment contract</summary>",
    "<summary>Hidden increment details</summary>"
  );

  const result = parseDesign(source);
  assert.ok(result.ok, JSON.stringify(result));
  assert.deepEqual(
    result.design.increments.map((row) => row.behaviour),
    [["I01 behaviour is implemented."], ["I02 behaviour is implemented."]]
  );
  assert.ok(
    !result.warnings.some((item) => item.code === "increment-behaviour")
  );

  const sources = [
    DESIGN.replace("- I01 behaviour is implemented.\n", ""),
    DESIGN.replace("- I01 behaviour is implemented.", "- 2 modified files."),
  ];

  for (const missing of sources) {
    const warned = parseDesign(missing);
    assert.ok(warned.ok, JSON.stringify(warned));
    assert.ok(
      warned.warnings.some((item) => item.code === "increment-behaviour"),
      JSON.stringify(warned.warnings)
    );
  }

  const accepted = parseDesign(
    DESIGN.replace(
      "- I01 behaviour is implemented.",
      "- 2 files are compared by content before delivery."
    )
  );

  assert.ok(accepted.ok);
  assert.deepEqual(accepted.design.increments[0]?.behaviour, [
    "2 files are compared by content before delivery.",
  ]);
  assert.ok(
    !accepted.warnings.some((item) => item.code === "increment-behaviour")
  );
});

test("design notices warn without blocking while structural findings block", () => {
  // Optional grounding leads parse.
  assert.deepEqual(designResult.warnings, []);
  assert.equal(design.details["I01"]?.["Grounding leads"], undefined);
  const lead = "Can the importer reuse the existing CSV reader?";

  const withLead = DESIGN.replace(
    "</details>",
    `- Grounding leads: ${lead}\n</details>`
  );

  const result = parseDesign(withLead);
  assert.ok(result.ok, JSON.stringify(result));
  assert.deepEqual(result.warnings, []);
  assert.equal(result.design.details["I01"]?.["Grounding leads"], lead);
  assert.deepEqual(codes(withLead.replace(lead, "n/a")), []);

  // Summary-box and Approach findings block.
  const presented = parseDesign(
    DESIGN.replace("> **Increments:** 2", "> **Increments:** 3").replace(
      "REQ-1 strategy",
      "Importer strategy"
    )
  );

  assert.equal(presented.ok, false, JSON.stringify(presented));
  assert.ok(hasDefects(presented));

  assert.deepEqual(
    presented.defects.map((item) => [item.code, item.severity]),
    [
      ["missing-requirement-ref", "defect"],
      ["summary-label", "defect"],
    ]
  );

  // At a Glance is required: its absence blocks while order warns.
  const glance = "## At a Glance\n- Stage the importer.\n\n";
  const missing = parseDesign(DESIGN.replace(glance, ""));
  assert.equal(missing.ok, false);
  assert.ok(hasDefects(missing));
  assert.ok(
    missing.defects.some(
      (item) =>
        item.code === "missing-section" &&
        item.message.includes("## At a Glance") &&
        item.severity === "defect"
    )
  );

  const moved = parseDesign(
    DESIGN.replace(glance, "").replace(
      "## Alternatives & Decisions",
      `${glance}## Alternatives & Decisions`
    )
  );

  assert.ok(moved.ok);
  assert.ok(
    moved.warnings.some(
      (item) => item.code === "section-order" && item.severity === "warning"
    )
  );

  // A long paragraph is no finding.
  const long = parseDesign(
    DESIGN.replace("What.", `\n${new Array(61).fill("word").join(" ")}`)
  );

  assert.ok(long.ok);
  assert.deepEqual(long.warnings, []);
  assert.deepEqual(long.design.increments, design.increments);
  assert.ok(long.design.governedText.includes(glance.trim()));
  assert.ok(
    !long.design.governedText.includes("## Review Findings & Resolutions")
  );
});

test("design: parses graph and details", () => {
  const result = parseDesign(DESIGN);
  assert.ok(result.ok, JSON.stringify(result));
  // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
  const { design } = result;
  assert.deepEqual(
    design.increments.map((row) => [row.id, row.prerequisites]),
    [
      ["I01", []],
      ["I02", ["I01"]],
    ]
  );
  assert.deepEqual(design.increments[1]?.paths, ["src/load.ts", "src/db.ts"]);
  assert.equal(design.details["I02"]?.["Scope"], "src/I02.ts");

  const quoted = parseDesign(
    DESIGN.replace("| src/parse.ts |", "| `src/parse.ts`, `src/util/` |")
  );

  assert.ok(quoted.ok);
  assert.deepEqual(defined(quoted.design.increments[0]).paths, [
    "src/parse.ts",
    "src/util/",
  ]);
});

test("design: graph cycles are rejected", () => {
  assert.ok(
    codes(
      DESIGN.replace("| I01 | Parser | none |", "| I01 | Parser | I02 |")
    ).includes("cycle")
  );
  assert.ok(
    codes(
      DESIGN.replace("| I02 | Loader | I01 |", "| I02 | Loader | I07 |")
    ).includes("missing-prerequisite")
  );
  assert.ok(
    codes(
      DESIGN.replace("> **Increments:** 2", "> **Increments:** 3")
    ).includes("summary-label")
  );
  assert.ok(
    codes(
      DESIGN.replace("- Rollback boundary: revert `I02 contract`\n", "")
    ).includes("missing-increment-field")
  );
  assert.ok(
    codes(DESIGN.replace("## Final Integration\n", "## Finale\n")).includes(
      "missing-section"
    )
  );
});

test("design: a leftover status section parses as an unknown section and stays governed", () => {
  const withStatus = DESIGN.replace(
    "## Approach",
    [
      "## Execution Status",
      "| ID | State | Next Action |",
      "| --- | --- | --- |",
      "| I02 | pending | again |",
      "",
      "Next Action: implement:I02",
      "",
      "## Approach",
    ].join("\n")
  );

  const result = parseDesign(withStatus);
  assert.ok(result.ok, JSON.stringify(result));
  assert.ok(!("executionStatus" in result.design));
  assert.deepEqual(result.warnings, []);
  assert.ok(result.design.governedText.includes("| I02 | pending | again |"));
  assert.ok(governedText(withStatus).includes("Next Action: implement:I02"));
});

test("design: governed text excludes the resolution section", () => {
  const governed = governedText(DESIGN);
  assert.ok(!governed.includes("## Review Findings & Resolutions"));
  assert.ok(governed.includes("## Final Integration"));
});

test("design-section-order: old order fails and new order passes", () => {
  const architecture = DESIGN.slice(
    DESIGN.indexOf("## Architecture & Boundaries"),
    DESIGN.indexOf("## Alternatives & Decisions")
  );

  const oldOrder = DESIGN.replace(architecture, "").replace(
    "## Increment Dependency Graph",
    `${architecture}## Increment Dependency Graph`
  );

  const result = parseDesign(oldOrder);

  const defects = result.warnings.filter(
    (item) => item.code === "section-order"
  );

  const lines = oldOrder.split("\n");
  assert.deepEqual(
    defects.map((item) => item.line),
    ["## Architecture & Boundaries"].map(
      (heading) => lines.indexOf(heading) + 1
    )
  );
  assert.match(
    defects[0]?.message ?? "",
    /Move "## Architecture & Boundaries" before "## Risks, Security & Operations"/u
  );
  assert.ok(parseDesign(DESIGN).ok);
});

const layeredDesign = () =>
  DESIGN.replace(
    /## Approach[\s\S]*?(?=## Architecture)/u,
    "## Approach\nREQ-1 importer\n\n"
  );

test("design summary: Parent rejects invalid pins", () => {
  assert.ok(parseDesign(layeredDesign()).ok);

  for (const parent of [
    "user request",
    `\`notes.txt\` · sha256:${"a".repeat(64)}`,
    `governing.spec.md · sha256:${"a".repeat(64)}`,
    "`governing.design.md` · I01",
  ]) {
    assert.ok(
      codes(
        layeredDesign().replace(/`governing.spec.md` · sha256:a{64}/u, parent)
      ).includes("summary-label"),
      parent
    );
  }
});

const hash = `sha256:${"a".repeat(64)}`;

const binding = {
  path: "importer.design.md",
  revision: hash,
  increment: "I01",
  contract: { "Rollback boundary": ["Revert the first increment"] },
  paths: ["src/a.ts"],
};

const makePlan = (overrides: Partial<ParsedPlan>) => ({
  title: null,
  box: {},
  glance: null,
  keyDecisions: [],
  criteria: [],
  tasks: [],
  changes: [],
  verification: { automated: [], automatedLines: [], none: null, manual: [] },
  seams: [],
  warnings: [],
  traceability: null,
  governedText: "",
  planIds: [],
  sharedContext: "",
  ...overrides,
});

const change = (file: string) => ({
  action: "MODIFY" as const,
  path: file,
  note: "",
  command: null,
  line: 1,
});

test("design traceability without a section is one blocking defect", () => {
  assert.deepEqual(
    validateDesignTraceability(makePlan({}), binding).map((item) => [
      item.code,
      item.severity,
    ]),
    [["design-traceability", "defect"]]
  );
});

const plan = (file: string) =>
  makePlan({
    box: { Parent: `\`${binding.path}\` · I01` },
    traceability: {
      "Approved revision": hash,
      "Increment ID and inherited contract": "I01 — Revert the first increment",
      "Prerequisite evidence": "None",
      "Acceptance mapping": "src/a.ts → first behavior",
    },
    changes: [change(file)],
  });

test("traceability scope admits directory and glob forms while rejecting escapes and sibling prefixes", () => {
  for (const [scope, allowed, denied] of [
    ["src/a.ts", "src/a.ts", "src/b.ts"],
    ["src/", "src/deep/a.ts", "src-other/a.ts"],
    ["src/**", "src/deep/a.ts", "src-other/a.ts"],
    ["src/*.ts", "src/a.ts", "src/deep/a.ts"],
    ["src/**/*.ts", "src/a.ts", "src/deep/a.js"],
    ["src/{a,b}.ts", "src/b.ts", "src/c.ts"],
  ]) {
    const scoped = { ...binding, paths: [defined(scope)] };
    assert.deepEqual(
      validateDesignTraceability(plan(defined(allowed)), scoped),
      []
    );

    for (const outside of [defined(denied), "src/../caller.ts"]) {
      const [defect, ...rest] = validateDesignTraceability(
        plan(outside),
        scoped
      );

      assert.deepEqual(rest, []);
      assert.equal(defined(defect).code, "design-traceability");
      assert.equal(defined(defect).line, 1);
      assert.match(defined(defect).message, /outside increment/u);
    }
  }
});

test("template traceability binds Parent path, revision, increment, contract and owned changes", () => {
  // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
  const plan = makePlan({
    box: { Parent: `\`${binding.path}\` · I01` },
    traceability: {
      "Approved revision": hash,
      "Increment ID and inherited contract": "I01 — Revert the first increment",
      "Prerequisite evidence": "None",
      "Acceptance mapping": "src/a.ts → first behavior",
    },
    changes: [change("src/a.ts")],
  });

  assert.deepEqual(validateDesignTraceability(plan, binding), []);

  for (const other of [
    { ...binding, path: "other.design.md" },
    { ...binding, revision: `sha256:${"b".repeat(64)}` },
    { ...binding, increment: "I02" },
    { ...binding, contract: { "Rollback boundary": ["Revert everything"] } },
    { ...binding, paths: ["src/b.ts"] },
  ]) {
    const found = validateDesignTraceability(plan, other);
    assert.ok(found.length);
    assert.ok(found.every((item) => item.code === "design-traceability"));
  }
});

const requirements = ["REQ-1", "REQ-2", "REQ-3"];

const tracedPlan = (ids: string[]) =>
  makePlan({
    criteria: [
      {
        id: "SC1",
        title: "Criterion 1",
        line: 12,
        satisfies: ids,
        changes: [],
        tests: [],
        verify: [],
        evidence: null,
        review: null,
        reviews: [],
        enforcementInfeasibility: null,
      },
    ],
  });

test("requirement references reject unknown requirements and report unsatisfied coverage", () => {
  assert.deepEqual(
    validateSpecTraceability(tracedPlan(requirements), requirements),
    []
  );
  const unknown = validateSpecTraceability(tracedPlan(["REQ-9"]), requirements);
  assert.deepEqual(
    unknown
      .filter((item) => item.code === "unknown-requirement")
      .map((item) => item.severity),
    ["warning"]
  );
  assert.match(defined(unknown[0]).message, /REQ-9/u);
  const uncited = validateSpecTraceability(tracedPlan(["REQ-1"]), requirements);
  assert.deepEqual(
    uncited.map((item) => [item.code, item.severity]),
    [
      ["unsatisfied-requirement", "warning"],
      ["unsatisfied-requirement", "warning"],
    ]
  );
  assert.match(defined(uncited[0]).message, /REQ-2/u);
  assert.match(defined(uncited[1]).message, /REQ-3/u);

  const defects = validateApproachRequirements(
    { ...design, approachRequirements: ["REQ-1", "REQ-9"] },
    requirements
  );

  assert.deepEqual(
    defects.map((item) => [item.code, item.severity]),
    [
      ["unknown-requirement", "defect"],
      ["unsatisfied-requirement", "defect"],
      ["unsatisfied-requirement", "defect"],
    ]
  );
  assert.match(defined(defects[0]).message, /REQ-9/u);
  assert.match(defined(defects[1]).message, /REQ-2/u);
  assert.match(defined(defects[2]).message, /REQ-3/u);

  assert.deepEqual(
    validateApproachRequirements(
      { ...design, approachRequirements: requirements },
      requirements
    ),
    []
  );
});

const approachDesign = (approach: string) =>
  DESIGN.replace(/## Approach[\s\S]*?(?=## Architecture)/u, `${approach}\n\n`);

const APPROACH = [
  "## Approach",
  "- REQ-1 → Lint gate (`domain/design.ts`) in `I01`.",
  "- REQ-2 → Review lifecycle in `I01`.",
  "- REQ-3 → Throughput in `I02`.",
  "- REQ-4 → Automation for",
  "  both `I02`, `I01`.",
  "- REQ-5 → Docs in `I01`–`I02`.",
].join("\n");

const scopeOf = (approach: string, id: string) => {
  const parsed = parseDesign(approachDesign(approach));
  assert.ok(parsed.ok, JSON.stringify(parsed));

  return incrementRequirements(parsed.design, id);
};

test("increment requirements follow single IDs and ranges of Approach bullets", () => {
  assert.deepEqual(scopeOf(APPROACH, "I01"), [
    "REQ-1",
    "REQ-2",
    "REQ-4",
    "REQ-5",
  ]);
  assert.deepEqual(scopeOf(APPROACH, "I02"), ["REQ-3", "REQ-4", "REQ-5"]);
  assert.deepEqual(
    scopeOf("## Approach\n- REQ-13 → Docs in `I01`–`I04`.", "I02"),
    ["REQ-13"]
  );
});

test("increment requirements read only the REQ ids before the arrow", () => {
  assert.deepEqual(
    scopeOf("## Approach\n- REQ-4 → Uses REQ-11 helpers in `I01`.", "I01"),
    ["REQ-4"]
  );
});

test("increment requirements take Scope line REQs when no bullet names the increment", () => {
  const source = approachDesign(
    "## Approach\n- REQ-1 → Lint in `I01`."
  ).replace("- Scope: src/I02.ts", "- Scope: `REQ-7`, applicable `REQ-9` docs");

  const parsed = parseDesign(source);
  assert.ok(parsed.ok, JSON.stringify(parsed));
  assert.deepEqual(incrementRequirements(parsed.design, "I02"), [
    "REQ-7",
    "REQ-9",
  ]);
  assert.deepEqual(incrementRequirements(parsed.design, "I01"), ["REQ-1"]);
  assert.deepEqual(incrementRequirements(parsed.design, "I03"), []);
});

test("increment requirements union Approach bullet REQs with Scope line REQs", () => {
  const source = approachDesign(
    "## Approach\n- REQ-2 → Review lifecycle in `I02`."
  ).replace("- Scope: src/I02.ts", "- Scope: `REQ-5` docs");

  const parsed = parseDesign(source);
  assert.ok(parsed.ok, JSON.stringify(parsed));
  assert.deepEqual(incrementRequirements(parsed.design, "I02"), [
    "REQ-2",
    "REQ-5",
  ]);
});

test("graph Paths split on top-level commas so brace groups stay whole", () => {
  const rows = [
    "| ID | Summary | Prerequisites | Paths |",
    "| I01 | First | none | `skills/{a.ts,lib/{b.ts,c.ts}}`, `docs/{x,y}.md`, tests/** |",
  ].join("\n");

  const { increments } = parseIncrementGraph(
    structuralLines(`## Increment Dependency Graph\n${rows}\n`)
  );

  assert.deepEqual(increments[0]?.paths, [
    "skills/{a.ts,lib/{b.ts,c.ts}}",
    "docs/{x,y}.md",
    "tests/**",
  ]);
});

test("an increment that maps to no REQ is a defect, and a Scope REQ or Approach bullet maps it", () => {
  const parsed = parseDesign(
    approachDesign("## Approach\n- REQ-1 → Lint gate in `I01`.")
  );

  assert.ok(parsed.ok, JSON.stringify(parsed));
  assert.deepEqual(
    validateIncrementRequirements(parsed.design).map((item) => [
      item.code,
      item.severity,
      item.message.startsWith("Increment I02 maps to no REQ"),
    ]),
    [["unmapped-increment", "defect", true]]
  );

  const scoped = parseDesign(
    approachDesign("## Approach\n- REQ-1 → Lint gate in `I01`.").replace(
      "- Scope: src/I02.ts",
      "- Scope: `REQ-1` follow-up"
    )
  );

  assert.ok(scoped.ok, JSON.stringify(scoped));
  assert.deepEqual(validateIncrementRequirements(scoped.design), []);
});

test("a legacy Priority graph header is a graph-header defect that names the removed column", () => {
  const legacy = DESIGN.replace(
    "| ID | Summary | Prerequisites | Paths |\n| --- | --- | --- | --- |\n| I01 | Parser | none | src/parse.ts |\n| I02 | Loader | I01 | src/load.ts, src/db.ts |",
    "| ID | Priority | Summary | Prerequisites | Paths |\n| --- | --- | --- | --- | --- |\n| I01 | 1 | Parser | none | src/parse.ts |\n| I02 | 2 | Loader | I01 | src/load.ts, src/db.ts |"
  );

  const result = parseDesign(legacy);
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.ok(hasDefects(result));
  assert.equal(result.defects[0]?.code, "graph-header");
  assert.equal(result.defects[0]?.severity, "defect");
  assert.match(result.defects[0]?.message ?? "", /Priority column is removed/u);
});

test("a design omitting a governing requirement from Approach is unsatisfied", () => {
  const parsed = parseDesign(approachDesign(APPROACH));
  assert.ok(parsed.ok, JSON.stringify(parsed));

  const found = validateApproachRequirements(parsed.design, [
    ...requirements,
    "REQ-4",
    "REQ-5",
    "REQ-6",
  ]);

  assert.deepEqual(
    found.map((item) => [item.code, item.severity, item.message]),
    [
      [
        "unsatisfied-requirement",
        "defect",
        "Requirement REQ-6 is not cited by ## Approach.",
      ],
    ]
  );
});

test("design parser validates the seven-field increment contract and reordered sections, and ignores diagram summaries", () => {
  assert.ok(parseDesign(DESIGN).ok);
  assert.deepEqual(designResult.warnings, []);

  assert.deepEqual(Object.keys(defined(design.details["I01"])), [
    "Scope",
    "Non-scope",
    "Affected contracts",
    "Validation",
    "Rollback boundary",
    "Parallel with",
    "Conflicts with",
  ]);

  // The folded labeled wrapper never leaks into visible behaviour.
  assert.deepEqual(design.increments[0]?.behaviour, [
    "I01 behaviour is implemented.",
  ]);

  for (const field of [
    "Scope",
    "Non-scope",
    "Affected contracts",
    "Validation",
    "Rollback boundary",
    "Parallel with",
    "Conflicts with",
  ]) {
    const source = DESIGN.replace(new RegExp(`^- ${field}: .*\n`, "mu"), "");
    const result = parseDesign(source);

    assert.ok(hasDefects(result), field);
    assert.deepEqual(
      result.defects.map((item) => [item.code, item.severity]),
      [["missing-increment-field", "defect"]],
      field
    );
    assert.match(defined(result.defects[0]).message, new RegExp(field, "u"));
  }

  const architecture = DESIGN.slice(
    DESIGN.indexOf("## Architecture & Boundaries"),
    DESIGN.indexOf("## Alternatives & Decisions")
  );

  const legacy = DESIGN.replace(architecture, "").replace(
    "## Increment Dependency Graph",
    `${architecture}## Increment Dependency Graph`
  );

  assert.deepEqual(codes(legacy), ["section-order"]);

  const glance =
    "- Stage the importer.\n\n```mermaid\nflowchart LR\n  A --> B\n```";

  const unsummarized = DESIGN.replace("- Stage the importer.", glance);

  assert.deepEqual(codes(unsummarized), []);
});

test("design traceability needs every backticked contract span and a summary after the increment ID, in any wording and case", () => {
  const traced = (inherited: string) =>
    makePlan({
      box: { Parent: `\`${binding.path}\` · I01` },
      traceability: {
        "Approved revision": hash,
        "Increment ID and inherited contract": inherited,
        "Prerequisite evidence": "None",
        "Acceptance mapping": "src/a.ts → first behavior",
      },
      changes: [change("src/a.ts")],
    });

  const bound = {
    ...binding,
    contract: {
      "Rollback boundary": ["compareFiles", "Delivery.commit"],
      "Affected contracts": ["lint run"],
    },
  };

  const found = (inherited: string) =>
    validateDesignTraceability(traced(inherited), bound);

  const messages = (inherited: string) =>
    found(inherited).map((item) => item.message);

  assert.deepEqual(
    messages(
      "I01 — Reverting restores COMPAREFILES and delivery.COMMIT; the lint run output stays."
    ),
    []
  );

  assert.deepEqual(
    found("I01 — Reverting restores compareFiles and the lint run output.").map(
      ({ code, severity, message }) => ({ code, severity, message })
    ),
    [
      {
        code: "design-traceability",
        severity: "defect",
        message:
          "Inherited contract must cover Rollback boundary: `Delivery.commit`.",
      },
    ]
  );

  assert.deepEqual(messages("I01 — compareFiles and Delivery.commit return."), [
    "Inherited contract must cover Affected contracts: `lint run`.",
  ]);

  assert.deepEqual(messages("I01"), [
    "Increment ID and inherited contract must summarize I01 after its ID.",
    "Inherited contract must cover Rollback boundary: `compareFiles`.",
    "Inherited contract must cover Rollback boundary: `Delivery.commit`.",
    "Inherited contract must cover Affected contracts: `lint run`.",
  ]);
});

const designDefects = (source: string) => {
  const result = parseDesign(source);

  return hasDefects(result)
    ? result.defects.map(({ code, severity, message }) => ({
        code,
        severity,
        message,
      }))
    : [];
};

/** `DESIGN` with the two increments' `Parallel with` and `Conflicts with` values. */
const withRelations = (
  first: readonly [string, string],
  second: readonly [string, string]
) =>
  DESIGN.replace(detail("I01"), detail("I01", ...first)).replace(
    detail("I02"),
    detail("I02", ...second)
  );

test("parallel-contract accepts agreeing pairs and ignores a legacy Parallel safety line", () => {
  for (const [first, second] of [
    [
      ["none", "none"],
      ["none", "none"],
    ],
    [
      ["I02", "none"],
      ["I01", "none"],
    ],
    [
      ["all", "none"],
      ["all", "none"],
    ],
    [
      ["I02", "none"],
      ["all", "none"],
    ],
    [
      ["none", "I02"],
      ["none", "I01"],
    ],
  ] as const) {
    assert.deepEqual(designDefects(withRelations(first, second)), []);
    assert.ok(parseDesign(withRelations(first, second)).ok);
  }

  const legacy = parseDesign(
    DESIGN.replace(
      "- Parallel with: none",
      "- Parallel safety: Safe\n- Parallel with: none"
    )
  );

  assert.ok(legacy.ok, JSON.stringify(legacy));
  assert.equal(legacy.design.details["I01"]?.["Parallel safety"], "Safe");
});

test("parallel-contract rejects malformed, unknown, self, contradictory and asymmetric values", () => {
  const cases: readonly [
    string,
    readonly [string, string],
    readonly [string, string],
    RegExp,
  ][] = [
    [
      "prose",
      ["safe", "none"],
      ["none", "none"],
      /"Parallel with" must be all, none or bare/u,
    ],
    [
      "backticked ID",
      ["`I02`", "none"],
      ["none", "none"],
      /"Parallel with" must be/u,
    ],
    [
      "trailing comma",
      ["I02,", "none"],
      ["I01", "none"],
      /"Parallel with" must be/u,
    ],
    [
      "all in conflicts",
      ["none", "all"],
      ["none", "none"],
      /"Conflicts with" must be none or bare/u,
    ],
    [
      "mixed all",
      ["all, I02", "none"],
      ["none", "none"],
      /"Parallel with" must be/u,
    ],
    [
      "unknown ID",
      ["I09", "none"],
      ["none", "none"],
      /names unknown increment I09/u,
    ],
    [
      "self in parallel",
      ["I01", "none"],
      ["none", "none"],
      /"Parallel with" names itself/u,
    ],
    [
      "self in conflicts",
      ["none", "I01"],
      ["none", "none"],
      /"Conflicts with" names itself/u,
    ],
    [
      "all with conflicts",
      ["all", "I02"],
      ["none", "I01"],
      /"Parallel with: all" beside conflicts/u,
    ],
    ["ID in both", ["I02", "I02"], ["I01", "I01"], /names I02 in both/u],
    [
      "asymmetric parallel",
      ["I02", "none"],
      ["none", "none"],
      /disagree: only one lists the other in "Parallel with"/u,
    ],
    [
      "all against none",
      ["all", "none"],
      ["none", "none"],
      /disagree: only one lists the other in "Parallel with"/u,
    ],
    [
      "asymmetric conflict",
      ["none", "I02"],
      ["none", "none"],
      /disagree: only one lists the other in "Conflicts with"/u,
    ],
    [
      "conflict beside parallel",
      ["none", "I02"],
      ["I01", "I01"],
      /names I01 in both|contradict/u,
    ],
  ];

  for (const [label, first, second, message] of cases) {
    const defects = designDefects(withRelations(first, second));

    assert.ok(defects.length > 0, label);
    assert.ok(
      defects.every(
        ({ code, severity }) =>
          code === "parallel-contract" && severity === "defect"
      ),
      label
    );
    assert.ok(
      defects.some((item) => message.test(item.message)),
      `${label}: ${JSON.stringify(defects)}`
    );
    assert.equal(parseDesign(withRelations(first, second)).ok, false, label);
  }
});

test("missing-boundary-tokens blocks a token-free Rollback boundary or Affected contracts but not Affected contracts none", () => {
  assert.deepEqual(
    designDefects(
      DESIGN.replace(
        "- Rollback boundary: revert `I01 contract`",
        "- Rollback boundary: revert I01"
      )
    ),
    [
      {
        code: "missing-boundary-tokens",
        severity: "defect",
        message:
          'Increment I01 "Rollback boundary" holds no backticked contract; put each restored or changed contract in backticks.',
      },
    ]
  );

  assert.deepEqual(
    designDefects(
      DESIGN.replace(
        "- Affected contracts: `I02 contract`",
        "- Affected contracts: I02 contract"
      )
    ).map((item) => item.code),
    ["missing-boundary-tokens"]
  );

  for (const none of ["none", "None."]) {
    assert.deepEqual(
      designDefects(
        DESIGN.replace(
          "- Affected contracts: `I02 contract`",
          `- Affected contracts: ${none}`
        )
      ),
      [],
      none
    );
  }

  assert.deepEqual(
    designDefects(
      DESIGN.replace(
        "- Rollback boundary: revert `I01 contract`",
        "- Rollback boundary: none"
      )
    ).map((item) => item.code),
    ["missing-boundary-tokens"]
  );
});

// SECTION: Folds

const unwrapped = (id: string) =>
  detail(id)
    .replace(/<details>\n<summary>.*<\/summary>\n\n/u, "")
    .replace("</details>\n", "");

test("increment contract parses folded, open and unwrapped, warning only when unwrapped", () => {
  assert.deepEqual(codes(DESIGN), []);

  for (const source of [
    DESIGN.replace("<details>", "<details open>"),
    DESIGN.replace(detail("I01"), unwrapped("I01")),
  ]) {
    const result = parseDesign(source);
    assert.ok(result.ok, JSON.stringify(result));
    assert.equal(result.design.details["I01"]?.["Scope"], "src/I01.ts");
    assert.deepEqual(result.design.increments[0]?.behaviour, [
      "I01 behaviour is implemented.",
    ]);
  }

  assert.deepEqual(codes(DESIGN.replace("<details>", "<details open>")), []);
  assert.deepEqual(codes(DESIGN.replace(detail("I01"), unwrapped("I01"))), [
    "unfolded-section",
  ]);
});

test("Grounding leads parse as an optional contract field", () => {
  const source = DESIGN.replace(
    "- Conflicts with: none\n</details>\n",
    "- Conflicts with: none\n- Grounding leads: check the loader\n</details>\n"
  );

  const result = parseDesign(source);
  assert.ok(result.ok, JSON.stringify(result));
  assert.equal(
    result.design.details["I01"]?.["Grounding leads"],
    "check the loader"
  );
  assert.deepEqual(codes(source), []);
});

const ad = (extra: string) =>
  DESIGN.replace(
    "## Alternatives & Decisions\nChosen.\n",
    `## Alternatives & Decisions\n### AD-1 — Pick the loader\n- Decision: stream rows.\n- Rationale: bounded memory.\n${extra}`
  );

test("AD trade-offs and rejected alternatives warn unless folded, while visible Decision and Rationale alone stay clean", () => {
  assert.deepEqual(codes(ad("")), []);
  assert.deepEqual(codes(ad("- Rejected: batch load.\n")), [
    "unfolded-section",
  ]);

  for (const open of ["<details>", "<details open>"]) {
    assert.deepEqual(
      codes(
        ad(
          `${open}\n<summary>Trade-offs & rejected alternatives</summary>\n\n- Rejected: batch load.\n\n</details>\n`
        )
      ),
      [],
      open
    );
  }
});
