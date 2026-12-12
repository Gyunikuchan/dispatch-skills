import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { readManifest } from "../../skills/dispatch/scripts/lib/session.ts";
import { foldLedger } from "../../skills/dispatch/scripts/toolkit/ledger.ts";
import {
  checks,
  loadPlan,
} from "../../skills/dispatch/scripts/toolkit/plan-view.ts";
import {
  defined,
  listOf,
  narrow,
  numeric,
  text,
  withFields,
} from "../helpers/guards.ts";
import {
  cleanups,
  commit,
  integrateTaskTwo,
  integrated,
  isStatuses,
  removal,
  source,
  target,
  twoCriteriaSource,
} from "./helpers/test-cleanup-fixture.ts";
import type { Repo } from "./helpers/test-cleanup-fixture.ts";
import { DELIVER, captureIntegrationReview } from "./helpers/toolkit-repo.ts";

// SECTION: Evidence and path gates of the test cleanup commit
test("test cleanup commit refuses missing evidence and unchanged test paths", async () => {
  const r = await integrated(false);

  try {
    fs.rmSync(path.join(r.integration, target));

    const head = r.git(["rev-parse", "HEAD"], r.integration);

    const missing = await commit(r, removal);

    assert.equal(missing.output.reason, "test-cleanup-evidence-required");

    const wrongCriterion = await commit(r, {
      removed: ["SC9"],
      deleted: 1,
      merged: 0,
    });

    assert.equal(
      wrongCriterion.output.reason,
      "test-cleanup-evidence-required"
    );
    assert.equal(r.git(["rev-parse", "HEAD"], r.integration), head);
    assert.equal(cleanups(r).length, 0);

    const check = checks(
      defined(
        loadPlan(
          foldLedger(r.session),
          defined(readManifest(r.session), "manifest")
        ),
        "plan"
      )
    ).find((row) => row.criterion === "SC1");

    const found = defined(check, "SC1 check");

    const tree = r.git(["rev-parse", "HEAD^{tree}"], r.integration);

    const evidenceFile = path.join(r.session, "legacy-review-evidence.json");

    fs.writeFileSync(
      evidenceFile,
      JSON.stringify({
        kind: "evidence",
        key: "legacy-review-evidence",
        by: "tool",
        data: {
          criterion: "SC1",
          commandDigest: found.commandDigest,
          tree,
          clean: false,
          before: tree,
          after: tree,
          exit: 1,
          path: ".state/evidence/legacy-review.json",
        },
      })
    );

    const appended = await r.run(["ledger", "append", evidenceFile]);

    assert.equal(appended.exit, 0);

    const stillMissing = await commit(r, removal);

    assert.equal(stillMissing.output.reason, "test-cleanup-evidence-required");
    assert.equal(cleanups(r).length, 0);

    fs.writeFileSync(path.join(r.integration, target), "step\n");

    const checked = await r.run(["check", "run"]);

    assert.equal(checked.output.ok, true);

    fs.writeFileSync(path.join(r.integration, "src/other.ts"), "other\n");

    const unchanged = await commit(r, removal);

    assert.equal(unchanged.output.reason, "test-cleanup-paths-unchanged");

    assert.equal(r.git(["rev-parse", "HEAD"], r.integration), head);
    assert.equal(cleanups(r).length, 0);
  } finally {
    r.cleanup();
  }
});

test("verify skips criteria whose tests cleanup removed and refuses to select them", async () => {
  const r = await integrated();

  try {
    fs.rmSync(path.join(r.integration, target));

    const done = await commit(r, removal);

    assert.equal(done.output.ok, true);

    const all = await r.run(["check", "run"]);

    assert.equal(all.output.ok, true, JSON.stringify(all));
    assert.deepEqual(
      narrow(
        all.value,
        withFields({ checks: listOf(withFields({ criterion: text })) })
      ).checks.map((row) => row.criterion),
      ["contract"]
    );

    const named = await r.run(["check", "run", "--criteria", "SC1"]);

    assert.equal(named.exit, 4);
    assert.equal(named.output.reason, "test-cleanup-removed");
    assert.match(
      named.output.summary,
      /stays bound to their recorded evidence tree/u
    );
  } finally {
    r.cleanup();
  }
});

