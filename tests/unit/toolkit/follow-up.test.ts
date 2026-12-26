// What reopen, drop and squash refuse from the records and plain Git reads; `tests/e2e/toolkit-follow-up*.test.ts` hold what needs real Git.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { rowsOf } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { squashedRef } from "../../../skills/dispatch/scripts/toolkit/refs.ts";
import { writeJson } from "../../helpers/files.ts";
import { INTEGRATION_BRANCH } from "../../helpers/ledger-setup.ts";
import { openIntegration } from "./helpers/integration-git.ts";
import {
  append,
  invoke,
  openFollowUpWork,
  recordDelivered,
  reportFixture,
  reportPlan,
} from "./helpers/report-fixture.ts";

const REOPEN = ["worktree", "reopen"];
const DROP = ["worktree", "drop", "--reason", "not wanted"];
const SQUASH = ["worktree", "squash", "--message", "one commit for all"];

const opened = async () => {
  const f = await reportFixture(reportPlan(1));
  const repo = await openIntegration(f);

  // The model keeps no Git folder, and the delivery lock is a file in it.
  fs.mkdirSync(path.join(f.root, ".git"));

  const git = async (cwd: string, ...args: string[]) => {
    const out = await repo.git.run(["git", ...args], { cwd });

    assert.equal(out.exit, 0, out.stderr);

    return out.stdout.trim();
  };

  const branch = `refs/heads/${INTEGRATION_BRANCH}`;

  await git(repo.checkout, "update-ref", branch, repo.head);
  await git(repo.checkout, "symbolic-ref", "HEAD", branch);

  const callerCommit = (file: string) => {
    fs.writeFileSync(path.join(f.root, file), "content\n");

    return repo.git.commit(f.root);
  };

  /** What a refusal must leave alone. */
  const position = async () => ({
    caller: await git(f.root, "rev-parse", "HEAD"),
    branch: await git(f.root, "rev-parse", "refs/heads/main"),
    integration: await git(repo.checkout, "rev-parse", "HEAD"),
    moves: rowsOf(foldLedger(f.session), "integrate", "move-started").length,
    squashed: await repo.git.run(
      ["git", "rev-parse", "--verify", "--quiet", squashedRef("test", 1)],
      { cwd: f.root }
    ),
    saved: fs.existsSync(path.join(f.session, ".state/follow-ups")),
  });

  const refuses = async (args: string[], reason: string, name = reason) => {
    const before = await position();
    const { exit, output } = await invoke(f, ...args);

    assert.equal(output.reason, reason, `${name}: ${output.summary}`);
    assert.notEqual(exit, 0, name);
    assert.deepEqual(await position(), before, name);

    return output.summary;
  };

  return { f, repo, git, callerCommit, refuses };
};

type Opened = Awaited<ReturnType<typeof opened>>;

const delivered = async () => {
  const o = await opened();

  await recordDelivered(o.f, o.repo.head, o.callerCommit("delivered.txt"));

  return o;
};

const leaveBranch = async ({ f, git }: Opened) => {
  await git(f.root, "symbolic-ref", "HEAD", "refs/heads/elsewhere");
  await git(f.root, "update-ref", "refs/heads/elsewhere", "refs/heads/main");
};

test("reopen refuses an undelivered or closed session, a caller off the branch, and a commit that was not delivered", async () => {
  const unlanded = await opened();
  await unlanded.refuses(REOPEN, "undelivered");

  const closed = await delivered();
  await append(closed.f, {
    kind: "integrate",
    by: "tool",
    data: { phase: "closed", reason: "done" },
  });
  await closed.refuses(REOPEN, "invalid-input", "closed");

  const away = await delivered();
  await leaveBranch(away);
  await away.refuses(REOPEN, "caller-moved", "off-branch");

  const rewound = await delivered();
  await rewound.git(rewound.f.root, "reset", "--soft", "HEAD^");
  await rewound.refuses(REOPEN, "caller-moved", "rewound");

  const stray = await delivered();
  const { head } = await stray.repo.commit({ "src/task-1.ts": "stray\n" });
  const summary = await stray.refuses(REOPEN, "recovery-blocked", "stray");
  assert.ok(summary.includes(`${head}, which was not delivered`));
});

