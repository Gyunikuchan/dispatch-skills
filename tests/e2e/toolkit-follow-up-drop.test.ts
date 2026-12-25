import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { droppedRef } from "../../skills/dispatch/scripts/toolkit/refs.ts";
import { writeFiles } from "../helpers/files.ts";
import { narrow, text, withFields } from "../helpers/guards.ts";
import { roundDirectory } from "../helpers/review-round.ts";
import { head } from "./helpers/delivery-run.ts";
import {
  DROP,
  succeeds,
  reopen,
  resume,
  resumesAt,
  stopAt,
  delivered,
  finished,
  callerCommit,
  tweak,
  settle,
  read,
  drop,
  failCommit,
  reviewRound,
  state,
  settled,
} from "./helpers/follow-up-fixture.ts";

describe("dropping a follow-up", { concurrency: true }, () => {
  it("before completion removes the story and page that the follow-up wrote", async () => {
    const { r } = await delivered();

    fs.rmSync(path.join(r.session, "work.story.json"));

    // The checkout is gone, but its branch stays at the delivered source.
    r.git(["worktree", "remove", "--force", r.integration]);

    const before = await state(r);

    await reopen(r);
    const work = await tweak(r, "tweaked\n");
    await settle(r);
    await succeeds(r, ["report", "render"]);

    const { dropped, ref, removed } = await drop(r);

    assert.equal(dropped, 1);
    assert.equal(r.git(["rev-parse", ref]), work);
    assert.ok(removed.includes("work.story.json"));
    assert.ok(removed.includes("work.walkthrough.html"));
    assert.deepEqual(await state(r), before);
    await resumesAt(r, "delivered");
  });

  it("after a failed caller commit restores the caller and the completed session, though it stops at every step in turn", async () => {
    const { r, before, work } = await settled();

    await failCommit(r);

    const pending = await resume(r);

    await stopAt(r, DROP, "drop:after-preserve");
    assert.deepEqual(await resume(r), pending);

    let moved = head(r);

    // Each rerun recovers from the stop before it.
    for (const point of [
      "after-start",
      "after-withdraw",
      "after-move",
      "after-ref",
      "after-files",
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each stop follows the one before it.
      await stopAt(r, DROP, `drop:${point}`);
      // oxlint-disable-next-line eslint/no-await-in-loop -- as above.
      assert.deepEqual(await resume(r), {
        reason: "move-pending",
        action: "worktree drop",
        guide: "references/follow-up.md",
      });

      if (point === "after-withdraw") {
        moved = callerCommit(r, "in between", { "other.txt": "other\n" });
      }
    }

    const { ref } = await drop(r);

    assert.equal(r.git(["rev-parse", ref]), work);
    assert.equal(head(r), moved);
    assert.equal(read(path.join(r.root, "src/file.ts")), "delivered\n");
    assert.equal(r.git(["status", "--porcelain"]), "");
    assert.equal(JSON.stringify(await state(r)), before);
  });

  it("gives each dropped follow-up its own ref and frees its numbers for the next one", async () => {
    const { r } = await finished();
    const before = await state(r);
    const spec = path.join(r.root, "work.spec.md");
    const cycle = path.join(r.session, "verification/cycle-9.md");
    const round = roundDirectory(r.session, "code-integration", 2);

    /** One follow-up with every kind of file; returns its commit and the key of its light review. */
    const work = async (content: string) => {
      assert.ok(!fs.existsSync(round), "a dropped round left its number");
      assert.ok(!fs.existsSync(cycle), "a dropped cycle left its number");

      const commit = await tweak(r, content);

      const { noteKey } = narrow(
        await succeeds(r, ["brief", "fix-review-lite"]),
        withFields({ noteKey: text })
      );

      await settle(r);
      fs.appendFileSync(spec, `\n${content}`);
      writeFiles(r.session, { "verification/cycle-9.md": content });
      reviewRound(r, 2);

      return { commit, key: noteKey };
    };

    await reopen(r);
    const first = await work("one\n");
    const one = await drop(r);

    assert.deepEqual(await state(r), before);
    assert.ok(one.restored.some((file) => file.endsWith("work.spec.md")));

    await reopen(r);
    const second = await work("two\n");
    const two = await drop(r);

    assert.deepEqual(await state(r), before);
    assert.equal(second.key, first.key);
    assert.deepEqual(
      [one.ref, two.ref],
      [1, 2].map((n) => droppedRef("test", n))
    );
    assert.deepEqual(
      [one.ref, two.ref].map((ref) => r.git(["rev-parse", ref])),
      [first.commit, second.commit]
    );

    assert.ok(!fs.existsSync(round));
    assert.ok(!fs.existsSync(cycle));

    const { followUp } = await reopen(r);

    assert.equal(followUp, 3);

    const kept = path.join(r.session, ".state/follow-ups");

    for (const [n, content] of [
      ["1", "one\n"],
      ["2", "two\n"],
    ] as const) {
      assert.equal(
        read(path.join(kept, n, "dropped/verification/cycle-9.md")),
        content
      );
    }
  });
});
