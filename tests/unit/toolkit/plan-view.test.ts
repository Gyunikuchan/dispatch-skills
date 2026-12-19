import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { writerPlanContext } from "../../../skills/dispatch/scripts/toolkit/domain/plan-views.ts";
import {
  parsePlan,
  selectTaskBrief,
  taskParts,
} from "../../../skills/dispatch/scripts/toolkit/domain/plan.ts";
import {
  taskSection,
  checks,
  ownedPaths,
} from "../../../skills/dispatch/scripts/toolkit/plan-view.ts";
import { defined } from "../../helpers/guards.ts";

export const PLAN = [
  "# Work",
  "",
  "## Task Map",
  "| ID | Title | Outcome | Prerequisites | Criteria |",
  "| --- | --- | --- | --- | --- |",
  "| T1 | File | Works | none | SC1 |",
  "",
  "## Proposed Changes",
  "### T1 — File",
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
  "### Constraints",
  "",
  "- Keep the public API.",
  "",
  "### Checks & Seams",
  '- `node -e "process.exit(0)"`',
  "",
  "- `node -e \"process.stdout.write('contract')\"`",
  "",
  "### Technical-Design Traceability",
  "",
  "- Approved revision: none",
  "",
  "</details>",
  "",
].join("\n");

export const parsed = (source = PLAN) => {
  const result = parsePlan(source);
  assert.equal(result.ok, true, JSON.stringify(result));

  if (!result.ok) {
    throw new Error("plan");
  }

  return result.plan;
};

const inspectPlan = (...reviews: string[]) =>
  parsed(
    PLAN.replace(
      "- [SC1] File works (REQ-1 · check)",
      [
        "- [SC1] File works (REQ-1 · inspect)",
        ...reviews.map((review) => `  - Review: ${review}`),
      ].join("\n")
    )
  );

const pathsOf = (...reviews: string[]) =>
  defined(checks(inspectPlan(...reviews))[0]).inspectPaths;

