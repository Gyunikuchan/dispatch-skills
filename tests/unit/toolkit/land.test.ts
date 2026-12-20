import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { deliveryReadiness } from "../../../skills/dispatch/scripts/toolkit/delivery-gates.ts";
import { integrationRecord } from "../../../skills/dispatch/scripts/toolkit/integration-state.ts";
import {
  appendRecords,
  currentHashes,
  foldLedger,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { latest } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { candidateRef } from "../../../skills/dispatch/scripts/toolkit/writers.ts";
import {
  call,
  crashAt,
  independentTasks,
  ledgerEvidence,
  landValue,
  rows,
  summaryOf,
} from "../../e2e/helpers/land-fixture.ts";
import {
  defined,
  listOf,
  narrow,
  numeric,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { checkRepo, planSource } from "./helpers/check-fixture.ts";
import type { CheckRepo } from "./helpers/check-fixture.ts";
import { skipLowApproval } from "./helpers/session.ts";

const PASS = 'node -e "process.exit(0)"';
const FAIL = 'node -e "process.exit(1)"';
const CONTRACT = "- `node -e \"process.stdout.write('contract')\"`";

const PLAN_COMMANDS = [PASS, "node -e \"process.stdout.write('contract')\""];

const failingPlan = planSource.replace(`- \`${PASS}\``, `- \`${FAIL}\``);

const secondFails = independentTasks.replace(
  CONTRACT,
  `${CONTRACT}\n- \`${FAIL}\``
);

const reviewOnly = planSource
  .replace(
    "(REQ-1 · check)",
    "(REQ-1 · review)\n  - Review: artifact: src/file.ts; scenario: read the change; pass: it behaves as described"
  )
  .replace(`- \`${PASS}\`\n${CONTRACT}`, "- None: the criterion is reviewed.");

for (const [derived, base] of [
  [failingPlan, planSource],
  [secondFails, independentTasks],
  [reviewOnly, planSource],
] as const) {
  assert.notEqual(derived, base, "each replacement matched the plan");
}

type Files = readonly (readonly [task: string, file: string, body: string])[];

const ONE: Files = [["T1", "src/file.ts", "writer\n"]];

const BOTH: Files = [
  ["T1", "src/file.ts", "one\n"],
  ["T2", "src/other.ts", "two\n"],
];

/** Each task writes its file in its own worktree and finishes with one candidate commit; the Git model cannot stage a working tree, so the records of the submit step are written here. */
const submitted = async (r: CheckRepo, files: Files) => {
  skipLowApproval(r);
  await r.level();

  for (const [task, file, body] of files) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- each launch reads the ledger the previous one wrote
    const made = await r.run(["worktree", "create", task]);

    assert.equal(made.exit, 0, JSON.stringify(made));

    const { path: wtPath } = narrow(
      defined(made.value),
      withFields({ path: text })
    );

    const cwd = path.join(r.session, wtPath);

    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), body);

    const candidate = r.git.commit(cwd, task);

    // oxlint-disable-next-line eslint/no-await-in-loop -- the ref and the record of one task keep their order
    await r.gitOut(["update-ref", candidateRef("test", task, 1), candidate]);
    // oxlint-disable-next-line eslint/no-await-in-loop -- the ref and the record of one task keep their order
    await appendRecords(
      r.session,
      {
        kind: "writer",
        by: "tool",
        data: { phase: "finished", task, launch: 1, candidate },
      },
      r.deps
    );
  }
};

/** The records that a finished pick leaves; the Git model has no cherry-pick, so the integration commit stands in for it and a landing skips the integrate step. */
const integrated = async (r: CheckRepo, files: Files) => {
  await submitted(r, files);

  for (const [task, file, body] of files) {
    r.commitInIntegration(file, body);

    // oxlint-disable-next-line eslint/no-await-in-loop -- each commit is the head when its record reads it
    const commit = await r.gitOut(["rev-parse", "HEAD"], r.integration);

    const candidate = narrow(
      defined(
        foldLedger(r.session).records.findLast(
          (row) => row.kind === "writer" && row.data["task"] === task
        )?.data["candidate"],
        "finished candidate"
      ),
      text
    );

    // oxlint-disable-next-line eslint/no-await-in-loop -- the records of one task keep their order
    await appendRecords(
      r.session,
      {
        kind: "integrate",
        by: "tool",
        key: `integrate-started:${task}:1:${candidate}`,
        data: { phase: "started", task, candidate },
      },
      r.deps
    );
    // oxlint-disable-next-line eslint/no-await-in-loop -- the records of one task keep their order
    await appendRecords(
      r.session,
      {
        kind: "integrate",
        by: "tool",
        data: { phase: "done", task, commit },
      },
      r.deps
    );
  }
};

