import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

import { readConfig } from "../../../skills/dispatch/scripts/lib/config.ts";
import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { deliveryReadiness } from "../../../skills/dispatch/scripts/toolkit/delivery-gates.ts";
import type { Handler } from "../../../skills/dispatch/scripts/toolkit/handler.ts";
import { integrate } from "../../../skills/dispatch/scripts/toolkit/integrate.ts";
import {
  currentHashes,
  foldLedger,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import {
  binding,
  rowsOf,
} from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { submit } from "../../../skills/dispatch/scripts/toolkit/writers.ts";
import { FILE_PLAN } from "../../helpers/artifacts.ts";
import {
  defined,
  listOf,
  narrow,
  numeric,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { recordEdit } from "../../helpers/ledger-setup.ts";
import { saveIntegrationRound } from "../../helpers/review-round.ts";
import { crashAt } from "../../helpers/session-call.ts";
import { taskStep } from "../../helpers/task-step.ts";
import { checkRepo } from "./helpers/check-fixture.ts";
import type { CheckRepo } from "./helpers/check-fixture.ts";
import {
  doneRows,
  ledgerEvidence,
  landValue,
  summaryOf,
} from "./helpers/land-fixture.ts";
import { skipLowApproval } from "./helpers/session.ts";

const PASS = 'node -e "process.exit(0)"';
const FAIL = 'node -e "process.exit(1)"';
const CONTRACT = "- `node -e \"process.stdout.write('contract')\"`";

const PLAN_COMMANDS = [PASS, "node -e \"process.stdout.write('contract')\""];

const failingPlan = FILE_PLAN.replace(`- \`${PASS}\``, `- \`${FAIL}\``);

const reviewOnly = FILE_PLAN.replace(
  "(REQ-1 · check)",
  "(REQ-1 · review)\n  - Review: artifact: src/file.ts; scenario: read the change; pass: it behaves as described"
).replace(`- \`${PASS}\`\n${CONTRACT}`, "- None: the criterion is reviewed.");

for (const [derived, base] of [
  [failingPlan, FILE_PLAN],
  [reviewOnly, FILE_PLAN],
] as const) {
  assert.notEqual(derived, base, "each replacement matched the plan");
}

type Files = readonly (readonly [task: string, file: string, body: string])[];

const ONE: Files = [["T1", "src/file.ts", "writer\n"]];

const landStep = async (r: CheckRepo, task: string, handler: Handler) => {
  const done = await r.run(["worktree", "land", task], undefined, { handler });

  assert.equal(done.exit, 0, JSON.stringify(done));
  assert.equal(done.output.ok, true, JSON.stringify(done));
};

const submitted = async (r: CheckRepo, files: Files) => {
  skipLowApproval(r);
  await r.level();

  const baseline = await r.run(["check", "run"]);

  assert.equal(baseline.exit, 0, JSON.stringify(baseline));

  for (const [task, file, body] of files) {
    const made = await r.run(["worktree", "create", task]);

    assert.equal(made.exit, 0, JSON.stringify(made));

    const { path: wtPath } = narrow(
      defined(made.value),
      withFields({ path: text })
    );

    const target = path.join(r.session, wtPath, file);

    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, body);

    await landStep(r, task, taskStep(submit));
  }
};

/** Every candidate is picked already, so a landing skips the submit and integrate steps. */
const integrated = async (r: CheckRepo, files: Files) => {
  await submitted(r, files);

  for (const [task] of files) {
    await landStep(r, task, taskStep(integrate));
  }
};

const gate = async (r: CheckRepo) => {
  const head = await r.gitOut(["rev-parse", "HEAD"], r.integration);

  saveIntegrationRound(r, head);

  const fold = foldLedger(r.session);

  return await deliveryReadiness(
    {
      session: r.session,
      manifest: readManifest(r.session),
      deps: r.deps,
      config: readConfig("", () => null),
    },
    fold,
    r.integration
  );
};

const STEPS = { submit: "skipped", integrate: "skipped" };

describe("worktree land on the Git model", () => {
  test("a landing without checks cannot be delivered until a check run passes on the same tree", async () => {
    const r = await checkRepo();

    await integrated(r, ONE);
    const before = ledgerEvidence(r).length;

    const unchecked = await r.run(["worktree", "land", "T1", "--no-check"]);

    assert.equal(unchecked.exit, 0, JSON.stringify(unchecked));
    assert.equal(narrow(defined(unchecked.value), landValue).check, null);
    assert.deepEqual(summaryOf(unchecked).only.steps, STEPS);
    assert.equal(ledgerEvidence(r).length, before);

    const pending = await gate(r);

    assert.equal(pending?.reason, "checks-required");

    const checked = await r.run(["check", "run"]);

    assert.equal(checked.exit, 0, JSON.stringify(checked));
    const verified = await gate(r);

    assert.equal(verified?.reason, "verification-required");
  });

  test("a plain landing runs the plan commands, reuses their stored passes by default and re-executes them under --no-reuse", async () => {
    const r = await checkRepo();

    await integrated(r, ONE);
    const before = ledgerEvidence(r).length;

    const checked = await r.run(["worktree", "land", "T1"]);

    assert.equal(checked.exit, 0, JSON.stringify(checked));
    assert.deepEqual(summaryOf(checked).only.steps, STEPS);
    assert.equal(summaryOf(checked).check?.checks, 2);
    assert.deepEqual(
      ledgerEvidence(r)
        .slice(before)
        .map((row) => row.data.command),
      PLAN_COMMANDS
    );

    const reused = await r.run(["worktree", "land", "T1"]);

    assert.equal(reused.exit, 0, JSON.stringify(reused));

    const check = defined(narrow(defined(reused.value), landValue).check);

    assert.equal(check.reused, 2);
    assert.equal(check.executed, 0);

    const fresh = await r.run(["worktree", "land", "T1", "--no-reuse"]);

    assert.equal(fresh.exit, 0, JSON.stringify(fresh));

    const freshCheck = defined(narrow(defined(fresh.value), landValue).check);

    assert.equal(freshCheck.reused, 0);
    assert.equal(freshCheck.executed, 2);
  });

  test("a plan without commands returns a null check", async () => {
    const r = await checkRepo(reviewOnly);

    await integrated(r, ONE);

    const once = await r.run(["worktree", "land", "T1"]);

    assert.equal(once.exit, 0, JSON.stringify(once));
    assert.equal(narrow(defined(once.value), landValue).check, null);
    assert.equal(ledgerEvidence(r).length, 0);
  });

  test("a failed check reports its log path and a rerun repeats only the check", async () => {
    const r = await checkRepo(failingPlan);
    let fail = false;

    r.script(FAIL, () => ({ exit: fail ? 1 : 0 }));
    await integrated(r, ONE);
    fail = true;
    const before = ledgerEvidence(r).length;

    const failed = await r.run(["worktree", "land", "T1"]);

    assert.equal(failed.exit, 0);
    assert.equal(failed.output.ok, false);
    assert.equal(failed.output.reason, "checks-failed");
    assert.equal(failed.output.step, "check");
    assert.equal(failed.output.help, "check run");

    const checked = narrow(
      defined(failed.value),
      withFields({
        checks: numeric,
        failed: listOf(withFields({ command: text, log: text })),
        mutated: listOf(text),
        dirty: listOf(text),
      })
    );

    const [failure] = checked.failed;

    assert.deepEqual(
      [checked.checks, checked.failed.length, checked.mutated, checked.dirty],
      [2, 1, [], []]
    );

    assert.equal(failure?.command, FAIL);
    assert.match(fs.readFileSync(failure.log, "utf-8"), /process\.exit/u);
    assert.equal(ledgerEvidence(r).length - before, 2);

    const rerun = await r.run(["worktree", "land", "T1"]);

    assert.equal(rerun.output.reason, "checks-failed");
    assert.equal(rerun.output.step, "check");
    assert.equal(ledgerEvidence(r).length - before, 4);
    assert.equal(rowsOf(foldLedger(r.session), "writer", "finished").length, 1);
    assert.equal(doneRows(r).length, 1);
  });

  test("an interruption between command evidence records leaves one record and the rerun records the complete set", async () => {
    const r = await checkRepo();

    await integrated(r, ONE);
    const before = ledgerEvidence(r).length;

    const crashed = await r.run(
      ["worktree", "land", "T1"],
      crashAt("check:after-evidence", 2)
    );

    assert.equal(crashed.exit, 2);
    assert.equal(crashed.output.step, "check");
    assert.equal(crashed.output.help, "check run");
    assert.equal(ledgerEvidence(r).length - before, 1);

    const rerun = await r.run(["worktree", "land", "T1"]);

    assert.equal(rerun.exit, 0, JSON.stringify(rerun));
    assert.deepEqual(summaryOf(rerun).only.steps, STEPS);
    assert.equal(summaryOf(rerun).check?.checks, 2);
    assert.deepEqual(
      ledgerEvidence(r)
        .slice(-2)
        .map((record) => record.data.command),
      PLAN_COMMANDS
    );
    assert.equal(ledgerEvidence(r).length - before, 3);
  });

  test("a launch that was abandoned stops the landing and writes no record", async () => {
    const r = await checkRepo();

    await submitted(r, ONE);

    const aborted = await r.run([
      "worktree",
      "abort",
      "T1",
      "--reason",
      "reject",
    ]);

    assert.equal(aborted.exit, 0, JSON.stringify(aborted));

    const before = foldLedger(r.session).records.length;
    const stopped = await r.run(["worktree", "land", "T1"]);

    assert.equal(stopped.exit, 0);
    assert.equal(stopped.output.ok, false);
    assert.equal(stopped.output.reason, "integration-abandoned");
    assert.equal(stopped.output.step, "integrate");
    assert.equal(stopped.output.help, "worktree create");

    const { message, ...abandoned } = narrow(
      defined(stopped.value),
      withFields({
        task: text,
        launch: numeric,
        candidate: text,
        message: text,
      })
    );

    assert.match(message, /was abandoned; run worktree create T1 /u);
    assert.deepEqual(abandoned, {
      task: "T1",
      launch: 1,
      candidate: await r.gitOut([
        "rev-parse",
        "refs/dispatch/test/abandoned/T1-1",
      ]),
    });
    assert.equal(foldLedger(r.session).records.length, before);
  });

  test("a stale candidate refuses at the integrate step until --ack-stale names a rationale and the integration is clean", async () => {
    const r = await checkRepo();

    await submitted(r, ONE);

    const { plan } = currentHashes(
      r.root,
      defined(binding(foldLedger(r.session)), "bind")
    );

    await recordEdit(r, {
      artifact: "plan",
      before: plan,
      after: plan,
      class: "non-intent",
      affects: ["T1"],
      rationale: "changed context",
      diffRef: "none",
    });

    const head = await r.gitOut(["rev-parse", "HEAD"], r.integration);
    const stale = await r.run(["worktree", "land", "T1"]);

    assert.equal(stale.exit, 4);
    assert.equal(stale.output.reason, "stale-candidate");
    assert.equal(stale.output.step, "integrate");
    assert.equal(stale.output.help, "worktree land");
    assert.ok(stale.output.summary.startsWith("integrate: stale-candidate"));
    assert.equal(await r.gitOut(["rev-parse", "HEAD"], r.integration), head);
    assert.equal(rowsOf(foldLedger(r.session), "ruling").length, 0);

    const extra = path.join(r.integration, "extra");
    const ack = ["worktree", "land", "T1", "--ack-stale", "reviewed"];

    fs.writeFileSync(extra, "dirty");

    const dirty = await r.run(ack);

    assert.equal(dirty.exit, 4);
    assert.equal(dirty.output.reason, "integration-dirty");
    assert.equal(await r.gitOut(["rev-parse", "HEAD"], r.integration), head);

    fs.rmSync(extra);

    const acked = await r.run(ack);

    assert.equal(acked.exit, 0, JSON.stringify(acked));
    assert.equal(doneRows(r).length, 1);
    assert.equal(
      defined(rowsOf(foldLedger(r.session), "ruling")[0]).data.rationale,
      "reviewed"
    );
    assert.equal(
      defined(rowsOf(foldLedger(r.session), "ruling")[0]).data.ruling,
      "accepted"
    );
  });

  test("a landing that stopped after its stale acknowledgment takes a reworded one on the rerun", async () => {
    const r = await checkRepo();

    await submitted(r, ONE);

    const { plan } = currentHashes(
      r.root,
      defined(binding(foldLedger(r.session)), "bind")
    );

    await recordEdit(r, {
      artifact: "plan",
      before: plan,
      after: plan,
      class: "non-intent",
      affects: ["T1"],
      rationale: "changed context",
      diffRef: "none",
    });

    const { run } = r.deps;
    let broken = true;

    r.deps.run = async (argv, options) => {
      if (broken && argv.includes("cherry-pick")) {
        return { exit: 128, stdout: "", stderr: "fatal: no pick" };
      }

      // The model holds no patches; an empty patch ID matches no commit.
      return ["show", "patch-id"].includes(argv[1] ?? "")
        ? { exit: 0, stdout: "", stderr: "" }
        : await run(argv, options);
    };

    const failed = await r.run([
      "worktree",
      "land",
      "T1",
      "--ack-stale",
      "reviewed",
    ]);

    broken = false;

    assert.equal(failed.exit, 2, JSON.stringify(failed));

    const rerun = await r.run([
      "worktree",
      "land",
      "T1",
      "--ack-stale",
      "reviewed again",
    ]);

    assert.equal(rerun.exit, 0, JSON.stringify(rerun));
    assert.equal(doneRows(r).length, 1);
    assert.deepEqual(
      rowsOf(foldLedger(r.session), "ruling").map(({ data }) => data.rationale),
      ["reviewed", "reviewed again"]
    );
  });
});
