import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";

import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { artifactHash } from "../../../skills/dispatch/scripts/toolkit/artifacts.ts";
import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import { parseDesign } from "../../../skills/dispatch/scripts/toolkit/domain/design.ts";
import { parseSpec } from "../../../skills/dispatch/scripts/toolkit/domain/spec.ts";
import { appendRecord } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { lintArtifact } from "../../../skills/dispatch/scripts/toolkit/lint.ts";
import { loadPlan } from "../../../skills/dispatch/scripts/toolkit/plan-view.ts";
import { defined } from "../../helpers/guards.ts";
import { listOf, readJson, withFields, text } from "./helpers/json.ts";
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
  "- [SC1] File works",
  "  - Changes: src/file.ts",
  "  - Check: `node --test tests/file.test.ts`",
  "  - Evidence: check",
  "",
  "## Verification Plan",
  "### Automated Tests",
  "- `npm run lint`",
  "",
].join("\n");

const SPEC =
  "# Spec\n## Requirements\n### REQ-1 — Works\n- Acceptance: works\n## Decisions\n### DEC-1 — Use it\n";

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
    /lint run <artifact> --session <session> \[--edit <fields\.json\|-> \| --json <json>\]/u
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

describe("lint severity", () => {
  test("lint results carry severity, refuse critical defects and preserve structure as warnings", async () => {
    // lint results carry only kind hash errors and warnings
    {
      const a = await lint(
        "a.plan.md",
        `${PLAN}\n## Review Findings & Resolutions\nold\n`
      );

      const b = await lint(
        "b.plan.md",
        `${PLAN}\n## Review Findings & Resolutions\nnew\n`
      );

      const spec = await lint("withFields.spec.md", SPEC);

      const design = await lint(
        "withFields.design.md",
        "# Design\n## Increment Dependency Graph\n"
      );

      fs.mkdirSync(path.join(scoped.root, "src"), { recursive: true });
      fs.writeFileSync(path.join(scoped.root, "src", "file.ts"), "File\n");
      const context = await lint("withFields.context.md", CONTEXT_MAP);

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
          "| I01 | 1 | First | I02 | src/a.ts |\n| I02 | 2 | Second | I01 | src/b.ts |",
          "cycle",
        ],
        [
          "| I01 | 1 | First | none | src/a.ts |\n| I01 | 2 | Again | none | src/b.ts |",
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
    "# Design\n## Approach\nRef `src/missing.ts:1`.\n## Increment Dependency Graph\n| I01 | 1 | First | none | src/file.ts |\n"
  );

  const planLint = lintArtifact(planFile, { repositoryRoot: f.root });
  assert.ok(planLint.errors.some((d) => d.code === "broken-citation"));
  const designLint = lintArtifact(designFile, { repositoryRoot: f.root });
  assert.ok(designLint.errors.some((d) => d.code === "broken-citation"));
  f.artifact("s.spec.md", SPEC);
  await appendRecord(
    f.session,
    {
      kind: "bind",
      by: "orchestrator",
      key: "bind",
      data: { spec: "s.spec.md", plan: "drifted.plan.md" },
    },
    f.deps
  );
  const loaded = loadPlan(f.session, readManifest(f.session));
  assert.equal(loaded.tasks[0]?.id, "T1");
});

// SECTION: Governing traceability

const SPEC_PIN = `sha256:${"a".repeat(64)}`;
const reqId = (n: number) => `REQ-${n}`;

const specOf = (count: number) =>
  [
    "# Spec",
    "## Requirements",
    ...Array.from({ length: count }, (_, index) => [
      `### REQ-${index + 1} — Requirement ${index + 1}`,
      "- Acceptance: it works",
    ]).flat(),
    "## Decisions",
    "### DEC-1 — Use it",
    "",
  ].join("\n");

const OUTCOME = "`lint run` fails closed on broken artifacts";
const ROLLBACK = "Revert the landed commit";

const incrementBlock = (id: string, scope: string) => [
  `### ${id}`,
  `- ${id} behaviour is enforced.`,
  "<details>",
  "",
  `- Outcome: ${OUTCOME}`,
  `- Scope: ${scope}`,
  "- Non-scope: other modules",
  "- Observable behavior: the gate refuses",
  "- Affected contracts: lint output",
  "- Validation: node --test",
  `- Rollback boundary: ${ROLLBACK}`,
  "- Parallel safety: unsafe beside others",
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
    "## Alternatives & Decisions",
    "- Chosen.",
    "",
    "## Risks, Security & Operations",
    "- Risks.",
    "",
    "## Architecture & Boundaries",
    "- How.",
    "",
    "## Increment Dependency Graph",
    "| ID | Priority | Summary | Prerequisites | Paths |",
    "| --- | --- | --- | --- | --- |",
    ...["I01", "I02", "I03", "I04"].map((id, index) => {
      const owned = paths[id] ?? "`src/{file,other}.ts`, `tests/**`";
      const before = index === 0 ? "none" : `I0${index}`;

      return `| ${id} | ${index + 1} | Step | ${before} | ${owned} |`;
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
}

const planOf = ({
  increment = "I01",
  satisfies,
  changes = ["src/file.ts"],
  design,
  parent = "x.design.md",
  traced = true,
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
    ...(traced
      ? [
          "## Technical-Design Traceability",
          `- Approved revision: \`${artifactHash("design", design)}\``,
          `- Increment ID and inherited contract: ${increment} — Outcome: ${OUTCOME}. Rollback boundary: ${ROLLBACK}.`,
          "- Prerequisite evidence: none",
          "- Acceptance mapping: src/file.ts → SC1",
          "",
        ]
      : []),
    "## Proposed Changes",
    "### T1 — Change files",
    ...changes.flatMap((file) => [
      `#### [MODIFY] ${file}`,
      "- Changes: implements behavior.",
    ]),
    "",
    "## Success Criteria",
    "- [SC1] Files work",
    `  - Satisfies: ${satisfies.join(", ")}`,
    `  - Changes: ${changes.join(", ")}`,
    "  - Check: `node --test tests/file.test.ts`",
    "  - Evidence: check",
    "",
    "## Verification Plan",
    "### Automated Tests",
    "- `npm run lint`",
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

const BOUND = { data: { spec: "s.spec.md", design: "x.design.md" } };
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
      bind: BOUND,
    });

    assert.deepEqual(result.errors, []);
    assert.deepEqual(
      result.warnings.filter((item) => item.code === "outside-increment"),
      []
    );

    // The same plan resolves its bind from a ledger fold.
    const folded = lintArtifact(file, {
      repositoryRoot: f.root,
      fold: { records: [{ kind: "bind", data: BOUND.data }] },
    });

    assert.deepEqual(folded.errors, []);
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
      bind: BOUND,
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
        bind: BOUND,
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
    const bound = { repositoryRoot: f.root, bind: BOUND };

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
          "Plan path docs/stray.md is outside increment I01 scope.",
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
      { repositoryRoot: f.root, bind: BOUND }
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
      { repositoryRoot: f.root, bind: BOUND }
    );

    assert.deepEqual(scopedResult.errors, []);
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
      bind: { data: { spec: "gone.spec.md", design: "x.design.md" } },
    });

    assert.deepEqual(
      noSpec.errors.map((item) => [item.code, item.severity]),
      [["governing-missing", "defect"]]
    );
    assert.match(defined(noSpec.errors[0]).message, /gone\.spec\.md/u);

    const noDesign = lintArtifact(plan, {
      repositoryRoot: f.root,
      bind: { data: { spec: "s.spec.md", design: "gone.design.md" } },
    });

    assert.deepEqual(codesOf(noDesign.errors), ["governing-missing"]);
    assert.match(defined(noDesign.errors[0]).message, /gone\.design\.md/u);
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

    const bound = lintArtifact(plan, { repositoryRoot: f.root, bind: BOUND });

    assert.deepEqual(
      bound.errors.map((item) => [item.code, item.severity]),
      [["governing-missing", "defect"]]
    );

    const boundDesign = lintArtifact(f.artifact("y.design.md", design), {
      repositoryRoot: f.root,
      bind: BOUND,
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
      { repositoryRoot: f.root, bind: BOUND }
    );

    assert.deepEqual(complete.errors, []);

    const partial = lintArtifact(
      f.artifact(
        "partial.design.md",
        designOf({
          approach: [...APPROACH.slice(0, 2), "- REQ-99 → Stray in `I01`."],
        })
      ),
      { repositoryRoot: f.root, bind: BOUND }
    );

    assert.deepEqual(
      partial.errors.map((item) => [item.code, item.severity]),
      [
        ["unknown-requirement", "defect"],
        ...Array.from({ length: 11 }, () => [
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
