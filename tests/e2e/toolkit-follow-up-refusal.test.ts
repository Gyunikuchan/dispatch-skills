import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";

import { writeFiles } from "../helpers/files.ts";
import { caller } from "./helpers/deliver-fixture.ts";
import {
  gitHook,
  head,
  refused,
  succeeds,
  callerCommit,
} from "./helpers/delivery-run.ts";
import {
  REOPEN,
  DROP,
  reopen,
  resumesAt,
  stopAt,
  delivered,
  tweak,
  settle,
  read,
  drop,
  failCommit,
  settled,
  state,
} from "./helpers/follow-up-fixture.ts";
import { DELIVER } from "./helpers/toolkit-repo.ts";

describe("refusals of reopen and drop", { concurrency: true }, () => {
  it("reopen keeps uncommitted edits in the integration checkout that it would overwrite", async () => {
    const { r } = await delivered();

    callerCommit(r, { "src/file.ts": "changed\n" }, "in between");
    writeFiles(r.integration, { "src/file.ts": "stray\n" });

    const source = r.git(["rev-parse", "HEAD"], r.integration);

    refused(await r.run(REOPEN), "integration-dirty");
    assert.equal(r.git(["rev-parse", "HEAD"], r.integration), source);
    assert.equal(read(path.join(r.integration, "src/file.ts")), "stray\n");
    await resumesAt(r, "delivered");
  });

  it("drop refuses while the caller syncs into its work, and works once the sync is finished", async () => {
    const { r } = await delivered();

    await reopen(r);
    await tweak(r, "tweaked\n");
    callerCommit(r, { "src/file.ts": "conflict\n" }, "conflicting work");
    await settle(r);
    refused(await r.run(DELIVER), "sync-conflict");
    refused(await r.run(DROP), "sync-pending");

    writeFiles(r.integration, { "src/file.ts": "resolved\n" });
    r.git(["add", "src/file.ts"], r.integration);
    refused(await r.run(DELIVER), "checks-required");
    await drop(r);
    await resumesAt(r, "delivered");
  });

  it("drop withdraws the files of a failed caller commit only from its branch and a free index", async () => {
    const { r } = await settled();

    await failCommit(r);
    writeFiles(r.root, { "keep.txt": "staged\n" });
    r.git(["add", "keep.txt"]);
    refused(await r.run(DROP), "caller-dirty");
    r.git(["restore", "--staged", "--worktree", "keep.txt"]);
    r.git(["switch", "-q", "-c", "elsewhere"]);
    refused(await r.run(DROP), "caller-moved");
    assert.equal(read(path.join(r.root, "src/file.ts")), "tweaked\n");
  });

  it("drop refuses once the caller holds the commit of a delivery that stopped before it was recorded", async () => {
    const { r } = await settled();

    await stopAt(r, DELIVER, "deliver:after-commit");

    const before = caller(r);

    refused(await r.run(DROP), "undelivered");
    assert.deepEqual(caller(r), before);
  });

  it("drop refuses while the caller holds a commit that a hook changed, and works after the user reverts it", async () => {
    const { r, before } = await settled();

    gitHook(
      r,
      "post-commit",
      "[ -f .git/hooked ] && exit 0\n: > .git/hooked\necho hooked >> src/file.ts && git commit -qa --amend --no-edit"
    );
    refused(await r.run(DELIVER), "commit-differs");

    const made = head(r);
    const { exit, output } = await r.run(DROP);

    refused({ exit, output }, "undelivered");
    assert.ok(output.summary.includes(made), output.summary);
    assert.equal(head(r), made);

    r.git(["revert", "--no-edit", made]);

    const reverted = head(r);

    await drop(r);
    assert.equal(head(r), reverted);
    assert.equal(read(path.join(r.root, "src/file.ts")), "delivered\n");
    assert.equal(r.git(["status", "--porcelain"]), "");
    assert.equal(JSON.stringify(await state(r)), before);

    // The withdrawn delivery leaves nothing that stops the next one.
    await reopen(r);
    await tweak(r, "second try\n");
    await settle(r);
    await succeeds(r, DELIVER);
    assert.equal(r.git(["rev-parse", "HEAD^"]), reverted);
  });
});