/** A finished clean review round of the integration at its head, which the review gate of a delivery needs. */
const reviewed = async (r: CheckRepo) => {
  const fold = foldLedger(r.session);
  const head = await r.gitOut(["rev-parse", "HEAD"], r.integration);
  const hashes = currentHashes(r.root, latest(fold, "bind"));

  const { base } = defined(integrationRecord(fold), "opened").data;

  const dir = path.join(r.session, ".state/reviews/code-integration/round-1");

  fs.mkdirSync(path.join(dir, "gen-1/slots"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "round.json"),
    JSON.stringify({
      round: 1,
      startSeq: fold.records.length,
      generation: 1,
      cap: 3,
      roster: [{ slot: "reviewer" }, { slot: "unused-reserve", reserve: true }],
      scope: "Full review",
      artifacts: hashes,
      spec: { path: path.join(r.root, "work.spec.md"), hash: hashes.spec },
      target: { base, head },
    })
  );
  fs.writeFileSync(
    path.join(dir, "gen-1/slots/reviewer.json"),
    JSON.stringify({
      slot: "reviewer",
      state: "done",
      text: JSON.stringify({ status: "CLEAN", findings: [] }),
    })
  );
  fs.writeFileSync(
    path.join(dir, "findings.json"),
    JSON.stringify({
      review: "code-integration",
      round: 1,
      failed: [],
      findings: [],
    })
  );
};

/** The first delivery gate that fails on the integration, as `worktree deliver` reads it. */
const gate = async (r: CheckRepo) => {
  await reviewed(r);

  const fold = foldLedger(r.session);

  return await deliveryReadiness(
    {
      session: r.session,
      manifest: readManifest(r.session),
      deps: r.deps,
      phases: {},
    },
    fold,
    r.integration,
    defined(integrationRecord(fold), "opened").seq
  );
};

const STEPS = { submit: "skipped", integrate: "skipped" };

