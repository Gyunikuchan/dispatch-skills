import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { defined } from "../helpers/guards.ts";
import { deliverCommit, noCommit, ready } from "./helpers/deliver-fixture.ts";
import { rows, each, tree, refused, gitHook } from "./helpers/delivery-run.ts";
import { ruleFixesUnaffected } from "./helpers/toolkit-repo.ts";

describe("worktree deliver caller index", () => {
  it("refuses without a commit when the caller state changes before the commit", async () => {
    await each(["late-index", "late-head", "late-branch"], async (mode) => {
      const { r } = await ready();

      try {
        const result = await deliverCommit(r, (at) => {
          if (at !== "deliver:before-commit") {
            return;
          }

          if (mode === "late-index") {
            fs.writeFileSync(path.join(r.root, "keep.txt"), "late");
            r.git(["add", "keep.txt"]);
          }

          if (mode === "late-head") {
            r.git(["commit", "-q", "--allow-empty", "-m", "late"]);
          }

          if (mode === "late-branch") {
            r.git(["switch", "-q", "-c", "other"]);
          }
        });

        const reason = defined(
          {
            "late-index": "staged-changes",
            "late-head": "caller-moved",
            "late-branch": "caller-moved",
          }[mode],
          `reason for ${mode}`
        );

        refused(result, reason);
        assert.equal(rows(r, "committed").length, 0);
        noCommit(r);
      } finally {
        r.cleanup();
      }
    });
  });

  it("withdraws its own paths and redelivers when a repair changed the source", async () => {
    const { r, from, source } = await ready();

    try {
      gitHook(r, "pre-commit", "echo blocked >&2; exit 1");
      refused(await deliverCommit(r), "commit-failed");

      fs.rmSync(path.join(r.root, ".git/hooks/pre-commit"));

      // The repair drops one delivered file and rewrites another.
      const w = r.integration;

      fs.rmSync(path.join(w, "bin/blob.bin"));
      fs.writeFileSync(path.join(w, "src/file.ts"), "repaired\n");

      const repaired = await r.run(["worktree", "commit", "--reason", "fix"]);

      assert.equal(repaired.exit, 0, JSON.stringify(repaired));
      await ruleFixesUnaffected(r);

      const next = r.git(["rev-parse", "HEAD"], w);

      assert.notEqual(next, source);

      // The first hook behind the withdraw and its record.
      const stopped = await deliverCommit(r, (point) => {
        if (point === "deliver:after-preserve") {
          throw new Error("stopped");
        }
      });

      assert.equal(stopped.exit, 2, JSON.stringify(stopped));
      assert.equal(rows(r, "withdrawn").length, 1);
      assert.equal(
        r.git(["status", "--porcelain", "--untracked-files=no"]),
        ""
      );

      const again = await deliverCommit(r);

      assert.equal(again.exit, 0, JSON.stringify(again));
      assert.equal(tree(r, "HEAD"), tree(r, next));
      assert.equal(r.git(["rev-parse", "HEAD^"]), from);
      assert.equal(r.git(["rev-list", "--count", `${from}..HEAD`]), "1");
      assert.ok(!fs.existsSync(path.join(r.root, "bin/blob.bin")));
      assert.equal(
        fs.readFileSync(path.join(r.root, "src/file.ts"), "utf-8"),
        "repaired\n"
      );
      assert.equal(
        r.git(["status", "--porcelain", "--untracked-files=no"]),
        ""
      );
      assert.deepEqual(
        rows(r, "withdrawn").map((record) => record.data.source),
        [source]
      );
      assert.equal(rows(r, "deliver-started").length, 2);
      assert.deepEqual(
        rows(r, "committed").map((record) => record.data.source),
        [next]
      );
      assert.equal(
        r.git(["rev-parse", "refs/dispatch/test/delivered-source"]),
        next
      );
    } finally {
      r.cleanup();
    }
  });
});
