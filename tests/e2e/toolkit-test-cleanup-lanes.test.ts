import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

import type { JsonObject } from "../../skills/dispatch/scripts/lib/json.ts";
import { foldLedger } from "../../skills/dispatch/scripts/toolkit/ledger.ts";
import { submit } from "../../skills/dispatch/scripts/toolkit/writers.ts";
import {
  defined,
  flag,
  listOf,
  narrow,
  nullable,
  numeric,
  optional,
  text,
  withFields,
} from "../helpers/guards.ts";
import {
  cleanups,
  commit,
  crashAfterCommit,
  hasCheckpoint,
  integrated,
  removal,
  target,
} from "./helpers/test-cleanup-fixture.ts";
import type { Repo } from "./helpers/test-cleanup-fixture.ts";
import {
  planSource,
  setupTestSkill,
  toolkitRepo,
} from "./helpers/toolkit-repo.ts";

// SECTION: Test cleanup classification
// `brief test-cleanup` classifies the integration diff itself: a diff with no test path appends the skip checkpoint, any other diff renders the brief.

const pinnedPlan = planSource
  .replace(
    "#### [MODIFY] src/file.ts",
    "#### [MODIFY] src/file.ts\n- Purpose: implements behavior.\n#### [NEW] docs/pinned.md"
  )
  .replace(
    "  - Changes: src/file.ts",
    "  - Changes: src/file.ts, docs/pinned.md"
  );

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
  const r = await toolkitRepo(pinnedPlan);

  // NOTE: the shipped skill root has no config in CI and a brief render then warns about it; these cases render on a configured copy.
  r.deps.skillRoot = setupTestSkill(r.deps, r.session);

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
    r.git(["add", "."], r.integration);
    r.git(["commit", "-m", "change"], r.integration);
  }

  return r;
};

const classify = async (
  r: Repo,
  base = r.git(["rev-parse", "HEAD"]),
  integrationPath = r.integration
) =>
  await r.run([
    "brief",
    "test-cleanup",
    "--base",
    base,
    "--integration-path",
    integrationPath,
  ]);

const isWarned = withFields({ warnings: optional(listOf(text)) });

const warningsOf = (done: Awaited<ReturnType<typeof classify>>) =>
  narrow(defined(done.value), isWarned).warnings ?? [];

const skipNotes = (r: Repo) =>
  foldLedger(r.session).records.filter((row) =>
    row.key.startsWith("test-cleanup:skip:")
  );

const briefFiles = (r: Repo) => {
  const directory = path.join(r.session, ".state/briefs");

  return fs.existsSync(directory) ? fs.readdirSync(directory) : [];
};

