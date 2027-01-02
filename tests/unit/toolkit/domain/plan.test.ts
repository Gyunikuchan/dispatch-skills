import assert from "node:assert/strict";
import { test } from "node:test";

import { governedText } from "../../../../skills/dispatch/scripts/toolkit/domain/document-lint.ts";
import { parseChanges } from "../../../../skills/dispatch/scripts/toolkit/domain/plan-changes.ts";
import { parseReview } from "../../../../skills/dispatch/scripts/toolkit/domain/plan-criteria.ts";
import { parsePlan } from "../../../../skills/dispatch/scripts/toolkit/domain/plan-parse.ts";
import {
  isTestPath,
  normalizePlanPath,
} from "../../../../skills/dispatch/scripts/toolkit/domain/plan-paths.ts";
import { lint } from "../../../../skills/dispatch/scripts/toolkit/domain/plan-schema.ts";
import { outsideIncrementFindings } from "../../../../skills/dispatch/scripts/toolkit/domain/plan-trace.ts";
import {
  writerPlanContext,
  selectTaskBrief,
  taskParts,
} from "../../../../skills/dispatch/scripts/toolkit/domain/plan-views.ts";
import type { PlanTask } from "../../../../skills/dispatch/scripts/toolkit/domain/types.ts";
import { defined, jsonValue, parseJson } from "../../../helpers/guards.ts";

const splitMessage = (action: string, text: string) =>
  `List one path per [${action}] heading; only [DELETE] and [MODIFY] may group comma-separated paths. Split "${text}".`;

const PLAN = `# Add retry budget

> **Parent:** \`governing.spec.md\` · sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
> **Decide:** none
> **Risk:** low — isolated helper
> **Scope:** src/fetch.ts

## Task Map

| ID | Title | Outcome | Prerequisites | Criteria |
| --- | --- | --- | --- | --- |
| T1 | Cap fetch retries | Fetch stops retrying after three attempts so callers fail fast. | none | SC1, SC2 |

## Proposed Changes
### T1 — Cap fetch retries

<details>
<summary>Writer spec & file changes</summary>

#### [MODIFY] src/fetch.ts
- Changes: add a retry counter to fetchWithRetry.
#### [NEW] tests/fetch.test.ts
- Purpose: pins the retry cap.
#### [GENERATED] docs/api.md
- Command: \`npm run docs\`
- Inputs: src/fetch.ts

</details>

## Key Decisions & Assumptions
- Cap at three attempts (user)

## Success Criteria
- [SC1] Fetch stops after three attempts (REQ-1 · check)
- [SC2] Whole suite stays green (REQ-1 · check)

## Runtime Scenarios
- Observe logs.

## Agent Details

<details>
<summary>Writer constraints, checks & design traceability</summary>

### Constraints
- Keep fetch calls idempotent.

### Checks & Seams
- \`node --test tests/fetch.test.ts\`
- \`npm test\`
- \`npm run lint\`

### Design Traceability
- Approved revision: none

</details>

## Review Findings & Resolutions
*No reviews conducted yet.*
`;

/** Each finding as `<severity> <code>`, because the severity decides whether the plan can bind. */
const findings = (source: string) => {
  const result = parsePlan(source);

  return [...(result.ok ? [] : result.defects), ...result.warnings].map(
    (item) => `${item.severity} ${item.code}`
  );
};

