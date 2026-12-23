import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

import type { JsonObject } from "../../../skills/dispatch/scripts/lib/json.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { submit } from "../../../skills/dispatch/scripts/toolkit/writers.ts";
import {
  defined,
  flag,
  listOf,
  narrow,
  numeric,
  optional,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { taskStep } from "../../helpers/task-step.ts";
import { checkRepo, planSource } from "./helpers/check-fixture.ts";
import type { CheckRepo } from "./helpers/check-fixture.ts";
import {
  copyDispatchRulesSources,
  skipLowApproval,
} from "./helpers/session.ts";
import {
  cleanups,
  crashAfterCommit,
  hasCheckpoint,
} from "./helpers/test-cleanup-fixture.ts";

// SECTION: Test cleanup classification
// `brief test-cleanup` classifies the integration diff itself: a diff with no test path appends the skip checkpoint, any other diff renders the brief.

const pinnedPlan = planSource.replace(
  "#### [MODIFY] src/file.ts",
  "#### [MODIFY] src/file.ts\n- Purpose: implements behavior.\n#### [NEW] docs/pinned.md"
);

assert.notEqual(
  pinnedPlan,
  planSource,
  "the changed file heading is in the plan"
);

const SKILL_CONFIG = {
  reasoning: { codex: { targets: [{ low: { model: "fake" } }] } },
};

/** Points the fixture at a configured copy of the skill files a brief render reads, because the shipped skill root has no config in CI and the render then warns about it. */
const configureSkill = (r: CheckRepo) => {
  const source = r.deps.skillRoot;
  const skill = path.join(r.root, ".scratch/skill");

  fs.mkdirSync(skill, { recursive: true });
  copyDispatchRulesSources(skill, source);

  for (const file of ["spec-stage.md", "templates/test-cleanup-brief.md"]) {
    fs.copyFileSync(
      path.join(source, "references", file),
      path.join(skill, "references", file)
    );
  }

  fs.writeFileSync(
    path.join(skill, "config.jsonc"),
    JSON.stringify(SKILL_CONFIG)
  );
  r.deps.skillRoot = skill;
};

const isClassified = withFields({
  skipped: flag,
  head: text,
  paths: listOf(text),
  required: listOf(text),
  reason: optional(text),
  briefPath: optional(text),
  seq: optional(numeric),
});

const openedWith = async (...files: string[]) => {
  const r = await checkRepo(pinnedPlan);

  configureSkill(r);

  skipLowApproval(r);
  await r.level();

  const made = await r.run(["worktree", "create", "T1"]);

  assert.equal(made.output.ok, true, JSON.stringify(made));

  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(r.integration, file)), {
      recursive: true,
    });
    fs.writeFileSync(path.join(r.integration, file), "changed\n");
  }

  if (files.length > 0) {
    r.git.commit(r.integration, "change");
  }

  return r;
};

const classify = async (r: CheckRepo, base: string, integrationPath: string) =>
  await r.run([
    "brief",
    "test-cleanup",
    "--host",
    "codex",
    "--base",
    base,
    "--integration-path",
    integrationPath,
  ]);

const isWarned = withFields({ warnings: optional(listOf(text)) });

const warningsOf = (done: Awaited<ReturnType<typeof classify>>) =>
  narrow(defined(done.value), isWarned).warnings ?? [];

const skipNotes = (r: CheckRepo) =>
  foldLedger(r.session).records.filter((row) =>
    row.key.startsWith("test-cleanup:skip:")
  );

const briefFiles = (r: CheckRepo) => {
  const directory = path.join(r.session, ".state/briefs");

  return fs.existsSync(directory) ? fs.readdirSync(directory) : [];
};

describe("brief test-cleanup classification", () => {
  test("brief test-cleanup skips a code-only diff without a brief, gives no warning for a branch-name base or another spelling of the checkout path, and warns for each that does not resolve", async () => {
    const r = await openedWith("src/file.ts");

    try {
      const done = await classify(
        r,
        "main",
        `${r.integration}${path.sep}..${path.sep}${path.basename(r.integration)}`
      );

      assert.equal(done.exit, 0, JSON.stringify(done));

      const skipped = narrow(defined(done.value), isClassified);

      assert.equal(skipped.skipped, true);
      assert.equal(skipped.reason, "no-test-paths");
      assert.deepEqual(skipped.required, ["src/file.ts"]);
      assert.equal(skipped.briefPath, undefined);
      assert.equal(skipNotes(r).length, 1);
      assert.deepEqual(briefFiles(r), []);
      assert.deepEqual(warningsOf(done), []);

      const unresolved = await classify(
        r,
        "no-such-ref",
        path.join(r.session, "no-such-checkout")
      );

      assert.equal(unresolved.exit, 0, JSON.stringify(unresolved));

      const warnings = warningsOf(unresolved);

      assert.equal(warnings.length, 2);
      assert.match(defined(warnings[0]), /base/u);
      assert.match(defined(warnings[1]), /integrationPath/u);
    } finally {
      r.cleanup();
    }
  });
});

