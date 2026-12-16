import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, mock, test } from "node:test";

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
import { checkRepo, planSource, rowsOf } from "./helpers/check-fixture.ts";
import type { CheckRepo } from "./helpers/check-fixture.ts";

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

const isIndex = (value: unknown): value is Record<string, string> =>
  isRecord(value) &&
  Object.values(value).every((item) => typeof item === "string");

const evidenceOf = (session: string, evidencePath: string) =>
  narrow(
    parseJson(fs.readFileSync(path.join(session, evidencePath), "utf-8")),
    isEvidence
  );

const append = (target: string, token: string) =>
  `node -e "require('fs').appendFileSync('${target}','${token}')"`;

// SC1 and SC2 name one command, so one tree runs it once.
const sharedPlan = (target: string) =>
  addCriterion(
    planSource
      .replace("| SC1 |", "| SC1, SC2 |")
      .replace('`node -e "process.exit(0)"`', `\`${append(target, "x")}\``),
    {
      id: "SC2",
      title: "File still works",
      fields: [
        "Changes: src/file.ts",
        `Check: \`${append(target, "x")}\``,
        "Evidence: check",
      ],
    }
  );

const evidenceCriteria = (r: Pick<CheckRepo, "session">) =>
  rowsOf(r, "evidence").map((row) =>
    narrow(defined(row.data["criterion"], "criterion"), text)
  );

const indexFile = (r: Pick<CheckRepo, "session">) =>
  path.join(r.session, ".state/evidence/index.json");

const readIndex = (r: Pick<CheckRepo, "session">) =>
  narrow(parseJson(fs.readFileSync(indexFile(r), "utf-8")), isIndex);

const evidencePath = (r: CheckRepo, criterion: string) =>
  narrow(
    defined(
      rowsOf(r, "evidence").findLast(
        (row) => row.data["criterion"] === criterion
      ),
      criterion
    ).data["path"],
    text
  );

const refuseIndexFile = (file: unknown) => {
  if (path.basename(String(file)) === "index.json") {
    throw Object.assign(new Error("EIO: disk refused the index"), {
      code: "EIO",
    });
  }
};

// The memory filesystem owns `renameSync` and `rmSync`; the returned restore must run before the fixture cleanup.
const indexFailure = (removalFails: boolean) => {
  const realRename = fs.renameSync;
  const realRemove = fs.rmSync;

  const rename = mock.method(fs, "renameSync", (from: string, to: string) => {
    refuseIndexFile(to);
    realRename(from, to);
  });

  const remove = removalFails
    ? mock.method(fs, "rmSync", (file: string, options?: fs.RmOptions) => {
        refuseIndexFile(file);
        realRemove(file, options);
      })
    : null;

  return () => {
    remove?.mock.restore();
    rename.mock.restore();
  };
};

