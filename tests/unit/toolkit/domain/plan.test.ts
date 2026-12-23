import assert from "node:assert/strict";
import { test } from "node:test";

import { governedText } from "../../../../skills/dispatch/scripts/toolkit/domain/document-lint.ts";
import { structuralLines } from "../../../../skills/dispatch/scripts/toolkit/domain/markdown-structure.ts";
import { validateDesignTraceability } from "../../../../skills/dispatch/scripts/toolkit/domain/plan-graph.ts";
import {
  isTestPath,
  normalizePlanPath,
} from "../../../../skills/dispatch/scripts/toolkit/domain/plan-lint.ts";
import { parsePlan } from "../../../../skills/dispatch/scripts/toolkit/domain/plan-parse.ts";
import { lint } from "../../../../skills/dispatch/scripts/toolkit/domain/plan-schema.ts";
import {
  writerPlanContext,
  selectTaskBrief,
  taskExecutionSummary,
  taskMapRows,
  taskParts,
} from "../../../../skills/dispatch/scripts/toolkit/domain/plan-views.ts";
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
<summary>Worker spec & file changes</summary>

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

## Verification Plan
### Manual Verification
- Observe logs.

## Agent Details

<details>
<summary>Worker constraints, automated tests & design traceability</summary>

### Constraints
- Keep fetch calls idempotent.

### Checks & Seams
- \`node --test tests/fetch.test.ts\`
- \`npm test\`
- \`npm run lint\`

### Technical-Design Traceability
- Approved revision: none

</details>

## Review Findings & Resolutions
*No reviews conducted yet.*
`;

const defects = (source: string) => {
  const result = parsePlan(source);

  return [
    ...(result.ok ? [] : result.defects),
    ...result.warnings.filter(
      (item) => !["missing-seams", "overlap"].includes(item.code)
    ),
  ].map((item) => item.code);
};

test("presentation and traceability findings are warnings while structural findings block", () => {
  for (const code of [
    "missing-summary-box",
    "summary-label",
    "section-order",
    "missing-satisfies",
    "task-summary",
    "task-overlap",
    "criterion-critical-review",
  ] as const) {
    assert.equal(lint(code, null, "finding").severity, "warning", code);
  }

  for (const code of [
    "agent-details",
    "checks-command",
    "criterion-format",
    "unknown-requirement",
    "unsatisfied-requirement",
  ] as const) {
    assert.equal(lint(code, null, "finding").severity, "defect", code);
  }

  const result = parsePlan(
    PLAN.replace("> **Risk:** low — isolated helper\n", "").replaceAll(
      "(REQ-1 · check)",
      "(· check)"
    )
  );

  assert.ok(result.ok, JSON.stringify(result));
  assert.ok(result.warnings.some((item) => item.code === "summary-label"));
  assert.ok(result.warnings.some((item) => item.code === "missing-satisfies"));

  for (const [source, code] of [
    [PLAN.replace("[SC1]", "[SC0]"), "criterion-id"],
    [PLAN.replace("(REQ-1 · check)", "(REQ-1)"), "criterion-evidence"],
    [
      PLAN.replace(
        "#### [NEW] tests/fetch.test.ts",
        "#### [NEW] tests/fetch.test.ts, tests/other.test.ts"
      ),
      "change-heading",
    ],
    [PLAN.replace("## Task Map", "## Tasks"), "task-map"],
  ]) {
    const invalid = parsePlan(defined(source));
    assert.ok(
      !invalid.ok && invalid.defects.some((item) => item.code === code),
      code
    );
  }
});

