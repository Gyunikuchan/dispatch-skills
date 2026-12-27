import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { foldLedger } from "../../skills/dispatch/scripts/toolkit/ledger.ts";
import { crashAt } from "../helpers/session-call.ts";
import { head, integrationHead } from "./helpers/delivery-run.ts";
import { toolkitRepo } from "./helpers/toolkit-repo.ts";

test("moves an unused checkout to a moved caller once, also after a stop between the branch move and its record", async () => {
  const f = await toolkitRepo();

  const commitCaller = (name: string) => {
    fs.writeFileSync(path.join(f.root, name), name);
    f.git(["add", name]);
    f.git(["commit", "-m", name]);

    return head(f);
  };

  const openings = () =>
    foldLedger(f.session).records.flatMap((row) =>
      row.kind === "integrate" && row.data.phase === "opened"
        ? [row.data.base]
        : []
    );

  await f.run(["check", "run"]);

  const moved = commitCaller("first.txt");

  const stopped = await f.run(["check", "run"], crashAt("refresh:after-move"));

  assert.equal(stopped.exit, 2);
  assert.equal(integrationHead(f), moved);
  assert.equal(openings().length, 1);

  const rerun = await f.run(["check", "run"]);

  assert.equal(rerun.output.ok, true);
  assert.equal(openings().length, 2);
  assert.equal(openings().at(-1), moved);

  await f.run(["check", "run"]);

  assert.equal(openings().length, 2);
});
