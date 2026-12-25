import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import type { JsonObject } from "../../../skills/dispatch/scripts/lib/json.ts";
import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { storyState } from "../../../skills/dispatch/scripts/toolkit/story-state.ts";
import { defined } from "../../helpers/guards.ts";
import { recordPlanChecks } from "../../helpers/ledger-setup.ts";
import { openIntegration } from "./helpers/integration-git.ts";
import {
  append,
  openFollowUpWork,
  recordDelivered,
  reportFixture,
  reportPlan,
} from "./helpers/report-fixture.ts";

const story = (lines: string) =>
  JSON.stringify({
    title: "A title",
    outcome: "An outcome.",
    why: { text: "A reason" },
    ideas: [
      {
        title: "An idea",
        before: "Old",
        after: "New",
        code: [{ path: "src/task-1.ts", lines }],
        proof: [{ refs: ["A1.1"], text: "It works" }],
      },
    ],
    risks: [{ text: "A risk", effect: "An effect" }],
    undo: { text: "Revert it" },
    checks: [{ title: "Try", why: "To see" }],
  });

test("the story is missing, then invalid, then valid against the diff and the claims", async () => {
  const f = await reportFixture(reportPlan(1));
  const { checkout, head } = await openIntegration(f);

  fs.writeFileSync(path.join(f.session, "report.txt"), "report\n");
  fs.writeFileSync(
    path.join(f.session, "claims.json"),
    JSON.stringify({
      rows: [
        {
          id: "A1.1",
          req: "REQ-1",
          claim: "It works",
          grade: "not proved",
          reason: "no browser",
        },
      ],
    })
  );

  await append(f, {
    kind: "integrate",
    by: "orchestrator",
    data: {
      phase: "verification",
      cycle: 1,
      head,
      reason: "cycle 1",
      open: [],
      report: "report.txt",
      claims: ["claims.json"],
    },
  });

  const ctx = {
    session: f.session,
    manifest: readManifest(f.session),
    deps: f.deps,
  };

  const state = async (at: string | null) =>
    await storyState(ctx, foldLedger(f.session), at);

  const file = path.join(f.session, "report.story.json");

  const missing = await state(checkout);
  assert.equal(missing.state, "missing");
  assert.equal(missing.path, file);
  assert.deepEqual(
    missing.files.map((entry) => entry.path),
    ["src/task-1.ts"]
  );

  fs.writeFileSync(file, story("7"));
  const invalid = await state(checkout);
  assert.equal(invalid.state, "invalid");
  assert.deepEqual(
    invalid.problems.map(({ part }) => part),
    ["ideas[0].code[0].lines"]
  );

  fs.writeFileSync(file, story("1"));
  const valid = await state(checkout);
  assert.equal(valid.state, "valid");
  assert.equal(valid.story?.title, "A title");

  fs.writeFileSync(file, story("7"));
  const unread = await state(null);
  assert.equal(unread.state, "valid");
  assert.deepEqual(unread.files, []);
});

test("a follow-up's story reads the whole work, open and landed, and marks the files that others changed too", async () => {
  const f = await reportFixture(reportPlan(1));
  const repo = await openIntegration(f);
  const work = await openFollowUpWork(f, repo);
  await recordPlanChecks(f, work.tree);

  const ctx = {
    session: f.session,
    manifest: readManifest(f.session),
    deps: f.deps,
  };

  const state = async (at: string | null) =>
    await storyState(ctx, foldLedger(f.session), at);

  const open = await state(repo.checkout);

  assert.deepEqual(
    open.files.map((file) => [file.path, file.action]),
    [
      ["src/both.ts", "added"],
      ["src/named.ts", "added"],
      ["src/task-1.ts", "added"],
    ]
  );
  assert.deepEqual(open.shared, ["src/both.ts"]);
  assert.equal(open.files[2]?.hunks[0]?.body, "@@ -0,0 +1 @@\n+two");

  await work.land();
  const landed = await state(repo.checkout);
  assert.equal(landed.state, "valid");
  assert.deepEqual(landed.files, open.files);
  assert.deepEqual(landed.shared, open.shared);

  // A proof without text prints the plan's wording of the criterion, not its ID.
  const written = fs.readFileSync(landed.path, "utf-8");
  fs.writeFileSync(
    landed.path,
    written.replace(/"proof":\[[^\]]*\][^\]]*\]/u, '"proof":[{"refs":["SC1"]}]')
  );
  const printed = await state(null);
  assert.deepEqual(printed.problems, []);
  fs.writeFileSync(landed.path, written);

  // Later work in the checkout is not delivered, so it does not show.
  await repo.commit({ "src/late.ts": "late\n" });
  assert.deepEqual(await state(repo.checkout), landed);
  assert.deepEqual(await state(null), landed);

  // A citation of a line that the current content does not hold refuses the story.
  fs.writeFileSync(landed.path, story("2"));
  const stale = await state(null);
  assert.ok(
    stale.problems.some(({ part }) => part === "ideas[0].code[0].lines")
  );
});

