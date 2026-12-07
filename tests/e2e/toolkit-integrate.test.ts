import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import type { CliDeps } from "../../skills/dispatch/scripts/toolkit/cli.ts";
import { integrate } from "../../skills/dispatch/scripts/toolkit/integrate.ts";
import {
  currentHashes,
  foldLedger,
} from "../../skills/dispatch/scripts/toolkit/ledger.ts";
import { submit } from "../../skills/dispatch/scripts/toolkit/writers.ts";
import {
  arrayOf,
  defined,
  isString,
  narrow,
  objectWith,
} from "./helpers/json.ts";
import { planSource, toolkitRepo } from "./helpers/toolkit-repo.ts";

const twoTasks = planSource
  .replace(
    "| T1 | File | Works | none | SC1 |",
    "| T1 | File | Works | none | SC1 |\n| T2 | Other | Works | none | SC2 |"
  )
  .replace(
    "## Success Criteria",
    "### T2 — Other\n#### [MODIFY] src/file.ts\n- Purpose: other.\n\n## Success Criteria"
  )
  .replace(
    "## Verification Plan",
    '- [SC2] Other works\n  - Changes: src/file.ts\n  - Check: `node -e "process.exit(0)"`\n  - Evidence: check\n\n## Verification Plan'
  );

const SPECIAL = "src/fïle.ts";

type Repo = Awaited<ReturnType<typeof toolkitRepo>>;

const rows = (r: Repo, phase: string) =>
  foldLedger(r.session).records.filter(
    (record) => record.kind === "integrate" && record.data["phase"] === phase
  );

const candidate = async (
  r: Repo,
  task = "T1",
  content = "writer\n",
  written?: Record<string, string>
) => {
  const made = await r.run(["worktree", "create", task]);

  assert.equal(made.exit, 0);

  const { path: wtPath } = narrow(made.value, objectWith({ path: isString }));

  // NOTE: `written` replaces the default src/file.ts write for a plan that declares other paths.
  for (const [file, text] of Object.entries(
    written ?? { "src/file.ts": content }
  )) {
    fs.writeFileSync(path.join(r.session, wtPath, file), text);
  }

  // Only the submit step of `worktree land` runs, so each case drives the integrate step itself.
  const submitted = await r.run(
    ["worktree", "land", task],
    undefined,
    true,
    undefined,
    { handler: submit }
  );

  assert.equal(submitted.exit, 0, JSON.stringify(submitted.output));

  return narrow(submitted.value, objectWith({ candidate: isString })).candidate;
};

// Runs only the integrate step of `worktree land`, the same function the retired integrate action ran, so a conflict it leaves is the state an older version left for continue and abort.
const integrateStep = async (
  r: Repo,
  task: string,
  { hook, ackStale }: { hook?: CliDeps["hook"]; ackStale?: string } = {}
) =>
  await r.run(
    [
      "worktree",
      "land",
      task,
      ...(ackStale === undefined ? [] : ["--ack-stale", ackStale]),
    ],
    hook,
    true,
    undefined,
    { handler: integrate }
  );

const helperPlan = planSource.replace(
  "  - Changes: src/file.ts\n",
  "  - Changes: src/file.ts\n  - Tests: tests/old.test.ts, scripts/old-helper.mjs\n"
);

const helperFiles = {
  "tests/old.test.ts": "old\n",
  "tests/deep/other.spec.ts": "other\n",
  "scripts/old-helper.mjs": "helper\n",
  "src/keep.ts": "keep\n",
};

const restore = (r: Repo) => {
  r.git(["checkout", "HEAD", "--", "."], r.integration);
  r.git(["clean", "-fdq"], r.integration);
};

const crash = (point: string) => (at: string) => {
  if (at === point) {
    throw new Error("simulated crash");
  }
};

