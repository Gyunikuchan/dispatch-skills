import assert from "node:assert/strict";
import { test } from "node:test";

import type { JsonObject } from "../../../skills/dispatch/scripts/lib/json.ts";
import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import { integrate } from "../../../skills/dispatch/scripts/toolkit/integrate.ts";
import {
  appendRecords,
  currentHashes,
  foldLedger,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { latest } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { sessionFixture, skipLowApproval } from "./helpers/session.ts";

const PLAN = [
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
  "### T2 — Other",
  "#### [MODIFY] src/other.ts",
  "- Purpose: implements more behavior.",
  "",
  "## Success Criteria",
  "- [SC1] File works",
  "  - Changes: src/file.ts",
  '  - Check: `node -e "process.exit(0)"`',
  "  - Evidence: check",
  "- [SC2] Other works",
  "  - Changes: src/other.ts",
  '  - Check: `node -e "process.exit(0)"`',
  "  - Evidence: check",
  "",
  "## Verification Plan",
  "### Automated Tests",
  "- `node -e \"process.stdout.write('contract')\"`",
  "",
].join("\n");

const bound = async () => {
  const f = sessionFixture({ memory: true });

  f.artifact("work.spec.md", "# Spec\n## Requirements\n### REQ-1 — Work\n");
  f.artifact("work.plan.md", PLAN);
  await appendRecords(
    f.session,
    {
      kind: "bind",
      key: "bind",
      by: "orchestrator",
      data: { spec: "work.spec.md", plan: "work.plan.md" },
    },
    f.deps
  );

  const hashes = () =>
    currentHashes(f.root, latest(foldLedger(f.session), "bind"));

  const append = async (kind: string, quote: string, data: JsonObject) => {
    await appendRecords(
      f.session,
      { kind, by: "user", quote, key: kind, data },
      f.deps
    );
  };

  // The user confirms the spec at bind time; approving the plan is a later, separate act.
  const confirm = async () => {
    await append("confirm", "confirmed", { spec: hashes().spec ?? null });
  };

  const approve = async () => {
    await confirm();
    await append("approval", "approved", hashes());
  };

  const launched = async (task: string, finished: boolean) => {
    const base = {
      commit: "a".repeat(40),
      taskSection: `sha256:${"b".repeat(64)}`,
      seq: 1,
    };

    await appendRecords(
      f.session,
      {
        kind: "writer",
        by: "tool",
        key: `launched-${task}`,
        data: {
          phase: "launched",
          task,
          path: `.state/worktrees/${task}-1`,
          base,
        },
      },
      f.deps
    );

    if (finished) {
      await appendRecords(
        f.session,
        {
          kind: "writer",
          by: "tool",
          key: `finished-${task}`,
          data: {
            phase: "finished",
            task,
            launch: 1,
            candidate: "c".repeat(40),
          },
        },
        f.deps
      );
    }
  };

  // Runs only the integrate step of `worktree land`; the fixture's Git throws, so only a refusal that precedes every Git call returns.
  const step = async (task: string) => {
    f.lines.length = 0;

    const exit = await main(
      ["worktree", "land", task, "--session", f.session],
      {
        ...f.deps,
        handler: integrate,
      }
    );

    return { exit, ...f.output() };
  };

  const records = () => foldLedger(f.session).records.length;

  return { f, confirm, approve, launched, step, records };
};

test("worktree commit and abort refuse a missing or blank reason before any Git call or record", async () => {
  const { f, records } = await bound();

  try {
    const before = records();

    for (const args of [
      ["commit"],
      ["commit", "--reason", " "],
      ["abort", "T1"],
      ["abort", "T1", "--reason", ""],
    ]) {
      f.lines.length = 0;

      // The fixture's Git throws, so only a refusal that precedes every Git call exits with this reason.
      // oxlint-disable-next-line eslint/no-await-in-loop -- each refusal is observed alone
      const exit = await main(
        ["worktree", ...args, "--session", f.session],
        f.deps
      );

      const { reason } = f.output();

      assert.equal(exit, 1, args.join(" "));
      assert.equal(reason, "invalid-input", args.join(" "));
    }

    assert.equal(records(), before);
  } finally {
    f.cleanup();
  }
});

test("the integrate step refuses an unapproved plan before it reads the candidate or touches Git", async () => {
  const { f, confirm, launched, step, records } = await bound();

  try {
    await confirm();
    await launched("T1", true);

    const before = records();
    const refused = await step("T1");

    assert.equal(refused.exit, 4);
    assert.equal(refused.reason, "missing-approval");
    assert.equal(records(), before);
  } finally {
    f.cleanup();
  }
});

test("the integrate step follows the plan-review config: zero low targets skip approval at low and keep it at medium", async () => {
  const { f, confirm, launched, step } = await bound();

  try {
    skipLowApproval(f);
    await confirm();
    await launched("T1", false);

    for (const [level, reason] of [
      ["medium", "missing-approval"],
      ["low", "no-candidate"],
    ] as const) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- the later level record replaces the earlier one
      await appendRecords(
        f.session,
        {
          kind: "level",
          by: "orchestrator",
          key: `level-${level}`,
          data: { level },
        },
        f.deps
      );

      // oxlint-disable-next-line eslint/no-await-in-loop -- each refusal is observed alone
      const refused = await step("T1");

      assert.equal(refused.exit, 4, level);
      assert.equal(refused.reason, reason, level);
    }
  } finally {
    f.cleanup();
  }
});

test("the integrate step refuses a task with no finished candidate and a second task while one pick is pending, both before Git", async () => {
  const { f, approve, launched, step, records } = await bound();

  try {
    await approve();
    await launched("T1", false);

    const before = records();
    const unfinished = await step("T1");

    assert.equal(unfinished.exit, 4);
    assert.equal(unfinished.reason, "no-candidate");

    // A started pick of T1 holds the integration worktree, so T2 waits even though its candidate is ready.
    await launched("T2", true);
    await appendRecords(
      f.session,
      {
        kind: "integrate",
        by: "tool",
        key: "integrate-started:T1",
        data: { phase: "started", task: "T1", candidate: "c".repeat(40) },
      },
      f.deps
    );

    const blocked = await step("T2");

    assert.equal(blocked.exit, 4);
    assert.equal(blocked.reason, "integration-pending");
    assert.equal(records(), before + 3);

    // A pick that ended leaves no candidate to pick again.
    await appendRecords(
      f.session,
      {
        kind: "integrate",
        by: "tool",
        key: "integrate-done:T1",
        data: { phase: "done", task: "T1", commit: "d".repeat(40) },
      },
      f.deps
    );
    await appendRecords(
      f.session,
      {
        kind: "integrate",
        by: "tool",
        key: "integrate-done:T2",
        data: { phase: "done", task: "T2", commit: "e".repeat(40) },
      },
      f.deps
    );

    const spent = await step("T2");

    assert.equal(spent.exit, 4);
    assert.equal(spent.reason, "no-candidate");
  } finally {
    f.cleanup();
  }
});
