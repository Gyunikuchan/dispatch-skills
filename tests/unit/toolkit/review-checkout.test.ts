import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  createSessionDb,
  insertLedgerRows,
  writeDb,
} from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { fanoutStateFile } from "../../../skills/dispatch/scripts/toolkit/fanout/store.ts";
import type { GitDeps } from "../../../skills/dispatch/scripts/toolkit/git.ts";
import {
  openRepositoryReports,
  writeRepositoryReport,
} from "../../../skills/dispatch/scripts/toolkit/repository-reports.ts";
import {
  compareForRound,
  comparedDirs,
  writeBaselineIfMissing,
} from "../../../skills/dispatch/scripts/toolkit/review-checkout.ts";
import {
  reviewDirectory,
  reviewGenerationDirectory,
  reviewRoundDirectory,
} from "../../../skills/dispatch/scripts/toolkit/review-state.ts";
import { defined } from "../../helpers/guards.ts";
import { useMemorySessionDb } from "../../helpers/session-db.ts";
import { sessionManifest } from "../../helpers/session-world.ts";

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

const noGit: GitDeps = {
  // oxlint-disable-next-line eslint/require-await -- GitDeps requires a Promise return; this fake fails every call
  run: async () => {
    throw new Error("no Git call expected");
  },
};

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

  return { root, checkout, own, round: path.join(root, "round-1") };
};

/** Captures the generation-1 baseline, applies the change, then compares the round as review recovery does. */
const roundReport = async (
  round: string,
  repo: FakeRepo,
  dirs: readonly string[],
  sessionDir: string,
  change: () => void
) => {
  const check = { deps: fakeGit(repo), session: sessionDir, dir: round, dirs };
  await writeBaselineIfMissing(check, 1);
  change();

  return await compareForRound(check, 1);
};

