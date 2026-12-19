import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { defined, narrow, text, withFields } from "../helpers/guards.ts";
import {
  summaryOf,
  landValue,
  call,
  exited,
  rows,
  write,
  twoTasks,
  ledgerEvidence,
} from "./helpers/land-fixture.ts";
import type { Repo } from "./helpers/land-fixture.ts";
import { planSource, toolkitRepo } from "./helpers/toolkit-repo.ts";

const independentTasks = twoTasks.replace(
  "### T2 — Other\n#### [MODIFY] src/file.ts",
  "### T2 — Other\n#### [NEW] src/other.ts"
);

const CONTRACT = "- `node -e \"process.stdout.write('contract')\"`";

const secondFails = independentTasks.replace(
  CONTRACT,
  `${CONTRACT}\n- \`node -e "process.exit(1)"\``
);

const reviewOnly = planSource
  .replace(
    "(REQ-1 · check)",
    "(REQ-1 · review)\n  - Review: artifact: src/file.ts; scenario: read the change; pass: it behaves as described"
  )
  .replace(
    `- \`node -e "process.exit(0)"\`\n${CONTRACT}`,
    "- None: the criterion is reviewed."
  );

for (const [derived, base] of [
  [independentTasks, twoTasks],
  [secondFails, independentTasks],
  [reviewOnly, planSource],
] as const) {
  assert.notEqual(derived, base, "each replacement matched the plan");
}

const writeTo = async (
  r: Repo,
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
    const r = await toolkitRepo(independentTasks);

    try {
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
        r.git(["rev-parse", "HEAD"], r.integration)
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

  it("returns a null check when the plan lists no command", async () => {
    const r = await toolkitRepo(reviewOnly);

    try {
      await r.level();
      await write(r);

      const landedOnce = await call(r, ["worktree", "land", "T1"]);

      assert.equal(landedOnce.exit, 0, JSON.stringify(landedOnce));
      assert.equal(narrow(defined(landedOnce.value), landValue).check, null);
      assert.equal(summaryOf(landedOnce.envelope).check, "no checks");
      assert.equal(ledgerEvidence(r).length, 0);
      assert.equal(rows(r, "integrate", "done").length, 1);
    } finally {
      r.cleanup();
    }
  });

  it("skips checks with --no-check and reuses evidence with --reuse", async () => {
    const r = await toolkitRepo();

    try {
      await r.level();
      await write(r);

      const unchecked = await call(r, ["worktree", "land", "T1", "--no-check"]);

      assert.equal(unchecked.exit, 0, JSON.stringify(unchecked));
      assert.equal(narrow(defined(unchecked.value), landValue).check, null);
      assert.equal(summaryOf(unchecked.envelope).check, "skipped");
      assert.equal(ledgerEvidence(r).length, 0);
      assert.equal(rows(r, "integrate", "done").length, 1);

      const checked = await call(r, ["worktree", "land", "T1"]);

      assert.equal(checked.exit, 0, JSON.stringify(checked));
      assert.equal(ledgerEvidence(r).length, 2);

      const reused = await call(r, ["worktree", "land", "T1", "--reuse"]);

      assert.equal(reused.exit, 0, JSON.stringify(reused));

      const check = defined(narrow(defined(reused.value), landValue).check);

      assert.equal(check.reused, 2);
      assert.equal(check.executed, 0);
    } finally {
      r.cleanup();
    }
  });

  it("keeps earlier tasks landed when a later task conflicts and resumes on rerun", async () => {
    const r = await toolkitRepo(twoTasks);

    try {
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
      r.git(["add", "src/file.ts"], r.integration);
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

  it("names each failing command with its evidence path after the check", async () => {
    const r = await toolkitRepo(secondFails);

    try {
      await r.level();
      await writeTo(r, "T1", "src/file.ts", "one\n");
      await writeTo(r, "T2", "src/other.ts", "two\n");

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
});
