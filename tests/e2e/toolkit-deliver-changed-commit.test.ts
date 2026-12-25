import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { narrow } from "../helpers/guards.ts";
import {
  deliveredGuard,
  gitHook,
  head,
  refused,
  rows,
} from "./helpers/delivery-run.ts";
import { callerCommit, checked, prepared } from "./helpers/sync-fixture.ts";
import { deliver } from "./helpers/toolkit-repo.ts";

test("the page shows the whole first delivery when a hook changed its commit", async () => {
  const r = await prepared();

  gitHook(
    r,
    "post-commit",
    "[ -f .git/hooked ] && exit 0\n: > .git/hooked\necho hooked > hooked.txt && git add hooked.txt && git commit -q --amend --no-edit"
  );
  refused(await deliver(r), "commit-differs");

  const kept = head(r);
  const other = callerCommit(r, { "other.txt": "changed\n" });

  refused(await deliver(r), "checks-required");
  assert.deepEqual(rows(r, "synced")[0]?.data.own, [kept]);
  await checked(r);

  const landed = await deliver(r);

  assert.equal(landed.exit, 0, JSON.stringify(landed));
  assert.equal(narrow(landed.value, deliveredGuard).noop, true);

  const rendered = await r.run(["report", "render"]);

  assert.equal(rendered.exit, 0, JSON.stringify(rendered));

  const page = fs.readFileSync(
    path.join(r.session, "work.walkthrough.html"),
    "utf-8"
  );

  for (const shown of ["src/file.ts", "hooked.txt", kept.slice(0, 12)]) {
    assert.ok(page.includes(shown), shown);
  }

  for (const hidden of ["other.txt", other.slice(0, 12)]) {
    assert.ok(!page.includes(hidden), hidden);
  }
});