test("a round without a baseline reports nothing unless a native voice launched", async () => {
  const { root, own, round } = sessionFixture();
  const fanout = fanoutStateFile(reviewGenerationDirectory(round, 1));

  const compare = async () =>
    await compareForRound(
      { deps: noGit, session: own, dir: round, dirs: [root] },
      1
    );

  const missing = {
    repositoryCheck: {
      state: "unavailable",
      reason: "checkout baseline missing after native launch",
    },
  };

  try {
    fs.mkdirSync(path.dirname(fanout), { recursive: true });
    assert.deepEqual(await compare(), {}, "no fanout record: no native voice");

    fs.writeFileSync(fanout, JSON.stringify({ nativeLaunched: true }));
    assert.deepEqual(await compare(), missing, "a launched record");

    fs.writeFileSync(fanout, "torn json{{{");
    assert.deepEqual(await compare(), missing, "a torn record fails closed");

    fs.rmSync(fanout);
    fs.mkdirSync(fanout);
    assert.deepEqual(
      await compare(),
      missing,
      "an unreadable record fails closed"
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a sibling session's changed file is no repository change, by status", async () => {
  const { root, checkout, own, round } = sessionFixture();

  try {
    const repo: FakeRepo = { head: "h1", untracked: [], diffNames: [] };

    const report = await roundReport(round, repo, [checkout], own, () => {
      repo.untracked = [SIBLING_PLAN, "src/a.ts"];
    });

    assert.deepEqual(
      report.repositoryChanges?.map((change) => change.paths),
      [["src/a.ts"]]
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a sibling session's file in a moved HEAD diff is no repository change", async () => {
  const { root, checkout, own, round } = sessionFixture();

  try {
    const repo: FakeRepo = { head: "h1", untracked: [], diffNames: [] };

    const report = await roundReport(round, repo, [checkout], own, () => {
      repo.head = "h2";
      repo.diffNames = [SIBLING_PLAN, "src/a.ts"];
    });

    assert.deepEqual(
      report.repositoryChanges?.map((change) => change.paths),
      [["src/a.ts"]]
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a sibling session's change is excluded when the checkout is reached through a symlink", async () => {
  const { root, checkout, own, round } = sessionFixture();
  const link = path.join(root, "link");
  fs.symlinkSync(checkout, link, "junction");

  try {
    const repo: FakeRepo = { head: "h1", untracked: [], diffNames: [] };

    const report = await roundReport(round, repo, [link], own, () => {
      repo.untracked = [SIBLING_PLAN];
    });

    assert.deepEqual(report, {});
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a baseline stored with session-root entries reports no change for them", async () => {
  const { root, checkout, own, round } = sessionFixture();
  const elsewhere = path.join(root, "elsewhere", "own");

  try {
    // The stored baseline holds the sibling entry: it was captured with no session-root exclusion.
    const repo: FakeRepo = {
      head: "h1",
      untracked: [SIBLING_PLAN],
      diffNames: [],
    };

    const check = { deps: fakeGit(repo), dir: round, dirs: [checkout] };
    await writeBaselineIfMissing({ ...check, session: elsewhere }, 1);
    repo.untracked = [];

    assert.deepEqual(await compareForRound({ ...check, session: own }, 1), {});
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a session root outside the checkout excludes nothing", async () => {
  const { root, checkout, round } = sessionFixture();
  const elsewhere = path.join(root, "elsewhere", "own");

  try {
    const repo: FakeRepo = { head: "h1", untracked: [], diffNames: [] };

    const report = await roundReport(round, repo, [checkout], elsewhere, () => {
      repo.untracked = [SIBLING_PLAN];
    });

    assert.deepEqual(
      report.repositoryChanges?.map((change) => change.paths),
      [[SIBLING_PLAN]]
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("round content reports read each generation's checkout reports but surface other read faults", () => {
  const session = fs.mkdtempSync(path.join(os.tmpdir(), "checkout-reports-"));
  const round = reviewRoundDirectory(reviewDirectory(session, "code"), 1);

  try {
    const open = () =>
      openRepositoryReports(session, { records: [], lastSeq: 0 }, "code");

    fs.mkdirSync(reviewGenerationDirectory(round, 1), { recursive: true });
    assert.deepEqual(open(), []);

    const check = { state: "unavailable", reason: "lost" } as const;
    writeRepositoryReport(round, 1, { asOfSeq: 7, repositoryCheck: check });
    writeRepositoryReport(round, 1, { asOfSeq: 9 });
    assert.deepEqual(open(), [
      { review: "code", round: 1, reportSeq: 7, repositoryCheck: check },
    ]);

    fs.writeFileSync(reviewGenerationDirectory(round, 2), "not a directory");
    assert.throws(open, /ENOTDIR/u);
  } finally {
    fs.rmSync(session, { recursive: true, force: true });
  }
});

test("a task target's worktree lookup surfaces a corrupt ledger instead of comparing the checkout only", () => {
  const { root, checkout, own } = sessionFixture();
  const restoreDb = useMemorySessionDb(root);

  try {
    createSessionDb(own, {
      manifest: sessionManifest(checkout, path.basename(own)),
    });
    writeDb(own, (tx) => {
      insertLedgerRows(tx, [
        {
          seq: 1,
          kind: "not-a-ledger-kind",
          key: "corrupt",
          by: "orchestrator",
          at: "2026-12-11T00:00:00.000Z",
        },
      ]);
    });

    assert.throws(
      () =>
        comparedDirs({
          session: own,
          repositoryRoot: checkout,
          cwd: checkout,
          target: "task",
          requested: "T1",
        }),
      {
        reason: "ledger-corrupt",
      }
    );
  } finally {
    restoreDb();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("repository changes detect a second edit of an already dirty path", async () => {
  const { root, checkout, own, round } = sessionFixture();
  const file = path.join(checkout, "src", "a.ts");

  try {
    fs.writeFileSync(file, "first dirty edit\n");

    // Git reports the same status record for both edits.
    const repo: FakeRepo = {
      head: "h1",
      untracked: ["src/a.ts"],
      diffNames: [],
    };

    const report = await roundReport(round, repo, [checkout], own, () => {
      fs.writeFileSync(file, "second dirty edit\n");
    });

    assert.deepEqual(
      report.repositoryChanges?.map((change) => change.paths),
      [["src/a.ts"]]
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("repository changes list a changed root path named __proto__", async () => {
  const { root, checkout, own, round } = sessionFixture();

  try {
    const repo: FakeRepo = { head: "h1", untracked: [], diffNames: [] };

    const report = await roundReport(round, repo, [checkout], own, () => {
      fs.writeFileSync(path.join(checkout, "__proto__"), "proto edit\n");
      repo.untracked = ["__proto__"];
    });

    assert.deepEqual(
      report.repositoryChanges?.map((change) => change.paths),
      [["__proto__"]]
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("repository changes detect a change beyond the first hash chunk of a file", async () => {
  const { root, checkout, own, round } = sessionFixture();
  const file = path.join(checkout, "src", "big.bin");
  const bytes = Buffer.from("x".repeat(200 * 1024));

  try {
    fs.writeFileSync(file, bytes);

    const repo: FakeRepo = {
      head: "h1",
      untracked: ["src/big.bin"],
      diffNames: [],
    };

    const report = await roundReport(round, repo, [checkout], own, () => {
      bytes[100 * 1024] = defined("y".codePointAt(0));
      fs.writeFileSync(file, bytes);
    });

    assert.deepEqual(
      report.repositoryChanges?.map((change) => change.paths),
      [["src/big.bin"]]
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
