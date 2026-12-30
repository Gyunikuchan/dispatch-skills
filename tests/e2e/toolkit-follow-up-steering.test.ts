import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { reviewBase } from "../../skills/dispatch/scripts/toolkit/integration-state.ts";
import { foldLedger } from "../../skills/dispatch/scripts/toolkit/ledger.ts";
import { narrow, numeric, withFields } from "../helpers/guards.ts";
import { writeStory } from "../helpers/story.ts";
import {
  head,
  integrationHead,
  refused,
  succeeds,
} from "./helpers/delivery-run.ts";
import {
  drop,
  finished,
  note,
  reopen,
  resumesAt,
  reviewRound,
  ruleUnaffected,
  steer,
} from "./helpers/follow-up-fixture.ts";
import {
  DELIVER,
  recordPassingChecks,
  ruleFixesUnaffected,
} from "./helpers/toolkit-repo.ts";

describe(
  "steering commits of a delivered session",
  { concurrency: true },
  () => {
    it("takes each pending steering commit by itself, and a full round delivers it without a light note", async () => {
      const { r } = await finished();
      const kept = await steer(r, { "src/file.ts": "steered\n" }, "steer once");

      await steer(r, { "gone.txt": "gone\n" }, "discard me");
      r.git(["reset", "-q", "--hard", "HEAD^"]);

      const lost = await steer(r, { "other.txt": "other\n" }, "rewrite me");

      r.git(["commit", "-q", "--amend", "-m", "rewritten"]);

      const rewritten = head(r);

      assert.deepEqual([kept.pending, lost.pending], [1, 2]);
      const repeated = await note(r, kept.commit);

      assert.equal(repeated.pendingSteering, 1);

      const first = await reopen(r);

      assert.deepEqual(
        first.included.map(({ commit }) => commit),
        [kept.commit]
      );
      assert.deepEqual(
        first.others.map(({ commit }) => commit),
        [rewritten]
      );

      const during = await steer(r, { "during.txt": "during\n" }, "meanwhile");

      assert.equal(during.pending, 1);
      await drop(r);

      const again = await reopen(r, "--include", rewritten);

      assert.deepEqual(
        again.included.map(({ commit }) => commit),
        [kept.commit, rewritten, during.commit]
      );
      assert.deepEqual(await reopen(r, "--include", rewritten), {
        ...again,
        reused: true,
      });

      const later = await steer(r, { "later.txt": "later\n" }, "after that");

      await ruleFixesUnaffected(r);
      await resumesAt(r, "fix-review-lite-pending");
      reviewRound(r, 2);
      await resumesAt(r, "review-settled");
      await ruleUnaffected(r, [kept.commit, rewritten, during.commit]);
      await writeStory(r);
      await resumesAt(r, "delivery-pending");

      const start = reviewBase(foldLedger(r.session));

      assert.deepEqual(
        r
          .git(["diff", "--name-only", start, integrationHead(r)])
          .split("\n")
          .toSorted(),
        ["during.txt", "other.txt", "src/file.ts"]
      );

      // A commit made during the follow-up is still on the caller, so delivery syncs it and asks for checks.
      refused(await r.run(DELIVER), "checks-required");
      await recordPassingChecks(r);
      assert.equal(reviewBase(foldLedger(r.session)), start);
      await succeeds(r, DELIVER);
      await resumesAt(r, "delivered");

      const next = await reopen(r);

      assert.deepEqual(
        next.included.map(({ commit }) => commit),
        [later.commit]
      );
    });

    it("still asks for a light review of included commits that cancel each other out", async () => {
      const { r } = await finished();

      await steer(r, { "src/file.ts": "steered\n" }, "steer");
      r.git(["revert", "--no-edit", "HEAD"]);
      await note(r, head(r));

      // The note asks from whichever branch the user has checked out.
      r.git(["switch", "-q", "-c", "elsewhere", "HEAD~2"]);

      const completed = await succeeds(r, ["report", "complete"]);

      assert.equal(
        narrow(completed, withFields({ pendingSteering: numeric }))
          .pendingSteering,
        2
      );
      r.git(["switch", "-q", "main"]);
      await reopen(r);
      await ruleFixesUnaffected(r);
      await resumesAt(r, "fix-review-lite-pending");
    });
  }
);
