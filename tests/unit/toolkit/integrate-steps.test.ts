import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import type { CliDeps } from "../../../skills/dispatch/scripts/toolkit/handler.ts";
import { integrate } from "../../../skills/dispatch/scripts/toolkit/integrate.ts";
import {
  currentHashes,
  foldLedger,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { binding } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { submit } from "../../../skills/dispatch/scripts/toolkit/writers.ts";
import {
  defined,
  listOf,
  narrow,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { taskStep } from "../../helpers/task-step.ts";
import { checkRepo, planSource, rowsOf } from "./helpers/check-fixture.ts";
import type { CheckRepo } from "./helpers/check-fixture.ts";
import { twoTasks } from "./helpers/land-fixture.ts";
import { skipLowApproval } from "./helpers/session.ts";

const rows = (r: CheckRepo, phase: string) =>
  foldLedger(r.session).records.filter(
    (record) => record.kind === "integrate" && record.data.phase === phase
  );

const candidate = async (
  r: CheckRepo,
  task = "T1",
  content = "writer\n",
  files = ["src/file.ts"]
) => {
  const made = await r.run(["worktree", "create", task]);

  assert.equal(made.exit, 0);

  const { path: wtPath } = narrow(made.value, withFields({ path: text }));

  for (const file of files) {
    fs.writeFileSync(path.join(r.session, wtPath, file), content);
  }

  // Only the submit step of `worktree land` runs, so each case drives the integrate step itself.
  const submitted = await r.run(["worktree", "land", task], undefined, {
    handler: taskStep(submit),
  });

  assert.equal(submitted.exit, 0, JSON.stringify(submitted.output));

  return narrow(submitted.value, withFields({ candidate: text })).candidate;
};

// Runs only the integrate step of `worktree land`, the same function the retired integrate action ran, so a conflict it leaves is the state an older version left for continue and abort.
const integrateStep = async (
  r: CheckRepo,
  task: string,
  { hook, ackStale }: { hook?: CliDeps["hook"]; ackStale?: string } = {}
) =>
  await r.run(
    [
      "worktree",
      "land",
      task,
      ...(ackStale === undefined ? [] : ["--ack-stale", ackStale]),
    ],
    hook,
    { handler: taskStep(integrate) }
  );

const helperPlan = planSource.replace(
  "### Checks & Seams\n",
  "### Checks & Seams\n- Test paths: tests/old.test.ts, scripts/old-helper.mjs\n"
);

const helperFiles = {
  "tests/old.test.ts": "old\n",
  "tests/deep/other.spec.ts": "other\n",
  "scripts/old-helper.mjs": "helper\n",
  "src/keep.ts": "keep\n",
};

const originals = new Map(Object.entries(helperFiles));

const crash = (point: string) => (at: string) => {
  if (at === point) {
    throw new Error("simulated crash");
  }
};

describe("integrate steps on the Git model", () => {
  it("recovers continue after a resolved conflict commit", async () => {
    const r = await checkRepo(twoTasks);

    try {
      skipLowApproval(r);
      await r.level();
      await candidate(r);
      await candidate(r, "T2", "second\n");

      fs.writeFileSync(
        path.join(r.integration, "src/file.ts"),
        "integration\n"
      );

      const prepared = await r.run([
        "worktree",
        "commit",
        "--reason",
        "prepare conflict",
      ]);

      assert.equal(prepared.exit, 0);

      const conflict = await integrateStep(r, "T1");

      assert.equal(conflict.exit, 0);
      assert.equal(conflict.output.reason, "conflict");
      assert.deepEqual(
        narrow(conflict.value, withFields({ paths: listOf(text) })).paths,
        ["src/file.ts"]
      );

      const repeated = await integrateStep(r, "T1");

      assert.equal(repeated.output.reason, "conflict");

      const unresolved = await r.run(["worktree", "continue", "T1"]);

      assert.equal(unresolved.output.reason, "unresolved-conflict");

      fs.writeFileSync(path.join(r.integration, "src/file.ts"), "resolved\n");

      await r.gitOut(["add", "src/file.ts"], r.integration);

      const before = await r.gitOut(["write-tree"], r.integration);

      const beforeHead = await r.gitOut(["rev-parse", "HEAD"], r.integration);

      const ledger = foldLedger(r.session);

      const continueWrong = await r.run(["worktree", "continue", "T2"]);

      assert.equal(continueWrong.output.reason, "wrong-task");

      const abortWrong = await r.run([
        "worktree",
        "abort",
        "T2",
        "--reason",
        "wrong",
      ]);

      assert.equal(abortWrong.output.reason, "wrong-task");
      assert.equal(await r.gitOut(["write-tree"], r.integration), before);
      assert.deepEqual(foldLedger(r.session), ledger);
      assert.equal(
        await r.gitOut(["rev-parse", "HEAD"], r.integration),
        beforeHead
      );

      const crashed = await r.run(
        ["worktree", "continue", "T1"],
        crash("continue:after-commit")
      );

      assert.equal(crashed.exit, 2);

      const head = await r.gitOut(["rev-parse", "HEAD"], r.integration);

      const recovered = await r.run(["worktree", "continue", "T1"]);

      assert.equal(recovered.exit, 0);
      assert.equal(await r.gitOut(["rev-parse", "HEAD"], r.integration), head);
      assert.equal(rows(r, "done").length, 1);
      assert.equal(rows(r, "abandoned").length, 0);
    } finally {
      r.cleanup();
    }
  });

  it("acknowledges staleness and rejects a dirty integration tree", async () => {
    const r = await checkRepo();

    try {
      skipLowApproval(r);
      await r.level();
      await candidate(r);

      const bind = binding(foldLedger(r.session));

      const hashes = currentHashes(r.root, bind);

      await r.edit({
        artifact: "plan",
        before: hashes.plan,
        after: hashes.plan,
        class: "non-intent",
        affects: ["T1"],
        rationale: "changed context",
        diffRef: "none",
      });

      const stale = await integrateStep(r, "T1");

      assert.equal(stale.output.reason, "stale-candidate");

      fs.writeFileSync(path.join(r.integration, "extra"), "dirty");

      const dirty = await integrateStep(r, "T1", { ackStale: "reviewed" });

      assert.equal(dirty.output.reason, "integration-dirty");

      fs.rmSync(path.join(r.integration, "extra"));

      const integrated = await integrateStep(r, "T1", { ackStale: "reviewed" });

      assert.equal(integrated.exit, 0, JSON.stringify(integrated.output));

      const ruling = defined(
        foldLedger(r.session).records.find(
          (record) => record.kind === "ruling"
        ),
        "ruling record"
      );

      assert.equal(ruling.data.rationale, "reviewed");
    } finally {
      r.cleanup();
    }
  });

  it("aborts conflicts and pending candidates while preserving their commits", async () => {
    const r = await checkRepo(twoTasks);

    try {
      skipLowApproval(r);
      await r.level();

      const hash = await candidate(r);
      const other = await candidate(r, "T2", "second\n");

      fs.writeFileSync(
        path.join(r.integration, "src/file.ts"),
        "integration\n"
      );

      const prepared = await r.run([
        "worktree",
        "commit",
        "--reason",
        "conflict",
      ]);

      assert.equal(prepared.exit, 0);

      await integrateStep(r, "T1");

      const aborted = await r.run([
        "worktree",
        "abort",
        "T1",
        "--reason",
        "reject",
      ]);

      assert.equal(aborted.exit, 0);

      const hashes = currentHashes(r.root, binding(foldLedger(r.session)));

      await r.edit({
        artifact: "plan",
        before: hashes.plan,
        after: hashes.plan,
        class: "non-intent",
        affects: ["T2"],
        rationale: "changed context",
        diffRef: "none",
      });

      const stale = await integrateStep(r, "T2");

      assert.equal(stale.output.reason, "stale-candidate");

      const abortedOther = await r.run([
        "worktree",
        "abort",
        "T2",
        "--reason",
        "reject",
      ]);

      assert.equal(abortedOther.exit, 0);
      assert.equal(
        await r.gitOut(["rev-parse", "refs/dispatch/test/abandoned/T1-1"]),
        hash
      );
      assert.equal(
        await r.gitOut(["rev-parse", "refs/dispatch/test/abandoned/T2-1"]),
        other
      );

      const repeated = await r.run([
        "worktree",
        "abort",
        "T1",
        "--reason",
        "again",
      ]);

      assert.equal(repeated.output.reason, "no-candidate");

      const made = await r.run(["worktree", "create", "T1"]);

      assert.equal(made.exit, 0);

      const { path: wtPath } = narrow(made.value, withFields({ path: text }));

      assert.equal(
        await r.gitOut(["rev-parse", "HEAD"], path.join(r.session, wtPath)),
        await r.gitOut(["rev-parse", "HEAD"], r.integration)
      );
    } finally {
      r.cleanup();
    }
  });

  it("records a new conflict when a relaunched task conflicts on the same paths", async () => {
    const r = await checkRepo();

    try {
      skipLowApproval(r);
      await r.level();

      // The relaunched writer starts from the integration HEAD, so each later integration commit makes its candidate conflict.
      for (const attempt of [1, 2]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- the second attempt follows the abort of the first
        await candidate(r, "T1", `writer ${attempt}\n`);
        r.commitInIntegration("src/file.ts", `integration ${attempt}\n`);

        // oxlint-disable-next-line eslint/no-await-in-loop -- as above
        const conflicted = await integrateStep(r, "T1");

        assert.equal(conflicted.output.reason, "conflict");
        assert.equal(rows(r, "conflict").length, attempt);

        if (attempt === 1) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- as above
          const aborted = await r.run([
            "worktree",
            "abort",
            "T1",
            "--reason",
            "reject",
          ]);

          assert.equal(aborted.exit, 0);
        }
      }

      const status = await r.run(["status", "show"]);

      const { pendingConflict } = narrow(
        status.value,
        withFields({
          integration: withFields({
            pendingConflict: withFields({ task: text, paths: listOf(text) }),
          }),
        })
      ).integration;

      assert.equal(pendingConflict.task, "T1");
      assert.deepEqual(pendingConflict.paths, ["src/file.ts"]);
    } finally {
      r.cleanup();
    }
  });

  it("records the paths that still conflict when a rerun follows a partial resolution", async () => {
    const r = await checkRepo(
      planSource
        .replace(
          "#### [MODIFY] src/file.ts\n- Purpose: implements behavior.\n",
          "#### [MODIFY] src/file.ts\n- Purpose: implements behavior.\n\n#### [MODIFY] src/other.ts\n- Purpose: implements behavior.\n"
        )
        .replace(
          "  - Changes: src/file.ts\n",
          "  - Changes: src/file.ts, src/other.ts\n"
        ),
      { "src/other.ts": "initial\n" }
    );

    try {
      skipLowApproval(r);
      await r.level();
      await candidate(r, "T1", "writer\n", ["src/file.ts", "src/other.ts"]);

      for (const file of ["src/file.ts", "src/other.ts"]) {
        r.commitInIntegration(file, "integration\n");
      }

      const first = await integrateStep(r, "T1");

      assert.equal(first.output.reason, "conflict");

      fs.writeFileSync(path.join(r.integration, "src/file.ts"), "resolved\n");
      await r.gitOut(["add", "src/file.ts"], r.integration);

      const rerun = await integrateStep(r, "T1");

      assert.equal(rerun.output.reason, "conflict");
      assert.deepEqual(
        rowsOf(r, "integrate").flatMap(({ data }) =>
          data.phase === "conflict" ? [data.paths] : []
        ),
        [["src/file.ts", "src/other.ts"], ["src/other.ts"]]
      );
    } finally {
      r.cleanup();
    }
  });

  it("records already applied candidates when abort follows a pick crash", async () => {
    const r = await checkRepo();

    try {
      skipLowApproval(r);
      await r.level();
      await candidate(r);

      await integrateStep(r, "T1", { hook: crash("integrate:after-pick") });

      const aborted = await r.run([
        "worktree",
        "abort",
        "T1",
        "--reason",
        "recover",
      ]);

      assert.equal(aborted.output.reason, "already-integrated");
      assert.equal(rows(r, "done").length, 1);
      assert.equal(rows(r, "abandoned").length, 0);
    } finally {
      r.cleanup();
    }
  });

  it("opens the integration on the branch that a failed worktree add left", async () => {
    const r = await checkRepo();

    try {
      const branch = "dispatch/test/integration";
      const base = await r.gitOut(["rev-parse", "HEAD"]);

      r.git.fail(
        (args) => args[0] === "worktree" && args.includes("-b"),
        { exit: 128, stderr: "fatal: could not check out" },
        1
      );

      const failed = await r.run(["worktree", "create", "T1"]);

      assert.equal(failed.exit, 2);
      assert.equal(rows(r, "opened").length, 0);

      // Git creates the branch before the checkout and keeps it when the checkout fails.
      await r.gitOut(["branch", branch]);

      const made = await r.run(["worktree", "create", "T1"]);

      assert.equal(made.exit, 0, JSON.stringify(made.output));
      assert.deepEqual(
        rows(r, "opened").map(({ data }) => [
          "branch" in data && data.branch,
          "base" in data && data.base,
        ]),
        [[branch, base]]
      );
    } finally {
      r.cleanup();
    }
  });

  it("recovers fix records only from matching fix trailers", async () => {
    const r = await checkRepo();

    try {
      await r.run(["worktree", "create", "T1"]);

      const empty = await r.run(["worktree", "commit", "--reason", "fix"]);

      assert.equal(empty.output.reason, "no-changes");

      fs.writeFileSync(path.join(r.integration, "src/file.ts"), "fixed\n");

      const crashed = await r.run(
        ["worktree", "commit", "--reason", "fix"],
        crash("commit:after-commit")
      );

      assert.equal(crashed.exit, 2);

      const head = await r.gitOut(["rev-parse", "HEAD"], r.integration);

      const fixed = await r.run(["worktree", "commit", "--reason", "fix"]);

      assert.equal(fixed.exit, 0);
      assert.equal(rows(r, "fix").length, 1);
      assert.equal(await r.gitOut(["rev-parse", "HEAD"], r.integration), head);

      await r.gitOut(
        ["commit", "--allow-empty", "-m", "fix(dispatch): other"],
        r.integration
      );

      const other = await r.run(["worktree", "commit", "--reason", "other"]);

      assert.equal(other.output.reason, "no-changes");
      assert.equal(rows(r, "fix").length, 1);
    } finally {
      r.cleanup();
    }
  });

  it("commits a helper cleanup only for deleted test paths", async () => {
    const r = await checkRepo(helperPlan, helperFiles);

    try {
      await r.run(["worktree", "create", "T1"]);

      const run = async () =>
        await r.run([
          "worktree",
          "commit",
          "--helper-cleanup",
          "--reason",
          "drop stale helpers",
        ]);

      const head = await r.gitOut(["rev-parse", "HEAD"], r.integration);

      const empty = await run();

      assert.equal(empty.output.reason, "no-changes");

      // Each attempt writes and removes paths in the integration checkout, then expects the scope refusal.
      const attempts: [string, Record<string, string>, string[]][] = [
        ["a modified test path", { "tests/old.test.ts": "edited\n" }, []],
        ["an added test path", { "tests/new.test.ts": "new\n" }, []],
        ["a deleted non-test path", {}, ["src/keep.ts"]],
        [
          "a deleted test path beside a deleted non-test path",
          {},
          ["tests/old.test.ts", "src/keep.ts"],
        ],
      ];

      for (const [label, writes, removes] of attempts) {
        for (const [file, body] of Object.entries(writes)) {
          fs.writeFileSync(path.join(r.integration, file), body);
        }

        for (const file of removes) {
          fs.rmSync(path.join(r.integration, file));
        }

        // oxlint-disable-next-line eslint/no-await-in-loop -- each attempt runs against the one integration checkout
        const refused = await run();

        assert.equal(
          refused.output.reason,
          "helper-cleanup-out-of-scope",
          label
        );
        // oxlint-disable-next-line eslint/no-await-in-loop -- each attempt runs against the one integration checkout
        const now = await r.gitOut(["rev-parse", "HEAD"], r.integration);

        assert.equal(now, head, label);
        assert.equal(rows(r, "helper-cleanup").length, 0, label);

        for (const file of [...Object.keys(writes), ...removes]) {
          const kept = originals.get(file);

          if (kept === undefined) {
            fs.rmSync(path.join(r.integration, file));
          } else {
            fs.writeFileSync(path.join(r.integration, file), kept);
          }
        }
      }

      fs.rmSync(path.join(r.integration, "tests/old.test.ts"));
      fs.rmSync(path.join(r.integration, "tests/deep/other.spec.ts"));
      fs.rmSync(path.join(r.integration, "scripts/old-helper.mjs"));

      const done = await run();

      assert.equal(done.exit, 0, JSON.stringify(done.output));

      const commit = await r.gitOut(["rev-parse", "HEAD"], r.integration);

      assert.notEqual(commit, head);
      assert.equal(
        await r.gitOut(["log", "-1", "--format=%s"], r.integration),
        "fix(dispatch): drop stale helpers"
      );
      assert.deepEqual(
        rows(r, "helper-cleanup").map((row) => row.data),
        [{ phase: "helper-cleanup", commit, reason: "drop stale helpers" }]
      );

      // The recorded commit is no fix to recover, although its message is the one of a fix with this reason.
      const repeated = await r.run([
        "worktree",
        "commit",
        "--reason",
        "drop stale helpers",
      ]);

      assert.equal(repeated.output.reason, "no-changes");
      assert.equal(rows(r, "fix").length, 0);
    } finally {
      r.cleanup();
    }
  });
});
