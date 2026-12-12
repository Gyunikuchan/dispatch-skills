import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

import type { JsonObject } from "../../skills/dispatch/scripts/lib/json.ts";
import { readManifest } from "../../skills/dispatch/scripts/lib/session.ts";
import { hasCleanupCheckpoint } from "../../skills/dispatch/scripts/toolkit/cleanup-checkpoint.ts";
import {
  fixHeader,
  integrate,
} from "../../skills/dispatch/scripts/toolkit/integrate.ts";
import { foldLedger } from "../../skills/dispatch/scripts/toolkit/ledger.ts";
import {
  checks,
  loadPlan,
} from "../../skills/dispatch/scripts/toolkit/plan-view.ts";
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
  DELIVER,
  captureIntegrationReview,
  planSource,
  setupTestSkill,
  toolkitRepo,
} from "./helpers/toolkit-repo.ts";

const isStatuses = listOf(
  withFields({ criterion: text, state: text, reason: optional(text) })
);

const target = "tests/step.test.ts";

const source = planSource
  .replace(
    "#### [MODIFY] src/file.ts",
    `#### [MODIFY] src/file.ts\n- Purpose: implements behavior.\n#### [NEW] ${target}`
  )
  .replace(
    "  - Changes: src/file.ts",
    `  - Changes: src/file.ts, ${target}\n  - Tests: ${target}`
  );

const twoCriteriaSource = [
  "# Work",
  "",
  "## Task Map",
  "| ID | Title | Outcome | Prerequisites | Criteria |",
  "| --- | --- | --- | --- | --- |",
  "| T1 | File | Works | none | SC1 |",
  "| T2 | Other | Works | none | SC2 |",
  "",
  "## Proposed Changes",
  "### T1 — File",
  "#### [MODIFY] src/file.ts",
  "- Purpose: implements behavior.",
  `#### [NEW] ${target}`,
  "- Purpose: implements behavior.",
  "",
  "### T2 — Other",
  "#### [NEW] src/other.ts",
  "- Purpose: implements behavior.",
  "#### [NEW] tests/other.test.ts",
  "- Purpose: tests other behavior.",
  "",
  "## Success Criteria",
  "- [SC1] File works",
  `  - Changes: src/file.ts, ${target}`,
  `  - Tests: ${target}`,
  '  - Check: `node -e "process.exit(0)"`',
  "  - Evidence: check",
  "- [SC2] Other works",
  "  - Changes: src/other.ts, tests/other.test.ts",
  "  - Tests: tests/other.test.ts",
  '  - Check: `node -e "process.exit(0)"`',
  "  - Evidence: check",
  "",
  "## Verification Plan",
  "### Automated Tests",
  "- `node -e \"process.stdout.write('contract')\"`",
  "",
].join("\n");

type Repo = Awaited<ReturnType<typeof toolkitRepo>>;

const integrated = async (verify = true, plan = source) => {
  const r = await toolkitRepo(plan);

  await r.level();

  const made = await r.run(["worktree", "create", "T1"]);

  assert.equal(made.output.ok, true, JSON.stringify(made));

  const { path: writerRel } = narrow(made.value, withFields({ path: text }));

  const writer = path.join(r.session, writerRel);

  fs.mkdirSync(path.join(writer, "tests"), { recursive: true });
  fs.writeFileSync(path.join(writer, target), "step\n");

  if (verify) {
    const landed = await r.run(["worktree", "land", "T1"]);

    assert.equal(landed.exit, 0, JSON.stringify(landed.output));

    const checked = await r.run(["check", "run"]);

    assert.equal(checked.output.ok, true);

    return r;
  }

  // Only the submit and integrate steps of `worktree land` run, so the session holds no check evidence.
  const step = async (handler: typeof submit) => {
    const result = await r.run(
      ["worktree", "land", "T1"],
      undefined,
      true,
      undefined,
      { handler }
    );

    assert.equal(result.exit, 0, JSON.stringify(result.output));
  };

  await step(submit);
  await step(integrate);

  return r;
};

