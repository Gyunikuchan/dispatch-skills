import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { deliverCommit, noCommit, ready } from "./helpers/deliver-fixture.ts";
import {
  rows,
  each,
  head,
  tree,
  refused,
  gitHook,
} from "./helpers/delivery-run.ts";

describe("worktree deliver commit hooks, refusals and failures", () => {
  it("refuses and names the commit when a hook moves the caller to another branch", async () => {
    const { r } = await ready();

    try {
      gitHook(r, "post-commit", "git switch -q -c other");

      const result = await deliverCommit(r);

      refused(result, "caller-moved");
      assert.match(
        JSON.stringify(result.output),
        new RegExp(r.git(["rev-parse", "other"]), "u")
      );
      assert.equal(rows(r, "committed").length, 0);
    } finally {
      r.cleanup();
    }
  });

  it("keeps the integration worktree and commits once after a failed commit hook leaves the delivered paths unstaged", async () => {
    const { r, from, source } = await ready();

    try {
      gitHook(r, "pre-commit", "echo blocked >&2; exit 1");

      const staged = r.git(["write-tree"]);

      refused(await deliverCommit(r), "commit-failed");
      assert.equal(head(r), from);
      assert.equal(r.git(["write-tree"]), staged);
      assert.equal(r.git(["diff", "--cached", "--name-only"]), "");
      assert.equal(
        fs.readFileSync(path.join(r.root, "src/file.ts"), "utf-8"),
        "final\n"
      );
      assert.equal(rows(r, "committed").length, 0);
      noCommit(r);

      const cleaned = await r.run(["worktree", "cleanup"]);

      assert.ok(fs.existsSync(r.integration), JSON.stringify(cleaned));

      fs.rmSync(path.join(r.root, ".git/hooks/pre-commit"));

      const again = await deliverCommit(r);

      assert.equal(again.exit, 0, JSON.stringify(again));
      assert.equal(tree(r, "HEAD"), tree(r, source));
      assert.equal(r.git(["rev-list", "--count", `${from}..HEAD`]), "1");
      assert.equal(rows(r, "delivered").length, 1);
      assert.equal(rows(r, "committed").length, 1);
    } finally {
      r.cleanup();
    }
  });

  it("refuses commit-differs and records no landing when a hook changes the commit", async () => {
    await each(["tree", "parent"], async (mode) => {
      const { r, from } = await ready();

      try {
        if (mode === "tree") {
          gitHook(
            r,
            "post-commit",
            "[ -f .git/amended ] && exit 0\necho extra > extra.txt && git add extra.txt && : > .git/amended && git commit -q --amend --no-edit"
          );
        } else {
          gitHook(
            r,
            "post-commit",
            "[ -f .git/extra ] && exit 0\n: > .git/extra && git commit -q --allow-empty -m other"
          );
        }

        const result = await deliverCommit(r);

        refused(result, "commit-differs");

        const made = head(r);

        assert.notEqual(made, from);
        assert.match(JSON.stringify(result.output), new RegExp(made, "u"));

        if (mode === "tree") {
          assert.match(JSON.stringify(result.output), /extra\.txt/u);
        }

        assert.equal(rows(r, "committed").length, 0);
      } finally {
        r.cleanup();
      }
    });
  });
});
