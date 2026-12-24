import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { integrate } from "../../skills/dispatch/scripts/toolkit/integrate.ts";
import { foldLedger } from "../../skills/dispatch/scripts/toolkit/ledger.ts";
import { defined } from "../helpers/guards.ts";
import { crashAt } from "../helpers/session-call.ts";
import { taskStep } from "../helpers/task-step.ts";
import { rows, head, refused, gitHook } from "./helpers/delivery-run.ts";
import {
  prepared,
  integrationHead,
  callerCommit,
  callerState,
  resolveInIntegration,
  unmerged,
  parentsOf,
  resumeOf,
  checked,
  noteSyncReview,
  repair,
} from "./helpers/sync-fixture.ts";
import { deliver } from "./helpers/toolkit-repo.ts";

const conflicted = async () => {
  const r = await prepared();
  const start = head(r);
  const to = callerCommit(r, { "src/file.ts": "caller\n" });

  return { r, to, start };
};

// Each case builds its own repository, so the cases run concurrently.
describe("sync conflict in integration", { concurrency: true }, () => {
  it("records the conflict paths, leaves the caller unchanged, reports it through resume and completes after the resolution and a commit that a hook refused", async () => {
    const { r, to, start } = await conflicted();

    try {
      const before = integrationHead(r);
      const caller = callerState(r);
      const result = await deliver(r);

      refused(result, "sync-conflict");
      assert.match(JSON.stringify(result.output), /src\/file\.ts/u);
      assert.deepEqual(callerState(r), caller);
      assert.deepEqual(unmerged(r), ["src/file.ts"]);
      assert.deepEqual(
        rows(r, "sync-conflict").map((row) => row.data),
        [{ phase: "sync-conflict", to, paths: ["src/file.ts"] }]
      );
      assert.deepEqual(await resumeOf(r), {
        next: "inspect",
        reason: "sync-conflict",
        action: "worktree deliver",
      });

      // Integration-writing actions wait for the sync.
      const integrated = await r.run(["worktree", "land", "T1"], undefined, {
        handler: taskStep(integrate),
      });

      const committed = await r.run(["worktree", "commit", "--reason", "x"]);

      refused(integrated, "sync-pending");
      refused(committed, "sync-pending");
      assert.match(JSON.stringify(committed.output), /worktree deliver/u);

      // An unresolved path refuses again and adds no record.
      const records = foldLedger(r.session).records.length;

      refused(await deliver(r), "sync-conflict");
      assert.equal(foldLedger(r.session).records.length, records);
      assert.equal(rows(r, "sync-conflict").length, 1);

      // A caller commit after the conflict does not change the recorded target.
      const later = callerCommit(r, { "second.txt": "later\n" });

      resolveInIntegration(r, { "src/file.ts": "resolved\n" });

      gitHook(r, "commit-msg", "echo refused >&2\nexit 1");

      const blocked = await deliver(r);

      refused(blocked, "recovery-blocked");
      assert.match(JSON.stringify(blocked.output), /refused/u);
      assert.equal(rows(r, "synced").length, 0);
      assert.equal(integrationHead(r), before);

      fs.rmSync(path.join(r.root, ".git/hooks/commit-msg"));
      refused(await deliver(r), "checks-required");

      const merged = integrationHead(r);

      assert.deepEqual(parentsOf(r, merged), [merged, before, to]);
      assert.deepEqual(
        rows(r, "synced").map((row) => row.data),
        [
          {
            phase: "synced",
            from: start,
            to,
            head: before,
            merge: merged,
            resolved: ["src/file.ts"],
          },
        ]
      );
      assert.equal(r.git(["show", `${merged}:src/file.ts`]), "resolved");

      // The next call syncs the later commit from the previous target.
      refused(await deliver(r), "checks-required");

      const resynced = defined(rows(r, "synced").at(-1), "second sync").data;

      assert.deepEqual([resynced.from, resynced.to], [to, later]);
      assert.deepEqual(parentsOf(r, integrationHead(r)).slice(2), [later]);

      await checked(r);
      refused(await deliver(r), "sync-review-required");
      await noteSyncReview(r, r.session, merged);

      const landed = await deliver(r);

      assert.equal(landed.exit, 0, JSON.stringify(landed));
      assert.equal(r.git(["rev-parse", "HEAD^"]), later);
      assert.equal(r.git(["show", "HEAD:src/file.ts"]), "resolved");
    } finally {
      r.cleanup();
    }
  });

  it("lists every resolved path across reruns, an unstaged edit outside the conflict and a kept side", async () => {
    const r = await prepared();

    try {
      await repair(r, { "keep.txt": "mine\n", "second.txt": "mine\n" });

      r.git(["rm", "-q", "second.txt"]);
      callerCommit(r, { "src/file.ts": "caller\n", "keep.txt": "theirs\n" });

      refused(await deliver(r), "sync-conflict");
      assert.deepEqual(unmerged(r), ["keep.txt", "second.txt", "src/file.ts"]);
      resolveInIntegration(r, { "src/file.ts": "resolved\n" });
      refused(await deliver(r), "sync-conflict");
      assert.deepEqual(
        rows(r, "sync-conflict").map((row) => row.data.paths),
        [
          ["keep.txt", "second.txt", "src/file.ts"],
          ["keep.txt", "second.txt"],
        ]
      );

      // Keeping the modified side of a modify/delete equals the automatic result, so only the conflict record names the path.
      resolveInIntegration(r, {
        "keep.txt": "resolved\n",
        "second.txt": "mine\n",
      });
      fs.writeFileSync(path.join(r.integration, "other.txt"), "edited\n");
      refused(await deliver(r), "checks-required");
      assert.deepEqual(
        defined(rows(r, "synced")[0], "synced record").data.resolved,
        ["keep.txt", "other.txt", "second.txt", "src/file.ts"]
      );
      assert.equal(
        r.git(["show", `${integrationHead(r)}:other.txt`]),
        "edited"
      );
    } finally {
      r.cleanup();
    }
  });

  it("finishes one started sync after a merge that Git refused and a stop before its record", async () => {
    const r = await prepared();

    try {
      const start = head(r);
      const before = integrationHead(r);
      const moved = callerCommit(r, { "other.txt": "changed\n" });
      const caller = callerState(r);

      const lock = r.git(
        ["rev-parse", "--path-format=absolute", "--git-path", "index.lock"],
        r.integration
      );

      fs.writeFileSync(lock, "");
      refused(await deliver(r), "recovery-blocked");
      assert.equal(rows(r, "sync-started").length, 1);
      assert.equal(integrationHead(r), before);

      // The rerun merges under the sync that already started.
      fs.rmSync(lock);

      const stopped = await deliver(r, crashAt("sync:after-merge"));

      assert.equal(stopped.exit, 2, JSON.stringify(stopped));

      const merged = integrationHead(r);

      assert.deepEqual(parentsOf(r, merged), [merged, before, moved]);
      assert.equal(rows(r, "synced").length, 0);

      // The rerun records the merge that Git already made.
      refused(await deliver(r), "checks-required");
      assert.equal(integrationHead(r), merged);
      assert.equal(rows(r, "sync-started").length, 1);
      assert.deepEqual(
        rows(r, "synced").map(({ data }) => [data.from, data.merge]),
        [[start, merged]]
      );
      assert.deepEqual(callerState(r), caller);
    } finally {
      r.cleanup();
    }
  });
});