const integrateTaskTwo = async (r: Repo) => {
  const made = await r.run(["worktree", "create", "T2"]);

  assert.equal(made.output.ok, true, JSON.stringify(made));

  const { path: writerRel } = narrow(made.value, withFields({ path: text }));

  const writer = path.join(r.session, writerRel);

  fs.mkdirSync(path.join(writer, "tests"), { recursive: true });
  fs.writeFileSync(path.join(writer, "src/other.ts"), "other\n");
  fs.writeFileSync(path.join(writer, "tests/other.test.ts"), "other test\n");

  const landed = await r.run(["worktree", "land", "T2"]);

  assert.equal(landed.exit, 0, JSON.stringify(landed.output));
};

const cleanupFile = (r: Repo, data: JsonObject) => {
  const file = path.join(r.session, "cleanup.json");

  fs.writeFileSync(file, JSON.stringify(data));

  return file;
};

const commit = async (
  r: Repo,
  data: JsonObject,
  hook?: Parameters<Repo["run"]>[1],
  reason: string[] = ["--reason", "remove step tests"]
) =>
  await r.run(
    ["worktree", "commit", ...reason, "--test-cleanup", cleanupFile(r, data)],
    hook
  );

const cleanups = (r: Repo) =>
  foldLedger(r.session).records.filter(
    (row) => row.data.phase === "test-cleanup"
  );

const removal = { removed: ["SC1"], deleted: 2, merged: 1 };

test("test cleanup commit records removed criteria and counts once", async () => {
  const r = await integrated();

  try {
    const before = r.git(["rev-parse", "HEAD"], r.integration);

    fs.rmSync(path.join(r.integration, target));

    const done = await commit(r, removal);

    assert.equal(done.output.ok, true, JSON.stringify(done));

    const head = r.git(["rev-parse", "HEAD"], r.integration);

    assert.notEqual(head, before);
    assert.match(
      r.git(["log", "-1", "--format=%B"], r.integration),
      /Dispatch-Test-Cleanup-Data: /u
    );

    const [record] = cleanups(r);

    const first = defined(record, "cleanup record");

    assert.equal(cleanups(r).length, 1);
    assert.deepEqual(
      {
        from: first.data["from"],
        fromTree: first.data["fromTree"],
        to: first.data["to"],
        removed: first.data["removed"],
        deleted: first.data["deleted"],
        merged: first.data["merged"],
        trees: first.data["trees"],
        reason: first.data["reason"],
      },
      {
        from: before,
        fromTree: r.git(["rev-parse", `${before}^{tree}`], r.integration),
        to: head,
        ...removal,
        trees: {
          SC1: r.git(["rev-parse", `${before}^{tree}`], r.integration),
        },
        reason: "remove step tests",
      }
    );

    fs.writeFileSync(path.join(r.integration, "src/file.ts"), "again\n");

    const repeated = await commit(r, removal);

    assert.equal(repeated.output.reason, "test-cleanup-recorded");
    assert.equal(cleanups(r).length, 1);
  } finally {
    r.cleanup();
  }
});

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

const zeroCounts = { removed: [], deleted: 0, merged: 0 };

const hasCheckpoint = async (r: Repo) =>
  await hasCleanupCheckpoint(
    foldLedger(r.session),
    r.deps,
    r.integration,
    r.git(["rev-parse", "HEAD"], r.integration)
  );

test("zero-count test cleanup on a dirty tree commits the rewrite and records an empty cleanup", async () => {
  const r = await integrated();

  try {
    const before = r.git(["rev-parse", "HEAD"], r.integration);

    fs.writeFileSync(path.join(r.integration, target), "rewritten\n");
    assert.equal(await hasCheckpoint(r), false);

    const done = await commit(r, zeroCounts);

    assert.equal(done.output.ok, true, JSON.stringify(done));

    const head = r.git(["rev-parse", "HEAD"], r.integration);
    const beforeTree = r.git(["rev-parse", `${before}^{tree}`], r.integration);

    assert.notEqual(head, before);
    assert.match(
      r.git(["log", "-1", "--format=%B"], r.integration),
      /Dispatch-Test-Cleanup-Data: /u
    );
    assert.deepEqual(
      cleanups(r).map((row) => row.data),
      [
        {
          phase: "test-cleanup",
          from: before,
          fromTree: beforeTree,
          to: head,
          ...zeroCounts,
          trees: {},
          reason: "remove step tests",
        },
      ]
    );
    assert.equal(await hasCheckpoint(r), true);

    const repeated = await commit(r, zeroCounts);

    assert.equal(repeated.output.reason, "test-cleanup-recorded");
  } finally {
    r.cleanup();
  }
});

