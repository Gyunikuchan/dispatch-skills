import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import {
  defined,
  listOf,
  narrow,
  numeric,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { checkRepo } from "./helpers/check-fixture.ts";
import {
  summaryOf,
  call,
  exited,
  shape,
  rows,
  write,
  crashAt,
  conflictInIntegration,
  twoTasks,
  ledgerEvidence,
} from "./helpers/land-fixture.ts";
import { skipLowApproval } from "./helpers/session.ts";

const PLAN_COMMANDS = [
  'node -e "process.exit(0)"',
  "node -e \"process.stdout.write('contract')\"",
];

// The records of one landing in order: the submit, integrate and check run steps.
const LANDED_ONCE = [
  "bind:",
  "confirm:",
  "level:",
  "integrate:opened",
  "writer:launched",
  "writer:finished",
  "integrate:started",
  "integrate:done",
  "evidence:",
  "evidence:",
];

// The records after two landing calls that stop at the conflict.
const CONFLICTED = [
  "bind:",
  "confirm:",
  "level:",
  "integrate:opened",
  "writer:launched",
  "integrate:fix",
  "writer:finished",
  "integrate:started",
  "integrate:conflict",
];

describe("worktree land", () => {
  it("lands a finished task and a later launch in one call each, with the records of one landing", async () => {
    const landed = await checkRepo(twoTasks);

    try {
      skipLowApproval(landed);
      await landed.level();
      await write(landed);

      const one = await call(landed, ["worktree", "land", "T1"]);

      assert.equal(one.exit, 0, JSON.stringify(one));
      assert.equal(one.envelope.ok, true);
      assert.equal(one.envelope.step, undefined);
      assert.equal(one.envelope.help, undefined);

      const summary = summaryOf(one.envelope).only;

      assert.deepEqual(summary.steps, { submit: "done", integrate: "done" });
      assert.equal(summary.task, "T1");
      assert.equal(summary.launch, 1);
      assert.equal(summaryOf(one.envelope).check, "2 passed");
      assert.equal(
        summary.commit,
        await landed.gitOut(["rev-parse", "HEAD"], landed.integration)
      );

      const checkValue = narrow(
        defined(one.value),
        withFields({
          check: withFields({
            executed: numeric,
            failed: listOf(text),
            checks: listOf(withFields({ command: text })),
          }),
        })
      ).check;

      assert.deepEqual(checkValue.failed, []);
      assert.equal(checkValue.executed, 2);
      assert.deepEqual(
        checkValue.checks.map((row) => row.command),
        PLAN_COMMANDS
      );
      assert.deepEqual(
        ledgerEvidence(landed).map((row) => row.data["command"]),
        PLAN_COMMANDS
      );

      assert.deepEqual(shape(landed), LANDED_ONCE);
      assert.equal(
        await landed.gitOut(["show", "HEAD:src/file.ts"], landed.integration),
        "writer"
      );

      await write(landed, "T1", "second\n");

      const second = await call(landed, ["worktree", "land", "T1"]);

      assert.equal(second.exit, 0, JSON.stringify(second));

      const secondSummary = summaryOf(second.envelope).only;

      assert.equal(secondSummary.launch, 2);
      assert.deepEqual(secondSummary.steps, {
        submit: "done",
        integrate: "done",
      });
      assert.equal(rows(landed, "integrate", "done").length, 2);
    } finally {
      landed.cleanup();
    }
  });

  it("stops at a conflict before the check and lands once the conflict is resolved", async () => {
    const landed = await checkRepo();

    try {
      skipLowApproval(landed);
      await landed.level();
      await write(landed);
      await conflictInIntegration(landed);

      const first = await call(landed, ["worktree", "land", "T1"]);

      assert.equal(first.exit, 0);
      assert.equal(first.envelope.ok, false);
      assert.equal(first.envelope.reason, "conflict");
      assert.equal(first.envelope.step, "integrate");
      assert.equal(first.envelope.help, "worktree land");
      assert.equal(
        first.envelope.summary,
        "integrate: conflict; 1 paths; first 1: src/file.ts"
      );
      assert.deepEqual(
        narrow(
          defined(first.value),
          withFields({ paths: listOf(text), reason: text })
        ),
        { task: "T1", paths: ["src/file.ts"], reason: "conflict" }
      );
      assert.equal(ledgerEvidence(landed).length, 0);

      const rerun = await call(landed, ["worktree", "land", "T1"]);

      assert.equal(rerun.envelope.reason, "conflict");
      assert.equal(rerun.envelope.step, "integrate");
      assert.deepEqual(shape(landed), CONFLICTED);

      fs.writeFileSync(
        path.join(landed.integration, "src/file.ts"),
        "resolved\n"
      );
      await landed.gitOut(["add", "src/file.ts"], landed.integration);
      assert.equal(await exited(landed, ["worktree", "continue", "T1"]), 0);

      const resumed = await call(landed, ["worktree", "land", "T1"]);

      assert.equal(resumed.exit, 0, JSON.stringify(resumed));
      assert.deepEqual(summaryOf(resumed.envelope).only.steps, {
        submit: "skipped",
        integrate: "skipped",
      });
      assert.equal(rows(landed, "integrate", "done").length, 1);
    } finally {
      landed.cleanup();
    }
  });

  it("recovers an interrupted pick and skips the recorded steps on a repeat", async () => {
    const landed = await checkRepo();

    try {
      skipLowApproval(landed);
      await landed.level();
      await write(landed);

      const crashed = await call(
        landed,
        ["worktree", "land", "T1"],
        crashAt("integrate:after-pick")
      );

      assert.equal(crashed.exit, 2);
      assert.equal(crashed.envelope.reason, "fault");
      assert.equal(crashed.envelope.step, "integrate");
      assert.equal(crashed.envelope.help, "worktree land");
      assert.equal(rows(landed, "integrate", "done").length, 0);

      const head = await landed.gitOut(
        ["rev-parse", "HEAD"],
        landed.integration
      );

      const rerun = await call(landed, ["worktree", "land", "T1"]);

      assert.equal(rerun.exit, 0, JSON.stringify(rerun));
      assert.deepEqual(summaryOf(rerun.envelope).only.steps, {
        submit: "skipped",
        integrate: "done",
      });
      assert.equal(
        await landed.gitOut(["rev-parse", "HEAD"], landed.integration),
        head
      );
      assert.deepEqual(shape(landed), LANDED_ONCE);
      assert.equal(
        await landed.gitOut(["show", "HEAD:src/file.ts"], landed.integration),
        "writer"
      );

      const repeat = await call(landed, ["worktree", "land", "T1"]);

      assert.equal(repeat.exit, 0, JSON.stringify(repeat));
      assert.deepEqual(summaryOf(repeat.envelope).only.steps, {
        submit: "skipped",
        integrate: "skipped",
      });
      assert.equal(rows(landed, "integrate", "done").length, 1);
      assert.equal(ledgerEvidence(landed).length, 4);
    } finally {
      landed.cleanup();
    }
  });
});
