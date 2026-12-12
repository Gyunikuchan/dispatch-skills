import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

import { isRecord } from "../../../skills/dispatch/scripts/lib/json.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import {
  defined,
  listOf,
  narrow,
  nullable,
  optional,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { checkRepo } from "./helpers/check-fixture.ts";

describe("toolkit check --affected", () => {
  const affectedPlan = [
    "# Work",
    "",
    "## Task Map",
    "| ID | Title | Outcome | Prerequisites | Criteria |",
    "| --- | --- | --- | --- | --- |",
    "| T1 | First | First works | none | SC1 |",
    "| T2 | Second | Second works | none | SC2 |",
    "| T3 | Manual | Manual works | none | SC3 |",
    "",
    "## Proposed Changes",
    "### T1 — First",
    "#### [MODIFY] src/file.ts",
    "- Purpose: updates first.",
    "### T2 — Second",
    "#### [NEW] src/other.ts",
    "- Purpose: adds second.",
    "### T3 — Manual",
    "#### [NEW] docs/manual.md",
    "- Purpose: documents manual proof.",
    "",
    "## Success Criteria",
    "- [SC1] First works",
    "  - Changes: src/file.ts",
    '  - Check: `node -e "process.exit(0)"`',
    "  - Evidence: check",
    "- [SC2] Second works",
    "  - Changes: src/other.ts",
    '  - Check: `node -e "process.exit(0)"`',
    "  - Evidence: check",
    "- [SC3] Manual works",
    "  - Changes: docs/manual.md",
    "  - Evidence: review",
    "  - Review: artifact: docs/manual.md; scenario: inspect; pass: ok",
    "",
    "## Verification Plan",
    "### Automated Tests",
    "- `node -e \"process.exit(require('fs').existsSync('fail-flag') ? 1 : 0)\"`",
    "",
  ].join("\n");

  type Repo = Awaited<ReturnType<typeof checkRepo>>;

  const commitIn = (f: Repo, file: string) => {
    fs.mkdirSync(path.dirname(path.join(f.integration, file)), {
      recursive: true,
    });
    fs.writeFileSync(path.join(f.integration, file), "changed\n");
    f.git.commit(f.integration, `change ${file}`);
  };

  const isAffected = withFields({
    checks: listOf(withFields({ criterion: text })),
    affected: withFields({
      mode: text,
      base: nullable(text),
      paths: listOf(text),
      reason: optional(text),
    }),
  });

  const affectedRun = async (f: Repo) => {
    const run = await f.run(["check", "run", "--affected"]);

    assert.equal(run.exit, 0, JSON.stringify(run));

    const { checks, affected } = narrow(
      defined(run.value, "value"),
      isAffected
    );

    return { run, checks, affected };
  };

  test("skips an unchanged clean tree whose criteria all hold current passing evidence, running nothing and appending nothing", async () => {
    const f = await checkRepo(affectedPlan);

    try {
      await f.run(["check", "run"]);

      const rowsBefore = foldLedger(f.session).records.length;
      const run = await f.run(["check", "run", "--affected"]);
      const head = await f.gitOut(["rev-parse", "HEAD^{tree}"], f.integration);

      assert.equal(run.exit, 0, JSON.stringify(run));
      assert.equal(run.output.ok, true);
      assert.deepEqual(run.value, {
        checks: [],
        executed: 0,
        reused: 0,
        failed: [],
        mutated: [],
        dirty: [],
        affected: { mode: "none", base: head, paths: [] },
        skipped: true,
        reason: "unchanged",
      });
      assert.match(
        run.output.summary,
        /; affected none \(0 paths\); unchanged, skipped$/u
      );
      assert.equal(foldLedger(f.session).records.length, rowsBefore);
    } finally {
      f.cleanup();
    }
  });

  test("runs normally when the checkout is dirty although its tree equals the last run's tree", async () => {
    const f = await checkRepo(affectedPlan);

    try {
      await f.run(["check", "run"]);
      commitIn(f, "docs/extra.md");
      fs.rmSync(path.join(f.integration, "docs/extra.md"));

      const { run, affected } = await affectedRun(f);

      assert.equal(affected.mode, "none");
      assert.equal(
        isRecord(run.value) ? run.value["skipped"] : undefined,
        undefined
      );
      assert.doesNotMatch(run.output.summary, /unchanged, skipped/u);
    } finally {
      f.cleanup();
    }
  });

  test("runs only the criteria whose declared paths changed", async () => {
    const f = await checkRepo(affectedPlan);

    try {
      await f.run(["check", "run"]);
      commitIn(f, "src/other.ts");

      const { checks, affected } = await affectedRun(f);

      assert.deepEqual(
        checks.map((check) => check.criterion),
        ["SC2"]
      );
      assert.equal(affected.mode, "subset");
      assert.deepEqual(affected.paths, ["src/other.ts"]);
    } finally {
      f.cleanup();
    }
  });

  test("runs every check, contract included, when a path matches no criterion, then advances the base", async () => {
    const f = await checkRepo(affectedPlan);

    try {
      await f.run(["check", "run"]);
      commitIn(f, "src/other.ts");
      commitIn(f, "package.json");

      const first = await affectedRun(f);

      assert.deepEqual(
        first.checks.map((check) => check.criterion),
        ["SC1", "SC2", "contract"]
      );
      assert.equal(first.affected.mode, "all");
      assert.deepEqual(first.affected.paths, ["package.json", "src/other.ts"]);
      assert.match(defined(first.affected.reason), /package\.json/u);

      const second = await affectedRun(f);

      assert.equal(second.affected.mode, "none");
      assert.equal(
        second.affected.base,
        await f.gitOut(["rev-parse", "HEAD^{tree}"], f.integration)
      );
    } finally {
      f.cleanup();
    }
  });

  test("counts uncommitted and untracked work as changed, and a path only a review-only criterion declares selects no check", async () => {
    const f = await checkRepo(affectedPlan);

    try {
      await f.run(["check", "run"]);
      fs.mkdirSync(path.join(f.integration, "src"), { recursive: true });
      fs.writeFileSync(path.join(f.integration, "src/other.ts"), "wip\n");
      fs.mkdirSync(path.join(f.integration, "docs"), { recursive: true });
      fs.writeFileSync(path.join(f.integration, "docs/manual.md"), "wip\n");

      const { run, checks, affected } = await affectedRun(f);

      assert.deepEqual(
        checks.map((check) => check.criterion),
        ["SC2"]
      );
      assert.equal(affected.mode, "subset");
      assert.deepEqual(affected.paths, ["docs/manual.md", "src/other.ts"]);
      assert.equal(run.output.reason, "dirty");
    } finally {
      f.cleanup();
    }
  });

  test("falls back to every check when the last contract run failed", async () => {
    const f = await checkRepo(affectedPlan);

    try {
      await f.run(["check", "run"]);
      fs.writeFileSync(path.join(f.integration, "fail-flag"), "x");

      const failed = await f.run(["check", "run"]);

      assert.equal(failed.output.ok, false);
      fs.rmSync(path.join(f.integration, "fail-flag"));

      const { checks, affected } = await affectedRun(f);

      assert.deepEqual(
        checks.map((check) => check.criterion),
        ["SC1", "SC2", "contract"]
      );
      assert.equal(affected.mode, "all");
      assert.equal(affected.base, null);
      assert.match(defined(affected.reason), /not passing, clean and current/u);
    } finally {
      f.cleanup();
    }
  });

  test("falls back to every check after a criterion reran on a later tree", async () => {
    const f = await checkRepo(affectedPlan);

    try {
      await f.run(["check", "run"]);
      commitIn(f, "src/other.ts");
      const first = await affectedRun(f);

      assert.equal(first.affected.mode, "subset");

      const again = await affectedRun(f);

      assert.equal(again.affected.mode, "all");
      assert.equal(again.checks.length, 3);
    } finally {
      f.cleanup();
    }
  });
});
