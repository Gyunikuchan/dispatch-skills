import assert from "node:assert/strict";
import { test } from "node:test";

import {
  currentHashes,
  foldLedger,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { binding } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { appendOne } from "../../helpers/append-one.ts";
import type { JsonObject } from "../../helpers/guards.ts";
import { recordBound } from "../../helpers/ledger-setup.ts";
import { sessionFixture } from "../../helpers/session-world.ts";

test("an approval needs a bind and the current hashes, and its retry dedupes after a change", async () => {
  const f = sessionFixture({ memory: true });

  f.artifact("s.spec.md", "spec");
  f.artifact("p.plan.md", "plan");
  f.artifact("d.design.md", "design");

  const paths = { spec: "s.spec.md", plan: "p.plan.md" };
  const hashes = currentHashes(f.root, paths);

  const approve = async (key: string, data: JsonObject = hashes) =>
    await appendOne(
      f.session,
      { kind: "approval", key, by: "user", quote: "yes", data },
      f.deps
    );

  await assert.rejects(approve("unbound"), {
    reason: "invalid-record",
    message: /append a bind record/u,
  });

  await recordBound(f, paths);
  await assert.rejects(
    approve("unbound-design", { ...hashes, design: hashes.spec }),
    { reason: "approval-stale" }
  );

  const approved = await approve("approval");

  f.artifact("p.plan.md", "changed");

  const retry = await approve("approval");

  assert.deepEqual(
    { seq: retry.seq, deduped: retry.deduped },
    { seq: approved.seq, deduped: true }
  );
  await assert.rejects(approve("changed"), { reason: "approval-stale" });

  f.artifact("p.plan.md", "plan");

  const again = await approve("approval-again");

  assert.equal(again.deduped, false);
});

test("a plan-and-design bind keeps requiring an approval of all three artifacts", async () => {
  const f = sessionFixture({ memory: true });

  let n = 0;

  const add = async (kind: string, data: JsonObject, extra: JsonObject = {}) =>
    await appendOne(
      f.session,
      { kind, data, by: "orchestrator", key: `k${(n += 1) - 1}`, ...extra },
      f.deps
    );

  f.artifact("s.spec.md", "spec");
  f.artifact("p.plan.md", "plan");
  f.artifact("d.design.md", "design");

  await recordBound(f, {
    spec: "s.spec.md",
    plan: "p.plan.md",
    design: "d.design.md",
  });

  const hashes = currentHashes(f.root, binding(foldLedger(f.session)));
  const user = { by: "user", quote: "yes" };

  for (const omitted of ["spec", "plan", "design"] as const) {
    const { [omitted]: _gone, ...rest } = hashes;

    await assert.rejects(
      add("approval", rest, user),
      omitted === "spec"
        ? { reason: "invalid-record" }
        : { reason: "approval-stale" },
      omitted
    );
  }

  const approved = await add(
    "approval",
    { ...hashes, allIncrements: true },
    user
  );

  assert.equal(approved.deduped, false);
});