describe("plan view", () => {
  test("a task slice pairs each criterion line with the indented fields written beneath it", () => {
    const source = PLAN.replace(
      "| none | SC1 |",
      "| none | SC1, SC2 |"
    ).replace(
      "- [SC1] File works (REQ-1 · check)",
      [
        "- [SC1] File works (REQ-1 · check)",
        "- [SC2] Whole suite stays green (REQ-1 · review)",
        "  - Review: artifact: src/file.ts; scenario: read the suite; pass: it stays green",
      ].join("\n")
    );

    const plan = parsed(source);
    const selected = defined(selectTaskBrief(plan, "T1"));

    assert.equal(
      taskParts(source, selected).criteria,
      [
        "- [SC1] File works (REQ-1 · check)",
        "- [SC2] Whole suite stays green (REQ-1 · review)",
        "  - Review: artifact: src/file.ts; scenario: read the suite; pass: it stays green",
      ].join("\n")
    );
  });

  test("the writer plan context carries Constraints without its sibling Agent Details subsections", () => {
    const context = writerPlanContext(parsed(), "T1");

    assert.ok(context.includes("### Constraints\n\n- Keep the public API."));
    assert.ok(!context.includes("Checks & Seams"));
    assert.ok(!context.includes("Technical-Design Traceability"));
    assert.ok(!context.includes("<details>"));
    assert.ok(!context.includes("<summary>"));
  });

  test("task identity ignores positions and the command list, and tracks task behavior and criterion changes", () => {
    const plan = parsed();
    assert.deepEqual(ownedPaths(plan, "T1"), ["src/file.ts"]);
    assert.equal(
      taskSection(plan, "T1"),
      taskSection(parsed(`\n\n${PLAN}`), "T1")
    );

    for (const source of [
      PLAN.replace("implements behavior", "implements new behavior"),
      PLAN.replace("File works", "File runs"),
      PLAN.replace(
        "(REQ-1 · check)",
        "(REQ-1 · inspect)\n  - Review: artifact: src/file.ts; scenario: read it; pass: it holds"
      ),
    ]) {
      assert.notEqual(
        taskSection(plan, "T1"),
        taskSection(parsed(source), "T1")
      );
    }

    // The command list is plan-wide, so a changed command never moves a task's identity.
    assert.equal(
      taskSection(plan, "T1"),
      taskSection(
        parsed(PLAN.replace("process.exit(0)", "process.exit(1)")),
        "T1"
      )
    );

    assert.deepEqual(
      checks(plan).map((c) => [c.criterion, c.commands.length]),
      [
        ["SC1", 2],
        ["contract", 2],
      ]
    );
    assert.throws(() => ownedPaths(plan, "T99"), /unknown task/iu);
  });

  test("every command-run row holds the plan commands, and an inspect or review row holds none", () => {
    const commands = [
      'node -e "process.exit(0)"',
      `node -e "process.stdout.write('contract')"`,
    ];

    const executableChecks = checks(parsed());

    const reviewPlan = parsed(
      PLAN.replace(
        "(REQ-1 · check)",
        "(REQ-1 · review)\n  - Review: artifact: src/file.ts; scenario: inspect the change; pass: user records the result"
      )
    );

    const reviewChecks = checks(reviewPlan);
    const executable = defined(executableChecks[0]);
    const review = defined(reviewChecks[0]);
    const contract = defined(executableChecks[1]);

    assert.deepEqual(parsed().checks, commands);
    assert.equal(executable.evidenceClass, "check");
    assert.deepEqual(executable.commands, commands);
    assert.equal(review.evidenceClass, "review");
    assert.deepEqual(review.commands, []);
    assert.deepEqual(
      { evidenceClass: contract.evidenceClass, commands: contract.commands },
      { evidenceClass: "contract", commands }
    );
    // A review criterion runs no command; the section still lists both.
    assert.deepEqual(reviewPlan.checks, commands);
  });

  test("a plan that lists no command has no contract row", () => {
    const source = PLAN.replace(
      "(REQ-1 · check)",
      "(REQ-1 · review)\n  - Review: artifact: src/file.ts; scenario: inspect; pass: ok"
    ).replace(
      '- `node -e "process.exit(0)"`\n\n- `node -e "process.stdout.write(\'contract\')"`',
      "- None: manual review only."
    );

    const plan = parsed(source);

    assert.deepEqual(plan.checks, []);
    assert.deepEqual(
      checks(plan).map((row) => row.criterion),
      ["SC1"]
    );
  });

  describe("inspected paths", () => {
    test("the template form declares every artifact token and ignores other segments", () => {
      assert.deepEqual(
        pathsOf(
          "Artifact : src/a.ts, `src/b.ts`; scenario: path: prose; pass: it holds"
        ),
        ["src/a.ts", "src/b.ts"]
      );
    });

    test("every Review line contributes its paths in order", () => {
      assert.deepEqual(
        pathsOf(
          "artifact: src/a.ts; scenario: one; pass: ok",
          'file: "docs/b.md"; scenario: two; pass: ok'
        ),
        ["src/a.ts", "docs/b.md"]
      );
    });

    test("any entry without a path segment or any unsafe token declares none", () => {
      for (const reviews of [
        ["scenario: read the whole feature; pass: it behaves"],
        [
          "artifact: src/a.ts; scenario: one; pass: ok",
          "scenario: two; pass: ok",
        ],
        ["artifact: src/a.ts, src/../b.ts; scenario: one; pass: ok"],
        ["artifact: src/a.ts, , src/b.ts; scenario: one; pass: ok"],
        ["artifact: /etc/passwd; scenario: one; pass: ok"],
        ["artifact: src\\a.ts; scenario: one; pass: ok"],
      ]) {
        assert.deepEqual(pathsOf(...reviews), [], reviews.join(" | "));
      }
    });

    test("an inspect criterion carries the file-change paths of its owning task, and an Integration criterion none", () => {
      const review = "  - Review: artifact: src/a.ts; scenario: one; pass: ok";

      const source = PLAN.replace(
        "| T1 | File | Works | none | SC1 |",
        "| T1 | File | Works | none | SC1 |\n| T2 | Docs | Written | none | SC3 |"
      )
        .replace(
          "#### [NEW] src/file.ts\n- Purpose: implements behavior.\n",
          "#### [NEW] src/file.ts\n- Purpose: implements behavior.\n#### [DELETE] src/old.ts\n- Purpose: retires it.\n### T2 \u2014 Docs\n#### [NEW] docs/guide.md\n- Purpose: documents it.\n"
        )
        .replace(
          "- [SC1] File works (REQ-1 · check)",
          [
            "- [SC1] File works (REQ-1 · inspect)",
            review,
            "- [SC2] Whole feature works (REQ-1 · inspect)",
            review,
            "  - Integration: spans both tasks.",
            "- [SC3] Guide reads well (REQ-1 · inspect)",
            review,
          ].join("\n")
        );

      assert.notEqual(source, PLAN);

      const rows = checks(parsed(source));

      assert.deepEqual(
        rows.map((row) => [row.criterion, row.taskPaths]),
        [
          ["SC1", ["src/file.ts", "src/old.ts"]],
          ["SC2", []],
          ["SC3", ["docs/guide.md"]],
          ["contract", undefined],
        ]
      );
    });

    test("only inspect criteria carry paths, and task identity does not see the review lines", () => {
      assert.equal(defined(checks(parsed())[0]).inspectPaths, undefined);
      assert.equal(defined(checks(parsed())[0]).taskPaths, undefined);

      const one = inspectPlan("artifact: src/a.ts; scenario: one; pass: ok");

      assert.equal(
        taskSection(one, "T1"),
        taskSection(
          {
            ...one,
            criteria: one.criteria.map((c) => ({ ...c, reviews: [] })),
          },
          "T1"
        )
      );
    });
  });
});
