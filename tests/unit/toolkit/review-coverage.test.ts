import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { admission } from "../../../skills/dispatch/scripts/toolkit/review-admission.ts";
import { defined } from "../../helpers/guards.ts";
import { pendingRun, reviewResult } from "../../helpers/session-results.ts";
import {
  CLEAN,
  MUST_FINDING,
  PLATFORMS,
  coverageReview,
} from "./helpers/review-model-fixture.ts";

test("open slot rerun selects whole-target scope and leaves narrowing unchanged once nothing is open", async () => {
  const t = await coverageReview(4);

  try {
    t.failing.add("claude");

    const first = await t.review();

    assert.equal(first.exit, 0, JSON.stringify(first.output));
    assert.deepEqual(
      t.findings(1).failed.map((reply) => reply.slot),
      ["claude[0]"]
    );
    t.failing.clear();
    t.calls.length = 0;

    const second = await t.review();

    assert.equal(second.exit, 0, JSON.stringify(second.output));

    const metadata = t.round(2);

    assert.equal(metadata.coverage, "open");
    assert.equal(metadata.coverageUse, undefined);
    assert.deepEqual(t.targets(2), ["claude[0]"]);
    assert.equal(
      metadata.scope,
      `Re-review round 2 (coverage) — changed paths: src/work.ts; comparison: ${metadata.target.base}..${metadata.target.head}`
    );
    assert.deepEqual(
      t.calls.map((call) => call.platform),
      ["claude"]
    );
    assert.ok(defined(t.calls[0], "call").prompt.includes(metadata.scope));

    // Narrowing needs a changed target.
    await t.change();
    const third = await t.review();

    assert.equal(third.exit, 0, JSON.stringify(third.output));
    assert.match(t.round(3).scope, /^Re-review round 3 \(narrowed\)/u);
    assert.equal(t.round(3).coverage, undefined);
  } finally {
    t.close();
  }
});

test("an open slot rerun selects whole-target scope with the full roster after a decisive finding", async () => {
  const t = await coverageReview(4);

  try {
    t.failing.add("claude");
    t.replies.set("codex", MUST_FINDING);

    const first = await t.review();

    assert.equal(first.exit, 0, JSON.stringify(first.output));

    await t.accept("R1-F001");
    t.failing.clear();
    t.replies.delete("codex");
    t.calls.length = 0;

    const second = await t.review();

    assert.equal(second.exit, 0, JSON.stringify(second.output));
    assert.equal(t.round(2).coverage, "full");
    assert.deepEqual(t.targets(2), ["claude[0]", "codex[0]", "opencode[0]"]);
    assert.match(
      t.round(2).scope,
      /^Re-review round 2 \(coverage\) — changed paths: src\/work\.ts; comparison: /u
    );
    assert.deepEqual(
      t.calls.map((call) => call.platform).toSorted(),
      PLATFORMS
    );
  } finally {
    t.close();
  }
});

test("a coverage round follows an all-failed narrowed round at whole-target scope", async () => {
  const t = await coverageReview(4);

  try {
    const first = await t.review();

    assert.equal(first.exit, 0, JSON.stringify(first.output));

    const narrowed = defined(t.targets(1)[0], "target");
    const platform = narrowed.replace(/\[\d+\]$/u, "");

    t.failing.add(platform);
    await t.change();

    const second = await t.review();

    assert.equal(second.exit, 0, JSON.stringify(second.output));
    assert.match(t.round(2).scope, /^Re-review round 2 \(narrowed\)/u);
    assert.equal(t.round(1).mode, "full");
    assert.equal(t.round(2).mode, "narrowed");
    assert.deepEqual(
      t.findings(2).failed.map((reply) => reply.slot),
      [narrowed]
    );
    t.failing.clear();

    const third = await t.review();

    assert.equal(third.exit, 0, JSON.stringify(third.output));
    assert.equal(t.round(3).coverage, "open");
    assert.deepEqual(t.targets(3), [narrowed]);
  } finally {
    t.close();
  }
});

