import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

import {
  isRecord,
  parseJson,
} from "../../../skills/dispatch/scripts/lib/json.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { addCriterion } from "../../e2e/helpers/toolkit-repo.ts";
import {
  defined,
  listOf,
  narrow,
  nullable,
  numeric,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { planSource, checkRepo } from "./helpers/check-fixture.ts";

const isStatuses = listOf(withFields({ criterion: text, state: text }));

const isCheckRun = withFields({
  executed: numeric,
  reused: numeric,
  checks: listOf(withFields({ path: text, logPath: text })),
});

const isCommand = withFields({
  mode: text,
  execId: nullable(text),
  cacheHex: nullable(text),
  logPath: text,
});

const isEvidence = withFields({ commands: listOf(isCommand) });

const setMode = (dir: string, mode: "pass" | "fail") => {
  fs.writeFileSync(path.join(dir, "ignored"), mode);
};

const indexFiles = (session: string) => {
  const dir = path.join(session, ".state/evidence/commands/index");

  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
};

const evidenceOf = (session: string, evidencePath: string) =>
  narrow(
    parseJson(fs.readFileSync(path.join(session, evidencePath), "utf-8")),
    isEvidence
  );

describe("toolkit check reuse", () => {
  test("reuses cached command evidence only with --reuse and preserves immutable provenance", async () => {
    const sharedCmd = `node -e "require('fs').appendFileSync('ignored','x')"`;

    const plan = addCriterion(
      planSource
        .replace("| SC1 |", "| SC1, SC2 |")
        .replace('`node -e "process.exit(0)"`', `\`${sharedCmd}\``),
      {
        id: "SC2",
        title: "Second shares",
        fields: [
          "Changes: src/file.ts",
          `Check: \`${sharedCmd}\``,
          "Evidence: check",
        ],
      }
    );

    const f = await checkRepo(plan);

    try {
      const first = await f.run(["check", "run"]);

      assert.equal(first.exit, 0, JSON.stringify(first));

      const firstVal = narrow(first.value, isCheckRun);

      assert.equal(firstVal.executed, 2);
      assert.equal(firstVal.reused, 0);
      assert.equal(
        fs.readFileSync(path.join(f.integration, "ignored"), "utf-8"),
        "x"
      );

      const sc1FirstPath = path.join(
        f.session,
        defined(firstVal.checks[0], "check").path
      );

      const sc1First = evidenceOf(
        f.session,
        defined(firstVal.checks[0], "check").path
      );

      const firstCmd = defined(sc1First.commands[0], "command");

      const execId1 = defined(firstCmd.execId, "execId");

      const cacheHex = defined(firstCmd.cacheHex, "cacheHex");

      assert.ok(execId1.length > 0);
      assert.equal(cacheHex.length, 64);

      const exec1JsonPath = path.join(
        f.session,
        ".state/evidence/commands",
        `${execId1}.json`
      );

      const exec1LogPath = path.join(
        f.session,
        ".state/evidence/commands",
        `${execId1}.log`
      );

      const exec1Snapshot = fs.readFileSync(exec1JsonPath, "utf-8");

      assert.ok(fs.existsSync(exec1LogPath));

      const secondNoFlag = await f.run(["check", "run"]);

      assert.equal(secondNoFlag.exit, 0, JSON.stringify(secondNoFlag));

      const secondVal = narrow(secondNoFlag.value, isCheckRun);

      assert.equal(secondVal.executed, 2);
      assert.equal(secondVal.reused, 0);
      assert.equal(
        fs.readFileSync(path.join(f.integration, "ignored"), "utf-8"),
        "xx"
      );

      const sc1Second = evidenceOf(
        f.session,
        defined(secondVal.checks[0], "check").path
      );

      const execId2 = defined(
        defined(sc1Second.commands[0], "command").execId,
        "execId"
      );

      assert.notEqual(execId2, execId1);
      assert.equal(fs.readFileSync(exec1JsonPath, "utf-8"), exec1Snapshot);

      const thirdReuse = await f.run(["check", "run", "--reuse"]);

      assert.equal(thirdReuse.exit, 0, JSON.stringify(thirdReuse));
      assert.equal(thirdReuse.output.ok, true);

      const thirdVal = narrow(thirdReuse.value, isCheckRun);

      assert.equal(thirdVal.executed, 0);
      assert.equal(thirdVal.reused, 2);
      assert.match(thirdReuse.output.summary, /; reused 2\b/u);
      assert.equal(
        fs.readFileSync(path.join(f.integration, "ignored"), "utf-8"),
        "xx"
      );

      for (const item of thirdVal.checks) {
        assert.ok(fs.existsSync(item.logPath), item.logPath);
      }

      const sc1ReusedPath = path.join(
        f.session,
        defined(thirdVal.checks[0], "check").path
      );

      const sc1ReusedSnapshot = fs.readFileSync(sc1ReusedPath, "utf-8");

      const sc1Reused = narrow(parseJson(sc1ReusedSnapshot), isEvidence);

      const sc2Dedup = evidenceOf(
        f.session,
        defined(thirdVal.checks[1], "check").path
      );

      const reusedCmd = defined(sc1Reused.commands[0], "command");

      const dedupCmd = defined(sc2Dedup.commands[0], "command");

      assert.equal(reusedCmd.mode, "reused");
      assert.equal(reusedCmd.execId, execId2);
      assert.equal(reusedCmd.cacheHex, cacheHex);
      assert.equal(dedupCmd.mode, "dedup");
      assert.equal(dedupCmd.execId, execId2);
      assert.equal(dedupCmd.cacheHex, cacheHex);

      const evidenceRecords = foldLedger(f.session).records.filter(
        (row) => row.kind === "evidence"
      );

      assert.equal(evidenceRecords.length, 9);

      for (const row of evidenceRecords) {
        assert.deepEqual(Object.keys(row.data).toSorted(), [
          "after",
          "before",
          "clean",
          "commandDigest",
          "criterion",
          "exit",
          "path",
          "tree",
        ]);
      }

      const status = await f.run(["status", "show"]);

      assert.equal(status.exit, 0);

      const statusVal = narrow(
        status.value,
        withFields({
          criteria: listOf(text),
          criterionStatuses: isStatuses,
        })
      );

      assert.deepEqual(statusVal.criteria, []);
      assert.ok(
        statusVal.criterionStatuses.every((row) => row.state === "verified")
      );

      // A later fresh execution updates index/<cacheHex>.json without mutating earlier reused provenance.
      const fourthFresh = await f.run(["check", "run"]);

      assert.equal(fourthFresh.exit, 0, JSON.stringify(fourthFresh));

      const fourthVal = narrow(fourthFresh.value, isCheckRun);

      assert.equal(fourthVal.executed, 2);
      assert.equal(fourthVal.reused, 0);

      const sc1Fourth = evidenceOf(
        f.session,
        defined(fourthVal.checks[0], "check").path
      );

      assert.notEqual(
        defined(sc1Fourth.commands[0], "command").execId,
        execId2
      );
      assert.equal(fs.readFileSync(sc1ReusedPath, "utf-8"), sc1ReusedSnapshot);
      assert.ok(
        fs.existsSync(
          path.join(f.session, ".state/evidence/commands", `${execId2}.json`)
        )
      );
      assert.ok(
        fs.existsSync(
          path.join(f.session, ".state/evidence/commands", `${execId2}.log`)
        )
      );

      const pointer = narrow(
        parseJson(
          fs.readFileSync(
            path.join(
              f.session,
              ".state/evidence/commands/index",
              `${cacheHex}.json`
            ),
            "utf-8"
          )
        ),
        withFields({ execId: text })
      );

      assert.equal(
        pointer.execId,
        defined(sc1Fourth.commands[0], "command").execId
      );

      assert.ok(fs.existsSync(sc1FirstPath));
    } finally {
      f.cleanup();
    }
  });

  test("a failing rerun on the same tree drops the reuse index entry, keeps the pass record and the latest result wins", async () => {
    const toggleCmd = `node -e "process.exit(require('fs').readFileSync('ignored','utf-8').trim()==='pass'?0:1)"`;

    const plan = planSource.replace(
      '`node -e "process.exit(0)"`',
      `\`${toggleCmd}\``
    );

    const f = await checkRepo(plan);

    try {
      const sc1State = async () => {
        const status = await f.run(["status", "show"]);

        assert.equal(status.exit, 0);

        return narrow(
          status.value,
          withFields({ criterionStatuses: isStatuses })
        ).criterionStatuses.find((row) => row.criterion === "SC1")?.state;
      };

      const contractRun = await f.run([
        "check",
        "run",
        "--criteria",
        "contract",
      ]);

      assert.equal(contractRun.exit, 0);

      // pass -> fail -> pass on the exact same clean Git tree
      setMode(f.integration, "pass");

      const pass1 = await f.run(["check", "run", "--criteria", "SC1"]);

      assert.equal(pass1.output.ok, true);
      assert.equal(await sc1State(), "verified");

      const pass1Ev = evidenceOf(
        f.session,
        defined(narrow(pass1.value, isCheckRun).checks[0], "check").path
      );

      const pass1Cmd = defined(pass1Ev.commands[0], "command");

      const pass1ExecId = defined(pass1Cmd.execId, "execId");

      const pass1CacheHex = defined(pass1Cmd.cacheHex, "cacheHex");

      const pass1ExecJson = path.join(
        f.session,
        ".state/evidence/commands",
        `${pass1ExecId}.json`
      );

      const pass1ExecLog = path.join(
        f.session,
        ".state/evidence/commands",
        `${pass1ExecId}.log`
      );

      const pass1Snapshot = fs.readFileSync(pass1ExecJson, "utf-8");

      setMode(f.integration, "fail");

      const fail1 = await f.run(["check", "run", "--criteria", "SC1"]);

      assert.equal(fail1.output.ok, false);
      assert.equal(fail1.output.reason, "checks-failed");
      assert.equal(await sc1State(), "missing");
      // Failing on the same clean tree invalidates index/<cacheHex>.json while keeping immutable <execId>.{json,log}.
      assert.equal(
        fs.existsSync(
          path.join(
            f.session,
            ".state/evidence/commands/index",
            `${pass1CacheHex}.json`
          )
        ),
        false
      );
      assert.equal(fs.readFileSync(pass1ExecJson, "utf-8"), pass1Snapshot);
      assert.ok(fs.existsSync(pass1ExecLog));

      // Subsequent --reuse executes freshly and does NOT resurrect the older pass.
      const reuseAfterFail = await f.run([
        "check",
        "run",
        "--criteria",
        "SC1",
        "--reuse",
      ]);

      assert.equal(reuseAfterFail.output.ok, false);
      assert.equal(reuseAfterFail.output.reason, "checks-failed");

      const reuseAfterFailVal = narrow(reuseAfterFail.value, isCheckRun);

      assert.equal(reuseAfterFailVal.executed, 1);
      assert.equal(reuseAfterFailVal.reused, 0);
      assert.equal(await sc1State(), "missing");

      setMode(f.integration, "pass");

      const passAgain = await f.run(["check", "run", "--criteria", "SC1"]);

      assert.equal(passAgain.output.ok, true);
      assert.equal(await sc1State(), "verified");
    } finally {
      f.cleanup();
    }
  });

  test("falls back to fresh execution on misdirected index, torn JSON, malformed cache fields, or stale log", async () => {
    const cmd = `node -e "require('fs').appendFileSync('ignored','r')"`;

    const plan = planSource.replace(
      '`node -e "process.exit(0)"`',
      `\`${cmd}\``
    );

    const f = await checkRepo(plan);

    try {
      const seed = async () => {
        const run = await f.run(["check", "run", "--criteria", "SC1"]);

        assert.equal(run.exit, 0);

        const evidence = evidenceOf(
          f.session,
          defined(narrow(run.value, isCheckRun).checks[0], "check").path
        );

        const seededCmd = defined(evidence.commands[0], "command");

        return {
          execId: defined(seededCmd.execId, "execId"),
          cacheHex: defined(seededCmd.cacheHex, "cacheHex"),
        };
      };

      const verifyFallback = async (label: string) => {
        const before = fs.readFileSync(
          path.join(f.integration, "ignored"),
          "utf-8"
        );

        const run = await f.run([
          "check",
          "run",
          "--criteria",
          "SC1",
          "--reuse",
        ]);

        assert.equal(run.exit, 0, label);
        assert.equal(run.output.ok, true, label);

        const val = narrow(run.value, isCheckRun);

        assert.equal(val.executed, 1, label);
        assert.equal(val.reused, 0, label);
        assert.equal(
          fs.readFileSync(path.join(f.integration, "ignored"), "utf-8"),
          `${before}r`,
          label
        );
      };

      // 1. Misdirected index -> non-existent UUID
      let seeded = await seed();

      const indexFile = path.join(
        f.session,
        ".state/evidence/commands/index",
        `${seeded.cacheHex}.json`
      );

      fs.writeFileSync(
        indexFile,
        JSON.stringify({ execId: crypto.randomUUID() })
      );
      await verifyFallback("misdirected missing UUID");

      // 2. Invalid UUID shape (path traversal attempt)
      seeded = await seed();
      fs.writeFileSync(indexFile, JSON.stringify({ execId: "../escape" }));
      await verifyFallback("invalid UUID shape");

      // 3. Torn JSON in index and in exec record
      seeded = await seed();
      fs.writeFileSync(indexFile, "{torn");
      await verifyFallback("torn index JSON");

      seeded = await seed();

      const execFile = path.join(
        f.session,
        ".state/evidence/commands",
        `${seeded.execId}.json`
      );

      fs.writeFileSync(execFile, "{torn");
      await verifyFallback("torn exec JSON");

      // 4. Malformed cache fields (wrong type / tampered logPath / mismatched command)
      seeded = await seed();

      const execPath4 = path.join(
        f.session,
        ".state/evidence/commands",
        `${seeded.execId}.json`
      );

      const validExec = parseJson(fs.readFileSync(execPath4, "utf-8"));

      if (!isRecord(validExec)) {
        assert.fail("exec record must be an object");
      }

      fs.writeFileSync(execPath4, JSON.stringify({ ...validExec, exit: "0" }));
      await verifyFallback("wrong exit type");

      seeded = await seed();

      const execPath5 = path.join(
        f.session,
        ".state/evidence/commands",
        `${seeded.execId}.json`
      );

      const validExec5 = parseJson(fs.readFileSync(execPath5, "utf-8"));

      if (!isRecord(validExec5)) {
        assert.fail("exec record must be an object");
      }

      fs.writeFileSync(
        execPath5,
        JSON.stringify({
          ...validExec5,
          logPath: ".state/evidence/commands/other.log",
        })
      );
      await verifyFallback("tampered logPath");

      seeded = await seed();

      const execPath6 = path.join(
        f.session,
        ".state/evidence/commands",
        `${seeded.execId}.json`
      );

      const validExec6 = parseJson(fs.readFileSync(execPath6, "utf-8"));

      if (!isRecord(validExec6)) {
        assert.fail("exec record must be an object");
      }

      fs.writeFileSync(
        execPath6,
        JSON.stringify({ ...validExec6, command: 'node -e "process.exit(0)"' })
      );
      await verifyFallback("mismatched command");

      // 5. Stale / modified log file (logSha256 mismatch) and missing log
      seeded = await seed();
      fs.writeFileSync(
        path.join(
          f.session,
          ".state/evidence/commands",
          `${seeded.execId}.log`
        ),
        "tampered log"
      );
      await verifyFallback("stale log hash");

      seeded = await seed();
      fs.rmSync(
        path.join(f.session, ".state/evidence/commands", `${seeded.execId}.log`)
      );
      await verifyFallback("missing log file");
    } finally {
      f.cleanup();
    }
  });

  test("never caches or reuses dirty, mutating, restore-pair, or non-zero commands", async () => {
    // Dirty checkout
    const fDirty = await checkRepo();

    try {
      await fDirty.run(["check", "run", "--criteria", "contract"]);

      fs.writeFileSync(path.join(fDirty.integration, "dirty.txt"), "dirty");

      const run = await fDirty.run(["check", "run", "--criteria", "SC1"]);

      assert.equal(run.output.ok, false);
      assert.equal(run.output.reason, "dirty");

      const evidence = evidenceOf(
        fDirty.session,
        defined(narrow(run.value, isCheckRun).checks[0], "check").path
      );

      const dirtyCmd = defined(evidence.commands[0], "command");

      assert.equal(dirtyCmd.execId, null);
      assert.equal(dirtyCmd.cacheHex, null);
      assert.match(dirtyCmd.logPath, /^\.state\/evidence\/runs\//u);

      fs.rmSync(path.join(fDirty.integration, "dirty.txt"));

      const retry = await fDirty.run([
        "check",
        "run",
        "--criteria",
        "SC1",
        "--reuse",
      ]);

      const retryVal = narrow(retry.value, isCheckRun);

      assert.equal(retryVal.executed, 1);
      assert.equal(retryVal.reused, 0);
    } finally {
      fDirty.cleanup();
    }

    // Mutating command
    const mutatingPlan = planSource.replace(
      '`node -e "process.exit(0)"`',
      "`node -e \"require('fs').writeFileSync('src/file.ts','mutated')\"`"
    );

    const fMut = await checkRepo(mutatingPlan);

    try {
      const run = await fMut.run(["check", "run", "--criteria", "SC1"]);

      assert.equal(run.output.reason, "mutated");
      assert.deepEqual(indexFiles(fMut.session), []);

      const evidence = evidenceOf(
        fMut.session,
        defined(narrow(run.value, isCheckRun).checks[0], "check").path
      );

      const mutCmd = defined(evidence.commands[0], "command");

      assert.equal(mutCmd.execId, null);
      assert.equal(mutCmd.cacheHex, null);
    } finally {
      fMut.cleanup();
    }

    // Restore-pair (cmd1 mutates src/file.ts, cmd2 restores it)
    const restorePlan = planSource.replace(
      '  - Check: `node -e "process.exit(0)"`',
      [
        "  - Check: `node -e \"require('fs').writeFileSync('src/file.ts','mutated')\"`",
        "  - Check: `node -e \"require('fs').writeFileSync('src/file.ts','initial\\n')\"`",
      ].join("\n")
    );

    const fRestore = await checkRepo(restorePlan);

    try {
      const first = await fRestore.run(["check", "run", "--criteria", "SC1"]);

      assert.equal(first.exit, 0, JSON.stringify(first));

      const firstVal = narrow(first.value, isCheckRun);

      assert.equal(firstVal.executed, 2);
      assert.deepEqual(indexFiles(fRestore.session), []);

      const evidence = evidenceOf(
        fRestore.session,
        defined(firstVal.checks[0], "check").path
      );

      assert.equal(defined(evidence.commands[0], "command").execId, null);
      assert.equal(defined(evidence.commands[1], "command").execId, null);

      const second = await fRestore.run([
        "check",
        "run",
        "--criteria",
        "SC1",
        "--reuse",
      ]);

      const secondVal = narrow(second.value, isCheckRun);

      assert.equal(secondVal.executed, 2);
      assert.equal(secondVal.reused, 0);
    } finally {
      fRestore.cleanup();
    }

    // Non-zero command
    const failPlan = planSource.replace(
      '`node -e "process.exit(0)"`',
      '`node -e "process.exit(7)"`'
    );

    const fFail = await checkRepo(failPlan);

    try {
      const first = await fFail.run(["check", "run", "--criteria", "SC1"]);

      assert.equal(first.output.reason, "checks-failed");
      assert.deepEqual(indexFiles(fFail.session), []);

      const evidence = evidenceOf(
        fFail.session,
        defined(narrow(first.value, isCheckRun).checks[0], "check").path
      );

      const failCmd = defined(evidence.commands[0], "command");

      assert.equal(failCmd.execId, null);
      assert.equal(failCmd.cacheHex, null);
      assert.match(failCmd.logPath, /^\.state\/evidence\/runs\//u);

      const second = await fFail.run([
        "check",
        "run",
        "--criteria",
        "SC1",
        "--reuse",
      ]);

      const secondVal = narrow(second.value, isCheckRun);

      assert.equal(secondVal.executed, 1);
      assert.equal(secondVal.reused, 0);
    } finally {
      fFail.cleanup();
    }
  });
});
