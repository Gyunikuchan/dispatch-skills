import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { defined, narrow, text, withFields } from "../../helpers/guards.ts";
import { checkRepo } from "./helpers/check-fixture.ts";
import type { CheckRepo } from "./helpers/check-fixture.ts";
import {
  summaryOf,
  landValue,
  call,
  exited,
  rows,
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

const commandsOf = (value: Awaited<ReturnType<typeof call>>["value"]) =>
  narrow(defined(value), landValue).check?.checks.map((row) => row.command);

const PLAN_COMMANDS = [
  'node -e "process.exit(0)"',
  "node -e \"process.stdout.write('contract')\"",
];

describe("worktree land across tasks", () => {
  it("lands comma-separated tasks in order with one check run of the plan commands after the last", async () => {
    const r = await checkRepo(independentTasks);

    try {
      skipLowApproval(r);
      await r.level();
      await writeTo(r, "T1", "src/file.ts", "one\n");
      await writeTo(r, "T2", "src/other.ts", "two\n");

      const both = await call(r, ["worktree", "land", "T1,T2"]);

      assert.equal(both.exit, 0, JSON.stringify(both));
      assert.equal(both.envelope.ok, true);

      const value = narrow(defined(both.value), landValue);

      assert.deepEqual(
        value.tasks.map((row) => [row.task, row.launch, row.steps]),
        [
          ["T1", 1, { submit: "done", integrate: "done" }],
          ["T2", 1, { submit: "done", integrate: "done" }],
        ]
      );
      assert.deepEqual(commandsOf(both.value), PLAN_COMMANDS);
      assert.equal(summaryOf(both.envelope).check, "2 passed");
      assert.deepEqual(
        summaryOf(both.envelope).tasks.map((row) => row.task),
        ["T1", "T2"]
      );
      assert.equal(
        defined(value.tasks[1]).commit,
        await r.gitOut(["rev-parse", "HEAD"], r.integration)
      );
      assert.deepEqual(
        rows(r, "integrate", "done").map((row) => row.data["task"]),
        ["T1", "T2"]
      );
      assert.deepEqual(
        ledgerEvidence(r).map((row) => row.data["command"]),
        PLAN_COMMANDS
      );
    } finally {
      r.cleanup();
    }
  });

  it("keeps earlier tasks landed when a later task conflicts and resumes on rerun", async () => {
    const r = await checkRepo(twoTasks);

    try {
      skipLowApproval(r);
      await r.level();
      await write(r, "T1", "one\n");
      await write(r, "T2", "two\n");

      const first = await call(r, ["worktree", "land", "T1,T2"]);

      assert.equal(first.exit, 0, JSON.stringify(first));
      assert.equal(first.envelope.ok, false);
      assert.equal(first.envelope.reason, "conflict");
      assert.equal(first.envelope.step, "integrate");
      assert.match(first.envelope.summary, /\bT2\b/u);
      assert.deepEqual(
        rows(r, "integrate", "done").map((row) => row.data["task"]),
        ["T1"]
      );
      assert.equal(ledgerEvidence(r).length, 0);

      fs.writeFileSync(path.join(r.integration, "src/file.ts"), "resolved\n");
      await r.gitOut(["add", "src/file.ts"], r.integration);
      assert.equal(await exited(r, ["worktree", "continue", "T2"]), 0);

      const resumed = await call(r, ["worktree", "land", "T1,T2"]);

      assert.equal(resumed.exit, 0, JSON.stringify(resumed));
      assert.deepEqual(
        narrow(defined(resumed.value), landValue).tasks.map((row) => row.steps),
        [
          { submit: "skipped", integrate: "skipped" },
          { submit: "skipped", integrate: "skipped" },
        ]
      );
      assert.deepEqual(commandsOf(resumed.value), PLAN_COMMANDS);
    } finally {
      r.cleanup();
    }
  });
});
