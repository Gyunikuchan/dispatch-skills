import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import type { JsonObject } from "../../../skills/dispatch/scripts/lib/json.ts";
import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import {
  commit,
  integrate,
} from "../../../skills/dispatch/scripts/toolkit/integrate.ts";
import { openingSeq } from "../../../skills/dispatch/scripts/toolkit/integration-state.ts";
import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import {
  currentHashes,
  foldLedger,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { ToolError } from "../../../skills/dispatch/scripts/toolkit/output.ts";
import {
  binding,
  rowsOf,
} from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { TEST_CLEANUP_DATA } from "../../../skills/dispatch/scripts/toolkit/review-fix.ts";
import {
  defined,
  listOf,
  narrow,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { mainWith } from "../../helpers/main-with.ts";
import { dropAttemptStates } from "./helpers/lane-manifest.ts";
import { sessionFixture, skipLowApproval } from "./helpers/session.ts";

const PLAN = [
  "# Work",
  "",
  "## Task Map",
  "| ID | Title | Outcome | Prerequisites | Criteria |",
  "| --- | --- | --- | --- | --- |",
  "| T1 | File | Works | none | SC1 |",
  "| T2 | Other | Works | none | SC2 |",
  "",
  "## Proposed Changes",
  "### T1 — File",
  "#### [MODIFY] src/file.ts",
  "- Purpose: implements behavior.",
  "### T2 — Other",
  "#### [MODIFY] src/other.ts",
  "- Purpose: implements more behavior.",
  "",
  "## Success Criteria",
  "",
  "- [SC1] File works (REQ-1 · check)",
  "- [SC2] Other works (REQ-1 · check)",
  "",
  "## Agent Details",
  "",
  "<details>",
  "<summary>Worker constraints, automated tests & design traceability</summary>",
  "",
  "### Checks & Seams",
  '- `node -e "process.exit(0)"`',
  "- `node -e \"process.stdout.write('contract')\"`",
  "",
  "</details>",
  "",
].join("\n");

const bound = async () => {
  const f = sessionFixture({ memory: true });

  f.artifact(
    "work.spec.md",
    "# Spec\n\n> **Status:** draft\n\n## Requirements\n### REQ-1 — Work\n"
  );
  f.artifact("work.plan.md", PLAN);
  await appendRecords(
    f.session,
    {
      kind: "bind",
      key: "bind",
      by: "orchestrator",
      data: { spec: "work.spec.md", plan: "work.plan.md" },
    },
    f.deps
  );

  const hashes = () => currentHashes(f.root, binding(foldLedger(f.session)));

  const append = async (kind: string, quote: string, data: JsonObject) => {
    await appendRecords(
      f.session,
      { kind, by: "user", quote, key: kind, data },
      f.deps
    );
  };

  // The user confirms the spec at bind time; approving the plan is a later, separate act.
  const confirm = async () => {
    await append("confirm", "confirmed", { spec: hashes().spec ?? null });
  };

  const approve = async () => {
    await confirm();
    await append("approval", "approved", hashes());
  };

  const launched = async (task: string, finished: boolean) => {
    const base = {
      commit: "a".repeat(40),
      taskSection: `sha256:${"b".repeat(64)}`,
      seq: 1,
    };

    await appendRecords(
      f.session,
      {
        kind: "writer",
        by: "tool",
        key: `launched-${task}`,
        data: {
          phase: "launched",
          task,
          path: `.state/worktrees/${task}-1`,
          base,
        },
      },
      f.deps
    );

    if (finished) {
      await appendRecords(
        f.session,
        {
          kind: "writer",
          by: "tool",
          key: `finished-${task}`,
          data: {
            phase: "finished",
            task,
            launch: 1,
            candidate: "c".repeat(40),
          },
        },
        f.deps
      );
    }
  };

  // Runs only the integrate step of `worktree land`; the fixture's Git throws, so only a refusal that precedes every Git call returns.
  const step = async (task: string) => {
    f.lines.length = 0;

    const exit = await mainWith(
      ["worktree", "land", task, "--session", f.session],
      {
        ...f.deps,
        handler: integrate,
      }
    );

    return { exit, ...f.output() };
  };

  const records = () => foldLedger(f.session).records.length;

  return { f, confirm, approve, launched, step, records };
};

test("worktree commit and abort refuse a missing or blank reason before any Git call or record", async () => {
  const { f, records } = await bound();

  try {
    const before = records();

    for (const args of [
      ["commit"],
      ["commit", "--reason", " "],
      ["abort", "T1"],
      ["abort", "T1", "--reason", ""],
    ]) {
      f.lines.length = 0;

      // The fixture's Git throws, so only a refusal that precedes every Git call exits with this reason.
      // oxlint-disable-next-line eslint/no-await-in-loop -- each refusal is observed alone
      const exit = await main(
        ["worktree", ...args, "--session", f.session],
        f.deps
      );

      const { reason } = f.output();

      assert.equal(exit, 1, args.join(" "));
      assert.equal(reason, "invalid-input", args.join(" "));
    }

    assert.equal(records(), before);
  } finally {
    f.cleanup();
  }
});

// SECTION: Test cleanup commits across a late landing

const CLEANUP_PLAN = [
  "# Work",
  "## Task Map",
  "| ID | Title | Outcome | Prerequisites | Criteria |",
  "| --- | --- | --- | --- | --- |",
  "| T1 | Tests | Tests pass | none | SC1, SC2 |",
  "## Proposed Changes",
  "### T1 — Tests",
  "#### [MODIFY] tests/step.ts",
  "- Purpose: Tests behavior.",
  "#### [MODIFY] tests/other.ts",
  "- Purpose: Tests more behavior.",
  "## Success Criteria",
  "",
  "- [SC1] Step passes (REQ-1 · check)",
  "- [SC2] Other passes (REQ-1 · check)",
  "",
  "## Agent Details",
  "",
  "<details>",
  "<summary>Worker constraints, automated tests & design traceability</summary>",
  "",
  "### Checks & Seams",
  "- `node --version`",
  "- `node --help`",
  "",
  "</details>",
  "",
].join("\n");

const ZERO_COUNTS = '{"deleted":0,"merged":0}';
const commitOf = (digit: string) => digit.repeat(40);

// The fake Git gives each commit letter the tree of its alphabet position, so a tree never equals a commit but compares by commit.
const treeOf = (digit: string) =>
  String("abcdef".indexOf(digit) + 1).repeat(40);

const STEP = "tests/step.ts";
const OTHER = "tests/other.ts";

interface FakeRepo {
  head: string;
  parent: string | null;
  dirty: string[];
  message: string;
  committed: string[];
  commits: string[];
  /** The full message of each commit the fake made. */
  messages: string[];
}

const ok = (stdout = "") => ({ exit: 0, stdout, stderr: "" });
const nul = (paths: string[]) => paths.map((file) => `${file}\0`).join("");

const withCleanup = async () => {
  const f = sessionFixture({ memory: true });

  fs.mkdirSync(path.join(f.session, ".state/worktrees/integration"), {
    recursive: true,
  });
  f.artifact("work.spec.md", "# Spec\n");
  f.artifact("work.plan.md", CLEANUP_PLAN);

  let keys = 0;

  const append = async (kind: string, data: JsonObject, by = "tool") => {
    keys += 1;
    await appendRecords(f.session, { kind, by, key: `k${keys}`, data }, f.deps);
  };

  await append(
    "bind",
    { spec: "work.spec.md", plan: "work.plan.md" },
    "orchestrator"
  );

  const open = async () => {
    await append("integrate", {
      phase: "opened",
      path: ".state/worktrees/integration",
      branch: "dispatch/test/integration",
      base: commitOf("a"),
      dest: { path: f.root, branch: "main" },
    });
  };

  await open();

  const repo: FakeRepo = {
    head: "a",
    parent: null,
    dirty: [],
    message: "",
    committed: [],
    commits: ["b", "d", "e"],
    messages: [],
  };

  f.deps.run = async (argv) => {
    await Promise.resolve();

    const args = argv.slice(1);

    if (args[0] === "rev-parse") {
      const target = args.at(-1) ?? "";

      if (target === "HEAD^") {
        return repo.parent === null
          ? { exit: 1, stdout: "", stderr: "" }
          : ok(commitOf(repo.parent));
      }

      return ok(
        target === "HEAD" ? commitOf(repo.head) : treeOf(target.slice(0, 1))
      );
    }

    if (args[0] === "diff") {
      const range = args
        .slice(args.indexOf("--no-renames") + 1)
        .filter((arg) => arg !== "-z" && arg !== "--");

      if (range.length === 1) {
        return ok(nul(repo.dirty));
      }

      return ok(nul(repo.committed));
    }

    if (args[0] === "commit") {
      const next = defined(repo.commits.shift());

      repo.parent = repo.head;
      repo.head = next;
      repo.committed = repo.dirty;
      repo.dirty = [];
      repo.message = args
        .filter((_, index) => args[index - 1] === "-m")
        .join("\n\n");
      repo.messages.push(repo.message);

      return ok();
    }

    if (args[0] === "log") {
      return ok(repo.message);
    }

    if (args[0] === "ls-files" || args[0] === "add") {
      return ok();
    }

    throw new Error(`Unexpected Git call: ${JSON.stringify(argv)}`);
  };

  const run = async (values: Record<string, string>) =>
    await commit({
      session: f.session,
      manifest: readManifest(f.session),
      args: [],
      values,
      deps: f.deps,
      phases: {},
    });

  const cleanups = () =>
    rowsOf(foldLedger(f.session), "integrate", "test-cleanup");

  /** A task landed after the cleanup: HEAD moves to `digit` and the worktree is clean. */
  const land = (digit: string) => {
    repo.parent = repo.head;
    repo.head = digit;
    repo.message = "Land T1";
  };

  return { f, repo, run, cleanups, land, append, open };
};

const refusedAs = (reason: string) => (error: unknown) =>
  error instanceof ToolError && error.exit === 4 && error.reason === reason;

test("a second test cleanup refuses while the latest cleanup covers HEAD and records after a late landing moves HEAD", async () => {
  const { f, run, cleanups, land } = await withCleanup();

  try {
    await run({ "test-cleanup-json": ZERO_COUNTS });
    await assert.rejects(
      async () => await run({ "test-cleanup-json": ZERO_COUNTS }),
      refusedAs("test-cleanup-recorded")
    );
    assert.equal(cleanups().length, 1);

    land("c");
    await run({ "test-cleanup-json": ZERO_COUNTS });

    assert.deepEqual(
      cleanups().map(({ data }) => [data.from, data.to]),
      [
        [commitOf("a"), commitOf("a")],
        [commitOf("c"), commitOf("c")],
      ]
    );
  } finally {
    f.cleanup();
  }
});

test("a test cleanup record of an earlier opening does not refuse a cleanup", async () => {
  const { f, run, cleanups, append, open } = await withCleanup();

  try {
    await append("integrate", {
      phase: "test-cleanup",
      from: commitOf("a"),
      fromTree: treeOf("a"),
      to: commitOf("a"),
      deleted: 1,
      merged: 0,
    });
    await open();

    await run({ "test-cleanup-json": ZERO_COUNTS });

    assert.equal(cleanups().length, 2);
  } finally {
    f.cleanup();
  }
});

test("a cleanup records its two counts and a synthesized reason with no check evidence on the ledger", async () => {
  const { f, repo, run, cleanups } = await withCleanup();

  try {
    repo.dirty = [STEP];
    await run({ "test-cleanup-json": '{"deleted":2,"merged":1}' });

    assert.deepEqual(defined(cleanups()[0]).data, {
      phase: "test-cleanup",
      from: commitOf("a"),
      fromTree: treeOf("a"),
      to: commitOf("b"),
      deleted: 2,
      merged: 1,
      reason: "test cleanup: deleted 2, merged 1",
    });
  } finally {
    f.cleanup();
  }
});

test("a cleanup payload with any other key refuses invalid-input before it commits", async () => {
  const { f, repo, run, cleanups } = await withCleanup();

  try {
    repo.dirty = [STEP];
    await assert.rejects(
      async () =>
        await run({
          "test-cleanup-json": '{"deleted":1,"merged":0,"extra":["SC1"]}',
        }),
      (error: unknown) =>
        error instanceof ToolError && error.reason === "invalid-input"
    );
    assert.equal(repo.messages.length, 0);
    assert.equal(cleanups().length, 0);
  } finally {
    f.cleanup();
  }
});

const LANE_DIR = ".state/cleanup";

/** Writes a lane manifest for `head`; `lanes` lists each lane's attempts: the counts of the attempt's valid report, a reason for a failed attempt, or null for an unreported attempt that stays open. */
const writeLanes = (
  f: Awaited<ReturnType<typeof withCleanup>>["f"],
  head: string,
  lanes: [string, number, JsonObject | string | null][][]
) => {
  const ids = ["L1", "L2", "sweep"];

  const manifest = {
    openingSeq: openingSeq(foldLedger(f.session)),
    base: commitOf("a"),
    head: commitOf(head),
    next: 5,
    lanes: lanes.map((attempts, index) => ({
      id: defined(ids[index]),
      kind: index === 2 ? "sweep" : "diff",
      paths: index === 2 ? [] : [index === 0 ? STEP : OTHER],
      attempts: attempts.map(([id, n, outcome]) => ({
        n,
        report: `${LANE_DIR}/${id}-${n}.report.md`,
        launchedAt: "1970-01-01T00:00:00.000Z",
        ...(typeof outcome === "string"
          ? { state: "failed", reason: outcome }
          : { state: "launched" }),
      })),
    })),
  };

  fs.mkdirSync(path.join(f.session, LANE_DIR), { recursive: true });
  fs.writeFileSync(
    path.join(f.session, LANE_DIR, "manifest.json"),
    JSON.stringify(manifest)
  );

  for (const attempts of lanes) {
    for (const [id, n, counts] of attempts) {
      if (typeof counts === "object" && counts !== null) {
        fs.writeFileSync(
          path.join(f.session, LANE_DIR, `${id}-${n}.report.md`),
          `Status: DONE\n\n\`\`\`json\n${JSON.stringify(counts)}\n\`\`\`\n`
        );
      }
    }
  }
};

const COUNTS = (deleted: number, merged: number) => ({ deleted, merged });

test("a second cleanup in lane mode commits its report array after a late landing", async () => {
  const { f, repo, run, cleanups, land } = await withCleanup();

  try {
    await run({ "test-cleanup-json": ZERO_COUNTS });

    land("c");
    writeLanes(f, "c", [
      [["L1", 1, COUNTS(1, 0)]],
      [["L2", 2, COUNTS(2, 1)]],
      [["sweep", 3, COUNTS(0, 4)]],
    ]);
    repo.dirty = [STEP];

    const done = await run({
      "test-cleanup-json": JSON.stringify([
        `${LANE_DIR}/sweep-3.report.md`,
        `${LANE_DIR}/L1-1.report.md`,
        `${LANE_DIR}/L2-2.report.md`,
      ]),
    });

    assert.equal(done.ok, true);
    assert.deepEqual(
      [
        cleanups().length,
        cleanups().at(-1)?.data.from,
        cleanups().at(-1)?.data.deleted,
        cleanups().at(-1)?.data.merged,
      ],
      [2, commitOf("c"), 3, 5]
    );
    assert.equal(fs.existsSync(path.join(f.session, LANE_DIR)), false);
  } finally {
    f.cleanup();
  }
});

/** Two failed L1 attempts cap that lane; L2 and the sweep finish. */
const cappedLanes = (f: Parameters<typeof writeLanes>[0]) => {
  writeLanes(f, "a", [
    [
      ["L1", 1, "first stop"],
      ["L1", 2, "second stop"],
    ],
    [["L2", 3, COUNTS(2, 1)]],
    [["sweep", 4, COUNTS(0, 4)]],
  ]);

  return JSON.stringify([
    `${LANE_DIR}/L1-2.report.md`,
    `${LANE_DIR}/L2-3.report.md`,
    `${LANE_DIR}/sweep-4.report.md`,
  ]);
};

const CAPPED_WARNING = "L1: capped after 2 attempts: second stop";

test("a cleanup commit with a capped lane records only its two counts and returns the lane's warning", async () => {
  const { f, repo, run, cleanups } = await withCleanup();

  try {
    repo.dirty = [STEP];

    const done = await run({ "test-cleanup-json": cappedLanes(f) });

    assert.equal(done.ok, true);
    assert.deepEqual(
      narrow(done.value, withFields({ warnings: listOf(text) })).warnings,
      [CAPPED_WARNING]
    );
    assert.deepEqual(
      [cleanups()[0]?.data.deleted, cleanups()[0]?.data.merged],
      [2, 5]
    );
  } finally {
    f.cleanup();
  }
});

const LANE_PAYLOAD = JSON.stringify([
  `${LANE_DIR}/L1-1.report.md`,
  `${LANE_DIR}/L2-2.report.md`,
  `${LANE_DIR}/sweep-3.report.md`,
]);

const refusedInput =
  (pattern: RegExp, reason = "invalid-input") =>
  (error: unknown) =>
    error instanceof ToolError &&
    error.reason === reason &&
    pattern.test(error.message);

test("a cleanup commit refuses a lane that is still open and commits once its report settles it", async () => {
  const { f, repo, run, cleanups } = await withCleanup();

  try {
    writeLanes(f, "a", [
      [["L1", 1, COUNTS(1, 0)]],
      [["L2", 2, null]],
      [["sweep", 3, COUNTS(0, 4)]],
    ]);
    repo.dirty = [STEP];

    await assert.rejects(
      async () => await run({ "test-cleanup-json": LANE_PAYLOAD }),
      refusedInput(/^Lane L2 is unfinished; rerun `brief test-cleanup`$/u)
    );
    assert.equal(repo.messages.length, 0);
    assert.equal(cleanups().length, 0);
    assert.ok(fs.existsSync(path.join(f.session, LANE_DIR)));

    fs.writeFileSync(
      path.join(f.session, LANE_DIR, "L2-2.report.md"),
      `Status: DONE\n\n\`\`\`json\n${JSON.stringify(COUNTS(2, 1))}\n\`\`\`\n`
    );

    const done = await run({ "test-cleanup-json": LANE_PAYLOAD });

    assert.equal(done.ok, true);
    assert.deepEqual(
      [cleanups()[0]?.data.deleted, cleanups()[0]?.data.merged],
      [3, 5]
    );
  } finally {
    f.cleanup();
  }
});

test("a cleanup commit refuses a lane manifest of an earlier version, names the folder and commits nothing", async () => {
  const { f, repo, run, cleanups } = await withCleanup();

  try {
    writeLanes(f, "a", [
      [["L1", 1, COUNTS(1, 0)]],
      [["L2", 2, COUNTS(2, 1)]],
      [["sweep", 3, COUNTS(0, 4)]],
    ]);

    dropAttemptStates(path.join(f.session, LANE_DIR, "manifest.json"));
    repo.dirty = [STEP];

    await assert.rejects(
      async () => await run({ "test-cleanup-json": LANE_PAYLOAD }),
      (error: unknown) =>
        error instanceof ToolError &&
        error.reason === "invalid-record" &&
        error.message.includes(path.join(f.session, LANE_DIR)) &&
        /delete that folder/u.test(error.message)
    );
    assert.equal(repo.messages.length, 0);
    assert.equal(cleanups().length, 0);
  } finally {
    f.cleanup();
  }
});

test("a cleanup commit refuses a lane manifest of an earlier version after an earlier recorded cleanup of the opening", async () => {
  const { f, repo, run, cleanups, land } = await withCleanup();

  try {
    await run({ "test-cleanup-json": ZERO_COUNTS });

    land("c");
    writeLanes(f, "c", [[["L1", 1, COUNTS(1, 0)]]]);
    dropAttemptStates(path.join(f.session, LANE_DIR, "manifest.json"));
    repo.dirty = [STEP];

    await assert.rejects(
      async () => await run({ "test-cleanup-json": LANE_PAYLOAD }),
      (error: unknown) =>
        error instanceof ToolError &&
        error.reason === "invalid-record" &&
        /delete that folder/u.test(error.message)
    );
    assert.equal(cleanups().length, 1);
  } finally {
    f.cleanup();
  }
});

test("a cleanup commit refuses a dirty path outside the cleanup scope and commits once only cleanup paths are dirty", async () => {
  const { f, repo, run, cleanups } = await withCleanup();

  try {
    repo.dirty = ["src/file.ts", STEP];

    await assert.rejects(
      async () => await run({ "test-cleanup-json": ZERO_COUNTS }),
      refusedInput(/git show HEAD:[^]*src\/file\.ts/u)
    );
    await assert.rejects(
      async () => await run({ "test-cleanup-json": ZERO_COUNTS }),
      (error: unknown) =>
        error instanceof ToolError && !error.message.includes(STEP)
    );
    assert.equal(repo.messages.length, 0);
    assert.equal(cleanups().length, 0);

    repo.dirty = [STEP];

    const done = await run({ "test-cleanup-json": ZERO_COUNTS });

    assert.equal(done.ok, true);
    assert.equal(cleanups().length, 1);
  } finally {
    f.cleanup();
  }
});

test("the trailer of an interrupted capped-lane commit holds the counts only and the rerun records it", async () => {
  const { f, repo, run, cleanups } = await withCleanup();

  try {
    const payload = cappedLanes(f);

    repo.dirty = [STEP];
    f.deps.hook = (point) => {
      if (point === "commit:after-commit") {
        throw new Error("crash after the commit");
      }
    };

    await assert.rejects(
      async () => await run({ "test-cleanup-json": payload }),
      /crash after the commit/u
    );
    assert.equal(cleanups().length, 0);

    const encoded = repo.message
      .split("\n")
      .filter((line) => line.startsWith(TEST_CLEANUP_DATA))
      .map((line) => line.slice(TEST_CLEANUP_DATA.length))
      .join("");

    assert.deepEqual(
      JSON.parse(Buffer.from(encoded, "base64url").toString("utf-8")),
      COUNTS(2, 5)
    );

    delete f.deps.hook;

    const recovered = await run({ "test-cleanup-json": payload });

    assert.equal(recovered.ok, true);
    assert.equal(repo.messages.length, 1);
    assert.deepEqual(
      [cleanups()[0]?.data.from, cleanups()[0]?.data.to],
      [commitOf("a"), commitOf("b")]
    );
  } finally {
    f.cleanup();
  }
});

test("the integrate step refuses an unapproved plan before it reads the candidate or touches Git", async () => {
  const { f, confirm, launched, step, records } = await bound();

  try {
    await confirm();
    await launched("T1", true);

    const before = records();
    const refused = await step("T1");

    assert.equal(refused.exit, 4);
    assert.equal(refused.reason, "missing-approval");
    assert.equal(records(), before);
  } finally {
    f.cleanup();
  }
});

test("the integrate step follows the plan-review config: zero low targets skip approval at low and keep it at medium", async () => {
  const { f, confirm, launched, step } = await bound();

  try {
    skipLowApproval(f);
    await confirm();
    await launched("T1", false);

    for (const [level, reason] of [
      ["medium", "missing-approval"],
      ["low", "no-candidate"],
    ] as const) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- the later level record replaces the earlier one
      await appendRecords(
        f.session,
        {
          kind: "level",
          by: "orchestrator",
          key: `level-${level}`,
          data: { level },
        },
        f.deps
      );

      // oxlint-disable-next-line eslint/no-await-in-loop -- each refusal is observed alone
      const refused = await step("T1");

      assert.equal(refused.exit, 4, level);
      assert.equal(refused.reason, reason, level);
    }
  } finally {
    f.cleanup();
  }
});

test("the integrate step refuses a task with no finished candidate and a second task while one pick is pending, both before Git", async () => {
  const { f, approve, launched, step, records } = await bound();

  try {
    await approve();
    await launched("T1", false);

    const before = records();
    const unfinished = await step("T1");

    assert.equal(unfinished.exit, 4);
    assert.equal(unfinished.reason, "no-candidate");

    // A started pick of T1 holds the integration worktree, so T2 waits even though its candidate is ready.
    await launched("T2", true);
    await appendRecords(
      f.session,
      {
        kind: "integrate",
        by: "tool",
        key: "integrate-started:T1",
        data: { phase: "started", task: "T1", candidate: "c".repeat(40) },
      },
      f.deps
    );

    const blocked = await step("T2");

    assert.equal(blocked.exit, 4);
    assert.equal(blocked.reason, "integration-pending");
    assert.equal(records(), before + 3);

    // A pick that ended leaves no candidate to pick again.
    await appendRecords(
      f.session,
      {
        kind: "integrate",
        by: "tool",
        key: "integrate-done:T1",
        data: { phase: "done", task: "T1", commit: "d".repeat(40) },
      },
      f.deps
    );
    await appendRecords(
      f.session,
      {
        kind: "integrate",
        by: "tool",
        key: "integrate-done:T2",
        data: { phase: "done", task: "T2", commit: "e".repeat(40) },
      },
      f.deps
    );

    const spent = await step("T2");

    assert.equal(spent.exit, 4);
    assert.equal(spent.reason, "no-candidate");
  } finally {
    f.cleanup();
  }
});
