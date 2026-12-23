import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { defined, narrow, text, withFields } from "../../helpers/guards.ts";
import {
  cleanups,
  commit,
  crashAfterCommit,
  hasCheckpoint,
  integrated,
  noReason,
  removal,
  subject,
  target,
  zeroCounts,
} from "./helpers/test-cleanup-fixture.ts";

// SECTION: Test cleanup commit records and crash recovery
test("zero-count test cleanup on a dirty tree commits the rewrite and records an empty cleanup", async () => {
  const r = await integrated();

  try {
    const before = await r.gitOut(["rev-parse", "HEAD"], r.integration);

    fs.writeFileSync(path.join(r.integration, target), "rewritten\n");
    assert.equal(await hasCheckpoint(r), false);

    const done = await commit(r, zeroCounts);

    assert.equal(done.output.ok, true, JSON.stringify(done));

    const head = await r.gitOut(["rev-parse", "HEAD"], r.integration);

    const beforeTree = await r.gitOut(
      ["rev-parse", `${before}^{tree}`],
      r.integration
    );

    assert.notEqual(head, before);
    assert.match(
      await r.gitOut(["log", "-1", "--format=%B"], r.integration),
      /Dispatch-Test-Cleanup-Data: /u
    );
    assert.deepEqual(
      cleanups(r).map((row) => row.data),
      [
        {
          phase: "test-cleanup",
          from: before,
          fromTree: beforeTree,
          to: head,
          ...zeroCounts,
          reason: "remove step tests",
        },
      ]
    );
    assert.equal(await hasCheckpoint(r), true);

    const repeated = await commit(r, zeroCounts);

    assert.equal(repeated.output.reason, "test-cleanup-recorded");
  } finally {
    r.cleanup();
  }
});

test("test cleanup on a clean tree refuses non-zero counts without a trailer and records zero counts with the synthesized reason and no commit", async () => {
  const r = await integrated();

  try {
    const head = await r.gitOut(["rev-parse", "HEAD"], r.integration);
    const tree = await r.gitOut(["rev-parse", `${head}^{tree}`], r.integration);
    const refused = await commit(r, removal);

    assert.equal(refused.output.reason, "no-changes");
    assert.equal(await r.gitOut(["rev-parse", "HEAD"], r.integration), head);
    assert.equal(cleanups(r).length, 0);
    assert.equal(await hasCheckpoint(r), false);

    const done = await commit(r, zeroCounts, undefined, noReason);

    assert.equal(done.output.ok, true, JSON.stringify(done));
    assert.equal(await r.gitOut(["rev-parse", "HEAD"], r.integration), head);
    assert.deepEqual(
      cleanups(r).map((row) => row.data),
      [
        {
          phase: "test-cleanup",
          from: head,
          fromTree: tree,
          to: head,
          ...zeroCounts,
          reason: "test cleanup: deleted 0, merged 0",
        },
      ]
    );
    assert.equal(await hasCheckpoint(r), true);
  } finally {
    r.cleanup();
  }
});

for (const { title, payload, args, edit, recorded, header } of [
  {
    title: "a zero-count payload",
    payload: zeroCounts,
    args: undefined,
    edit: (file: string) => {
      fs.writeFileSync(file, "rewritten\n");
    },
    recorded: "remove step tests",
    header: "fix(dispatch): remove step tests",
  },
  {
    title: "an overlong explicit reason, retried without --reason,",
    payload: removal,
    args: ["--reason", `remove  step tests ${"x".repeat(100)}`],
    edit: (file: string) => {
      fs.rmSync(file);
    },
    recorded: `remove step tests ${"x".repeat(67)}`,
    header: `fix(dispatch): remove step tests ${"x".repeat(67)}`,
  },
  {
    title: "a reason synthesized from the payload",
    payload: removal,
    args: noReason,
    edit: (file: string) => {
      fs.rmSync(file);
    },
    recorded: "test cleanup: deleted 2, merged 1",
    header: "fix(dispatch): test cleanup: deleted 2, merged 1",
  },
]) {
  test(`an interrupted test cleanup commit with ${title} records on retry without a second commit`, async () => {
    const r = await integrated();

    try {
      const before = await r.gitOut(["rev-parse", "HEAD"], r.integration);

      edit(path.join(r.integration, target));

      const crashed = await commit(r, payload, crashAfterCommit, args);

      assert.equal(crashed.exit, 2);
      assert.equal(cleanups(r).length, 0);

      const head = await r.gitOut(["rev-parse", "HEAD"], r.integration);

      assert.notEqual(head, before);
      assert.equal(await subject(r), header);

      const mismatched = await commit(
        r,
        { ...payload, deleted: 9 },
        undefined,
        noReason
      );

      assert.equal(mismatched.output.ok, false);

      const retried = await commit(r, payload, undefined, noReason);

      assert.equal(retried.output.ok, true, JSON.stringify(retried));
      assert.equal(
        narrow(retried.value, withFields({ reason: text })).reason,
        recorded
      );
      assert.equal(await r.gitOut(["rev-parse", "HEAD"], r.integration), head);
      assert.equal(cleanups(r).length, 1);

      const { data } = defined(cleanups(r)[0], "cleanup record");

      assert.equal(data.from, before);
      assert.equal(data.reason, recorded);
      assert.equal(await hasCheckpoint(r), true);
    } finally {
      r.cleanup();
    }
  });
}

test("a cleanup of a commit that Git no longer holds is no checkpoint, and a Git fault is no answer", async () => {
  const r = await integrated();

  try {
    await commit(r, zeroCounts);
    assert.equal(await hasCheckpoint(r), true);

    r.git.fail((args) => args[0] === "merge-base", {
      exit: 128,
      stderr: "fatal: from merge-base",
    });
    await assert.rejects(hasCheckpoint(r), /fatal: from merge-base/u);

    r.git.fail((args) => args.some((arg) => arg.endsWith("^{commit}")), {
      exit: 1,
    });
    assert.equal(await hasCheckpoint(r), false);
  } finally {
    r.cleanup();
  }
});
