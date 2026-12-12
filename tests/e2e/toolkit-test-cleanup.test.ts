import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { fixHeader } from "../../skills/dispatch/scripts/toolkit/integrate.ts";
import { defined, narrow, text, withFields } from "../helpers/guards.ts";
import {
  cleanups,
  commit,
  crashAfterCommit,
  hasCheckpoint,
  integrated,
  noReason,
  removal,
  source,
  subject,
  target,
  zeroCounts,
} from "./helpers/test-cleanup-fixture.ts";

// SECTION: Test cleanup commit records and crash recovery
test("test cleanup commit records removed criteria and counts once", async () => {
  const r = await integrated();

  try {
    const before = r.git(["rev-parse", "HEAD"], r.integration);

    fs.rmSync(path.join(r.integration, target));

    const done = await commit(r, removal);

    assert.equal(done.output.ok, true, JSON.stringify(done));

    const head = r.git(["rev-parse", "HEAD"], r.integration);

    assert.notEqual(head, before);
    assert.match(
      r.git(["log", "-1", "--format=%B"], r.integration),
      /Dispatch-Test-Cleanup-Data: /u
    );

    const [record] = cleanups(r);

    const first = defined(record, "cleanup record");

    assert.equal(cleanups(r).length, 1);
    assert.deepEqual(
      {
        from: first.data["from"],
        fromTree: first.data["fromTree"],
        to: first.data["to"],
        removed: first.data["removed"],
        deleted: first.data["deleted"],
        merged: first.data["merged"],
        trees: first.data["trees"],
        reason: first.data["reason"],
      },
      {
        from: before,
        fromTree: r.git(["rev-parse", `${before}^{tree}`], r.integration),
        to: head,
        ...removal,
        trees: {
          SC1: r.git(["rev-parse", `${before}^{tree}`], r.integration),
        },
        reason: "remove step tests",
      }
    );

    fs.writeFileSync(path.join(r.integration, "src/file.ts"), "again\n");

    const repeated = await commit(r, removal);

    assert.equal(repeated.output.reason, "test-cleanup-recorded");
    assert.equal(cleanups(r).length, 1);
  } finally {
    r.cleanup();
  }
});

