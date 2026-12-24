import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { crashAt } from "../helpers/session-call.ts";
import { deliverCommit, noCommit, ready } from "./helpers/deliver-fixture.ts";
import { rows, tree, refused, gitHook } from "./helpers/delivery-run.ts";
import { ruleFixesUnaffected } from "./helpers/toolkit-repo.ts";

describe("worktree deliver caller index", { concurrency: true }, () => {
  it("refuses without a commit when the caller state changes before the commit", async () => {
    const { r } = await ready();

    const refusesAt = async (
      moved: readonly string[],
      reason: string,
      undo?: readonly string[]
    ) => {
      const result = await deliverCommit(r, (at) => {
        if (at === "deliver:before-commit") {
          r.git([...moved]);
        }
      });

      refused(result, reason);
      assert.equal(rows(r, "committed").length, 0);
      noCommit(r);

      if (undo) {
        r.git([...undo]);
      }
    };

    try {
      fs.writeFileSync(path.join(r.root, "keep.txt"), "late");
      await refusesAt(["add", "keep.txt"], "staged-changes", ["reset", "-q"]);
      await refusesAt(["switch", "-q", "-c", "other"], "caller-moved", [
        "switch",
        "-q",
        "main",
      ]);
      await refusesAt(
        ["commit", "-q", "--allow-empty", "-m", "late"],
        "caller-moved"
      );
    } finally {
      r.cleanup();
    }
  });

  it("keeps a caller edit on a delivered path, then withdraws its own paths and redelivers when a repair changed the source", async () => {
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

      const file = path.join(r.root, "src/file.ts");

      fs.writeFileSync(file, "mine\n");

      const edited = await deliverCommit(r);

      refused(edited, "caller-dirty");
      assert.match(JSON.stringify(edited.output), /src\/file\.ts/u);
      assert.equal(fs.readFileSync(file, "utf-8"), "mine\n");
      assert.ok(
        fs.existsSync(path.join(r.root, "bin/blob.bin")),
        "no other delivered path was changed"
      );
      assert.equal(rows(r, "withdrawn").length, 0);
      fs.writeFileSync(file, "final\n");

      // The first hook behind the withdraw and its record.
      const stopped = await deliverCommit(r, crashAt("deliver:after-preserve"));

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
      assert.equal(fs.readFileSync(file, "utf-8"), "repaired\n");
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