const readable = (source = PLAN) =>
  source
    .replaceAll(/^#### /gmu, "- #### ")
    .replaceAll(/^(?<g1>- (?:Changes|Purpose|Command|Inputs):.*)$/gmu, "  $1");

const parsed = (source: string) => {
  const result = parsePlan(source);
  assert.ok(result.ok, JSON.stringify(result));

  return result.plan;
};

test("numeric criterion grammar stays shared across headings and task mappings", () => {
  const numeric = PLAN.replaceAll("SC1", "SC14").replaceAll("SC2", "SC205");
  assert.deepEqual(
    parsed(numeric).criteria.map((row) => row.id),
    ["SC14", "SC205"]
  );

  for (const id of ["SC0", "SC01", "SC14a"]) {
    assert.ok(
      findings(numeric.replaceAll("SC14", id)).includes("defect criterion-id")
    );
    assert.ok(
      findings(numeric.replace("SC14, SC205", `${id}, SC205`)).includes(
        "defect task-criteria"
      )
    );
  }
});

// SECTION: Readable plan syntax

const withoutSource = ({ source, ...task }: PlanTask) => task;

test("readable plan syntax: nested and mixed entries preserve executable contracts and source lines", () => {
  const plain = parsed(PLAN);
  const nested = parsed(readable());

  assert.deepEqual(nested.changes, plain.changes);
  assert.deepEqual(
    nested.tasks.map(withoutSource),
    plain.tasks.map(withoutSource)
  );
  assert.deepEqual(nested.criteria, plain.criteria);
  assert.deepEqual(
    parsed(
      readable()
        .replace("- #### [NEW]", "#### [NEW]")
        .replace("  - Purpose:", "- Purpose:")
    ).changes,
    plain.changes
  );
  assert.deepEqual(
    parsed(readable().replace("- #### [NEW]", "- #### [DELETE]")).changes.map(
      (c) => c.action
    ),
    ["MODIFY", "DELETE", "GENERATED"]
  );

  const consecutive = readable().replace(
    "- #### [NEW] tests/fetch.test.ts\n  - Purpose: pins the retry cap.\n",
    ""
  );

  const generated = parsed(consecutive);

  assert.equal(generated.changes[0]?.command, null);
  assert.equal(
    generated.changes[0]?.note,
    "add a retry counter to fetchWithRetry."
  );
  assert.equal(generated.changes[1]?.command, "npm run docs");
  assert.equal(generated.changes[1]?.path, "docs/api.md");
  assert.deepEqual(generated.changes[1]?.inputs, ["src/fetch.ts"]);
});

test("readable plan syntax: owned briefs carry Outcome, Constraints and every labelled invariant once", () => {
  const source = readable()
    .replace(
      "| T1 | Cap fetch retries | Fetch stops retrying after three attempts so callers fail fast. | none | SC1, SC2 |",
      [
        "| T1 | Cap fetch retries | Fetch stops retrying. | none | SC1 |",
        "| T2 | Check the companion | Check the companion. | T1 | SC2 |",
      ].join("\n")
    )
    .replace(
      "### T1 — Cap fetch retries",
      "### T1 — Cap fetch retries\n- Constraints: Keep the public API."
    )
    .replace(
      "  - Changes: add a retry counter to fetchWithRetry.",
      "  - Changes: add a retry counter to fetchWithRetry.\n  - Invariants: Preserve retry ordering.\n    - Exception: zero retries still calls once.\n      Keep the callback.\n  - Invariants: Preserve errors.\n  - Notes: optional context only."
    )
    .replace(
      "## Key Decisions & Assumptions",
      "### T2 — Check the companion\n- Constraints: Preserve companion withFields.\n- #### [MODIFY] src/companion.ts\n  - Changes: Check companion output.\n\n## Key Decisions & Assumptions"
    );

  const plan = parsed(source);

  const first = selectTaskBrief(plan, "T1");
  const second = selectTaskBrief(plan, "T2");

  assert.ok(first);
  assert.ok(second);
  assert.equal(first.task.summary, "Fetch stops retrying.");
  assert.deepEqual(first.task.constraints, ["Keep the public API."]);
  assert.deepEqual(second.task.constraints, ["Preserve companion withFields."]);

  const { note } = defined(
    first.changes.find((c) => c.path === "src/fetch.ts")
  );

  for (const text of [
    "Invariants: Preserve retry ordering.",
    "Exception: zero retries still calls once.",
    "Keep the callback.",
    "Invariants: Preserve errors.",
  ]) {
    assert.equal(note.split(text).length - 1, 1);
  }

  assert.ok(
    !JSON.stringify({ ...first, task: withoutSource(first.task) }).includes(
      "optional context only"
    )
  );
  assert.ok(!JSON.stringify(first).includes("Preserve companion withFields"));
  assert.ok(!JSON.stringify(second).includes("Preserve retry ordering"));
  assert.ok(
    writerPlanContext(plan, "T1").includes(
      "| T2 | Check the companion | Check the companion. | T1 | SC2 |"
    )
  );
  assert.ok(!plan.sharedContext.includes("| T2 |"));
});

test("readable plan syntax: unsafe paths, malformed nesting, aliases and fake authority stay rejected", () => {
  for (const [source, finding] of [
    [
      readable().replace(
        "src/fetch.ts\n  - Changes:",
        "../outside.ts\n  - Changes:"
      ),
      "defect invalid-change-path",
    ],
    [
      readable().replace(
        "- #### [NEW] tests/fetch.test.ts",
        "- #### [NEW] SRC/fetch.ts"
      ),
      "defect duplicate-change-path",
    ],
    [
      readable().replace("- #### [MODIFY]", "  - #### [MODIFY]"),
      "defect change-heading",
    ],
    [
      readable().replace("  - Inputs: src/fetch.ts", ""),
      "warning generated-inputs",
    ],
  ] as const) {
    assert.ok(findings(source).includes(finding), finding);
  }

  for (const wrap of [
    (s: string) => `> ${s}`,
    (s: string) => `<!--\n${s}\n-->`,
    (s: string) => `\`\`\`md\n${s}\n\`\`\``,
  ]) {
    const source = readable().replace(
      "- #### [NEW]",
      `${wrap("- #### [MODIFY] src/fake.ts")}\n- #### [NEW]`
    );

    assert.ok(!parsed(source).changes.some((c) => c.path === "src/fake.ts"));
  }

  for (const indented of [
    "    #### [MODIFY] src/fake.ts",
    "  #### [MODIFY] src/fake.ts",
  ]) {
    const source = readable().replace(
      "- #### [NEW]",
      `${indented}\n- #### [NEW]`
    );

    const result = parsePlan(source);
    assert.ok(!result.ok, indented);
    assert.ok(
      result.defects.some(
        (defect) =>
          defect.code === "change-heading" &&
          defect.message.includes("column 0") &&
          defect.message.includes("#### [ACTION] path")
      ),
      indented
    );
    const changesOut: Parameters<typeof parseChanges>[1] = [];

    const lines = source.split("\n").map((text, index) => ({
      line: index + 1,
      text,
      original: text,
      prose: text,
      fenced: false,
    }));

    assert.ok(
      !parseChanges(lines, changesOut).changes.some(
        (c) => c.path === "src/fake.ts"
      ),
      indented
    );
  }

  // Indented dash action heading also gives the clear column-0 guidance.
  const indentedDash = parsePlan(
    readable().replace("- #### [MODIFY]", "  - #### [MODIFY]")
  );

  assert.ok(!indentedDash.ok);
  assert.ok(
    indentedDash.defects.some(
      (defect) =>
        defect.code === "change-heading" &&
        defect.message.includes("column 0") &&
        defect.message.includes("#### [ACTION] path")
    )
  );
});

// SECTION: Plan parsing and validation

test("parsePlan extracts box, criteria, changes, verification, traceability", () => {
  const result = parsePlan(PLAN);
  assert.ok(result.ok, JSON.stringify(result));
  const { plan } = result;
  assert.equal(plan.title, "Add retry budget");
  assert.deepEqual(plan.parent, {
    kind: "spec",
    path: "governing.spec.md",
    hash: `sha256:${"a".repeat(64)}`,
  });
  assert.deepEqual(
    plan.criteria.map((item) => [item.id, item.evidence]),
    [
      ["SC1", "check"],
      ["SC2", "check"],
    ]
  );
  assert.deepEqual(plan.criteria[0]?.satisfies, ["REQ-1"]);
  assert.deepEqual(
    plan.changes.map((item) => [item.action, item.path]),
    [
      ["MODIFY", "src/fetch.ts"],
      ["NEW", "tests/fetch.test.ts"],
      ["GENERATED", "docs/api.md"],
    ]
  );
  assert.equal(plan.changes[2]?.command, "npm run docs");
  assert.deepEqual(plan.checks, [
    "node --test tests/fetch.test.ts",
    "npm test",
    "npm run lint",
  ]);
  assert.deepEqual(plan.traceability, { "Approved revision": "none" });
});

test("a path outside the increment is found on its change line", () => {
  const result = parsePlan(PLAN);
  assert.ok(result.ok, JSON.stringify(result));
  const { changes } = result.plan;

  const lineOf = (heading: string) => PLAN.split("\n").indexOf(heading) + 1;

  assert.deepEqual(
    outsideIncrementFindings(changes, "I01", ["src/fetch.ts"], lint),
    [
      {
        code: "design-traceability",
        severity: "defect",
        line: lineOf("#### [NEW] tests/fetch.test.ts"),
        message:
          "Plan path tests/fetch.test.ts is outside increment I01 Paths.",
      },
      {
        code: "design-traceability",
        severity: "defect",
        line: lineOf("#### [GENERATED] docs/api.md"),
        message: "Plan path docs/api.md is outside increment I01 Paths.",
      },
    ]
  );
});

test("a section that must hold the contract blocks when it is missing, repeated or empty", () => {
  for (const [label, source, finding] of [
    [
      "no Success Criteria",
      PLAN.replace("## Success Criteria", "## Criteria"),
      "defect missing-success-criteria",
    ],
    [
      "two Success Criteria sections",
      `${PLAN}\n## Success Criteria\n- [SC3] More (REQ-1 · check)\n`,
      "defect success-criteria",
    ],
    [
      "no criterion",
      PLAN.replaceAll(/^- \[SC.*\n/gmu, ""),
      "defect success-criteria",
    ],
    [
      "no Proposed Changes",
      PLAN.replace("## Proposed Changes", "## Changes"),
      "defect proposed-changes",
    ],
    ["no Task Map", PLAN.replace("## Task Map", "## Tasks"), "defect task-map"],
    [
      "an unknown change marker",
      PLAN.replace("#### [NEW]", "#### [ADD]"),
      "defect unknown-change-marker",
    ],
  ] as const) {
    assert.ok(findings(source).includes(finding), label);
  }
});

test("presentation faults warn and leave the plan usable", () => {
  for (const [label, source, code] of [
    [
      "no summary box",
      PLAN.replaceAll(/^> .*\n/gmu, ""),
      "missing-summary-box",
    ],
    [
      "a missing summary label",
      PLAN.replace("> **Risk:** low — isolated helper\n", ""),
      "summary-label",
    ],
    [
      "a prose placeholder",
      PLAN.replace("- Observe logs.", "- TBD"),
      "placeholder",
    ],
    [
      "a glance table that restates the Task Map",
      PLAN.replace(
        "## Task Map",
        "## At a Glance\n| Task | Result |\n| --- | --- |\n| T1 | Capped retries |\n\n## Task Map"
      ),
      "glance-restates-task-map",
    ],
    [
      "a generated file without its command",
      PLAN.replace("- Command: `npm run docs`\n", ""),
      "generated-command",
    ],
  ] as const) {
    const result = parsePlan(source);

    assert.ok(result.ok, label);
    assert.ok(
      result.warnings.some((item) => item.code === code),
      label
    );
    assert.ok(!findings(PLAN).includes(`warning ${code}`), `clean: ${label}`);
  }
});

test("governed text excludes the trailing resolution section only", () => {
  const governed = governedText(`${PLAN}\n## Out of Scope\n- Nothing.\n`);
  assert.ok(!governed.includes("## Review Findings & Resolutions"));
  assert.ok(!governed.includes("No reviews conducted yet"));
  assert.ok(governed.includes("## Out of Scope"));
});

test("drive-qualified, home, and rooted paths are rejected as absolute", () => {
  for (const raw of [
    "C:/outside/file.ts",
    "c:file.ts",
    "/etc/passwd",
    "~/x.ts",
    "./C:/outside/file.ts",
    ".//./~/x.ts",
  ]) {
    assert.equal(normalizePlanPath(raw).reason, "absolute", raw);
  }

  assert.equal(normalizePlanPath("next/a.ts").path, "next/a.ts");
});

test("fenced commands do not count", () => {
  const fenced = PLAN.replace(
    "- `node --test tests/fetch.test.ts`\n- `npm test`\n- `npm run lint`",
    "```sh\nnpm run lint\n```"
  );

  assert.notEqual(fenced, PLAN);
  assert.ok(findings(fenced).includes("defect checks-command"));
});

test("a check marked integration-only stays in the checks and is named apart", () => {
  const marked = PLAN.replace(
    "- `npm test`",
    "- `npm test` (integration-only)"
  );

  const plan = parsed(marked);

  assert.deepEqual(plan.checks, parsed(PLAN).checks);
  assert.deepEqual(plan.integrationOnly, ["npm test"]);
  assert.equal("integrationOnly" in parsed(PLAN), false);
});

test("only the integration-only marker may follow a check command, and a marked repeat stays a defect", () => {
  for (const entry of [
    "- `npm test` (host)",
    "- `npm test` (integration-only) later",
    "- `npm run lint` (integration-only)\n- `npm test`",
  ]) {
    const source = PLAN.replace("- `npm test`", entry);

    assert.ok(findings(source).includes("defect checks-command"), entry);
  }
});

const withClass = (evidence: string, extra = "") => {
  const source = PLAN.replace(
    "- [SC2] Whole suite stays green (REQ-1 · check)",
    `- [SC2] Whole suite stays green (REQ-1 · ${evidence})\n${extra}`
  );

  assert.notEqual(source, PLAN);

  return source;
};

const REVIEW =
  "  - Review: artifact: src/fetch.ts; scenario: bounded inspection; pass: retry cap is explicit\n";

test("a criterion line carries its requirements and evidence class in a trailing parenthesis", () => {
  const [one, two] = parsed(PLAN).criteria;

  assert.deepEqual(
    [one?.id, one?.title, one?.satisfies, one?.evidence],
    ["SC1", "Fetch stops after three attempts", ["REQ-1"], "check"]
  );
  assert.equal(two?.title, "Whole suite stays green");

  const [several] = parsed(
    PLAN.replace("(REQ-1 · check)", "(REQ-1, REQ-4 · check)")
  ).criteria;

  assert.deepEqual(several?.satisfies, ["REQ-1", "REQ-4"]);
  assert.deepEqual(
    parsed(withClass("Inspect", REVIEW)).criteria[1]?.evidence,
    "inspect"
  );

  assert.ok(
    findings(PLAN.replace("(REQ-1 · check)", "(REQ-1)")).includes(
      "defect criterion-evidence"
    )
  );

  assert.match(
    defectsOf(withClass("bogus"), "criterion-evidence")[0]?.message ?? "",
    /accepted classes are check, review, inspect/u
  );
});

test("a criterion takes only Review, Enforcement infeasibility and Integration beneath it", () => {
  for (const extra of [
    "  - Flavor: mint\n",
    "  - Review: artifact: x; scenario: y; pass: z\n  - Flavor: mint\n",
    "stray prose\n",
    "<details>\n",
  ]) {
    const source = withClass("inspect", `${REVIEW}${extra}`);
    const found = defectsOf(source, "criterion-format");

    const strayLine =
      source.split("\n").findIndex((line) => line.startsWith("- [SC2]")) +
      1 +
      `${REVIEW}${extra}`.trimEnd().split("\n").length;

    assert.deepEqual(
      found.map((item) => item.severity),
      ["defect"],
      extra
    );
    assert.match(
      found[0]?.message ?? "",
      /Unexpected line in Success Criteria.*commands go under ### Checks & Seams/u
    );
    assert.equal(found[0]?.line, strayLine, extra);
  }

  assert.equal(parsePlan(withClass("inspect", REVIEW)).ok, true);
});

test("a field above the first criterion is unexpected", () => {
  const heading = "## Success Criteria\n";

  const source = withClass("check").replace(
    heading,
    `${heading}\n  - Integration: spans\n`
  );

  const found = defectsOf(source, "criterion-format");

  assert.equal(found.length, 1);
  assert.match(found[0]?.message ?? "", /Unexpected line.*Integration: spans/u);
});

test("Review lines belong to inspect and review criteria only, and Enforcement infeasibility to review only", () => {
  const check = defectsOf(withClass("check", REVIEW), "criterion-format");

  assert.equal(check.length, 1);
  assert.match(check[0]?.message ?? "", /takes no Review: line/u);

  assert.ok(
    findings(withClass("inspect")).includes("warning criterion-review")
  );
  assert.ok(findings(withClass("review")).includes("warning criterion-review"));

  const infeasible = "  - Enforcement infeasibility: no deterministic check\n";

  assert.equal(
    defectsOf(withClass("review", REVIEW + infeasible), "criterion-format")
      .length,
    0
  );

  for (const evidence of ["check", "inspect"]) {
    assert.match(
      defectsOf(
        withClass(evidence, (evidence === "check" ? "" : REVIEW) + infeasible),
        "criterion-format"
      )[0]?.message ?? "",
      /takes no Enforcement infeasibility: line/u,
      evidence
    );
  }
});

const critical = (evidence: string) =>
  withClass(evidence, REVIEW).replace(
    "[SC2] Whole suite stays green",
    "[SC2] Recovery stays correct"
  );

test("a recovery criterion under review asks for an enforcement reason, and an inspected one does not", () => {
  assert.ok(
    findings(critical("review")).includes("warning criterion-critical-review")
  );
  assert.ok(
    !findings(critical("inspect")).includes("warning criterion-critical-review")
  );
});

test("an Integration field keeps a reason and a criterion that no task lists", () => {
  const spanning = (reason: string) =>
    PLAN.replace("| SC1, SC2 |", "| SC1 |").replace(
      "- [SC2] Whole suite stays green (REQ-1 · check)",
      `- [SC2] Whole suite stays green (REQ-1 · check)\n  - Integration: ${reason}`
    );

  const ok = parsePlan(spanning("spans every task."));

  assert.ok(ok.ok, JSON.stringify(ok));
  assert.equal(
    defectsOf(spanning(""), "task-criteria").some((item) =>
      /requires a reason/u.test(item.message)
    ),
    true
  );
  assert.equal(
    defectsOf(
      PLAN.replace(
        "- [SC2] Whole suite stays green (REQ-1 · check)",
        "- [SC2] Whole suite stays green (REQ-1 · check)\n  - Integration: both"
      ),
      "task-criteria"
    ).some((item) => /choose one/u.test(item.message)),
    true
  );
});

test("every Review line of a criterion is kept in order", () => {
  const first = "artifact: src/a.ts; scenario: read it; pass: it matches";
  const second = "artifact: src/b.ts; scenario: read it; pass: it matches";

  const [, criterion] = parsed(
    withClass(
      "inspect",
      `  - Review: ${first}
  - Review: ${second}
`
    )
  ).criteria;

  assert.deepEqual(criterion?.reviews, [first, second]);
  assert.deepEqual(parsed(PLAN).criteria[0]?.reviews, []);
});

const lineOf = (source: string, text: string) =>
  source.split("\n").findIndex((line) => line.includes(text)) + 1;

const reviewReports = (source: string) =>
  defectsOf(source, "criterion-review").map((item) => item.line);

test("each faulty Review line is reported at its own line wherever it stands", () => {
  const sound = "artifact: src/a.ts; scenario: read it; pass: it matches";
  const faulty = "artifact: src/a.ts; scenario: ; pass: it matches";

  const reviewed = (...reviews: string[]) =>
    withClass(
      "inspect",
      reviews.map((review) => `  - Review: ${review}\n`).join("")
    );

  const early = reviewed(faulty, sound);

  assert.deepEqual(reviewReports(early), [lineOf(early, faulty)]);
  assert.deepEqual(reviewReports(reviewed(sound, sound)), []);

  const both = reviewed(faulty, sound, "artifact: ; scenario: ; pass:");

  assert.deepEqual(reviewReports(both), [
    lineOf(both, faulty),
    ...[1, 2, 3].map(() => lineOf(both, "artifact: ; scenario")),
  ]);

  const missing = withClass("inspect");

  assert.deepEqual(reviewReports(missing), [lineOf(missing, "[SC2]")]);
});

// SECTION: Task graph and ownership

const TASKS = `# Shared contract with consumers

> **TL;DR:** consumers need one shared contract.
> **Parent:** \`governing.spec.md\` · sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
> **Decide:** none
> **Risk:** low — isolated modules
> **Scope:** src/

## Task Map

| ID | Title | Outcome | Prerequisites | Criteria |
| --- | --- | --- | --- | --- |
| T1 | Define the shared contract | Consumers share one exported withFields so they cannot drift. | none | SC1 |
| T2 | Read through the contract | The reader decodes records with the shared withFields. | T1 | SC2 |
| T3 | Write through the contract | The writer encodes records with the shared withFields and regenerates the docs. | T1 | SC3 |

## Proposed Changes

### T1 — Define the shared contract

#### [NEW] src/contract.ts
- Purpose: exports the shared withFields.

### T2 — Read through the contract
- Constraints: Preserve unknown fields.

#### [MODIFY] src/reader.ts
- Changes: decode with the contract.

### T3 — Write through the contract

#### [MODIFY] src/writer.ts
- Changes: encode with the contract.
#### [GENERATED] docs/contract.md
- Command: \`npm run docs\`
- Inputs: src/contract.ts, src/writer.ts, README.md

## Success Criteria

- [SC1] Contract exports the withFields (REQ-1 · check)
- [SC2] Reader consumes the contract (REQ-1 · check)
- [SC3] Writer consumes the contract (REQ-1 · check)
- [SC4] Reader and writer round-trip (REQ-1 · check)
  - Integration: spans reader and writer tasks.

## Agent Details

<details>
<summary>Writer constraints, checks & design traceability</summary>

### Checks & Seams
- \`node --test tests/contract.test.ts\`
- \`node --test tests/reader.test.ts\`
- \`node --test tests/writer.test.ts\`
- \`node --test tests/roundtrip.test.ts\`
- \`npm run lint\`

</details>
`;

test("parses tasks with summary, prerequisites, criteria, owned paths, and generated inputs", () => {
  const result = parsePlan(TASKS);
  assert.ok(result.ok, JSON.stringify(result));
  const { tasks } = result.plan;
  assert.deepEqual(
    tasks.map((task) => [
      task.id,
      task.title,
      task.prerequisites,
      task.criteria,
      task.paths,
    ]),
    [
      ["T1", "Define the shared contract", [], ["SC1"], ["src/contract.ts"]],
      ["T2", "Read through the contract", ["T1"], ["SC2"], ["src/reader.ts"]],
      [
        "T3",
        "Write through the contract",
        ["T1"],
        ["SC3"],
        ["src/writer.ts", "docs/contract.md"],
      ],
    ]
  );
  assert.equal(
    tasks[0]?.summary,
    "Consumers share one exported withFields so they cannot drift."
  );
  assert.deepEqual(tasks[1]?.constraints, ["Preserve unknown fields."]);
  assert.deepEqual(
    result.plan.changes.find(({ path }) => path === "docs/contract.md")?.inputs,
    ["src/contract.ts", "src/writer.ts", "README.md"]
  );
  assert.deepEqual(
    result.plan.changes.map((change) => change.path),
    ["src/contract.ts", "src/reader.ts", "src/writer.ts", "docs/contract.md"]
  );
});

test("task behaviour records visible bullets and excludes visuals", () => {
  const source = PLAN.replace(
    "### T1 — Cap fetch retries",
    [
      "### T1 — Cap fetch retries",
      "- The retry loop stops after three attempts.",
      "* Callers receive the final error.",
      "```mermaid",
      "graph LR",
      "  A --> B",
      "```",
      "<details>",
      "<summary>Old summary ignored</summary>",
      "",
      "- Hidden implementation detail.",
      "</details>",
      "- This bullet follows details and stays hidden.",
    ].join("\n")
  );

  const result = parsePlan(source);
  assert.ok(result.ok, JSON.stringify(result));
  assert.deepEqual(result.plan.tasks[0]?.behaviour, [
    "The retry loop stops after three attempts.",
    "Callers receive the final error.",
  ]);
  assert.ok(!result.warnings.some((item) => item.code === "task-behaviour"));

  const visualSource = PLAN.replace(
    "### T1 — Cap fetch retries",
    [
      "### T1 — Cap fetch retries",
      "- The retry loop stops after three attempts.",
      "",
      "| Attempt | Delay |",
      "| --- | --- |",
      "| 1 | 100ms |",
      "",
      "```mermaid",
      "flowchart LR",
      "  Attempt --> Exhausted",
      "```",
      "",
      "Text summary: Attempt sequence leading to exhaustion.",
    ].join("\n")
  );

  const visualResult = parsePlan(visualSource);
  assert.ok(visualResult.ok, JSON.stringify(visualResult));
  assert.deepEqual(visualResult.plan.tasks[0]?.behaviour, [
    "The retry loop stops after three attempts.",
  ]);
});

const sourceFor = (header: string) =>
  PLAN.replace(
    "### T1 — Cap fetch retries",
    `### T1 — Cap fetch retries\n${header}`
  );

const taskWarnings = (source: string) => {
  const result = parsePlan(source);
  assert.ok(result.ok, JSON.stringify(result));

  return result.warnings.filter((item) => item.code === "task-behaviour");
};

test("task behaviour: warns on hidden, missing, count-only, and placeholder bullets", () => {
  const cases: [string, string][] = [
    ["missing", ""],
    [
      "hidden only",
      "<details>\n<summary>Old summary ignored</summary>\n\n- Hidden implementation detail.\n</details>",
    ],
    ["file count", "- 3 files changed."],
    ["mixed file counts", "- 2 new files, 1 modified file"],
    ["file count with a code span path", "- 3 files changed `src/fetch.ts`"],
    ["placeholder", "- TBD"],
  ];

  for (const [name, header] of cases) {
    const warnings = taskWarnings(sourceFor(header));
    assert.equal(warnings.length, 1, name);
    assert.equal(warnings[0]?.severity, "warning", name);
  }

  assert.deepEqual(
    taskWarnings(
      sourceFor("- 2 files are compared by content before delivery")
    ),
    []
  );
  assert.deepEqual(
    taskWarnings(
      sourceFor("- 3 files changed before callers receive the terminal error")
    ),
    []
  );

  const rationale = parsePlan(
    sourceFor(
      "- Rationale: Callers receive the terminal error after retry exhaustion."
    )
  );

  assert.ok(rationale.ok, JSON.stringify(rationale));
  assert.deepEqual(rationale.plan.tasks[0]?.behaviour, [
    "Rationale: Callers receive the terminal error after retry exhaustion.",
  ]);

  const taskField = parsePlan(
    sourceFor("- Outcome: This machine field belongs in the Task Map.")
  );

  assert.ok(
    !taskField.ok && taskField.defects.some((item) => item.code === "task-map")
  );
  assert.ok(taskField.warnings.some((item) => item.code === "task-behaviour"));
  const prose = parsePlan(sourceFor("Visible prose remains valid."));
  assert.ok(prose.ok, JSON.stringify(prose));
  assert.deepEqual(prose.plan.tasks[0]?.behaviour, [
    "Visible prose remains valid.",
  ]);

  for (const misplaced of [
    "Prerequisites: T1",
    "  Prerequisites: T1",
    "  - Outcome: belongs in Task Map.",
    "**Outcome:** belongs in Task Map.",
    "* Criteria: SC1",
  ]) {
    const rejected = parsePlan(sourceFor(misplaced));
    assert.ok(
      !rejected.ok && rejected.defects.some((item) => item.code === "task-map"),
      misplaced
    );
  }

  const indentedBullet = parsePlan(
    sourceFor("  - Sub-bullet detail before fold.")
  );

  assert.ok(indentedBullet.ok, JSON.stringify(indentedBullet));
  assert.deepEqual(indentedBullet.plan.tasks[0]?.behaviour, [
    "Sub-bullet detail before fold.",
  ]);

  const emptySummary = parsePlan(sourceFor("Text summary:   "));
  assert.ok(
    !emptySummary.ok &&
      emptySummary.defects.some((item) => item.code === "task-map")
  );
});

test("missing Review: criterion defect template passes parseReview with no missing labels", () => {
  const source = PLAN.replace("(REQ-1 · check)", "(REQ-1 · review)").replace(
    "- `node --test tests/fetch.test.ts`\n- `npm test`\n- `npm run lint`",
    "- `node --test tests/fetch.test.ts`"
  );

  const result = parsePlan(source);
  assert.ok(result.ok, JSON.stringify(result));

  const defect = defined(
    result.warnings.find((item) => item.code === "criterion-review")
  );

  const template = defined(
    /Review: (?<template>.+?)\.$/u.exec(defect.message)?.groups?.["template"]
  );

  assert.deepEqual([...parseReview(template).named].toSorted(), [
    "artifact",
    "pass",
    "scenario",
  ]);
});

test("unfolded-section and glance-restates-task-map remain warnings", () => {
  const unfolded = parsePlan(
    PLAN.replace(
      "<details>\n<summary>Writer spec & file changes</summary>\n",
      ""
    ).replace("</details>\n\n## Key Decisions", "## Key Decisions")
  );

  assert.ok(unfolded.ok, JSON.stringify(unfolded));
  assert.ok(unfolded.warnings.some((item) => item.code === "unfolded-section"));
});

const T1_ROW =
  "| T1 | Define the shared contract | Consumers share one exported withFields so they cannot drift. | none | SC1 |";

const T2_ROW =
  "| T2 | Read through the contract | The reader decodes records with the shared withFields. | T1 | SC2 |";

const T3_ROW =
  "| T3 | Write through the contract | The writer encodes records with the shared withFields and regenerates the docs. | T1 | SC3 |";

const t2 = (from: string, to: string) =>
  TASKS.replace(T2_ROW, T2_ROW.replace(from, to));

test("each fault of the task graph, its map and its criteria is reported with its severity", () => {
  const outcome = "The reader decodes records with the shared withFields.";

  for (const [label, source, finding] of [
    [
      "a change outside every task",
      TASKS.replace(
        "## Proposed Changes\n",
        "## Proposed Changes\n\n#### [MODIFY] src/orphan.ts\n"
      ),
      "defect task-ownership",
    ],
    [
      "a malformed task heading",
      TASKS.replace("### T2 — Read through the contract", "### Reader — Read"),
      "defect task-heading",
    ],
    [
      "two sections of one task",
      TASKS.replace("### T3 — Write", "### T2 — Write"),
      "defect duplicate-id",
    ],
    [
      "two rows of one task",
      TASKS.replace(T2_ROW, `${T2_ROW}\n${T2_ROW}`),
      "defect duplicate-id",
    ],
    ["a section without a row", t2(T2_ROW, ""), "defect task-map"],
    [
      "a row without a section",
      TASKS.replace(T3_ROW, `${T3_ROW}\n| T9 | Extra | Extra. | none | SC1 |`),
      "defect task-map",
    ],
    [
      "two Task Map sections",
      TASKS.replace("## Task Map\n", "## Task Map\n\n## Task Map\n"),
      "defect task-map",
    ],
    [
      "map metadata in a task section",
      TASKS.replace(
        "### T1 — Define the shared contract\n",
        "### T1 — Define the shared contract\n- Criteria: SC1\n"
      ),
      "defect task-map",
    ],
    [
      "HTML in a task section",
      TASKS.replace(
        "### T1 — Define the shared contract\n",
        "### T1 — Define the shared contract\n<div>Other HTML</div>\n"
      ),
      "defect task-map",
    ],
    ["an empty prerequisite cell", t2("| T1 |", "|  |"), "defect task-map"],
    ["a blank prerequisite list", t2("| T1 |", "| , , |"), "defect task-map"],
    ["an empty outcome", t2(outcome, ""), "warning task-summary"],
    ["a placeholder outcome", t2(outcome, "TBD"), "warning task-summary"],
    ["a stock outcome", t2(outcome, "Same."), "warning task-summary"],
    [
      "an unknown prerequisite",
      t2("| T1 |", "| T9 |"),
      "warning missing-prerequisite",
    ],
    [
      "a prerequisite cycle",
      TASKS.replace(T1_ROW, T1_ROW.replace("| none |", "| T2 |")),
      "warning cycle",
    ],
    ["a criterion in two tasks", t2("SC2", "SC1"), "defect task-criteria"],
    ["an unknown criterion", t2("SC2", "SC2, SC9"), "defect task-criteria"],
    ["a task without criteria", t2("SC2", "none"), "defect task-criteria"],
    [
      "a criterion in no task",
      TASKS.replace("  - Integration: spans reader and writer tasks.\n", ""),
      "defect task-criteria",
    ],
    [
      "an integration criterion in a task",
      TASKS.replace(T3_ROW, T3_ROW.replace("SC3", "SC3, SC4")),
      "defect task-criteria",
    ],
  ] as const) {
    assert.notEqual(source, TASKS, label);
    assert.ok(findings(source).includes(finding), label);
  }
});

test("a Task Map criterion ID may be lowercase or backticked", () => {
  assert.deepEqual(
    parsed(TASKS.replace(T2_ROW, T2_ROW.replace("SC2", "sc2, `SC2`"))).tasks[1]
      ?.criteria,
    ["SC2"]
  );
});

test("generated Inputs are declared, repository-relative and written by a prerequisite task", () => {
  const inputs = (value: string) =>
    TASKS.replace("src/writer.ts, README.md", value);

  assert.ok(!findings(TASKS).includes("warning generated-inputs"));

  for (const [label, source] of [
    [
      "no Inputs line",
      TASKS.replace(
        "- Inputs: src/contract.ts, src/writer.ts, README.md\n",
        ""
      ),
    ],
    ["a path that escapes", inputs("src/writer.ts, ../outside.md")],
    [
      "a producer that is no prerequisite",
      inputs("src/writer.ts, src/reader.ts"),
    ],
    ["a case variant of that producer", inputs("src/writer.ts, src/Reader.ts")],
    [
      "a file that a prerequisite deletes",
      inputs("src/writer.ts, src/reader.ts")
        .replace("#### [MODIFY] src/reader.ts", "#### [DELETE] src/reader.ts")
        .replace(T3_ROW, T3_ROW.replace("| T1 |", "| T1, T2 |")),
    ],
  ] as const) {
    assert.ok(findings(source).includes("warning generated-inputs"), label);
  }

  assert.ok(
    !findings(
      inputs("src/writer.ts, src/reader.ts").replace(
        T3_ROW,
        T3_ROW.replace("| T1 |", "| T1, T2 |")
      )
    ).includes("warning generated-inputs"),
    "a producer that is a prerequisite"
  );
});

test("a task brief selects its own changes and criteria", () => {
  const result = parsePlan(TASKS);
  assert.ok(result.ok);
  const brief = selectTaskBrief(result.plan, "T1");
  assert.ok(brief);
  assert.deepEqual(
    brief.changes.map((change) => change.path),
    ["src/contract.ts"]
  );
  assert.deepEqual(
    brief.criteria.map((criterion) => criterion.id),
    ["SC1"]
  );
  assert.equal(selectTaskBrief(result.plan, "T9"), null);
});

// SECTION: Grouped DELETE and MODIFY headings and comma rejection

const DELETE_NOTE = "- Changes: remove the obsolete retry shims.";

const withDelete = (heading: string) =>
  PLAN.replace(
    "- Inputs: src/fetch.ts\n",
    `- Inputs: src/fetch.ts\n#### [DELETE] ${heading}\n${DELETE_NOTE}\n`
  );

const defectsOf = (source: string, code: string) => {
  const result = parsePlan(source);

  return [...(result.ok ? [] : result.defects), ...result.warnings].filter(
    (item) => item.code === code
  );
};

test("grouped delete headings share one comma and note grammar", () => {
  const source = withDelete("src/old-a.ts, src/old-b.ts");
  const plan = parsed(source);
  const deletes = plan.changes.filter((change) => change.action === "DELETE");

  const line =
    source.split("\n").findIndex((text) => text.startsWith("#### [DELETE]")) +
    1;

  assert.deepEqual(
    deletes.map((change) => change.path),
    ["src/old-a.ts", "src/old-b.ts"]
  );
  assert.deepEqual(
    deletes.map((change) => change.note),
    ["remove the obsolete retry shims.", "remove the obsolete retry shims."]
  );
  assert.deepEqual(
    deletes.map((change) => change.line),
    [line, line]
  );
  assert.ok(
    ["src/old-a.ts", "src/old-b.ts"].every(
      (path) => plan.tasks[0]?.paths.includes(path) === true
    )
  );

  const backticked = parsed(withDelete("`src/old-a.ts`, `src/old-b.ts`"));
  assert.deepEqual(
    backticked.changes
      .filter((change) => change.action === "DELETE")
      .map((change) => change.path),
    ["src/old-a.ts", "src/old-b.ts"]
  );

  assert.deepEqual(
    defectsOf(
      withDelete("src/old-a.ts, src/old-a.ts"),
      "duplicate-change-path"
    ).map((item) => item.message),
    ['Change path "src/old-a.ts" appears more than once.']
  );
  assert.deepEqual(
    defectsOf(
      withDelete("src/old-a.ts, src/fetch.ts"),
      "duplicate-change-path"
    ).map((item) => item.message),
    ['Change path "src/fetch.ts" appears more than once.']
  );

  const backtickedNew = PLAN.replace(
    "#### [NEW] tests/fetch.test.ts",
    "#### [NEW] `tests/fetch.test.ts`, `tests/other.test.ts`"
  );

  assert.deepEqual(
    defectsOf(backtickedNew, "change-heading").map((item) => item.message),
    [splitMessage("NEW", "`tests/fetch.test.ts`, `tests/other.test.ts`")]
  );

  const noPathSource = PLAN.replace(
    "#### [MODIFY] src/fetch.ts",
    "#### [MODIFY] src/fetch.ts, tests/fetch.test.ts\n- Changes: bundle the cap and its test.\n#### [MODIFY] src/fetch.ts"
  );

  assert.deepEqual(defectsOf(noPathSource, "change-heading"), []);
  assert.deepEqual(
    defectsOf(noPathSource, "duplicate-change-path").map(
      (item) => item.message
    ),
    [
      'Change path "src/fetch.ts" appears more than once.',
      'Change path "tests/fetch.test.ts" appears more than once.',
    ]
  );

  const soleSource = PLAN.replace(
    /#### \[MODIFY\][\s\S]*?- Inputs: src\/fetch\.ts\n/u,
    "#### [GENERATED] src/fetch.ts, docs/api.md\n- Command: `npm run docs`\n- Inputs: src/fetch.ts\n"
  );

  assert.deepEqual(
    defectsOf(soleSource, "change-heading").map((item) => item.message),
    [splitMessage("GENERATED", "src/fetch.ts, docs/api.md")]
  );
});

test("a file heading with text after its last path is refused", () => {
  for (const [heading, unread] of [
    ["src/a.ts and src/b.ts", "and src/b.ts"],
    ["src/a.ts (retry shim)", "(retry shim)"],
    ["`src/a.ts` - retry shim", "- retry shim"],
    ["src/a.ts, src/b.ts and src/c.ts", "and src/c.ts"],
  ] as const) {
    const [defect] = defectsOf(withDelete(heading), "change-heading");
    const message = defect?.message ?? "";

    assert.ok(message.includes(`"${unread}"`), heading);
    assert.match(message, /commas.*backtick.*fields/u);
  }

  const added = PLAN.replace(
    "#### [NEW] tests/fetch.test.ts",
    "#### [NEW] tests/fetch.test.ts and more"
  );

  assert.equal(defectsOf(added, "change-heading").length, 1);

  for (const heading of [
    "src/a.ts, src/b.ts",
    "`src/a b.ts`, `src/c.ts`",
    "src/a.ts, `src/b c.ts`",
  ]) {
    assert.deepEqual(
      defectsOf(withDelete(heading), "change-heading"),
      [],
      heading
    );
  }
});

const withOverlap = (list: string) =>
  PLAN.replace(
    "### T1 — Cap fetch retries\n",
    `### T1 — Cap fetch retries\n- Overlap: ${list} — shared\n`
  ).replace("#### [MODIFY] src/fetch.ts", "#### [MODIFY] `my - dir/a,b.ts`");

test("every path list of a plan keeps a backticked path with a space or a comma whole and reports the text that it does not read", () => {
  const readers = {
    heading: {
      code: "change-heading",
      source: (list: string) => withDelete(list),
      paths: (source: string) =>
        parsed(source)
          .changes.filter(({ action }) => action === "DELETE")
          .map(({ path }) => path),
    },
    Inputs: {
      code: "generated-inputs",
      source: (list: string) =>
        PLAN.replace("- Inputs: src/fetch.ts", `- Inputs: ${list}`),
      paths: (source: string) =>
        parsed(source).changes.find(({ action }) => action === "GENERATED")
          ?.inputs,
    },
    "Test paths": {
      code: "test-paths",
      source: (list: string) => withSeams(`- Test paths: ${list}\n`),
      paths: (source: string) => parsed(source).testPaths,
    },
  };

  for (const [name, { code, source, paths }] of Object.entries(readers)) {
    const listed = source("`my dir/x.ts`, `a,b.ts`, src/c.ts");

    assert.deepEqual(defectsOf(listed, code), [], name);
    assert.deepEqual(
      paths(listed),
      ["my dir/x.ts", "a,b.ts", "src/c.ts"],
      name
    );

    const [unread, ...more] = defectsOf(source("src/a.ts src/b.ts"), code);

    assert.ok(defined(unread).message.includes('"src/b.ts"'), name);
    assert.deepEqual(more, [], name);
  }

  assert.deepEqual(
    parsed(withOverlap("`my - dir/a,b.ts`")).tasks[0]?.overlaps.map(
      ({ path, reason }) => [path, reason]
    ),
    [["my - dir/a,b.ts", "shared"]]
  );

  for (const list of ["src/a.ts, src/b.ts", "src/a.ts src/b.ts"]) {
    assert.match(
      defectsOf(withOverlap(list), "task-overlap")[0]?.message ?? "",
      /requires/u,
      list
    );
  }
});

test("grouped modify headings own each path exactly like single-path headings", () => {
  const grouped = PLAN.replace(
    "#### [MODIFY] src/fetch.ts\n- Changes: add a retry counter to fetchWithRetry.",
    "#### [MODIFY] src/fetch.ts, `src/other.ts`\n- Changes: cap retries, in both modules."
  );

  const plan = parsed(grouped);
  const modifies = plan.changes.filter((change) => change.action === "MODIFY");

  assert.deepEqual(
    modifies.map((change) => change.path),
    ["src/fetch.ts", "src/other.ts"]
  );
  assert.deepEqual(
    modifies.map((change) => change.note),
    ["cap retries, in both modules.", "cap retries, in both modules."]
  );
  assert.deepEqual(plan.tasks[0]?.paths, [
    "src/fetch.ts",
    "src/other.ts",
    "tests/fetch.test.ts",
    "docs/api.md",
  ]);

  // Every grouped path takes the per-path duplicate, alias, invalid and excluded checks.
  const withGroup = (heading: string) =>
    PLAN.replace("#### [MODIFY] src/fetch.ts", `#### [MODIFY] ${heading}`);

  assert.deepEqual(
    defectsOf(
      withGroup("src/fetch.ts, src/fetch.ts"),
      "duplicate-change-path"
    ).map((item) => item.message),
    ['Change path "src/fetch.ts" appears more than once.']
  );
  assert.deepEqual(
    defectsOf(
      withGroup("src/fetch.ts, src/Fetch.ts"),
      "duplicate-change-path"
    ).map((item) => item.message),
    [
      'Change path "src/Fetch.ts" aliases "src/fetch.ts" on case-insensitive filesystems.',
    ]
  );
  assert.equal(
    defectsOf(withGroup("src/fetch.ts, ../escape.ts"), "invalid-change-path")
      .length,
    1
  );
  assert.deepEqual(
    defectsOf(
      withGroup("src/fetch.ts, .scratch/x.ts"),
      "change-path-excluded"
    ).map((item) => item.severity),
    ["warning"]
  );

  const overlapping = TASKS.replace(
    WRITER_ENTRY,
    "#### [MODIFY] src/writer.ts, src/shared.ts\n- Changes: encode with the contract.\n"
  ).replace(
    READER_ENTRY,
    `${READER_ENTRY}#### [MODIFY] src/shared.ts\n- Changes: add the reader lookup table.\n`
  );

  assert.deepEqual(overlapHeads(overlapping), [
    'Tasks T2 and T3 both write "src/shared.ts"',
  ]);
});

// SECTION: Task tier

test("task tier is optional, case-insensitive and defect-checked", () => {
  const withTier = (...lines: string[]) =>
    PLAN.replace(
      "### T1 — Cap fetch retries\n",
      `### T1 — Cap fetch retries\n${lines.map((line) => `- ${line}\n`).join("")}`
    );

  assert.equal(parsed(PLAN).tasks[0]?.tier, undefined);
  assert.equal("tier" in defined(parsed(PLAN).tasks[0]), false);
  assert.equal(parsed(withTier("Tier: utility")).tasks[0]?.tier, "utility");
  assert.equal(parsed(withTier("tier: CODING")).tasks[0]?.tier, "coding");
  assert.deepEqual(parsed(withTier("Tier: utility")).tasks[0]?.behaviour, []);

  // A folded Tier bullet reads like a folded Constraints bullet.
  assert.equal(
    parsed(
      PLAN.replace(
        "<summary>Writer spec & file changes</summary>\n",
        "<summary>Writer spec & file changes</summary>\n\n- Tier: utility\n"
      )
    ).tasks[0]?.tier,
    "utility"
  );

  for (const lines of [
    ["Tier: fast"],
    ["Tier:"],
    ["Tier: utility", "Tier: coding"],
    ["Tier: utility", "Tier: utility"],
  ]) {
    const result = parsePlan(withTier(...lines));

    assert.ok(
      !result.ok && result.defects.some((item) => item.code === "task-tier"),
      lines.join(" / ")
    );
  }
});

// SECTION: Cross-task overlap

const READER_ENTRY =
  "#### [MODIFY] src/reader.ts\n- Changes: decode with the contract.\n";

const WRITER_ENTRY =
  "#### [MODIFY] src/writer.ts\n- Changes: encode with the contract.\n";

/** T2 and T3 both require only T1, so a path they share has no Requires path between them. */
const overlapPlan = (writerPath = "src/shared.ts", writerHeader = "") =>
  TASKS.replace(
    READER_ENTRY,
    `${READER_ENTRY}#### [MODIFY] src/shared.ts\n- Changes: add the reader lookup table.\n`
  )
    .replace(
      WRITER_ENTRY,
      `${WRITER_ENTRY}#### [MODIFY] ${writerPath}\n- Changes: add the writer lookup table.\n`
    )
    .replace(
      "### T3 — Write through the contract",
      `### T3 — Write through the contract${writerHeader}`
    );

const okPlan = (source: string) => {
  const result = parsePlan(source);
  assert.ok(result.ok, JSON.stringify(result));

  return result;
};

/** Each overlap warning up to its advice: the two tasks and the shared path. */
const overlapHeads = (source: string) =>
  okPlan(source)
    .warnings.filter((item) => item.code === "overlap")
    .map(({ message }) => message.split(" with no ")[0]);

test("cross-task overlap warns only for unjustified shared writes", () => {
  const result = okPlan(overlapPlan());
  assert.deepEqual(overlapHeads(overlapPlan()), [
    'Tasks T2 and T3 both write "src/shared.ts"',
  ]);
  assert.deepEqual(
    result.plan.changes
      .filter((change) => change.path === "src/shared.ts")
      .map((change) => change.note),
    ["add the reader lookup table.", "add the writer lookup table."]
  );
  assert.deepEqual(
    selectTaskBrief(result.plan, "T2")?.changes.map((change) => change.note),
    ["decode with the contract.", "add the reader lookup table."]
  );
  assert.deepEqual(
    selectTaskBrief(result.plan, "T3")?.changes.map((change) => change.note),
    ["encode with the contract.", "add the writer lookup table.", ""]
  );
  assert.deepEqual(overlapHeads(overlapPlan("src/Shared.ts")), [
    'Tasks T2 and T3 both write "src/shared.ts" (as "src/Shared.ts" in T3)',
  ]);

  const justified = okPlan(
    overlapPlan(
      "src/shared.ts",
      "\n- Overlap: `src/shared.ts` — both lookup tables live in one module."
    )
  );

  assert.ok(justified.warnings.every((item) => item.code !== "overlap"));
  assert.deepEqual(
    overlapHeads(
      overlapPlan(
        "src/shared.ts",
        "\n- Overlap: src/Shared.ts — case variants name one file."
      )
    ),
    []
  );
  assert.deepEqual(justified.plan.tasks[2]?.overlaps, [
    {
      path: "src/shared.ts",
      reason: "both lookup tables live in one module.",
      line: 33,
    },
  ]);
  assert.equal(
    justified.plan.tasks[2]?.summary,
    "The writer encodes records with the shared withFields and regenerates the docs."
  );
  assert.ok(
    findings(
      overlapPlan("src/shared.ts", "\n- Overlap: src/shared.ts")
    ).includes("warning task-overlap"),
    "missing reason"
  );
  assert.ok(
    findings(
      overlapPlan(
        "src/shared.ts",
        "\n- Overlap: src/reader.ts — not written here."
      )
    ).includes("warning task-overlap"),
    "unowned path"
  );

  // The duplicate-path defect stays within one task and Overlap never excuses a same-task repeat.
  const repeated = TASKS.replace(
    WRITER_ENTRY,
    `${WRITER_ENTRY}#### [MODIFY] src/writer.ts\n- Changes: also log each encode.\n`
  );

  assert.deepEqual(
    defectsOf(repeated, "duplicate-change-path").map((item) => item.message),
    ['Change path "src/writer.ts" appears more than once.']
  );

  const aliased = TASKS.replace(
    WRITER_ENTRY,
    `${WRITER_ENTRY}#### [MODIFY] src/Writer.ts\n- Changes: also log each encode.\n`
  );

  assert.deepEqual(
    defectsOf(aliased, "duplicate-change-path").map((item) => item.message),
    [
      'Change path "src/Writer.ts" aliases "src/writer.ts" on case-insensitive filesystems.',
    ]
  );

  const excused = repeated.replace(
    "### T3 — Write through the contract",
    "### T3 — Write through the contract\n- Overlap: src/writer.ts — same task."
  );

  assert.ok(
    findings(excused).includes("defect duplicate-change-path"),
    "Overlap does not excuse a same-task repeat"
  );

  // Reference-only paths (prose, comments, criteria lists) never count for overlap.
  const source = TASKS.replace(
    "| T2 | Read through the contract | The reader decodes records with the shared withFields. | T1 | SC2 |",
    "| T2 | Read through the contract | The reader decodes records that `src/writer.ts` encodes. | T1 | SC2 |"
  )
    .replace(
      READER_ENTRY,
      "#### [MODIFY] src/reader.ts\n- Changes: decode with the contract; mirror `src/writer.ts`.\n<!-- #### [MODIFY] src/writer.ts -->\n"
    )
    .replace(
      "- [SC4] Reader and writer round-trip (REQ-1 · check)",
      "- [SC4] Reader and writer round-trip through src/reader.ts and src/writer.ts (REQ-1 · check)"
    );

  assert.ok(source.includes("through src/reader.ts and src/writer.ts"));

  assert.deepEqual(overlapHeads(source), []);

  const directSource = TASKS.replace(
    READER_ENTRY,
    `${READER_ENTRY}#### [MODIFY] src/contract.ts\n- Changes: add the reader decode hook.\n`
  );

  assert.deepEqual(overlapHeads(directSource), []);

  const transitiveSource = TASKS.replace(
    "| T3 | Write through the contract | The writer encodes records with the shared withFields and regenerates the docs. | T1 | SC3 |",
    "| T3 | Write through the contract | The writer encodes records with the shared withFields and regenerates the docs. | T2 | SC3 |"
  ).replace(
    WRITER_ENTRY,
    `${WRITER_ENTRY}#### [MODIFY] src/contract.ts\n- Changes: add the writer encode hook.\n`
  );

  assert.deepEqual(overlapHeads(transitiveSource), []);
});

// SECTION: Seams

const seamWarnings = (source: string) =>
  okPlan(source).warnings.filter((item) => item.code === "missing-seams");

const withSeams = (declaration: string) =>
  PLAN.replace("### Checks & Seams\n", `### Checks & Seams\n${declaration}`);

test("seam advisory parses declarations, rejecting decoys and empty declarations while permitting explicit none", () => {
  for (const source of [
    PLAN,
    withSeams("- Seams:\n"),
    withSeams("- Seams: ``, ,\n"),
  ]) {
    const warnings = seamWarnings(source);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0]?.severity, "warning");
    assert.equal(
      warnings[0]?.line,
      source.split("\n").indexOf("### Checks & Seams") + 1
    );
    assert.match(warnings[0]?.message ?? "", /Seams:.*none/u);
  }

  for (const declaration of [
    "```text\n- Seams: none\n```\n",
    "<!--\n- Seams: none\n-->\n",
    "> - Seams: none\n",
  ]) {
    assert.equal(seamWarnings(withSeams(declaration)).length, 1);
  }

  // Only the `### Checks & Seams` subsection of Agent Details declares seams.
  for (const heading of ["## Runtime Scenarios\n", "### Constraints\n"]) {
    assert.equal(
      seamWarnings(PLAN.replace(heading, `${heading}- Seams: none\n`)).length,
      1,
      heading
    );
  }

  assert.equal(
    seamWarnings(
      PLAN.replace(
        "## Key Decisions & Assumptions\n",
        "## Key Decisions & Assumptions\n- Seams: none\n"
      )
    ).length,
    1
  );

  for (const declaration of [
    "- Seams: none\n",
    "* seams: NoNe\n",
    "- Seams: `tests/fetch.test.ts`\n",
    '- Seams: `tests/fetch.test.ts`, `node --test --test-name-pattern="a,b" tests/e2e.test.ts`\n',
  ]) {
    assert.deepEqual(seamWarnings(withSeams(declaration)), []);
  }
});