// SECTION: Lane-mode test cleanup
// Above the line threshold `brief test-cleanup` splits the integration's test files into lanes and a sweep; one commit records every lane report as a single cleanup checkpoint.

const lanePlan = [
  "# Work",
  "",
  "## Task Map",
  "| ID | Title | Outcome | Prerequisites | Criteria |",
  "| --- | --- | --- | --- | --- |",
  "| T1 | File | Works | none | SC1, SC2 |",
  "| T2 | Other | Works | none | SC3 |",
  "",
  "## Proposed Changes",
  "### T1 — File",
  "#### [MODIFY] src/file.ts",
  "- Purpose: implements behavior.",
  "#### [NEW] tests/a.test.ts",
  "- Purpose: tests a.",
  "#### [NEW] tests/b.test.ts",
  "- Purpose: tests b.",
  "#### [MODIFY] tests/legacy.test.ts",
  "- Purpose: tests legacy behavior.",
  "",
  "### T2 — Other",
  "#### [NEW] src/other.ts",
  "- Purpose: implements behavior.",
  "",
  "## Success Criteria",
  "",
  "- [SC1] File works (REQ-1 · check)",
  "- [SC2] Legacy works (REQ-1 · check)",
  "- [SC3] Other works (REQ-1 · check)",
  "",
  "## Agent Details",
  "",
  "<details>",
  "<summary>Worker constraints, automated tests & design traceability</summary>",
  "",
  "### Checks & Seams",
  '- `node -e "process.exit(0)"`',
  "- `node -e \"process.stdout.write('contract')\"`",
  "",
  "</details>",
  "",
].join("\n");

const legacyTest = "tests/legacy.test.ts";

const lines = (count: number, label: string) =>
  Array.from({ length: count }, (_, index) => `${label} ${index}\n`).join("");

/** An integration whose two new test files change 900 lines, and whose declared legacy test the integration never touches. */
const integratedLarge = async () => {
  const r = await checkRepo(lanePlan, { [legacyTest]: "legacy\n" });

  configureSkill(r);

  skipLowApproval(r);
  await r.level();

  const made = await r.run(["worktree", "create", "T1"]);

  assert.equal(made.output.ok, true, JSON.stringify(made));

  const { path: writerRel } = narrow(made.value, withFields({ path: text }));

  const writer = path.join(r.session, writerRel);

  fs.mkdirSync(path.join(writer, "tests"), { recursive: true });
  fs.writeFileSync(path.join(writer, "src/file.ts"), "changed\n");
  fs.writeFileSync(path.join(writer, "tests/a.test.ts"), lines(500, "a"));
  fs.writeFileSync(path.join(writer, "tests/b.test.ts"), lines(400, "b"));

  const landed = await r.run(["worktree", "land", "T1"]);

  assert.equal(landed.exit, 0, JSON.stringify(landed.output));

  const checked = await r.run(["check", "run"]);

  assert.equal(checked.output.ok, true, JSON.stringify(checked));

  return r;
};

const isLaneStep = withFields({
  mode: text,
  lanes: optional(
    listOf(
      withFields({
        id: text,
        paths: listOf(text),
        attempt: numeric,
        briefPath: text,
        reportPath: text,
      })
    )
  ),
  open: optional(
    listOf(withFields({ id: text, attempt: numeric, reportPath: text }))
  ),
  reports: optional(listOf(text)),
  warnings: optional(listOf(text)),
});

/** One `brief test-cleanup` call; `failed` lists the `--lane-failed` values. */
const step = async (r: CheckRepo, ...failed: string[]) => {
  const done = await r.run([
    "brief",
    "test-cleanup",
    "--host",
    "codex",
    ...failed.flatMap((value) => ["--lane-failed", value]),
  ]);

  assert.equal(done.exit, 0, JSON.stringify(done));

  return narrow(defined(done.value), isLaneStep);
};

/** The lanes the next call launches as a wave. */
const wave = async (r: CheckRepo, ...failed: string[]) => {
  const next = await step(r, ...failed);

  return defined(next.lanes);
};

const writeLaneReport = (reportPath: string, data: JsonObject) => {
  fs.writeFileSync(
    reportPath,
    `Status: DONE\n\nCleaned.\n\n\`\`\`json\n${JSON.stringify(data)}\n\`\`\`\n`
  );
};

const laneFolder = (r: CheckRepo) => path.join(r.session, ".state/cleanup");

const head = async (r: CheckRepo) =>
  await r.gitOut(["rev-parse", "HEAD"], r.integration);

