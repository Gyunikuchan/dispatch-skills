import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { integrate } from "../../skills/dispatch/scripts/toolkit/integrate.ts";
import { foldLedger } from "../../skills/dispatch/scripts/toolkit/ledger.ts";
import { defined } from "../helpers/guards.ts";
import {
  rows,
  base,
  each,
  prepared,
  head,
  integrationHead,
  callerCommit,
  callerState,
  deliver,
  refused,
  stopAt,
  hook,
  resolveInIntegration,
  unmerged,
  parentsOf,
  resumeOf,
  checked,
  noteSyncReview,
} from "./helpers/sync-fixture.ts";

const conflicted = async () => {
  const r = await prepared();
  const start = head(r);
  const to = callerCommit(r, { "src/file.ts": "caller\n" });

  return { r, to, start };
};

// Each case builds its own repository, so the cases run concurrently.
describe("sync conflict in integration", { concurrency: true }, () => {
  it("records the conflict paths, leaves the caller unchanged, reports it through resume and completes after resolution", async () => {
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
      const integrated = await r.run(
        ["worktree", "land", "T1"],
        undefined,
        true,
        r.deps.run,
        { handler: integrate }
      );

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

      // The next call syncs the later commit.
      refused(await deliver(r), "checks-required");
      assert.equal(rows(r, "synced").at(-1)?.data["to"], later);

      await checked(r);
      await noteSyncReview(r, r.session, merged);

      const landed = await deliver(r);

      assert.equal(landed.exit, 0, JSON.stringify(landed));
      assert.equal(r.git(["rev-parse", "HEAD^"]), later);
      assert.equal(r.git(["show", "HEAD:src/file.ts"]), "resolved");
    } finally {
      r.cleanup();
    }
  });

  it("lists every resolved path across reruns, edits outside the conflict beside them and kept sides", async () => {
    await each(
      ["two-reruns", "staged-edit", "unstaged-edit", "modify-delete"],
      async (mode) => {
        // Modify/delete needs a file that the caller holds before the writer edits it.
        const r = await prepared(
          mode === "modify-delete"
            ? { ...base, "src/file.ts": "original\n" }
            : base
        );

        try {
          if (mode === "two-reruns") {
            // A second integration change that the caller will conflict with.
            fs.writeFileSync(path.join(r.integration, "keep.txt"), "mine\n");

            const fixed = await r.run([
              "worktree",
              "commit",
              "--reason",
              "fix",
            ]);

            assert.equal(fixed.exit, 0, JSON.stringify(fixed));
          }

          if (mode === "modify-delete") {
            r.git(["rm", "-q", "src/file.ts"]);
            r.git(["commit", "-q", "-m", "drop the file"]);
          } else {
            callerCommit(
              r,
              mode === "two-reruns"
                ? { "src/file.ts": "caller\n", "keep.txt": "theirs\n" }
                : { "src/file.ts": "caller\n" }
            );
          }

          refused(await deliver(r), "sync-conflict");

          if (mode === "two-reruns") {
            assert.deepEqual(unmerged(r), ["keep.txt", "src/file.ts"]);
            resolveInIntegration(r, { "src/file.ts": "resolved\n" });
            refused(await deliver(r), "sync-conflict");
            assert.deepEqual(
              rows(r, "sync-conflict").map((row) => row.data["paths"]),
              [["keep.txt", "src/file.ts"], ["keep.txt"]]
            );
            resolveInIntegration(r, { "keep.txt": "resolved\n" });
          } else if (mode === "modify-delete") {
            // Keeping the modified side equals the automatic result, so only the conflict record names the path.
            r.git(["add", "src/file.ts"], r.integration);
          } else {
            resolveInIntegration(r, { "src/file.ts": "resolved\n" });
            fs.writeFileSync(path.join(r.integration, "other.txt"), "edited\n");

            if (mode === "staged-edit") {
              r.git(["add", "other.txt"], r.integration);
            }
          }

          refused(await deliver(r), "checks-required");

          const synced = defined(rows(r, "synced")[0], "synced record");

          const expected = {
            "two-reruns": ["keep.txt", "src/file.ts"],
            "staged-edit": ["other.txt", "src/file.ts"],
            "unstaged-edit": ["other.txt", "src/file.ts"],
            "modify-delete": ["src/file.ts"],
          }[mode];

          assert.deepEqual(synced.data["resolved"], expected);

          if (mode.endsWith("-edit")) {
            assert.equal(
              r.git(["show", `${integrationHead(r)}:other.txt`]),
              "edited"
            );
          }
        } finally {
          r.cleanup();
        }
      }
    );
  });

  it("completes or refuses recovery-blocked on a rerun from each interrupted state", async () => {
    await each(
      ["after-started", "after-merge", "commit-hook-fails", "merge-refused"],
      async (mode) => {
        const r = await prepared();

        try {
          const start = head(r);
          const before = integrationHead(r);
          const moved = callerCommit(r, { "other.txt": "changed\n" });
          let caller = callerState(r);

          if (mode === "after-started") {
            const stopped = await deliver(r, stopAt("sync:after-started"));

            assert.equal(stopped.exit, 2, JSON.stringify(stopped));
            assert.equal(integrationHead(r), before);
            assert.equal(rows(r, "synced").length, 0);
          }

          if (mode === "after-merge") {
            const stopped = await deliver(r, stopAt("sync:after-merge"));

            assert.equal(stopped.exit, 2, JSON.stringify(stopped));

            const merged = integrationHead(r);

            assert.notEqual(merged, before);
            assert.equal(rows(r, "synced").length, 0);

            // The rerun records the merge that Git already made.
            refused(await deliver(r), "checks-required");
            assert.equal(integrationHead(r), merged);
            assert.equal(
              defined(rows(r, "synced")[0], "synced").data["merge"],
              merged
            );
          }

          if (mode === "commit-hook-fails") {
            // A conflict resolved by hand, then a commit that a hook refuses.
            callerCommit(r, { "src/file.ts": "caller\n" });
            caller = callerState(r);
            refused(await deliver(r), "sync-conflict");
            resolveInIntegration(r, { "src/file.ts": "resolved\n" });
            hook(r, "commit-msg", "echo refused >&2\nexit 1");

            const blocked = await deliver(r);

            refused(blocked, "recovery-blocked");
            assert.match(JSON.stringify(blocked.output), /refused/u);
            assert.equal(rows(r, "synced").length, 0);
            assert.equal(integrationHead(r), before);

            fs.rmSync(path.join(r.root, ".git/hooks/commit-msg"));
            refused(await deliver(r), "checks-required");
            assert.equal(rows(r, "synced").length, 1);
          }

          if (mode === "merge-refused") {
            const lock = path.resolve(
              r.integration,
              r.git(
                [
                  "rev-parse",
                  "--path-format=absolute",
                  "--git-path",
                  "index.lock",
                ],
                r.integration
              )
            );

            fs.writeFileSync(lock, "");

            const blocked = await deliver(r);

            refused(blocked, "recovery-blocked");
            assert.equal(rows(r, "sync-started").length, 1);
            assert.equal(rows(r, "synced").length, 0);
            assert.equal(integrationHead(r), before);

            fs.rmSync(lock);
            refused(await deliver(r), "checks-required");
            assert.equal(rows(r, "sync-started").length, 1);
            assert.equal(rows(r, "synced").length, 1);
          }

          if (mode === "after-started") {
            refused(await deliver(r), "checks-required");
            assert.deepEqual(parentsOf(r, integrationHead(r)).slice(1), [
              before,
              moved,
            ]);
            assert.equal(rows(r, "sync-started").length, 1);
          }

          assert.deepEqual(callerState(r), caller);
          assert.equal(
            defined(rows(r, "synced").at(-1), "synced").data["from"],
            start
          );
        } finally {
          r.cleanup();
        }
      }
    );
  });
});