describe("worktree land on the Git model", () => {
  test("a landing without checks cannot be delivered until a check run passes on the same tree", async () => {
    const r = await checkRepo();

    try {
      await integrated(r, ONE);

      const unchecked = await call(r, ["worktree", "land", "T1", "--no-check"]);

      assert.equal(unchecked.exit, 0, JSON.stringify(unchecked));
      assert.equal(narrow(defined(unchecked.value), landValue).check, null);
      assert.equal(summaryOf(unchecked.envelope).check, "skipped");
      assert.deepEqual(summaryOf(unchecked.envelope).only.steps, STEPS);
      assert.equal(ledgerEvidence(r).length, 0);

      const pending = await gate(r);

      assert.equal(pending?.reason, "checks-required");

      const checked = await r.run(["check", "run"]);

      assert.equal(checked.exit, 0, JSON.stringify(checked));
      const verified = await gate(r);

      assert.equal(verified?.reason, "verification-required");
    } finally {
      r.cleanup();
    }
  });

  test("a plain landing runs the plan commands, reuses their stored passes by default and re-executes them under --no-reuse", async () => {
    const r = await checkRepo();

    try {
      await integrated(r, ONE);

      const checked = await call(r, ["worktree", "land", "T1"]);

      assert.equal(checked.exit, 0, JSON.stringify(checked));
      assert.deepEqual(summaryOf(checked.envelope).only.steps, STEPS);
      assert.equal(summaryOf(checked.envelope).check, "2 passed");
      assert.deepEqual(
        ledgerEvidence(r).map((row) => row.data["command"]),
        PLAN_COMMANDS
      );

      const reused = await call(r, ["worktree", "land", "T1"]);

      assert.equal(reused.exit, 0, JSON.stringify(reused));

      const check = defined(narrow(defined(reused.value), landValue).check);

      assert.equal(check.reused, 2);
      assert.equal(check.executed, 0);

      const fresh = await call(r, ["worktree", "land", "T1", "--no-reuse"]);

      assert.equal(fresh.exit, 0, JSON.stringify(fresh));

      const freshCheck = defined(narrow(defined(fresh.value), landValue).check);

      assert.equal(freshCheck.reused, 0);
      assert.equal(freshCheck.executed, 2);
    } finally {
      r.cleanup();
    }
  });

  test("a plan without commands returns a null check", async () => {
    const r = await checkRepo(reviewOnly);

    try {
      await integrated(r, ONE);

      const once = await call(r, ["worktree", "land", "T1"]);

      assert.equal(once.exit, 0, JSON.stringify(once));
      assert.equal(narrow(defined(once.value), landValue).check, null);
      assert.equal(summaryOf(once.envelope).check, "no checks");
      assert.equal(ledgerEvidence(r).length, 0);
    } finally {
      r.cleanup();
    }
  });

  test("a failed check reports its evidence path and a rerun repeats only the check", async () => {
    const r = await checkRepo(failingPlan);

    try {
      await integrated(r, ONE);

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
        [FAIL]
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

  test("a failed check of several tasks names only the failing command", async () => {
    const r = await checkRepo(secondFails);

    try {
      await integrated(r, BOTH);

      const failed = await call(r, ["worktree", "land", "T1,T2"]);

      assert.equal(failed.exit, 0, JSON.stringify(failed));
      assert.equal(failed.envelope.reason, "checks-failed");
      assert.equal(failed.envelope.step, "check");
      assert.match(
        failed.envelope.summary,
        /node -e "process\.exit\(1\)" \(\.state\/evidence\/[0-9a-f]+\.json\)/u
      );
      assert.doesNotMatch(failed.envelope.summary, /process\.exit\(0\)/u);
      assert.equal(rows(r, "integrate", "done").length, 2);
    } finally {
      r.cleanup();
    }
  });

  test("an interruption between command evidence records leaves one record and the rerun records the complete set", async () => {
    const r = await checkRepo();

    try {
      await integrated(r, ONE);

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
      assert.deepEqual(summaryOf(rerun.envelope).only.steps, STEPS);
      assert.equal(summaryOf(rerun.envelope).check, "2 passed");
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

  test("a launch that was abandoned stops the landing and writes no record", async () => {
    const r = await checkRepo();

    try {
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
      const stopped = await call(r, ["worktree", "land", "T1"]);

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
          candidate: await r.gitOut([
            "rev-parse",
            "refs/dispatch/test/abandoned/T1-1",
          ]),
        }
      );
      assert.equal(foldLedger(r.session).records.length, before);
    } finally {
      r.cleanup();
    }
  });

  test("a stale candidate refuses at the integrate step until --ack-stale names a rationale", async () => {
    const r = await checkRepo();

    try {
      await submitted(r, ONE);

      const { plan } = currentHashes(
        r.root,
        defined(latest(foldLedger(r.session), "bind"), "bind")
      );

      await appendRecords(
        r.session,
        {
          kind: "edit",
          by: "orchestrator",
          key: "edit:stale",
          data: {
            artifact: "plan",
            before: plan,
            after: plan,
            class: "non-intent",
            affects: ["T1"],
            rationale: "changed context",
            diffRef: "none",
          },
        },
        r.deps
      );

      const picks: string[][] = [];
      const { run } = r.deps;

      // The Git model has no cherry-pick: a pick attempt ends the landing with a fault, which proves the stale gate was passed.
      r.deps.run = async (argv, options) => {
        if (argv.includes("cherry-pick")) {
          picks.push(argv);

          return { exit: 1, stdout: "", stderr: "pick stopped" };
        }

        return await run(argv, options);
      };

      const stale = await call(r, ["worktree", "land", "T1"]);

      assert.equal(stale.exit, 4);
      assert.equal(stale.envelope.reason, "stale-candidate");
      assert.equal(stale.envelope.step, "integrate");
      assert.equal(stale.envelope.help, "worktree land");
      assert.ok(
        stale.envelope.summary.startsWith("integrate: stale-candidate")
      );
      assert.equal(picks.length, 0);
      assert.equal(rows(r, "ruling").length, 0);

      const acked = await call(r, [
        "worktree",
        "land",
        "T1",
        "--ack-stale",
        "reviewed",
      ]);

      assert.equal(acked.envelope.reason, "fault", JSON.stringify(acked));
      assert.equal(picks.length, 1);
      assert.equal(defined(rows(r, "ruling")[0]).data["rationale"], "reviewed");
      assert.equal(defined(rows(r, "ruling")[0]).data["ruling"], "accepted");
    } finally {
      r.cleanup();
    }
  });
});
