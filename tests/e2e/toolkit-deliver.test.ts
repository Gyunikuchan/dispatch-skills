import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { canonicalRepositoryRoot } from "../../skills/dispatch/scripts/lib/session.ts";
import { foldLedger } from "../../skills/dispatch/scripts/toolkit/ledger.ts";
import { narrow } from "../helpers/guards.ts";
import {
  assertMatchesSource,
  caller,
  deliverCommit,
  deliveredPaths,
  ready,
  ref,
  subject,
} from "./helpers/deliver-fixture.ts";
import { rows, deliveredGuard, gitHook } from "./helpers/delivery-run.ts";

describe("toolkit delivery and cleanup", () => {
  it("lands the verified tree as one caller commit of exactly the delivered paths, runs hooks and retains the source ref", async () => {
    const { r, from, source, writer } = await ready();

    try {
      gitHook(r, "pre-commit", "echo ran > .git/hook-ran");

      const dirty = Buffer.from([1, 2, 0, 255, 13, 10]);

      fs.writeFileSync(path.join(r.root, "keep.txt"), dirty);
      fs.writeFileSync(path.join(r.root, "scratch"), "scratch");
      fs.writeFileSync(path.join(r.root, "ignored"), "ignored");

      const before = caller(r);

      const first = await deliverCommit(r);

      assert.equal(first.exit, 0, JSON.stringify(first));

      const firstValue = narrow(first.value, deliveredGuard);

      assert.equal(firstValue.source, source);
      assert.equal(firstValue.from, from);
      assert.equal(firstValue.ref, ref);
      assert.equal(firstValue.committed, true);
      assert.deepEqual(
        firstValue.paths.toSorted(),
        deliveredPaths(r, from, source).toSorted()
      );

      const commit = r.git(["rev-parse", "HEAD"]);

      assert.equal(firstValue.commit, commit);
      assert.equal(r.git(["rev-parse", "HEAD^"]), from);
      assert.equal(
        r.git(["rev-parse", "HEAD^{tree}"]),
        r.git(["rev-parse", `${source}^{tree}`])
      );
      assert.equal(caller(r).branch, before.branch);
      assert.equal(r.git(["log", "-1", "--format=%s"]), subject);
      assert.ok(fs.existsSync(path.join(r.root, ".git/hook-ran")));
      assert.deepEqual(fs.readFileSync(path.join(r.root, "keep.txt")), dirty);
      assert.equal(r.git(["rev-parse", ref]), source);
      assertMatchesSource(r, from, source);
      assert.equal(r.git(["diff", "--cached", "--name-only"]), "");
      assert.equal(r.git(["diff", "--name-only"]), "keep.txt");
      assert.equal(r.git(["rev-parse", "HEAD"], r.integration), source);

      if (process.platform !== "win32") {
        let executable = false;

        try {
          fs.accessSync(path.join(r.root, "exec.sh"), fs.constants.X_OK);
          executable = true;
        } catch {
          executable = false;
        }

        assert.equal(executable, true);
      }

      assert.equal(
        fs.readFileSync(path.join(r.root, "scratch"), "utf-8"),
        "scratch"
      );
      assert.equal(
        fs.readFileSync(path.join(r.root, "ignored"), "utf-8"),
        "ignored"
      );

      const identity = {
        dest: { path: canonicalRepositoryRoot(r.root), branch: before.branch },
        from,
        source,
      };

      assert.deepEqual(
        (["deliver-started", "delivered", "committed"] as const).flatMap(
          (phase) => rows(r, phase).map((record) => record.data)
        ),
        [
          { phase: "deliver-started", ...identity },
          { phase: "delivered", ...identity },
          { phase: "committed", commit, source },
        ]
      );

      fs.writeFileSync(path.join(r.root, "src/file.ts"), "later edit");
      fs.unlinkSync(path.join(r.root, "bin/blob.bin"));

      const recorded = foldLedger(r.session).records.length;

      const again = await deliverCommit(r);

      assert.equal(again.exit, 0);

      const againValue = narrow(again.value, deliveredGuard);

      assert.equal(againValue.committed, false);
      assert.equal(againValue.commit, commit);
      assert.equal(r.git(["rev-parse", "HEAD"]), commit);
      assert.equal(
        fs.readFileSync(path.join(r.root, "src/file.ts"), "utf-8"),
        "later edit"
      );
      assert.equal(rows(r, "delivered").length, 1);
      // A repeat delivery returns the recorded identities and appends no record.
      assert.equal(foldLedger(r.session).records.length, recorded);

      const unowned = path.join(r.root, "outside");

      r.git(["worktree", "add", "--detach", unowned, "HEAD"]);

      const beforeCleanup = caller(r);

      const cleaned = await r.run(["worktree", "cleanup"]);

      assert.equal(cleaned.exit, 0);
      assert.deepEqual(caller(r), beforeCleanup);
      assert.ok(!fs.existsSync(writer));
      assert.ok(!fs.existsSync(r.integration));
      assert.ok(fs.existsSync(unowned));
      assert.equal(
        r.git(["branch", "--list", "dispatch/test/integration"]),
        ""
      );
      assert.equal(r.git(["rev-parse", ref]), source);
      assert.equal(
        r.git(["rev-parse", "--verify", `${source}^{commit}`]),
        source
      );
    } finally {
      r.cleanup();
    }
  });
});