test("test cleanup on a clean tree refuses non-zero counts without a trailer and records zero counts without a commit", async () => {
  const r = await integrated();

  try {
    const head = r.git(["rev-parse", "HEAD"], r.integration);
    const tree = r.git(["rev-parse", `${head}^{tree}`], r.integration);
    const refused = await commit(r, removal);

    assert.equal(refused.output.reason, "no-changes");
    assert.equal(r.git(["rev-parse", "HEAD"], r.integration), head);
    assert.equal(cleanups(r).length, 0);
    assert.equal(await hasCheckpoint(r), false);

    const done = await commit(r, zeroCounts);

    assert.equal(done.output.ok, true, JSON.stringify(done));
    assert.equal(r.git(["rev-parse", "HEAD"], r.integration), head);
    assert.deepEqual(
      cleanups(r).map((row) => row.data),
      [
        {
          phase: "test-cleanup",
          from: head,
          fromTree: tree,
          to: head,
          ...zeroCounts,
          trees: {},
          reason: "remove step tests",
        },
      ]
    );
    assert.equal(await hasCheckpoint(r), true);
  } finally {
    r.cleanup();
  }
});

test("an interrupted zero-count test cleanup commit records on retry without a second commit", async () => {
  const r = await integrated();

  try {
    const before = r.git(["rev-parse", "HEAD"], r.integration);

    fs.writeFileSync(path.join(r.integration, target), "rewritten\n");

    const crashed = await commit(r, zeroCounts, (point) => {
      if (point === "commit:after-commit") {
        throw new Error("crash");
      }
    });

    assert.equal(crashed.exit, 2);
    assert.equal(cleanups(r).length, 0);

    const head = r.git(["rev-parse", "HEAD"], r.integration);

    assert.notEqual(head, before);

    const retried = await commit(r, zeroCounts);

    assert.equal(retried.output.ok, true, JSON.stringify(retried));
    assert.equal(r.git(["rev-parse", "HEAD"], r.integration), head);
    assert.equal(
      defined(cleanups(r)[0], "cleanup record").data["from"],
      before
    );
    assert.equal(await hasCheckpoint(r), true);
  } finally {
    r.cleanup();
  }
});

test("an interrupted test cleanup commit with split trailers records on retry without a second commit", async () => {
  const criterion = `SC${"1".repeat(320)}`;

  const data = { ...removal, removed: [criterion] };

  const r = await integrated(true, source.replaceAll("SC1", criterion));

  try {
    const before = r.git(["rev-parse", "HEAD"], r.integration);

    fs.rmSync(path.join(r.integration, target));

    const crashed = await commit(r, data, (point) => {
      if (point === "commit:after-commit") {
        throw new Error("crash");
      }
    });

    assert.equal(crashed.exit, 2);
    assert.equal(cleanups(r).length, 0);

    const head = r.git(["rev-parse", "HEAD"], r.integration);

    assert.notEqual(head, before);

    const lines = r
      .git(["log", "-1", "--format=%B"], r.integration)
      .split(/\r?\n/u);

    assert.ok(lines.every((line) => line.length <= 100));
    assert.ok(
      lines.filter((line) => line.startsWith("Dispatch-Test-Cleanup-Data: "))
        .length > 1
    );

    const mismatched = await commit(r, { ...data, deleted: 9 });

    assert.equal(mismatched.output.ok, false);

    const retried = await commit(r, data);

    assert.equal(retried.output.ok, true, JSON.stringify(retried));
    assert.equal(r.git(["rev-parse", "HEAD"], r.integration), head);
    assert.equal(cleanups(r).length, 1);
    assert.equal(
      defined(cleanups(r)[0], "cleanup record").data["from"],
      before
    );
  } finally {
    r.cleanup();
  }
});