test("a coverage round past the cap counts an all-failed open-only round as used and stops for a user decision", async () => {
  const t = await coverageReview(1);

  try {
    t.failing.add("claude");
    t.failing.add("codex");

    const first = await t.review();

    assert.equal(first.exit, 0, JSON.stringify(first.output));

    const used = await t.review();

    assert.equal(used.exit, 0, JSON.stringify(used.output));
    assert.equal(t.round(2).coverageUse, "free");
    assert.deepEqual(t.targets(2), ["claude[0]", "codex[0]"]);
    assert.equal(reviewResult(used).round, 2);
    assert.equal(t.findings(2).failed.length, 2);

    const stopped = await t.review();

    assert.equal(stopped.output.reason, "coverage-decision");
    assert.match(stopped.output.summary, /accept[\s\S]*grant/u);
    assert.equal(fs.existsSync(path.join(t.dir(3), "round.json")), false);
    t.failing.clear();

    await appendRecords(
      t.f.session,
      {
        kind: "escalation",
        by: "user",
        quote: "one more try",
        key: "coverage:code-integration:1",
        data: {
          id: "coverage:code-integration:1",
          state: "resolved",
          summary: "grant: platform restored",
        },
      },
      t.f.deps
    );

    const granted = await t.review();

    assert.equal(granted.exit, 0, JSON.stringify(granted.output));
    assert.equal(t.round(3).coverageUse, "grant");
    assert.equal(t.round(3).coverage, "open");

    assert.equal(
      admission(t.f.session, foldLedger(t.f.session), "code-integration").budget
        .state,
      "optional",
      "the grant is consumed and nothing is left open"
    );
  } finally {
    t.close();
  }
});

test("an accepted MUST past a used coverage round runs the full roster with no grant", async () => {
  const t = await coverageReview(1);

  try {
    t.failing.add("claude");
    t.failing.add("codex");

    const first = await t.review();

    assert.equal(first.exit, 0, JSON.stringify(first.output));
    t.failing.delete("claude");
    t.replies.set("claude", MUST_FINDING);

    const second = await t.review();

    assert.equal(second.exit, 0, JSON.stringify(second.output));
    assert.equal(t.round(2).coverageUse, "free");

    await t.accept("R2-F001");
    t.failing.clear();
    t.replies.clear();

    const third = await t.review();

    assert.equal(third.exit, 0, JSON.stringify(third.output));
    assert.equal(t.round(3).coverage, "full");
    assert.equal(t.round(3).coverageUse, undefined);
  } finally {
    t.close();
  }
});

test("a full-roster all-failed coverage round reuses its number and keeps every failure through retry and native resume", async () => {
  const t = await coverageReview(1);

  try {
    for (const platform of PLATFORMS) {
      t.failing.add(platform);
    }

    const failed = await t.review();

    assert.equal(failed.output.reason, "review-failed");
    assert.equal(t.attempts(1).length, 3);
    assert.deepEqual(
      t
        .attempts(1)
        .map((entry) => entry.slot)
        .toSorted(),
      ["claude[0]", "codex[0]", "opencode[0]"]
    );

    const retried = await t.review();

    assert.equal(retried.output.reason, "review-failed");
    assert.equal(t.attempts(1).length, 6);
    assert.equal(fs.existsSync(path.join(t.dir(1), "findings.json")), false);
    assert.equal(fs.existsSync(path.join(t.dir(2), "round.json")), false);

    t.f.caller.host = "claude";

    const launched = await t.review();

    assert.equal(launched.output.reason, "native-pending");
    assert.equal(pendingRun(launched).cliWave, "pending");
    assert.equal(t.attempts(1).length, 6);

    const pending = await t.review();

    assert.equal(pending.output.reason, "native-pending");
    assert.equal(pendingRun(pending).cliWave, "done");
    assert.equal(t.attempts(1).length, 8);
    fs.writeFileSync(
      defined(pendingRun(pending).pending[0], "pending").replyPath,
      CLEAN
    );

    const resumed = await t.review();

    assert.equal(resumed.exit, 0, JSON.stringify(resumed.output));
    assert.equal(reviewResult(resumed).round, 1);
    assert.equal(t.findings(1).failed.length, 2);
    assert.equal(t.attempts(1).length, 10);
    assert.ok(
      t
        .attempts(1)
        .every((entry) => entry.wholeTarget && Number.isSafeInteger(entry.seq))
    );
  } finally {
    t.close();
  }
});
