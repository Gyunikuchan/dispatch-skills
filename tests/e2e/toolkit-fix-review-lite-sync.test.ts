import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { isRecord } from "../../skills/dispatch/scripts/lib/json.ts";
import { appendRecords } from "../../skills/dispatch/scripts/toolkit/ledger.ts";
import { defined, narrow, text, withFields } from "../helpers/guards.ts";
import { snapshot } from "./helpers/repo-snapshot.ts";
import {
  DELIVER,
  planSource,
  ruleFixesUnaffected,
  toolkitRepo,
} from "./helpers/toolkit-repo.ts";

type Repo = Awaited<ReturnType<typeof toolkitRepo>>;

const SYNC_FILES = {
  "keep.txt": "keep\n",
  "other.txt": "other\n",
  "second.txt": "second\n",
};

const SYNC_SKELETON_TEXT =
  "kind sync; raised <n>; confirmed <n>; unhandled mechanism <raised>/<confirmed>; rejected <id: evidence | none>";

// One integrated increment: the writer changes src/file.ts and the integration holds it; each call gets its own copy of one build.
const integratedState = snapshot(
  "fix-review-lite-sync-increment",
  async (files: Record<string, string>) => {
    const r = await toolkitRepo(planSource, files);

    await r.level();

    const made = await r.run(["worktree", "create", "T1"]);

    const writer = path.join(
      r.session,
      narrow(made.value, withFields({ path: text })).path
    );

    fs.mkdirSync(path.join(writer, "src"), { recursive: true });
    fs.writeFileSync(path.join(writer, "src/file.ts"), "delivered\n");

    const landed = await r.run(["worktree", "land", "T1"]);

    assert.equal(landed.exit, 0, JSON.stringify(landed));

    return { r };
  }
);

const integratedRepo = async (files: Record<string, string> = SYNC_FILES) => {
  const { r } = await integratedState(files);

  return r;
};

const callerCommit = (r: Repo, files: Record<string, string>) => {
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(r.root, name)), { recursive: true });
    fs.writeFileSync(path.join(r.root, name), content);
  }

  r.git(["add", "--", ...Object.keys(files)]);
  r.git(["commit", "-q", "-m", "caller change"]);

  return r.git(["rev-parse", "HEAD"]);
};

const deliver = async (r: Repo) => await r.run(DELIVER);

const expectRefusal = (
  result: { exit: number; output: { reason?: string | undefined } },
  reason: string
) => {
  assert.equal(result.exit, 4, JSON.stringify(result));
  assert.equal(result.output.reason, reason, JSON.stringify(result.output));
};

// Commits a change in the integration worktree as a repair; a null content removes the file.
const repair = async (r: Repo, files: Record<string, string | null>) => {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(r.integration, name);

    if (content === null) {
      fs.rmSync(file);
    } else {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    }
  }

  const fixed = await r.run(["worktree", "commit", "--reason", "fix"]);

  assert.equal(fixed.exit, 0, JSON.stringify(fixed));

  return r.git(["rev-parse", "HEAD"], r.integration);
};

// A sync that conflicts on src/file.ts and is resolved by hand, then checked.
const resolvedSync = async (r: Repo) => {
  callerCommit(r, { "src/file.ts": "caller\n" });
  expectRefusal(await deliver(r), "sync-conflict");
  fs.writeFileSync(path.join(r.integration, "src/file.ts"), "resolved\n");
  r.git(["add", "--", "src/file.ts"], r.integration);
  expectRefusal(await deliver(r), "checks-required");

  const checkRun = await r.run(["check", "run"]);

  assert.equal(checkRun.exit, 0, JSON.stringify(checkRun));

  return r.git(["rev-parse", "HEAD"], r.integration);
};

// The no-target brief of a session: its result fields, brief text and diff text.
const syncBrief = async (r: Repo) => {
  const result = await r.run(["brief", "fix-review-lite"]);

  assert.equal(result.exit, 0, JSON.stringify(result));
  assert.ok(isRecord(result.value));

  const { briefPath, diffPath } = narrow(
    result.value,
    withFields({ briefPath: text, diffPath: text })
  );

  return {
    value: result.value,
    brief: fs.readFileSync(briefPath, "utf-8"),
    diff: fs.readFileSync(diffPath, "utf-8"),
  };
};

// The labelled sections of a sync diff file, one title per section.
const sectionTitles = (diff: string) =>
  diff.split("\n").filter((line) => line.startsWith("=== "));

// The note skeleton that the delivery refusal names for the merge still owed.
const refusalSkeleton = async (r: Repo) => {
  await r.run(["check", "run"]);
  await ruleFixesUnaffected(r);

  const refusal = await deliver(r);

  expectRefusal(refusal, "sync-review-required");
  assert.ok(isRecord(refusal.value));

  return refusal.value["skeleton"];
};

test("brief fix-review-lite without a target renders the owed sync merge with its parents, merge base, side sections and repair", async () => {
  const r = await integratedRepo();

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
      data: { text: SYNC_SKELETON_TEXT },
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

    assert.deepEqual(await refusalSkeleton(r), value["noteSkeleton"]);
  } finally {
    r.cleanup();
  }
});

test("brief fix-review-lite renders repair-only sync debt and keys a repeat after a note and a second repair one above", async () => {
  const r = await integratedRepo();

  try {
    callerCommit(r, { "other.txt": "changed\n" });
    expectRefusal(await deliver(r), "checks-required");

    const merge = r.git(["rev-parse", "HEAD"], r.integration);
    const first = await repair(r, { "keep.txt": "repaired\n" });
    const once = await syncBrief(r);

    assert.equal(once.value["noteKey"], `sync-review:${merge}:1`);
    assert.equal(sectionTitles(once.diff).length, 1);
    assert.ok(once.brief.includes(first));
    assert.deepEqual(await refusalSkeleton(r), once.value["noteSkeleton"]);

    await appendRecords(
      r.session,
      {
        kind: "note",
        by: "orchestrator",
        key: `sync-review:${merge}:1`,
        data: { text: "kind sync; raised 0; confirmed 0; rejected none" },
      },
      r.deps
    );

    const nothing = await r.run(["brief", "fix-review-lite"]);

    expectRefusal(nothing, "nothing-to-review");

    const second = await repair(r, { "second.txt": "repaired too\n" });
    const again = await syncBrief(r);

    assert.equal(again.value["noteKey"], `sync-review:${merge}:2`);
    assert.equal(sectionTitles(again.diff).length, 2);
    assert.ok(again.brief.includes(first) && again.brief.includes(second));
    assert.deepEqual(await refusalSkeleton(r), again.value["noteSkeleton"]);
  } finally {
    r.cleanup();
  }
});

test("brief fix-review-lite renders every repair after an already-held sync whose merge has one parent, with no side sections", async () => {
  const r = await integratedRepo();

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
    expectRefusal(await deliver(r), "checks-required");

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
  const r = await integratedRepo();

  try {
    // A hand-resolved sync owes a review until its note lands.
    const merge = await resolvedSync(r);

    const sync = await syncBrief(r);

    assert.equal(sync.value["merge"], merge);
  } finally {
    r.cleanup();
  }
});