test("test cleanup commit accepts evidence from an unchanged earlier tree; status names the evidence tree of removed criteria", async () => {
  const r = await integrated(false, twoCriteriaSource);

  try {
    const scoped = await r.run(["check", "run", "--criteria", "SC1"]);

    assert.equal(scoped.output.ok, true);

    const earlyTree = r.git(["rev-parse", "HEAD^{tree}"], r.integration);

    await integrateTaskTwo(r);

    const before = r.git(["rev-parse", "HEAD"], r.integration);
    const beforeTree = r.git(["rev-parse", "HEAD^{tree}"], r.integration);

    assert.notEqual(beforeTree, earlyTree);

    fs.rmSync(path.join(r.integration, target));

    const done = await commit(r, removal);

    assert.equal(done.output.ok, true, JSON.stringify(done));

    const [record] = cleanups(r);

    const first = defined(record, "cleanup record");

    assert.equal(first.data["fromTree"], beforeTree);
    assert.deepEqual(first.data["trees"], { SC1: earlyTree });

    const stale = await r.run(["status", "show"]);

    assert.deepEqual(
      narrow(stale.value, withFields({ criteria: listOf(text) })).criteria,
      ["SC2", "contract"]
    );

    const checked = await r.run(["check", "run"]);

    assert.equal(checked.output.ok, true);

    const status = await r.run(["status", "show"]);

    const statusVal = narrow(
      status.value,
      withFields({
        criteria: listOf(text),
        testCleanup: withFields({
          from: text,
          trees: withFields({ SC1: text }),
          removed: listOf(text),
          deleted: numeric,
          merged: numeric,
        }),
        criterionStatuses: isStatuses,
      })
    );

    assert.deepEqual(statusVal.criteria, []);
    assert.deepEqual(statusVal.testCleanup, {
      from: before,
      trees: { SC1: earlyTree },
      removed: ["SC1"],
      deleted: 2,
      merged: 1,
    });

    const row = defined(
      statusVal.criterionStatuses.find((entry) => entry.criterion === "SC1"),
      "SC1 status"
    );

    assert.equal(row.state, "verified");
    assert.equal(
      row.reason,
      `verified at ${earlyTree}; tests removed in cleanup`
    );

    captureIntegrationReview(r);

    const delivered = await r.run(DELIVER);

    assert.equal(delivered.output.ok, true, JSON.stringify(delivered));

    const report = await r.run(["report", "complete"]);

    assert.equal(report.output.ok, true, JSON.stringify(report));

    const reportVal = narrow(
      report.value,
      withFields({ path: text, statuses: isStatuses })
    );

    const walkthrough = fs.readFileSync(
      path.join(r.session, reportVal.path),
      "utf-8"
    );

    assert.ok(
      walkthrough.includes(
        `**Test cleanup:** deleted 2 · merged 1 tests; criteria with tests removed: SC1 at ${earlyTree.slice(0, 12)}`
      )
    );

    const reported = defined(
      reportVal.statuses.find((entry) => entry.criterion === "SC1"),
      "reported SC1"
    );

    assert.equal(reported.state, "verified");
    assert.equal(
      reported.reason,
      `verified at ${earlyTree}; tests removed in cleanup`
    );
  } finally {
    r.cleanup();
  }
});

test("test cleanup commit refuses after a declared, renamed, undeclared or leading-whitespace path changed", async () => {
  // SC2 declares foo.ts, so a committed " foo.ts" must stay distinct from it.
  const plan = twoCriteriaSource
    .replace(
      "### T2 — Other",
      "### T2 — Other\n#### [NEW] foo.ts\n- Purpose: implements foo."
    )
    .replace(
      "  - Changes: src/other.ts, tests/other.test.ts",
      "  - Changes: foo.ts, src/other.ts, tests/other.test.ts"
    );

  const cases: { label: string; change: (r: Repo) => void }[] = [
    {
      label: "changes path",
      change: (r) => {
        fs.writeFileSync(
          path.join(r.integration, "src/file.ts"),
          "changed after check\n"
        );
        r.git(["add", "src/file.ts"], r.integration);
        r.git(["commit", "-m", "change src"], r.integration);
      },
    },
    {
      label: "tests path",
      change: (r) => {
        fs.writeFileSync(path.join(r.integration, target), "edited test\n");
        r.git(["add", target], r.integration);
        r.git(["commit", "-m", "change test"], r.integration);
      },
    },
    {
      label: "undeclared path",
      change: (r) => {
        fs.writeFileSync(
          path.join(r.integration, "src/undeclared-helper.ts"),
          "helper\n"
        );
        r.git(["add", "src/undeclared-helper.ts"], r.integration);
        r.git(["commit", "-m", "undeclared helper"], r.integration);
      },
    },
    {
      label: "renamed tests path",
      change: (r) => {
        r.git(["mv", target, "tests/other.test.ts"], r.integration);
        r.git(
          ["commit", "-m", "rename step test to other test"],
          r.integration
        );
        fs.rmSync(path.join(r.integration, "tests/other.test.ts"));
      },
    },
    {
      label: "leading-whitespace path",
      change: (r) => {
        fs.writeFileSync(
          path.join(r.integration, " foo.ts"),
          "undeclared leading space\n"
        );
        r.git(["add", " foo.ts"], r.integration);
        r.git(["commit", "-m", "add leading space file"], r.integration);
      },
    },
  ];

  await Promise.all(
    cases.map(async ({ label, change }) => {
      const r = await integrated(false, plan);

      try {
        const scoped = await r.run(["check", "run", "--criteria", "SC1"]);

        assert.equal(scoped.output.ok, true, label);

        change(r);

        const head = r.git(["rev-parse", "HEAD"], r.integration);

        if (label !== "renamed tests path") {
          fs.rmSync(path.join(r.integration, target));
        }

        const refused = await commit(r, removal);

        assert.equal(
          refused.output.reason,
          "test-cleanup-evidence-required",
          label
        );
        assert.match(refused.output.summary, /\bSC1\b/u, label);
        assert.equal(r.git(["rev-parse", "HEAD"], r.integration), head, label);
        assert.equal(cleanups(r).length, 0, label);
      } finally {
        r.cleanup();
      }
    })
  );
});

test("test cleanup commit accepts a directory-valued Tests path when a file under it changes", async () => {
  const plan = source.replace(`  - Tests: ${target}`, "  - Tests: tests/");

  const r = await integrated(true, plan);

  try {
    const beforeTree = r.git(["rev-parse", "HEAD^{tree}"], r.integration);

    fs.rmSync(path.join(r.integration, target));

    const done = await commit(r, removal);

    assert.equal(done.output.ok, true, JSON.stringify(done));

    const [record] = cleanups(r);

    assert.deepEqual(defined(record, "cleanup record").data["trees"], {
      SC1: beforeTree,
    });
  } finally {
    r.cleanup();
  }
});