const noReason: string[] = [];

const crashAfterCommit: Parameters<Repo["run"]>[1] = (point) => {
  if (point === "commit:after-commit") {
    throw new Error("crash");
  }
};

const subject = (r: Repo) => r.git(["log", "-1", "--format=%s"], r.integration);

test("test cleanup commit without --reason records the reason synthesized from its payload", async () => {
  const r = await integrated();

  try {
    const expected = "test cleanup: deleted 2, merged 1, removed SC1";

    fs.rmSync(path.join(r.integration, target));

    const done = await commit(r, removal, undefined, noReason);

    assert.equal(done.output.ok, true, JSON.stringify(done));
    assert.equal(
      narrow(done.value, withFields({ reason: text })).reason,
      expected
    );
    assert.equal(subject(r), fixHeader(expected));
    assert.equal(
      defined(cleanups(r)[0], "cleanup record").data["reason"],
      expected
    );
  } finally {
    r.cleanup();
  }
});

test("zero-count test cleanup checkpoint without --reason records the synthesized reason and adds no commit", async () => {
  const r = await integrated();

  try {
    const head = r.git(["rev-parse", "HEAD"], r.integration);

    const done = await commit(r, zeroCounts, undefined, noReason);

    assert.equal(done.output.ok, true, JSON.stringify(done));
    assert.equal(r.git(["rev-parse", "HEAD"], r.integration), head);
    assert.equal(
      defined(cleanups(r)[0], "cleanup record").data["reason"],
      "test cleanup: deleted 0, merged 0, removed none"
    );
  } finally {
    r.cleanup();
  }
});

test("an interrupted test cleanup commit without --reason records the synthesized reason on retry without a second commit", async () => {
  const r = await integrated();

  try {
    fs.rmSync(path.join(r.integration, target));

    const crashed = await commit(r, removal, crashAfterCommit, noReason);

    assert.equal(crashed.exit, 2);
    assert.equal(cleanups(r).length, 0);

    const head = r.git(["rev-parse", "HEAD"], r.integration);

    const retried = await commit(r, removal, undefined, noReason);

    assert.equal(retried.output.ok, true, JSON.stringify(retried));
    assert.equal(r.git(["rev-parse", "HEAD"], r.integration), head);
    assert.equal(
      defined(cleanups(r)[0], "cleanup record").data["reason"],
      "test cleanup: deleted 2, merged 1, removed SC1"
    );
  } finally {
    r.cleanup();
  }
});

test("an explicit-reason test cleanup commit that crashed records the header form of its reason on a retry without --reason", async () => {
  const r = await integrated();

  try {
    fs.rmSync(path.join(r.integration, target));

    const crashed = await commit(r, removal, crashAfterCommit, [
      "--reason",
      `remove  step tests ${"x".repeat(100)}`,
    ]);

    assert.equal(crashed.exit, 2);

    const head = r.git(["rev-parse", "HEAD"], r.integration);

    const retried = await commit(r, removal, undefined, noReason);

    assert.equal(retried.output.ok, true, JSON.stringify(retried));
    assert.equal(r.git(["rev-parse", "HEAD"], r.integration), head);
    assert.equal(
      defined(cleanups(r)[0], "cleanup record").data["reason"],
      `remove step tests ${"x".repeat(67)}`
    );
  } finally {
    r.cleanup();
  }
});