test("Test paths declares safe relative test paths, flags an unsafe one at its line and stays absent when undeclared", () => {
  assert.equal("testPaths" in parsed(PLAN), false);

  const declared = withSeams(
    "- Test paths: `tests/unit`, tests/e2e/fetch.test.ts\n- Seams: none\n"
  );

  assert.deepEqual(parsed(declared).testPaths, [
    "tests/unit",
    "tests/e2e/fetch.test.ts",
  ]);
  assert.deepEqual(seamWarnings(declared), []);
  assert.equal(
    "testPaths" in parsed(withSeams("- Test paths:\n- Seams: none\n")),
    false
  );

  for (const unsafe of ["../outside.test.ts", "/abs/tests", "C:/tests"]) {
    const source = withSeams(`- Test paths: tests/ok, ${unsafe}\n`);
    const found = defectsOf(source, "invalid-change-path");

    assert.equal(found.length, 1, unsafe);
    assert.equal(
      found[0]?.line,
      source.split("\n").findIndex((row) => row.startsWith("- Test paths:")) + 1
    );
    assert.match(found[0]?.message ?? "", /^Invalid test path: /u);
  }
});

test("a note, a stray comma or an unclosed backtick in Test paths warns, keeps the other paths and leaves the plan readable", () => {
  for (const [list, paths] of [
    ["`a.test.ts` (unit), `b.test.ts` (e2e)", ["a.test.ts", "b.test.ts"]],
    ["`a.test.ts` — unit", ["a.test.ts"]],
    ["a.test.ts, , b.test.ts,", ["a.test.ts", "b.test.ts"]],
    ["a.test.ts, `b.test.ts, c.test.ts", ["a.test.ts", "c.test.ts"]],
  ] as const) {
    const source = withSeams(`- Test paths: ${list}\n`);

    assert.deepEqual(parsed(source).testPaths, paths, list);
    assert.ok(defectsOf(source, "test-paths").length > 0, list);
  }
});

