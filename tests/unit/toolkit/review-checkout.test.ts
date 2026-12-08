import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { checkoutReportsFor } from "../../../skills/dispatch/scripts/toolkit/findings.ts";
import type { GitDeps } from "../../../skills/dispatch/scripts/toolkit/git.ts";
import {
  captureCheckouts,
  compareCheckouts,
} from "../../../skills/dispatch/scripts/toolkit/review-checkout.ts";

test("checkout report reads treat a missing generation as closed but surface other read faults", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "checkout-reports-"));

  try {
    assert.deepEqual(
      checkoutReportsFor(path.join(root, "round-1"), "gen-1"),
      []
    );
    fs.writeFileSync(path.join(root, "blocker"), "not a directory");
    assert.throws(() => checkoutReportsFor(root, "blocker"), /ENOTDIR/u);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// A fake Git answers only the reads the checkout capture issues; tiers 1-5 spawn nothing.
interface FakeRepo {
  head: string;
  untracked: string[];
  diffNames: string[];
}

const fakeGit = (repo: FakeRepo): GitDeps => ({
  // oxlint-disable-next-line eslint/require-await -- GitDeps requires a Promise return from synchronous logic
  run: async (argv) => {
    const [, subcommand] = argv.includes("--no-optional-locks")
      ? [argv[0], argv[2]]
      : argv;

    const stdout = {
      "rev-parse": `${repo.head}
`,
      status: repo.untracked.map((name) => `? ${name}\0`).join(""),
      diff: repo.diffNames.map((name) => `${name}\0`).join(""),
    }[subcommand ?? ""];

    return { exit: 0, stdout: stdout ?? "", stderr: "" };
  },
});

const SIBLING_PLAN = ".scratch/dispatch-skills/sibling/plan.md";

const sessionFixture = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "checkout-session-"));
  const checkout = path.join(root, "repo");
  const sessionRoot = path.join(checkout, ".scratch", "dispatch-skills");
  const own = path.join(sessionRoot, "own");

  for (const file of [
    path.join(sessionRoot, "sibling", "plan.md"),
    path.join(checkout, "src", "a.ts"),
    path.join(own, "state.json"),
  ]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "x");
  }

  return { root, checkout, own };
};

test("a sibling session's changed file is no repository change, by status", async () => {
  const { root, checkout, own } = sessionFixture();

  try {
    const repo: FakeRepo = { head: "h1", untracked: [], diffNames: [] };
    const baseline = await captureCheckouts(fakeGit(repo), [checkout], own);

    repo.untracked = [SIBLING_PLAN, "src/a.ts"];

    const report = await compareCheckouts(
      fakeGit(repo),
      baseline,
      [checkout],
      own
    );

    assert.deepEqual(
      report.repositoryChanges?.map((change) => change.paths),
      [["src/a.ts"]]
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a sibling session's file in a moved HEAD diff is no repository change", async () => {
  const { root, checkout, own } = sessionFixture();

  try {
    const repo: FakeRepo = { head: "h1", untracked: [], diffNames: [] };
    const baseline = await captureCheckouts(fakeGit(repo), [checkout], own);

    repo.head = "h2";
    repo.diffNames = [SIBLING_PLAN, "src/a.ts"];

    const report = await compareCheckouts(
      fakeGit(repo),
      baseline,
      [checkout],
      own
    );

    assert.deepEqual(
      report.repositoryChanges?.map((change) => change.paths),
      [["src/a.ts"]]
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a sibling session's change is excluded when the checkout is reached through a symlink", async () => {
  const { root, checkout, own } = sessionFixture();
  const link = path.join(root, "link");
  fs.symlinkSync(checkout, link, "junction");

  try {
    const repo: FakeRepo = { head: "h1", untracked: [], diffNames: [] };
    const baseline = await captureCheckouts(fakeGit(repo), [link], own);

    repo.untracked = [SIBLING_PLAN];

    const report = await compareCheckouts(fakeGit(repo), baseline, [link], own);

    assert.deepEqual(report, {});
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a baseline stored with session-root entries reports no change for them", async () => {
  const { root, checkout, own } = sessionFixture();

  try {
    const repo: FakeRepo = { head: "h1", untracked: [], diffNames: [] };

    const baseline = {
      checkouts: [
        {
          cwd: path.resolve(checkout),
          head: "h1",
          entries: { [SIBLING_PLAN]: "? sibling - stale" },
        },
      ],
    };

    const report = await compareCheckouts(
      fakeGit(repo),
      baseline,
      [checkout],
      own
    );

    assert.deepEqual(report, {});
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a session root outside the checkout excludes nothing", async () => {
  const { root, checkout } = sessionFixture();
  const elsewhere = path.join(root, "elsewhere", "own");

  try {
    const repo: FakeRepo = { head: "h1", untracked: [], diffNames: [] };

    const baseline = await captureCheckouts(
      fakeGit(repo),
      [checkout],
      elsewhere
    );

    repo.untracked = [SIBLING_PLAN];

    const report = await compareCheckouts(
      fakeGit(repo),
      baseline,
      [checkout],
      elsewhere
    );

    assert.deepEqual(
      report.repositoryChanges?.map((change) => change.paths),
      [[SIBLING_PLAN]]
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
