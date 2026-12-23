import assert from "node:assert/strict";
import path from "node:path";
import { it } from "node:test";

import { foldLedger } from "../../skills/dispatch/scripts/toolkit/ledger.ts";
import { FILE_PLAN } from "../helpers/artifacts.ts";
import { narrow } from "../helpers/guards.ts";
import {
  base,
  change,
  deliverCommit,
  ready,
} from "./helpers/deliver-fixture.ts";
import type { Repo } from "./helpers/deliver-fixture.ts";
import { deliveredGuard, landTask } from "./helpers/delivery-run.ts";
import { toolkitRepo } from "./helpers/toolkit-repo.ts";

/** The Git and ledger state a case can observe, with the root factored out so a copy and a fresh build compare equal. */
const observed = (r: Repo) => {
  const trees = r
    .git(["worktree", "list", "--porcelain"])
    .split(/\r?\n/u)
    .filter((line) => line.startsWith("worktree "))
    .map((line) => path.resolve(line.slice(9)));

  return {
    trees: trees.map((tree) =>
      path.relative(r.root, tree).replaceAll("\\", "/")
    ),
    status: trees.map((tree) => r.git(["status", "--porcelain"], tree)),
    heads: trees.map((tree) => r.git(["rev-parse", "HEAD^{tree}"], tree)),
    ledger: foldLedger(r.session).records.map(
      ({ kind, data }) =>
        `${kind}:${JSON.stringify("phase" in data ? data.phase : null)}`
    ),
  };
};

it("a restored snapshot matches a fresh build and delivers the same tree", async () => {
  const fresh = await toolkitRepo(FILE_PLAN, base);
  const copy = await ready();

  try {
    await landTask(fresh);
    await change(fresh);

    const want = observed(fresh);

    assert.ok(want.trees.length > 1, JSON.stringify(want.trees));
    assert.deepEqual(observed(copy.r), want);

    for (const tree of want.trees) {
      assert.ok(!tree.startsWith(".."), `${tree} leaves the copy root`);
    }

    const delivered = await Promise.all(
      [fresh, copy.r].map(async (r) => {
        const done = await deliverCommit(r);

        assert.equal(done.exit, 0, JSON.stringify(done));

        return {
          committed: narrow(done.value, deliveredGuard).committed,
          tree: r.git(["rev-parse", "HEAD^{tree}"]),
          status: r.git(["status", "--porcelain"]),
        };
      })
    );

    assert.deepEqual(delivered[1], delivered[0]);
    assert.equal(delivered[0]?.committed, true);
  } finally {
    fresh.cleanup();
    copy.r.cleanup();
  }
});
