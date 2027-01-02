import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

import { sha256 } from "../../../skills/dispatch/scripts/lib/hash.ts";
import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import { FILE_PLAN } from "../../helpers/artifacts.ts";
import {
  defined,
  listOf,
  narrow,
  numeric,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { resultFiles } from "../../helpers/session-call.ts";
import { checkRepo, rowsOf } from "./helpers/check-fixture.ts";
import type { CheckRepo } from "./helpers/check-fixture.ts";

const isCheckRun = withFields({
  executed: numeric,
  reused: numeric,
  checks: numeric,
});

const isStatuses = listOf(withFields({ criterion: text, state: text }));

const PASS = 'node -e "process.exit(0)"';

/** Appends to an ignored file, so each execution is countable. */
const APPEND = `node -e "require('fs').appendFileSync('ignored','x')"`;

const appendPlan = FILE_PLAN.replace(PASS, APPEND);

const marks = (r: CheckRepo) =>
  fs.readFileSync(path.join(r.integration, "ignored"), "utf-8");

const sc1State = async (r: CheckRepo) => {
  const status = await r.run(["status", "show"]);

  assert.equal(status.exit, 0);

  return narrow(
    status.value,
    withFields({ criterionStatuses: isStatuses })
  ).criterionStatuses.find((row) => row.criterion === "SC1")?.state;
};

const logOf = (r: CheckRepo, command: string) =>
  path.join(
    r.session,
    defined(
      rowsOf(r, "evidence").findLast((row) => row.data.command === command),
      command
    ).data.path
  );

const logNames = (r: CheckRepo) =>
  fs.readdirSync(path.join(r.session, ".state/evidence")).toSorted();

/** The log names of the given records, one per distinct run. */
const recordedLogs = (r: CheckRepo) =>
  [
    ...new Set(
      rowsOf(r, "evidence").map((row) => path.basename(row.data.path))
    ),
  ].toSorted();

describe("toolkit check reuse", () => {
  test("serves a command's stored pass by default and re-executes it under --no-reuse, appending its own record and leaving the earlier files unchanged", async () => {
    const r = await checkRepo(appendPlan);

    const first = await r.run(["check", "run"]);

    assert.equal(first.exit, 0, JSON.stringify(first));
    assert.equal(narrow(first.value, isCheckRun).executed, 2);
    assert.equal(marks(r), "x");

    const firstFile = logOf(r, APPEND);
    const firstSnapshot = fs.readFileSync(firstFile, "utf-8");

    const reused = await r.run(["check", "run"]);
    const reusedRun = narrow(reused.value, isCheckRun);

    assert.equal(reused.output.ok, true);
    assert.equal(reusedRun.executed, 0);
    assert.equal(reusedRun.reused, 2);
    assert.equal(marks(r), "x");

    assert.equal(logNames(r).length, 2);

    const fresh = await r.run(["check", "run", "--no-reuse"]);
    const freshRun = narrow(fresh.value, isCheckRun);

    assert.equal(freshRun.executed, 2);
    assert.equal(freshRun.reused, 0);
    assert.equal(marks(r), "xx");

    // Every run appended one record per command; a reused result is a record of its own.
    assert.equal(rowsOf(r, "evidence").length, 6);
    assert.equal(fs.readFileSync(firstFile, "utf-8"), firstSnapshot);
    // One log per executed command and nothing else.
    assert.equal(logNames(r).length, 4);
    assert.deepEqual(logNames(r), recordedLogs(r));
    assert.equal(await sc1State(r), "verified");
  });

  test("a failing rerun on the same tree keeps the pass record and the latest result wins", async () => {
    const toggle = `node -e "process.exit(require('fs').readFileSync('ignored','utf-8').trim()==='pass'?0:1)"`;
    const r = await checkRepo(FILE_PLAN.replace(PASS, toggle));

    const mode = (value: "pass" | "fail") => {
      fs.writeFileSync(path.join(r.integration, "ignored"), value);
    };

    await r.run(["check", "run"]);
    mode("pass");

    const pass = await r.run(["check", "run"]);

    assert.equal(pass.output.ok, true);
    assert.equal(await sc1State(r), "verified");

    const passFile = logOf(r, toggle);
    const snapshot = fs.readFileSync(passFile, "utf-8");

    mode("fail");

    const fail = await r.run(["check", "run", "--no-reuse"]);

    assert.equal(fail.output.reason, "checks-failed");
    assert.equal(await sc1State(r), "missing");
    assert.equal(fs.readFileSync(passFile, "utf-8"), snapshot);
    const reuse = await r.run(["check", "run"]);
    const reuseRun = narrow(reuse.value, isCheckRun);

    assert.equal(reuse.output.reason, "checks-failed");
    assert.equal(reuseRun.executed, 1);
    assert.equal(reuseRun.reused, 1);
    assert.equal(await sc1State(r), "missing");

    mode("pass");

    const rerun = await r.run(["check", "run"]);

    assert.equal(rerun.output.ok, true);
    assert.equal(await sc1State(r), "verified");
  });

  test("falls back to execution on a changed or missing log, a record of the earlier form and a log outside the evidence folder", async () => {
    const r = await checkRepo(appendPlan);

    const seed = async () => {
      const run = await r.run(["check", "run", "--no-reuse"]);

      assert.equal(run.exit, 0);
    };

    const expectFallback = async (label: string) => {
      const before = marks(r);
      const run = await r.run(["check", "run"]);
      const value = narrow(run.value, isCheckRun);

      assert.equal(run.output.ok, true, label);
      // The contract command stays reusable; only the damaged command executes.
      assert.equal(value.executed, 1, label);
      assert.equal(value.reused, 1, label);
      assert.equal(marks(r), `${before}x`, label);
    };

    /** Appends a later record of the command, built from its newest one. */
    const supersede = async (
      change: (data: ReturnType<typeof latestData>) => object
    ) => {
      await appendRecords(
        r.session,
        { kind: "evidence", by: "tool", data: change(latestData()) },
        r.deps
      );
    };

    const latestData = () =>
      defined(
        rowsOf(r, "evidence").findLast((row) => row.data.command === APPEND),
        APPEND
      ).data;

    await seed();
    fs.writeFileSync(logOf(r, APPEND), "tampered log");
    await expectFallback("changed log");

    await seed();
    fs.rmSync(logOf(r, APPEND));
    await expectFallback("missing log");

    // An earlier session opens: its record validates and is run again.
    await seed();
    await supersede(({ logSha256: _, ...data }) => ({
      ...data,
      path: ".state/evidence/earlier.json",
    }));
    await expectFallback("record without logSha256");

    await seed();
    fs.writeFileSync(path.join(r.session, "escape.log"), "outside");
    await supersede((data) => ({
      ...data,
      path: "escape.log",
      logSha256: `sha256:${sha256("outside")}`,
    }));
    await expectFallback("log outside the evidence folder");
  });

  test("never serves a pass from another tree", async () => {
    const r = await checkRepo(appendPlan);

    await r.run(["check", "run"]);

    r.commitInIntegration("src/other.ts");

    const movedRun = await r.run(["check", "run"]);
    const moved = narrow(movedRun.value, isCheckRun);

    assert.equal(moved.executed, 2);
    assert.equal(moved.reused, 0);
  });

  test("reuses clean pre-command tree hash across consecutive non-mutating commands while detecting inter-command, skip-worktree, and committing mutations", async () => {
    // 1. Clean non-mutating streak skips pre-command `add -A` for command 2.
    const clean = await checkRepo(FILE_PLAN);
    const { run: cleanRun } = clean.deps;
    let addCount = 0;

    clean.deps.run = async (argv, options) => {
      if (argv[0] === "git" && argv[1] === "add") {
        addCount += 1;
      }

      return await cleanRun(argv, options);
    };

    const okRun = await clean.run(["check", "run"]);

    assert.equal(okRun.exit, 0, JSON.stringify(okRun));
    // 1 pre-command add for cmd1 + 2 post-command testedTree adds; cmd2 reuses cmd1's after hash.
    assert.equal(addCount, 3);

    // 2. Inter-command mutation injected via `check:after-evidence` is detected.
    const afterHook = await checkRepo(FILE_PLAN);
    let hooked = false;

    const hookRun = await afterHook.run(["check", "run"], (name) => {
      if (name === "check:after-evidence" && !hooked) {
        hooked = true;
        fs.writeFileSync(path.join(afterHook.integration, "stray.txt"), "x\n");
      }
    });

    assert.equal(hookRun.output.reason, "dirty");
    assert.deepEqual(
      narrow(hookRun.value, withFields({ dirty: listOf(text) })).dirty,
      ["node -e \"process.stdout.write('contract')\""]
    );

    // 3. A `skip-worktree` flagged file forces fallback to full `currentTree`.
    const flagged = await checkRepo(FILE_PLAN);
    const { run: flaggedRun } = flagged.deps;
    let flaggedAdds = 0;

    flagged.deps.run = async (argv, options) => {
      if (argv[0] === "git" && argv[1] === "add") {
        flaggedAdds += 1;
      }

      if (argv[0] === "git" && argv[1] === "ls-files" && argv.includes("-v")) {
        return { exit: 0, stdout: "S src/file.ts\0", stderr: "" };
      }

      return await flaggedRun(argv, options);
    };

    const flaggedResult = await flagged.run(["check", "run"]);

    assert.equal(flaggedResult.exit, 0, JSON.stringify(flaggedResult));
    // Both commands run full pre-command `currentTree` + post-command `testedTree`.
    assert.equal(flaggedAdds, 4);

    // 4. A committing check command is caught by post-command `testedTree`.
    const committing = await checkRepo(
      FILE_PLAN.replace(PASS, 'node -e "process.exit(0)"')
    );

    committing.script(PASS, () => {
      committing.commitInIntegration("src/committed.ts", "committed\n");

      return { exit: 0 };
    });

    const committedRun = await committing.run(["check", "run"]);

    assert.equal(committedRun.output.reason, "mutated");
    assert.deepEqual(
      narrow(committedRun.value, withFields({ mutated: listOf(text) })).mutated,
      [PASS]
    );
  });
});

const openings = (r: CheckRepo) =>
  rowsOf(r, "integrate").filter((row) => row.data.phase === "opened");

const moveCaller = (r: CheckRepo) => {
  fs.writeFileSync(path.join(r.root, "src/caller.ts"), "moved\n");
  r.git.commit(r.root, "caller moves");
};

// The move itself needs `reset --keep`, so tests/e2e/toolkit-check.test.ts covers it.
describe("toolkit check run checkout", () => {
  test("--open opens the checkout on an unapproved plan, runs no command and refuses --no-reuse", async () => {
    const r = await checkRepo();

    const refused = await r.run(["check", "run", "--open", "--no-reuse"]);

    assert.equal(refused.output.reason, "invalid-input");
    assert.equal(openings(r).length, 0);

    const results = resultFiles(r.session);
    const opened = await r.run(["check", "run", "--open"]);

    assert.equal(opened.exit, 0);
    assert.deepEqual([opened.output.path, opened.output.summary], [null, ""]);
    assert.deepEqual(resultFiles(r.session), results);
    assert.deepEqual(opened.value, { checkout: r.integration });
    assert.equal(openings(r).length, 1);
    assert.equal(r.shells.length, 0);
  });

  test("refuses to move a dirty checkout", async () => {
    const r = await checkRepo();

    await r.run(["check", "run", "--open"]);
    moveCaller(r);
    fs.writeFileSync(path.join(r.integration, "dirty.txt"), "dirty");

    const dirty = await r.run(["check", "run"]);

    assert.equal(dirty.output.reason, "integration-dirty");
    assert.equal(openings(r).length, 1);
    assert.equal(r.shells.length, 0);
  });

  test("leaves a checkout with commits of its own, or with a started sync, where it is", async () => {
    const own = await checkRepo();
    const syncing = await checkRepo();

    await own.run(["check", "run", "--open"]);
    own.commitInIntegration("src/repair.ts");
    moveCaller(own);

    await syncing.run(["check", "run", "--open"]);

    const base = await syncing.gitOut(["rev-parse", "HEAD"]);

    moveCaller(syncing);
    await appendRecords(
      syncing.session,
      {
        kind: "integrate",
        by: "tool",
        data: {
          phase: "sync-started",
          from: base,
          to: await syncing.gitOut(["rev-parse", "HEAD"]),
          head: base,
        },
      },
      syncing.deps
    );

    for (const r of [own, syncing]) {
      const run = await r.run(["check", "run"]);

      assert.equal(run.output.ok, true);
      assert.equal(openings(r).length, 1);
    }
  });
});
