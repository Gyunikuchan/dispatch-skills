import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { narrow } from "../helpers/guards.ts";
import {
  rows,
  deliveredGuard,
  prepared,
  head,
  integrationHead,
  tree,
  callerCommit,
  callerState,
  deliver,
  refused,
  parentsOf,
  checked,
} from "./helpers/sync-fixture.ts";

describe("caller sync into integration", () => {
  it("merges a new caller commit into integration, leaves the caller unchanged and lands on the new base", async () => {
    const r = await prepared();

    try {
      const start = head(r);
      const before = integrationHead(r);
      const moved = callerCommit(r, { "other.txt": "changed\n" });

      // An uncommitted edit on a path that the delivery does not touch.
      fs.writeFileSync(path.join(r.root, "keep.txt"), "user edit\n");

      const caller = callerState(r);
      const result = await deliver(r);

      refused(result, "checks-required");
      assert.deepEqual(callerState(r), caller);

      const merged = integrationHead(r);

      assert.deepEqual(parentsOf(r, merged), [merged, before, moved]);
      assert.equal(r.git(["show", `${merged}:other.txt`]), "changed");
      assert.equal(r.git(["show", `${merged}:src/file.ts`]), "delivered");
      assert.deepEqual(
        rows(r, "sync-started").map((row) => row.data),
        [{ phase: "sync-started", from: start, to: moved, head: before }]
      );
      assert.deepEqual(
        rows(r, "synced").map((row) => row.data),
        [
          {
            phase: "synced",
            from: start,
            to: moved,
            head: before,
            merge: merged,
          },
        ]
      );
      assert.equal(rows(r, "deliver-started").length, 0);
      assert.equal(rows(r, "delivered").length, 0);

      await checked(r);

      const landed = await deliver(r);

      assert.equal(landed.exit, 0, JSON.stringify(landed));

      const val = narrow(landed.value, deliveredGuard);

      assert.equal(val.committed, true);
      assert.equal(val.from, moved);
      assert.equal(val.source, merged);
      assert.equal(r.git(["rev-parse", "HEAD^"]), moved);
      assert.equal(tree(r, "HEAD"), tree(r, merged, r.integration));
      assert.equal(
        fs.readFileSync(path.join(r.root, "keep.txt"), "utf-8"),
        "user edit\n"
      );
    } finally {
      r.cleanup();
    }
  });

  it("syncs again when the caller moves a second time before landing", async () => {
    const r = await prepared();

    try {
      const start = head(r);
      const first = callerCommit(r, { "other.txt": "one\n" });

      refused(await deliver(r), "checks-required");

      const second = callerCommit(r, { "second.txt": "two\n" });

      refused(await deliver(r), "checks-required");

      assert.deepEqual(
        rows(r, "synced").map((row) => [row.data["from"], row.data["to"]]),
        [
          [start, first],
          [first, second],
        ]
      );

      const merged = integrationHead(r);

      assert.deepEqual(parentsOf(r, merged).slice(2), [second]);

      await checked(r);

      const landed = await deliver(r);

      assert.equal(landed.exit, 0, JSON.stringify(landed));
      assert.equal(r.git(["rev-parse", "HEAD^"]), second);
      assert.equal(r.git(["show", "HEAD:other.txt"]), "one");
      assert.equal(r.git(["show", "HEAD:second.txt"]), "two");
    } finally {
      r.cleanup();
    }
  });
});