const readable = (source = PLAN) =>
  source
    .replaceAll(/^#### /gmu, "- #### ")
    .replaceAll(/^(?<g1>- (?:Changes|Purpose|Command|Inputs):.*)$/gmu, "  $1");

const parsed = (source: string) => {
  const result = parsePlan(source);
  assert.ok(result.ok, JSON.stringify(result));

  return result.plan;
};

test("plan: summary box without TL;DR lints clean", () => {
  const source = readable().replace(/^> \*\*TL;DR:\*\*.*\r?\n/mu, "");
  const result = parsePlan(source);
  assert.ok(result.ok, JSON.stringify(result));
  assert.deepEqual(
    result.warnings.filter(({ code }) => code === "summary-label"),
    []
  );
});

test("numeric criterion grammar stays shared across headings and task mappings", () => {
  const numeric = PLAN.replaceAll("SC1", "SC14").replaceAll("SC2", "SC205");
  assert.deepEqual(
    parsed(numeric).criteria.map((row) => row.id),
    ["SC14", "SC205"]
  );

  for (const id of ["SC0", "SC01", "SC14a"]) {
    assert.ok(defects(numeric.replaceAll("SC14", id)).includes("criterion-id"));
    assert.ok(
      defects(numeric.replace("SC14, SC205", `${id}, SC205`)).includes(
        "task-criteria"
      )
    );
  }
});

// SECTION: Readable plan syntax

test("readable plan syntax: nested and mixed entries preserve executable contracts and source lines", () => {
  const plain = parsed(PLAN);
  const nested = parsed(readable());

  assert.deepEqual(nested.changes, plain.changes);
  assert.deepEqual(nested.tasks, plain.tasks);
  assert.deepEqual(nested.criteria, plain.criteria);
  assert.equal(nested.governedText, governedText(readable()));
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
  assert.deepEqual(generated.tasks[0]?.generated, [
    { path: "docs/api.md", inputs: ["src/fetch.ts"] },
  ]);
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

  assert.ok(!JSON.stringify(first).includes("optional context only"));
  assert.ok(
    !JSON.stringify(first.dependents).includes("Preserve companion withFields")
  );
  assert.ok(!JSON.stringify(second).includes("Preserve retry ordering"));
  assert.ok(
    writerPlanContext(plan, "T1").includes(
      "| T2 | Check the companion | Check the companion. | T1 | SC2 |"
    )
  );
  assert.ok(!plan.sharedContext.includes("| T2 |"));
  assert.match(plan.governedText, /Notes: optional context only/u);
});

test("readable plan syntax: unsafe paths, malformed nesting, aliases and fake authority stay rejected", () => {
  for (const [source, code] of [
    [
      readable().replace(
        "src/fetch.ts\n  - Changes:",
        "../outside.ts\n  - Changes:"
      ),
      "invalid-change-path",
    ],
    [
      readable().replace(
        "- #### [NEW] tests/fetch.test.ts",
        "- #### [NEW] SRC/fetch.ts"
      ),
      "duplicate-change-path",
    ],
    [
      readable().replace("- #### [MODIFY]", "  - #### [MODIFY]"),
      "change-heading",
    ],
    [readable().replace("  - Inputs: src/fetch.ts", ""), "generated-inputs"],
  ]) {
    assert.ok(
      defects(defined(source)).some((item) => item === code),
      String(code)
    );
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

  const source = readable().replace(
    "- #### [NEW]",
    "    #### [MODIFY] src/fake.ts\n- #### [NEW]"
  );

  assert.ok(!parsed(source).changes.some((c) => c.path === "src/fake.ts"));
  assert.ok(
    !parsed(
      readable().replace(
        "- #### [NEW]",
        "  #### [MODIFY] src/fake.ts\n- #### [NEW]"
      )
    ).changes.some((c) => c.path === "src/fake.ts")
  );
  assert.ok(
    defects(
      readable(TASKS).replace(
        "src/writer.ts, README.md",
        "src/writer.ts, src/reader.ts"
      )
    ).includes("generated-inputs")
  );
});

test("readable plan syntax: invariant-only notes stay single and unlabeled details retain all continuations", () => {
  const source = readable().replace(
    "  - Changes: add a retry counter to fetchWithRetry.",
    "  - Notes: Optional background.\n  - Invariants: Keep API.\n    - Exception: Keep flag."
  );

  assert.equal(
    parsed(source).changes[0]?.note,
    "Invariants: Keep API.\n  - Exception: Keep flag."
  );

  const continued = readable().replace(
    "  - Changes: add a retry counter to fetchWithRetry.",
    "  - Changes:\n    - Add the counter.\n      Preserve callback order.\n    - Bound the attempts."
  );

  assert.equal(
    parsed(continued).changes[0]?.note,
    "  - Add the counter.\n    Preserve callback order.\n  - Bound the attempts."
  );
});

// SECTION: Plan parsing and validation

test("implement-plan-lint: parsePlan extracts box, criteria, changes, verification, traceability", () => {
  const result = parsePlan(PLAN);
  assert.ok(result.ok, JSON.stringify(result));
  const { plan } = result;
  assert.equal(plan.title, "Add retry budget");
  assert.equal(
    plan.box["Parent"],
    `\`governing.spec.md\` · sha256:${"a".repeat(64)}`
  );
  assert.deepEqual(plan.keyDecisions, ["Cap at three attempts (user)"]);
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

test("a design-bound plan with legacy Design, Revision and Increment fields but no Approved revision fails design traceability", () => {
  const revision = `sha256:${"b".repeat(64)}`;

  const result = parsePlan(
    PLAN.replace(
      "- Approved revision: none",
      [
        "- Design: docs/x.design.md",
        `- Revision: ${revision}`,
        "- Increment: I01",
      ].join("\n")
    )
  );

  assert.ok(result.ok, JSON.stringify(result));

  const found = validateDesignTraceability(result.plan, {
    path: "docs/x.design.md",
    revision,
    increment: "I01",
  });

  assert.deepEqual(
    found.map((item) => [item.code, item.severity]),
    [["design-traceability", "defect"]]
  );
  assert.match(defined(found[0]).message, /Approved revision/u);
});

test("design traceability returns structured blocking defects with the offending change line", () => {
  const result = parsePlan(PLAN);
  assert.ok(result.ok, JSON.stringify(result));

  const found = validateDesignTraceability(result.plan, {
    path: "docs/x.design.md",
    revision: `sha256:${"b".repeat(64)}`,
    increment: "I01",
    paths: ["src/fetch.ts"],
  });

  assert.ok(found.length > 1);

  assert.ok(
    found.every(
      (item) =>
        item.code === "design-traceability" && item.severity === "defect"
    )
  );

  const outside = found.filter((item) =>
    /outside increment/u.test(item.message)
  );

  const testsLine =
    PLAN.split("\n").indexOf("#### [NEW] tests/fetch.test.ts") + 1;

  assert.deepEqual(
    outside.map((item) => [item.line, item.message]),
    [
      [
        testsLine,
        "Plan path tests/fetch.test.ts is outside increment I01 scope.",
      ],
      [
        PLAN.split("\n").indexOf("#### [GENERATED] docs/api.md") + 1,
        "Plan path docs/api.md is outside increment I01 scope.",
      ],
    ]
  );
});

test("traceability lint codes block while plan summary-box codes stay warnings", () => {
  for (const code of [
    "design-traceability",
    "governing-missing",
    "scoped-requirement-missing",
  ] as const) {
    assert.equal(lint(code, null, "finding").severity, "defect", code);
  }

  for (const code of [
    "missing-section",
    "missing-summary-box",
    "summary-label",
  ] as const) {
    assert.equal(lint(code, null, "finding").severity, "warning", code);
  }
});

test("implement-plan-lint: a missing evidence class, unknown markers, and GENERATED without Command fail", () => {
  assert.ok(
    defects(PLAN.replace("(REQ-1 · check)", "(REQ-1)")).includes(
      "criterion-evidence"
    )
  );
  assert.ok(
    defects(
      PLAN.replace(
        "#### [NEW] tests/fetch.test.ts",
        "#### [ADD] tests/fetch.test.ts"
      )
    ).includes("unknown-change-marker")
  );
  assert.ok(
    defects(PLAN.replace("- Command: `npm run docs`\n", "")).includes(
      "generated-command"
    )
  );
  assert.ok(
    defects(PLAN.replace("> **Risk:** low — isolated helper\n", "")).includes(
      "summary-label"
    )
  );
});

test("implement-plan-lint: governed text excludes the trailing resolution section only", () => {
  const governed = governedText(`${PLAN}\n## Out of Scope\n- Nothing.\n`);
  assert.ok(!governed.includes("## Review Findings & Resolutions"));
  assert.ok(!governed.includes("No reviews conducted yet"));
  assert.ok(governed.includes("## Out of Scope"));
  const result = parsePlan(PLAN);
  assert.ok(result.ok && result.plan.governedText === governedText(PLAN));
});

test("implement-plan-lint: drive-qualified, home, and rooted paths are rejected as absolute", () => {
  for (const raw of [
    "C:/outside/file.ts",
    "c:file.ts",
    "/etc/passwd",
    "~/x.ts",
  ]) {
    assert.equal(normalizePlanPath(raw).reason, "absolute", raw);
  }

  assert.equal(normalizePlanPath("next/a.ts").path, "next/a.ts");
});

test("implement-plan-lint: a fence line with an info string inside a fence keeps the block fenced", () => {
  const lines = structuralLines(
    ["```", "```markdown", "## Success Criteria", "```", "## Real"].join("\n")
  );

  assert.deepEqual(
    lines.map((entry) => entry.fenced),
    [true, true, true, true, false]
  );

  const commentFences = structuralLines(
    ["<!--", "```", "-->", "## Real"].join("\n")
  );

  assert.equal(commentFences[3]?.fenced, false);
  assert.equal(commentFences[3]?.text, "## Real");
});

test("implement-plan-lint: fenced commands do not count and a blank Review is reported", () => {
  const fenced = PLAN.replace(
    "- `node --test tests/fetch.test.ts`\n- `npm test`\n- `npm run lint`",
    "```sh\nnpm run lint\n```"
  );

  assert.notEqual(fenced, PLAN);
  assert.ok(defects(fenced).includes("checks-command"));

  const review = PLAN.replace(
    "(REQ-1 · check)",
    "(REQ-1 · review)\n  - Review: artifact: ; scenario: ; pass:"
  );

  assert.notEqual(review, PLAN);
  assert.ok(defects(review).includes("criterion-review"));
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
    defects(PLAN.replace("(REQ-1 · check)", "(REQ-1)")).includes(
      "criterion-evidence"
    )
  );
  assert.ok(
    defects(PLAN.replace("(REQ-1 · check)", "(· check)")).includes(
      "missing-satisfies"
    )
  );
  assert.ok(
    defects(PLAN.replace("(REQ-1 · check)", "(REQ-x · check)")).includes(
      "missing-satisfies"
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

    assert.equal(found.length, 1, extra);
    assert.match(
      found[0]?.message ?? "",
      /Unexpected line in Success Criteria.*commands go under ### Checks & Seams/u
    );
    assert.equal(found[0]?.line, strayLine, extra);
  }

  assert.equal(parsePlan(withClass("inspect", REVIEW)).ok, true);
});

test("Review lines belong to inspect and review criteria only, and Enforcement infeasibility to review only", () => {
  const check = defectsOf(withClass("check", REVIEW), "criterion-format");

  assert.equal(check.length, 1);
  assert.match(check[0]?.message ?? "", /takes no Review: line/u);

  assert.ok(defects(withClass("inspect")).includes("criterion-review"));
  assert.ok(defects(withClass("review")).includes("criterion-review"));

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

test("inspect evidence parses its review fields and skips the critical-review lint", () => {
  const inspected = parsed(withClass("inspect", REVIEW));

  assert.deepEqual(
    inspected.criteria.map((criterion) => criterion.evidence),
    ["check", "inspect"]
  );

  assert.ok(
    defects(
      withClass("inspect", "  - Review: artifact: ; scenario: ; pass:\n")
    ).includes("criterion-review")
  );

  // only review needs an Enforcement infeasibility reason for critical scenarios
  const critical = (evidence: string) =>
    withClass(evidence, REVIEW).replace(
      "[SC2] Whole suite stays green",
      "[SC2] Recovery stays correct"
    );

  assert.ok(defects(critical("review")).includes("criterion-critical-review"));
  assert.ok(
    !defects(critical("inspect")).includes("criterion-critical-review")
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

test("every Review line of a criterion is kept in order while review keeps the last", () => {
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
  assert.equal(criterion?.review, second);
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
<summary>Worker constraints, automated tests & design traceability</summary>

### Checks & Seams
- \`node --test tests/contract.test.ts\`
- \`node --test tests/reader.test.ts\`
- \`node --test tests/writer.test.ts\`
- \`node --test tests/roundtrip.test.ts\`
- \`npm run lint\`

</details>
`;

test("task-plan: parses tasks with summary, prerequisites, criteria, owned paths, and generated inputs", () => {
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
  assert.deepEqual(tasks[2]?.generated, [
    {
      path: "docs/contract.md",
      inputs: ["src/contract.ts", "src/writer.ts", "README.md"],
    },
  ]);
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

  const tableTask = PLAN.replace(
    "### T1 — Cap fetch retries",
    [
      "### T1 — Cap fetch retries",
      "- The retry loop stops after three attempts.",
      "",
      "| Attempt | Delay |",
      "| --- | --- |",
      "| 1 | 100ms |",
    ].join("\n")
  );

  assert.ok(parsePlan(tableTask).ok, JSON.stringify(parsePlan(tableTask)));

  const diagramTask = PLAN.replace(
    "### T1 — Cap fetch retries",
    [
      "### T1 — Cap fetch retries",
      "- The retry loop stops after three attempts.",
      "",
      "```mermaid",
      "flowchart LR",
      "  Attempt --> Exhausted",
      "```",
      "",
      "Text summary: Attempt sequence leading to exhaustion.",
    ].join("\n")
  );

  assert.ok(parsePlan(diagramTask).ok, JSON.stringify(parsePlan(diagramTask)));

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
  const prose = parsePlan(sourceFor("Visible prose remains invalid."));
  assert.ok(
    !prose.ok && prose.defects.some((item) => item.code === "task-map")
  );
  const emptySummary = parsePlan(sourceFor("Text summary:   "));
  assert.ok(
    !emptySummary.ok &&
      emptySummary.defects.some((item) => item.code === "task-map")
  );
});

test("task-plan: rejects graph and mapping defects", () => {
  const cases: [string, string, string][] = [
    [
      "untasked entry",
      "## Proposed Changes\n\n### T1 — Define the shared contract",
      "task-ownership",
    ],
    ["malformed heading", "### T2 — Read through the contract", "task-heading"],
    [
      "empty outcome",
      "| T2 | Read through the contract | The reader decodes records with the shared withFields. | T1 | SC2 |",
      "task-summary",
    ],
    ["duplicate id", "### T3 — Write through the contract", "duplicate-id"],
    [
      "unknown prerequisite",
      "| T2 | Read through the contract | The reader decodes records with the shared withFields. | T1 | SC2 |",
      "missing-prerequisite",
    ],
    [
      "missing prerequisites cell",
      "| T2 | Read through the contract | The reader decodes records with the shared withFields. | T1 | SC2 |",
      "task-map",
    ],
    [
      "cycle",
      "| T1 | Define the shared contract | Consumers share one exported withFields so they cannot drift. | none | SC1 |",
      "cycle",
    ],
  ];

  const replacements = new Map<string, string>([
    [
      "untasked entry",
      "## Proposed Changes\n\n#### [MODIFY] src/orphan.ts\n\n### T1 — Define the shared contract",
    ],
    ["malformed heading", "### Reader — Read"],
    ["empty outcome", "| T2 | Read through the contract |  | T1 | SC2 |"],
    ["duplicate id", "### T2 — Write through the contract"],
    [
      "unknown prerequisite",
      "| T2 | Read through the contract | The reader decodes records with the shared withFields. | T9 | SC2 |",
    ],
    [
      "missing prerequisites cell",
      "| T2 | Read through the contract | The reader decodes records with the shared withFields. |  | SC2 |",
    ],
    [
      "cycle",
      "| T1 | Define the shared contract | Consumers share one exported withFields so they cannot drift. | T2 | SC1 |",
    ],
  ]);

  for (const [name, from, code] of cases) {
    assert.ok(
      defects(TASKS.replace(from, replacements.get(name) ?? "")).some(
        (item) => item === code
      ),
      name
    );
  }

  for (const summary of ["TBD", "Same."]) {
    assert.ok(
      defects(
        TASKS.replace(
          "| T2 | Read through the contract | The reader decodes records with the shared withFields. | T1 | SC2 |",
          `| T2 | Read through the contract | ${summary} | T1 | SC2 |`
        )
      ).includes("task-summary"),
      summary
    );
  }

  assert.ok(
    defects(
      TASKS.replace(
        "| T2 | Read through the contract | The reader decodes records with the shared withFields. | T1 | SC2 |",
        "| T2 | Read through the contract | The reader decodes records with the shared withFields. | T1 | SC1 |"
      )
    ).includes("task-criteria"),
    "double-mapped"
  );
  assert.ok(
    defects(
      TASKS.replace(
        "| T2 | Read through the contract | The reader decodes records with the shared withFields. | T1 | SC2 |",
        "| T2 | Read through the contract | The reader decodes records with the shared withFields. | T1 | SC2, SC9 |"
      )
    ).includes("task-criteria"),
    "unknown criterion"
  );
  assert.ok(
    defects(
      TASKS.replace("  - Integration: spans reader and writer tasks.\n", "")
    ).includes("task-criteria"),
    "unmapped criterion"
  );
  assert.ok(
    defects(
      TASKS.replace(
        "| T2 | Read through the contract | The reader decodes records with the shared withFields. | T1 | SC2 |",
        "| T2 | Read through the contract | The reader decodes records with the shared withFields. | T1 | none |"
      )
    ).includes("task-criteria"),
    "task without criteria"
  );
  assert.ok(
    defects(
      TASKS.replace(
        "| T3 | Write through the contract | The writer encodes records with the shared withFields and regenerates the docs. | T1 | SC3 |",
        "| T3 | Write through the contract | The writer encodes records with the shared withFields and regenerates the docs. | T1 | SC3, SC4 |"
      )
    ).includes("task-criteria"),
    "task-mapped integration criterion"
  );
});

test("task-plan: generated inputs require Inputs and cover producers through prerequisites", () => {
  assert.ok(
    defects(
      TASKS.replace("- Inputs: src/contract.ts, src/writer.ts, README.md\n", "")
    ).includes("generated-inputs"),
    "missing inputs"
  );
  assert.ok(
    defects(
      TASKS.replace("src/writer.ts, README.md", "src/writer.ts, ../outside.md")
    ).includes("generated-inputs"),
    "invalid input"
  );
  assert.ok(
    defects(
      TASKS.replace("src/writer.ts, README.md", "src/writer.ts, src/reader.ts")
    ).includes("generated-inputs"),
    "producer not a prerequisite"
  );
  assert.ok(
    defects(
      TASKS.replace("src/writer.ts, README.md", "src/writer.ts, src/Reader.ts")
    ).includes("generated-inputs"),
    "case-variant producer"
  );

  const result = parsePlan(
    TASKS.replace(
      "| T2 | Read through the contract | The reader decodes records with the shared withFields. | T1 | SC2 |",
      "| T2 | Read through the contract | The reader decodes records with the shared withFields. | T1 | sc2, `SC2` |"
    )
  );

  assert.ok(result.ok, JSON.stringify(result));
  assert.deepEqual(result.plan.tasks[1]?.criteria, ["SC2"]);

  for (const value of ["", ", ,"]) {
    assert.ok(
      defects(
        TASKS.replace(
          "| T2 | Read through the contract | The reader decodes records with the shared withFields. | T1 | SC2 |",
          `| T2 | Read through the contract | The reader decodes records with the shared withFields. | ${value} | SC2 |`
        )
      ).includes("task-map"),
      JSON.stringify(value)
    );
  }

  const deleted = TASKS.replace(
    "#### [MODIFY] src/reader.ts",
    "#### [DELETE] src/reader.ts"
  )
    .replace("src/writer.ts, README.md", "src/writer.ts, src/reader.ts")
    .replace(
      "| T3 | Write through the contract | The writer encodes records with the shared withFields and regenerates the docs. | T1 | SC3 |",
      "| T3 | Write through the contract | The writer encodes records with the shared withFields and regenerates the docs. | T1, T2 | SC3 |"
    );

  assert.ok(defects(deleted).includes("generated-inputs"));
});

test("task-plan: derives summary and brief from the graph", () => {
  const result = parsePlan(TASKS);
  assert.ok(result.ok);
  assert.deepEqual(taskExecutionSummary(result.plan.tasks), [
    "T1 — Define the shared contract (start)",
    "T2 — Read through the contract (after T1)",
    "T3 — Write through the contract (after T1)",
  ]);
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
  assert.deepEqual(
    brief.dependents.map((task) => task.id),
    ["T2", "T3"]
  );
  assert.deepEqual(
    selectTaskBrief(result.plan, "T3")?.prerequisites.map((task) => task.id),
    ["T1"]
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
  // Grouped delete registers every path and flags duplicates.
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

  // Non-grouped headings reject comma-separated paths.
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

  assert.deepEqual(defects(noPathSource), [
    "duplicate-change-path",
    "duplicate-change-path",
    "task-behaviour",
    "missing-section",
  ]);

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

  // Repeated, copied and stock change notes are no finding.
  const repeated = PLAN.replace(
    "- Inputs: src/fetch.ts\n",
    `- Inputs: src/fetch.ts\n#### [DELETE] src/old-a.ts\n${DELETE_NOTE}\n#### [DELETE] src/old-b.ts\n${DELETE_NOTE}\n#### [MODIFY] src/other.ts\n- Changes: same\n`
  );

  assert.deepEqual(defectsOf(repeated, "filler-note"), []);
  assert.ok(parsePlan(repeated).ok);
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

  // Single-path headings parse as before.
  assert.deepEqual(
    parsed(PLAN)
      .changes.filter((change) => change.action === "MODIFY")
      .map((change) => change.path),
    ["src/fetch.ts"]
  );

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
  assert.equal(
    defectsOf(withGroup("src/fetch.ts, .scratch/x.ts"), "change-path-excluded")
      .length,
    1
  );

  // Cross-task overlap sees a grouped path like a single-path one.
  const overlapping = TASKS.replace(
    WRITER_ENTRY,
    "#### [MODIFY] src/writer.ts, src/shared.ts\n- Changes: encode with the contract.\n"
  ).replace(
    READER_ENTRY,
    `${READER_ENTRY}#### [MODIFY] src/shared.ts\n- Changes: add the reader lookup table.\n`
  );

  assert.deepEqual(okPlan(overlapping).plan.warnings, [
    { kind: "overlap", tasks: ["T2", "T3"], path: "src/shared.ts" },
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
        "<summary>Worker spec & file changes</summary>\n",
        "<summary>Worker spec & file changes</summary>\n\n- Tier: utility\n"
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

const overlapCodes = (source: string) =>
  okPlan(source).warnings.filter((item) => item.code === "overlap");

test("cross-task overlap warns only for unjustified shared writes", () => {
  // Unjustified overlap warns once and keeps both notes.
  const result = okPlan(overlapPlan());
  assert.deepEqual(result.plan.warnings, [
    { kind: "overlap", tasks: ["T2", "T3"], path: "src/shared.ts" },
  ]);
  assert.equal(overlapCodes(overlapPlan()).length, 1);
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
  const alias = okPlan(overlapPlan("src/Shared.ts"));
  assert.deepEqual(alias.plan.warnings, [
    { kind: "overlap", tasks: ["T2", "T3"], path: "src/shared.ts" },
  ]);
  assert.match(
    alias.warnings.find((item) => item.code === "overlap")?.message ?? "",
    /\(as "src\/Shared\.ts" in T3\)/u
  );

  // A declared Overlap line justifies the shared path; missing reasons and unowned paths fail.
  const justified = okPlan(
    overlapPlan(
      "src/shared.ts",
      "\n- Overlap: `src/shared.ts` — both lookup tables live in one module."
    )
  );

  assert.deepEqual(justified.plan.warnings, []);
  assert.deepEqual(
    overlapCodes(
      overlapPlan(
        "src/shared.ts",
        "\n- Overlap: src/Shared.ts — case variants name one file."
      )
    ),
    []
  );
  assert.deepEqual(justified.plan.tasks[2]?.overlaps, [
    { path: "src/shared.ts", reason: "both lookup tables live in one module." },
  ]);
  assert.equal(
    justified.plan.tasks[2]?.summary,
    "The writer encodes records with the shared withFields and regenerates the docs."
  );
  assert.ok(
    defects(
      overlapPlan("src/shared.ts", "\n- Overlap: src/shared.ts")
    ).includes("task-overlap"),
    "missing reason"
  );
  assert.ok(
    defects(
      overlapPlan(
        "src/shared.ts",
        "\n- Overlap: src/reader.ts — not written here."
      )
    ).includes("task-overlap"),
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
    defects(excused).includes("duplicate-change-path"),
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

  const refResult = okPlan(source);
  assert.deepEqual(refResult.plan.warnings, []);
  assert.deepEqual(
    refResult.warnings.filter((item) => item.code === "overlap"),
    []
  );

  const directSource = TASKS.replace(
    READER_ENTRY,
    `${READER_ENTRY}#### [MODIFY] src/contract.ts\n- Changes: add the reader decode hook.\n`
  );

  assert.deepEqual(okPlan(directSource).plan.warnings, []);
  assert.deepEqual(overlapCodes(directSource), []);

  const transitiveSource = TASKS.replace(
    "| T3 | Write through the contract | The writer encodes records with the shared withFields and regenerates the docs. | T1 | SC3 |",
    "| T3 | Write through the contract | The writer encodes records with the shared withFields and regenerates the docs. | T2 | SC3 |"
  ).replace(
    WRITER_ENTRY,
    `${WRITER_ENTRY}#### [MODIFY] src/contract.ts\n- Changes: add the writer encode hook.\n`
  );

  assert.deepEqual(okPlan(transitiveSource).plan.warnings, []);
  assert.deepEqual(overlapCodes(transitiveSource), []);
});

// SECTION: Seams

const seamWarnings = (source: string) =>
  okPlan(source).warnings.filter((item) => item.code === "missing-seams");

const withSeams = (declaration: string) =>
  PLAN.replace("### Checks & Seams\n", `### Checks & Seams\n${declaration}`);

test("seam advisory parses declarations, rejecting decoys and empty declarations while permitting explicit none", () => {
  assert.deepEqual(parsed(PLAN).seams, []);

  const declared = withSeams(
    '- Seams: `tests/fetch.test.ts`, `node --test --test-name-pattern="a,b" tests/e2e.test.ts`\n'
  );

  assert.deepEqual(parsed(declared).seams, [
    "tests/fetch.test.ts",
    'node --test --test-name-pattern="a,b" tests/e2e.test.ts',
  ]);
  assert.deepEqual(parsed(withSeams("- Seams: none\n")).seams, []);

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
    assert.deepEqual(parsed(source).seams, []);
  }

  for (const declaration of [
    "```text\n- Seams: none\n```\n",
    "<!--\n- Seams: none\n-->\n",
    "> - Seams: none\n",
  ]) {
    assert.equal(seamWarnings(withSeams(declaration)).length, 1);
  }

  // Only the `### Checks & Seams` subsection of Agent Details declares seams.
  for (const heading of ["### Manual Verification\n", "### Constraints\n"]) {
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
  ]) {
    assert.deepEqual(seamWarnings(withSeams(declaration)), []);
  }

  assert.deepEqual(
    parsed(withSeams("- Seams: `tests/fetch.test.ts`\n")).seams,
    ["tests/fetch.test.ts"]
  );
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

test("plan-section-order: old order fails and new order with absent optional sections passes", () => {
  const criteria = PLAN.slice(
    PLAN.indexOf("## Success Criteria"),
    PLAN.indexOf("## Verification Plan")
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

  parsed(full);
  parsed(PLAN);
  assert.deepEqual(orderDefects(full), []);
  assert.deepEqual(orderDefects(PLAN), []);
});

test("authored Task Map owns task metadata, hash input, and shared writer context", () => {
  const source = PLAN.replace(
    "| T1 | Cap fetch retries | Fetch stops retrying after three attempts so callers fail fast. | none | SC1, SC2 |",
    "| T1 | Cap \\| fetch retries | Stop `fetch\\|retry` after three attempts | none | SC1, SC2 |"
  )
    .replace("### T1 — Cap fetch retries", "### T1 — Cap | fetch retries")
    .replace(
      "### T1 — Cap | fetch retries",
      "### T1 — Cap | fetch retries\n- Constraints: Keep the public API."
    );

  const result = parsePlan(source);
  assert.ok(result.ok, JSON.stringify(result));
  const task = defined(result.plan.tasks[0]);
  assert.equal(task.title, "Cap | fetch retries");
  assert.equal(task.summary, "Stop `fetch|retry` after three attempts");
  assert.deepEqual(task.constraints, ["Keep the public API."]);
  assert.deepEqual(task.prerequisites, []);
  assert.deepEqual(task.criteria, ["SC1", "SC2"]);
  assert.ok(
    writerPlanContext(result.plan, "T1").includes(
      "| T1 | Cap \\| fetch retries | Stop `fetch\\|retry` after three attempts | none | SC1, SC2 |"
    )
  );
  assert.ok(result.plan.governedText.includes("## Task Map"));
  assert.notEqual(
    governedText(source),
    governedText(source.replace("SC1, SC2", "SC2, SC1"))
  );
  assert.equal(
    governedText(source),
    governedText(
      source.replace("*No reviews conducted yet.*", "### Review r\n- Resolved.")
    )
  );
  const overlapPlanSource = overlapPlan();
  const overlapPlanObj = parsed(overlapPlanSource);
  const readerContext = writerPlanContext(overlapPlanObj, "T2");
  assert.ok(
    readerContext.includes(
      "| ID | Title | Outcome | Prerequisites | Criteria |"
    )
  );
  assert.ok(
    readerContext.includes(
      "| T2 | Read through the contract | The reader decodes records with the shared withFields. | T1 | SC2 |"
    )
  );
  assert.ok(!readerContext.includes("## Proposed Changes"));
  assert.ok(
    !readerContext.includes("Preserve unknown fields."),
    "task constraints stay outside the shared map"
  );

  const edited = overlapPlanSource.replace(
    "| T1 | Define the shared contract | Consumers share one exported withFields so they cannot drift. | none | SC1 |",
    "| T1 | Define the shared contract | Consumers share one exported withFields without drift. | none | SC1 |"
  );

  assert.notEqual(governedText(edited), governedText(overlapPlanSource));
  assert.notEqual(
    writerPlanContext(parsed(edited), "T2"),
    readerContext,
    "an authored row edit reaches the writer context"
  );
  assert.equal(
    governedText(overlapPlanSource),
    governedText(
      overlapPlanSource.replace(
        "*No reviews conducted yet.*",
        "### Review r\n- Resolved."
      )
    )
  );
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

  // The sections keep their authored order, and the map follows them.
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

test("writer plan context: authored section and row bytes survive and the governed hash input is unchanged", () => {
  const source = slicePlan();
  const plan = parsed(source);
  const context = writerPlanContext(plan, "T3");

  // Each section appears verbatim in the source, trailing blank lines aside.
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

  assert.equal(
    writerPlanContext(plan, "T3"),
    writerPlanContext(
      parsed(
        source.replace(
          "*No reviews conducted yet.*",
          "### Review r\n- Resolved."
        )
      ),
      "T3"
    ),
    "review findings leave the slice alone"
  );

  assert.equal(plan.governedText, governedText(source));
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
    writerPlanContext(parsed(slicePlan().replaceAll("\n", "\r\n")), "T2"),
    writerPlanContext(parsed(slicePlan()), "T2")
  );
});

test("Task Map pipes inside inline code follow GFM escaping", () => {
  const escaped = TASKS.replace(
    "The reader decodes records with the shared withFields.",
    "The reader decodes `records\\|withFields` with the shared withFields."
  );

  const result = parsePlan(escaped);
  assert.ok(result.ok, JSON.stringify(result));
  assert.equal(
    result.plan.tasks.find(({ id }) => id === "T2")?.summary,
    "The reader decodes `records|withFields` with the shared withFields."
  );

  const unescaped = TASKS.replace(
    "The reader decodes records with the shared withFields.",
    "The reader decodes `records|withFields` with the shared withFields."
  );

  const malformed = parsePlan(unescaped);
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
  assert.equal(
    taskMapRows(plan).find(({ id }) => id === "T2")?.outcome,
    "Read through the contract — The reader decodes records with the shared withFields."
  );
  assert.deepEqual(plan.tasks.find(({ id }) => id === "T2")?.constraints, [
    "Preserve unknown fields.",
  ]);
  const overlapPlanObj = parsed(overlapPlan());
  assert.deepEqual(
    taskMapRows(overlapPlanObj).map(
      ({ id, prerequisites, criteria, paths }) => ({
        id,
        prerequisites,
        criteria,
        paths,
      })
    ),
    overlapPlanObj.tasks.map(({ id, prerequisites, criteria, paths }) => ({
      id,
      prerequisites,
      criteria,
      paths,
    }))
  );
  assert.deepEqual(
    taskMapRows(overlapPlanObj).map((row) => row.overlap),
    [
      [],
      [{ path: "src/shared.ts", tasks: ["T3"] }],
      [{ path: "src/shared.ts", tasks: ["T2"] }],
    ]
  );
  assert.equal(
    taskMapRows(overlapPlanObj)[1]?.outcome,
    "Read through the contract — The reader decodes records with the shared withFields."
  );
  assert.equal(
    taskMapRows(overlapPlanObj)[0]?.outcome,
    "Define the shared contract — Consumers share one exported withFields so they cannot drift."
  );
});

test("task-map rejects missing, duplicate, orphan, and repeated metadata", () => {
  const row =
    "| T1 | Cap fetch retries | Fetch stops retrying after three attempts so callers fail fast. | none | SC1, SC2 |";

  const missing = PLAN.replace(`${row}\n`, "");
  assert.ok(defects(missing).includes("task-map"), "missing task row");
  assert.ok(
    defects(
      PLAN.replace("## Task Map\n", "## Task Map\n\n## Task Map\n")
    ).includes("task-map"),
    "duplicate Task Map section"
  );
  assert.ok(
    defects(
      PLAN.replace(row, `${row}\n| T9 | Extra | Extra work. | none | SC1 |`)
    ).includes("task-map"),
    "orphan row"
  );

  const wrongWidth = PLAN.replace(
    row,
    "| T1 | Cap fetch retries | outcome | none |"
  );

  const wrongWidthResult = parsePlan(wrongWidth);
  assert.ok(
    !wrongWidthResult.ok &&
      wrongWidthResult.defects.some(
        (item) =>
          item.code === "task-map" &&
          item.line ===
            wrongWidth
              .split("\n")
              .indexOf("| T1 | Cap fetch retries | outcome | none |") +
              1
      ),
    "malformed row has source line"
  );
  assert.ok(
    defects(
      PLAN.replace(
        "### T1 — Cap fetch retries",
        "### T1 — Cap fetch retries\n- Criteria: SC1"
      )
    ).includes("task-map"),
    "task metadata stays in the map"
  );
  assert.ok(
    defects(
      PLAN.replace(
        row,
        `${row}\n| T1 | Duplicate | Duplicate row. | none | SC1 |`
      )
    ).includes("duplicate-id"),
    "duplicate map ID"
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

  const duplicateSection = parsePlan(
    TASKS.replace(
      "### T3 — Write through the contract",
      "### T2 — Write through the contract"
    )
  );

  assert.ok(
    !duplicateSection.ok &&
      duplicateSection.defects.some(({ code }) => code === "duplicate-id")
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
      defects(
        PLAN.replace(/`governing.spec.md` · sha256:a{64}/u, parent)
      ).includes("summary-label"),
      parent
    );
  }
});

test("plan criterion satisfies ids parse with one diagnostic per missing criterion", () => {
  const plan = parsed(
    PLAN.replace(
      "Fetch stops after three attempts (REQ-1 · check)",
      "Fetch stops after three attempts (REQ-1, REQ-2 · check)"
    )
  );

  assert.deepEqual(plan.criteria[0]?.satisfies, ["REQ-1", "REQ-2"]);

  for (const value of [
    "(· check)",
    "(  · check)",
    "(REQ-1, DEC-1 · check)",
    "(REQ-x · check)",
    "(REQ-1,, REQ-2 · check)",
  ]) {
    const source = PLAN.replace("(REQ-1 · check)", value);
    assert.notEqual(source, PLAN, value);
    assert.equal(defectsOf(source, "missing-satisfies").length, 1, value);
    assert.ok(defects(source).includes("missing-satisfies"), value);
  }
});

/** Opens every fold, as a reader does; `<details open>` must parse like `<details>`. */
const opened = (source: string) =>
  source.replaceAll("<details>", "<details open>");

const stripLines = (value: unknown) =>
  parseJson(
    JSON.stringify(value, (key, item: unknown) =>
      key === "line" || key.endsWith("Lines") ? undefined : item
    ),
    jsonValue
  );

test("plan human layout keeps At a Glance, glance fields and wrappers parse-stable", () => {
  // At a Glance is required and shared sections precede the Task Map.
  assert.ok(
    parsePlan(PLAN).warnings.some((row) => row.code === "missing-section")
  );

  const source = PLAN.replace(
    "## Task Map",
    "## At a Glance\n- Retry cap.\n\n## Background\n- Context.\n\n## Task Map"
  ).replace(
    "## Proposed Changes",
    "## Key Interfaces & Data\n- Contract.\n\n## Proposed Changes"
  );

  const result = parsePlan(source);
  assert.ok(result.ok);
  assert.ok(
    !result.warnings.some((row) =>
      ["missing-section", "section-order"].includes(row.code)
    )
  );

  for (const heading of [
    "## At a Glance",
    "## Key Interfaces & Data",
    "### Constraints",
  ]) {
    assert.ok(result.plan.sharedContext.includes(heading), heading);
  }

  assert.ok(!result.plan.sharedContext.includes("#### [MODIFY]"));

  for (const omitted of [
    "# Add retry budget",
    "Parent:",
    "## Background",
    "## Key Decisions & Assumptions",
    "## Task Map",
  ]) {
    assert.ok(!result.plan.sharedContext.includes(omitted), omitted);
  }

  assert.ok(
    parsePlan(
      source
        .replace("## Background\n- Context.\n\n", "")
        .replace(
          "## Key Interfaces & Data",
          "## Background\n- Context.\n\n## Key Interfaces & Data"
        )
    ).warnings.some((row) => row.code === "section-order")
  );

  // Glance parses What and How it works with indented continuation lines.
  const glanceSource = PLAN.replace(
    "## Task Map",
    [
      "## At a Glance",
      "- **What:** Fetch stops after three attempts.",
      "  Callers receive the final error.",
      "- **How it works:** Count attempts before sending.",
      "  Stop after the final retry.",
      "",
      "## Task Map",
    ].join("\n")
  );

  const glance = parsePlan(glanceSource);
  assert.ok(glance.ok, JSON.stringify(glance));
  assert.deepEqual(glance.plan.glance, {
    what: "Fetch stops after three attempts.\nCallers receive the final error.",
    how: "Count attempts before sending.\nStop after the final retry.",
    visuals: "",
  });

  const visuals = [
    "- Text summary: The map shows the request boundary.",
    "",
    "| Component | Role |",
    "| --- | --- |",
    "| Gateway | Accepts requests |",
    "",
    "```mermaid",
    "flowchart LR",
    "  Gateway --> Store",
    "```",
    "",
    "<details>",
    "<summary>Diagram notes</summary>",
    "",
    "The note stays with the visual.",
    "</details>",
  ].join("\n");

  const visualResult = parsePlan(
    glanceSource.replace("\n\n## Task Map", `\n${visuals}\n\n## Task Map`)
  );

  assert.ok(visualResult.ok, JSON.stringify(visualResult));
  assert.equal(visualResult.plan.glance?.visuals, visuals);

  const empty = parsePlan(
    PLAN.replace(
      "## Task Map",
      "## At a Glance\n- **Audience:** maintainers.\n\n## Task Map"
    )
  );

  assert.ok(empty.ok, JSON.stringify(empty));
  assert.deepEqual(empty.plan.glance, { what: "", how: "", visuals: "" });
  assert.equal(parsed(PLAN).glance, null);

  // Open details wrappers and callouts leave parse results unchanged.
  const wrappedSource = opened(readable()).replace(
    "## Task Map",
    "> [!NOTE]\n> User context.\n\n## Task Map"
  );

  const plain = parsed(readable());
  const wrapped = parsed(wrappedSource);

  for (const key of ["tasks", "changes", "criteria", "verification"] as const) {
    assert.deepEqual(stripLines(wrapped[key]), stripLines(plain[key]));
  }

  assert.ok(
    defects(
      PLAN.replace(
        "### T1 — Cap fetch retries",
        "### T1 — Cap fetch retries\n<div>Other HTML</div>"
      )
    ).includes("task-map")
  );
});

// SECTION: Fresh-reader layout

const GLANCE_DIAGRAM = [
  "```mermaid",
  "flowchart LR",
  "  Caller --> Fetch",
  "```",
  "",
  "Text summary: Callers reach fetch, which now stops retrying.",
];

/** A plan in fresh-reader order: visible behaviour first, worker detail and automated commands folded. */
const foldedPlan = (glanceDiagram: readonly string[] = GLANCE_DIAGRAM) =>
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
    ...glanceDiagram,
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
    "<summary>Worker spec & file changes</summary>",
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
    "<summary>Worker spec & file changes</summary>",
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
    "## Verification Plan",
    "",
    "### Manual Verification",
    "- Observe the retry logs.",
    "",
    "## Agent Details",
    "",
    "<details>",
    "<summary>Worker constraints, automated tests & design traceability</summary>",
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
    "### Technical-Design Traceability",
    "",
    "- Approved revision: none",
    "",
    "</details>",
    "",
    "## Review Findings & Resolutions",
    "*No reviews conducted yet.*",
    "",
  ].join("\n");

test("plan parser handles reordered sections, folded worker specs, manual verification above seams, and diagram summaries", () => {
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
    { path: "src/shared.ts", reason: "T2 also names the cap there." },
  ]);
  assert.deepEqual(first?.paths, ["src/fetch.ts", "src/shared.ts"]);
  assert.deepEqual(second?.constraints, ["Match the shipped cap."]);
  assert.deepEqual(result.plan.warnings, []);

  assert.deepEqual(result.plan.verification, {
    manual: ["Observe the retry logs."],
  });
  assert.deepEqual(result.plan.checks, [
    "node --test tests/fetch.test.ts",
    "node --test tests/docs.test.ts",
    "npm run lint",
  ]);
  assert.deepEqual(result.plan.seams, ["tests/fetch.test.ts"]);

  assert.deepEqual(result.plan.keyDecisions, [
    "Cap at three attempts (user).",
    "Assume callers never retry themselves.",
  ]);

  assert.deepEqual(result.plan.traceability, { "Approved revision": "none" });

  // Writers still receive the shared sections whole and each task slice verbatim.
  const context = writerPlanContext(result.plan, "T1");

  for (const kept of [
    "## At a Glance",
    "## Key Interfaces & Data",
    "- Keep the retry loop synchronous.",
    "| T1 | Cap fetch retries |",
  ]) {
    assert.ok(context.includes(kept), kept);
  }

  assert.ok(!context.includes("Observe the retry logs."));

  // An out-of-order section warns without blocking.
  const legacy = foldedPlan().replace(
    "## Background",
    "## Out of Scope\n- Late.\n\n## Background"
  );

  const legacyResult = parsePlan(legacy);
  assert.ok(legacyResult.ok, JSON.stringify(legacyResult));
  assert.ok(
    legacyResult.warnings.some((item) => item.code === "section-order")
  );

  // Seams under Manual Verification are not declarations.
  const misplaced = foldedPlan().replace(
    "- Observe the retry logs.\n",
    "- Observe the retry logs.\n- Seams: `tests/other.test.ts`\n"
  );

  const misplacedResult = parsePlan(misplaced);
  assert.ok(misplacedResult.ok, JSON.stringify(misplacedResult));
  assert.deepEqual(misplacedResult.plan.seams, ["tests/fetch.test.ts"]);

  // A mermaid block without a summary is no finding.
  const unsummarized = foldedPlan(GLANCE_DIAGRAM.slice(0, 4)).replace(
    "- Fetch stops after three attempts.\n",
    "- Fetch stops after three attempts.\n\n```mermaid\nflowchart LR\n  A --> B\n```\n"
  );

  const unsummarizedResult = parsePlan(unsummarized);
  assert.ok(unsummarizedResult.ok, JSON.stringify(unsummarizedResult));
  assert.deepEqual(
    unsummarizedResult.warnings.filter(
      ({ code }) => code === "diagram-missing-summary"
    ),
    []
  );
});

// SECTION: Plan lint without catch-22 states

const defectCodes = (source: string) => {
  const result = parsePlan(source);

  return result.ok ? [] : result.defects.map((item) => item.code);
};

test("Checks & Seams lists each command once and keeps the none reason for plans with no check criterion", () => {
  assert.deepEqual(parsed(PLAN).checks, [
    "node --test tests/fetch.test.ts",
    "npm test",
    "npm run lint",
  ]);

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
    defectCodes(
      PLAN.replace(
        "- [SC1] Fetch stops after three attempts (REQ-1 · check)",
        "- [SC1]"
      )
    ).includes("criterion-id")
  );
  assert.ok(
    defectCodes(
      PLAN.replace(
        "- [SC2] Whole suite stays green (REQ-1 · check)",
        "- [SC1] Repeated outcome (REQ-1 · check)"
      )
    ).includes("duplicate-id")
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
  const { section, criteria } = taskParts(source, selected);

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

const unfoldedWarnings = (source: string) =>
  parsePlan(source).warnings.filter((item) => item.code === "unfolded-section");

test("Agent Details feeds writers only its Constraints and holds the automated commands and traceability", () => {
  const plan = parsed(PLAN);

  assert.deepEqual(plan.checks, [
    "node --test tests/fetch.test.ts",
    "npm test",
    "npm run lint",
  ]);
  assert.deepEqual(plan.traceability, { "Approved revision": "none" });
  assert.ok(
    plan.sharedContext.includes(
      "### Constraints\n- Keep fetch calls idempotent."
    )
  );

  for (const sibling of [
    "Checks & Seams",
    "Technical-Design Traceability",
    "npm run lint",
    "<details>",
    "<summary>",
  ]) {
    assert.ok(!plan.sharedContext.includes(sibling), sibling);
  }

  assert.equal(
    parsed(PLAN.replace("- Keep fetch calls idempotent.\n", "")).sharedContext,
    "",
    "an empty Constraints subsection adds nothing"
  );
});

test("top-level Constraints and Technical-Design Traceability sections are not read", () => {
  const plan = parsed(
    PLAN.replace("### Constraints\n- Keep fetch calls idempotent.\n\n", "")
      .replace(
        "### Technical-Design Traceability\n- Approved revision: none\n\n",
        ""
      )
      .replace(
        "## Verification Plan",
        "## Constraints\n- legacy-mark\n\n## Technical-Design Traceability\n- Approved revision: none\n\n## Verification Plan"
      )
  );

  assert.equal(plan.traceability, null);
  assert.ok(!plan.sharedContext.includes("legacy-mark"));
});

test("Verification Plan is optional, while one Checks & Seams under one Agent Details is required", () => {
  const withoutManual = parsed(
    PLAN.replace(
      "## Verification Plan\n### Manual Verification\n- Observe logs.\n\n",
      ""
    )
  );

  assert.deepEqual(withoutManual.verification.manual, []);
  assert.deepEqual(parsed(PLAN).verification.manual, ["Observe logs."]);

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
    foldWrapper("Worker constraints, automated tests & design traceability"),
    ""
  ).replace(
    "- Approved revision: none\n\n</details>\n",
    "- Approved revision: none\n"
  );

  assert.ok(parsePlan(unwrappedAgent).ok);
  assert.equal(unfoldedWarnings(unwrappedAgent).length, 1);

  const unwrappedTask = PLAN.replace(
    foldWrapper("Worker spec & file changes"),
    ""
  ).replace(
    "- Inputs: src/fetch.ts\n\n</details>\n",
    "- Inputs: src/fetch.ts\n"
  );

  assert.ok(parsePlan(unwrappedTask).ok);
  assert.equal(unfoldedWarnings(unwrappedTask).length, 1);
});