test("seam advisory counts only check criteria", () => {
  const reviewOnly = PLAN.replaceAll(" · check)\n", ` · review)\n${REVIEW}`);

  assert.notEqual(reviewOnly, PLAN);
  assert.deepEqual(seamWarnings(reviewOnly), []);

  const laterCheck = PLAN.replace(
    "- [SC1] Fetch stops after three attempts (REQ-1 · check)\n",
    `- [SC1] Fetch stops after three attempts (REQ-1 · review)\n${REVIEW}`
  );

  assert.notEqual(laterCheck, PLAN);
  assert.equal(seamWarnings(laterCheck).length, 1);
});

// SECTION: Declared tests

test("test path patterns accept test files and reject look-alikes", () => {
  for (const path of [
    "test_x.py",
    "pkg/x_unit_test.go",
    "tests/x.rs",
    "tests/test_x_unit.py",
    "src/x.unit.test.ts",
    "src/__tests__/x.ts",
    "spec/x_spec.rb",
    "Cart.Tests/Setup.cs",
    "src/CartTests.cs",
    "AppTests/Cart.swift",
  ]) {
    assert.ok(isTestPath(path), path);
  }

  for (const path of [
    "src/testing.ts",
    "src/contest.ts",
    "src/latest/x.ts",
    "src/PodSpec.java",
    "docs/spec.md",
    ".github/workflows/test.yml",
    "tools/optimise-tests/run.ts",
  ]) {
    assert.ok(!isTestPath(path), path);
  }
});

