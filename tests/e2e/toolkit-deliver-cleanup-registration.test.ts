import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { narrow } from "../helpers/guards.ts";
import {
  cleanupGuard,
  createdGuard,
  prepared,
  registered,
} from "./helpers/deliver-fixture.ts";
import { toolkitRepo } from "./helpers/toolkit-repo.ts";

describe("toolkit delivery cleanup registration", () => {
  it("finishes deregistration after an interrupted directory removal", async () => {
    const r = await toolkitRepo();

    try {
      await r.level();

      const made = await r.run(["worktree", "create", "T1"]);

      const madeValue = narrow(made.value, createdGuard);

      const relative = madeValue.path;

      const writer = path.join(r.session, relative);

      fs.writeFileSync(path.join(writer, "src/file.ts"), "preserved\n");

      const abandoned = await r.run([
        "worktree",
        "abandon",
        "T1",
        "--reason",
        "preserve snapshot",
      ]);

      assert.equal(abandoned.exit, 0);

      const closed = await r.run(["worktree", "close", "--reason", "stop"]);

      assert.equal(closed.exit, 0);

      fs.rmSync(writer, { recursive: true, force: true });
      assert.ok(registered(r, writer));

      const cleaned = await r.run(["worktree", "cleanup"]);

      assert.equal(cleaned.exit, 0, JSON.stringify(cleaned));
      assert.ok(narrow(cleaned.value, cleanupGuard).removed.includes(relative));
      assert.ok(!registered(r, writer));
    } finally {
      r.cleanup();
    }
  });

  // NOTE: the Git model has no junctions, so the unit cleanup tests cover the preservation skip and this row covers the real link.
  it("removes a merged writer without following an ignored junction", async () => {
    const { r, writer } = await prepared();

    try {
      const target = path.join(r.session, "link-target");

      fs.writeFileSync(path.join(writer, "src/file.ts"), "later\n");
      fs.mkdirSync(target);
      fs.writeFileSync(path.join(target, "keep"), "keep");
      fs.symlinkSync(target, path.join(writer, "ignored"), "junction");

      const cleaned = await r.run(["worktree", "cleanup"]);

      assert.equal(cleaned.exit, 0);
      assert.ok(!fs.existsSync(writer));
      assert.ok(!JSON.stringify(cleaned.value).includes("unpreserved"));
      assert.equal(fs.readFileSync(path.join(target, "keep"), "utf-8"), "keep");
    } finally {
      r.cleanup();
    }
  });
});
