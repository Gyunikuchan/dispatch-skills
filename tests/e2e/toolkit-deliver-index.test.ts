import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { defined } from "../helpers/guards.ts";
import {
  deliverCommit,
  each,
  gitHook,
  head,
  noCommit,
  ready,
  refused,
  rows,
  tree,
} from "./helpers/deliver-fixture.ts";
import { ruleFixesUnaffected } from "./helpers/toolkit-repo.ts";

describe("worktree deliver caller index", () => {
  it("refuses without a commit when the caller state blocks it", async () => {
    await each(
      ["staged-edit", "late-index", "late-head", "late-branch"],
      async (mode) => {
        const { r } = await ready();

        try {
          const file = path.join(r.root, "src/file.ts");

          if (mode === "staged-edit") {
            fs.writeFileSync(file, "different");
            r.git(["add", "src/file.ts"]);
          }

          const before = head(r);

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
              "staged-edit": "caller-dirty",
              "late-index": "staged-changes",
              "late-head": "caller-moved",
              "late-branch": "caller-moved",
            }[mode],
            `reason for ${mode}`
          );

          refused(result, reason);
          assert.equal(rows(r, "committed").length, 0);
          noCommit(r);

          if (!mode.startsWith("late-")) {
            assert.equal(head(r), before);
            assert.equal(rows(r, "delivered").length, 0);
          }
        } finally {
          r.cleanup();
        }
      }
    );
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
        rows(r, "withdrawn").map((record) => record.data["source"]),
        [source]
      );
      assert.equal(rows(r, "deliver-started").length, 2);
      assert.deepEqual(
        rows(r, "committed").map((record) => record.data["source"]),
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
