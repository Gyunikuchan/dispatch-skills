import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";

import { appendRecords } from "../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import { squashedRef } from "../../skills/dispatch/scripts/toolkit/refs.ts";
import { writeFiles } from "../helpers/files.ts";
import { narrow, numeric, optional, withFields } from "../helpers/guards.ts";
import { writeStory } from "../helpers/story.ts";
import { caller } from "./helpers/deliver-fixture.ts";
import type { Repo } from "./helpers/deliver-fixture.ts";
import { head, refused, rows, tree } from "./helpers/delivery-run.ts";
import {
  callerCommit,
  delivered,
  read,
  reopen,
  resumesAt,
  settle,
  SQUASH,
  squash,
  succeeds,
  tweak,
  twice,
} from "./helpers/follow-up-fixture.ts";
import { DELIVER } from "./helpers/toolkit-repo.ts";

/** Completes the report; returns the number of commits that it offers to squash. */
const complete = async (r: Repo) =>
  narrow(
    await succeeds(r, ["report", "complete"]),
    withFields({ squash: optional(withFields({ commits: numeric })) })
  ).squash?.commits;

const short = (commit: string) => commit.slice(0, 12);

/** Opens a follow-up of the commits `named` and settles it; returns what the reopening included. */
const nameCommits = async (r: Repo, named: readonly string[]) => {
  const { included } = await reopen(r, "--include", named.join(","));

  await appendRecords(
    r.session,
    [
      {
        kind: "note",
        by: "orchestrator",
        key: "fix-review-lite:code-integration:1:1",
        data: { text: `kind code; commits=${named.join(",")}` },
      },
    ],
    r.deps
  );
  await settle(r);
  await appendRecords(
    r.session,
    named.map((commit) => ({
      kind: "ruling",
      by: "orchestrator",
      key: `late-fix-ruling:${commit}`,
      data: {
        subject: `late-fix:${commit}`,
        ruling: "unaffected",
        rationale: "The proof still holds",
      },
    })),
    r.deps
  );
  await writeStory(r);

  return included.map(({ commit }) => commit);
};

describe("squash of a delivered work", { concurrency: true }, () => {
  it("makes one commit, keeps the caller's own changes, and the page and a later follow-up go on from it", async () => {
    const { r, first, second } = await twice();
    const base = r.git(["rev-parse", `${first}^`]);

    assert.equal(await complete(r), 2);

    writeFiles(r.root, {
      "staged.txt": "staged\n",
      "keep.txt": "unstaged\n",
      ignored: "ignored\n",
    });
    r.git(["add", "staged.txt"]);

    const before = caller(r);
    const status = r.git(["status", "--porcelain"]);
    const { commit, replaced, ref } = await squash(r);

    assert.deepEqual(replaced, [first, second]);
    assert.equal(r.git(["rev-parse", ref]), second);
    assert.deepEqual(caller(r), { ...before, head: commit });
    assert.equal(r.git(["status", "--porcelain"]), status);
    assert.equal(read(path.join(r.root, "ignored")), "ignored\n");
    assert.equal(tree(r, commit), tree(r, second));
    assert.equal(
      r.git(["show", "-s", "--format=%P %s", commit]),
      `${base} ${SQUASH.at(-1)}`
    );
    await resumesAt(r, "delivered");
    assert.equal(await complete(r), undefined);

    const page = read(path.join(r.session, "work.walkthrough.html")) ?? "";

    assert.ok(page.includes(short(commit)));
    assert.ok(!page.includes(short(first)));
    assert.ok(!page.includes(short(second)));

    r.git(["restore", "--staged", "staged.txt"]);

    const { base: reopenedAt } = await reopen(r);

    assert.equal(reopenedAt, commit);
    await tweak(r, "after the squash\n");
    await settle(r);
    await succeeds(r, DELIVER);
    assert.equal(await complete(r), 2);

    const again = await squash(r);

    assert.equal(again.ref, squashedRef("test", 2));
    assert.equal(r.git(["rev-parse", ref]), second);
  });

  it("takes in the newest commits that the user named, in Git order whatever the order of the names", async () => {
    const { r } = await delivered();
    const first = head(r);
    const older = callerCommit(r, "by hand", { "src/file.ts": "by hand\n" });
    const newer = callerCommit(r, "by hand too", { "other.txt": "other\n" });

    assert.deepEqual(await nameCommits(r, [newer, older]), [older, newer]);
    await succeeds(r, DELIVER);
    assert.equal(await complete(r), 3);

    const page = read(path.join(r.session, "work.walkthrough.html")) ?? "";
    const [one, two, three] = [first, older, newer].map(short);

    assert.ok(page.includes(`git revert ${three} ${two} ${one}<`));
    // The line of the update, which names the commits that it added.
    assert.match(
      page,
      new RegExp(`<small>[^<]*${two}[^<]*${three}[^<]*</small>`, "u")
    );
    assert.ok(page.includes("other.txt"));

    const { commit, replaced } = await squash(r);

    assert.deepEqual(replaced, [first, older, newer]);
    assert.equal(
      r.git(["rev-parse", "HEAD^"]),
      r.git(["rev-parse", `${first}^`])
    );
    assert.equal(tree(r, commit), tree(r, newer));
  });

  it("changes nothing when Git cannot sign the commit", async () => {
    const { r } = await twice();

    r.git(["config", "commit.gpgsign", "true"]);
    r.git(["config", "gpg.program", "no-such-program"]);

    const before = caller(r);
    const moves = rows(r, "move-started").length;

    refused(await r.run(SQUASH), "commit-failed");
    assert.deepEqual(caller(r), before);
    assert.equal(rows(r, "move-started").length, moves);
  });
});
