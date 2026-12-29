import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { planOf } from "../../helpers/artifacts.ts";
import {
  defined,
  listOf,
  narrow,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { checkRepo } from "./helpers/check-fixture.ts";
import type { CheckRepo } from "./helpers/check-fixture.ts";
import {
  doneRows,
  summaryOf,
  landValue,
  exited,
  write,
  independentTasks,
  twoTasks,
  ledgerEvidence,
} from "./helpers/land-fixture.ts";
import { skipLowApproval } from "./helpers/session.ts";

const writeTo = async (
  r: CheckRepo,
  task: string,
  file: string,
  content: string
) => {
  const made = await r.run(["worktree", "create", task]);

  assert.equal(made.exit, 0, JSON.stringify(made));

  const { path: wtPath } = narrow(
    defined(made.value),
    withFields({ path: text })
  );

  fs.mkdirSync(path.dirname(path.join(r.session, wtPath, file)), {
    recursive: true,
  });
  fs.writeFileSync(path.join(r.session, wtPath, file), content);
};

const checksOf = (value: unknown) =>
  narrow(defined(value), landValue).check?.checks;

const undeclaredOf = (value: unknown) =>
  narrow(
    defined(value),
    withFields({
      tasks: listOf(withFields({ task: text, undeclaredTests: listOf(text) })),
    })
  ).tasks.map((row) => [row.task, row.undeclaredTests]);

const PLAN_COMMANDS = [
  'node -e "process.exit(0)"',
  "node -e \"process.stdout.write('contract')\"",
];

describe("worktree land across tasks", () => {
  it("lands comma-separated tasks in order with one check run of the plan commands after the last", async () => {
    const r = await checkRepo(independentTasks);

    skipLowApproval(r);
    await r.level();
    const baseline = await r.run(["check", "run"]);

    assert.equal(baseline.exit, 0);
    const before = ledgerEvidence(r).length;
    await writeTo(r, "T1", "src/file.ts", "one\n");
    await writeTo(r, "T2", "src/other.ts", "two\n");

    const both = await r.run(["worktree", "land", "T1,T2"]);

    assert.equal(both.exit, 0, JSON.stringify(both));
    assert.equal(both.output.ok, true);

    const value = narrow(defined(both.value), landValue);

    assert.deepEqual(
      value.tasks.map((row) => [row.task, row.launch, row.steps]),
      [
        ["T1", 1, { submit: "done", integrate: "done" }],
        ["T2", 1, { submit: "done", integrate: "done" }],
      ]
    );
    assert.deepEqual(checksOf(both.value), PLAN_COMMANDS.length);
    assert.equal(summaryOf(both).check?.checks, 2);
    assert.deepEqual(
      summaryOf(both).tasks.map((row) => row.task),
      ["T1", "T2"]
    );
    assert.equal(
      defined(value.tasks[1]).commit,
      await r.gitOut(["rev-parse", "HEAD"], r.integration)
    );
    assert.deepEqual(
      doneRows(r).map((row) => row.data.task),
      ["T1", "T2"]
    );
    assert.deepEqual(
      ledgerEvidence(r)
        .slice(before)
        .map((row) => row.data.command),
      PLAN_COMMANDS
    );
  });

  it("lists the undeclared tests of each task, on a first run and on a rerun", async () => {
    const r = await checkRepo(
      independentTasks.replace(
        "### Checks & Seams\n",
        "### Checks & Seams\n- Test paths: checks\n"
      )
    );

    skipLowApproval(r);
    await r.level();
    assert.equal(await exited(r, ["check", "run"]), 0);
    await writeTo(r, "T1", "checks/added.check.ts", "one\n");
    await writeTo(r, "T2", "src/other.ts", "two\n");

    for (let run = 0; run < 2; run += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- the second run reruns the first.
      const reply = await r.run(["worktree", "land", "T1,T2"]);

      assert.equal(reply.exit, 0, JSON.stringify(reply));
      assert.deepEqual(undeclaredOf(reply.value), [
        ["T1", ["checks/added.check.ts"]],
        ["T2", []],
      ]);
    }
  });

  it("lands a test that another task lists when prerequisites order the two, even through a third task", async () => {
    const r = await checkRepo(
      planOf([
        {
          id: "T1",
          title: "First",
          criteria: ["SC1"],
          files: ["[NEW] tests/first.test.ts"],
        },
        {
          id: "T2",
          title: "Second",
          prerequisites: "T1",
          criteria: ["SC2"],
          files: ["[NEW] src/second.ts"],
        },
        {
          id: "T3",
          title: "Third",
          prerequisites: "T2",
          criteria: ["SC3"],
          files: ["[NEW] tests/third.test.ts"],
        },
      ])
    );

    skipLowApproval(r);
    await r.level();
    assert.equal(await exited(r, ["check", "run"]), 0);

    const landWith = async (task: string, file: string) => {
      await writeTo(r, task, file, `${task}\n`);

      const reply = await r.run(["worktree", "land", task, "--no-check"]);

      assert.equal(reply.exit, 0, JSON.stringify(reply));

      return undeclaredOf(reply.value);
    };

    assert.deepEqual(await landWith("T1", "tests/third.test.ts"), [
      ["T1", ["tests/third.test.ts"]],
    ]);
    await landWith("T2", "src/second.ts");
    assert.deepEqual(await landWith("T3", "tests/first.test.ts"), [
      ["T3", ["tests/first.test.ts"]],
    ]);
  });

  it("keeps earlier tasks landed when a later task conflicts and resumes on rerun", async () => {
    const r = await checkRepo(twoTasks);

    skipLowApproval(r);
    await r.level();
    const baseline = await r.run(["check", "run"]);

    assert.equal(baseline.exit, 0);
    const before = ledgerEvidence(r).length;
    await write(r, "T1", "one\n");
    await write(r, "T2", "two\n");

    const first = await r.run(["worktree", "land", "T1,T2"]);

    assert.equal(first.exit, 0, JSON.stringify(first));
    assert.equal(first.output.ok, false);
    assert.equal(first.output.reason, "conflict");
    assert.equal(first.output.step, "integrate");
    assert.equal(narrow(first.value, withFields({ task: text })).task, "T2");
    assert.deepEqual(
      doneRows(r).map((row) => row.data.task),
      ["T1"]
    );
    assert.equal(ledgerEvidence(r).length, before);

    fs.writeFileSync(path.join(r.integration, "src/file.ts"), "resolved\n");
    await r.gitOut(["add", "src/file.ts"], r.integration);
    assert.equal(await exited(r, ["worktree", "continue", "T2"]), 0);

    const resumed = await r.run(["worktree", "land", "T1,T2"]);

    assert.equal(resumed.exit, 0, JSON.stringify(resumed));
    assert.deepEqual(
      narrow(defined(resumed.value), landValue).tasks.map((row) => row.steps),
      [
        { submit: "skipped", integrate: "skipped" },
        { submit: "skipped", integrate: "skipped" },
      ]
    );
    assert.deepEqual(checksOf(resumed.value), PLAN_COMMANDS.length);
  });
});
