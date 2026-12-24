import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { foldLedger } from "../../skills/dispatch/scripts/toolkit/ledger.ts";
import { FILE_PLAN } from "../helpers/artifacts.ts";
import { defined, narrow } from "../helpers/guards.ts";
import {
  deliveredGuard,
  head,
  tree,
  refused,
  landTask,
} from "./helpers/delivery-run.ts";
import { base, checked } from "./helpers/sync-fixture.ts";
import { deliver, toolkitRepo } from "./helpers/toolkit-repo.ts";

const parallelPlan = FILE_PLAN.replace(
  "- Purpose: implements behavior.\n",
  [
    "- Purpose: implements behavior.",
    "#### [MODIFY] src/other.ts",
    "- Purpose: second file.",
    "#### [MODIFY] src/multi.txt",
    "- Purpose: many lines.",
    "",
  ].join("\n")
);

const lines = (edit: Record<number, string> = {}) =>
  Array.from(
    { length: 12 },
    (_, index) => `${edit[index + 1] ?? `line ${index + 1}`}\n`
  ).join("");

const parallelFiles = {
  ...base,
  "src/other.ts": "other\n",
  "src/multi.txt": lines(),
};

describe("parallel sessions delivering into one caller branch", () => {
  it("lands different paths and different hunks of one file with one caller commit each, and holds a session out while another delivers", async () => {
    const r = await toolkitRepo(parallelPlan, parallelFiles);

    try {
      const twin = await r.second("20261023T0002Z-twin");
      const start = head(r);

      await landTask(r, {
        "src/file.ts": "a\n",
        "src/multi.txt": lines({ 1: "first" }),
      });
      await landTask(twin, {
        "src/other.ts": "b\n",
        "src/multi.txt": lines({ 12: "last" }),
      });
      await twin.seedDeliverable();

      const twinRecords = () => foldLedger(twin.session).records.length;
      const recorded = twinRecords();

      let waited = 0;
      let held: Awaited<ReturnType<typeof deliver>> | undefined;

      const landedFirst = await deliver(r, async (at) => {
        if (at !== "deliver:before-apply") {
          return;
        }

        held = await twin.run(
          ["worktree", "deliver", "--message", "deliver"],
          undefined,
          {
            clock: () => waited,
            sleep: async (ms: number) => {
              waited += ms;
              await Promise.resolve();
            },
          }
        );

        assert.equal(head(r), start);
        assert.equal(
          r.git(["status", "--porcelain", "--untracked-files=no"]),
          ""
        );
      });

      assert.equal(landedFirst.exit, 0, JSON.stringify(landedFirst));

      const heldOut = defined(held, "the held session's result");

      assert.equal(heldOut.exit, 3, JSON.stringify(heldOut));
      assert.equal(heldOut.output.reason, "lock-held");
      assert.equal(twinRecords(), recorded);

      const firstCommit = head(r);

      refused(await deliver(twin), "checks-required");
      await checked(twin);

      const landedSecond = await deliver(twin);

      assert.equal(landedSecond.exit, 0, JSON.stringify(landedSecond));
      assert.equal(narrow(landedSecond.value, deliveredGuard).committed, true);
      assert.equal(r.git(["rev-list", "--count", `${start}..HEAD`]), "2");
      assert.equal(r.git(["rev-parse", "HEAD^"]), firstCommit);
      assert.equal(tree(r, "HEAD"), tree(r, "HEAD", twin.integration));
    } finally {
      r.cleanup();
    }
  });
});
