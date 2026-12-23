import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";

import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { artifactHash } from "../../../skills/dispatch/scripts/toolkit/artifacts.ts";
import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import { parseDesign } from "../../../skills/dispatch/scripts/toolkit/domain/design.ts";
import { parseSpec } from "../../../skills/dispatch/scripts/toolkit/domain/spec.ts";
import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { lintArtifact } from "../../../skills/dispatch/scripts/toolkit/lint.ts";
import { loadPlan } from "../../../skills/dispatch/scripts/toolkit/plan-view.ts";
import { reportRel } from "../../../skills/dispatch/scripts/toolkit/verification-layout.ts";
import {
  defined,
  listOf,
  numeric,
  readJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import type { JsonObject } from "../../helpers/guards.ts";
import { gitModel } from "./helpers/git-model.ts";
import { sessionFixture } from "./helpers/session.ts";

const scoped = sessionFixture({ memory: true });

after(() => {
  scoped.cleanup();
});

const PLAN = [
  "# Change a file",
  "",
  "## Task Map",
  "| ID | Title | Outcome | Prerequisites | Criteria |",
  "| --- | --- | --- | --- | --- |",
  "| T1 | Change a file | The file has the requested behavior. | none | SC1 |",
  "",
  "## Proposed Changes",
  "### T1 — Change a file",
  "#### [NEW] src/file.ts",
  "- Purpose: implements behavior.",
  "",
  "## Success Criteria",
  "",
  "- [SC1] File works (REQ-1 · check)",
  "",
  "## Agent Details",
  "",
  "<details>",
  "<summary>Worker constraints, automated tests & design traceability</summary>",
  "",
  "### Checks & Seams",
  "- `node --test tests/file.test.ts`",
  "- `npm run lint`",
  "",
  "</details>",
  "",
].join("\n");

// A criterion that names no requirement, which lint keeps as a warning.
const UNTRACED_PLAN = PLAN.replace("(REQ-1 · check)", "(· check)");

assert.notEqual(UNTRACED_PLAN, PLAN);

const SPEC =
  "# Spec\n\n> **Status:** draft\n\n## Requirements\n### REQ-1 — Works\n- Acceptance: works\n## Decisions\n### DEC-1 — Use it\n";

const CONTEXT_MAP = [
  "# Context map: file",
  "",
  "> **Commit:** abcdef0",
  ">",
  "> **Tool:** text",
  "",
  "## Map",
  "- File — `src/file.ts:1`",
  "",
  "## Flows",
  "- file: `src/file.ts:1`",
  "",
  "## Invariants",
  '- File exists — `src/file.ts:1` — "File"',
  "",
  "## Coverage",
  "- entry-points: `src/file.ts:1`",
  "",
  "## Precedent",
  "- File: `src/file.ts`",
  "",
  "## Surprises",
  "- none — `src/file.ts:1`",
  "",
  "## Not covered",
  "- Dynamic dispatch",
  "",
].join("\n");

const lint = async (name: string, source: string) => {
  const f = { ...scoped, cleanup: () => {} };
  f.lines.length = 0;

  try {
    const exit = await main(
      ["lint", "run", f.artifact(name, source), "--session", f.session],
      f.deps
    );

    const output = f.output();

    const result = readJson(
      defined(output.path),
      withFields({
        kind: text,
        hash: text,
        errors: listOf(withFields({ code: text })),
        warnings: listOf(withFields({ code: text })),
      })
    );

    return { exit, output, result };
  } finally {
    f.cleanup();
  }
};

test("lint run arity refusal names usage", async () => {
  scoped.lines.length = 0;
  assert.equal(
    await main(["lint", "run", "--session", scoped.session], scoped.deps),
    1
  );
  const output = scoped.output();
  assert.equal(output.reason, "invalid-input");
  assert.match(
    output.summary,
    // NOTE: parity: the lint run contract in contracts.ts emits this usage line that toolkit.md prints.
    /lint run <artifact> --session <session> \[--edit <fields\.json\|-> \| --json <json\|-> \| --class <class> --rationale <text> --affects <id\[,id\.\.\.\]> --diff-ref <ref>\] \[--confirm <quote>\] \[--fix-review-lite\]/u
  );
});

test("lint run unknown edit field names allowed fields", async () => {
  scoped.lines.length = 0;
  const file = scoped.artifact("unknown-edit.json", '{"after":"not allowed"}');
  assert.equal(
    await main(
      ["lint", "run", "a.plan.md", "--session", scoped.session, "--edit", file],
      scoped.deps
    ),
    1
  );
  const output = scoped.output();
  assert.equal(output.reason, "invalid-input");
  assert.match(
    output.summary,
    /Unknown --edit field: after.*class, affects, rationale, diffRef.*before/u
  );
});

test("lint run names a faulty edit field and the values it takes, not the fields that the ledger supplies", async () => {
  scoped.lines.length = 0;

  const fields = {
    class: "typo",
    affects: ["T1"],
    rationale: "Because.",
    diffRef: "HEAD",
  };

  assert.equal(
    await main(
      [
        "lint",
        "run",
        "a.plan.md",
        "--session",
        scoped.session,
        "--json",
        JSON.stringify(fields),
      ],
      scoped.deps
    ),
    1
  );

  const output = scoped.output();
  assert.equal(output.reason, "invalid-input");
  assert.match(output.summary, /class.*non-intent, intent, dependency/u);
  assert.doesNotMatch(output.summary, /artifact|after/u);
});

describe("lint severity", () => {
  test("lint results carry severity, refuse critical defects and preserve structure as warnings", async () => {
    // lint results carry only kind hash errors and warnings
    {
      const a = await lint(
        "a.plan.md",
        `${UNTRACED_PLAN}\n## Review Findings & Resolutions\nold\n`
      );

      const b = await lint(
        "b.plan.md",
        `${UNTRACED_PLAN}\n## Review Findings & Resolutions\nnew\n`
      );

      const spec = await lint("withFields.spec.md", SPEC);

      const design = await lint(
        "withFields.design.md",
        "# Design\n## Increment Dependency Graph\n"
      );

      fs.mkdirSync(path.join(scoped.root, "src"), { recursive: true });
      fs.writeFileSync(path.join(scoped.root, "src", "file.ts"), "File\n");
      const git = gitModel([".scratch"]);
      scoped.deps.run = git.run;

      const context = await lint(
        "withFields.context.md",
        CONTEXT_MAP.replace("abcdef0", git.commit(scoped.root))
      );

      assert.equal(a.exit, 0);
      assert.deepEqual(a.result.errors, []);
      assert.ok(
        a.result.warnings.some(
          (x: { code: string }) => x.code === "missing-summary-box"
        )
      );
      assert.ok(
        a.result.warnings.some(
          (x: { code: string }) => x.code === "missing-satisfies"
        )
      );
      assert.match(a.output.summary, new RegExp(a.result.hash, "u"));
      assert.equal(a.result.hash, b.result.hash);

      for (const [kind, checked] of [
        ["spec", spec],
        ["plan", a],
        ["design", design],
        ["context", context],
      ] as const) {
        assert.equal(checked.result.kind, kind);
      }

      assert.equal(context.exit, 0);
      assert.deepEqual(context.result.errors, []);
      assert.deepEqual(context.result.warnings, []);
    }

    // parse critical plan defects refuse lint
    {
      const refused = await lint(
        "bad.plan.md",
        PLAN.replace("- [SC1]", "- [SCx]")
      );

      assert.equal(refused.exit, 4);
      assert.equal(refused.output.reason, "lint-errors");
      assert.ok(refused.result.errors.length);
    }

    // requirements block while decision heading defects warn
    {
      const lintResult = await lint(
        "a.spec.md",
        SPEC.replace("REQ-1", "REQ-x")
      );

      assert.equal(lintResult.exit, 4);
      const missing = parseSpec(SPEC.replace("## Requirements", "## Other"));
      assert.equal(missing.ok, false);
      const r = await lint("a.spec.md", SPEC.replace("DEC-1", "DEC-x"));
      assert.equal(r.exit, 0);
      assert.ok(
        r.result.warnings.some(
          (x: { code: string }) => x.code === "malformed-id"
        )
      );
    }

    // a spec without a header Status line fails lint
    {
      const bare = await lint(
        "bare.spec.md",
        SPEC.replace("> **Status:** draft\n\n", "")
      );

      assert.equal(bare.exit, 4);
      assert.equal(bare.output.reason, "lint-errors");
      assert.deepEqual(
        bare.result.errors.map((item) => item.code),
        ["missing-status"]
      );
    }

    // design graph defects block lint and withhold the design
    {
      const graph = "# Design\n## Increment Dependency Graph\n";
      scoped.artifact("a.design.context.md", CONTEXT_MAP);
      const envelope = await lint("a.design.md", graph);
      assert.equal(envelope.exit, 4);
      assert.equal(envelope.output.reason, "lint-errors");
      assert.ok(
        envelope.result.errors.some(
          (x: { code: string }) => x.code === "missing-increments"
        )
      );

      for (const [rows, code] of [
        [
          "| I01 | First | I02 | src/a.ts |\n| I02 | Second | I01 | src/b.ts |",
          "cycle",
        ],
        [
          "| I01 | First | none | src/a.ts |\n| I01 | Again | none | src/b.ts |",
          "duplicate-id",
        ],
        ["", "missing-increments"],
        ["unreadable table", "missing-increments"],
      ] as const) {
        const r = parseDesign(graph + rows);
        assert.equal(r.ok, false);
        assert.ok("defects" in r);
        assert.ok(
          r.defects.some((x) => x.code === code && x.severity === "defect")
        );
      }
    }
  });
});

test("lintArtifact reports broken-citation while loadPlan stays immune", async (t) => {
  const f = sessionFixture({ memory: true });
  t.after(f.cleanup);
  fs.mkdirSync(path.join(f.root, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(f.root, "src", "file.ts"),
    "export const value = 1;\n"
  );

  const planSource = PLAN.replace(
    "- Purpose: implements behavior.",
    "- Purpose: implements behavior (`src/file.ts:99` and `src/missing.ts:1`)."
  );

  const planFile = f.artifact("drifted.plan.md", planSource);

  const designFile = f.artifact(
    "drifted.design.md",
    "# Design\n## Approach\nRef `src/missing.ts:1`.\n## Increment Dependency Graph\n| I01 | First | none | src/file.ts |\n"
  );

  const planLint = lintArtifact(planFile, { repositoryRoot: f.root });
  assert.ok(planLint.errors.some((d) => d.code === "broken-citation"));
  const designLint = lintArtifact(designFile, { repositoryRoot: f.root });
  assert.ok(designLint.errors.some((d) => d.code === "broken-citation"));
  f.artifact("s.spec.md", SPEC);
  await appendRecords(
    f.session,
    {
      kind: "bind",
      by: "orchestrator",
      key: "bind",
      data: { spec: "s.spec.md", plan: "drifted.plan.md" },
    },
    f.deps
  );
  const loaded = loadPlan(foldLedger(f.session), readManifest(f.session));
  assert.equal(loaded.tasks[0]?.id, "T1");
});

// SECTION: Governing traceability

const SPEC_PIN = `sha256:${"a".repeat(64)}`;
const reqId = (n: number) => `REQ-${n}`;

const specOf = (count: number) =>
  [
    "# Spec",
    "",
    "> **Status:** draft",
    "",
    "## Requirements",
    ...Array.from({ length: count }, (_, index) => [
      `### REQ-${index + 1} — Requirement ${index + 1}`,
      "- Acceptance: it works",
    ]).flat(),
    "## Decisions",
    "### DEC-1 — Use it",
    "",
  ].join("\n");

const BEHAVIOUR = "`lint run` fails closed on broken artifacts";
const ROLLBACK = "Revert the `landed commit`";
const AFFECTED = "`lint output`";

const incrementBlock = (id: string, scope: string) => [
  `### ${id}`,
  `- ${BEHAVIOUR}`,
  "<details>",
  "<summary>Increment contract</summary>",
  "",
  `- Scope: ${scope}`,
  "- Non-scope: other modules",
  `- Affected contracts: ${AFFECTED}`,
  "- Validation: node --test",
  `- Rollback boundary: ${ROLLBACK}`,
  "- Parallel with: none",
  "- Conflicts with: none",
  "</details>",
  "",
];

interface DesignOptions {
  approach: string[];
  paths?: Record<string, string>;
  scope?: Record<string, string>;
}

const designOf = ({ approach, paths = {}, scope = {} }: DesignOptions) =>
  [
    "# Gate design",
    "",
    `> **Parent:** \`s.spec.md\` · ${SPEC_PIN}`,
    "> **Decide:** none",
    "> **Risk:** med — gates",
    "> **Increments:** 4",
    "",
    "## At a Glance",
    "- Gates fail closed.",
    "",
    "## Approach",
    ...approach,
    "",
    "## Architecture & Boundaries",
    "- How.",
    "",
    "## Alternatives & Decisions",
    "- Chosen.",
    "",
    "## Risks, Security & Operations",
    "- Risks.",
    "",
    "## Increment Dependency Graph",
    "| ID | Summary | Prerequisites | Paths |",
    "| --- | --- | --- | --- |",
    ...["I01", "I02", "I03", "I04"].map((id, index) => {
      const owned = paths[id] ?? "`src/{file,other}.ts`, `tests/**`";
      const before = index === 0 ? "none" : `I0${index}`;

      return `| ${id} | Step | ${before} | ${owned} |`;
    }),
    "",
    "## Increment Details",
    ...["I01", "I02", "I03", "I04"].flatMap((id) =>
      incrementBlock(id, scope[id] ?? "none")
    ),
    "## Final Integration",
    "- Run everything.",
    "",
  ].join("\n");

const APPROACH = [
  "- REQ-1 → Lint gate in `I01`.",
  "- REQ-2 → Review gate in `I01`.",
  "- REQ-3 → Delivery gate in `I01`.",
  "- REQ-4 → Verification in `I01`.",
  "- REQ-5 → Session base in `I01`.",
  "- REQ-6 → Cold start in `I02`.",
  "- REQ-7 → Briefs in `I02`.",
  "- REQ-8 → Fan-out in `I03`.",
  "- REQ-9 → Throughput in `I03`.",
  "- REQ-10 → Approval in `I04`.",
  "- REQ-11 → Verifier in `I04`.",
  "- REQ-12 → Session list in `I04`.",
  "- REQ-13 → Docs in `I01`–`I04`.",
];

interface PlanOptions {
  increment?: string;
  satisfies: string[];
  changes?: string[];
  design: string;
  parent?: string;
  traced?: boolean;
  inherited?: string;
}

const planOf = ({
  increment = "I01",
  satisfies,
  changes = ["src/file.ts"],
  design,
  parent = "x.design.md",
  traced = true,
  inherited = "Fails closed; reverting restores the landed commit and the lint output.",
}: PlanOptions) =>
  [
    "# Increment plan",
    "",
    `> **Parent:** \`${parent}\` · ${increment}`,
    "> **Decide:** none",
    "> **Risk:** low — isolated",
    "> **Scope:** src/file.ts",
    "",
    "## Task Map",
    "| ID | Title | Outcome | Prerequisites | Criteria |",
    "| --- | --- | --- | --- | --- |",
    "| T1 | Change files | The files have the requested behavior. | none | SC1 |",
    "",
    "## Proposed Changes",
    "### T1 — Change files",
    ...changes.flatMap((file) => [
      `#### [MODIFY] ${file}`,
      "- Changes: implements behavior.",
    ]),
    "",
    "## Success Criteria",
    "",
    `- [SC1] Files work (${satisfies.join(", ")} · check)`,
    "",
    "## Agent Details",
    "",
    "<details>",
    "<summary>Worker constraints, automated tests & design traceability</summary>",
    "",
    "### Checks & Seams",
    "- `node --test tests/file.test.ts`",
    "- `npm run lint`",
    "",
    ...(traced
      ? [
          "### Technical-Design Traceability",
          `- Approved revision: \`${artifactHash("design", design)}\``,
          `- Increment ID and inherited contract: ${increment} — ${inherited}`,
          "- Prerequisite evidence: none",
          "- Acceptance mapping: src/file.ts → SC1",
          "",
        ]
      : []),
    "</details>",
    "",
  ].join("\n");

const traceFixture = (
  t: { after: (fn: () => void) => void },
  specCount = 13
) => {
  const f = sessionFixture({ memory: true });
  t.after(f.cleanup);
  f.artifact("s.spec.md", specOf(specCount));

  return f;
};

const codesOf = (items: readonly { code: string }[]) =>
  items.map((item) => item.code);

const BOUND = { spec: "s.spec.md", design: "x.design.md" };
const SCOPED = [1, 2, 3, 4, 5, 13].map(reqId);

describe("governing traceability", () => {
  test("a bound increment plan lints against only its scoped requirements", (t) => {
    const f = traceFixture(t);
    const design = designOf({ approach: APPROACH });
    f.artifact("x.design.md", design);

    const file = f.artifact(
      "i01.plan.md",
      planOf({ satisfies: SCOPED, design })
    );

    const result = lintArtifact(file, {
      repositoryRoot: f.root,
      binding: BOUND,
    });

    assert.deepEqual(result.errors, []);
    assert.deepEqual(
      result.warnings.filter((item) => item.code === "outside-increment"),
      []
    );
  });

  test("a bound design plan whose Parent pin names no increment warns without blocking", (t) => {
    const f = traceFixture(t);
    const design = designOf({ approach: APPROACH });
    f.artifact("x.design.md", design);

    const file = f.artifact(
      "bare.plan.md",
      planOf({
        satisfies: Array.from({ length: 13 }, (_, n) => reqId(n + 1)),
        design,
        parent: "s.spec.md",
      }).replace(" · I01", "")
    );

    const result = lintArtifact(file, {
      repositoryRoot: f.root,
      binding: BOUND,
    });

    assert.deepEqual(result.errors, []);
    assert.equal(
      result.warnings.some(
        (item) =>
          item.code === "design-traceability" && item.severity === "warning"
      ),
      true
    );
  });

  test("a bound increment plan omitting a scoped requirement or citing an out-of-scope one is blocked", (t) => {
    const f = traceFixture(t);
    const design = designOf({ approach: APPROACH });
    f.artifact("x.design.md", design);

    const lintCiting = (name: string, satisfies: string[]) =>
      lintArtifact(f.artifact(name, planOf({ satisfies, design })), {
        repositoryRoot: f.root,
        binding: BOUND,
      });

    const omitted = lintCiting("omit.plan.md", [reqId(1)]);

    assert.deepEqual(
      omitted.errors.map((item) => [item.code, item.severity, item.message]),
      [2, 3, 4, 5, 13].map((n) => [
        "unsatisfied-requirement",
        "defect",
        `Requirement REQ-${n} is not cited by a criterion.`,
      ])
    );

    const outside = lintCiting("outside.plan.md", [...SCOPED, reqId(6)]);

    assert.deepEqual(
      outside.errors.map((item) => [item.code, item.severity]),
      [["unknown-requirement", "defect"]]
    );
  });

  test("a bound increment plan with stale traceability or out-of-scope paths is blocked", (t) => {
    const f = traceFixture(t);
    const design = designOf({ approach: APPROACH });
    f.artifact("x.design.md", design);
    const bound = { repositoryRoot: f.root, binding: BOUND };

    const paths = lintArtifact(
      f.artifact(
        "paths.plan.md",
        planOf({
          satisfies: SCOPED,
          design,
          changes: [
            "src/file.ts",
            "src/other.ts",
            "tests/unit/a.test.ts",
            "docs/stray.md",
          ],
        })
      ),
      bound
    );

    assert.deepEqual(
      paths.errors.map((item) => [item.code, item.message]),
      [
        [
          "design-traceability",
          "Plan path docs/stray.md is outside increment I01 Paths.",
        ],
      ]
    );

    assert.deepEqual(
      paths.warnings.filter((item) => item.code === "outside-increment"),
      []
    );

    const stale = lintArtifact(
      f.artifact(
        "stale.plan.md",
        planOf({ satisfies: SCOPED, design: `${design}\n- Edited later.\n` })
      ),
      bound
    );

    assert.ok(stale.errors.length);
    assert.ok(
      stale.errors.every((item) => item.code === "design-traceability")
    );
    assert.ok(
      stale.errors.some((item) => /Approved revision/u.test(item.message))
    );

    const missing = lintArtifact(
      f.artifact(
        "bare.plan.md",
        planOf({ satisfies: SCOPED, design, traced: false })
      ),
      bound
    );

    assert.deepEqual(codesOf(missing.errors), ["design-traceability"]);
  });

  test("a bound increment plan needs the increment ID and a summary, not the design's contract spans", (t) => {
    const f = traceFixture(t);
    const design = designOf({ approach: APPROACH });
    f.artifact("x.design.md", design);
    const bound = { repositoryRoot: f.root, binding: BOUND };

    const lintInheriting = (name: string, inherited: string) =>
      lintArtifact(
        f.artifact(name, planOf({ satisfies: SCOPED, design, inherited })),
        bound
      );

    assert.deepEqual(
      lintInheriting("ok.plan.md", "Gate output changes on revert.").errors,
      []
    );

    assert.deepEqual(
      lintInheriting("summary.plan.md", "").errors.map((item) => [
        item.code,
        item.message,
      ]),
      [
        [
          "design-traceability",
          "Increment ID and inherited contract must summarize I01 after its ID.",
        ],
      ]
    );
  });

  test("a design whose rollback boundary holds no backticked contract is blocked", (t) => {
    const f = traceFixture(t);

    const bare = designOf({ approach: APPROACH }).replace(
      ROLLBACK,
      "Revert the landed commit"
    );

    const result = lintArtifact(f.artifact("bare.design.md", bare), {
      repositoryRoot: f.root,
    });

    assert.deepEqual(
      [...new Set(codesOf(result.errors))],
      ["missing-boundary-tokens"]
    );
  });

  test("a mermaid block without a Text summary emits no diagram finding on a spec, design or plan", (t) => {
    const f = traceFixture(t);
    const diagram = "\n```mermaid\nflowchart LR\n  A --> B\n```\n";
    const design = designOf({ approach: APPROACH });

    const lintDiagram = (file: string, source: string) =>
      lintArtifact(f.artifact(file, source), {
        repositoryRoot: f.root,
        binding: BOUND,
      });

    const results = [
      lintDiagram("d.spec.md", `${specOf(1)}${diagram}`),
      lintDiagram("d.design.md", `${design}${diagram}`),
      lintDiagram(
        "d.plan.md",
        planOf({ satisfies: SCOPED, design }).replace(
          "## Agent Details",
          `${diagram.trim()}\n\n## Agent Details`
        )
      ),
    ];

    for (const result of results) {
      assert.deepEqual(
        [...result.errors, ...result.warnings].filter(
          (item) => item.code === "diagram-missing-summary"
        ),
        []
      );
    }
  });

  test("an increment no Approach bullet or Scope line assigns a requirement is blocked", (t) => {
    const f = traceFixture(t);

    const design = designOf({
      approach: ["- REQ-1 → Lint gate in `I01`."],
    });

    f.artifact("x.design.md", design);

    const result = lintArtifact(
      f.artifact(
        "i02.plan.md",
        planOf({ increment: "I02", satisfies: [reqId(1)], design })
      ),
      { repositoryRoot: f.root, binding: BOUND }
    );

    assert.deepEqual(
      result.errors.map((item) => [item.code, item.severity]),
      [["scoped-requirement-missing", "defect"]]
    );

    // A Scope line stands in for the missing Approach bullet.
    const withScope = designOf({
      approach: ["- REQ-1 → Lint gate in `I01`."],
      scope: { I02: "`REQ-1`" },
    });

    f.artifact("x.design.md", withScope);

    const scopedResult = lintArtifact(
      f.artifact(
        "i02b.plan.md",
        planOf({ increment: "I02", satisfies: [reqId(1)], design: withScope })
      ),
      { repositoryRoot: f.root, binding: BOUND }
    );

    assert.deepEqual(scopedResult.errors, []);
  });

  test("a bound increment plan citing a Scope-line requirement beside its Approach requirement raises no unknown-requirement", (t) => {
    const f = traceFixture(t);

    const design = designOf({
      approach: ["- REQ-2 → Review gate in `I02`."],
      scope: { I02: "`REQ-5` docs" },
    });

    f.artifact("x.design.md", design);

    const result = lintArtifact(
      f.artifact(
        "i02c.plan.md",
        planOf({
          increment: "I02",
          satisfies: [reqId(2), reqId(5)],
          design,
        })
      ),
      { repositoryRoot: f.root, binding: BOUND }
    );

    assert.deepEqual(
      result.errors.filter((item) => item.code === "unknown-requirement"),
      []
    );
  });

  test("a bound governing artifact that is unreadable fails closed", (t) => {
    const f = traceFixture(t);
    const design = designOf({ approach: APPROACH });
    f.artifact("x.design.md", design);

    const plan = f.artifact(
      "i01.plan.md",
      planOf({ satisfies: SCOPED, design })
    );

    const noSpec = lintArtifact(plan, {
      repositoryRoot: f.root,
      binding: { spec: "gone.spec.md", design: "x.design.md" },
    });

    assert.deepEqual(
      noSpec.errors.map((item) => [item.code, item.severity]),
      [["governing-missing", "defect"]]
    );
    assert.match(defined(noSpec.errors[0]).message, /gone\.spec\.md/u);

    const noDesign = lintArtifact(plan, {
      repositoryRoot: f.root,
      binding: { spec: "s.spec.md", design: "gone.design.md" },
    });

    assert.deepEqual(codesOf(noDesign.errors), ["governing-missing"]);
    assert.match(defined(noDesign.errors[0]).message, /gone\.design\.md/u);
  });

  test("a plan bound to a spec without a header Status line blocks as governing-missing", (t) => {
    const f = traceFixture(t);

    f.artifact("s.spec.md", specOf(13).replace("> **Status:** draft\n\n", ""));

    f.artifact("x.design.md", designOf({ approach: APPROACH }));

    const plan = f.artifact(
      "spec-pinned.plan.md",
      planOf({ satisfies: [reqId(1)], design: "" }).replace(
        /> \*\*Parent:\*\*.*\n/u,
        `> **Parent:** \`s.spec.md\` · ${SPEC_PIN}\n`
      )
    );

    const result = lintArtifact(plan, {
      repositoryRoot: f.root,
      binding: BOUND,
    });

    assert.deepEqual(
      result.errors.map((item) => [item.code, item.severity]),
      [["governing-missing", "defect"]]
    );
    assert.match(defined(result.errors[0]).message, /s\.spec\.md/u);
  });

  test("a Parent pin blocks traceability defects and keeps out-of-scope paths advisory", (t) => {
    const f = traceFixture(t);
    const design = designOf({ approach: APPROACH });
    f.artifact("x.design.md", design);

    const result = lintArtifact(
      f.artifact(
        "pinned.plan.md",
        planOf({
          satisfies: [reqId(1)],
          design,
          changes: ["src/file.ts", "docs/stray.md"],
          traced: false,
        })
      ),
      { repositoryRoot: f.root }
    );

    assert.deepEqual([...new Set(codesOf(result.errors))].toSorted(), [
      "design-traceability",
      "unsatisfied-requirement",
    ]);

    // Braced graph Paths keep their members in scope: only the stray path warns.
    assert.deepEqual(
      result.warnings
        .filter((item) => item.code === "outside-increment")
        .map((item) => item.message),
      ["Plan path docs/stray.md is outside increment I01 Paths."]
    );
  });

  test("an unreadable pinned governing spec warns without blocking", (t) => {
    const f = traceFixture(t);

    const plan = f.artifact(
      "spec-pinned.plan.md",
      planOf({ satisfies: [reqId(1)], design: "" }).replace(
        /> \*\*Parent:\*\*.*\n/u,
        `> **Parent:** \`gone.spec.md\` · ${SPEC_PIN}\n`
      )
    );

    const result = lintArtifact(plan, { repositoryRoot: f.root });

    assert.deepEqual(
      result.errors.filter((item) => item.code === "governing-missing"),
      []
    );

    assert.deepEqual(
      result.warnings
        .filter((item) => item.code === "governing-missing")
        .map((item) => item.severity),
      ["warning"]
    );
  });

  test("an unparseable governing spec blocks when bound and warns when pinned", (t) => {
    const f = traceFixture(t);
    f.artifact("s.spec.md", "# Spec\n\nNo requirements here.\n");
    const design = designOf({ approach: APPROACH });
    f.artifact("x.design.md", design);

    const plan = f.artifact(
      "spec-pinned.plan.md",
      planOf({ satisfies: [reqId(1)], design: "" }).replace(
        /> \*\*Parent:\*\*.*\n/u,
        `> **Parent:** \`s.spec.md\` · ${SPEC_PIN}\n`
      )
    );

    const bound = lintArtifact(plan, {
      repositoryRoot: f.root,
      binding: BOUND,
    });

    assert.deepEqual(
      bound.errors.map((item) => [item.code, item.severity]),
      [["governing-missing", "defect"]]
    );

    const boundDesign = lintArtifact(f.artifact("y.design.md", design), {
      repositoryRoot: f.root,
      binding: BOUND,
    });

    assert.deepEqual(codesOf(boundDesign.errors), ["governing-missing"]);

    const pinned = lintArtifact(plan, { repositoryRoot: f.root });

    assert.deepEqual(
      pinned.errors.filter((item) => item.code === "governing-missing"),
      []
    );
    assert.ok(
      pinned.warnings.some((item) => item.code === "governing-missing")
    );
  });

  test("an unparseable pinned design warns without blocking the plan", (t) => {
    const f = traceFixture(t);
    const broken = "# Design\n## Increment Dependency Graph\n";
    f.artifact("x.design.md", broken);

    const result = lintArtifact(
      f.artifact(
        "broken-pin.plan.md",
        planOf({ satisfies: SCOPED, design: broken })
      ),
      { repositoryRoot: f.root }
    );

    assert.deepEqual(
      result.errors.filter((item) => item.code === "design-traceability"),
      []
    );
    assert.ok(
      result.warnings.some((item) => item.code === "design-traceability")
    );
  });

  test("a bound design omitting or misciting spec requirements is blocked", (t) => {
    const f = traceFixture(t);

    const complete = lintArtifact(
      f.artifact("full.design.md", designOf({ approach: APPROACH })),
      { repositoryRoot: f.root, binding: BOUND }
    );

    assert.deepEqual(complete.errors, []);

    const partial = lintArtifact(
      f.artifact(
        "partial.design.md",
        designOf({
          approach: [
            ...APPROACH.slice(0, 2),
            "- REQ-99 → Stray in `I01`.",
            "- REQ-13 → Docs in `I01`–`I04`.",
          ],
        })
      ),
      { repositoryRoot: f.root, binding: BOUND }
    );

    assert.deepEqual(
      partial.errors.map((item) => [item.code, item.severity]),
      [
        ["unknown-requirement", "defect"],
        ...Array.from({ length: 10 }, () => [
          "unsatisfied-requirement",
          "defect",
        ]),
      ]
    );

    // The same omission under a Parent pin alone blocks too.
    const pinned = lintArtifact(
      f.artifact(
        "pinned.design.md",
        designOf({ approach: APPROACH.slice(0, 2) })
      ),
      { repositoryRoot: f.root }
    );

    assert.ok(
      pinned.errors.some((item) => item.code === "unsatisfied-requirement")
    );
  });

  test("a design increment that maps to no REQ blocks lint until an Approach bullet or Scope line maps it", (t) => {
    const f = traceFixture(t);

    const unmapped = (source: string, name: string) =>
      lintArtifact(f.artifact(name, source), { repositoryRoot: f.root })
        .errors.filter((item) => item.code === "unmapped-increment")
        .map((item) => [item.severity, /I0\d/u.exec(item.message)?.[0]]);

    const approach = APPROACH.slice(0, 5);

    assert.deepEqual(unmapped(designOf({ approach }), "a.design.md"), [
      ["defect", "I02"],
      ["defect", "I03"],
      ["defect", "I04"],
    ]);

    assert.deepEqual(
      unmapped(
        designOf({
          approach,
          scope: { I02: "`REQ-6`", I03: "`REQ-8`", I04: "`REQ-10`" },
        }),
        "b.design.md"
      ),
      []
    );
  });

  test("a design with structural defects blocks lint with defect severity", (t) => {
    const f = traceFixture(t);

    const broken = designOf({ approach: APPROACH }).replace(
      "## Final Integration",
      "## Finale"
    );

    const result = lintArtifact(f.artifact("broken.design.md", broken), {
      repositoryRoot: f.root,
    });

    assert.deepEqual(
      result.errors.map((item) => [item.code, item.severity]),
      [["missing-section", "defect"]]
    );
  });
});

// SECTION: Claims files

const claimsFixture = (t: { after: (fn: () => void) => void }) => {
  const f = sessionFixture({ memory: true });
  t.after(f.cleanup);

  const put = (relative: string, content: unknown) => {
    const file = path.join(f.session, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });

    fs.writeFileSync(
      file,
      typeof content === "string" ? content : JSON.stringify(content)
    );

    return file;
  };

  // A claims file gets its report beside it, as a verifier leaves both, unless a case leaves the report out.
  const write = (
    relative: string,
    content: unknown,
    { report = true }: { report?: boolean } = {}
  ) => {
    const file = put(relative, content);

    if (report && /^claims.*\.json$/u.test(path.basename(relative))) {
      put(reportRel(relative), "# Report\n");
    }

    return file;
  };

  const run = async (...args: string[]) => {
    f.lines.length = 0;

    const exit = await main(
      ["lint", "run", ...args, "--session", f.session],
      f.deps
    );

    return { exit, ...f.output() };
  };

  return { f, write, run };
};

const INSPECTED = {
  id: "A1",
  req: "REQ-1",
  claim: "REQ-1 holds",
  grade: "inspected",
  source: ["src/file.ts:1"],
};

const TESTED = {
  id: "A2",
  req: "REQ-2",
  claim: "REQ-2 holds",
  grade: "tested",
  evidence: ["verification/1/test.log"],
};

describe("lint run claims files", () => {
  test("lint run validates a claims file and writes nothing", async (t) => {
    const { f, write, run } = claimsFixture(t);

    write("verification/1/test.log", "ok\n");

    const file = write("verification/1/claims.json", {
      rows: [
        INSPECTED,
        TESTED,
        {
          ...TESTED,
          id: "A3",
          evidence: ["https://example.com/run/1", "verification/1/test.log"],
        },
      ],
    });

    const before = fs.readFileSync(file, "utf-8");
    const ledger = foldLedger(f.session).records.length;
    const refused = await run(file);

    assert.equal(refused.exit, 0, refused.summary);
    assert.equal(refused.ok, true);
    assert.match(
      refused.summary,
      /^claims: 3 rows, cycle 1, 0 errors; sha256:/u
    );

    const value = readJson(
      defined(refused.path),
      withFields({ kind: text, hash: text, rows: numeric, cycle: numeric })
    );

    assert.equal(value.kind, "claims");
    assert.equal(value.rows, 3);
    assert.equal(value.cycle, 1);
    assert.equal(fs.readFileSync(file, "utf-8"), before);
    assert.equal(foldLedger(f.session).records.length, ledger);
  });

  test("lint run warns report-missing for a claims file without its report and still passes", async (t) => {
    const { f, write, run } = claimsFixture(t);
    const body = { rows: [INSPECTED] };

    // The cycle holds report.txt; claims-2.json has no report-2.txt beside it.
    write("verification/1/claims.json", body);

    const continued = write("verification/1/claims-2.json", body, {
      report: false,
    });

    const lonely = write("verification/2/claims.json", body, {
      report: false,
    });

    const second = await run(continued, "--cycle", "1");

    assert.equal(second.exit, 0, second.summary);
    assert.match(
      second.summary,
      /^claims: 1 rows, cycle 1, 0 errors, 1 warnings; sha256:/u
    );

    const value = readJson(
      defined(second.path),
      withFields({ warnings: listOf(text) })
    );

    assert.equal(value.warnings.length, 1);
    assert.match(value.warnings[0] ?? "", /report-missing/u);
    assert.ok(
      (value.warnings[0] ?? "").includes("verification/1/report-2.txt"),
      value.warnings[0]
    );

    const alone = await run(lonely);
    assert.equal(alone.exit, 0, alone.summary);
    assert.ok(alone.summary.includes("1 warnings"), alone.summary);
    assert.equal(
      fs.existsSync(path.join(f.session, "verification/2/report.txt")),
      false
    );
  });

  test("lint run ignores an assignment file and refuses the retired added key", async (t) => {
    const { write, run } = claimsFixture(t);

    write("verification/1/assignment.json", {
      claims: [{ id: "A1", req: "REQ-2", claim: "another claim" }],
    });

    const unassigned = write("verification/1/claims.json", {
      rows: [INSPECTED, { ...INSPECTED, id: "A1.1" }],
    });

    const accepted = await run(unassigned);
    assert.equal(accepted.exit, 0, accepted.summary);

    const added = write("verification/1/claims-2.json", {
      rows: [{ ...INSPECTED, id: "A1.2", added: true }],
    });

    const refused = await run(added);

    assert.equal(refused.exit, 1, refused.summary);
    assert.equal(refused.reason, "invalid-input");
    assert.match(refused.summary, /id A1\.2 field added/u);
  });

  test("lint run validates a claims file and names every row gap", async (t) => {
    const { write, run } = claimsFixture(t);

    const file = write("verification/1/claims.json", {
      rows: [
        { ...INSPECTED, source: [] },
        { id: "A2", claim: "REQ-2 holds", grade: "bogus" },
        { ...INSPECTED, grade: "tested", evidence: [] },
      ],
    });

    const refused = await run(file);

    assert.equal(refused.exit, 1);
    assert.equal(refused.reason, "invalid-input");
    assert.match(refused.summary, /row 0 id A1 field source/u);
    assert.match(refused.summary, /row 1 id A2 field req/u);
    assert.match(refused.summary, /row 1 id A2 field grade/u);
    assert.match(refused.summary, /row 2 id A1 field id/u);
    assert.match(refused.summary, /row 2 id A1 field evidence/u);
  });

  test("lint run validates a claims file and names missing and escaping evidence", async (t) => {
    const { f, write, run } = claimsFixture(t);

    f.artifact("outside.log", "outside\n");
    write("verification/1/present.log", "ok\n");
    fs.mkdirSync(path.join(f.session, "verification", "1", "dir.log"));

    const file = write("verification/1/claims.json", {
      rows: [
        { ...TESTED, id: "A1", evidence: ["verification/1/missing.log"] },
        { ...TESTED, id: "A2", evidence: ["../../../../outside.log"] },
        { ...TESTED, id: "A3", evidence: ["verification/1/dir.log"] },
        { ...TESTED, id: "A4", evidence: ["verification/1/present.log"] },
      ],
    });

    const refused = await run(file);

    assert.equal(refused.exit, 1);
    assert.equal(refused.reason, "invalid-input");
    assert.match(refused.summary, /A1[^;]*verification\/1\/missing\.log/u);
    assert.match(refused.summary, /A2[^;]*outside\.log/u);
    assert.match(refused.summary, /A3[^;]*dir\.log/u);
    assert.doesNotMatch(refused.summary, /A4/u);
  });

  test("lint run validates a claims file and names the evidence files of a row with another gap", async (t) => {
    const { write, run } = claimsFixture(t);

    const file = write("verification/1/claims.json", {
      rows: [
        {
          ...TESTED,
          grade: "bogus",
          evidence: ["verification/1/missing.log"],
        },
      ],
    });

    const refused = await run(file);

    assert.equal(refused.exit, 1);
    assert.equal(refused.reason, "invalid-input");
    assert.match(refused.summary, /row 0 id A2 field grade/u);
    assert.match(refused.summary, /A2[^;]*verification\/1\/missing\.log/u);
  });

  test("lint run accepts a BOM-prefixed claims file and still names its missing evidence", async (t) => {
    const { write, run } = claimsFixture(t);

    write("verification/1/test.log", "ok\n");

    const bom = "\uFEFF";

    const valid = write(
      "verification/1/claims.json",
      bom + JSON.stringify({ rows: [TESTED] })
    );

    const accepted = await run(valid);
    assert.equal(accepted.exit, 0, accepted.summary);

    const gapped = write(
      "verification/1/claims.json",
      bom +
        JSON.stringify({
          rows: [{ ...TESTED, evidence: ["verification/1/missing.log"] }],
        })
    );

    const refused = await run(gapped);
    assert.equal(refused.exit, 1);
    assert.equal(refused.reason, "invalid-input");
    assert.match(refused.summary, /A2[^;]*verification\/1\/missing\.log/u);
  });

  test("lint run validates a claims file and takes the cycle from the path or the flag", async (t) => {
    const { write, run } = claimsFixture(t);
    const failed = { ...INSPECTED, grade: "failed", issue: "2:V1" };
    const bare = write("claims-bare.json", { rows: [failed] });

    const second = write("verification/2/claims.json", {
      rows: [failed],
    });

    const first = write("verification/1/claims.json", { rows: [failed] });

    const fromPath = await run(second);
    assert.equal(fromPath.exit, 0, fromPath.summary);

    const wrongPath = await run(first);
    assert.equal(wrongPath.exit, 1);
    assert.match(wrongPath.summary, /issue/u);

    const fromFlag = await run(bare, "--cycle", "2");
    assert.equal(fromFlag.exit, 0, fromFlag.summary);

    const agreeing = await run(second, "--cycle", "2");
    assert.equal(agreeing.exit, 0, agreeing.summary);

    const conflicting = await run(second, "--cycle", "3");
    assert.equal(conflicting.exit, 1);
    assert.equal(conflicting.reason, "invalid-input");
    assert.match(conflicting.summary, /cycle/u);
  });

  test("lint run validates a claims file and refuses a missing or invalid cycle", async (t) => {
    const { write, run } = claimsFixture(t);
    const file = write("claims.json", { rows: [INSPECTED] });

    for (const args of [
      [file],
      [file, "--cycle", "0"],
      [file, "--cycle", "x"],
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential runs share one lines buffer
      const refused = await run(...args);

      assert.equal(refused.exit, 1, args.join(" "));
      assert.equal(refused.reason, "invalid-input");
      assert.match(refused.summary, /cycle/u);
    }
  });

  test("lint run validates a claims file and refuses a bad path or content", async (t) => {
    const { f, write, run } = claimsFixture(t);
    const outside = f.artifact("claims.json", JSON.stringify({ rows: [] }));
    const notJson = write("verification/1/claims.txt", "{}");
    const broken = write("verification/1/claims-broken.json", "{nope");

    const absent = path.join(
      f.session,
      "verification",
      "1",
      "claims-gone.json"
    );

    for (const target of [absent, outside, notJson, broken]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential runs share one lines buffer
      const refused = await run(target, "--cycle", "1");

      assert.equal(refused.exit, 1, target);
      assert.equal(refused.reason, "invalid-input", target);
    }
  });

  test("lint run validates a claims file and refuses the edit and fix flags", async (t) => {
    const { f, write, run } = claimsFixture(t);
    const file = write("verification/1/claims.json", { rows: [INSPECTED] });

    const fields = f.artifact(
      "edit.json",
      JSON.stringify({
        class: "non-intent",
        affects: [],
        rationale: "r",
        diffRef: "d",
      })
    );

    for (const flags of [
      ["--edit", fields],
      ["--json", "{}"],
      ["--fix"],
      ["--fix-review-lite"],
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential runs share one lines buffer
      const refused = await run(file, ...flags);

      assert.equal(refused.exit, 1, flags.join(" "));
      assert.equal(refused.reason, "invalid-input");
    }
  });
});

describe("lint run corrections files", () => {
  const CORRECTION = {
    id: "A1.9",
    req: "REQ-1",
    claim: "a grade that outran its evidence",
    grade: "not proved",
    reason: "the evidence shows less",
  };

  test("lint run accepts a good corrections file, an ID that no claims file holds and no report beside it, and writes nothing", async (t) => {
    const { f, write, run } = claimsFixture(t);

    const file = write("verification/1/corrections.json", {
      rows: [CORRECTION],
      retire: ["A2"],
      limits: ["no browser"],
    });

    const before = fs.readFileSync(file, "utf-8");
    const ledger = foldLedger(f.session).records.length;
    const checked = await run(file);

    assert.equal(checked.exit, 0, checked.summary);
    assert.match(
      checked.summary,
      /^corrections: 1 rows, cycle 1, 0 errors; sha256:/u
    );

    const value = readJson(
      defined(checked.path),
      withFields({ kind: text, rows: numeric, warnings: listOf(text) })
    );

    assert.equal(value.kind, "corrections");
    assert.deepEqual(value.warnings, []);
    assert.equal(fs.readFileSync(file, "utf-8"), before);
    assert.equal(foldLedger(f.session).records.length, ledger);

    const emptied = await run(write("verification/2/corrections.json", {}));
    assert.equal(emptied.exit, 0, emptied.summary);
  });

  test("lint run names each defect of a bad corrections file with its place", async (t) => {
    const { write, run } = claimsFixture(t);

    const file = write("verification/1/corrections.json", {
      rows: [
        { ...CORRECTION, claim: undefined },
        { ...CORRECTION, id: "A2", grade: "bogus" },
        { ...CORRECTION, id: "A 3" },
        { ...CORRECTION, id: "A4", grade: "observed" },
        { ...CORRECTION, id: "A5", evidence: ["verification/1/missing.log"] },
      ],
    });

    const refused = await run(file);

    assert.equal(refused.exit, 1);
    assert.equal(refused.reason, "invalid-input");
    assert.match(refused.summary, /row 0 id A1\.9 field claim/u);
    assert.match(refused.summary, /row 1 id A2 field grade/u);
    assert.match(refused.summary, /row 2 id A 3 field id/u);
    assert.match(
      refused.summary,
      /row 3 id A4 field grade is invalid; expected not proved/u
    );
    assert.match(refused.summary, /A5[^;]*verification\/1\/missing\.log/u);

    const unknown = write("verification/1/corrections-2.json", {
      rows: [],
      concerns: [],
    });

    const stray = await run(unknown);

    assert.equal(stray.exit, 1);
    assert.equal(stray.reason, "invalid-input");
    assert.match(stray.summary, /corrections .*unknown key concerns/u);
  });

  test("lint run takes the cycle flag and refuses the edit and fix flags for a corrections file", async (t) => {
    const { write, run } = claimsFixture(t);
    const file = write("corrections.json", { rows: [CORRECTION] });

    const missing = await run(file);
    assert.equal(missing.exit, 1);
    assert.match(missing.summary, /corrections file needs a cycle/u);

    const flagged = await run(file, "--cycle", "2");
    assert.equal(flagged.exit, 0, flagged.summary);
    assert.match(flagged.summary, /cycle 2/u);

    for (const flags of [["--fix"], ["--json", "{}"], ["--fix-review-lite"]]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential runs share one lines buffer
      const refused = await run(file, "--cycle", "2", ...flags);

      assert.equal(refused.exit, 1, flags.join(" "));
      assert.equal(refused.reason, "invalid-input");
    }
  });
});

// SECTION: Plan fixes

// The bound spec requires REQ-1, so the clean plan cites it.
const CLEAN_PLAN = PLAN;

const FIX_PLAN = CLEAN_PLAN.replace(
  "| T1 | Change a file |",
  "| T1 | Old title |"
);

assert.notEqual(FIX_PLAN, CLEAN_PLAN);

const FIX_NAME = "fix.plan.md";

const fixFixture = async (t: { after: (fn: () => void) => void }) => {
  const f = sessionFixture({ memory: true });
  t.after(f.cleanup);
  const file = f.artifact(FIX_NAME, FIX_PLAN);
  f.artifact("s.spec.md", SPEC);

  const add = async (record: JsonObject) =>
    await appendRecords(f.session, record, f.deps);

  await add({
    kind: "bind",
    by: "orchestrator",
    key: "bind",
    data: { spec: "s.spec.md", plan: FIX_NAME },
  });

  const run = async (...args: string[]) => {
    f.lines.length = 0;

    const exit = await main(
      ["lint", "run", file, ...args, "--session", f.session],
      f.deps
    );

    return { exit, ...f.output() };
  };

  const source = () => fs.readFileSync(file, "utf-8");
  const records = () => foldLedger(f.session).records.length;

  return { f, file, add, run, source, records };
};

describe("lint run --fix", () => {
  test("lint run reports Task Map title drift as a warning and --fix then clears it", async (t) => {
    const { run, source } = await fixFixture(t);

    const shape = withFields({
      errors: listOf(withFields({ code: text })),
      warnings: listOf(withFields({ code: text })),
    });

    const before = await run();
    assert.equal(before.exit, 0, before.summary);
    const drifted = readJson(defined(before.path), shape);
    assert.deepEqual(drifted.errors, []);

    assert.deepEqual(
      drifted.warnings
        .map((entry) => entry.code)
        .filter((code) => code === "task-map-title"),
      ["task-map-title"]
    );

    const fix = await run("--fix");
    assert.equal(fix.exit, 0, fix.summary);

    const fixed = readJson(
      defined(fix.path),
      withFields({
        hash: text,
        errors: listOf(withFields({ code: text })),
        fixed: listOf(text),
      })
    );

    assert.equal(fixed.fixed.length, 1);
    assert.deepEqual(fixed.errors, []);
    assert.match(fix.summary, /fixed 1/u);

    assert.equal(source(), CLEAN_PLAN);
    assert.equal(fixed.hash, artifactHash("plan", source()));

    const rerun = await run();
    const cleared = readJson(defined(rerun.path), shape);

    assert.ok(
      !cleared.warnings.some((entry) => entry.code === "task-map-title")
    );
  });

  test("lint run --fix is idempotent and writes nothing for a clean plan", async (t) => {
    const { run, source, records } = await fixFixture(t);
    const first = await run("--fix");
    assert.equal(first.exit, 0, first.summary);
    const fixedSource = source();
    const ledger = records();

    const second = await run("--fix");
    assert.equal(second.exit, 0, second.summary);
    assert.equal(source(), fixedSource);
    assert.equal(records(), ledger);

    const value = readJson(
      defined(second.path),
      withFields({ fixed: listOf(text) })
    );

    assert.deepEqual(value.fixed, []);
  });

  test("lint run --fix escapes a pipe in a synced title and keeps the other cells", async (t) => {
    const { f, run } = await fixFixture(t);
    const heading = "Change a | file";

    const piped = CLEAN_PLAN.replace(
      "| T1 | Change a file | The file has the requested behavior. |",
      "| T1 | Old title | The file has the requested behavior. |"
    ).replace("### T1 — Change a file", `### T1 — ${heading}`);

    f.artifact("fix.plan.md", piped);
    const result = await run("--fix");

    assert.equal(result.exit, 0, result.summary);

    assert.ok(
      fs
        .readFileSync(path.join(f.root, "fix.plan.md"), "utf-8")
        .includes(
          String.raw`| T1 | Change a \| file | The file has the requested behavior. | none | SC1 |`
        )
    );
  });

  test("lint run --fix refuses a needed rewrite of an approved plan", async (t) => {
    const { add, run, source, records } = await fixFixture(t);
    const spec = artifactHash("spec", SPEC);

    await add({
      kind: "confirm",
      by: "user",
      key: "confirm",
      quote: "I confirm the spec",
      data: { spec },
    });

    await add({
      kind: "approval",
      by: "user",
      key: "approval",
      quote: "I approve the plan",
      data: { spec, plan: artifactHash("plan", FIX_PLAN) },
    });

    const before = source();
    const ledger = records();
    const refused = await run("--fix");

    assert.equal(refused.exit, 1);
    assert.equal(refused.reason, "invalid-input");
    assert.match(refused.summary, /lint run --edit/u);
    assert.equal(source(), before);
    assert.equal(records(), ledger);
  });

  test("lint run --fix refuses a needed rewrite of a reviewed plan", async (t) => {
    const { f, run, source } = await fixFixture(t);

    const round = path.join(
      f.session,
      ".state",
      "reviews",
      "plan-fix.plan",
      "round-1"
    );

    fs.mkdirSync(round, { recursive: true });
    const before = source();

    // A round without findings.json is still running and does not lock the plan.
    fs.writeFileSync(path.join(round, "round.json"), "{}");
    const running = await run("--fix");
    assert.equal(running.exit, 0, running.summary);
    fs.writeFileSync(path.join(f.root, FIX_NAME), before);

    fs.writeFileSync(path.join(round, "findings.json"), '{"findings":[]}');
    const refused = await run("--fix");

    assert.equal(refused.exit, 1);
    assert.equal(refused.reason, "invalid-input");
    assert.equal(source(), before);
  });

  test("lint run --fix leaves an approved plan alone when nothing needs fixing", async (t) => {
    const { f, add, run, source } = await fixFixture(t);
    const spec = artifactHash("spec", SPEC);
    f.artifact(FIX_NAME, CLEAN_PLAN);

    await add({
      kind: "confirm",
      by: "user",
      key: "confirm",
      quote: "I confirm the spec",
      data: { spec },
    });

    await add({
      kind: "approval",
      by: "user",
      key: "approval",
      quote: "I approve the plan",
      data: { spec, plan: artifactHash("plan", CLEAN_PLAN) },
    });

    const result = await run("--fix");

    assert.equal(result.exit, 0, result.summary);
    assert.equal(source(), CLEAN_PLAN);
  });

  test("lint run --fix refuses a non-plan, unreadable or parse-broken target and combined flags", async (t) => {
    const { f, file, source } = await fixFixture(t);

    const broken = f.artifact(
      "broken.plan.md",
      FIX_PLAN.replace("- [SC1]", "- [SCx]")
    );

    const spec = f.artifact("other.spec.md", SPEC);
    const brokenBefore = fs.readFileSync(broken, "utf-8");
    const before = source();

    const fields = f.artifact(
      "edit.json",
      JSON.stringify({
        class: "non-intent",
        affects: [],
        rationale: "r",
        diffRef: "d",
      })
    );

    const cases: [string, string[]][] = [
      ["non-plan", [spec, "--fix"]],
      ["unreadable", [path.join(f.root, "gone.plan.md"), "--fix"]],
      ["parse-broken", [broken, "--fix"]],
      ["edit", [file, "--fix", "--edit", fields]],
      ["json", [file, "--fix", "--json", "{}"]],
      ["cycle", [file, "--fix", "--cycle", "1"]],
      ["fix-review-lite", [file, "--fix", "--fix-review-lite"]],
    ];

    for (const [label, args] of cases) {
      f.lines.length = 0;

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential runs share one lines buffer
      const exit = await main(
        ["lint", "run", ...args, "--session", f.session],
        f.deps
      );

      const refused = f.output();
      assert.equal(exit, 1, label);
      assert.equal(refused.reason, "invalid-input", label);
    }

    assert.equal(source(), before);
    assert.equal(fs.readFileSync(broken, "utf-8"), brokenBefore);
  });
});
