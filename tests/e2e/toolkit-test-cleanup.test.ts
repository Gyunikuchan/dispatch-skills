import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { foldLedger } from "../../skills/dispatch/scripts/toolkit/ledger.ts";
import { rowsOf } from "../../skills/dispatch/scripts/toolkit/records.ts";
import { defined, narrow, text, withFields } from "../helpers/guards.ts";
import { planSource, toolkitRepo } from "./helpers/toolkit-repo.ts";

const target = "tests/step.test.ts";

const source = planSource.replace(
  "#### [MODIFY] src/file.ts",
  `#### [MODIFY] src/file.ts\n- Purpose: implements behavior.\n#### [NEW] ${target}`
);

assert.notEqual(source, planSource, "the changed file heading is in the plan");

const isPath = withFields({ path: text });

// The unit tier covers the other payloads on the Git model; real Git proves here that the trailer it stores survives the round trip.
test("an interrupted test cleanup commit with an overlong explicit reason records the header form on retry without --reason and without a second commit", async () => {
  const r = await toolkitRepo(source);

  try {
    await r.level();

    const made = await r.run(["worktree", "create", "T1"]);

    assert.equal(made.output.ok, true, JSON.stringify(made));

    const writer = path.join(r.session, narrow(made.value, isPath).path);

    fs.mkdirSync(path.join(writer, "tests"), { recursive: true });
    fs.writeFileSync(path.join(writer, target), "step\n");

    const landed = await r.run(["worktree", "land", "T1"]);

    assert.equal(landed.exit, 0, JSON.stringify(landed.output));

    const payload = path.join(r.session, "cleanup.json");

    fs.writeFileSync(payload, JSON.stringify({ deleted: 2, merged: 1 }));

    const before = r.git(["rev-parse", "HEAD"], r.integration);

    fs.rmSync(path.join(r.integration, target));

    const crashed = await r.run(
      [
        "worktree",
        "commit",
        "--reason",
        `remove  step tests ${"x".repeat(100)}`,
        "--test-cleanup",
        payload,
      ],
      (point) => {
        if (point === "commit:after-commit") {
          throw new Error("crash");
        }
      }
    );

    assert.equal(crashed.exit, 2);

    const head = r.git(["rev-parse", "HEAD"], r.integration);

    assert.equal(r.git(["rev-parse", "HEAD^"], r.integration), before);

    const lines = r
      .git(["log", "-1", "--format=%B"], r.integration)
      .split(/\r?\n/u);

    assert.ok(lines.every((line) => line.length <= 100));

    const retried = await r.run([
      "worktree",
      "commit",
      "--test-cleanup",
      payload,
    ]);

    assert.equal(retried.output.ok, true, JSON.stringify(retried));
    assert.equal(r.git(["rev-parse", "HEAD"], r.integration), head);

    const recorded = rowsOf(foldLedger(r.session), "integrate", "test-cleanup");

    assert.equal(recorded.length, 1);

    const { data } = defined(recorded[0], "cleanup record");

    assert.equal(data.from, before);
    assert.equal(data.reason, `remove step tests ${"x".repeat(67)}`);
  } finally {
    r.cleanup();
  }
});