describe("check run on the Git model", () => {
  test("records selected tree bound evidence, adopts the integration worktree on rerun and reports a dirty tree", async () => {
    const r = await checkRepo();

    try {
      const first = await r.run(["check", "run"]);

      assert.equal(first.exit, 0);
      assert.equal(first.output.ok, true);
      assert.equal(rowsOf(r, "evidence").length, 2);

      const opened = () =>
        foldLedger(r.session).records.filter(
          (row) => row.data.phase === "opened"
        );

      assert.equal(opened().length, 1);

      const rows = () => foldLedger(r.session).records;
      const firstEvidence = defined(rowsOf(r, "evidence")[0], "evidence").data;

      const head = await r.deps.run(["git", "rev-parse", "HEAD^{tree}"], {
        cwd: r.integration,
      });

      assert.equal(firstEvidence["tree"], head.stdout.trim());
      assert.equal(firstEvidence["clean"], true);
      assert.equal(firstEvidence["exit"], 0);
      assert.match(
        narrow(defined(firstEvidence["commandDigest"], "commandDigest"), text),
        /^sha256:/u
      );

      await r.run(["check", "run"]);
      assert.equal(rows().length, 7);
      assert.equal(opened().length, 1);
      assert.equal(
        defined(rows().at(-1), "row").data["tree"],
        firstEvidence["tree"]
      );

      fs.writeFileSync(path.join(r.integration, "ignored"), "ignored");

      await r.run(["check", "run", "--criteria", "SC1"]);
      assert.equal(rows().length, 8);
      assert.equal(defined(rows().at(-1), "row").data["clean"], true);
      assert.equal(
        defined(rows().at(-1), "row").data["tree"],
        firstEvidence["tree"]
      );

      fs.writeFileSync(path.join(r.integration, "new.txt"), "new");

      const dirty = await r.run(["check", "run", "--criteria", "SC1"]);

      assert.equal(dirty.output.reason, "dirty");
      assert.equal(defined(rows().at(-1), "row").data["clean"], false);
      assert.notEqual(
        defined(rows().at(-1), "row").data["tree"],
        firstEvidence["tree"]
      );

      fs.rmSync(path.join(r.integration, "new.txt"));

      const trimmed = await r.run(["check", "run", "--criteria", " SC1, "]);

      assert.equal(trimmed.exit, 0);
      assert.equal(trimmed.output.ok, true);
    } finally {
      r.cleanup();
    }
  });

  describe("evidence index", () => {
    test("lists the latest passing evidence path per criterion, contract included, and refreshes it on each run", async () => {
      const r = await checkRepo();

      try {
        await r.run(["check", "run"]);

        assert.deepEqual(readIndex(r), {
          SC1: evidencePath(r, "SC1"),
          contract: evidencePath(r, "contract"),
        });

        const before = readIndex(r);
        await r.run(["check", "run", "--criteria", "SC1", "--fresh"]);

        const after = readIndex(r);

        assert.notEqual(after["SC1"], before["SC1"]);
        assert.equal(after["SC1"], evidencePath(r, "SC1"));
        assert.equal(after["contract"], before["contract"]);
      } finally {
        r.cleanup();
      }
    });

    test("leaves a criterion out when its latest run failed", async () => {
      const r = await checkRepo(
        planSource.replace(
          'node -e "process.exit(0)"',
          'node -e "process.exit(7)"'
        )
      );

      try {
        const run = await r.run(["check", "run"]);

        assert.equal(run.output.ok, false);
        assert.deepEqual(readIndex(r), {
          contract: evidencePath(r, "contract"),
        });
      } finally {
        r.cleanup();
      }
    });

    test("keeps the check result and drops the stale file when the index write fails", async () => {
      const r = await checkRepo();

      try {
        await r.run(["check", "run"]);
        assert.equal(fs.existsSync(indexFile(r)), true);

        const restore = indexFailure(false);

        try {
          const run = await r.run([
            "check",
            "run",
            "--criteria",
            "SC1",
            "--fresh",
          ]);

          assert.equal(run.exit, 0);
          assert.equal(run.output.ok, true);
          assert.equal(rowsOf(r, "evidence").length, 3);

          const { warnings } = narrow(
            defined(run.value, "value"),
            withFields({ warnings: listOf(text) })
          );

          assert.equal(warnings.length, 1);
          assert.match(run.output.summary, /; 1 warning/u);
        } finally {
          restore();
        }

        assert.equal(fs.existsSync(indexFile(r)), false);
      } finally {
        r.cleanup();
      }
    });

    test("warns once more when the stale index cannot be removed either", async () => {
      const r = await checkRepo();

      try {
        await r.run(["check", "run"]);

        const restore = indexFailure(true);

        try {
          const run = await r.run([
            "check",
            "run",
            "--criteria",
            "SC1",
            "--fresh",
          ]);

          assert.equal(run.output.ok, true);

          const { warnings } = narrow(
            defined(run.value, "value"),
            withFields({ warnings: listOf(text) })
          );

          assert.equal(warnings.length, 2);
        } finally {
          restore();
        }
      } finally {
        r.cleanup();
      }
    });
  });

  test("records mutation, or stops a criterion at its first failing command", async () => {
    const mutating = `node -e "require('fs').writeFileSync('src/file.ts','changed')"`;
    const failing = `node -e "process.exit(7)"`;
    const skipped = `node -e "require('fs').writeFileSync('src/should-not-run','bad')"`;

    const cases = [
      {
        source: planSource.replace('node -e "process.exit(0)"', mutating),
        reason: "mutated",
        exit: 0,
      },
      {
        source: planSource
          .replace('node -e "process.exit(0)"', failing)
          .replace(
            "  - Evidence: check",
            `  - Check: \`${skipped}\`\n  - Evidence: check`
          ),
        reason: "checks-failed",
        exit: 7,
      },
    ] as const;

    for (const { source, reason, exit } of cases) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each case owns a repository
      const r = await checkRepo(source);

      try {
        // oxlint-disable-next-line eslint/no-await-in-loop -- each case owns a repository
        const run = await r.run(["check", "run", "--criteria", "SC1"]);

        assert.equal(run.exit, 0);
        assert.equal(run.output.ok, false);
        assert.equal(run.output.reason, reason);
        // The summary names only non-empty segments.
        assert.match(
          run.output.summary,
          reason === "mutated"
            ? /; mutated SC1(?:;|$)/u
            : /; failed SC1(?:;|$)/u
        );
        assert.doesNotMatch(
          run.output.summary,
          reason === "mutated" ? /failed|dirty/u : /mutated|dirty/u
        );

        const evidence = rowsOf(r, "evidence");

        assert.equal(evidence.length, 1);

        const { data } = defined(evidence[0], "evidence");

        assert.equal(data["exit"], exit);

        if (reason === "mutated") {
          assert.notEqual(data["before"], data["after"]);
        } else {
          assert.equal(
            fs.existsSync(path.join(r.integration, "src/should-not-run")),
            false
          );
        }
      } finally {
        r.cleanup();
      }
    }
  });

  test("runs a command shared by criteria once per tree and records evidence for each", async () => {
    const cases = [
      { target: "ignored", expected: "x", reason: undefined },
      { target: "src/file.ts", expected: "initial\nxx", reason: "mutated" },
    ] as const;

    for (const { target, expected, reason } of cases) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each case owns a repository
      const r = await checkRepo(sharedPlan(target));

      try {
        // oxlint-disable-next-line eslint/no-await-in-loop -- each case owns a repository
        const run = await r.run(["check", "run", "--criteria", "SC1,SC2"]);

        assert.equal(run.exit, 0, JSON.stringify(run));
        assert.equal(run.output.reason, reason);
        assert.equal(
          fs.readFileSync(path.join(r.integration, target), "utf-8"),
          expected
        );
        assert.deepEqual(evidenceCriteria(r), ["SC1", "SC2"]);
      } finally {
        r.cleanup();
      }
    }
  });

  test("recovers an evidence file written before a crash, then records each later check run", async () => {
    const r = await checkRepo();

    try {
      const crash = await r.run(
        ["check", "run", "--criteria", "SC1"],
        (point) => {
          if (point === "check:after-evidence") {
            throw new Error("crash");
          }
        }
      );

      assert.equal(crash.exit, 2, JSON.stringify(crash));
      assert.equal(
        narrow(crash.value, withFields({ message: text })).message,
        "crash",
        JSON.stringify(crash)
      );
      assert.equal(rowsOf(r, "evidence").length, 0, JSON.stringify(crash));
      assert.ok(
        fs
          .readdirSync(path.join(r.session, ".state/evidence"))
          .some((entry) => entry.endsWith(".json")),
        JSON.stringify(crash)
      );

      const recovered = await r.run(["check", "run", "--criteria", "SC1"]);
      const repeated = await r.run(["check", "run", "--criteria", "SC1"]);

      assert.equal(recovered.exit, 0, JSON.stringify(recovered));
      assert.equal(repeated.exit, 0, JSON.stringify(repeated));

      const evidence = rowsOf(r, "evidence");

      assert.equal(evidence.length, 2, JSON.stringify({ recovered, repeated }));
      assert.notEqual(
        defined(evidence[0], "evidence").key,
        defined(evidence[1], "evidence").key
      );
      assert.notEqual(
        defined(evidence[0], "evidence").data["path"],
        defined(evidence[1], "evidence").data["path"]
      );
    } finally {
      r.cleanup();
    }
  });

  test("refuses a detached caller without creating an integration worktree", async () => {
    const r = await checkRepo();

    try {
      // A detached HEAD makes `symbolic-ref --quiet --short HEAD` exit 1 without output.
      r.git.fail((args) => args[0] === "symbolic-ref", { exit: 1 });

      const run = await r.run(["check", "run"]);

      assert.equal(run.exit, 4);
      assert.equal(run.output.reason, "caller-detached");
      assert.equal(fs.existsSync(r.integration), false);
    } finally {
      r.cleanup();
    }
  });

  test("check run --task runs only the selected task criteria without contract", async () => {
    const multiTaskPlan = [
      "# Work",
      "",
      "## Task Map",
      "| ID | Title | Outcome | Prerequisites | Criteria |",
      "| --- | --- | --- | --- | --- |",
      "| T1 | First | First works | none | SC1, SC2 |",
      "| T2 | Second | Second works | none | SC3 |",
      "",
      "## Proposed Changes",
      "### T1 — First",
      "#### [MODIFY] src/file.ts",
      "- Purpose: updates first.",
      "### T2 — Second",
      "#### [NEW] src/other.ts",
      "- Purpose: adds second.",
      "",
      "## Success Criteria",
      "",
      "- [SC1] First works",
      "- [SC2] First manual check",
      "- [SC3] Second works",
      "",
      "<details>",
      "<summary>Verification fields (3)</summary>",
      "",
      "- [SC1]",
      "  - Changes: src/file.ts",
      '  - Check: `node -e "process.exit(0)"`',
      "  - Evidence: check",
      "- [SC2]",
      "  - Changes: src/file.ts",
      '  - Check: `node -e "process.exit(0)"`',
      "  - Evidence: review",
      "  - Review: artifact: src/file.ts; scenario: inspect; pass: ok",
      "- [SC3]",
      "  - Changes: src/other.ts",
      '  - Check: `node -e "process.exit(0)"`',
      "  - Evidence: check",
      "",
      "</details>",
      "",
      "## Agent Details",
      "",
      "<details>",
      "<summary>Worker constraints, automated tests & design traceability</summary>",
      "",
      "### Automated Tests & Seams",
      '- `node -e "process.exit(0)"`',
      "- `node -e \"process.stdout.write('contract')\"`",
      "",
      "</details>",
      "",
    ].join("\n");

    const r = await checkRepo(multiTaskPlan);

    try {
      const run = await r.run(["check", "run", "--task", "T1"]);

      assert.equal(run.exit, 0, JSON.stringify(run));
      assert.equal(run.output.ok, true);

      const recorded = rowsOf(r, "evidence").map((row) =>
        narrow(defined(row.data["criterion"], "criterion"), text)
      );

      assert.deepEqual(recorded, ["SC1"]);
    } finally {
      r.cleanup();
    }
  });

  test("reports zero executed commands when all criteria are review and Automated Tests is None", async () => {
    const reviewOnlyPlan = [
      "# Work",
      "",
      "## Task Map",
      "| ID | Title | Outcome | Prerequisites | Criteria |",
      "| --- | --- | --- | --- | --- |",
      "| T1 | File | Works | none | SC1 |",
      "",
      "## Proposed Changes",
      "### T1 — File",
      "#### [MODIFY] src/file.ts",
      "- Purpose: implements behavior.",
      "",
      "## Success Criteria",
      "",
      "- [SC1] File works",
      "",
      "<details>",
      "<summary>Verification fields (1)</summary>",
      "",
      "- [SC1]",
      "  - Changes: src/file.ts",
      "  - Evidence: review",
      "  - Review: artifact: src/file.ts; scenario: inspect; pass: ok",
      "",
      "</details>",
      "",
      "## Agent Details",
      "",
      "<details>",
      "<summary>Worker constraints, automated tests & design traceability</summary>",
      "",
      "### Automated Tests & Seams",
      "- None: manual review only.",
      "",
      "</details>",
      "",
    ].join("\n");

    const r = await checkRepo(reviewOnlyPlan);

    try {
      const run = await r.run(["check", "run"]);

      assert.equal(run.exit, 0, JSON.stringify(run));
      assert.equal(run.output.ok, true);
      assert.equal(
        narrow(run.value, withFields({ executed: numeric })).executed,
        0
      );
      assert.match(run.output.summary, /\(0 commands\)/u);
    } finally {
      r.cleanup();
    }
  });

  test("deduplicates shared commands within a check run and bypasses dedup with --fresh", async () => {
    const sharedCmd = `node -e "require('fs').appendFileSync('ignored','1')"`;

    const distinctCmd = `node -e "require('fs').appendFileSync('ignored','2')"`;

    const dedupPlan = addCriterion(
      planSource
        .replace("| SC1 |", "| SC1, SC2 |")
        .replace('`node -e "process.exit(0)"`', `\`${sharedCmd}\``),
      {
        id: "SC2",
        title: "Second criterion shares command",
        fields: [
          "Changes: src/file.ts",
          `Check: \`${sharedCmd}\``,
          `Check: \`${distinctCmd}\``,
          "Evidence: check",
        ],
      }
    );

    const r = await checkRepo(dedupPlan);

    try {
      const deduped = await r.run(["check", "run", "--criteria", "SC1,SC2"]);

      assert.equal(deduped.exit, 0, JSON.stringify(deduped));
      assert.equal(deduped.output.ok, true);

      const dedupedVal = narrow(deduped.value, isCheckRun);

      assert.equal(dedupedVal.executed, 2);
      assert.equal(dedupedVal.reused, 0);
      assert.equal(
        fs.readFileSync(path.join(r.integration, "ignored"), "utf-8"),
        "12"
      );

      const sc1Ev = evidenceOf(
        r.session,
        defined(dedupedVal.checks[0], "check").path
      );

      const sc2Ev = evidenceOf(
        r.session,
        defined(dedupedVal.checks[1], "check").path
      );

      const sc1Cmd = defined(sc1Ev.commands[0], "command");

      const sc2First = defined(sc2Ev.commands[0], "command");

      const sc2Second = defined(sc2Ev.commands[1], "command");

      assert.equal(sc1Cmd.mode, "fresh");
      assert.equal(sc2First.mode, "dedup");
      assert.equal(sc2First.execId, sc1Cmd.execId);
      assert.equal(sc2First.cacheHex, sc1Cmd.cacheHex);
      assert.equal(sc2Second.mode, "fresh");

      const fresh = await r.run([
        "check",
        "run",
        "--criteria",
        "SC1,SC2",
        "--fresh",
      ]);

      assert.equal(fresh.exit, 0, JSON.stringify(fresh));
      assert.equal(fresh.output.ok, true);

      const freshVal = narrow(fresh.value, isCheckRun);

      assert.equal(freshVal.executed, 3);
      assert.equal(freshVal.reused, 0);
      assert.equal(
        fs.readFileSync(path.join(r.integration, "ignored"), "utf-8"),
        "12112"
      );

      const freshSc1 = evidenceOf(
        r.session,
        defined(freshVal.checks[0], "check").path
      );

      const freshSc2 = evidenceOf(
        r.session,
        defined(freshVal.checks[1], "check").path
      );

      assert.equal(defined(freshSc1.commands[0], "command").mode, "fresh");
      assert.equal(defined(freshSc2.commands[0], "command").mode, "fresh");
      assert.notEqual(
        defined(freshSc1.commands[0], "command").execId,
        defined(freshSc2.commands[0], "command").execId
      );
    } finally {
      r.cleanup();
    }
  });
});
