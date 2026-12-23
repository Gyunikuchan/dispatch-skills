import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { canonicalRepositoryRoot } from "../../skills/dispatch/scripts/lib/session.ts";
import {
  defined,
  flag,
  listOf,
  narrow,
  text,
  withFields,
} from "../helpers/guards.ts";
import {
  deliverCommit,
  deliveredPaths,
  ready,
  subject,
} from "./helpers/deliver-fixture.ts";
import { rows, head, tree, gitHook } from "./helpers/delivery-run.ts";

describe("worktree deliver commit hooks", () => {
  it("commits exactly the delivered paths on the caller branch, runs hooks and records the commit", async () => {
    const { r, from, source } = await ready();

    try {
      gitHook(r, "pre-commit", "echo ran > .git/hook-ran");

      fs.writeFileSync(path.join(r.root, "scratch"), "scratch");

      const branch = r.git(["symbolic-ref", "--short", "HEAD"]);

      const result = await deliverCommit(r);

      assert.equal(result.exit, 0, JSON.stringify(result));

      const made = head(r);

      const val = narrow(
        result.value,
        withFields({
          committed: flag,
          commit: text,
          source: text,
          from: text,
          paths: listOf(text),
        })
      );

      assert.deepEqual(
        {
          committed: val.committed,
          commit: val.commit,
          source: val.source,
          from: val.from,
        },
        { committed: true, commit: made, source, from }
      );
      assert.deepEqual(
        val.paths.toSorted(),
        deliveredPaths(r, from, source).toSorted()
      );
      assert.equal(r.git(["rev-parse", `${made}^`]), from);
      assert.equal(r.git(["rev-list", "--count", `${from}..HEAD`]), "1");
      assert.equal(tree(r, made), tree(r, source));
      assert.deepEqual(
        r
          .git([
            "diff-tree",
            "-r",
            "--no-commit-id",
            "--name-only",
            "--no-renames",
            from,
            made,
          ])
          .split("\n")
          .toSorted(),
        deliveredPaths(r, from, source).toSorted()
      );
      assert.equal(r.git(["symbolic-ref", "--short", "HEAD"]), branch);
      assert.equal(r.git(["log", "-1", "--format=%s"]), subject);
      assert.ok(fs.existsSync(path.join(r.root, ".git/hook-ran")));
      assert.equal(
        r.git(["status", "--porcelain", "--untracked-files=no"]),
        ""
      );
      assert.match(r.git(["status", "--porcelain"]), /\?\? scratch/u);
      assert.deepEqual(
        rows(r, "delivered").map((record) => record.data),
        [
          {
            phase: "delivered",
            dest: { path: canonicalRepositoryRoot(r.root), branch },
            from,
            source,
          },
        ]
      );
      assert.deepEqual(
        rows(r, "committed").map((record) => record.data),
        [{ phase: "committed", commit: made, source }]
      );
    } finally {
      r.cleanup();
    }
  });

  it("keeps an edit that a commit hook leaves on a delivered file and records it as differing", async () => {
    const { r, source } = await ready();

    try {
      gitHook(r, "pre-commit", "echo edited >> src/file.ts");

      const result = await deliverCommit(r);

      assert.equal(result.exit, 0, JSON.stringify(result));

      const val = narrow(
        result.value,
        withFields({
          differing: listOf(text),
          warning: text,
          commit: text,
        })
      );

      assert.deepEqual(val.differing, ["src/file.ts"]);
      assert.match(val.warning, /src\/file\.ts/u);
      assert.equal(val.commit, head(r));

      const record = defined(rows(r, "committed")[0], "committed record");

      assert.deepEqual(record.data.differing, ["src/file.ts"]);
      assert.equal(record.data.source, source);
    } finally {
      r.cleanup();
    }
  });
});
