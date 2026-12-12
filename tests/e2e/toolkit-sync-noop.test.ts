import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { defined, narrow } from "../helpers/guards.ts";
import {
  rows,
  deliveredGuard,
  each,
  prepared,
  head,
  integrationHead,
  tree,
  deliver,
  refused,
  stopAt,
  hook,
  parentsOf,
  checked,
} from "./helpers/sync-fixture.ts";

describe("caller sync into integration, caller already holds the commit", () => {
  it("merges a commit that the caller already holds and ends as a no-op without a second caller commit", async () => {
    await each(["hand-made", "dispatch-made", "hook-changed"], async (mode) => {
      const r = await prepared();

      try {
        const start = head(r);

        if (mode === "hook-changed") {
          hook(
            r,
            "post-commit",
            "[ -f .git/amended ] && exit 0\necho extra > extra.txt && git add extra.txt && : > .git/amended && git commit -q --amend --no-edit"
          );

          refused(await deliver(r), "commit-differs");
        } else if (mode === "dispatch-made") {
          const stopped = await deliver(r, stopAt("deliver:after-commit"));

          assert.equal(stopped.exit, 2, JSON.stringify(stopped));
        } else {
          const stopped = await deliver(r, stopAt("deliver:before-commit"));

          assert.equal(stopped.exit, 2, JSON.stringify(stopped));
          r.git(["add", "-A", "--", "src/file.ts"]);
          r.git(["commit", "-q", "-m", "committed by hand"]);
        }

        const made = head(r);

        assert.equal(r.git(["rev-parse", "HEAD^"]), start);

        refused(await deliver(r), "checks-required");
        assert.equal(head(r), made);

        const merged = integrationHead(r);

        assert.deepEqual(parentsOf(r, merged).slice(2), [made]);
        assert.equal(tree(r, merged, r.integration), tree(r, made));

        await checked(r);

        const landed = await deliver(r);

        assert.equal(landed.exit, 0, JSON.stringify(landed));

        const val = narrow(landed.value, deliveredGuard);

        assert.deepEqual(
          {
            committed: val.committed,
            noop: val.noop,
            commit: val.commit,
            source: val.source,
            paths: val.paths,
          },
          {
            committed: false,
            noop: true,
            commit: made,
            source: merged,
            paths: [],
          }
        );
        assert.equal(r.git(["rev-list", "--count", `${start}..HEAD`]), "1");
        assert.equal(head(r), made);
        assert.equal(
          defined(rows(r, "delivered").at(-1), "noop record").data["noop"],
          true
        );
      } finally {
        r.cleanup();
      }
    });
  });
});
