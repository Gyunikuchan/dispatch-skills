import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { integrate } from "../../skills/dispatch/scripts/toolkit/integrate.ts";
import {
  currentHashes,
  foldLedger,
} from "../../skills/dispatch/scripts/toolkit/ledger.ts";
import { submit } from "../../skills/dispatch/scripts/toolkit/writers.ts";
import {
  defined,
  listOf,
  narrow,
  numeric,
  text,
  withFields,
} from "../helpers/guards.ts";
import {
  summaryOf,
  call,
  exited,
  shape,
  rows,
  landStep,
  write,
  submitted,
  crashAt,
  conflictInIntegration,
  twoTasks,
  failingCheck,
  ledgerEvidence,
} from "./helpers/land-fixture.ts";
import { toolkitRepo } from "./helpers/toolkit-repo.ts";

const PLAN_COMMANDS = [
  'node -e "process.exit(0)"',
  "node -e \"process.stdout.write('contract')\"",
];

describe("worktree land", () => {
  it("lands a finished task and a later launch in one call each and leaves the records of the separate calls", async () => {
    const landed = await toolkitRepo(twoTasks);
    const twin = await toolkitRepo(twoTasks);

    try {
      await landed.level();
      await twin.level();
      await write(landed);
      await write(twin);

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
        landed.git(["rev-parse", "HEAD"], landed.integration)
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

      assert.equal(await landStep(twin, submit), 0);
      assert.equal(await landStep(twin, integrate), 0);
      assert.equal(await exited(twin, ["check", "run"]), 0);
      assert.deepEqual(shape(landed), shape(twin));
      assert.equal(
        landed.git(["rev-parse", "HEAD^{tree}"], landed.integration),
        twin.git(["rev-parse", "HEAD^{tree}"], twin.integration)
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
      twin.cleanup();
    }
  });

  it("stops at a conflict before the check, reruns like a separate integrate retry and stops at an abandoned integration", async () => {
    const landed = await toolkitRepo();
    const twin = await toolkitRepo();

    try {
      for (const r of [landed, twin]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential setup builds identical session state
        await r.level();
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential setup builds identical session state
        await write(r);
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential setup builds identical session state
        await conflictInIntegration(r);
      }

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

      assert.equal(await landStep(twin, submit), 0);
      await landStep(twin, integrate);
      await landStep(twin, integrate);
      assert.deepEqual(shape(landed), shape(twin));

      const aborted = await twin.run([
        "worktree",
        "abort",
        "T1",
        "--reason",
        "reject",
      ]);

      assert.equal(aborted.exit, 0);

      const beforeStop = shape(twin);
      const stopped = await call(twin, ["worktree", "land", "T1"]);

      assert.equal(stopped.exit, 0);
      assert.equal(stopped.envelope.ok, false);
      assert.equal(stopped.envelope.reason, "integration-abandoned");
      assert.equal(stopped.envelope.step, "integrate");
      assert.equal(stopped.envelope.help, "worktree create");
      assert.match(stopped.envelope.summary, /worktree create T1/u);
      assert.deepEqual(
        narrow(
          defined(stopped.value),
          withFields({ task: text, launch: numeric, candidate: text })
        ),
        {
          task: "T1",
          launch: 1,
          candidate: twin.git([
            "rev-parse",
            "refs/dispatch/test/abandoned/T1-1",
          ]),
        }
      );
      assert.deepEqual(shape(twin), beforeStop);

      fs.writeFileSync(
        path.join(landed.integration, "src/file.ts"),
        "resolved\n"
      );
      landed.git(["add", "src/file.ts"], landed.integration);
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
      twin.cleanup();
    }
  });

  it("reports a failed check with its evidence path and reruns only the check", async () => {
    const r = await toolkitRepo(failingCheck);

    try {
      await r.level();
      await write(r);

      const failed = await call(r, ["worktree", "land", "T1"]);

      assert.equal(failed.exit, 0);
      assert.equal(failed.envelope.ok, false);
      assert.equal(failed.envelope.reason, "checks-failed");
      assert.equal(failed.envelope.step, "check");
      assert.equal(failed.envelope.help, "check run");
      assert.match(
        failed.envelope.summary,
        /^check: checks-failed; 2 checks, 1 failed, 0 mutated, 0 dirty; first 1: node -e "process\.exit\(1\)" \(\.state\/evidence\/[0-9a-f]+\.json\)$/u
      );
      assert.deepEqual(
        narrow(defined(failed.value), withFields({ failed: listOf(text) }))
          .failed,
        ['node -e "process.exit(1)"']
      );
      assert.equal(ledgerEvidence(r).length, 2);

      const rerun = await call(r, ["worktree", "land", "T1"]);

      assert.equal(rerun.envelope.reason, "checks-failed");
      assert.equal(rerun.envelope.step, "check");
      assert.equal(ledgerEvidence(r).length, 4);
      assert.equal(rows(r, "writer", "finished").length, 1);
      assert.equal(rows(r, "integrate", "done").length, 1);
    } finally {
      r.cleanup();
    }
  });

  it("recovers an interrupted pick like a separate integrate retry and skips the recorded steps on a repeat", async () => {
    const landed = await toolkitRepo();
    const twin = await toolkitRepo();

    try {
      for (const r of [landed, twin]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential setup builds identical session state
        await r.level();
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential setup builds identical session state
        await write(r);
      }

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

      const head = landed.git(["rev-parse", "HEAD"], landed.integration);
      const rerun = await call(landed, ["worktree", "land", "T1"]);

      assert.equal(rerun.exit, 0, JSON.stringify(rerun));
      assert.deepEqual(summaryOf(rerun.envelope).only.steps, {
        submit: "skipped",
        integrate: "done",
      });
      assert.equal(landed.git(["rev-parse", "HEAD"], landed.integration), head);

      assert.equal(await landStep(twin, submit), 0);
      await landStep(twin, integrate, crashAt("integrate:after-pick"));
      assert.equal(await landStep(twin, integrate), 0);
      assert.equal(await exited(twin, ["check", "run"]), 0);
      assert.deepEqual(shape(landed), shape(twin));
      assert.equal(
        landed.git(["rev-parse", "HEAD^{tree}"], landed.integration),
        twin.git(["rev-parse", "HEAD^{tree}"], twin.integration)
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
      twin.cleanup();
    }
  });

  it("records fresh complete evidence after an interruption between command evidence appends", async () => {
    const r = await toolkitRepo();

    try {
      await r.level();
      await write(r);

      const crashed = await call(
        r,
        ["worktree", "land", "T1"],
        crashAt("check:after-evidence", 2)
      );

      assert.equal(crashed.exit, 2);
      assert.equal(crashed.envelope.step, "check");
      assert.equal(crashed.envelope.help, "check run");
      assert.equal(ledgerEvidence(r).length, 1);

      const rerun = await call(r, ["worktree", "land", "T1"]);

      assert.equal(rerun.exit, 0, JSON.stringify(rerun));

      const summary = summaryOf(rerun.envelope);

      assert.deepEqual(summary.only.steps, {
        submit: "skipped",
        integrate: "skipped",
      });
      assert.equal(summary.check, "2 passed");
      assert.equal(rows(r, "integrate", "done").length, 1);
      assert.deepEqual(
        ledgerEvidence(r)
          .slice(-2)
          .map((record) => record.data["command"]),
        PLAN_COMMANDS
      );
      assert.equal(ledgerEvidence(r).length, 3);
    } finally {
      r.cleanup();
    }
  });

  it("refuses a stale candidate at integrate and passes --ack-stale through", async () => {
    const r = await toolkitRepo();

    try {
      await r.level();
      await submitted(r);

      const { plan } = currentHashes(
        r.root,
        defined(
          foldLedger(r.session).records.find((record) => record.kind === "bind")
        )
      );

      await r.edit({
        artifact: "plan",
        before: plan,
        after: plan,
        class: "non-intent",
        affects: ["T1"],
        rationale: "changed context",
        diffRef: "none",
      });

      const stale = await call(r, ["worktree", "land", "T1"]);

      assert.equal(stale.exit, 4);
      assert.equal(stale.envelope.reason, "stale-candidate");
      assert.equal(stale.envelope.step, "integrate");
      assert.equal(stale.envelope.help, "worktree land");
      assert.ok(
        stale.envelope.summary.startsWith("integrate: stale-candidate")
      );
      assert.equal(rows(r, "integrate").length, 1);

      const acked = await call(r, [
        "worktree",
        "land",
        "T1",
        "--ack-stale",
        "reviewed",
      ]);

      assert.equal(acked.exit, 0, JSON.stringify(acked));
      assert.equal(defined(rows(r, "ruling")[0]).data["rationale"], "reviewed");
      assert.equal(defined(rows(r, "ruling")[0]).data["ruling"], "accepted");
    } finally {
      r.cleanup();
    }
  });
});
