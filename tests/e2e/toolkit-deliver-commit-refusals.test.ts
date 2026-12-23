import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { foldLedger } from "../../skills/dispatch/scripts/toolkit/ledger.ts";
import { FILE_PLAN } from "../helpers/artifacts.ts";
import { defined } from "../helpers/guards.ts";
import {
  base,
  deliverCommit,
  gitHook,
  head,
  landTask,
  message,
  ready,
  refused,
  rows,
} from "./helpers/deliver-fixture.ts";
import { ruleFixesUnaffected, toolkitRepo } from "./helpers/toolkit-repo.ts";

describe("worktree deliver landing recovery, refusals", () => {
  it("refuses caller-dirty and keeps a caller edit on a delivered path when the source changed", async () => {
    const { r } = await ready();

    try {
      gitHook(r, "pre-commit", "echo blocked >&2; exit 1");
      refused(await deliverCommit(r), "commit-failed");

      fs.rmSync(path.join(r.root, ".git/hooks/pre-commit"));
      fs.writeFileSync(path.join(r.root, "src/file.ts"), "mine\n");

      fs.writeFileSync(path.join(r.integration, "src/file.ts"), "repaired\n");

      const repaired = await r.run(["worktree", "commit", "--reason", "fix"]);

      assert.equal(repaired.exit, 0, JSON.stringify(repaired));
      await ruleFixesUnaffected(r);

      const result = await deliverCommit(r);

      refused(result, "caller-dirty");
      assert.match(JSON.stringify(result.output), /src\/file\.ts/u);
      assert.equal(
        fs.readFileSync(path.join(r.root, "src/file.ts"), "utf-8"),
        "mine\n"
      );
      assert.ok(
        fs.existsSync(path.join(r.root, "bin/blob.bin")),
        "no other delivered path was changed"
      );
      assert.equal(rows(r, "withdrawn").length, 0);
      assert.equal(rows(r, "committed").length, 0);
    } finally {
      r.cleanup();
    }
  });

  it("holds a second session out while the first holds the repository delivery lock", async () => {
    const r = await toolkitRepo(FILE_PLAN, base);

    try {
      const other = await r.second("other-session");

      await landTask(r);
      await landTask(other);

      const from = head(r);

      // Check evidence rows are fixture seeding, not delivery state.
      const entryCount = () =>
        foldLedger(other.session).records.filter(
          (record) => record.kind !== "evidence"
        ).length;

      const entries = entryCount();

      let waited = 0;

      const instant = {
        clock: () => waited,
        sleep: async (ms: number) => {
          waited += ms;
          await Promise.resolve();
        },
      };

      let held: Awaited<ReturnType<typeof deliverCommit>> | undefined;

      const first = await deliverCommit(r, async (at) => {
        if (at === "deliver:before-apply") {
          held = await other.run(
            ["worktree", "deliver", "--commit", message(other)],
            undefined,
            true,
            undefined,
            instant
          );

          // The second call changed neither the caller nor its own record of delivery.
          assert.equal(head(r), from);
          assert.equal(
            r.git(["status", "--porcelain", "--untracked-files=no"]),
            ""
          );
        }
      });

      assert.equal(first.exit, 0, JSON.stringify(first));
      const second = defined(held, "the second session's result");

      assert.equal(second.exit, 3, JSON.stringify(second));
      assert.equal(second.output.reason, "lock-held");
      assert.equal(rows(other, "delivered").length, 0);
      assert.equal(
        entryCount(),
        entries + 1,
        "only the fixture verification record was added"
      );
    } finally {
      r.cleanup();
    }
  });
});
