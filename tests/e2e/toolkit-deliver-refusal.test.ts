import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import type { CliDeps } from "../../skills/dispatch/scripts/toolkit/handler.ts";
import { caller, prepared, ready } from "./helpers/deliver-fixture.ts";
import type { Repo } from "./helpers/deliver-fixture.ts";
import { head, refused, rows } from "./helpers/delivery-run.ts";
import { deliver } from "./helpers/toolkit-repo.ts";

const refuses = async (r: Repo, reason: string, hook?: CliDeps["hook"]) => {
  const file = path.join(r.root, "src/file.ts");
  const content = fs.readFileSync(file, "utf-8");
  const before = caller(r);

  refused(await deliver(r, hook), reason);

  const after = caller(r);

  assert.equal(after.head, before.head);
  assert.equal(after.branch, before.branch);
  assert.equal(fs.readFileSync(file, "utf-8"), content);
  assert.equal(rows(r, "delivered").length, 0);

  if (!hook) {
    assert.deepEqual(after, before);
  }
};

const stage = (r: Repo) => {
  fs.writeFileSync(path.join(r.root, "keep.txt"), "staged");
  r.git(["add", "keep.txt"]);
};

// The other caller states refuse in the unit tests on the Git model; these need the real index.
describe("toolkit delivery refusals", { concurrency: true }, () => {
  it("delivery refuses staged caller state and keeps the caller unchanged", async () => {
    const { r } = await ready();

    try {
      stage(r);
      await refuses(r, "caller-dirty");
      r.git(["reset", "-q", "--hard"]);

      fs.writeFileSync(path.join(r.root, "extra.txt"), "x");
      r.git(["add", "-N", "extra.txt"]);
      await refuses(r, "caller-dirty");
      r.git(["reset", "-q", "--hard"]);

      await refuses(r, "caller-dirty", (point) => {
        if (point === "deliver:before-apply") {
          stage(r);
        }
      });
    } finally {
      r.cleanup();
    }
  });

  it("delivery refuses a submodule entry and keeps the caller unchanged", async () => {
    const { r } = await prepared();

    try {
      fs.mkdirSync(path.join(r.integration, "sub"));
      r.git(
        ["update-index", "--add", "--cacheinfo", `160000,${head(r)},sub`],
        r.integration
      );
      r.git(["commit", "-m", "gitlink"], r.integration);
      await refuses(r, "unsupported-entry");
    } finally {
      r.cleanup();
    }
  });
});