test("a test cleanup retry recovers when it lists the removed criteria in another order", async () => {
  const r = await integrated(false, twoCriteriaSource);

  try {
    await integrateTaskTwo(r);

    const checked = await r.run(["check", "run"]);

    assert.equal(checked.output.ok, true, JSON.stringify(checked));
    fs.rmSync(path.join(r.integration, target));
    fs.rmSync(path.join(r.integration, "tests/other.test.ts"));

    const crashed = await commit(
      r,
      { ...removal, removed: ["SC2", "SC1"] },
      crashAfterCommit,
      noReason
    );

    assert.equal(crashed.exit, 2);

    const head = r.git(["rev-parse", "HEAD"], r.integration);

    const retried = await commit(
      r,
      { ...removal, removed: ["SC1", "SC2"] },
      undefined,
      noReason
    );

    assert.equal(retried.output.ok, true, JSON.stringify(retried));
    assert.equal(r.git(["rev-parse", "HEAD"], r.integration), head);
    assert.equal(cleanups(r).length, 1);
    assert.deepEqual(
      defined(cleanups(r)[0], "cleanup record").data["removed"],
      ["SC1", "SC2"]
    );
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

// SECTION: Test cleanup classification
// `brief test-cleanup` classifies the integration diff itself: a doc-only diff appends the skip checkpoint, any other diff renders the brief.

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
  test("brief test-cleanup renders the brief for a code diff and lists the paths that need cleanup", async () => {
    const r = await openedWith("src/file.ts", "docs/notes.md");

    try {
      const done = await classify(r);

      assert.equal(done.exit, 0, JSON.stringify(done));

      const value = narrow(defined(done.value), isClassified);

      assert.equal(value.skipped, false);
      assert.deepEqual(value.paths, ["docs/notes.md", "src/file.ts"]);
      assert.deepEqual(value.required, ["src/file.ts"]);
      assert.ok(fs.existsSync(defined(value.briefPath)));
      assert.equal(skipNotes(r).length, 0);
      assert.match(done.output.summary, /1 path\(s\) need cleanup/u);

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

  test("brief test-cleanup gives no warning for a branch-name base or another spelling of the checkout path, and warns for each that does not resolve", async () => {
    const r = await openedWith("src/file.ts");

    try {
      const done = await classify(
        r,
        "main",
        `${r.integration}${path.sep}..${path.sep}${path.basename(r.integration)}`
      );

      assert.equal(done.exit, 0, JSON.stringify(done));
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
  "- [SC1] File works",
  "  - Changes: src/file.ts, tests/a.test.ts, tests/b.test.ts",
  "  - Tests: tests/a.test.ts, tests/b.test.ts",
  '  - Check: `node -e "process.exit(0)"`',
  "  - Evidence: check",
  "- [SC2] Legacy works",
  "  - Changes: tests/legacy.test.ts",
  "  - Tests: tests/legacy.test.ts",
  '  - Check: `node -e "process.exit(0)"`',
  "  - Evidence: check",
  "- [SC3] Other works",
  "  - Changes: src/other.ts",
  '  - Check: `node -e "process.exit(0)"`',
  "  - Evidence: check",
  "",
  "## Verification Plan",
  "### Automated Tests",
  "- `node -e \"process.stdout.write('contract')\"`",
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

test("lane-mode test cleanup commit refuses a single object and a partial report set, and a moved HEAD replans from the first lane", async () => {
  const r = await integratedLarge();

  try {
    const first = await nextLane(r);

    writeLaneReport(first.reportPath, { removed: [], deleted: 1, merged: 0 });

    const single = await commit(r, removal);

    assert.equal(single.output.reason, "invalid-input");
    assert.match(single.output.summary, /brief test-cleanup/u);

    const partial = await r.run([
      "worktree",
      "commit",
      "--test-cleanup-json",
      JSON.stringify([`.state/cleanup/L1-${first.attempt}.report.md`]),
    ]);

    assert.equal(partial.output.reason, "invalid-input");
    assert.match(partial.output.summary, /brief test-cleanup/u);
    assert.equal(cleanups(r).length, 0);

    // A landing moves HEAD past the plan, so the lane state is a fault the next brief discards.
    fs.writeFileSync(path.join(r.integration, "src/file.ts"), "moved\n");

    const fix = await r.run(["worktree", "commit", "--reason", "move head"]);

    assert.equal(fix.output.ok, true, JSON.stringify(fix));

    const replanned = await nextLane(r);

    assert.deepEqual([replanned.id, replanned.attempt], ["L1", 1]);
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

test("worktree abort keeps the lane state because the opening continues, and worktree close deletes it", async () => {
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

    const closed = await r.run(["worktree", "close", "--reason", "done"]);

    assert.equal(closed.output.ok, true, JSON.stringify(closed));
    assert.ok(!fs.existsSync(laneFolder(r)));
  } finally {
    r.cleanup();
  }
});
