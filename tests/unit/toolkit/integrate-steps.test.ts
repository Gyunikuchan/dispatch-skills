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
import { FILE_PLAN } from "../../helpers/artifacts.ts";
import { listOf, narrow, text, withFields } from "../../helpers/guards.ts";
import { recordEdit } from "../../helpers/ledger-setup.ts";
import { crashAt } from "../../helpers/session-call.ts";
import { taskStep } from "../../helpers/task-step.ts";
import { checkRepo, rowsOf } from "./helpers/check-fixture.ts";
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
  if (rowsOf(r, "writer").length === 0) {
    const baseline = await r.run(["check", "run"]);

    assert.equal(baseline.exit, 0, JSON.stringify(baseline.output));
  }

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

// A conflict that this step leaves is the state that an older version left for `worktree continue` and `worktree abort`.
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

// Two tasks that make the same edit, with the first one landed.
const sameEdit = async () => {
  const r = await checkRepo(twoTasks);

  skipLowApproval(r);
  await r.level();
  await candidate(r);
  await candidate(r, "T2");
  const landed = await integrateStep(r, "T1");

  assert.equal(landed.exit, 0);

  return r;
};

// A conflict of T1 with every path resolved to `resolution` and staged.
const stoppedPick = async (resolution: string) => {
  const r = await checkRepo(twoTasks);

  skipLowApproval(r);
  await r.level();
  await candidate(r);

  const file = path.join(r.integration, "src/file.ts");

  fs.writeFileSync(file, "integration\n");
  await r.run(["worktree", "commit", "--reason", "prepare conflict"]);
  const conflict = await integrateStep(r, "T1");

  assert.equal(conflict.output.reason, "conflict");

  fs.writeFileSync(file, resolution);
  await r.gitOut(["add", "src/file.ts"], r.integration);

  return r;
};

