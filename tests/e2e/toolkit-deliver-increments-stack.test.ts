import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { FILE_PLAN } from "../helpers/artifacts.ts";
import { narrow, text, withFields } from "../helpers/guards.ts";
import { deliverCommit } from "./helpers/deliver-fixture.ts";
import type { Session } from "./helpers/deliver-fixture.ts";
import { rows, head } from "./helpers/delivery-run.ts";
import { toolkitRepo } from "./helpers/toolkit-repo.ts";

const open = async (s: Session, render: (current: string) => string) => {
  await s.approveLow();

  const made = await s.run(["worktree", "create", "T1"]);

  const { path: writerRel } = narrow(made.value, withFields({ path: text }));

  const file = path.join(s.session, writerRel, "src/file.ts");

  fs.writeFileSync(file, render(fs.readFileSync(file, "utf-8")));

  const landed = await s.run(["worktree", "land", "T1"]);

  assert.equal(landed.exit, 0, JSON.stringify(landed.output));
};

describe("worktree deliver increments and cleanup, stacked increments", () => {
  it("lands two increments of one design from two session folders, the second on top of the first", async () => {
    const plan = FILE_PLAN.replace(
      'node -e "process.exit(0)"',
      `node -e "require('assert').match(require('fs').readFileSync('src/file.ts','utf8'),/first[^]*second/)"`
    );

    const r = await toolkitRepo(plan);

    try {
      const start = head(r);

      const stale = await r.second("stale-increment");

      await open(r, () => "first\n");
      await open(stale, (current) => `${current}second\n`);

      const first = await deliverCommit(r);

      assert.equal(first.exit, 0, JSON.stringify(first));

      const one = head(r);

      assert.equal(r.git(["rev-parse", `${one}^`]), start);

      // An increment built without the first one fails its verification.
      const staleCheck = await stale.run(["check", "run"]);

      assert.equal(staleCheck.output.reason, "checks-failed");

      const second = await r.second("next-increment");

      await open(second, (current) => `${current}second\n`);

      r.git(["merge-base", "--is-ancestor", one, "HEAD"], second.integration);

      const secondCheck = await second.run(["check", "run"]);

      assert.equal(secondCheck.output.ok, true);

      const next = await deliverCommit(second);

      assert.equal(next.exit, 0, JSON.stringify(next));
      assert.equal(r.git(["rev-parse", "HEAD^"]), one);
      assert.equal(r.git(["rev-list", "--count", `${start}..HEAD`]), "2");
      assert.equal(
        fs.readFileSync(path.join(r.root, "src/file.ts"), "utf-8"),
        "first\nsecond\n"
      );
      assert.equal(rows(r, "committed").length, 1);
      assert.equal(rows(second, "committed").length, 1);
    } finally {
      r.cleanup();
    }
  });
});