const orderDefects = (source: string) =>
  parsePlan(source).warnings.filter((item) => item.code === "section-order");

// SECTION: Section order and Task Map

test("plan lint names each section that is out of the template order and allows absent optional ones", () => {
  const criteria = PLAN.slice(
    PLAN.indexOf("## Success Criteria"),
    PLAN.indexOf("## Runtime Scenarios")
  );

  const criteriaFirst = PLAN.replace(criteria, "").replace(
    "## Key Decisions & Assumptions",
    `${criteria}## Key Decisions & Assumptions`
  );

  const oldOrder = PLAN.replace(
    "## Proposed Changes\n",
    "## Background\n- Retries loop today.\n\n## Proposed Changes\n"
  ).replace(
    "## Review Findings",
    "## Out of Scope\n- Backoff.\n\n## Review Findings"
  );

  assert.deepEqual(
    orderDefects(criteriaFirst).map((item) => item.line),
    [criteriaFirst.split("\n").indexOf("## Key Decisions & Assumptions") + 1]
  );
  assert.deepEqual(
    orderDefects(oldOrder).map((item) => item.line),
    ["## Background", "## Out of Scope"].map(
      (heading) => oldOrder.split("\n").lastIndexOf(heading) + 1
    )
  );
  assert.match(
    defined(orderDefects(oldOrder)[0]).message,
    /Move "## Background" before "## Task Map"/u
  );

  const full = PLAN.replace(
    "## Task Map\n",
    "## Background\n- Retries loop today.\n\n## Task Map\n"
  ).replace(
    "## Success Criteria",
    "## Out of Scope\n- Backoff.\n\n## Rollback & Blast Radius\n- Revert the helper.\n\n## Success Criteria"
  );

  assert.deepEqual(orderDefects(full), []);
  assert.deepEqual(orderDefects(PLAN), []);
});

