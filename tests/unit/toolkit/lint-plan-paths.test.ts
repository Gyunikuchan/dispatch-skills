import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";

import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import { outsideIncrementWarnings } from "../../../skills/dispatch/scripts/toolkit/domain/plan.ts";
import { defined } from "../../helpers/guards.ts";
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
  "- [SC1] File works",
  "",
  "<details>",
  "<summary>Verification fields (1)</summary>",
  "",
  "- [SC1]",
  "  - Changes: src/file.ts",
  "  - Check: `node --test tests/file.test.ts`",
  "  - Evidence: check",
  "",
  "</details>",
  "",
  "## Agent Details",
  "",
  "<details>",
  "<summary>Worker constraints, automated tests & design traceability</summary>",
  "",
  "### Automated Tests & Seams",
  "- `npm run lint`",
  "",
  "</details>",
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
    // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
    const result = JSON.parse(fs.readFileSync(defined(output.path), "utf-8"));

    // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
    return { exit, output, result };
  } finally {
    f.cleanup();
  }
};

const design = (paths: string) =>
  [
    "# Design",
    "",
    "## Increment Dependency Graph",
    "| ID | Summary | Prerequisites | Paths |",
    "| --- | --- | --- | --- |",
    `| I01 | First | none | ${paths} |`,
    "",
  ].join("\n");

const pinned = (changePaths: string[]) =>
  [
    "# Change files",
    "",
    "> **Parent:** `docs/x.design.md` · I01",
    "",
    "## Task Map",
    "| ID | Title | Outcome | Prerequisites | Criteria |",
    "| --- | --- | --- | --- | --- |",
    "| T1 | Change files | The files have the requested behavior. | none | SC1 |",
    "",
    "## Proposed Changes",
    "### T1 — Change files",
    ...changePaths.flatMap((p) => [
      `#### [NEW] ${p}`,
      "- Purpose: implements behavior.",
    ]),
    "",
    "## Success Criteria",
    "",
    "- [SC1] Files work",
    "",
    "<details>",
    "<summary>Verification fields (1)</summary>",
    "",
    "- [SC1]",
    `  - Changes: ${changePaths.join(", ")}`,
    "  - Check: `node --test tests/file.test.ts`",
    "  - Evidence: check",
    "",
    "</details>",
    "",
    "## Agent Details",
    "",
    "<details>",
    "<summary>Worker constraints, automated tests & design traceability</summary>",
    "",
    "### Automated Tests & Seams",
    "- `npm run lint`",
    "",
    "</details>",
    "",
  ].join("\n");

const outside = (r: {
  result: { warnings: { code: string; message: string }[] };
}) => r.result.warnings.filter((x) => x.code === "outside-increment");

const writeDesign = (paths: string) => {
  fs.mkdirSync(path.join(scoped.root, "docs"), { recursive: true });
  fs.writeFileSync(
    path.join(scoped.root, "docs", "x.design.md"),
    design(paths)
  );
};

describe("plan paths outside the pinned increment", () => {
  test("warns per path outside a backticked Paths column and still passes lint", async () => {
    writeDesign("`src/a/`, `lib/*.ts`");

    const r = await lint(
      "p1.plan.md",
      pinned(["src/a/in.ts", "lib/x.ts", "src/ab/out.ts"])
    );

    assert.equal(r.exit, 0, r.output.summary);
    // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
    assert.deepEqual(r.result.errors, []);
    const warned = outside(r).map((x) => x.message);
    assert.equal(warned.length, 1, JSON.stringify(warned));
    assert.ok(warned.some((m) => m.includes("src/ab/out.ts")));
  });
  test("a parent-segment path is outside every increment path", () => {
    assert.equal(
      outsideIncrementWarnings(
        [
          {
            action: "NEW",
            path: "src/a/../b.ts",
            note: "",
            command: null,
            line: 7,
          },
        ],
        ["src/a/"],
        "I01"
      ).length,
      1
    );
  });
  test("a plan without a design Parent gets no outside-increment warning", async () => {
    writeDesign("`src/a/`");
    const r = await lint("p2.plan.md", PLAN);
    assert.equal(outside(r).length, 0);
  });
  test("an unreadable pinned design gives one outside-increment warning naming it", async () => {
    fs.rmSync(path.join(scoped.root, "docs", "x.design.md"), { force: true });
    const r = await lint("p3.plan.md", pinned(["src/a.ts", "src/b.ts"]));
    assert.equal(r.exit, 0, r.output.summary);
    const warned = outside(r);
    assert.equal(warned.length, 1);
    assert.match(defined(warned[0]).message, /docs\/x\.design\.md/u);
  });
});