describe("brief test-cleanup classification", () => {
  test("brief test-cleanup renders the brief for a diff that touches a test path and lists the paths that need cleanup", async () => {
    const r = await openedWith(
      "src/file.ts",
      "src/file.test.ts",
      "docs/notes.md"
    );

    try {
      const done = await classify(r);

      assert.equal(done.exit, 0, JSON.stringify(done));

      const value = narrow(defined(done.value), isClassified);

      assert.equal(value.skipped, false);
      assert.deepEqual(value.paths, [
        "docs/notes.md",
        "src/file.test.ts",
        "src/file.ts",
      ]);
      assert.deepEqual(value.required, ["src/file.test.ts", "src/file.ts"]);
      assert.ok(fs.existsSync(defined(value.briefPath)));
      assert.equal(skipNotes(r).length, 0);
      assert.match(done.output.summary, /2 path\(s\) need cleanup/u);

      // With no values the brief renders the recorded base and the absolute integration checkout.
      const recorded = await r.run(["brief", "test-cleanup"]);

      assert.equal(recorded.exit, 0, JSON.stringify(recorded));

      const brief = fs.readFileSync(
        defined(narrow(defined(recorded.value), isClassified).briefPath),
        "utf-8"
      );

      assert.ok(brief.includes(`base \`${r.git(["rev-parse", "HEAD"])}\``));
      assert.ok(brief.includes(`\`${fs.realpathSync(r.integration)}\``));
      assert.deepEqual(warningsOf(recorded), []);
    } finally {
      r.cleanup();
    }
  });

  test("brief test-cleanup refuses to skip on a dirty integration checkout and records nothing", async () => {
    const r = await openedWith("docs/notes.md");

    try {
      fs.writeFileSync(path.join(r.integration, "stray.txt"), "dirty\n");

      const done = await classify(r);

      assert.equal(done.exit, 4);
      assert.equal(done.output.reason, "target-moved");
      assert.equal(skipNotes(r).length, 0);
      assert.deepEqual(briefFiles(r), []);
    } finally {
      r.cleanup();
    }
  });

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
  "- [SC1] File works",
  "- [SC2] Legacy works",
  "- [SC3] Other works",
  "",
  "<details>",
  "<summary>Verification fields (3)</summary>",
  "",
  "- [SC1]",
  "  - Changes: src/file.ts, tests/a.test.ts, tests/b.test.ts",
  "  - Tests: tests/a.test.ts, tests/b.test.ts",
  '  - Check: `node -e "process.exit(0)"`',
  "  - Evidence: check",
  "- [SC2]",
  "  - Changes: tests/legacy.test.ts",
  "  - Tests: tests/legacy.test.ts",
  '  - Check: `node -e "process.exit(0)"`',
  "  - Evidence: check",
  "- [SC3]",
  "  - Changes: src/other.ts",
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
  "### Automated Tests & Seams",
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
  const r = await toolkitRepo(lanePlan, { [legacyTest]: "legacy\n" });

  r.deps.skillRoot = setupTestSkill(r.deps, r.session);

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
  lane: nullable(
    withFields({
      id: text,
      paths: listOf(text),
      attempt: numeric,
      reportPath: text,
    })
  ),
  reports: optional(listOf(text)),
});

const nextLaneStep = async (r: Repo) => {
  const done = await r.run(["brief", "test-cleanup"]);

  assert.equal(done.exit, 0, JSON.stringify(done));

  return narrow(defined(done.value), isLaneStep);
};

/** The lane the next `brief test-cleanup` call launches. */
const nextLane = async (r: Repo) => {
  const step = await nextLaneStep(r);

  return defined(step.lane);
};

const writeLaneReport = (reportPath: string, data: JsonObject) => {
  fs.writeFileSync(
    reportPath,
    `Status: DONE\n\nCleaned.\n\n\`\`\`json\n${JSON.stringify(data)}\n\`\`\`\n`
  );
};

const laneFolder = (r: Repo) => path.join(r.session, ".state/cleanup");

const head = (r: Repo) => r.git(["rev-parse", "HEAD"], r.integration);

test("lane-mode test cleanup runs lanes in order, relaunches an interrupted lane, sweeps an untouched declared test and records one checkpoint that survives a crash", async () => {
  const r = await integratedLarge();

  try {
    const before = head(r);
    const first = await nextLane(r);

    assert.deepEqual(
      [first.id, first.paths, first.attempt],
      ["L1", ["tests/a.test.ts"], 1]
    );

    const retried = await nextLane(r);

    assert.deepEqual([retried.id, retried.attempt], ["L1", 2]);
    assert.notEqual(retried.reportPath, first.reportPath);

    fs.writeFileSync(path.join(r.integration, "tests/a.test.ts"), "a\n");
    writeLaneReport(retried.reportPath, { removed: [], deleted: 1, merged: 0 });

    const second = await nextLane(r);

    assert.deepEqual([second.id, second.paths], ["L2", ["tests/b.test.ts"]]);

    fs.rmSync(path.join(r.integration, "tests/b.test.ts"));
    writeLaneReport(second.reportPath, { removed: [], deleted: 2, merged: 1 });

    const sweep = await nextLane(r);

    assert.deepEqual([sweep.id, sweep.paths], ["sweep", []]);

    fs.rmSync(path.join(r.integration, legacyTest));
    writeLaneReport(sweep.reportPath, {
      removed: ["SC1", "SC2"],
      deleted: 1,
      merged: 0,
    });

    const finished = await nextLaneStep(r);
    const reports = defined(finished.reports);

    assert.equal(finished.lane, null);
    assert.equal(reports.length, 3);

    const crashed = await r.run(
      ["worktree", "commit", "--test-cleanup-json", JSON.stringify(reports)],
      crashAfterCommit
    );

    assert.equal(crashed.exit, 2);
    assert.equal(cleanups(r).length, 0);
    assert.ok(fs.existsSync(laneFolder(r)));

    const committed = head(r);

    assert.notEqual(committed, before);

    const retriedCommit = await r.run([
      "worktree",
      "commit",
      "--test-cleanup-json",
      JSON.stringify(reports),
    ]);

    assert.equal(retriedCommit.output.ok, true, JSON.stringify(retriedCommit));
    assert.equal(head(r), committed);

    assert.equal(
      r.git(["rev-list", "--count", `${before}..HEAD`], r.integration),
      "1"
    );

    const [record] = cleanups(r);

    const recorded = defined(record, "cleanup record").data;

    assert.deepEqual(
      [
        recorded["from"],
        recorded["to"],
        recorded["removed"],
        recorded["deleted"],
        recorded["merged"],
        recorded["reason"],
      ],
      [
        before,
        committed,
        ["SC1", "SC2"],
        4,
        1,
        "test cleanup: deleted 4, merged 1, removed SC1, SC2",
      ]
    );

    assert.ok(!fs.existsSync(laneFolder(r)));
    assert.equal(await hasCheckpoint(r), true);
  } finally {
    r.cleanup();
  }
});

