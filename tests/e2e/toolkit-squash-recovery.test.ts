import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  each,
  refused,
  rows,
  callerCommit,
  resume,
} from "./helpers/delivery-run.ts";
import {
  DROP,
  resumesAt,
  SQUASH,
  squash,
  stopAt,
  twice,
} from "./helpers/follow-up-fixture.ts";

// A file of its own, because the time budget is per file and this test repeats the whole squash.
describe("recovery of a stopped squash", { concurrency: true }, () => {
  it("finishes or restarts after a stop at each step, and ends with one new commit", async () => {
    await each(["after-ref", "after-start", "after-move"], async (point) => {
      const { r, first, second } = await twice();
      const before = await resume(r);

      await stopAt(r, SQUASH, `squash:${point}`);
      assert.deepEqual(
        await resume(r),
        point === "after-ref"
          ? before
          : {
              next: "continue",
              reason: "move-pending",
              action: "worktree squash",
              guide: "references/follow-up.md",
            }
      );

      let top: string | undefined;

      if (point === "after-move") {
        refused(await r.run(DROP), "move-pending");
        top = callerCommit(r, { "other.txt": "other\n" }, "on top");
        r.git(["switch", "-q", "-c", "elsewhere", first]);
      }

      const { commit, ref } = await squash(r);

      assert.equal(r.git(["rev-parse", "main"]), top ?? commit);
      assert.equal(
        r.git(["rev-list", "--count", `${first}^..main`]),
        top === undefined ? "1" : "2"
      );
      assert.equal(r.git(["rev-parse", ref]), second);
      assert.equal(rows(r, "squashed").length, 1);
      await resumesAt(r, "delivered");
    });
  });
});
