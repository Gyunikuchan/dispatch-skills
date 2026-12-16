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
  commandDigest,
  taskCriteria,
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
  "- [SC1] File works",
  "",
  "<details>",
  "<summary>Verification fields (1)</summary>",
  "",
  "- [SC1]",
  "  - Changes: src/file.ts",
  '  - Check: `node -e "process.exit(0)"`',
  "  - Evidence: check",
  "",
  "</details>",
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
  "### Automated Tests & Seams",
  "",
  '- `node -e "process.exit(0)"`',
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
      "  - Evidence: check",
      [
        "  - Evidence: inspect",
        ...reviews.map((review) => `  - Review: ${review}`),
      ].join("\n")
    )
  );

const pathsOf = (...reviews: string[]) =>
  defined(checks(inspectPlan(...reviews))[0]).inspectPaths;

describe("plan view", () => {
  test("a task slice pairs each visible criterion outcome with its fold fields and drops fold wrappers", () => {
    const source = PLAN.replace("| none | SC1 |", "| none | SC1, SC2 |")
      .replace(
        "- [SC1] File works",
        "- [SC1] File works\n- [SC2] Whole suite stays green"
      )
      .replace(
        "\n</details>\n\n## Agent Details",
        "- [SC2]\n  - Changes: src/file.ts\n  - Check: `npm test`\n  - Evidence: check\n\n</details>\n\n## Agent Details"
      );

    const plan = parsed(source);
    const selected = defined(selectTaskBrief(plan, "T1"));

    assert.equal(
      taskParts(source, selected).criteria,
      [
        "- [SC1] File works",
        "  - Changes: src/file.ts",
        '  - Check: `node -e "process.exit(0)"`',
        "  - Evidence: check",
        "",
        "- [SC2] Whole suite stays green",
        "  - Changes: src/file.ts",
        "  - Check: `npm test`",
        "  - Evidence: check",
      ].join("\n")
    );
  });

  test("a task slice keeps the fields written beneath a visible criterion when no fold exists", () => {
    const source = PLAN.replace(
      /\n<details>[\s\S]*?<\/details>\n/u,
      "\n  - Changes: src/file.ts\n  - Check: `npm test`\n  - Evidence: check\n"
    );

    const result = parsePlan(source);
    assert.ok(result.ok, JSON.stringify(result));

    assert.ok(result.warnings.some((item) => item.code === "unfolded-section"));
    assert.equal(
      taskParts(source, defined(selectTaskBrief(result.plan, "T1"))).criteria,
      [
        "- [SC1] File works",
        "  - Changes: src/file.ts",
        "  - Check: `npm test`",
        "  - Evidence: check",
      ].join("\n")
    );
  });

  test("the writer plan context carries Constraints without its sibling Agent Details subsections", () => {
    const context = writerPlanContext(parsed(), "T1");

    assert.ok(context.includes("### Constraints\n\n- Keep the public API."));
    assert.ok(!context.includes("Automated Tests"));
    assert.ok(!context.includes("Technical-Design Traceability"));
    assert.ok(!context.includes("<details>"));
    assert.ok(!context.includes("<summary>"));
  });

  test("task identity ignores positions and tracks task behavior and command changes", () => {
    const plan = parsed();
    assert.deepEqual(ownedPaths(plan, "T1"), ["src/file.ts"]);
    assert.equal(
      taskSection(plan, "T1"),
      taskSection(parsed(`\n\n${PLAN}`), "T1")
    );

    for (const source of [
      PLAN.replace("implements behavior", "implements new behavior"),
      PLAN.replace("File works", "File runs"),
      PLAN.replace("process.exit(0)", "process.exit(1)"),
    ]) {
      assert.notEqual(
        taskSection(plan, "T1"),
        taskSection(parsed(source), "T1")
      );
    }

    assert.notEqual(
      defined(checks(plan)[0]).commandDigest,
      defined(
        checks(parsed(PLAN.replace("process.exit(0)", "process.exit(1)")))[0]
      ).commandDigest
    );
    assert.deepEqual(
      checks(plan).map((c) => [c.criterion, c.commands.length]),
      [
        ["SC1", 1],
        ["contract", 1],
      ]
    );
    assert.throws(() => ownedPaths(plan, "T99"), /unknown task/iu);
  });

  test("checks retain evidence class without changing executable or contract digests", () => {
    const executableChecks = checks(parsed());

    const reviewPlan = parsed(
      PLAN.replace(
        "  - Evidence: check",
        "  - Evidence: review\n  - Review: artifact: src/file.ts; scenario: inspect the change; pass: user records the result"
      )
    );

    const reviewChecks = checks(reviewPlan);
    const executable = defined(executableChecks[0]);
    const review = defined(reviewChecks[0]);
    const contract = defined(executableChecks[1]);

    assert.equal(executable.evidenceClass, "check");
    assert.equal(review.evidenceClass, "review");
    assert.deepEqual(review.commands, executable.commands);
    assert.equal(review.commandDigest, executable.commandDigest);
    assert.deepEqual(
      { evidenceClass: contract.evidenceClass, commands: contract.commands },
      {
        evidenceClass: "contract",
        commands: [`node -e "process.stdout.write('contract')"`],
      }
    );
    assert.equal(
      contract.commandDigest,
      commandDigest({
        criterion: contract.criterion,
        commands: contract.commands,
      })
    );
    assert.deepEqual(taskCriteria(parsed(), "T1"), ["SC1"]);
    assert.throws(
      () => taskCriteria(parsed(), "T99"),
      /Unknown task T99; valid: T1/u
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

    test("only inspect criteria carry paths, and neither task identity nor digests see the review lines", () => {
      assert.equal(defined(checks(parsed())[0]).inspectPaths, undefined);

      const one = inspectPlan("artifact: src/a.ts; scenario: one; pass: ok");

      const two = inspectPlan(
        "artifact: src/a.ts; scenario: one; pass: ok",
        "artifact: src/b.ts; scenario: two; pass: ok"
      );

      assert.equal(
        defined(checks(one)[0]).commandDigest,
        defined(checks(two)[0]).commandDigest
      );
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
