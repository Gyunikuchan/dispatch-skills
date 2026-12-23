import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

import {
  isRecord,
  parseJson,
} from "../../../skills/dispatch/scripts/lib/json.ts";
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
import { checkRepo, rowsOf } from "./helpers/check-fixture.ts";
import type { CheckRepo } from "./helpers/check-fixture.ts";

const isCheckRun = withFields({
  executed: numeric,
  reused: numeric,
  checks: listOf(withFields({ command: text, path: text, logPath: text })),
});

const isStatuses = listOf(withFields({ criterion: text, state: text }));

const PASS = 'node -e "process.exit(0)"';

/** A plan whose criterion command appends to an ignored file, so each execution is countable. */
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

const evidenceFile = (r: CheckRepo, command: string) =>
  path.join(
    r.session,
    defined(
      rowsOf(r, "evidence").findLast((row) => row.data.command === command),
      command
    ).data.path
  );

const readEvidence = (file: string) => {
  const value = parseJson(fs.readFileSync(file, "utf-8"));

  if (!isRecord(value)) {
    assert.fail("evidence file must be an object");
  }

  return value;
};

const logOf = (r: CheckRepo, command: string) =>
  path.join(
    r.session,
    narrow(readEvidence(evidenceFile(r, command))["log"], text)
  );

