import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { appendRecords } from "../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import { writeFiles } from "../helpers/files.ts";
import { narrow } from "../helpers/guards.ts";
import { INTEGRATION_PATH } from "../helpers/ledger-setup.ts";
import { writeStory } from "../helpers/story.ts";
import { caller, deliveredPaths } from "./helpers/deliver-fixture.ts";
import {
  deliveredGuard,
  each,
  head,
  refused,
  rows,
  tree,
  succeeds,
  resume,
  callerCommit,
} from "./helpers/delivery-run.ts";
import {
  REOPEN,
  DROP,
  reopen,
  ruleUnaffected,
  resumesAt,
  rejects,
  stopAt,
  delivered,
  finished,
  tweak,
  read,
  settle,
} from "./helpers/follow-up-fixture.ts";
import { DELIVER, ruleFixesUnaffected } from "./helpers/toolkit-repo.ts";

describe("follow-up of a delivered session", { concurrency: true }, () => {
  it("starts at the caller's branch after cleanup, and cannot land before its change, checks and story", async () => {
    const { r } = await finished();

    await resumesAt(r, "complete");
    assert.ok(!fs.existsSync(r.integration));
    refused(
      await r.run(["worktree", "commit", "--reason", "more"]),
      "reopen-required"
    );

    const other = callerCommit(r, { "other.txt": "other\n" }, "unrelated work");

    writeFiles(r.root, { "keep.txt": "caller edit\n", ignored: "ignored\n" });

    const before = caller(r);
    const reopened = await reopen(r);

    assert.deepEqual(reopened, {
      path: INTEGRATION_PATH,
      followUp: 1,
      base: other,
      included: [],
      others: [{ commit: other, reason: "unrelated work" }],
      othersTotal: 1,
    });
    assert.deepEqual(caller(r), before);
    assert.equal(tree(r, "HEAD", r.integration), tree(r, other));
    assert.deepEqual(await resume(r), {
      next: "continue",
      reason: "follow-up-empty",
      action: "worktree commit",
      guide: "references/follow-up.md",
    });
    refused(await r.run(DELIVER), "follow-up-empty");
    assert.deepEqual(await reopen(r), { ...reopened, reused: true });

    await tweak(r, "tweaked\n");
    assert.deepEqual(await resume(r), {
      next: "continue",
      reason: "checks-pending",
      action: "check run",
      guide: "references/follow-up.md",
    });
    refused(await r.run(DELIVER), "checks-required");
    await ruleFixesUnaffected(r);
    await writeStory(r, { updates: [] });
    refused(await r.run(DELIVER), "story-required");
  });

  it("lands as one commit on top of an unrelated one, and keeps the caller's own edits", async () => {
    const { r } = await finished();

    const other = callerCommit(
      r,
      {
        "other.txt": "other\n",
        "src/file.ts": "delivered\nand theirs\n",
      },
      "unrelated work"
    );

    writeFiles(r.root, { "keep.txt": "caller edit\n", ignored: "ignored\n" });

    const before = caller(r);

    await reopen(r);
    await tweak(r, "tweaked\n");
    await settle(r);
    await resumesAt(r, "delivery-pending");

    const { committed, commit } = narrow(
      await succeeds(r, DELIVER),
      deliveredGuard
    );

    assert.equal(committed, true);
    assert.equal(head(r), commit);
    assert.equal(r.git(["rev-parse", "HEAD^"]), other);
    assert.deepEqual(deliveredPaths(r, other, commit), ["src/file.ts"]);
    assert.deepEqual(caller(r).keep, before.keep);
    assert.equal(read(path.join(r.root, "ignored")), "ignored\n");
    await resumesAt(r, "delivered");
    await succeeds(r, ["report", "render"]);

    const page = read(path.join(r.session, "work.walkthrough.html")) ?? "";

    const [first, second] = [`${other}^`, commit].map((name) =>
      r.git(["rev-parse", "--short=12", name])
    );

    assert.ok(page.includes("Updated since the first version"));
    assert.ok(page.includes("Other commits also changed this file"));
    assert.ok(page.includes(`git revert ${second} ${first}<`));

    const again = await reopen(r);

    assert.equal(again.followUp, 2);
  });

  it("lands as a no-op when it holds named commits only, which no later follow-up can name again", async () => {
    const { r } = await delivered();
    const first = head(r);
    const older = r.git(["rev-parse", "HEAD^"]);

    const named = callerCommit(
      r,
      {
        "src/file.ts": "by hand\n",
      },
      "fix by hand"
    );

    const later = callerCommit(r, { "other.txt": "other\n" }, "unrelated work");
    r.git(["switch", "-q", "-c", "side", first]);
    const side = callerCommit(r, { "side.txt": "side\n" }, "side work");
    r.git(["switch", "-q", "main"]);

    for (const [name, commit] of [
      ["the first delivery itself", first],
      ["older than the first delivery", older],
      ["not on the caller branch", side],
      ["no commit", "no-such-commit"],
    ] as const) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one repository.
      const summary = await rejects(r, [...REOPEN, "--include", commit]);

      assert.ok(summary.includes(commit), name);
    }

    r.git(["merge", "-q", "--no-ff", "-m", "merge side", "side"]);
    await rejects(r, [...REOPEN, "--include", "HEAD"]);

    const merged = head(r);
    const root = r.git(["commit-tree", "HEAD^{tree}", "-m", "unrelated root"]);

    r.git([
      "merge",
      "-q",
      "--allow-unrelated-histories",
      "-s",
      "ours",
      "-m",
      "merge root",
      root,
    ]);
    await rejects(r, [...REOPEN, "--include", root]);
    assert.equal(rows(r, "move-started").length, 0);

    const before = head(r);
    const reopened = await reopen(r, "--include", named);

    assert.deepEqual(reopened.included, [
      { commit: named, reason: "fix by hand" },
    ]);
    assert.deepEqual(
      new Set(reopened.others.map(({ commit }) => commit)),
      new Set([later, side, merged, root, before])
    );
    assert.deepEqual(await reopen(r, "--include", named), {
      ...reopened,
      reused: true,
    });
    await rejects(r, [...REOPEN, "--include", later]);
    await resumesAt(r, "checks-pending");
    await ruleFixesUnaffected(r);
    await resumesAt(r, "fix-review-lite-pending");

    await appendRecords(
      r.session,
      [
        {
          kind: "note",
          by: "orchestrator",
          key: "fix-review-lite:code-integration:1:1",
          data: { text: `kind code; commits=${named}` },
        },
      ],
      r.deps
    );
    await resumesAt(r, "review-settled");
    await ruleUnaffected(r, [named]);
    await writeStory(r);

    const landed = narrow(await succeeds(r, DELIVER), deliveredGuard);

    assert.equal(landed.committed, false);
    assert.equal(landed.noop, true);
    assert.equal(head(r), before);
    await resumesAt(r, "delivered");
    await rejects(r, [...REOPEN, "--include", named]);
  });

  it("resumes as before until the move started, then names the action, and a rerun finishes it", async () => {
    await each(["after-save", "after-start", "after-move"], async (point) => {
      const { r } = await delivered();
      const before = await resume(r);
      const old = head(r);

      await stopAt(r, REOPEN, `reopen:${point}`);
      assert.deepEqual(
        await resume(r),
        point === "after-save"
          ? before
          : {
              next: "continue",
              reason: "move-pending",
              action: "worktree reopen",
              guide: "references/follow-up.md",
            }
      );

      if (point !== "after-save") {
        refused(await r.run(DROP), "move-pending");
        refused(await r.run(DELIVER), "move-pending");
        refused(
          await r.run(["worktree", "commit", "--reason", "more"]),
          "move-pending"
        );
      }

      const moved = callerCommit(r, { "other.txt": "other\n" }, "in between");
      const { base, followUp } = await reopen(r);

      // A branch that had moved keeps its base; the ordinary caller sync then brings the new commit in.
      assert.equal(base, point === "after-move" ? old : moved);
      assert.equal(followUp, 1);
      assert.equal(tree(r, "HEAD", r.integration), tree(r, base));
      await resumesAt(r, "follow-up-empty");
    });
  });
});
