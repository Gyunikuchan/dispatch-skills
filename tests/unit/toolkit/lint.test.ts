import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

import { incrementDesignSource } from "../../../scripts/fixtures/brief-golden-inputs.ts";
import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { artifactHash } from "../../../skills/dispatch/scripts/toolkit/artifacts.ts";
import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { lintArtifact } from "../../../skills/dispatch/scripts/toolkit/lint.ts";
import { loadPlan } from "../../../skills/dispatch/scripts/toolkit/plan-view.ts";
import { reportRel } from "../../../skills/dispatch/scripts/toolkit/verification-layout.ts";
import {
  planOf,
  minimalSpec,
  planHeader,
  taskMap,
  fileEntries,
  successCriteria,
  agentDetails,
  traceability,
  cleanSpec,
} from "../../helpers/artifacts.ts";
import {
  defined,
  listOf,
  numeric,
  text,
  withFields,
  narrow,
} from "../../helpers/guards.ts";
import type { JsonObject } from "../../helpers/guards.ts";
import { recordBound } from "../../helpers/ledger-setup.ts";
import { callTool, expectCall } from "../../helpers/session-call.ts";
import { sessionFixture } from "../../helpers/session-world.ts";
import { patchManifest } from "./helpers/session.ts";

const scoped = sessionFixture({ memory: true });

const PLAN = planOf(
  [
    {
      id: "T1",
      title: "Change a file",
      criteria: ["SC1"],
      files: ["[NEW] src/file.ts"],
    },
  ],
  { checks: ["node --test tests/file.test.ts", "npm run lint"] }
);

const SPEC = `${minimalSpec()}## Decisions\n### DEC-1 — Use it\n`;

const lint = async (name: string, source: string) => {
  const { exit, output, value } = await callTool(scoped, [
    "lint",
    "run",
    scoped.artifact(name, source),
  ]);

  const result = narrow(
    value,
    withFields({
      kind: text,
      hash: text,
      errors: listOf(withFields({ code: text })),
      warnings: listOf(withFields({ code: text })),
    })
  );

  return { exit, output, result };
};

test("lint run arity refusal names usage", async () => {
  const { output } = await expectCall(scoped, 1, ["lint", "run"]);

  assert.equal(output.reason, "usage");
  assert.match(output.summary, /lint run <artifact> --session <session>/u);
});

test("lint run names a faulty edit field and the values it takes, not the fields that the ledger supplies", async () => {
  const fields = {
    class: "typo",
    affects: ["T1"],
    rationale: "Because.",
    diffRef: "HEAD",
  };

  const { output } = await expectCall(scoped, 1, [
    "lint",
    "run",
    "a.plan.md",
    "--json",
    JSON.stringify(fields),
  ]);

  assert.equal(output.reason, "invalid-input");
  assert.match(output.summary, /class.*non-intent, intent, dependency/u);
  assert.doesNotMatch(output.summary, /artifact|after/u);
});

test("a warning keeps lint run at exit 0, and the plan hash ignores its findings section", async () => {
  // A criterion that names no requirement is a warning.
  const untraced = PLAN.replace("(REQ-1 · check)", "(· check)");

  const [first, second] = [
    await lint(
      "a.plan.md",
      `${untraced}\n## Review Findings & Resolutions\nold\n`
    ),
    await lint(
      "b.plan.md",
      `${untraced}\n## Review Findings & Resolutions\nnew\n`
    ),
  ];

  assert.equal(first.exit, 0);
  assert.deepEqual(first.result.errors, []);
  assert.ok(
    first.result.warnings.some((item) => item.code === "missing-satisfies")
  );
  assert.equal(first.result.hash, second.result.hash);
});

test("a defect of a plan, spec or design refuses lint run and names the kind", async () => {
  for (const [kind, source, code] of [
    ["plan", PLAN.replace("- [SC1]", "- [SCx]"), "criterion-id"],
    ["spec", SPEC.replace("> **Status:** draft\n\n", ""), "missing-status"],
    [
      "design",
      "# Design\n## Increment Dependency Graph\n",
      "missing-increments",
    ],
  ] as const) {
    const refused = await lint(`bad.${kind}.md`, source);

    assert.equal(refused.exit, 4, kind);
    assert.equal(refused.output.reason, "lint-errors", kind);
    assert.equal(refused.result.kind, kind);
    assert.ok(
      refused.result.errors.some((item) => item.code === code),
      kind
    );
  }
});