describe("toolkit integrate step", () => {
  it("gates picks and reconciles a completed pick once", async () => {
    const r = await toolkitRepo();

    try {
      const hash = await candidate(r);

      const missing = await integrateStep(r, "T1");

      assert.equal(missing.output.reason, "missing-approval");

      await r.approve();

      const crashed = await integrateStep(r, "T1", {
        hook: crash("integrate:after-pick"),
      });

      assert.equal(crashed.exit, 2);

      const integrated = await integrateStep(r, "T1");

      assert.equal(integrated.exit, 0);
      assert.equal(rows(r, "done").length, 1);
      assert.ok(
        r
          .git(["log", "-1", "--format=%B"], r.integration)
          .includes(`(cherry picked from commit ${hash})`)
      );

      const repeated = await integrateStep(r, "T1");

      assert.equal(repeated.output.reason, "no-candidate");
    } finally {
      r.cleanup();
    }
  });

  it("faults with the subcommand and cwd when patch-id fails while it reconciles a pick", async () => {
    const r = await toolkitRepo();

    try {
      await candidate(r);
      await r.approve();

      const crashed = await integrateStep(r, "T1", {
        hook: crash("integrate:after-pick"),
      });

      assert.equal(crashed.exit, 2);

      // Without Git's cherry-pick footer the reconcile compares patch IDs instead.
      r.git(["commit", "--amend", "-m", "pick without footer"], r.integration);

      const base = r.deps.run;

      r.deps.run = async (argv, opts) =>
        argv[1] === "patch-id"
          ? { exit: 1, stdout: "", stderr: "patch-id broke" }
          : await base(argv, opts);

      const failed = await integrateStep(r, "T1");

      assert.equal(failed.exit, 2);
      assert.equal(failed.output.reason, "fault");
      assert.match(failed.output.summary, /patch-id broke/u);
      assert.ok(
        failed.output.summary.includes(`git patch-id in ${r.integration}`),
        failed.output.summary
      );
      assert.equal(rows(r, "done").length, 0);
    } finally {
      r.cleanup();
    }
  });

  it("retries a recorded start before the pick and blocks another task", async () => {
    const r = await toolkitRepo(twoTasks);

    try {
      await r.level();
      await candidate(r);
      await candidate(r, "T2", "second\n");

      const base = r.deps.run;

      let stopped = false;

      r.deps.run = async (argv, opts) => {
        if (argv[1] === "cherry-pick" && argv[2] === "-x" && !stopped) {
          stopped = true;

          throw new Error("before pick");
        }

        return await base(argv, opts);
      };

      const failed = await integrateStep(r, "T1");

      assert.equal(failed.exit, 2);

      const blocked = await integrateStep(r, "T2");

      assert.equal(blocked.output.reason, "integration-pending");

      const integrated = await integrateStep(r, "T1");

      assert.equal(integrated.exit, 0);
      assert.equal(rows(r, "done").length, 1);
    } finally {
      r.cleanup();
    }
  });

  it("recovers continue after a resolved conflict commit", async () => {
    const r = await toolkitRepo(twoTasks);

    try {
      await r.level();
      await candidate(r);
      await candidate(r, "T2", "second\n");

      fs.writeFileSync(
        path.join(r.integration, "src/file.ts"),
        "integration\n"
      );

      const prepared = await r.run([
        "worktree",
        "commit",
        "--reason",
        "prepare conflict",
      ]);

      assert.equal(prepared.exit, 0);

      const conflict = await integrateStep(r, "T1");

      assert.equal(conflict.exit, 0);
      assert.equal(conflict.output.reason, "conflict");
      assert.deepEqual(
        narrow(conflict.value, objectWith({ paths: arrayOf(isString) })).paths,
        ["src/file.ts"]
      );

      const repeated = await integrateStep(r, "T1");

      assert.equal(repeated.output.reason, "conflict");

      const unresolved = await r.run(["worktree", "continue", "T1"]);

      assert.equal(unresolved.output.reason, "unresolved-conflict");

      fs.writeFileSync(path.join(r.integration, "src/file.ts"), "resolved\n");

      r.git(["add", "src/file.ts"], r.integration);

      const before = r.git(["write-tree"], r.integration);

      const beforeHead = r.git(["rev-parse", "HEAD"], r.integration);

      const ledger = fs.readFileSync(
        path.join(r.session, "ledger.jsonl"),
        "utf-8"
      );

      const continueWrong = await r.run(["worktree", "continue", "T2"]);

      assert.equal(continueWrong.output.reason, "wrong-task");

      const abortWrong = await r.run([
        "worktree",
        "abort",
        "T2",
        "--reason",
        "wrong",
      ]);

      assert.equal(abortWrong.output.reason, "wrong-task");
      assert.equal(r.git(["write-tree"], r.integration), before);
      assert.equal(
        fs.readFileSync(path.join(r.session, "ledger.jsonl"), "utf-8"),
        ledger
      );
      assert.equal(r.git(["rev-parse", "HEAD"], r.integration), beforeHead);

      const crashed = await r.run(
        ["worktree", "continue", "T1"],
        crash("continue:after-commit")
      );

      assert.equal(crashed.exit, 2);

      const head = r.git(["rev-parse", "HEAD"], r.integration);

      const recovered = await r.run(["worktree", "continue", "T1"]);

      assert.equal(recovered.exit, 0);
      assert.equal(r.git(["rev-parse", "HEAD"], r.integration), head);
      assert.equal(rows(r, "done").length, 1);
      assert.equal(rows(r, "abandoned").length, 0);
    } finally {
      r.cleanup();
    }
  });

  it("acknowledges staleness and rejects a dirty integration tree", async () => {
    const r = await toolkitRepo();

    try {
      await r.level();
      await candidate(r);

      const bind = defined(
        foldLedger(r.session).records.find((record) => record.kind === "bind"),
        "bind record"
      );

      const hashes = currentHashes(r.root, bind);

      await r.edit({
        artifact: "plan",
        before: hashes.plan,
        after: hashes.plan,
        class: "non-intent",
        affects: ["T1"],
        rationale: "changed context",
        diffRef: "none",
      });

      const stale = await integrateStep(r, "T1");

      assert.equal(stale.output.reason, "stale-candidate");

      fs.writeFileSync(path.join(r.integration, "extra"), "dirty");

      const dirty = await integrateStep(r, "T1", { ackStale: "reviewed" });

      assert.equal(dirty.output.reason, "integration-dirty");

      fs.rmSync(path.join(r.integration, "extra"));

      const integrated = await integrateStep(r, "T1", { ackStale: "reviewed" });

      assert.equal(integrated.exit, 0);

      const ruling = defined(
        foldLedger(r.session).records.find(
          (record) => record.kind === "ruling"
        ),
        "ruling record"
      );

      assert.equal(ruling.data["rationale"], "reviewed");
    } finally {
      r.cleanup();
    }
  });

  it("aborts conflicts and pending candidates while preserving their commits", async () => {
    const r = await toolkitRepo(twoTasks);

    try {
      await r.level();

      const hash = await candidate(r);
      const other = await candidate(r, "T2", "second\n");

      fs.writeFileSync(
        path.join(r.integration, "src/file.ts"),
        "integration\n"
      );

      const prepared = await r.run([
        "worktree",
        "commit",
        "--reason",
        "conflict",
      ]);

      assert.equal(prepared.exit, 0);

      await integrateStep(r, "T1");

      const aborted = await r.run([
        "worktree",
        "abort",
        "T1",
        "--reason",
        "reject",
      ]);

      assert.equal(aborted.exit, 0);

      const hashes = currentHashes(
        r.root,
        defined(
          foldLedger(r.session).records.find(
            (record) => record.kind === "bind"
          ),
          "bind record"
        )
      );

      await r.edit({
        artifact: "plan",
        before: hashes.plan,
        after: hashes.plan,
        class: "non-intent",
        affects: ["T2"],
        rationale: "changed context",
        diffRef: "none",
      });

      const stale = await integrateStep(r, "T2");

      assert.equal(stale.output.reason, "stale-candidate");

      const abortedOther = await r.run([
        "worktree",
        "abort",
        "T2",
        "--reason",
        "reject",
      ]);

      assert.equal(abortedOther.exit, 0);
      assert.equal(
        r.git(["rev-parse", "refs/dispatch/test/abandoned/T1-1"]),
        hash
      );
      assert.equal(
        r.git(["rev-parse", "refs/dispatch/test/abandoned/T2-1"]),
        other
      );

      const repeated = await r.run([
        "worktree",
        "abort",
        "T1",
        "--reason",
        "again",
      ]);

      assert.equal(repeated.output.reason, "no-candidate");

      const made = await r.run(["worktree", "create", "T1"]);

      assert.equal(made.exit, 0);

      const { path: wtPath } = narrow(
        made.value,
        objectWith({ path: isString })
      );

      assert.equal(
        r.git(["rev-parse", "HEAD"], path.join(r.session, wtPath)),
        r.git(["rev-parse", "HEAD"], r.integration)
      );
    } finally {
      r.cleanup();
    }
  });

  it("records already applied candidates when abort follows a pick crash", async () => {
    const r = await toolkitRepo();

    try {
      await r.level();
      await candidate(r);

      await integrateStep(r, "T1", { hook: crash("integrate:after-pick") });

      const aborted = await r.run([
        "worktree",
        "abort",
        "T1",
        "--reason",
        "recover",
      ]);

      assert.equal(aborted.output.reason, "already-integrated");
      assert.equal(rows(r, "done").length, 1);
      assert.equal(rows(r, "abandoned").length, 0);
    } finally {
      r.cleanup();
    }
  });

  it("recovers fix records only from matching fix trailers", async () => {
    const r = await toolkitRepo();

    try {
      await r.run(["worktree", "create", "T1"]);

      const empty = await r.run(["worktree", "commit", "--reason", "fix"]);

      assert.equal(empty.output.reason, "no-changes");

      fs.writeFileSync(path.join(r.integration, "src/file.ts"), "fixed\n");

      const crashed = await r.run(
        ["worktree", "commit", "--reason", "fix"],
        crash("commit:after-commit")
      );

      assert.equal(crashed.exit, 2);

      const head = r.git(["rev-parse", "HEAD"], r.integration);

      const fixed = await r.run(["worktree", "commit", "--reason", "fix"]);

      assert.equal(fixed.exit, 0);
      assert.equal(rows(r, "fix").length, 1);
      assert.equal(r.git(["rev-parse", "HEAD"], r.integration), head);

      r.git(
        ["commit", "--allow-empty", "-m", "fix(dispatch): other"],
        r.integration
      );

      const other = await r.run(["worktree", "commit", "--reason", "other"]);

      assert.equal(other.output.reason, "no-changes");
      assert.equal(rows(r, "fix").length, 1);

      const commitInvalid = await r.run(["worktree", "commit"]);

      assert.equal(commitInvalid.output.reason, "invalid-input");

      const abortInvalid = await r.run(["worktree", "abort", "T1"]);

      assert.equal(abortInvalid.output.reason, "invalid-input");
    } finally {
      r.cleanup();
    }
  });

  it("commits a helper cleanup only for deleted test paths", async () => {
    const r = await toolkitRepo(helperPlan, helperFiles);

    try {
      await r.run(["worktree", "create", "T1"]);

      const run = async () =>
        await r.run([
          "worktree",
          "commit",
          "--helper-cleanup",
          "--reason",
          "drop stale helpers",
        ]);

      const head = r.git(["rev-parse", "HEAD"], r.integration);

      const empty = await run();

      assert.equal(empty.output.reason, "no-changes");

      // Each attempt writes and removes paths in the integration checkout, then expects the scope refusal.
      const attempts: [string, Record<string, string>, string[]][] = [
        ["a modified test path", { "tests/old.test.ts": "edited\n" }, []],
        ["an added test path", { "tests/new.test.ts": "new\n" }, []],
        ["a deleted non-test path", {}, ["src/keep.ts"]],
        [
          "a deleted test path beside a deleted non-test path",
          {},
          ["tests/old.test.ts", "src/keep.ts"],
        ],
      ];

      for (const [label, writes, removes] of attempts) {
        for (const [file, text] of Object.entries(writes)) {
          fs.writeFileSync(path.join(r.integration, file), text);
        }

        for (const file of removes) {
          fs.rmSync(path.join(r.integration, file));
        }

        // oxlint-disable-next-line eslint/no-await-in-loop -- each attempt runs against the one integration checkout
        const refused = await run();

        assert.equal(
          refused.output.reason,
          "helper-cleanup-out-of-scope",
          label
        );
        assert.equal(r.git(["rev-parse", "HEAD"], r.integration), head, label);
        assert.equal(rows(r, "helper-cleanup").length, 0, label);
        restore(r);
      }

      fs.rmSync(path.join(r.integration, "tests/old.test.ts"));
      fs.rmSync(path.join(r.integration, "tests/deep/other.spec.ts"));
      fs.rmSync(path.join(r.integration, "scripts/old-helper.mjs"));

      const done = await run();

      assert.equal(done.exit, 0, JSON.stringify(done.output));

      const commit = r.git(["rev-parse", "HEAD"], r.integration);

      assert.notEqual(commit, head);
      assert.equal(
        r.git(["log", "-1", "--format=%s"], r.integration),
        "fix(dispatch): drop stale helpers"
      );
      assert.deepEqual(
        rows(r, "helper-cleanup").map((row) => row.data),
        [{ phase: "helper-cleanup", commit, reason: "drop stale helpers" }]
      );
      assert.equal(rows(r, "fix").length, 0);
    } finally {
      r.cleanup();
    }
  });

  it("refuses a helper cleanup without a readable bound plan", async () => {
    const r = await toolkitRepo(helperPlan, helperFiles);

    try {
      await r.run(["worktree", "create", "T1"]);
      fs.rmSync(path.join(r.integration, "tests/old.test.ts"));
      fs.rmSync(path.join(r.root, "work.plan.md"));

      const refused = await r.run([
        "worktree",
        "commit",
        "--helper-cleanup",
        "--reason",
        "drop",
      ]);

      assert.equal(refused.exit, 1);
      assert.equal(refused.output.reason, "invalid-input");
      assert.equal(rows(r, "helper-cleanup").length, 0);
    } finally {
      r.cleanup();
    }
  });

  it("splits a CRLF commit message when it recovers a fix record", async () => {
    const r = await toolkitRepo();

    try {
      await r.run(["worktree", "create", "T1"]);
      fs.writeFileSync(path.join(r.integration, "src/file.ts"), "fixed\n");

      const crashed = await r.run(
        ["worktree", "commit", "--reason", "fix"],
        crash("commit:after-commit")
      );

      assert.equal(crashed.exit, 2);

      // NOTE: Git keeps the carriage returns only under --cleanup=verbatim.
      const message = path.join(r.root, "crlf-message.txt");

      fs.writeFileSync(
        message,
        r
          .git(["log", "-1", "--format=%B"], r.integration)
          .replaceAll("\n", "\r\n")
      );
      r.git(
        ["commit", "--amend", "--cleanup=verbatim", "-F", message],
        r.integration
      );

      const head = r.git(["rev-parse", "HEAD"], r.integration);
      const recovered = await r.run(["worktree", "commit", "--reason", "fix"]);

      assert.equal(recovered.exit, 0, JSON.stringify(recovered.output));
      assert.equal(r.git(["rev-parse", "HEAD"], r.integration), head);
      assert.equal(rows(r, "fix").length, 1);
    } finally {
      r.cleanup();
    }
  });

  it("clips a plain-fix header to 100 characters and recovers it from the clipped header", async () => {
    const r = await toolkitRepo();

    try {
      await r.run(["worktree", "create", "T1"]);
      fs.writeFileSync(path.join(r.integration, "src/file.ts"), "fixed\n");

      const reason = "x".repeat(150);

      const crashed = await r.run(
        ["worktree", "commit", "--reason", reason],
        crash("commit:after-commit")
      );

      assert.equal(crashed.exit, 2);

      const header = r.git(["log", "-1", "--format=%s"], r.integration);

      assert.equal(header.length, 100);
      assert.equal(header, `fix(dispatch): ${reason.slice(0, 85)}`);

      const head = r.git(["rev-parse", "HEAD"], r.integration);
      const recovered = await r.run(["worktree", "commit", "--reason", reason]);

      assert.equal(recovered.exit, 0, JSON.stringify(recovered.output));
      assert.equal(r.git(["rev-parse", "HEAD"], r.integration), head);
      assert.deepEqual(
        rows(r, "fix").map((row) => row.data["reason"]),
        [reason]
      );
    } finally {
      r.cleanup();
    }
  });

  // NOTE: no RED exists for the -z unmerged-path read, which both callers only test for emptiness; this regression case pins a quoted non-ASCII path through the conflict, continue and done records (a plan cannot declare a path with a space).
  it("reports and resolves a conflict on a path that Git quotes without -z", async () => {
    const r = await toolkitRepo(planSource.replaceAll("src/file.ts", SPECIAL), {
      [SPECIAL]: "base\n",
    });

    try {
      await r.level();
      await candidate(r, "T1", "writer\n", { [SPECIAL]: "writer\n" });
      fs.writeFileSync(path.join(r.integration, SPECIAL), "integration\n");

      const prepared = await r.run([
        "worktree",
        "commit",
        "--reason",
        "prepare conflict",
      ]);

      assert.equal(prepared.exit, 0);

      const conflict = await integrateStep(r, "T1");

      assert.equal(conflict.output.reason, "conflict");
      assert.deepEqual(
        narrow(conflict.value, objectWith({ paths: arrayOf(isString) })).paths,
        [SPECIAL]
      );

      const unresolved = await r.run(["worktree", "continue", "T1"]);

      assert.equal(unresolved.output.reason, "unresolved-conflict");

      fs.writeFileSync(path.join(r.integration, SPECIAL), "resolved\n");

      r.git(["add", SPECIAL], r.integration);

      const resolved = await r.run(["worktree", "continue", "T1"]);

      assert.equal(resolved.exit, 0, JSON.stringify(resolved.output));
      assert.equal(rows(r, "done").length, 1);
    } finally {
      r.cleanup();
    }
  });
});
