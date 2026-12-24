import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { defined, narrow } from "../helpers/guards.ts";
import { crashAt } from "../helpers/session-call.ts";
import {
  rows,
  deliveredGuard,
  each,
  head,
  tree,
  refused,
} from "./helpers/delivery-run.ts";
import {
  prepared,
  integrationHead,
  parentsOf,
  checked,
} from "./helpers/sync-fixture.ts";
import { deliver } from "./helpers/toolkit-repo.ts";

describe("caller sync into integration, caller already holds the commit", () => {
  it("merges a commit that the caller already holds and ends as a no-op without a second caller commit", async () => {
    await each(["hand-made", "dispatch-made"], async (mode) => {
      const r = await prepared();

      try {
        const start = head(r);

        if (mode === "dispatch-made") {
          const stopped = await deliver(r, crashAt("deliver:after-commit"));

          assert.equal(stopped.exit, 2, JSON.stringify(stopped));
        } else {
          const stopped = await deliver(r, crashAt("deliver:before-commit"));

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
        assert.equal(rows(r, "committed").length, 0);
        assert.equal(
          defined(rows(r, "delivered").at(-1), "noop record").data.noop,
          true
        );
      } finally {
        r.cleanup();
      }
    });
  });
});
