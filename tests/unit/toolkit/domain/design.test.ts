import assert from "node:assert/strict";
import { test } from "node:test";

import {
  asParsedDesign,
  designScopeGrew,
  governedDesignText,
  incrementRequirements,
  parseDesign,
  parseIncrementGraph,
  validateApproachRequirements,
} from "../../../../skills/dispatch/scripts/toolkit/domain/design.ts";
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

const detail = (id: string) => `### ${id} Step
- ${id} behaviour is implemented.
<details>
<summary>Increment contract</summary>

- Scope: src/${id}.ts
- Non-scope: other modules
- Affected contracts: ${id} contract
- Validation: node --test ${id}
- Rollback boundary: revert ${id}
- Parallel safety: unsafe beside others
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
| ID | Priority | Summary | Prerequisites | Paths |
| --- | --- | --- | --- | --- |
| I01 | 1 | Parser | none | src/parse.ts |
| I02 | 2 | Loader | I01 | src/load.ts, src/db.ts |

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
  // Optional grounding leads parse; filler leads warn.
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
  assert.deepEqual(codes(withLead.replace(lead, "n/a")), ["filler-note"]);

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

  // At a Glance is required: its absence blocks while order and long paragraphs warn.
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

  const source = DESIGN.replace(
    "What.",
    `\n${new Array(61).fill("word").join(" ")}`
  );

  const long = parseDesign(source);
  assert.ok(long.ok);
  assert.deepEqual(
    long.warnings
      .filter((item) => item.code === "long-paragraph")
      .map((item) => [item.line, item.severity]),
    [
      [
        source.split("\n").findIndex((line) => line.startsWith("word ")) + 1,
        "warning",
      ],
    ]
  );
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
    design.increments.map((row) => [row.id, row.priority, row.prerequisites]),
    [
      ["I01", 1, []],
      ["I02", 2, ["I01"]],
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
      DESIGN.replace(
        "| I01 | 1 | Parser | none |",
        "| I01 | 1 | Parser | I02 |"
      )
    ).includes("cycle")
  );
  assert.ok(
    codes(
      DESIGN.replace("| I02 | 2 | Loader | I01 |", "| I02 | 2 | Loader | I07 |")
    ).includes("missing-prerequisite")
  );
  assert.ok(
    codes(
      DESIGN.replace("> **Increments:** 2", "> **Increments:** 3")
    ).includes("summary-label")
  );
  assert.ok(
    codes(DESIGN.replace("- Rollback boundary: revert I02\n", "")).includes(
      "missing-increment-field"
    )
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
  assert.ok(
    governedDesignText(withStatus).includes("Next Action: implement:I02")
  );
});

test("design: governed text excludes the resolution section", () => {
  const governed = governedDesignText(DESIGN);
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

const assertInvalidDesign = (payload: unknown) => {
  assert.equal(asParsedDesign(payload), null);
};

test("journal design admission rejects malformed objectives and dependency graphs", () => {
  assert.ok(asParsedDesign(design));
  const rows = design.increments;
  assertInvalidDesign({ ...design, box: { Parent: 1 } });
  assertInvalidDesign({
    ...design,
    increments: [{ ...defined(rows[0]), paths: [] }, defined(rows[1])],
  });
  assertInvalidDesign({
    ...design,
    increments: [defined(rows[0]), { ...defined(rows[1]), id: "I01" }],
  });
  assertInvalidDesign({
    ...design,
    increments: [defined(rows[0]), { ...defined(rows[1]), priority: 1 }],
  });
  assertInvalidDesign({
    ...design,
    increments: [
      { ...defined(rows[0]), prerequisites: ["I99"] },
      defined(rows[1]),
    ],
  });
  assertInvalidDesign({
    ...design,
    increments: [
      { ...defined(rows[0]), prerequisites: ["I02"] },
      defined(rows[1]),
    ],
  });
  assertInvalidDesign({ ...design, increments: [defined(rows[1])] });
  assertInvalidDesign({
    ...design,
    increments: [
      { ...defined(rows[0]), behaviour: undefined },
      defined(rows[1]),
    ],
  });
  assertInvalidDesign({
    ...design,
    increments: [
      { ...defined(rows[0]), behaviour: ["I01 outcome", 4] },
      defined(rows[1]),
    ],
  });
});

test("designScopeGrew compares validation case-insensitively", () => {
  const before = {
    ...design,
    details: {
      I01: { Scope: "src/a.ts", validation: "npm test -- a" },
      I02: { Scope: "src/b.ts" },
    },
  };

  const sameCased = {
    ...design,
    details: {
      I01: { Scope: "src/a.ts", Validation: "npm test -- a" },
      I02: { Scope: "src/b.ts" },
    },
  };

  const changedVal = {
    ...design,
    details: {
      I01: { Scope: "src/a.ts", Validation: "npm test -- a and b" },
      I02: { Scope: "src/b.ts" },
    },
  };

  assert.equal(designScopeGrew(before, sameCased), false);
  assert.equal(designScopeGrew(before, changedVal), true);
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
  contract: { "Rollback boundary": "Revert the first increment" },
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
  verification: { automated: [], none: null, manual: [] },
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
    { ...binding, contract: { "Rollback boundary": "Revert everything" } },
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
        preExisting: null,
        redException: null,
        red: null,
        review: null,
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
    "| ID | Priority | Summary | Prerequisites | Paths |",
    "| I01 | 1 | First | none | `skills/{a.ts,lib/{b.ts,c.ts}}`, `docs/{x,y}.md`, tests/** |",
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

test("design parser validates six-field increment contract, reordered sections, and diagram summaries", () => {
  assert.ok(parseDesign(DESIGN).ok);
  assert.deepEqual(designResult.warnings, []);

  assert.deepEqual(Object.keys(defined(design.details["I01"])), [
    "Scope",
    "Non-scope",
    "Affected contracts",
    "Validation",
    "Rollback boundary",
    "Parallel safety",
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
    "Parallel safety",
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
  const result = parseDesign(unsummarized);

  assert.ok(result.ok);
  assert.deepEqual(
    result.warnings.map(({ code, severity, line }) => [code, severity, line]),
    [
      [
        "diagram-missing-summary",
        "warning",
        unsummarized.split("\n").indexOf("```mermaid") + 1,
      ],
    ]
  );

  assert.deepEqual(
    codes(
      unsummarized.replace(
        "  A --> B\n```",
        "  A --> B\n```\nText summary: A leads to B."
      )
    ),
    []
  );
});

test("design traceability checks each visible increment behaviour bullet and the rollback contract", () => {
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
    behaviour: ["Files compare by content", "Delivery stays atomic"],
    contract: { "Rollback boundary": "Revert the commit" },
  };

  assert.deepEqual(
    validateDesignTraceability(
      traced(
        "I01 — Files compare by content; Delivery stays atomic. Rollback: Revert the commit"
      ),
      bound
    ),
    []
  );

  const drifted = validateDesignTraceability(
    traced("I01 — Files compare by content. Rollback: Revert the commit"),
    bound
  );

  assert.deepEqual(
    drifted.map((item) => [item.code, item.severity, item.message]),
    [
      [
        "design-traceability",
        "defect",
        "Inherited contract must cover Behaviour: Delivery stays atomic.",
      ],
    ]
  );

  assert.deepEqual(
    validateDesignTraceability(
      traced("I01 — Files compare by content; Delivery stays atomic."),
      bound
    ).map((item) => item.message),
    ["Inherited contract must cover Rollback boundary: Revert the commit."]
  );
});