test("drop refuses without a follow-up or a reason, and over uncommitted work", async () => {
  const none = await delivered();
  await none.refuses(DROP, "invalid-input");

  const open = await opened();
  await openFollowUpWork(open.f, open.repo);

  const folder = path.join(open.f.session, ".state/follow-ups/1");
  writeJson(path.join(folder, "saved.json"), { files: [], proof: [] });

  await open.refuses(["worktree", "drop", "--reason", " "], "invalid-input");
  open.repo.write({ "src/task-1.ts": "uncommitted\n" });
  await open.refuses(DROP, "integration-dirty");
});

test("drop refuses a saved list that is not JSON or holds a path that leaves the session or the repository", async () => {
  const { f, repo, refuses } = await opened();
  await openFollowUpWork(f, repo);

  const list = path.join(f.session, ".state/follow-ups/1/saved.json");

  for (const file of [
    "",
    ".",
    "../outside.md",
    "verification/../../outside.md",
    "verification/../work.md",
    "repository/../outside.md",
    "repository//outside.md",
    "/outside.md",
    "C:/outside.md",
    String.raw`..\outside.md`,
  ]) {
    writeJson(list, { files: [{ path: file, exists: false }], proof: [] });
    // oxlint-disable-next-line eslint/no-await-in-loop -- one session.
    await refuses(DROP, "state-unreadable", `files: ${file}`);
    writeJson(list, { files: [], proof: [file] });
    // oxlint-disable-next-line eslint/no-await-in-loop -- one session.
    await refuses(DROP, "state-unreadable", `proof: ${file}`);
  }

  fs.writeFileSync(list, "{");
  await refuses(DROP, "state-unreadable", "not JSON");
});

/** A session with three commits of the work in one line. */
const landedTwice = async (options: { include?: boolean } = {}) => {
  const o = await opened();

  const work = await openFollowUpWork(o.f, o.repo, {
    others: false,
    ...options,
  });

  await work.land();

  return o;
};

test("squash leaves pushed, buried, separated and single commits, an open follow-up, another branch and an unproved commit alone", async () => {
  const pushed = await landedTwice();
  await pushed.git(
    pushed.f.root,
    "update-ref",
    "refs/remotes/origin/main",
    "HEAD^"
  );
  await pushed.refuses(SQUASH, "invalid-input", "pushed");

  const buried = await landedTwice();
  buried.callerCommit("unrelated.txt");
  await buried.refuses(SQUASH, "caller-moved", "buried");

  const separated = await landedTwice({ include: false });
  await separated.refuses(SQUASH, "caller-moved", "separated");

  const single = await delivered();
  await single.refuses(SQUASH, "invalid-input", "single");

  const open = await opened();
  await openFollowUpWork(open.f, open.repo, { others: false });
  await open.refuses(SQUASH, "invalid-input", "open");

  const away = await landedTwice();
  await leaveBranch(away);
  await away.refuses(SQUASH, "caller-moved", "off-branch");

  // A follow-up that changed nothing lands at a commit that no record gives an author.
  const unknown = await opened();

  const { head, named } = await openFollowUpWork(unknown.f, unknown.repo, {
    others: false,
  });

  await append(unknown.f, {
    kind: "integrate",
    by: "tool",
    data: {
      phase: "delivered",
      dest: { path: unknown.f.root, branch: "main" },
      from: named,
      source: head,
      noop: true,
    },
  });
  const summary = await unknown.refuses(SQUASH, "invalid-input", "unknown");
  assert.ok(summary.includes(named));
});
