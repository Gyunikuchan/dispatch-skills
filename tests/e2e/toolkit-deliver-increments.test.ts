import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { deliverCommit, each, ready } from "./helpers/deliver-fixture.ts";

describe("worktree deliver increments and cleanup", () => {
  it("removes owned worktrees after a landing and after an interrupted cleanup leaves a remnant", async () => {
    await each(["plain", "remnant"], async (mode) => {
      const { r } = await ready();

      try {
        const landed = await deliverCommit(r);

        assert.equal(landed.exit, 0);

        if (mode === "remnant") {
          r.git(["worktree", "remove", "--force", r.integration]);
          fs.mkdirSync(r.integration);
          fs.writeFileSync(
            path.join(r.integration, "interrupted.tmp"),
            "left over"
          );
        }

        const cleaned = await r.run(["worktree", "cleanup"]);

        assert.equal(cleaned.exit, 0, JSON.stringify(cleaned));
        assert.ok(!fs.existsSync(r.integration));
        assert.equal(
          r.git(["branch", "--list", "dispatch/test/integration"]),
          ""
        );
      } finally {
        r.cleanup();
      }
    });
  });
});
