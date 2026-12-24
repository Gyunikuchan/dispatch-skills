import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { foldLedger } from "../../skills/dispatch/scripts/toolkit/ledger.ts";
import { defined } from "../helpers/guards.ts";
import { crashAt } from "../helpers/session-call.ts";
import { toolkitRepo } from "./helpers/toolkit-repo.ts";

// The rest of `check run` (evidence, reuse, mutation, waivers) runs against the Git model in
// tests/unit/toolkit/check-*.test.ts; this case keeps the real process, index and ignore-rule path.
test("binds evidence to the real tree of the integration worktree, ignoring ignored files and refusing untracked ones", async () => {
  const f = await toolkitRepo();

  try {
    const first = await f.run(["check", "run"]);

    assert.equal(first.exit, 0);
    assert.equal(first.output.ok, true);

    const rows = () => foldLedger(f.session).records;

    assert.equal(
      f.git(["branch", "--show-current"], f.integration),
      "dispatch/test/integration"
    );

    const evidence = defined(
      rows().find((row) => row.kind === "evidence"),
      "evidence"
    ).data;

    assert.equal(
      evidence.tree,
      f.git(["rev-parse", "HEAD^{tree}"], f.integration)
    );
    assert.equal(evidence.clean, true);

    fs.writeFileSync(path.join(f.integration, "ignored"), "ignored");

    const ignored = await f.run(["check", "run"]);

    assert.equal(ignored.exit, 0);

    const last = defined(rows().at(-1), "row");

    assert.equal(last.kind, "evidence");
    assert.equal(last.data.clean, true);
    assert.equal(last.data.tree, evidence.tree);

    fs.writeFileSync(path.join(f.integration, "new.txt"), "new");

    const count = rows().length;
    const dirty = await f.run(["check", "run"]);

    assert.equal(dirty.output.reason, "integration-dirty");
    assert.equal(rows().length, count);
  } finally {
    f.cleanup();
  }
});

test("moves an unused checkout to a moved caller once, also after a stop between the branch move and its record", async () => {
  const f = await toolkitRepo();

  try {
    const commitCaller = (name: string) => {
      fs.writeFileSync(path.join(f.root, name), name);
      f.git(["add", name]);
      f.git(["commit", "-m", name]);

      return f.git(["rev-parse", "HEAD"]);
    };

    const openings = () =>
      foldLedger(f.session).records.flatMap((row) =>
        row.kind === "integrate" && row.data.phase === "opened"
          ? [row.data.base]
          : []
      );

    await f.run(["check", "run"]);

    const moved = commitCaller("first.txt");

    const stopped = await f.run(
      ["check", "run"],
      crashAt("refresh:after-move")
    );

    assert.equal(stopped.exit, 2);
    assert.equal(f.git(["rev-parse", "HEAD"], f.integration), moved);
    assert.equal(openings().length, 1);

    const rerun = await f.run(["check", "run"]);

    assert.equal(rerun.output.ok, true);
    assert.equal(openings().length, 2);
    assert.equal(openings().at(-1), moved);

    await f.run(["check", "run"]);

    assert.equal(openings().length, 2);
  } finally {
    f.cleanup();
  }
});