test("zero-count test cleanup on a dirty tree commits the rewrite and records an empty cleanup", async () => {
  const r = await integrated();

  try {
    const before = r.git(["rev-parse", "HEAD"], r.integration);

    fs.writeFileSync(path.join(r.integration, target), "rewritten\n");
    assert.equal(await hasCheckpoint(r), false);

    const done = await commit(r, zeroCounts);

    assert.equal(done.output.ok, true, JSON.stringify(done));

    const head = r.git(["rev-parse", "HEAD"], r.integration);
    const beforeTree = r.git(["rev-parse", `${before}^{tree}`], r.integration);

    assert.notEqual(head, before);
    assert.match(
      r.git(["log", "-1", "--format=%B"], r.integration),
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
          trees: {},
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
    const head = r.git(["rev-parse", "HEAD"], r.integration);
    const tree = r.git(["rev-parse", `${head}^{tree}`], r.integration);
    const refused = await commit(r, removal);

    assert.equal(refused.output.reason, "no-changes");
    assert.equal(r.git(["rev-parse", "HEAD"], r.integration), head);
    assert.equal(cleanups(r).length, 0);
    assert.equal(await hasCheckpoint(r), false);

    const done = await commit(r, zeroCounts, undefined, noReason);

    assert.equal(done.output.ok, true, JSON.stringify(done));
    assert.equal(r.git(["rev-parse", "HEAD"], r.integration), head);
    assert.deepEqual(
      cleanups(r).map((row) => row.data),
      [
        {
          phase: "test-cleanup",
          from: head,
          fromTree: tree,
          to: head,
          ...zeroCounts,
          trees: {},
          reason: "test cleanup: deleted 0, merged 0, removed none",
        },
      ]
    );
    assert.equal(await hasCheckpoint(r), true);
  } finally {
    r.cleanup();
  }
});

test("an interrupted zero-count test cleanup commit records on retry without a second commit", async () => {
  const r = await integrated();

  try {
    const before = r.git(["rev-parse", "HEAD"], r.integration);

    fs.writeFileSync(path.join(r.integration, target), "rewritten\n");

    const crashed = await commit(r, zeroCounts, (point) => {
      if (point === "commit:after-commit") {
        throw new Error("crash");
      }
    });

    assert.equal(crashed.exit, 2);
    assert.equal(cleanups(r).length, 0);

    const head = r.git(["rev-parse", "HEAD"], r.integration);

    assert.notEqual(head, before);

    const retried = await commit(r, zeroCounts);

    assert.equal(retried.output.ok, true, JSON.stringify(retried));
    assert.equal(r.git(["rev-parse", "HEAD"], r.integration), head);
    assert.equal(
      defined(cleanups(r)[0], "cleanup record").data["from"],
      before
    );
    assert.equal(await hasCheckpoint(r), true);
  } finally {
    r.cleanup();
  }
});

test("an interrupted test cleanup commit with split trailers and an overlong explicit reason records the header form on retry without --reason and without a second commit", async () => {
  const criterion = `SC${"1".repeat(320)}`;

  const data = { ...removal, removed: [criterion] };

  const r = await integrated(true, source.replaceAll("SC1", criterion));

  try {
    const before = r.git(["rev-parse", "HEAD"], r.integration);

    fs.rmSync(path.join(r.integration, target));

    const crashed = await commit(r, data, crashAfterCommit, [
      "--reason",
      `remove  step tests ${"x".repeat(100)}`,
    ]);

    assert.equal(crashed.exit, 2);
    assert.equal(cleanups(r).length, 0);

    const head = r.git(["rev-parse", "HEAD"], r.integration);

    assert.notEqual(head, before);

    const lines = r
      .git(["log", "-1", "--format=%B"], r.integration)
      .split(/\r?\n/u);

    assert.ok(lines.every((line) => line.length <= 100));
    assert.ok(
      lines.filter((line) => line.startsWith("Dispatch-Test-Cleanup-Data: "))
        .length > 1
    );

    const mismatched = await commit(
      r,
      { ...data, deleted: 9 },
      undefined,
      noReason
    );

    assert.equal(mismatched.output.ok, false);

    const retried = await commit(r, data, undefined, noReason);

    assert.equal(retried.output.ok, true, JSON.stringify(retried));
    assert.equal(r.git(["rev-parse", "HEAD"], r.integration), head);
    assert.equal(cleanups(r).length, 1);

    const recorded = defined(cleanups(r)[0], "cleanup record").data;

    assert.equal(recorded["from"], before);
    assert.equal(recorded["reason"], `remove step tests ${"x".repeat(67)}`);
  } finally {
    r.cleanup();
  }
});

test("a test cleanup commit without --reason synthesizes its reason from the payload and records it on retry after a crash without a second commit", async () => {
  const r = await integrated();

  try {
    const expected = "test cleanup: deleted 2, merged 1, removed SC1";

    fs.rmSync(path.join(r.integration, target));

    const crashed = await commit(r, removal, crashAfterCommit, noReason);

    assert.equal(crashed.exit, 2);
    assert.equal(cleanups(r).length, 0);

    const head = r.git(["rev-parse", "HEAD"], r.integration);

    assert.equal(subject(r), fixHeader(expected));

    const retried = await commit(r, removal, undefined, noReason);

    assert.equal(retried.output.ok, true, JSON.stringify(retried));
    assert.equal(
      narrow(retried.value, withFields({ reason: text })).reason,
      expected
    );
    assert.equal(r.git(["rev-parse", "HEAD"], r.integration), head);
    assert.equal(
      defined(cleanups(r)[0], "cleanup record").data["reason"],
      expected
    );
  } finally {
    r.cleanup();
  }
});