test("test cleanup commit refuses a dirty path outside the cleanup scope, tracked or untracked, and commits nothing", async () => {
  const r = await integrated();

  try {
    const before = head(r);

    fs.rmSync(path.join(r.integration, target));
    fs.writeFileSync(path.join(r.integration, "src/file.ts"), "edited\n");

    const tracked = await commit(r, removal);

    assert.equal(tracked.output.reason, "invalid-input");
    assert.match(tracked.output.summary, /src\/file\.ts/u);
    assert.match(tracked.output.summary, /git show HEAD:/u);
    assert.equal(head(r), before);

    // Restoring the HEAD content leaves only the removed test, so the guard names the next stray file instead.
    fs.writeFileSync(path.join(r.integration, "src/file.ts"), "initial\n");
    fs.writeFileSync(path.join(r.integration, "notes.txt"), "scratch\n");

    const untracked = await commit(r, removal);

    assert.equal(untracked.output.reason, "invalid-input");
    assert.match(untracked.output.summary, /notes\.txt/u);
    assert.doesNotMatch(untracked.output.summary, /src\/file\.ts/u);
    assert.equal(head(r), before);
    assert.equal(cleanups(r).length, 0);

    fs.rmSync(path.join(r.integration, "notes.txt"));

    const done = await commit(r, removal);

    assert.equal(done.output.ok, true, JSON.stringify(done));
  } finally {
    r.cleanup();
  }
});

test("worktree abort keeps the lane state because the opening continues, a commit that moves HEAD replans from the first lane, and worktree close deletes it", async () => {
  const r = await integratedLarge();

  try {
    await nextLane(r);

    // T2 has a finished candidate that no integration took, so it can be abandoned.
    const made = await r.run(["worktree", "create", "T2"]);

    assert.equal(made.output.ok, true, JSON.stringify(made));

    const { path: writerRel } = narrow(made.value, withFields({ path: text }));

    fs.writeFileSync(
      path.join(r.session, writerRel, "src/other.ts"),
      "other\n"
    );

    const submitted = await r.run(
      ["worktree", "land", "T2"],
      undefined,
      true,
      undefined,
      { handler: submit }
    );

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

    // A commit moves HEAD past the plan, so the lane state is a fault the next brief discards.
    fs.writeFileSync(path.join(r.integration, "src/file.ts"), "moved\n");

    const fix = await r.run(["worktree", "commit", "--reason", "move head"]);

    assert.equal(fix.output.ok, true, JSON.stringify(fix));

    const replanned = await nextLane(r);

    assert.deepEqual([replanned.id, replanned.attempt], ["L1", 1]);

    const closed = await r.run(["worktree", "close", "--reason", "done"]);

    assert.equal(closed.output.ok, true, JSON.stringify(closed));
    assert.ok(!fs.existsSync(laneFolder(r)));
  } finally {
    r.cleanup();
  }
});
