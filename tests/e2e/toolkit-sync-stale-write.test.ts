import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { crashAt } from "../helpers/session-call.ts";
import { rows, tree, refused } from "./helpers/delivery-run.ts";
import {
  prepared,
  integrationHead,
  callerCommit,
  resolveInIntegration,
  checked,
  noteSyncReview,
} from "./helpers/sync-fixture.ts";
import { deliver, ruleFixesUnaffected } from "./helpers/toolkit-repo.ts";

describe("stale caller write through a sync", () => {
  it("leaves a stale uncommitted write in the caller through a conflicting sync and withdraws it only when landing", async () => {
    const r = await prepared();

    try {
      const stopped = await deliver(r, crashAt("deliver:before-commit"));

      assert.equal(stopped.exit, 2, JSON.stringify(stopped));

      // The integration moves on with a path that the earlier write did not cover.
      fs.writeFileSync(path.join(r.integration, "keep.txt"), "integration\n");

      const fixed = await r.run(["worktree", "commit", "--reason", "fix"]);

      assert.equal(fixed.exit, 0, JSON.stringify(fixed));

      const moved = callerCommit(r, { "keep.txt": "caller\n" });

      const edited = () =>
        fs.readFileSync(path.join(r.root, "src/file.ts"), "utf-8");

      const result = await deliver(r);

      refused(result, "sync-conflict");
      assert.equal(edited(), "delivered\n");
      assert.equal(r.git(["diff", "--name-only"]), "src/file.ts");
      assert.equal(rows(r, "withdrawn").length, 0);
      assert.equal(rows(r, "deliver-started").length, 1);

      resolveInIntegration(r, { "keep.txt": "resolved\n" });
      refused(await deliver(r), "checks-required");
      assert.equal(edited(), "delivered\n");
      assert.equal(rows(r, "withdrawn").length, 0);

      await checked(r);
      await ruleFixesUnaffected(r);
      await noteSyncReview(r, r.session, integrationHead(r));

      const landed = await deliver(r);

      assert.equal(landed.exit, 0, JSON.stringify(landed));
      assert.equal(rows(r, "withdrawn").length, 1);
      assert.equal(r.git(["rev-parse", "HEAD^"]), moved);
      assert.equal(tree(r, "HEAD"), tree(r, integrationHead(r), r.integration));
      assert.equal(
        r.git(["status", "--porcelain", "--untracked-files=no"]),
        ""
      );
    } finally {
      r.cleanup();
    }
  });
});