describe("integrate steps on the Git model", () => {
  it("recovers continue after a resolved conflict commit", async () => {
    const r = await checkRepo(twoTasks);

    skipLowApproval(r);
    await r.level();
    await candidate(r);
    await candidate(r, "T2", "second\n");

    fs.writeFileSync(path.join(r.integration, "src/file.ts"), "integration\n");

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
    assert.match(unresolved.output.summary, /stage each path.*src\/file\.ts/u);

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
      crashAt("continue:after-commit")
    );

    assert.equal(crashed.exit, 2);

    const head = await r.gitOut(["rev-parse", "HEAD"], r.integration);

    const recovered = await r.run(["worktree", "continue", "T1"]);

    assert.equal(recovered.exit, 0);
    assert.equal(await r.gitOut(["rev-parse", "HEAD"], r.integration), head);
    assert.equal(rows(r, "done").length, 1);
    assert.equal(rows(r, "abandoned").length, 0);
  });

  it("aborts conflicts and pending candidates while preserving their commits", async () => {
    const r = await checkRepo(twoTasks);

    skipLowApproval(r);
    await r.level();

    const hash = await candidate(r);
    const other = await candidate(r, "T2", "second\n");

    fs.writeFileSync(path.join(r.integration, "src/file.ts"), "integration\n");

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

    await recordEdit(r, {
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
  });

  it("records a new conflict when a relaunched task conflicts on the same paths", async () => {
    const r = await checkRepo();

    skipLowApproval(r);
    await r.level();

    // The relaunched writer starts from the integration HEAD, so each later integration commit makes its candidate conflict.
    for (const attempt of [1, 2]) {
      await candidate(r, "T1", `writer ${attempt}\n`);
      r.commitInIntegration("src/file.ts", `integration ${attempt}\n`);

      const conflicted = await integrateStep(r, "T1");

      assert.equal(conflicted.output.reason, "conflict");
      assert.equal(rows(r, "conflict").length, attempt);

      if (attempt === 1) {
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
  });

  it("records the paths that still conflict when a rerun follows a partial resolution", async () => {
    const r = await checkRepo(
      FILE_PLAN.replace(
        "#### [MODIFY] src/file.ts\n- Purpose: implements behavior.\n",
        "#### [MODIFY] src/file.ts\n- Purpose: implements behavior.\n\n#### [MODIFY] src/other.ts\n- Purpose: implements behavior.\n"
      ),
      { "src/other.ts": "initial\n" }
    );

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

    // The second rerun meets the conflict that the first one recorded.
    for (const _ of [1, 2]) {
      const rerun = await integrateStep(r, "T1");

      assert.equal(rerun.output.reason, "conflict");
    }

    assert.deepEqual(
      rowsOf(r, "integrate").flatMap(({ data }) =>
        data.phase === "conflict" ? [data.paths] : []
      ),
      [["src/file.ts", "src/other.ts"], ["src/other.ts"]]
    );
  });

  it("records already applied candidates when abort follows a pick crash", async () => {
    const r = await checkRepo();

    skipLowApproval(r);
    await r.level();
    await candidate(r);

    await integrateStep(r, "T1", { hook: crashAt("integrate:after-pick") });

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
  });

  it("refuses a change that is staged and then reverted, before the integrate step, check run or commit records anything", async () => {
    const r = await checkRepo();

    skipLowApproval(r);
    await r.level();
    await candidate(r);
    const beforeEvidence = rowsOf(r, "evidence").length;

    const file = path.join(r.integration, "src/file.ts");
    const original = fs.readFileSync(file);

    fs.writeFileSync(file, "staged\n");
    await r.gitOut(["add", "-A"], r.integration);
    fs.writeFileSync(file, original);

    const picked = await integrateStep(r, "T1");

    assert.equal(picked.output.reason, "integration-dirty");
    assert.match(picked.output.summary, /rerun worktree land T1/u);
    assert.equal(rows(r, "started").length, 0);

    const checked = await r.run(["check", "run"]);

    assert.equal(checked.output.reason, "integration-dirty");
    assert.equal(rowsOf(r, "evidence").length, beforeEvidence);

    const committed = await r.run(["worktree", "commit", "--reason", "fix"]);

    assert.equal(committed.output.reason, "no-changes");
    assert.match(committed.output.summary, /staged changes; run git reset in/u);
  });

  it("lands a task whose edit the integration already holds", async () => {
    const r = await sameEdit();
    const landed = await integrateStep(r, "T2");

    assert.equal(landed.exit, 0, JSON.stringify(landed.output));
    assert.equal(rows(r, "done").length, 2);
    assert.equal(rows(r, "conflict").length, 0);
  });

  it("continues a conflict that was resolved to the integration side", async () => {
    const r = await stoppedPick("integration\n");
    const continued = await r.run(["worktree", "continue", "T1"]);

    assert.equal(continued.exit, 0, JSON.stringify(continued.output));
    assert.equal(rows(r, "done").length, 1);
  });

  it("finishes a fully staged pick on a rerun of land", async () => {
    const r = await stoppedPick("resolved\n");
    const landed = await integrateStep(r, "T1");

    assert.equal(landed.exit, 0, JSON.stringify(landed.output));
    assert.equal(rows(r, "done").length, 1);
    assert.equal(rows(r, "conflict").length, 1);
  });

  it("recovers an empty pick that committed before its record", async () => {
    const r = await sameEdit();

    const crashed = await integrateStep(r, "T2", {
      hook: crashAt("integrate:after-pick"),
    });

    assert.equal(crashed.exit, 2);

    const head = await r.gitOut(["rev-parse", "HEAD"], r.integration);
    const recovered = await integrateStep(r, "T2");

    assert.equal(recovered.exit, 0, JSON.stringify(recovered.output));
    assert.equal(await r.gitOut(["rev-parse", "HEAD"], r.integration), head);
    assert.equal(rows(r, "done").length, 2);
  });

  it("opens the integration on the branch that a failed worktree add left", async () => {
    const noChecks = FILE_PLAN.replace(
      "(REQ-1 · check)",
      "(REQ-1 · review)\n  - Review: artifact: src/file.ts; scenario: read the change; pass: it behaves as described"
    ).replace(
      '- `node -e "process.exit(0)"`\n- `node -e "process.stdout.write(\'contract\')"`',
      "- None: review-only fixture."
    );

    const r = await checkRepo(noChecks);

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
  });

  it("recovers fix records only from matching fix trailers", async () => {
    const r = await checkRepo();
    const baseline = await r.run(["check", "run"]);

    assert.equal(baseline.exit, 0);
    await r.run(["worktree", "create", "T1"]);

    const empty = await r.run(["worktree", "commit", "--reason", "fix"]);

    assert.equal(empty.output.reason, "no-changes");

    fs.writeFileSync(path.join(r.integration, "src/file.ts"), "fixed\n");

    const crashed = await r.run(
      ["worktree", "commit", "--reason", "fix"],
      crashAt("commit:after-commit")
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
  });
});