test("the files of a follow-up and of the hook that changed its commit stay in the work before and after a landing that writes nothing", async () => {
  const f = await reportFixture(reportPlan(1));
  const repo = await openIntegration(f);
  const { named } = await openFollowUpWork(f, repo);
  const added = { "src/added.ts": "added\n" };
  const hooked = { "src/hooked.ts": "hooked\n" };
  const fix = await repo.commit(added);

  // As after a commit hook changed the delivery commit: a rerun syncs that commit, and nothing is left to deliver.
  for (const [name, body] of Object.entries({
    ...added,
    ...hooked,
    "src/task-1.ts": "two\n",
  })) {
    fs.writeFileSync(path.join(f.root, name), body);
  }

  const held = repo.git.commit(f.root);
  const merge = await repo.commit(hooked);

  const record = async (data: JsonObject) => {
    await append(f, { kind: "integrate", by: "tool", data });
  };

  const paths = async () => {
    const state = await storyState(
      { session: f.session, manifest: readManifest(f.session), deps: f.deps },
      foldLedger(f.session),
      repo.checkout
    );

    return state.files.map((file) => file.path);
  };

  await record({ phase: "fix", commit: fix.head, reason: "a new file" });
  await record({
    phase: "synced",
    from: named,
    to: held,
    head: fix.head,
    merge: merge.head,
    own: [held],
  });

  const work = [
    "src/added.ts",
    "src/both.ts",
    "src/hooked.ts",
    "src/named.ts",
    "src/task-1.ts",
  ];

  assert.deepEqual(await paths(), work);

  await record({
    phase: "delivered",
    dest: { path: f.root, branch: "main" },
    from: held,
    source: merge.head,
    noop: true,
  });
  assert.deepEqual(await paths(), work);
});

test("the commits of the work are in Git order, also when a later follow-up names an older commit", async () => {
  const f = await reportFixture(reportPlan(1));
  const repo = await openIntegration(f);
  const work = await openFollowUpWork(f, repo, { include: false });
  await work.land();

  const commits = async () => {
    const state = await storyState(
      { session: f.session, manifest: readManifest(f.session), deps: f.deps },
      foldLedger(f.session),
      repo.checkout
    );

    return state.commits;
  };

  const [first, second, ...rest] = await commits();
  assert.deepEqual(rest, []);

  await append(f, {
    kind: "integrate",
    by: "tool",
    data: {
      phase: "reopened",
      from: work.named,
      to: defined(second),
      head: work.head,
      merge: work.head,
      included: [{ commit: work.foreign, reason: "asked for later" }],
    },
  });
  assert.deepEqual(await commits(), [first, work.foreign, second]);
});

test("the paths of signed commits count also when the user's Git shows signatures in every log", async () => {
  const f = await reportFixture(reportPlan(1));
  const repo = await openIntegration(f);
  await openFollowUpWork(f, repo);

  const { run } = f.deps;

  // As `log.showSignature` does: Git prints the check of each signature on stdout, before the commit line.
  f.deps.run = async (argv, options) => {
    const [program = "", command = "", ...args] = argv;

    if (command !== "log" || args.includes("--no-show-signature")) {
      return await run(argv, options);
    }

    const out = await run(
      [program, command, "--no-show-signature", ...args],
      options
    );

    return { ...out, stdout: `gpg: Signature made today\n${out.stdout}` };
  };

  const { files, shared } = await storyState(
    { session: f.session, manifest: readManifest(f.session), deps: f.deps },
    foldLedger(f.session),
    repo.checkout
  );

  assert.ok(files.some((file) => file.path === "src/named.ts"));
  assert.deepEqual(shared, ["src/both.ts"]);
});

test("a delivered source that Git no longer holds refuses the story", async () => {
  const f = await reportFixture(reportPlan(1));
  const repo = await openIntegration(f);
  await recordDelivered(f, repo.head);
  await append(f, {
    kind: "integrate",
    by: "tool",
    data: {
      phase: "delivered",
      dest: { path: f.root, branch: "main" },
      from: repo.base,
      source: "f".repeat(40),
      noop: true,
    },
  });

  await assert.rejects(
    storyState(
      { session: f.session, manifest: readManifest(f.session), deps: f.deps },
      foldLedger(f.session),
      repo.checkout
    ),
    { reason: "recovery-blocked" }
  );
});
