import assert from "node:assert/strict";
import { test } from "node:test";

import { incrementDesignSource } from "../../../../scripts/fixtures/brief-golden-inputs.ts";
import type { IncrementRow } from "../../../../scripts/fixtures/brief-golden-inputs.ts";
import {
  incompatibleIncrements,
  parseDesign,
  validateApproachRequirements,
  validateIncrementRequirements,
} from "../../../../skills/dispatch/scripts/toolkit/domain/design.ts";
import type { LintDefect } from "../../../../skills/dispatch/scripts/toolkit/domain/document-lint.ts";
import {
  outsideIncrementFindings,
  validateDesignTraceability,
  validateSpecTraceability,
} from "../../../../skills/dispatch/scripts/toolkit/domain/plan-trace.ts";
import type {
  ParsedDesign,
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

const ROW_2 = "| I02 | Loader | I01 | src/load.ts, src/db.ts |";

test("design faults that leave no safe increment to bind block the parse", () => {
  const cases: readonly [string, string, readonly string[]][] = [
    [
      "no At a Glance",
      DESIGN.replace("## At a Glance\n- Stage the importer.\n\n", ""),
      ["missing-section"],
    ],
    [
      "no Final Integration",
      DESIGN.replace("## Final Integration\n", "## Finale\n"),
      ["missing-section"],
    ],
    [
      "no REQ in Approach",
      DESIGN.replace("REQ-1 strategy", "Importer strategy"),
      ["missing-requirement-ref"],
    ],
    [
      "no summary box",
      DESIGN.replaceAll(/^> .*\n/gmu, ""),
      ["missing-summary-box"],
    ],
    [
      "a missing summary label",
      DESIGN.replace("> **Decide:** none\n", ""),
      ["summary-label"],
    ],
    [
      "a wrong increment count",
      DESIGN.replace("> **Increments:** 2", "> **Increments:** 3"),
      ["summary-label"],
    ],
    [
      "an increment without details",
      DESIGN.replace(detail("I02"), ""),
      ["missing-increment-details"],
    ],
    [
      "graph columns out of order",
      DESIGN.replace(
        "| ID | Summary | Prerequisites | Paths |",
        "| ID | Prerequisites | Summary | Paths |"
      ),
      ["graph-header"],
    ],
    [
      "a repeated graph row",
      DESIGN.replace(ROW_2, `${ROW_2}\n${ROW_2}`),
      ["duplicate-id", "summary-label"],
    ],
    [
      "no graph rows",
      DESIGN.replaceAll(/^\| I0.*\n/gmu, ""),
      ["missing-increments", "summary-label"],
    ],
    [
      "an unknown prerequisite",
      DESIGN.replace("| I02 | Loader | I01 |", "| I02 | Loader | I07 |"),
      ["missing-prerequisite"],
    ],
    [
      "a prerequisite cycle",
      DESIGN.replace("| I01 | Parser | none |", "| I01 | Parser | I02 |"),
      ["cycle"],
    ],
  ];

  for (const [label, source, expected] of cases) {
    const result = parseDesign(source);

    assert.equal(result.ok, false, label);
    assert.deepEqual(
      designDefects(source).map((item) => item.code),
      expected,
      label
    );
  }
});

test("a removed increment leaves a gap that lint accepts", () => {
  const gapped = DESIGN.replaceAll("I02", "I03");

  assert.equal(parseDesign(gapped).ok, true);
  assert.deepEqual(designDefects(gapped), []);
});

test("design: parses graph and details", () => {
  assert.deepEqual(
    design.increments.map((row) => [row.id, row.prerequisites]),
    [
      ["I01", []],
      ["I02", ["I01"]],
    ]
  );
  assert.deepEqual(design.increments[1]?.paths, ["src/load.ts", "src/db.ts"]);
  assert.equal(design.increments[1]?.contract["Scope"], "src/I02.ts");

  const quoted = parseDesign(
    DESIGN.replace("| src/parse.ts |", "| `src/parse.ts`, `src/util/` |")
  );

  assert.ok(quoted.ok);
  assert.deepEqual(defined(quoted.design.increments[0]).paths, [
    "src/parse.ts",
    "src/util/",
  ]);
});

test("design lint names a section that is out of the template order", () => {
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

  assert.ok(result.ok);
  assert.deepEqual(
    defects.map((item) => item.line),
    [oldOrder.split("\n").indexOf("## Architecture & Boundaries") + 1]
  );
  assert.match(
    defects[0]?.message ?? "",
    /Move "## Architecture & Boundaries" before "## Risks, Security & Operations"/u
  );
});

test("design summary: Parent rejects invalid pins", () => {
  for (const parent of [
    "user request",
    `\`notes.txt\` · sha256:${"a".repeat(64)}`,
    `governing.spec.md · sha256:${"a".repeat(64)}`,
    "`governing.design.md` · I01",
  ]) {
    assert.ok(
      codes(
        DESIGN.replace(/`governing.spec.md` · sha256:a{64}/u, parent)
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
};

const designPin = {
  kind: "design" as const,
  path: binding.path,
  increment: "I01",
};

const makePlan = (overrides: Partial<ParsedPlan>) => ({
  title: null,
  parent: null,
  risk: { level: "low" as const, reason: null },
  glance: null,
  criteria: [],
  tasks: [],
  changes: [],
  checks: [],
  seams: [],
  traceability: null,
  sharedContext: "",
  taskMapHead: "",
  ...overrides,
});

const change = (file: string) => ({
  action: "MODIFY" as const,
  path: file,
  task: "T1",
  note: "",
  command: null,
  inputs: [],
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

test("increment paths admit directory and glob forms while rejecting sibling prefixes", () => {
  for (const [scope, allowed, denied] of [
    ["src/a.ts", "src/a.ts", "src/b.ts"],
    ["src/", "src/deep/a.ts", "src-other/a.ts"],
    ["src/**", "src/deep/a.ts", "src-other/a.ts"],
    ["src/*.ts", "src/a.ts", "src/deep/a.ts"],
    ["src/**/*.ts", "src/a.ts", "src/deep/a.js"],
    ["src/{a,b}.ts", "src/b.ts", "src/c.ts"],
  ] as const) {
    assert.deepEqual(
      outsideIncrementFindings(
        [allowed, denied].map(change),
        "I01",
        [scope],
        true
      ).map(({ message }) => message),
      [`Plan path ${denied} is outside increment I01 Paths.`]
    );
  }
});

test("template traceability binds Parent path, revision and increment", () => {
  const plan = makePlan({
    parent: designPin,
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
  ]) {
    const found = validateDesignTraceability(plan, other);
    assert.ok(found.length);
    assert.ok(
      found.every(
        (item) =>
          item.code === "design-traceability" && item.severity === "defect"
      )
    );
  }

  for (const entry of [
    "Approved revision",
    "Prerequisite evidence",
    "Acceptance mapping",
  ]) {
    assert.deepEqual(
      validateDesignTraceability(
        {
          ...plan,
          traceability: Object.fromEntries(
            Object.entries(plan.traceability ?? {}).filter(
              ([name]) => name !== entry
            )
          ),
        },
        binding
      ).map((item) => item.message),
      [`### Technical-Design Traceability requires ${entry}.`]
    );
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
        evidence: null,
        reviews: [],
        enforcementInfeasibility: null,
        integration: null,
        source: "",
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
    ["defect"]
  );
  assert.match(defined(unknown[0]).message, /REQ-9/u);
  const uncited = validateSpecTraceability(tracedPlan(["REQ-1"]), requirements);
  assert.deepEqual(
    uncited.map((item) => [item.code, item.severity]),
    [
      ["unsatisfied-requirement", "defect"],
      ["unsatisfied-requirement", "defect"],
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
  assert.equal(
    defined(defects[1]).message,
    "Requirement REQ-2 is not cited by ## Approach."
  );
  assert.equal(
    defined(defects[2]).message,
    "Requirement REQ-3 is not cited by ## Approach."
  );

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

const requirementsOf = ({ increments }: ParsedDesign, id: string) =>
  increments.find((row) => row.id === id)?.requirements;

const scopeOf = (approach: string, id: string) => {
  const parsed = parseDesign(approachDesign(approach));
  assert.ok(parsed.ok, JSON.stringify(parsed));

  return requirementsOf(parsed.design, id);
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
  assert.deepEqual(requirementsOf(parsed.design, "I02"), ["REQ-7", "REQ-9"]);
  assert.deepEqual(requirementsOf(parsed.design, "I01"), ["REQ-1"]);
});

test("increment requirements union Approach bullet REQs with Scope line REQs", () => {
  const source = approachDesign(
    "## Approach\n- REQ-2 → Review lifecycle in `I02`."
  ).replace("- Scope: src/I02.ts", "- Scope: `REQ-5` docs");

  const parsed = parseDesign(source);
  assert.ok(parsed.ok, JSON.stringify(parsed));
  assert.deepEqual(requirementsOf(parsed.design, "I02"), ["REQ-2", "REQ-5"]);
});

test("graph Paths split on top-level commas so brace groups stay whole", () => {
  const parsed = parseDesign(
    DESIGN.replace(
      "| src/parse.ts |",
      "| `skills/{a.ts,lib/{b.ts,c.ts}}`, `docs/{x,y}.md`, tests/** |"
    )
  );

  assert.ok(parsed.ok, JSON.stringify(parsed));
  assert.deepEqual(parsed.design.increments[0]?.paths, [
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

test("a graph header with an extra column is a graph-header defect that names the columns", () => {
  const extra = DESIGN.replace(
    "| ID | Summary | Prerequisites | Paths |\n| --- | --- | --- | --- |\n| I01 | Parser | none | src/parse.ts |\n| I02 | Loader | I01 | src/load.ts, src/db.ts |",
    "| ID | Priority | Summary | Prerequisites | Paths |\n| --- | --- | --- | --- | --- |\n| I01 | 1 | Parser | none | src/parse.ts |\n| I02 | 2 | Loader | I01 | src/load.ts, src/db.ts |"
  );

  const result = parseDesign(extra);
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.ok(hasDefects(result));
  assert.equal(result.defects[0]?.code, "graph-header");
  assert.equal(result.defects[0]?.severity, "defect");
  assert.match(
    result.defects[0]?.message ?? "",
    /ID, Summary, Prerequisites, Paths in that order/u
  );
});

test("design parser requires the five increment fields", () => {
  for (const field of [
    "Scope",
    "Non-scope",
    "Affected contracts",
    "Validation",
    "Rollback boundary",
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
});

const traceMessages = (inherited: string) =>
  validateDesignTraceability(
    makePlan({
      parent: designPin,
      traceability: {
        "Approved revision": hash,
        "Increment ID and inherited contract": inherited,
        "Prerequisite evidence": "None",
        "Acceptance mapping": "src/a.ts → first behavior",
      },
      changes: [change("src/a.ts")],
    }),
    binding
  ).map((item) => item.message);

test("design traceability needs the increment ID and a summary, not a copy of the design's contract", () => {
  assert.deepEqual(
    traceMessages("I01 — reverting restores the first step."),
    []
  );

  assert.deepEqual(traceMessages("I01"), [
    "Increment ID and inherited contract must summarize I01 after its ID.",
  ]);

  assert.deepEqual(traceMessages("I01 — "), [
    "Increment ID and inherited contract must summarize I01 after its ID.",
  ]);

  assert.deepEqual(traceMessages("I02 — reverting restores the first step."), [
    "Increment ID and inherited contract must name I01.",
  ]);
});

/** `DESIGN` with the two increments' `Parallel with` and `Conflicts with` values. */
const withRelations = (
  first: readonly [string, string],
  second: readonly [string, string]
) =>
  DESIGN.replace(detail("I01"), detail("I01", ...first)).replace(
    detail("I02"),
    detail("I02", ...second)
  );

test("parallel-contract accepts agreeing pairs", () => {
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

test("an omitted relation field reads as none and still disagrees with a one-sided partner", () => {
  const omitted = DESIGN.replaceAll(
    /^- (?:Parallel|Conflicts) with: .*\n/gmu,
    ""
  );

  assert.deepEqual(designDefects(omitted), []);
  assert.ok(parseDesign(omitted).ok);

  const oneSided = (field: string, partner: readonly [string, string]) =>
    designDefects(
      DESIGN.replace(
        detail("I01"),
        detail("I01").replace(`- ${field}: none\n`, "")
      ).replace(detail("I02"), detail("I02", ...partner))
    );

  assert.match(
    defined(oneSided("Parallel with", ["I01", "none"])[0]).message,
    /disagree: only one lists the other in "Parallel with"/u
  );

  assert.match(
    defined(oneSided("Conflicts with", ["none", "I01"])[0]).message,
    /disagree: only one lists the other in "Conflicts with"/u
  );
});

test("missing-boundary-tokens blocks a token-free Rollback boundary or Affected contracts but not `none`", () => {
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
    ),
    []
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
    assert.equal(result.design.increments[0]?.contract["Scope"], "src/I01.ts");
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
    result.design.increments[0]?.contract["Grounding leads"],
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

const parsedDesign = (rows: readonly IncrementRow[]) => {
  const parsed = parseDesign(incrementDesignSource(rows));
  assert.equal(parsed.ok, true, "the design fixture lints clean");

  return defined(parsed.ok ? parsed.design : null);
};

test("increments are compatible only when each side admits the other and neither lists a conflict", () => {
  const graph = parsedDesign([
    ["I01", "none", "I02, I03, I04", "none"],
    ["I02", "none", "I01, I03", "I04"],
    ["I03", "none", "I01, I02, I04", "none"],
    ["I04", "none", "I01, I03", "I02"],
    ["I05", "none", "none", "none"],
  ]);

  const all = ["I01", "I02", "I03", "I04", "I05"];

  assert.deepEqual(incompatibleIncrements(graph, "I01", all), ["I05"]);
  assert.deepEqual(incompatibleIncrements(graph, "I02", all), ["I04", "I05"]);
  assert.deepEqual(incompatibleIncrements(graph, "I03", all), ["I05"]);
  assert.deepEqual(incompatibleIncrements(graph, "I04", all), ["I02", "I05"]);
  // An increment that admits none excludes every other, from either side.
  assert.deepEqual(incompatibleIncrements(graph, "I05", all), [
    "I01",
    "I02",
    "I03",
    "I04",
  ]);
  assert.deepEqual(incompatibleIncrements(graph, "I05", ["I03"]), ["I03"]);
  assert.deepEqual(incompatibleIncrements(graph, "I03", ["I05"]), ["I05"]);

  const everyone = parsedDesign([
    ["I01", "none", "all", "none"],
    ["I02", "none", "all", "none"],
  ]);

  assert.deepEqual(incompatibleIncrements(everyone, "I01", ["I02"]), []);
});

const omitField = (source: string, id: string, field: string) =>
  source.replace(
    new RegExp(`(### ${id} [\\s\\S]*?)- ${field}: .*\\n`, "u"),
    "$1"
  );

test("an omitted Parallel with admits no increment, an omitted Conflicts with reads as none, and an unknown increment admits none", () => {
  const source = incrementDesignSource([
    ["I01", "none", "I03", "none"],
    ["I02", "none", "none", "none"],
    ["I03", "none", "I01", "none"],
  ]);

  const parsed = parseDesign(
    omitField(
      omitField(source, "I02", "Parallel with"),
      "I03",
      "Conflicts with"
    )
  );

  assert.ok(parsed.ok, JSON.stringify(parsed));

  assert.deepEqual(incompatibleIncrements(parsed.design, "I02", ["I01"]), [
    "I01",
  ]);
  assert.deepEqual(
    incompatibleIncrements(parsed.design, "I01", ["I02", "I03"]),
    ["I02"]
  );
  assert.deepEqual(incompatibleIncrements(parsed.design, "I03", ["I01"]), []);
  assert.deepEqual(incompatibleIncrements(parsed.design, "I09", ["I01"]), [
    "I01",
  ]);
});