describe("toolkit check reuse", () => {
  test("serves a command's stored pass by default and re-executes it under --no-reuse, appending its own record and leaving the earlier files unchanged", async () => {
    const r = await checkRepo(appendPlan);

    try {
      const first = await r.run(["check", "run"]);

      assert.equal(first.exit, 0, JSON.stringify(first));
      assert.equal(narrow(first.value, isCheckRun).executed, 2);
      assert.equal(marks(r), "x");

      const firstFile = evidenceFile(r, APPEND);
      const firstSnapshot = fs.readFileSync(firstFile, "utf-8");

      const reused = await r.run(["check", "run"]);
      const reusedRun = narrow(reused.value, isCheckRun);

      assert.equal(reused.output.ok, true);
      assert.equal(reusedRun.executed, 0);
      assert.equal(reusedRun.reused, 2);
      assert.match(
        reused.output.summary,
        /^2 checks \(0 executed\).*; reused 2\b/u
      );
      assert.equal(marks(r), "x");

      for (const item of reusedRun.checks) {
        assert.ok(fs.existsSync(item.logPath), item.logPath);
      }

      const fresh = await r.run(["check", "run", "--no-reuse"]);
      const freshRun = narrow(fresh.value, isCheckRun);

      assert.equal(freshRun.executed, 2);
      assert.equal(freshRun.reused, 0);
      assert.equal(marks(r), "xx");

      // Every run appended one record per command; a reused result is a record of its own.
      assert.equal(rowsOf(r, "evidence").length, 6);
      assert.equal(fs.readFileSync(firstFile, "utf-8"), firstSnapshot);
      assert.equal(await sc1State(r), "verified");
    } finally {
      r.cleanup();
    }
  });

  test("a failing rerun on the same tree keeps the pass record, leaves the command out of the index and the latest result wins", async () => {
    const toggle = `node -e "process.exit(require('fs').readFileSync('ignored','utf-8').trim()==='pass'?0:1)"`;
    const r = await checkRepo(FILE_PLAN.replace(PASS, toggle));

    try {
      const mode = (value: "pass" | "fail") => {
        fs.writeFileSync(path.join(r.integration, "ignored"), value);
      };

      await r.run(["check", "run"]);
      mode("pass");

      const pass = await r.run(["check", "run"]);

      assert.equal(pass.output.ok, true);
      assert.equal(await sc1State(r), "verified");

      const passFile = evidenceFile(r, toggle);
      const snapshot = fs.readFileSync(passFile, "utf-8");

      mode("fail");

      const fail = await r.run(["check", "run", "--no-reuse"]);

      assert.equal(fail.output.reason, "checks-failed");
      assert.equal(await sc1State(r), "missing");
      assert.equal(fs.readFileSync(passFile, "utf-8"), snapshot);
      assert.equal(
        Object.hasOwn(
          narrow(
            parseJson(
              fs.readFileSync(
                path.join(r.session, ".state/evidence/index.json"),
                "utf-8"
              )
            ),
            isRecord
          ),
          toggle
        ),
        false
      );

      // The older pass is never resurrected: the default run executes the command again.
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
    } finally {
      r.cleanup();
    }
  });

  test("falls back to execution on a missing or torn evidence file, a mismatched command, an escaping or stale log, or a missing log", async () => {
    const r = await checkRepo(appendPlan);

    try {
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

      const damage = async (
        label: string,
        change: (
          file: string,
          evidence: ReturnType<typeof readEvidence>
        ) => void
      ) => {
        await seed();

        const file = evidenceFile(r, APPEND);

        change(file, readEvidence(file));
        await expectFallback(label);
      };

      await damage("missing evidence file", (file) => {
        fs.rmSync(file);
      });
      await damage("torn evidence JSON", (file) => {
        fs.writeFileSync(file, "{torn");
      });
      await damage("mismatched command", (file, evidence) => {
        fs.writeFileSync(file, JSON.stringify({ ...evidence, command: PASS }));
      });
      await damage("log outside the evidence directory", (file, evidence) => {
        fs.writeFileSync(
          file,
          JSON.stringify({ ...evidence, log: "../escape.log" })
        );
      });
      await damage("log field of the wrong type", (file, evidence) => {
        fs.writeFileSync(file, JSON.stringify({ ...evidence, log: 7 }));
      });
      await damage("stale log hash", () => {
        fs.writeFileSync(logOf(r, APPEND), "tampered log");
      });
      await damage("missing log file", () => {
        fs.rmSync(logOf(r, APPEND));
      });
    } finally {
      r.cleanup();
    }
  });

  test("never serves a pass from another tree or to a dirty one", async () => {
    const r = await checkRepo(appendPlan);

    try {
      await r.run(["check", "run"]);

      // A commit moves the clean tree: the stored passes belong to the old tree.
      r.commitInIntegration("src/other.ts");

      const movedRun = await r.run(["check", "run"]);
      const moved = narrow(movedRun.value, isCheckRun);

      assert.equal(moved.executed, 2);
      assert.equal(moved.reused, 0);

      fs.writeFileSync(path.join(r.integration, "dirty.txt"), "dirty");

      const dirty = await r.run(["check", "run"]);

      // The refusal starts no command and stores no evidence, so it serves nothing and costs nothing.
      assert.equal(dirty.output.reason, "integration-dirty");

      fs.rmSync(path.join(r.integration, "dirty.txt"));

      const cleanRun = await r.run(["check", "run"]);
      const clean = narrow(cleanRun.value, isCheckRun);

      // The refused run left each command's latest pass in place, so the clean tree serves both.
      assert.equal(clean.executed, 0);
      assert.equal(clean.reused, 2);
    } finally {
      r.cleanup();
    }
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

    try {
      const refused = await r.run(["check", "run", "--open", "--no-reuse"]);

      assert.equal(refused.output.reason, "invalid-input");
      assert.equal(openings(r).length, 0);

      const opened = await r.run(["check", "run", "--open"]);

      assert.equal(opened.exit, 0);
      assert.deepEqual(opened.value, { checkout: r.integration });
      assert.equal(openings(r).length, 1);
      assert.equal(r.shells.length, 0);
    } finally {
      r.cleanup();
    }
  });

  test("refuses to move a dirty checkout", async () => {
    const r = await checkRepo();

    try {
      await r.run(["check", "run", "--open"]);
      moveCaller(r);
      fs.writeFileSync(path.join(r.integration, "dirty.txt"), "dirty");

      const dirty = await r.run(["check", "run"]);

      assert.equal(dirty.output.reason, "integration-dirty");
      assert.equal(openings(r).length, 1);
      assert.equal(r.shells.length, 0);
    } finally {
      r.cleanup();
    }
  });

  test("leaves a checkout with commits of its own, or with a started sync, where it is", async () => {
    const own = await checkRepo();
    const syncing = await checkRepo();

    try {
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
        // oxlint-disable-next-line eslint/no-await-in-loop -- each repository runs on its own
        const run = await r.run(["check", "run"]);

        assert.equal(run.output.ok, true);
        assert.equal(openings(r).length, 1);
      }
    } finally {
      own.cleanup();
      syncing.cleanup();
    }
  });
});
