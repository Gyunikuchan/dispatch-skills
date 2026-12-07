import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { parsePlan } from "../../../skills/dispatch/scripts/toolkit/domain/plan.ts";
import {
  launchRedGaps,
  redGaps,
} from "../../../skills/dispatch/scripts/toolkit/red.ts";
import { defined } from "../../helpers/guards.ts";
import { sessionFixture } from "./helpers/session.ts";

test("red gaps isolate observed failures and distinguish required evidence", () => {
  const parsed = parsePlan(
    "# Work\n## Task Map\n| ID | Title | Outcome | Prerequisites | Criteria |\n| --- | --- | --- | --- | --- |\n| T1 | Work | Works | none | SC1 |\n## Proposed Changes\n### T1 — Work\n#### [MODIFY] src/a.ts\n## Success Criteria\n- [SC1] Works\n  - Changes: src/a.ts\n  - Tests: tests/a.ts\n  - RED: `node --test tests/a.ts`\n  - Check: `node --test tests/a.ts`\n  - Evidence: red\n## Verification Plan\n### Automated Tests\n- `node --test tests/a.ts`\n"
  );

  assert.ok(parsed.ok, JSON.stringify(parsed));

  if (!parsed.ok) {
    return;
  }

  const { plan } = parsed;
  const criterion = defined(plan.criteria[0]);

  const gaps = (report?: string, changed = ["tests/a.ts"]) =>
    redGaps({ plan, task: "T1", changed, report });

  for (const report of [
    undefined,
    "SC1 tests/a.ts",
    "## Changed files\ntests/a.ts\n## Commands\nnode tests/a.ts\n## Observed RED failures\nNone\n",
    "## Observed RED failures\nNone\n## Commands\nSC1",
  ]) {
    assert.deepEqual(gaps(report), [
      { criterion: "SC1", line: criterion.line, testsTouched: true },
    ]);
  }

  assert.deepEqual(gaps("## Observed RED failures\nSC1 failed\n", []), []);
  assert.deepEqual(
    gaps("## Observed RED failures\nnode --test tests/a.ts exited 1\n"),
    []
  );
  assert.equal(defined(gaps(undefined, [])[0]).testsTouched, false);

  for (const patch of [
    { redException: "approved exception" },
    { evidence: "check" as const },
    { red: null },
  ]) {
    assert.deepEqual(
      redGaps({
        plan: { ...plan, criteria: [{ ...criterion, ...patch }] },
        task: "T1",
        changed: [],
        report: undefined,
      }),
      []
    );
  }
});

test("red gaps accept a non-zero wrapper exit and ignore zero, null or absent exits", () => {
  const parsed = parsePlan(
    "# Work\n## Task Map\n| ID | Title | Outcome | Prerequisites | Criteria |\n| --- | --- | --- | --- | --- |\n| T1 | Work | Works | none | SC1 |\n## Proposed Changes\n### T1 — Work\n#### [MODIFY] src/a.ts\n## Success Criteria\n- [SC1] Works\n  - Changes: src/a.ts\n  - Tests: tests/a.ts\n  - RED: `node --test tests/a.ts`\n  - Check: `node --test tests/a.ts`\n  - Evidence: red\n## Verification Plan\n### Automated Tests\n- `node --test tests/a.ts`\n"
  );

  assert.ok(parsed.ok, JSON.stringify(parsed));

  if (!parsed.ok) {
    return;
  }

  const { plan } = parsed;

  const gaps = (redExits?: ReadonlyMap<string, number | null>) =>
    redGaps({
      plan,
      task: "T1",
      changed: [],
      ...(!(redExits === undefined) && { redExits }),
    });

  assert.deepEqual(gaps(new Map([["SC1", 1]])), []);
  assert.equal(gaps(new Map([["SC1", 0]])).length, 1);
  assert.equal(gaps(new Map([["SC1", null]])).length, 1);
  assert.equal(gaps().length, 1);
});

test("launch red gaps read the writer report and wrapper exit files of one launch", () => {
  const parsed = parsePlan(
    "# Work\n## Task Map\n| ID | Title | Outcome | Prerequisites | Criteria |\n| --- | --- | --- | --- | --- |\n| T1 | Work | Works | none | SC1 |\n## Proposed Changes\n### T1 — Work\n#### [MODIFY] src/a.ts\n## Success Criteria\n- [SC1] Works\n  - Changes: src/a.ts\n  - Tests: tests/a.ts\n  - RED: `node --test tests/a.ts`\n  - Check: `node --test tests/a.ts`\n  - Evidence: red\n## Verification Plan\n### Automated Tests\n- `node --test tests/a.ts`\n"
  );

  assert.ok(parsed.ok, JSON.stringify(parsed));

  if (!parsed.ok) {
    return;
  }

  const f = sessionFixture({ memory: true });

  try {
    const briefs = path.join(f.session, ".state", "briefs");
    fs.mkdirSync(path.join(briefs, "T1-1.red"), { recursive: true });

    const gaps = (launch: number | undefined, changed: string[] = []) =>
      launchRedGaps({
        session: f.session,
        plan: parsed.plan,
        task: "T1",
        launch,
        changed,
      }).map(({ criterion, testsTouched }) => ({ criterion, testsTouched }));

    const open = [{ criterion: "SC1", testsTouched: false }];

    assert.deepEqual(gaps(1), open);
    assert.deepEqual(gaps(undefined), open);
    assert.deepEqual(gaps(1, ["tests/a.ts"]), [
      { criterion: "SC1", testsTouched: true },
    ]);

    fs.writeFileSync(
      path.join(briefs, "T1-1.report.md"),
      "## Changed files\ntests/a.ts\n## Observed RED failures\nSC1 failed\n"
    );
    assert.deepEqual(gaps(1), []);
    assert.deepEqual(gaps(2), open);

    fs.rmSync(path.join(briefs, "T1-1.report.md"));

    const exit = path.join(briefs, "T1-1.red", "SC1.exit");

    for (const [content, expected] of [
      [JSON.stringify({ status: 1 }), []],
      [JSON.stringify({ status: 0 }), open],
      [JSON.stringify({ status: null }), open],
      ["{not json", open],
    ] as const) {
      fs.writeFileSync(exit, content);
      assert.deepEqual(gaps(1), expected, content);
    }
  } finally {
    f.cleanup();
  }
});