test("lintArtifact reports broken-citation while loadPlan stays immune", async () => {
  const f = sessionFixture({ memory: true });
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
  await recordBound(f, { spec: "s.spec.md", plan: "drifted.plan.md" });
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

const incrementBlock = (id: string) => [
  `### ${id}`,
  `- ${BEHAVIOUR}`,
  "<details>",
  "<summary>Increment contract</summary>",
  "",
  "- Scope: none",
  "- Non-scope: other modules",
  `- Affected contracts: ${AFFECTED}`,
  "- Validation: node --test",
  `- Rollback boundary: ${ROLLBACK}`,
  "</details>",
  "",
];

interface DesignOptions {
  approach: string[];
  paths?: Record<string, string>;
}

const designOf = ({ approach, paths = {} }: DesignOptions) =>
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
    ...["I01", "I02", "I03", "I04"].flatMap((id) => incrementBlock(id)),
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

const incrementPlan = ({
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
    ...planHeader({
      parent: `\`${parent}\` · ${increment}`,
      risk: "low — isolated",
      scope: "src/file.ts",
    }),
    ...taskMap([{ id: "T1", title: "Change files", criteria: ["SC1"] }]),
    "## Proposed Changes",
    "### T1 — Change files",
    ...fileEntries(changes.map((file) => `[MODIFY] ${file}`)),
    "",
    ...successCriteria([
      {
        id: "SC1",
        title: "Files work",
        evidence: "check",
        satisfies: satisfies.join(", "),
      },
    ]),
    ...agentDetails(
      ["node --test tests/file.test.ts", "npm run lint"],
      traced ? traceability(increment, design) : []
    ),
  ].join("\n");

const traceFixture = (specCount = 13) => {
  const f = sessionFixture({ memory: true });
  f.artifact("s.spec.md", specOf(specCount));

  return f;
};

const codesOf = (items: readonly { code: string }[]) =>
  items.map((item) => item.code);

const BOUND = { spec: "s.spec.md", design: "x.design.md" };
const SCOPED = [1, 2, 3, 4, 5, 13].map(reqId);

describe("governing traceability", () => {
  test("a bound increment plan lints against only its scoped requirements", () => {
    const f = traceFixture();
    const design = designOf({ approach: APPROACH });
    f.artifact("x.design.md", design);

    const file = f.artifact(
      "i01.plan.md",
      incrementPlan({ satisfies: SCOPED, design })
    );

    const result = lintArtifact(file, {
      repositoryRoot: f.root,
      binding: BOUND,
    });

    assert.deepEqual(result.errors, []);
    assert.deepEqual(
      result.warnings.filter((item) => item.code === "design-traceability"),
      []
    );
  });

  test("a bound design plan whose Parent pin names no increment warns without blocking", () => {
    const f = traceFixture();
    const design = designOf({ approach: APPROACH });
    f.artifact("x.design.md", design);

    const file = f.artifact(
      "bare.plan.md",
      incrementPlan({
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

  test("a bound increment plan omitting a scoped requirement or citing an out-of-scope one is blocked", () => {
    const f = traceFixture();
    const design = designOf({ approach: APPROACH });
    f.artifact("x.design.md", design);

    const lintCiting = (name: string, satisfies: string[]) =>
      lintArtifact(f.artifact(name, incrementPlan({ satisfies, design })), {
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

  test("a bound increment plan with stale traceability or out-of-scope paths is blocked", () => {
    const f = traceFixture();
    const design = designOf({ approach: APPROACH });
    f.artifact("x.design.md", design);
    const bound = { repositoryRoot: f.root, binding: BOUND };

    const paths = lintArtifact(
      f.artifact(
        "paths.plan.md",
        incrementPlan({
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
      paths.warnings.filter((item) => item.code === "design-traceability"),
      []
    );

    const stale = lintArtifact(
      f.artifact(
        "stale.plan.md",
        incrementPlan({
          satisfies: SCOPED,
          design: `${design}\n- Edited later.\n`,
        })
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
        incrementPlan({ satisfies: SCOPED, design, traced: false })
      ),
      bound
    );

    assert.deepEqual(codesOf(missing.errors), ["design-traceability"]);
  });

  test("an increment no Approach bullet or Scope line assigns a requirement is blocked", () => {
    const f = traceFixture();

    const design = designOf({
      approach: ["- REQ-1 → Lint gate in `I01`."],
    });

    f.artifact("x.design.md", design);

    const result = lintArtifact(
      f.artifact(
        "i02.plan.md",
        incrementPlan({ increment: "I02", satisfies: [reqId(1)], design })
      ),
      { repositoryRoot: f.root, binding: BOUND }
    );

    assert.deepEqual(
      result.errors.map((item) => [item.code, item.severity]),
      [["scoped-requirement-missing", "defect"]]
    );
  });

  test("a bound governing artifact that is unreadable fails closed", () => {
    const f = traceFixture();
    const design = designOf({ approach: APPROACH });
    f.artifact("x.design.md", design);

    const plan = f.artifact(
      "i01.plan.md",
      incrementPlan({ satisfies: SCOPED, design })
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

  test("a Parent pin blocks traceability defects and keeps out-of-scope paths advisory", () => {
    const f = traceFixture();
    const design = designOf({ approach: APPROACH });
    f.artifact("x.design.md", design);

    const result = lintArtifact(
      f.artifact(
        "pinned.plan.md",
        incrementPlan({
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
        .filter((item) => item.code === "design-traceability")
        .map((item) => item.message),
      ["Plan path docs/stray.md is outside increment I01 Paths."]
    );
  });

  test("an unreadable pinned governing spec warns without blocking", () => {
    const f = traceFixture();

    const plan = f.artifact(
      "spec-pinned.plan.md",
      incrementPlan({ satisfies: [reqId(1)], design: "" }).replace(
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

  test("an unparseable governing spec blocks when bound and warns when pinned", () => {
    const f = traceFixture();
    f.artifact("s.spec.md", "# Spec\n\nNo requirements here.\n");
    const design = designOf({ approach: APPROACH });
    f.artifact("x.design.md", design);

    const plan = f.artifact(
      "spec-pinned.plan.md",
      incrementPlan({ satisfies: [reqId(1)], design: "" }).replace(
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
    assert.match(defined(bound.errors[0]).message, /s\.spec\.md/u);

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

  test("a pinned design that cannot scope the plan gives one warning that names it", () => {
    const f = traceFixture();
    const design = designOf({ approach: APPROACH });
    f.artifact("x.design.md", design);
    f.artifact("broken.design.md", "# Design\n");

    for (const [parent, increment, code] of [
      ["broken.design.md", "I01", "design-traceability"],
      ["x.design.md", "I09", "design-traceability"],
      ["gone.design.md", "I01", "governing-missing"],
    ] as const) {
      const result = lintArtifact(
        f.artifact(
          "pinned.plan.md",
          incrementPlan({ increment, satisfies: SCOPED, design, parent })
        ),
        { repositoryRoot: f.root }
      );

      assert.deepEqual(result.errors, [], parent);
      assert.deepEqual(
        codesOf(
          result.warnings.filter((item) => item.message.includes(parent))
        ),
        [code],
        parent
      );
    }
  });

  test("a bound design omitting or misciting spec requirements is blocked", () => {
    const f = traceFixture();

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

  test("a design increment that maps to no REQ blocks lint", () => {
    const f = traceFixture();

    const { errors } = lintArtifact(
      f.artifact(
        "a.design.md",
        designOf({ approach: ["- REQ-1 → Lint gate in `I01`–`I03`."] })
      ),
      { repositoryRoot: f.root }
    );

    assert.deepEqual(
      errors
        .filter((item) => item.code === "unmapped-increment")
        .map((item) => [item.severity, /I0\d/u.exec(item.message)?.[0]]),
      [["defect", "I04"]]
    );
  });
});

// SECTION: Claims files

const claimsFixture = () => {
  const f = sessionFixture({ memory: true });
  patchManifest(f.session, { host: "codex" });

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
    const { exit, output } = await callTool(f, ["lint", "run", ...args]);

    return { exit, ...output };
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

/** Records cycle 1, so that `INSPECTED` and `TESTED` are carried rows. */
const carryRows = async (
  { f, write }: ReturnType<typeof claimsFixture>,
  {
    bound = true,
    spec = minimalSpec(),
  }: { bound?: boolean; spec?: string } = {}
) => {
  f.artifact("work.spec.md", spec);

  if (bound) {
    f.artifact("work.plan.md", PLAN);
    await recordBound(f, { spec: "work.spec.md", plan: "work.plan.md" });
  }

  write("verification/1/test.log", "ok\n");
  write("verification/1/claims.json", { rows: [INSPECTED, TESTED] });

  await appendRecords(
    f.session,
    {
      kind: "integrate",
      by: "orchestrator",
      key: "integrate:verification:1",
      data: {
        phase: "verification",
        cycle: 1,
        head: "a".repeat(40),
        reason: "first pass",
        open: [],
        report: "verification/1/report.txt",
        claims: ["verification/1/claims.json"],
        spec: "work.spec.md",
        target: "other",
      },
    },
    f.deps
  );
};

describe("lint run claims files", () => {
  test("lint run refuses every row that reuses a carried ID and writes nothing", async () => {
    const fixture = claimsFixture();
    const { f, write, run } = fixture;

    await carryRows(fixture);

    const file = write("verification/2/claims.json", {
      rows: [
        { ...INSPECTED, claim: "REQ-1 holds, reworded" },
        { ...TESTED, req: "REQ-3" },
      ],
    });

    const before = fs.readFileSync(file, "utf-8");
    const ledger = foldLedger(f.session).records.length;
    const { exit, reason, summary } = await run(file);

    assert.deepEqual([exit, reason], [1, "invalid-input"]);
    assert.match(summary, /row A1 [^;]*REQ-1: REQ-1 holds/u);
    assert.match(summary, /row A2 [^;]*REQ-2: REQ-2 holds/u);
    assert.equal(fs.readFileSync(file, "utf-8"), before);
    assert.equal(foldLedger(f.session).records.length, ledger);
  });

  test("lint run passes a carried row at another grade and a new ID", async () => {
    const fixture = claimsFixture();
    const { write, run } = fixture;

    await carryRows(fixture);

    const { exit, summary } = await run(
      write("verification/2/claims.json", {
        rows: [
          { ...INSPECTED, grade: "failed", issue: "2:V1" },
          { ...INSPECTED, id: "A3", claim: "another claim" },
        ],
      })
    );

    assert.equal(exit, 0, summary);
  });

  test("lint run refuses a reworded carried claim in a session with no bind", async () => {
    const fixture = claimsFixture();
    const { write, run } = fixture;

    await carryRows(fixture, { bound: false });

    const { exit, reason, summary } = await run(
      write("verification/2/claims.json", {
        rows: [{ ...INSPECTED, claim: "REQ-1 holds, reworded" }],
      })
    );

    assert.deepEqual([exit, reason], [1, "invalid-input"]);
    assert.match(summary, /row A1 /u);
  });

  test("lint run validates a claims file and writes nothing", async () => {
    const { f, write, run } = claimsFixture();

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

    const value = narrow(
      refused.value,
      withFields({ kind: text, hash: text, rows: numeric, cycle: numeric })
    );

    assert.equal(value.kind, "claims");
    assert.equal(value.rows, 3);
    assert.equal(value.cycle, 1);
    assert.equal(fs.readFileSync(file, "utf-8"), before);
    assert.equal(foldLedger(f.session).records.length, ledger);
  });

  test("lint run warns once, naming each insider phrase, and still passes", async () => {
    const { write, run } = claimsFixture();

    write("verification/1/test.log", "ok\n");

    const file = write("verification/1/claims.json", {
      rows: [
        { ...TESTED, claim: "REQ-2 holds, per this lead" },
        {
          ...TESTED,
          id: "A3",
          req: "REQ-3",
          claim: "REQ-3 holds with the session plan, HEAD and the lead",
        },
      ],
      limits: ["subagent output is unchecked"],
    });

    const { exit, ok, value } = await run(file);

    assert.equal(exit, 0);
    assert.equal(ok, true);

    const { warnings } = narrow(value, withFields({ warnings: listOf(text) }));

    assert.deepEqual(
      warnings.filter((warning) => warning.startsWith("process words")),
      [
        'process words in claim text: A2 claim "this lead"; limits[0] "subagent"; repair: say in plain words what was tested or what stays unproved, and move method notes to the report',
      ]
    );
  });

  test("lint run looks for insider phrases in every text of a row that the page shows", async () => {
    const { write, run } = claimsFixture();

    write("verification/1/page.png", "image");

    const file = write("verification/1/claims.json", {
      rows: [
        {
          ...TESTED,
          grade: "observed",
          evidence: ["verification/1/page.png"],
          action: "Asked two subagents",
          observed: "The Orchestrator saw it",
          captions: {
            "verification/1/page.png": "Page of another agent's run",
          },
        },
        {
          id: "A3",
          req: "REQ-3",
          claim: "REQ-3 holds",
          grade: "not proved",
          reason: "The brief leaves it out",
        },
      ],
    });

    const { value } = await run(file);
    const { warnings } = narrow(value, withFields({ warnings: listOf(text) }));
    const warning = warnings.join("\n");

    for (const place of [
      'A2 action "subagents"',
      'A2 observed "orchestrator"',
      'A2 captions "another agent\'s"',
      'A3 reason "the brief"',
    ]) {
      assert.ok(warning.includes(place), place);
    }
  });

  test("lint run warns of each in-scope REQ that no row of the cycle names", async () => {
    const third = { ...INSPECTED, id: "A3", req: "REQ-3" };
    const lacking = [INSPECTED, TESTED];

    type Fixture = ReturnType<typeof claimsFixture>;

    const bindSpec = async ({ f }: Fixture) => {
      f.artifact("work.spec.md", cleanSpec(3));
      f.artifact("work.plan.md", PLAN);
      await recordBound(f, { spec: "work.spec.md", plan: "work.plan.md" });
    };

    /** Another claims file of the linted cycle. */
    const beside = (content: unknown) => async (fixture: Fixture) => {
      await bindSpec(fixture);
      fixture.write("verification/2/claims.json", content);
    };

    const cases: [
      string,
      (fixture: Fixture) => Promise<unknown>,
      unknown[],
      string | undefined,
    ][] = [
      ["a REQ without a row", bindSpec, lacking, "REQ-3"],
      ["a row for every REQ", bindSpec, [...lacking, third], undefined],
      [
        "a carried row",
        async (fixture) => {
          await carryRows(fixture, { spec: cleanSpec(3) });
        },
        [third],
        undefined,
      ],
      [
        "a row in another claims file of the cycle",
        beside({ rows: [third] }),
        lacking,
        undefined,
      ],
      [
        "a REQ outside the increment",
        async ({ f }) => {
          f.artifact("work.spec.md", cleanSpec(3));
          f.artifact(
            "work.design.md",
            incrementDesignSource([["I01", "none"]]).replace(
              "REQ-1 strategy\nWhat.",
              "- REQ-1, REQ-2 → Load rows in `I01`."
            )
          );
          patchManifest(f.session, { increment: "I01" });
          await recordBound(f, {
            spec: "work.spec.md",
            design: "work.design.md",
          });
        },
        lacking,
        undefined,
      ],
      [
        "another claims file that cannot be parsed",
        beside("{nope"),
        lacking,
        undefined,
      ],
      [
        "another claims file with a dropped row",
        beside({ rows: [{ ...third, source: [] }] }),
        lacking,
        undefined,
      ],
      ["no bound spec", async () => {}, lacking, undefined],
    ];

    for (const [name, arrange, rows, missing] of cases) {
      const fixture = claimsFixture();
      const { write, run } = fixture;

      write("verification/1/test.log", "ok\n");
      await arrange(fixture);

      const { exit, summary, value } = await run(
        write("verification/2/claims-2.json", { rows })
      );

      assert.equal(exit, 0, `${name}: ${summary}`);
      assert.deepEqual(
        narrow(value, withFields({ warnings: listOf(text) })).warnings.map(
          (warning) => warning.split(";")[0]
        ),
        missing === undefined ? [] : [`REQ gaps: ${missing}`],
        name
      );
    }
  });

  test("lint run warns about an unproved requirement or scenario without a block and about a scenario only read", async () => {
    const { write, run } = claimsFixture();
    const open = { grade: "not proved", reason: "no tool", claim: "holds" };
    const read = { grade: "inspected", source: ["src/file.ts:1"] };

    write("verification/1/test.log", "ok\n");

    const rows = [
      { ...open, id: "B1", req: "REQ-1" },
      { ...open, id: "B2", req: "Runtime scenario" },
      { ...open, id: "B3", req: "REQ-2", block: "tool" },
      { ...open, id: "B4", req: "AGENTS.md: prose" },
      { ...read, id: "B5", req: "runtime scenario, REQ-1", claim: "read" },
      { ...TESTED, id: "B6", req: "Runtime scenario" },
      {
        ...open,
        id: "B7",
        req: "REQ-2",
        block: "tool",
        evidence: ["verification/1/test.log"],
      },
      { ...open, id: "B8", req: "REQ-2", block: "approval" },
    ];

    const warningsOf = async (file: string) => {
      const { exit, summary, value } = await run(file);

      assert.equal(exit, 0, summary);

      return narrow(value, withFields({ warnings: listOf(text) })).warnings.map(
        (warning) => warning.split(";")[0]
      );
    };

    assert.deepEqual(
      await warningsOf(write("verification/1/claims.json", { rows })),
      [
        "no block: B1, B2",
        "block without evidence: B3",
        "scenario only read: B5",
      ]
    );
    assert.deepEqual(
      await warningsOf(
        write("verification/1/claims.json", {
          rows: [
            { ...open, id: "B9", req: "AGENTS.md: prose", block: "attempt" },
          ],
        })
      ),
      ["block without evidence: B9"]
    );
    assert.deepEqual(
      await warningsOf(
        write("verification/1/corrections.json", { rows: rows.slice(0, 2) })
      ),
      []
    );

    const refused = await run(
      write("verification/1/claims.json", {
        rows: [{ ...open, id: "B1", req: "REQ-1", block: "cost" }],
      })
    );

    assert.equal(refused.exit, 1);
    assert.match(
      refused.summary,
      /field block is invalid; expected one of attempt, approval, tool/u
    );
  });

  test("lint run warns report-missing for a claims file without its report and still passes", async () => {
    const { f, write, run } = claimsFixture();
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

    const value = narrow(second.value, withFields({ warnings: listOf(text) }));

    assert.equal(value.warnings.length, 1);
    assert.match(value.warnings[0] ?? "", /report-missing/u);
    assert.ok(
      (value.warnings[0] ?? "").includes("verification/1/report-2.txt"),
      value.warnings[0]
    );

    const alone = await run(lonely);
    assert.equal(alone.exit, 0, alone.summary);
    assert.equal(
      narrow(alone.value, withFields({ warnings: listOf(text) })).warnings
        .length,
      1
    );
    assert.equal(
      fs.existsSync(path.join(f.session, "verification/2/report.txt")),
      false
    );
  });

  test("lint run names each gap of a claims file and each evidence file that is missing or outside the session", async () => {
    const { f, write, run } = claimsFixture();

    f.artifact("outside.log", "outside\n");
    write("verification/1/present.log", "ok\n");

    const { exit, reason, summary } = await run(
      write("verification/1/claims.json", {
        rows: [
          { ...INSPECTED, id: "A1", source: [] },
          { ...TESTED, id: "A2", evidence: ["verification/1/missing.log"] },
          { ...TESTED, id: "A3", evidence: ["../../../../outside.log"] },
          { ...TESTED, id: "A4", evidence: ["verification/1/present.log"] },
        ],
      })
    );

    assert.deepEqual([exit, reason], [1, "invalid-input"]);
    assert.match(summary, /row 0 id A1 field source/u);
    assert.match(summary, /A2[^;]*verification\/1\/missing\.log/u);
    assert.match(summary, /A3[^;]*outside\.log/u);
    assert.doesNotMatch(summary, /A4/u);
  });

  test("lint run accepts a claims file that starts with a BOM", async () => {
    const { write, run } = claimsFixture();

    const { exit, summary } = await run(
      write(
        "verification/1/claims.json",
        `\uFEFF${JSON.stringify({ rows: [INSPECTED] })}`
      )
    );

    assert.equal(exit, 0, summary);
  });

  test("lint run validates a claims file and takes the cycle from the path or the flag", async () => {
    const { write, run } = claimsFixture();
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

  test("lint run validates a claims file and refuses a missing or invalid cycle", async () => {
    const { write, run } = claimsFixture();
    const file = write("claims.json", { rows: [INSPECTED] });

    for (const args of [
      [file],
      [file, "--cycle", "0"],
      [file, "--cycle", "x"],
    ]) {
      const refused = await run(...args);

      assert.equal(refused.exit, 1, args.join(" "));
      assert.equal(refused.reason, "invalid-input");
      assert.match(refused.summary, /cycle/u);
    }
  });

  test("lint run validates a claims file and refuses a bad path or content", async () => {
    const { f, write, run } = claimsFixture();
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
      const refused = await run(target, "--cycle", "1");

      assert.equal(refused.exit, 1, target);
      assert.equal(refused.reason, "invalid-input", target);
    }
  });

  test("lint run validates a claims file and refuses the edit and fix flags", async () => {
    const { write, run } = claimsFixture();
    const file = write("verification/1/claims.json", { rows: [INSPECTED] });

    for (const flags of [["--json", "{}"], ["--fix"]]) {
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

  test("lint run accepts a good corrections file, an ID that no claims file holds and no report beside it, and writes nothing", async () => {
    const { f, write, run } = claimsFixture();

    const file = write("verification/1/corrections.json", {
      rows: [CORRECTION],
      retire: ["A2"],
      limits: ["no browser"],
    });

    const before = fs.readFileSync(file, "utf-8");
    const ledger = foldLedger(f.session).records.length;
    const checked = await run(file);

    assert.equal(checked.exit, 0, checked.summary);

    const value = narrow(
      checked.value,
      withFields({ kind: text, rows: numeric, warnings: listOf(text) })
    );

    assert.equal(value.kind, "corrections");
    assert.deepEqual(value.warnings, []);
    assert.equal(fs.readFileSync(file, "utf-8"), before);
    assert.equal(foldLedger(f.session).records.length, ledger);

    const emptied = await run(write("verification/2/corrections.json", {}));
    assert.equal(emptied.exit, 0, emptied.summary);
  });

  test("lint run refuses a corrections row that changes a carried claim", async () => {
    const fixture = claimsFixture();
    const { write, run } = fixture;

    await carryRows(fixture);

    const { exit, reason, summary } = await run(
      write("verification/2/corrections.json", {
        rows: [{ ...CORRECTION, id: "A1" }],
      })
    );

    assert.deepEqual([exit, reason], [1, "invalid-input"]);
    assert.match(summary, /row A1 [^;]*REQ-1: REQ-1 holds/u);
  });

  test("lint run refuses a corrections file with a grade other than not proved or an unknown key", async () => {
    const { write, run } = claimsFixture();

    for (const [content, message] of [
      [
        { rows: [{ ...CORRECTION, grade: "observed" }] },
        /row 0 id A1\.9 field grade/u,
      ],
      [{ rows: [], concerns: [] }, /unknown key concerns/u],
    ] as const) {
      const { exit, reason, summary } = await run(
        write("verification/1/corrections.json", content)
      );

      assert.deepEqual([exit, reason], [1, "invalid-input"]);
      assert.match(summary, message);
    }
  });
});

// SECTION: Plan fixes

// The bound spec requires REQ-1, which this plan cites.
const FIX_PLAN = PLAN.replace("| T1 | Change a file |", "| T1 | Old title |");

assert.notEqual(FIX_PLAN, PLAN);

const FIX_NAME = "fix.plan.md";

const fixFixture = async () => {
  const f = sessionFixture({ memory: true });
  patchManifest(f.session, { host: "codex" });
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
    const { exit, output, value } = await callTool(f, [
      "lint",
      "run",
      file,
      ...args,
    ]);

    return { exit, ...output, value };
  };

  const source = () => fs.readFileSync(file, "utf-8");
  const records = () => foldLedger(f.session).records.length;

  return { f, file, add, run, source, records };
};

describe("lint run --fix", () => {
  test("lint run reports Task Map title drift as a warning and --fix then clears it", async () => {
    const { run, source } = await fixFixture();

    const shape = withFields({
      errors: listOf(withFields({ code: text })),
      warnings: listOf(withFields({ code: text })),
    });

    const before = await run();
    assert.equal(before.exit, 0, before.summary);
    const drifted = narrow(before.value, shape);
    assert.deepEqual(drifted.errors, []);

    assert.deepEqual(
      drifted.warnings
        .map((entry) => entry.code)
        .filter((code) => code === "task-map-title"),
      ["task-map-title"]
    );

    const fix = await run("--fix");
    assert.equal(fix.exit, 0, fix.summary);

    const fixed = narrow(
      fix.value,
      withFields({
        hash: text,
        errors: listOf(withFields({ code: text })),
        fixed: listOf(text),
      })
    );

    assert.equal(fixed.fixed.length, 1);
    assert.deepEqual(fixed.errors, []);

    assert.equal(source(), PLAN);
    assert.equal(fixed.hash, artifactHash("plan", source()));

    const rerun = await run();
    const cleared = narrow(rerun.value, shape);

    assert.ok(
      !cleared.warnings.some((entry) => entry.code === "task-map-title")
    );
  });

  test("lint run --fix escapes a pipe in a synced title and keeps the other cells", async () => {
    const { f, run } = await fixFixture();
    const heading = "Change a | file";

    const piped = PLAN.replace(
      "| T1 | Change a file | Works |",
      "| T1 | Old title | Works |"
    ).replace("### T1 — Change a file", `### T1 — ${heading}`);

    f.artifact("fix.plan.md", piped);
    const result = await run("--fix");

    assert.equal(result.exit, 0, result.summary);

    assert.ok(
      fs
        .readFileSync(path.join(f.root, "fix.plan.md"), "utf-8")
        .includes(String.raw`| T1 | Change a \| file | Works | none | SC1 |`)
    );
  });

  test("lint run --fix refuses a needed rewrite of an approved plan", async () => {
    const { add, run, source, records } = await fixFixture();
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

  test("lint run --fix refuses a needed rewrite of a reviewed plan", async () => {
    const { f, run, source } = await fixFixture();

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

  test("lint run --fix leaves an approved plan alone when nothing needs fixing", async () => {
    const { f, add, run, source } = await fixFixture();
    const spec = artifactHash("spec", SPEC);
    f.artifact(FIX_NAME, PLAN);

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
      data: { spec, plan: artifactHash("plan", PLAN) },
    });

    const result = await run("--fix");

    assert.equal(result.exit, 0, result.summary);
    assert.equal(source(), PLAN);
  });

  test("lint run --fix refuses a non-plan, unreadable or parse-broken target and combined flags", async () => {
    const { f, file, source } = await fixFixture();

    const broken = f.artifact(
      "broken.plan.md",
      FIX_PLAN.replace("- [SC1]", "- [SCx]")
    );

    const spec = f.artifact("other.spec.md", SPEC);
    const brokenBefore = fs.readFileSync(broken, "utf-8");
    const before = source();

    const cases: [string, string[]][] = [
      ["non-plan", [spec, "--fix"]],
      ["unreadable", [path.join(f.root, "gone.plan.md"), "--fix"]],
      ["parse-broken", [broken, "--fix"]],
      ["combined", [file, "--fix", "--cycle", "1"]],
    ];

    for (const [label, args] of cases) {
      const { output: refused } = await expectCall(f, 1, [
        "lint",
        "run",
        ...args,
      ]);

      assert.equal(refused.reason, "invalid-input", label);

      if (label === "non-plan") {
        assert.match(refused.summary, /\.plan\.md or \.context\.md/u);
      }
    }

    assert.equal(source(), before);
    assert.equal(fs.readFileSync(broken, "utf-8"), brokenBefore);
  });
});