test("escaped pipes of a Task Map row are read as text and stay escaped in the writer's row", () => {
  const row =
    "| T1 | Cap \\| fetch retries | Stop `fetch\\|retry` after three attempts | none | SC1, SC2 |";

  const result = parsePlan(
    PLAN.replace(
      "| T1 | Cap fetch retries | Fetch stops retrying after three attempts so callers fail fast. | none | SC1, SC2 |",
      row
    ).replace("### T1 — Cap fetch retries", "### T1 — Cap | fetch retries")
  );

  assert.ok(result.ok, JSON.stringify(result));
  const task = defined(result.plan.tasks[0]);
  assert.equal(task.title, "Cap | fetch retries");
  assert.equal(task.summary, "Stop `fetch|retry` after three attempts");
  assert.ok(writerPlanContext(result.plan, "T1").includes(row));
});

// SECTION: writer slice of the shared plan context

const SLICE_SECTIONS = [
  "## At a Glance\n- **What:** glance-mark\n",
  "## Background\n- background-mark\n",
  // The fenced `## ` line is no heading, so it stays inside the section.
  "## Key Interfaces & Data\n```text\n## fenced-mark\n```\n- interface-mark `a\\|b`  \n- tail-mark\n",
  "## Key Decisions & Assumptions\n- decision-mark\n- open-mark\n",
  "## Out of Scope\n- out-of-scope-mark\n",
].join("\n");

