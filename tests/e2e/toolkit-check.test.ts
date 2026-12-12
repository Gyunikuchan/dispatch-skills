import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { foldLedger } from "../../skills/dispatch/scripts/toolkit/ledger.ts";
import { defined } from "../helpers/guards.ts";
import { toolkitRepo } from "./helpers/toolkit-repo.ts";

// The rest of `check run` (evidence, dedup, reuse, waves, affected) runs against the Git model in
// tests/unit/toolkit/check-*.test.ts; this case keeps the real process, index and ignore-rule path.
test("binds evidence to the real tree of the integration worktree, ignoring ignored files and flagging untracked ones", async () => {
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
      evidence["tree"],
      f.git(["rev-parse", "HEAD^{tree}"], f.integration)
    );
    assert.equal(evidence["clean"], true);

    fs.writeFileSync(path.join(f.integration, "ignored"), "ignored");

    const ignored = await f.run(["check", "run", "--criteria", "SC1"]);

    assert.equal(ignored.exit, 0);
    assert.equal(defined(rows().at(-1), "row").data["clean"], true);
    assert.equal(defined(rows().at(-1), "row").data["tree"], evidence["tree"]);

    fs.writeFileSync(path.join(f.integration, "new.txt"), "new");

    const dirty = await f.run(["check", "run", "--criteria", "SC1"]);

    assert.equal(dirty.output.reason, "dirty");
    assert.equal(defined(rows().at(-1), "row").data["clean"], false);
    assert.notEqual(
      defined(rows().at(-1), "row").data["tree"],
      evidence["tree"]
    );
  } finally {
    f.cleanup();
  }
});
