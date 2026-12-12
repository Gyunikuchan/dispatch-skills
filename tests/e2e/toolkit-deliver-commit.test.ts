import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { flag, narrow, text, withFields } from "../helpers/guards.ts";
import {
  deliverCommit,
  head,
  ready,
  refused,
  rows,
  stopAt,
  tree,
} from "./helpers/deliver-fixture.ts";

describe("worktree deliver landing recovery", () => {
  it("merges a commit that Git made before the stop and lands it as a no-op without a second commit", async () => {
    const { r, from, source } = await ready();

    try {
      const stopped = await deliverCommit(r, stopAt("deliver:after-commit"));

      assert.equal(stopped.exit, 2, JSON.stringify(stopped));

      const made = head(r);

      refused(await deliverCommit(r), "checks-required");
      assert.equal(head(r), made);

      // The merged tree needs its own check evidence before it lands.
      const checkRun = await r.run(["check", "run"]);

      assert.equal(checkRun.exit, 0, JSON.stringify(checkRun));

      const retry = await deliverCommit(r);

      assert.equal(retry.exit, 0, JSON.stringify(retry));

      const val = narrow(
        retry.value,
        withFields({ committed: flag, noop: flag, commit: text })
      );

      assert.deepEqual(
        { committed: val.committed, noop: val.noop, commit: val.commit },
        { committed: false, noop: true, commit: made }
      );
      assert.equal(r.git(["rev-list", "--count", `${from}..HEAD`]), "1");
      assert.equal(tree(r, "HEAD"), tree(r, source));
      assert.equal(rows(r, "committed").length, 0);
    } finally {
      r.cleanup();
    }
  });
});
