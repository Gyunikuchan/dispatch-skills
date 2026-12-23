import assert from "node:assert/strict";
import { test } from "node:test";

import { appendRecords } from "../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import { defined } from "../helpers/guards.ts";
import { refused } from "./helpers/delivery-run.ts";
import {
  prepared,
  callerCommit,
  repair,
  syncBrief,
  sectionTitles,
  resolveInIntegration,
  checked,
  integrationHead,
} from "./helpers/sync-fixture.ts";
import type { Repo } from "./helpers/sync-fixture.ts";
import { deliver } from "./helpers/toolkit-repo.ts";

// A sync that conflicts on src/file.ts and is resolved by hand, then checked.
const resolvedSync = async (r: Repo) => {
  callerCommit(r, { "src/file.ts": "caller\n" });
  refused(await deliver(r), "sync-conflict");
  resolveInIntegration(r, { "src/file.ts": "resolved\n" });
  refused(await deliver(r), "checks-required");

  await checked(r);

  return integrationHead(r);
};

test("brief fix-review-lite without a target renders the owed sync merge with its parents, merge base, side sections and repair", async () => {
  const r = await prepared();

  try {
    const merge = await resolvedSync(r);

    const [, first = "", second = ""] = r
      .git(["rev-list", "--parents", "-n", "1", merge], r.integration)
      .split(" ");

    const mergeBase = r.git(["merge-base", first, second], r.integration);
    const repaired = await repair(r, { "keep.txt": "repaired\n" });
    const { value, brief, diff } = await syncBrief(r);

    assert.equal(value["merge"], merge);
    assert.equal(value["noteKey"], `sync-review:${merge}:1`);
    assert.deepEqual(value["noteSkeleton"], {
      kind: "note",
      by: "orchestrator",
      key: `sync-review:${merge}:1`,
      data: { text: `kind sync; commits=${merge},${repaired}` },
    });

    for (const fact of [merge, first, second, mergeBase, repaired]) {
      assert.ok(brief.includes(fact), fact);
    }

    assert.ok(brief.includes("src/file.ts"));

    // The path has three side sections and the repair one section; the file the repair changes has no side section.
    const titles = sectionTitles(diff);

    assert.equal(titles.length, 4, titles.join("\n"));
    assert.equal(
      titles.filter((line) => line.includes("src/file.ts")).length,
      3
    );
    assert.ok(defined(titles.at(-1)).includes(repaired));
    assert.match(diff, /^\+delivered$/mu);
    assert.match(diff, /^\+caller$/mu);
    assert.match(diff, /^\+resolved$/mu);
    assert.match(diff, /^\+repaired$/mu);
  } finally {
    r.cleanup();
  }
});

test("brief fix-review-lite renders repair-only sync debt and keys a repeat after a note and a second repair one above", async () => {
  const r = await prepared();

  try {
    callerCommit(r, { "other.txt": "changed\n" });
    refused(await deliver(r), "checks-required");

    const merge = r.git(["rev-parse", "HEAD"], r.integration);
    const first = await repair(r, { "keep.txt": "repaired\n" });
    const once = await syncBrief(r);

    assert.equal(once.value["noteKey"], `sync-review:${merge}:1`);
    assert.equal(sectionTitles(once.diff).length, 1);
    assert.ok(once.brief.includes(first));
    assert.deepEqual(once.value["noteSkeleton"], {
      kind: "note",
      by: "orchestrator",
      key: `sync-review:${merge}:1`,
      data: { text: `kind sync; commits=${first}` },
    });

    await appendRecords(
      r.session,
      {
        kind: "note",
        by: "orchestrator",
        key: `sync-review:${merge}:1`,
        data: {
          text: `kind sync; commits=${first}; raised 0; confirmed 0; rejected none`,
        },
      },
      r.deps
    );

    const nothing = await r.run(["brief", "fix-review-lite"]);

    refused(nothing, "nothing-to-review");

    const second = await repair(r, { "second.txt": "repaired too\n" });
    const again = await syncBrief(r);

    assert.equal(again.value["noteKey"], `sync-review:${merge}:2`);
    assert.equal(sectionTitles(again.diff).length, 1);
    assert.ok(again.brief.includes(second) && !again.brief.includes(first));
    assert.deepEqual(again.value["noteSkeleton"], {
      kind: "note",
      by: "orchestrator",
      key: `sync-review:${merge}:2`,
      data: { text: `kind sync; commits=${second}` },
    });
  } finally {
    r.cleanup();
  }
});

test("brief fix-review-lite renders every repair after an already-held sync whose merge has one parent, with no side sections", async () => {
  const r = await prepared();

  try {
    const moved = callerCommit(r, { "other.txt": "changed\n" });

    r.git(["rebase", moved], r.integration);

    const held = r.git(["rev-parse", "HEAD"], r.integration);

    assert.equal(
      r
        .git(["rev-list", "--parents", "-n", "1", held], r.integration)
        .split(" ").length,
      2,
      "the held merge has one parent"
    );
    refused(await deliver(r), "checks-required");

    const repaired = await repair(r, { "keep.txt": "repaired\n" });
    const { value, brief, diff } = await syncBrief(r);

    assert.equal(value["merge"], held);
    assert.ok(brief.includes(held) && brief.includes(repaired));
    assert.doesNotMatch(brief, /merge base/iu);
    assert.equal(sectionTitles(diff).length, 1);
    assert.match(diff, /^\+repaired$/mu);
  } finally {
    r.cleanup();
  }
});

test("brief fix-review-lite without a target renders a hand-resolved sync review", async () => {
  const r = await prepared();

  try {
    // A hand-resolved sync owes a review until its note lands.
    const merge = await resolvedSync(r);

    const sync = await syncBrief(r);

    assert.equal(sync.value["merge"], merge);
  } finally {
    r.cleanup();
  }
});
