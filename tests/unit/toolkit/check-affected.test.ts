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
    "",
    "- [SC1] First works",
    "- [SC2] Second works",
    "- [SC3] Manual works",
    "",
    "<details>",
    "<summary>Verification fields (3)</summary>",
    "",
    "- [SC1]",
    "  - Changes: src/file.ts",
    '  - Check: `node -e "process.exit(0)"`',
    "  - Evidence: check",
    "- [SC2]",
    "  - Changes: src/other.ts",
    '  - Check: `node -e "process.exit(0)"`',
    "  - Evidence: check",
    "- [SC3]",
    "  - Changes: docs/manual.md",
    "  - Evidence: review",
    "  - Review: artifact: docs/manual.md; scenario: inspect; pass: ok",
    "",
    "</details>",
    "",
    "## Agent Details",
    "",
    "<details>",
    "<summary>Worker constraints, automated tests & design traceability</summary>",
    "",
    "### Automated Tests & Seams",
    "- `node -e \"process.exit(require('fs').existsSync('fail-flag') ? 1 : 0)\"`",
    "",
    "</details>",
    "",
  ].join("\n");

  type Repo = Awaited<ReturnType<typeof checkRepo>>;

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
      f.commitInIntegration("docs/extra.md");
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
      f.commitInIntegration("src/other.ts");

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
      f.commitInIntegration("src/other.ts");
      f.commitInIntegration("package.json");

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

  test("keeps a second run incremental after a verifier commit and a cleanup commit, never selecting contract", async () => {
    const f = await checkRepo(affectedPlan);

    try {
      await f.run(["check", "run"]);
      f.commitInIntegration("src/other.ts");

      const verifier = await affectedRun(f);

      assert.deepEqual(
        verifier.checks.map((check) => check.criterion),
        ["SC2"]
      );

      f.commitInIntegration("src/file.ts");

      const cleanup = await affectedRun(f);

      assert.deepEqual(
        cleanup.checks.map((check) => check.criterion),
        ["SC1"]
      );
      assert.equal(cleanup.affected.mode, "subset");
      assert.deepEqual(cleanup.affected.paths, ["src/file.ts", "src/other.ts"]);

      const settled = await affectedRun(f);

      assert.deepEqual(settled.checks, []);
      assert.equal(settled.affected.mode, "none");
      assert.equal(
        isRecord(settled.run.value) ? settled.run.value["skipped"] : undefined,
        true
      );
    } finally {
      f.cleanup();
    }
  });

  test("runs a criterion that holds no evidence on a clean tree and never reports it unchanged", async () => {
    const f = await checkRepo(affectedPlan);

    try {
      await f.run(["check", "run", "--criteria", "SC1,contract"]);

      const first = await affectedRun(f);

      assert.deepEqual(
        first.checks.map((check) => check.criterion),
        ["SC2"]
      );
      assert.equal(first.affected.mode, "subset");
      assert.equal(
        isRecord(first.run.value) ? first.run.value["skipped"] : undefined,
        undefined
      );

      const second = await affectedRun(f);

      assert.equal(second.affected.mode, "none");
      assert.equal(
        isRecord(second.run.value) ? second.run.value["skipped"] : undefined,
        true
      );
    } finally {
      f.cleanup();
    }
  });

  test("runs every check when a later path matches no criterion, although a subset run came first", async () => {
    const f = await checkRepo(affectedPlan);

    try {
      await f.run(["check", "run"]);
      f.commitInIntegration("src/other.ts");
      await affectedRun(f);
      f.commitInIntegration("package.json");

      const { checks, affected } = await affectedRun(f);

      assert.deepEqual(
        checks.map((check) => check.criterion),
        ["SC1", "SC2", "contract"]
      );
      assert.equal(affected.mode, "all");
      assert.match(defined(affected.reason), /package\.json/u);
    } finally {
      f.cleanup();
    }
  });
});
