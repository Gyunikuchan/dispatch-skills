import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { prepared } from "./helpers/deliver-fixture.ts";

describe("toolkit delivery cleanup registration", () => {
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
