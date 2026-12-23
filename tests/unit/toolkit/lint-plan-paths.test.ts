import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";

import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import { outsideIncrementFindings } from "../../../skills/dispatch/scripts/toolkit/domain/plan-trace.ts";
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
    "- [SC1] Files work (REQ-1 · check)",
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

interface Linted {
  result: { warnings: { code: string; message: string }[] };
}

const outside = (r: Linted) =>
  r.result.warnings.filter((x) => x.code === "outside-increment");

const naming = (r: Linted, text: string) =>
  r.result.warnings.flatMap(({ code, message }) =>
    message.includes(text) ? [code] : []
  );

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
      outsideIncrementFindings(
        [
          {
            action: "NEW",
            path: "src/a/../b.ts",
            task: "T1",
            note: "",
            command: null,
            inputs: [],
            line: 7,
          },
        ],
        "I01",
        ["src/a/"],
        false
      ).length,
      1
    );
  });
  test("a plan without a design Parent gets no outside-increment warning", async () => {
    writeDesign("`src/a/`");
    const r = await lint("p2.plan.md", PLAN);
    assert.equal(outside(r).length, 0);
  });
  test("a pinned design without the increment gives one warning naming it", async () => {
    fs.mkdirSync(path.join(scoped.root, "docs"), { recursive: true });
    fs.writeFileSync(
      path.join(scoped.root, "docs", "x.design.md"),
      design("`src/a/`").replaceAll("I01", "I02")
    );

    const r = await lint("p4.plan.md", pinned(["src/a.ts"]));
    assert.equal(r.exit, 0, r.output.summary);

    assert.deepEqual(naming(r, "docs/x.design.md"), ["design-traceability"]);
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
