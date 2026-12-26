import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import {
  defined,
  listOf,
  narrow,
  text,
  withFields,
} from "../helpers/guards.ts";
import {
  deliverCommit,
  deliveredPaths,
  noCommit,
  ready,
} from "./helpers/deliver-fixture.ts";
import { rows, head, tree, refused, gitHook } from "./helpers/delivery-run.ts";

describe("worktree deliver commit hooks", { concurrency: true }, () => {
  it("keeps the integration worktree and commits once after a failed commit hook leaves the delivered paths unstaged and the user stages them", async () => {
    const { r, from, source } = await ready();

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

    // The user stages the delivered paths, so the index holds the source tree already.
    r.git(["add", "-A", "--", ...deliveredPaths(r, from, source)]);

    const again = await deliverCommit(r);

    assert.equal(again.exit, 0, JSON.stringify(again));
    assert.equal(tree(r, "HEAD"), tree(r, source));
    assert.equal(r.git(["rev-list", "--count", `${from}..HEAD`]), "1");
    assert.equal(rows(r, "delivered").length, 1);
    assert.equal(rows(r, "committed").length, 1);
  });

  it("refuses, names the commit and records no landing when a hook moves the caller or changes the commit", async () => {
    const { r, from } = await ready();

    const hooked = async (body: string, reason: string) => {
      gitHook(
        r,
        "post-commit",
        `[ -f .git/hooked ] && exit 0\n: > .git/hooked\n${body}`
      );

      const result = await deliverCommit(r);

      refused(result, reason);

      const made = head(r);

      assert.notEqual(made, from);
      assert.match(JSON.stringify(result.output), new RegExp(made, "u"));
      assert.equal(rows(r, "committed").length, 0);

      // The record names every commit that the caller took, because a later sync and the page count them as delivered work.
      if (reason === "commit-differs") {
        assert.deepEqual(
          defined(rows(r, "commit-differs").at(-1), "differing commit record")
            .data.commits,
          r.git(["rev-list", "--reverse", `${from}..HEAD`]).split("\n")
        );
      }

      // The commit goes and the written paths stay, as after a stop before the commit.
      fs.rmSync(path.join(r.root, ".git/hooked"));
      r.git(["switch", "-q", "main"]);
      r.git(["reset", "-q", from]);
      fs.rmSync(path.join(r.root, "extra.txt"), { force: true });

      return JSON.stringify(result.output);
    };

    await hooked("git switch -q -c other", "caller-moved");

    const amended = await hooked(
      "echo extra > extra.txt && git add extra.txt && git commit -q --amend --no-edit",
      "commit-differs"
    );

    assert.match(amended, /extra\.txt/u);
    await hooked("git commit -q --allow-empty -m other", "commit-differs");
  });

  it("keeps an edit that a commit hook leaves on a delivered file and records it as differing", async () => {
    const { r, source } = await ready();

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
  });
});
