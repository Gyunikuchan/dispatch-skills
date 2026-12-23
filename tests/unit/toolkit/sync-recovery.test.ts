import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { rowsOf } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { checkRepo } from "./helpers/check-fixture.ts";

const DELIVER = ["worktree", "deliver", "--message", "deliver the increment"];

test("a rerun refuses recovery-blocked, records no sync and keeps the caller when the integration HEAD moved after the sync started", async () => {
  const r = await checkRepo();

  try {
    const opened = await r.run(["check", "run"]);

    assert.equal(opened.exit, 0, JSON.stringify(opened));

    const start = await r.gitOut(["rev-parse", "HEAD"], r.integration);

    fs.writeFileSync(path.join(r.root, "other.txt"), "changed\n");

    const to = r.git.commit(r.root, "caller change");

    await appendRecords(
      r.session,
      {
        kind: "integrate",
        by: "tool",
        data: { phase: "sync-started", from: start, to, head: start },
      },
      r.deps
    );

    // The integration moves on after the sync recorded its start; the model never holds a merge, so none is in progress.
    r.git.commit(r.integration, "other");
    r.git.fail((args) => args.includes("MERGE_HEAD"), { exit: 1 });
    r.git.fail((args) => args.includes("--diff-filter=U"), { exit: 0 });

    const blocked = await r.run(DELIVER);

    assert.equal(blocked.exit, 4, JSON.stringify(blocked));
    assert.equal(blocked.output.reason, "recovery-blocked");
    assert.equal(
      rowsOf(foldLedger(r.session), "integrate", "synced").length,
      0
    );
  } finally {
    r.cleanup();
  }
});
