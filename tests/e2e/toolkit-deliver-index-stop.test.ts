import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { crashAt } from "../helpers/session-call.ts";
import {
  deliverCommit,
  deliveredPaths,
  ready,
} from "./helpers/deliver-fixture.ts";
import { tree } from "./helpers/delivery-run.ts";

describe("worktree deliver caller index, stop before the commit", () => {
  it("completes a delivery whose index still holds the staged source after a stop before the commit", async () => {
    const { r, from, source } = await ready();

    try {
      const stopped = await deliverCommit(r, crashAt("deliver:before-commit"));

      assert.equal(stopped.exit, 2, JSON.stringify(stopped));

      r.git(["add", "-A", "--", ...deliveredPaths(r, from, source)]);

      const retry = await deliverCommit(r);

      assert.equal(retry.exit, 0, JSON.stringify(retry));
      assert.equal(r.git(["rev-list", "--count", `${from}..HEAD`]), "1");
      assert.equal(tree(r, "HEAD"), tree(r, source));
    } finally {
      r.cleanup();
    }
  });
});