const T4_ROW =
  "| T4 | Round trip | Reader and writer round-trip. | T3, T2 | SC5 |";

/** T1 is the root, T2 and T3 follow T1, and T4 follows T3 and T2 (listed in reverse). */
const slicePlan = () =>
  overlapPlan()
    .replace("## Task Map", `${SLICE_SECTIONS}\n## Task Map`)
    .replace(/(?<row>\| T3 \| [^\n]*\|)\n/u, `$<row>\n${T4_ROW}\n`)
    .replace(
      "  - Integration: spans reader and writer tasks.\n",
      "  - Integration: spans reader and writer tasks.\n- [SC5] Round trip is pinned (REQ-1 · check)\n"
    )
    .replace(
      "## Success Criteria",
      "### T4 — Round trip\n\n#### [NEW] tests/roundtrip.test.ts\n- Purpose: pins the round trip.\n\n## Success Criteria"
    )
    .replace(
      "### Checks & Seams\n",
      "### Constraints\n- constraint-mark\n\n### Checks & Seams\n"
    );

const mapRows = (context: string) =>
  context.split("\n").filter((line) => /^\| T\d /u.test(line));

test("writer plan context: shared sections, then the task, prerequisite and dependent rows, and nothing else", () => {
  const source = slicePlan();
  const plan = parsed(source);

  const context = writerPlanContext(plan, "T2");

  for (const kept of [
    "glance-mark",
    "interface-mark",
    "fenced-mark",
    "constraint-mark",
  ]) {
    assert.ok(context.includes(kept), kept);
  }

  for (const omitted of [
    "background-mark",
    "decision-mark",
    "open-mark",
    "out-of-scope-mark",
    "## Proposed Changes",
    "Preserve unknown fields.",
    "# Shared contract with consumers",
    "TL;DR",
    "### Checks & Seams",
    "npm run lint",
    "<details>",
    "<summary>",
  ]) {
    assert.ok(!context.includes(omitted), omitted);
  }

  const order = [
    "## At a Glance",
    "## Key Interfaces & Data",
    "### Constraints",
    "## Task Map",
  ].map((heading) => context.indexOf(heading));

  assert.deepEqual(
    order,
    order.toSorted((a, b) => a - b)
  );
  assert.ok(order.every((index) => index >= 0));
  assert.ok(
    context.includes(
      "| ID | Title | Outcome | Prerequisites | Criteria |\n| --- | --- | --- | --- | --- |\n"
    )
  );
});

test("writer plan context: each task selects direct prerequisites and dependents only, in authored row order", () => {
  const plan = parsed(slicePlan());

  const ids = (task: string) =>
    mapRows(writerPlanContext(plan, task)).map((row) =>
      defined(row.split(" | ")[0]).replace("| ", "")
    );

  assert.deepEqual(ids("T1"), ["T1", "T2", "T3"], "T4 is no direct dependent");
  assert.deepEqual(ids("T2"), ["T1", "T2", "T4"]);
  assert.deepEqual(ids("T3"), ["T1", "T3", "T4"]);
  assert.deepEqual(
    ids("T4"),
    ["T2", "T3", "T4"],
    "authored order, not prerequisite order"
  );
});

test("writer plan context: authored section and row bytes survive", () => {
  const source = slicePlan();
  const plan = parsed(source);
  const context = writerPlanContext(plan, "T3");

  for (const section of [
    "## At a Glance\n- **What:** glance-mark",
    "## Key Interfaces & Data\n```text\n## fenced-mark\n```\n- interface-mark `a\\|b`  \n- tail-mark",
    "### Constraints\n- constraint-mark",
  ]) {
    assert.ok(source.includes(section), `source holds ${section}`);
    assert.ok(context.includes(section), `context holds ${section}`);
  }

  for (const row of source
    .split("\n")
    .filter((line) => /^\| T[134] /u.test(line))) {
    assert.ok(context.includes(row), row);
  }
});

test("writer plan context: a plan without a shared section omits it and a CRLF source reads like LF", () => {
  const source = slicePlan().replace(
    /### Constraints\n- constraint-mark\n\n/u,
    ""
  );

  const context = writerPlanContext(parsed(source), "T1");
  assert.ok(!context.includes("### Constraints"));
  assert.ok(context.includes("## At a Glance"));
  assert.equal(
    parsed(PLAN.replace("- Keep fetch calls idempotent.\n", "")).sharedContext,
    "",
    "an empty Constraints subsection adds nothing"
  );

  assert.equal(
    writerPlanContext(parsed(slicePlan().replaceAll("\n", "\r\n")), "T2"),
    writerPlanContext(parsed(slicePlan()), "T2")
  );
});

test("an unescaped pipe inside inline code of a Task Map row is a defect", () => {
  const malformed = parsePlan(
    TASKS.replace(
      "The reader decodes records with the shared withFields.",
      "The reader decodes `records|withFields` with the shared withFields."
    )
  );

  assert.ok(
    !malformed.ok &&
      malformed.defects.some(
        (item) =>
          item.code === "task-map" &&
          item.message.includes("exactly five cells")
      ),
    JSON.stringify(malformed)
  );
});

test("Task Map rows join by ID and keep file selection tied to H3 source lines", () => {
  const source = TASKS.replace(
    "| T1 | Define the shared contract | Consumers share one exported withFields so they cannot drift. | none | SC1 |\n| T2 | Read through the contract | The reader decodes records with the shared withFields. | T1 | SC2 |\n| T3 | Write through the contract | The writer encodes records with the shared withFields and regenerates the docs. | T1 | SC3 |",
    [
      "| T3 | Write through the contract | The writer encodes records with the shared withFields and regenerates the docs. | T1 | SC3 |",
      "| T1 | Define the shared contract | Consumers share one exported withFields so they cannot drift. | none | SC1 |",
      "| T2 | Read through the contract | The reader decodes records with the shared withFields. | T1 | SC2 |",
    ].join("\n")
  ).replace(
    "### T1 — Define the shared contract",
    "### T1 — Define the shared contract\n- Constraints: Keep the exported name stable."
  );

  const plan = parsed(source);
  assert.deepEqual(
    plan.tasks.map(({ id }) => id),
    ["T3", "T1", "T2"]
  );
  assert.equal(
    plan.tasks.find(({ id }) => id === "T2")?.line,
    source.split("\n").indexOf("### T2 — Read through the contract") + 1
  );
  assert.deepEqual(
    selectTaskBrief(plan, "T2")?.changes.map(({ path }) => path),
    ["src/reader.ts"]
  );
  assert.deepEqual(plan.tasks.find(({ id }) => id === "T2")?.constraints, [
    "Preserve unknown fields.",
  ]);
});

test("a Task Map row of the wrong width is reported at its line", () => {
  const row = "| T1 | Cap fetch retries | outcome | none |";
  const source = PLAN.replace(/^\| T1 .*$/mu, row);

  assert.ok(
    defectsOf(source, "task-map").some(
      (item) => item.line === source.split("\n").indexOf(row) + 1
    )
  );
});

test("unmapped task sections keep graph diagnostics on the Task Map", () => {
  const row =
    "| T2 | Read through the contract | The reader decodes records with the shared withFields. | T1 | SC2 |";

  const source = TASKS.replace(`${row}\n`, "");
  const result = parsePlan(source);
  assert.ok(!result.ok, JSON.stringify(result));
  assert.deepEqual(
    result.defects
      .filter(({ message }) => message.startsWith("Task T2"))
      .map(({ code }) => code),
    ["task-map"]
  );
  assert.ok(
    result.defects.some(
      ({ code, message }) =>
        code === "task-criteria" &&
        message.includes("SC2") &&
        message.includes("Task Map row")
    )
  );

  const withoutChanges = parsePlan(
    source.replace(
      "#### [MODIFY] src/reader.ts\n- Changes: decode with the contract.\n",
      ""
    )
  );

  assert.ok(
    !withoutChanges.ok &&
      withoutChanges.defects.some(
        ({ code, message }) =>
          code === "task-ownership" &&
          message === "Task T2 owns no file change."
      )
  );
});

test("plan summary: Parent rejects invalid pins (user request, unsuffixed)", () => {
  assert.ok(parsePlan(PLAN).ok);
  assert.ok(
    parsePlan(
      PLAN.replace(
        /`governing.spec.md` · sha256:a{64}/u,
        "`governing.design.md` · I01"
      )
    ).ok
  );

  for (const parent of [
    "user request",
    `\`notes.txt\` · sha256:${"a".repeat(64)}`,
    `governing.spec.md · sha256:${"a".repeat(64)}`,
  ]) {
    assert.ok(
      findings(
        PLAN.replace(/`governing.spec.md` · sha256:a{64}/u, parent)
      ).includes("warning summary-label"),
      parent
    );
  }
});

test("a criterion without valid requirement IDs gets one warning", () => {
  for (const value of [
    "(· check)",
    "(  · check)",
    "(REQ-1, DEC-1 · check)",
    "(REQ-x · check)",
    "(REQ-1,, REQ-2 · check)",
  ]) {
    const source = PLAN.replace("(REQ-1 · check)", value);
    assert.notEqual(source, PLAN, value);
    assert.deepEqual(
      defectsOf(source, "missing-satisfies").map((item) => item.severity),
      ["warning"],
      value
    );
  }
});

/** Opens every fold, as a reader does; `<details open>` must parse like `<details>`. */
const opened = (source: string) =>
  source.replaceAll("<details>", "<details open>");

const stripLines = (value: unknown) =>
  parseJson(
    JSON.stringify(value, (key, item: unknown) =>
      key === "line" || key === "source" ? undefined : item
    ),
    jsonValue
  );

test("a plan without At a Glance warns", () => {
  assert.ok(findings(PLAN).includes("warning missing-section"));
  assert.ok(
    !findings(
      PLAN.replace("## Task Map", "## At a Glance\n- Result.\n\n## Task Map")
    ).includes("warning missing-section")
  );
});

test("open folds and callouts leave the parsed contract unchanged", () => {
  const wrappedSource = opened(readable()).replace(
    "## Task Map",
    "> [!NOTE]\n> User context.\n\n## Task Map"
  );

  const plain = parsed(readable());
  const wrapped = parsed(wrappedSource);

  for (const key of ["tasks", "changes", "criteria"] as const) {
    assert.deepEqual(stripLines(wrapped[key]), stripLines(plain[key]));
  }
});

// SECTION: Fresh-reader layout