test("lane-mode test cleanup launches a wave, recovers a lane that lost its handle, sweeps an untouched test and records one checkpoint that survives a crash", async () => {
  const r = await integratedLarge();

  try {
    const before = await head(r);
    const first = await step(r);

    assert.equal(first.mode, "lane");

    const [one, two] = defined(first.lanes);

    assert.deepEqual(
      [defined(one).id, defined(one).paths, defined(one).attempt],
      ["L1", ["tests/a.test.ts"], 1]
    );
    assert.deepEqual(
      [defined(two).id, defined(two).paths, defined(two).attempt],
      ["L2", ["tests/b.test.ts"], 2]
    );
    assert.ok(fs.existsSync(defined(one).briefPath));
    assert.ok(fs.existsSync(defined(two).briefPath));

    // L1 reports; L2 lost its handle, so the call waits until `--lane-failed` closes it.
    fs.writeFileSync(path.join(r.integration, "tests/a.test.ts"), "a\n");
    writeLaneReport(defined(one).reportPath, { deleted: 1, merged: 0 });

    const wait = await step(r);

    assert.deepEqual(wait.lanes, []);
    assert.deepEqual(
      wait.open?.map(({ id, attempt }) => [id, attempt]),
      [["L2", 2]]
    );

    const [retried] = await wave(r, "L2@2=handle lost");

    assert.deepEqual(
      [defined(retried).id, defined(retried).attempt],
      ["L2", 3]
    );
    assert.notEqual(defined(retried).reportPath, defined(two).reportPath);

    fs.rmSync(path.join(r.integration, "tests/b.test.ts"));
    writeLaneReport(defined(retried).reportPath, { deleted: 2, merged: 1 });

    const [sweep, ...alone] = await wave(r);

    assert.deepEqual(
      [defined(sweep).id, defined(sweep).paths, alone],
      ["sweep", [], []]
    );

    fs.rmSync(path.join(r.integration, legacyTest));
    writeLaneReport(defined(sweep).reportPath, { deleted: 1, merged: 0 });

    const finished = await step(r);
    const reports = defined(finished.reports);

    assert.deepEqual(finished.lanes, []);
    assert.deepEqual(finished.open, []);
    assert.equal(reports.length, 3);

    const crashed = await r.run(
      ["worktree", "commit", "--test-cleanup-json", JSON.stringify(reports)],
      crashAfterCommit
    );

    assert.equal(crashed.exit, 2);
    assert.equal(cleanups(r).length, 0);
    assert.ok(fs.existsSync(laneFolder(r)));

    const committed = await head(r);

    assert.notEqual(committed, before);

    const retriedCommit = await r.run([
      "worktree",
      "commit",
      "--test-cleanup-json",
      JSON.stringify(reports),
    ]);

    assert.equal(retriedCommit.output.ok, true, JSON.stringify(retriedCommit));
    assert.equal(await head(r), committed);

    assert.equal(await r.gitOut(["rev-parse", "HEAD^"], r.integration), before);

    const [record] = cleanups(r);

    const recorded = defined(record, "cleanup record").data;

    assert.deepEqual(
      [
        recorded.from,
        recorded.to,
        recorded.deleted,
        recorded.merged,
        recorded.reason,
      ],
      [before, committed, 4, 1, "test cleanup: deleted 4, merged 1"]
    );

    assert.ok(!fs.existsSync(laneFolder(r)));
    assert.equal(await hasCheckpoint(r), true);
  } finally {
    r.cleanup();
  }
});

test("worktree abort keeps the lane state because the opening continues, a commit that moves HEAD keeps the open lanes until `--lane-failed` replans from the first lane, and worktree close deletes it", async () => {
  const r = await integratedLarge();

  try {
    await wave(r);

    // T2 has a finished candidate that no integration took, so it can be abandoned.
    const made = await r.run(["worktree", "create", "T2"]);

    assert.equal(made.output.ok, true, JSON.stringify(made));

    const { path: writerRel } = narrow(made.value, withFields({ path: text }));

    fs.writeFileSync(
      path.join(r.session, writerRel, "src/other.ts"),
      "other\n"
    );

    const submitted = await r.run(["worktree", "land", "T2"], undefined, {
      handler: taskStep(submit),
    });

    assert.equal(submitted.exit, 0, JSON.stringify(submitted.output));

    const aborted = await r.run([
      "worktree",
      "abort",
      "T2",
      "--reason",
      "stop",
    ]);

    assert.equal(aborted.output.ok, true, JSON.stringify(aborted));
    assert.ok(fs.existsSync(laneFolder(r)));

    // A commit moves HEAD past the plan while both lanes are open: that worker may still edit this checkout, so the brief keeps the plan, launches nothing and warns.
    fs.writeFileSync(path.join(r.integration, "src/file.ts"), "moved\n");

    const fix = await r.run(["worktree", "commit", "--reason", "move head"]);

    assert.equal(fix.output.ok, true, JSON.stringify(fix));

    const held = await step(r);

    assert.deepEqual(held.lanes, []);
    assert.equal(held.open?.length, 2);
    assert.match(held.warnings?.join("\n") ?? "", /HEAD moved/u);
    assert.ok(fs.existsSync(laneFolder(r)));

    // Once both handles ended, `--lane-failed` closes them and the lanes plan again from the first lane.
    const [replanned] = await wave(r, "L1@1=stopped", "L2@2=stopped");

    assert.deepEqual(
      [defined(replanned).id, defined(replanned).attempt],
      ["L1", 1]
    );

    const closed = await r.run(["worktree", "close", "--reason", "done"]);

    assert.equal(closed.output.ok, true, JSON.stringify(closed));
    assert.ok(!fs.existsSync(laneFolder(r)));
  } finally {
    r.cleanup();
  }
});