/** A plan in fresh-reader order: visible behaviour first, worker detail and automated commands folded. */
const foldedPlan = () =>
  [
    "# Add retry budget",
    "",
    "> **Parent:** `governing.spec.md` · sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "> **Decide:** none",
    "> **Risk:** low — isolated helper",
    "> **Scope:** src/",
    "",
    "## At a Glance",
    "- **What:** Fetch stops retrying after three attempts.",
    "",
    "```mermaid",
    "flowchart LR",
    "  Caller --> Fetch",
    "```",
    "",
    "## Background",
    "- Fetch retries forever today.",
    "",
    "## Task Map",
    "",
    "| ID | Title | Outcome | Prerequisites | Criteria |",
    "| --- | --- | --- | --- | --- |",
    "| T1 | Cap fetch retries | Fetch stops retrying so callers fail fast. | none | SC1 |",
    "| T2 | Document the cap | The docs state the cap. | none | SC2 |",
    "",
    "## Key Interfaces & Data",
    "- `fetchWithRetry(url, { attempts })` returns the final response.",
    "",
    "## Proposed Changes",
    "",
    "### T1 — Cap fetch retries",
    "- Fetch stops after three attempts.",
    "",
    "<details>",
    "<summary>Writer spec & file changes</summary>",
    "",
    "- Constraints: Keep the public API.",
    "- Overlap: src/shared.ts — T2 also names the cap there.",
    "- #### [MODIFY] src/fetch.ts",
    "  - Changes: add a retry counter.",
    "- #### [MODIFY] src/shared.ts",
    "  - Changes: export the cap constant.",
    "",
    "</details>",
    "",
    "### T2 — Document the cap",
    "- The docs state the three-attempt cap.",
    "",
    "<details>",
    "<summary>Writer spec & file changes</summary>",
    "",
    "- Constraints: Match the shipped cap.",
    "- #### [MODIFY] src/shared.ts",
    "  - Changes: document the cap constant.",
    "",
    "</details>",
    "",
    "## Key Decisions & Assumptions",
    "- Cap at three attempts (user).",
    "- Assume callers never retry themselves.",
    "",
    "## Success Criteria",
    "",
    "- [SC1] Fetch stops after three attempts (REQ-1 · check)",
    "- [SC2] The docs state the cap (REQ-1 · check)",
    "",
    "## Runtime Scenarios",
    "",
    "- Observe the retry logs.",
    "",
    "## Agent Details",
    "",
    "<details>",
    "<summary>Writer constraints, checks & design traceability</summary>",
    "",
    "### Constraints",
    "",
    "- Keep the retry loop synchronous.",
    "",
    "### Checks & Seams",
    "",
    "- Seams: `tests/fetch.test.ts`",
    "- `node --test tests/fetch.test.ts`",
    "- `node --test tests/docs.test.ts`",
    "- `npm run lint`",
    "",
    "### Design Traceability",
    "",
    "- Approved revision: none",
    "",
    "</details>",
    "",
    "## Review Findings & Resolutions",
    "*No reviews conducted yet.*",
    "",
  ].join("\n");

test("a plan in the template order with folded worker detail parses without a finding", () => {
  const result = parsePlan(foldedPlan());
  assert.ok(result.ok, JSON.stringify(result));
  assert.deepEqual(
    result.warnings.map((item) => item.code),
    []
  );

  const [first, second] = result.plan.tasks;

  assert.deepEqual(first?.behaviour, ["Fetch stops after three attempts."]);
  assert.deepEqual(first?.constraints, ["Keep the public API."]);
  assert.deepEqual(first?.overlaps, [
    {
      path: "src/shared.ts",
      reason: "T2 also names the cap there.",
      line: 38,
    },
  ]);
  assert.deepEqual(first?.paths, ["src/fetch.ts", "src/shared.ts"]);
  assert.deepEqual(second?.constraints, ["Match the shipped cap."]);
  assert.deepEqual(result.plan.checks, [
    "node --test tests/fetch.test.ts",
    "node --test tests/docs.test.ts",
    "npm run lint",
  ]);

  assert.deepEqual(result.plan.traceability, { "Approved revision": "none" });
});

// SECTION: Plan lint without catch-22 states

test("Checks & Seams lists each command once and keeps the none reason for plans with no check criterion", () => {
  const twice = PLAN.replace(
    "- `npm run lint`\n",
    "- `npm run lint`\n- `npm run lint`\n"
  );

  assert.notEqual(twice, PLAN);

  const repeated = defectsOf(twice, "checks-command");
  assert.equal(repeated.length, 1);
  assert.match(repeated[0]?.message ?? "", /listed twice/u);
  assert.equal(
    repeated[0]?.line,
    twice.split("\n").lastIndexOf("- `npm run lint`") + 1
  );

  for (const dropped of [
    "- `npm run lint` (slow)",
    "* `npm run lint`",
    "  - `npm run lint`",
    "- `npm run lint` and `npm test`",
    "- npm run lint",
  ]) {
    const unread = PLAN.replace("- `npm run lint`", dropped);
    assert.notEqual(unread, PLAN);
    assert.match(
      defectsOf(unread, "checks-command")[0]?.message ?? "",
      /Unexpected bullet/u,
      dropped
    );
  }

  const noCommands = PLAN.replace(
    "- `node --test tests/fetch.test.ts`\n- `npm test`\n- `npm run lint`\n",
    ""
  );

  assert.notEqual(noCommands, PLAN);
  assert.match(
    defectsOf(noCommands, "checks-command")[0]?.message ?? "",
    /requires a command or - None:/u,
    "a check criterion with no command and no reason has no way to be proven"
  );

  const none = noCommands.replace(
    "### Checks & Seams\n",
    "### Checks & Seams\n- None: nothing here runs a tool.\n"
  );

  const beside = defectsOf(none, "checks-command");
  assert.equal(beside.length, 1, "None cannot stand in for a check criterion");
  assert.match(
    beside[0]?.message ?? "",
    /cannot stand beside a check criterion/u
  );
  assert.equal(
    beside[0]?.line,
    none.split("\n").indexOf("- None: nothing here runs a tool.") + 1
  );

  const reviewed = none.replaceAll(" · check)\n", ` · review)\n${REVIEW}`);
  assert.notEqual(reviewed, none);

  const result = parsePlan(reviewed);
  assert.ok(result.ok, JSON.stringify(result));
  assert.deepEqual(result.plan.checks, []);
  assert.deepEqual(
    result.warnings.filter((item) => item.code === "missing-seams"),
    [],
    "no check criterion needs no seams"
  );
});

test("criterion ids are required and unique", () => {
  assert.ok(
    findings(
      PLAN.replace(
        "- [SC1] Fetch stops after three attempts (REQ-1 · check)",
        "- [SC1]"
      )
    ).includes("defect criterion-id")
  );
  assert.ok(
    findings(
      PLAN.replace(
        "- [SC2] Whole suite stays green (REQ-1 · check)",
        "- [SC1] Repeated outcome (REQ-1 · check)"
      )
    ).includes("defect duplicate-id")
  );
});

test("Task Map title drift is a warning that names the heading", () => {
  const row =
    "| T1 | Cap fetch retries | Fetch stops retrying after three attempts so callers fail fast. | none | SC1, SC2 |";

  const result = parsePlan(
    PLAN.replace(row, row.replace("Cap fetch retries", "Other title"))
  );

  assert.ok(result.ok, JSON.stringify(result));
  const drift = result.warnings.find((item) => item.code === "task-map-title");
  assert.equal(drift?.severity, "warning");
  assert.match(drift?.message ?? "", /Cap fetch retries/u);
  assert.equal(result.plan.tasks[0]?.title, "Cap fetch retries");
});

test("the writer slice keeps a selected task's notes, heading and criterion lines verbatim", () => {
  const source = PLAN.replace(
    "#### [MODIFY] src/fetch.ts\n- Changes: add a retry counter to fetchWithRetry.\n",
    "- Constraints: keep the public signature.\n\n#### [MODIFY] src/fetch.ts\n- Changes: add a retry counter to fetchWithRetry.\n- Invariants: callers see the final error.\n- Reuse: none found\n"
  );

  const result = parsePlan(source);
  assert.ok(result.ok, JSON.stringify(result));
  const selected = selectTaskBrief(result.plan, "T1");
  assert.ok(selected);
  const { section, criteria } = taskParts(selected);

  for (const note of [
    "- Constraints: keep the public signature.",
    "- Invariants: callers see the final error.",
    "- Reuse: none found",
  ]) {
    assert.ok(section.includes(note), note);
  }

  assert.ok(section.startsWith("### T1 — Cap fetch retries"));
  assert.ok(
    criteria.includes(
      "- [SC1] Fetch stops after three attempts (REQ-1 · check)"
    )
  );
});

// SECTION: Agent Details and consolidated Success Criteria

const foldWrapper = (summary: string) =>
  `<details>\n<summary>${summary}</summary>\n\n`;

test("a repeated Runtime Scenarios section is a defect", () => {
  const twice = parsePlan(
    PLAN.replace(
      "## Runtime Scenarios\n",
      "## Runtime Scenarios\n- Once.\n\n## Runtime Scenarios\n"
    )
  );

  assert.ok(
    !twice.ok &&
      twice.defects.some((item) => /at most one ## Runtime/u.test(item.message))
  );
});

const unfoldedWarnings = (source: string) =>
  parsePlan(source).warnings.filter((item) => item.code === "unfolded-section");

test("Runtime Scenarios is optional, while one Checks & Seams under one Agent Details is required", () => {
  parsed(PLAN.replace("## Runtime Scenarios\n- Observe logs.\n\n", ""));

  const noAgentDetails = parsePlan(
    PLAN.replace(/## Agent Details[\s\S]*?<\/details>\n\n/u, "")
  );

  assert.ok(
    !noAgentDetails.ok &&
      noAgentDetails.defects.some((item) => item.code === "agent-details")
  );

  const outside = parsePlan(
    PLAN.replace(
      "### Checks & Seams\n- `node --test tests/fetch.test.ts`\n- `npm test`\n- `npm run lint`\n\n",
      ""
    ).replace(
      "- Observe logs.\n",
      "- Observe logs.\n\n### Checks & Seams\n- `npm run lint`\n"
    )
  );

  assert.ok(!outside.ok);
  assert.deepEqual(
    outside.defects
      .map((item) => item.code)
      .filter((code) => code.startsWith("checks-")),
    ["checks-section", "checks-owner"]
  );
});

test("omitted folds warn without blocking and folded or open folds stay clean", () => {
  assert.deepEqual(unfoldedWarnings(PLAN), []);
  assert.deepEqual(unfoldedWarnings(opened(PLAN)), []);

  const unwrappedAgent = PLAN.replace(
    foldWrapper("Writer constraints, checks & design traceability"),
    ""
  ).replace(
    "- Approved revision: none\n\n</details>\n",
    "- Approved revision: none\n"
  );

  assert.ok(parsePlan(unwrappedAgent).ok);
  assert.equal(unfoldedWarnings(unwrappedAgent).length, 1);

  const unwrappedTask = PLAN.replace(
    foldWrapper("Writer spec & file changes"),
    ""
  ).replace(
    "- Inputs: src/fetch.ts\n\n</details>\n",
    "- Inputs: src/fetch.ts\n"
  );

  assert.ok(parsePlan(unwrappedTask).ok);
  assert.equal(unfoldedWarnings(unwrappedTask).length, 1);
});
