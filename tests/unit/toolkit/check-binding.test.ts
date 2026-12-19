import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, mock, test } from "node:test";

import {
  isRecord,
  parseJson,
} from "../../../skills/dispatch/scripts/lib/json.ts";
import {
  appendRecords,
  foldLedger,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { addCriterion } from "../../e2e/helpers/toolkit-repo.ts";
import {
  defined,
  listOf,
  narrow,
  numeric,
  optional,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { checkRepo, planSource, rowsOf } from "./helpers/check-fixture.ts";
import type { CheckRepo } from "./helpers/check-fixture.ts";

const isCheckRun = withFields({
  executed: numeric,
  reused: numeric,
  checks: listOf(withFields({ command: text, path: text, logPath: text })),
  failed: listOf(text),
  mutated: listOf(text),
  dirty: listOf(text),
});

const isIndex = (
  value: unknown
): value is Record<string, { tree: string; path: string }> =>
  isRecord(value) &&
  Object.values(value).every(
    (item) =>
      isRecord(item) &&
      typeof item["tree"] === "string" &&
      typeof item["path"] === "string"
  );

const isStatuses = listOf(
  withFields({
    criterion: text,
    state: text,
    commands: optional(listOf(text)),
  })
);

/** The two plan commands of `planSource`: the criterion check, then the contract command. */
const PASS = 'node -e "process.exit(0)"';
const CONTRACT = "node -e \"process.stdout.write('contract')\"";

const append = (target: string, token: string) =>
  `node -e "require('fs').appendFileSync('${target}','${token}')"`;

// SC1 and SC2 name one command, so one run executes it once.
const sharedPlan = (target: string) =>
  addCriterion(
    planSource
      .replace("| SC1 |", "| SC1, SC2 |")
      .replace('`node -e "process.exit(0)"`', `\`${append(target, "x")}\``),
    {
      id: "SC2",
      title: "File still works",
      evidence: "check",
    }
  );

const evidenceCommands = (r: Pick<CheckRepo, "session">) =>
  rowsOf(r, "evidence").map((row) =>
    narrow(defined(row.data["command"], "command"), text)
  );

const indexFile = (r: Pick<CheckRepo, "session">) =>
  path.join(r.session, ".state/evidence/index.json");

const readIndex = (r: Pick<CheckRepo, "session">) =>
  narrow(parseJson(fs.readFileSync(indexFile(r), "utf-8")), isIndex);

const evidencePath = (r: CheckRepo, command: string) =>
  narrow(
    defined(
      rowsOf(r, "evidence").findLast((row) => row.data["command"] === command),
      command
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

/** The user's decision to excuse one plan command. */
const waive = async (r: CheckRepo, command: string) =>
  await appendRecords(
    r.session,
    {
      kind: "waiver",
      by: "user",
      quote: "ship it without this check",
      key: `waiver:${command}`,
      data: { command, reason: "known failure" },
    },
    r.deps
  );

const statesOf = async (r: CheckRepo) => {
  const status = await r.run(["status", "show"]);

  assert.equal(status.exit, 0);

  return Object.fromEntries(
    narrow(
      status.value,
      withFields({ criterionStatuses: isStatuses })
    ).criterionStatuses.map((row) => [row.criterion, row] as const)
  );
};

describe("check run on the Git model", () => {
  test("records one tree bound evidence record per plan command, adopts the integration worktree on rerun and reports a dirty tree", async () => {
    const r = await checkRepo();

    try {
      const first = await r.run(["check", "run"]);

      assert.equal(first.exit, 0);
      assert.equal(first.output.ok, true);
      assert.match(first.output.summary, /^2 checks \(2 executed\)/u);
      assert.deepEqual(evidenceCommands(r), [PASS, CONTRACT]);

      const opened = () =>
        foldLedger(r.session).records.filter(
          (row) => row.data.phase === "opened"
        );

      assert.equal(opened().length, 1);

      const firstEvidence = defined(rowsOf(r, "evidence")[0], "evidence").data;

      const head = await r.deps.run(["git", "rev-parse", "HEAD^{tree}"], {
        cwd: r.integration,
      });

      assert.deepEqual(Object.keys(firstEvidence).toSorted(), [
        "after",
        "before",
        "clean",
        "command",
        "exit",
        "path",
        "tree",
      ]);
      assert.equal(firstEvidence["tree"], head.stdout.trim());
      assert.equal(firstEvidence["clean"], true);
      assert.equal(firstEvidence["exit"], 0);

      const rerun = await r.run(["check", "run"]);

      assert.equal(rerun.exit, 0);
      assert.equal(rowsOf(r, "evidence").length, 4);
      assert.equal(opened().length, 1);

      fs.writeFileSync(path.join(r.integration, "ignored"), "ignored");

      const ignored = await r.run(["check", "run"]);

      assert.equal(ignored.output.ok, true);
      assert.equal(rowsOf(r, "evidence").length, 6);
      assert.equal(
        defined(rowsOf(r, "evidence").at(-1), "row").data["clean"],
        true
      );

      fs.writeFileSync(path.join(r.integration, "new.txt"), "new");

      const dirty = await r.run(["check", "run"]);

      assert.equal(dirty.output.reason, "dirty");
      assert.deepEqual(narrow(dirty.value, isCheckRun).dirty, [PASS, CONTRACT]);
      assert.match(dirty.output.summary, /; dirty .*node -e/u);

      for (const row of rowsOf(r, "evidence").slice(-2)) {
        assert.equal(row.data["clean"], false);
        assert.notEqual(row.data["tree"], firstEvidence["tree"]);
      }
    } finally {
      r.cleanup();
    }
  });

  test("a dirty checkout never yields a pass, and the commands pass again on the clean tree", async () => {
    const r = await checkRepo();

    try {
      await r.run(["check", "run"]);
      fs.writeFileSync(path.join(r.integration, "dirty.txt"), "dirty");

      const dirty = await r.run(["check", "run"]);

      assert.equal(dirty.output.reason, "dirty");

      const held = await statesOf(r);

      assert.equal(defined(held["contract"], "contract").state, "missing");
      assert.equal(defined(held["SC1"], "SC1").state, "missing");
      assert.deepEqual(readIndex(r), {});

      fs.rmSync(path.join(r.integration, "dirty.txt"));

      const clean = await r.run(["check", "run"]);

      assert.equal(clean.output.ok, true);

      const after = await statesOf(r);

      assert.equal(defined(after["contract"], "contract").state, "verified");
      assert.equal(defined(after["SC1"], "SC1").state, "verified");
    } finally {
      r.cleanup();
    }
  });

  describe("evidence index", () => {
    test("lists the tree and path of each command's latest passing run, and refreshes it on each run", async () => {
      const r = await checkRepo();

      try {
        await r.run(["check", "run"]);

        const before = readIndex(r);

        assert.deepEqual(
          Object.keys(before).toSorted(),
          [CONTRACT, PASS].toSorted()
        );
        assert.equal(
          defined(before[PASS], "entry").path,
          evidencePath(r, PASS)
        );
        assert.equal(
          defined(before[CONTRACT], "entry").path,
          evidencePath(r, CONTRACT)
        );

        await r.run(["check", "run"]);

        const after = readIndex(r);

        assert.notEqual(
          defined(after[PASS], "entry").path,
          defined(before[PASS], "entry").path
        );
        assert.equal(defined(after[PASS], "entry").path, evidencePath(r, PASS));
        assert.equal(
          defined(after[PASS], "entry").tree,
          defined(before[PASS], "entry").tree
        );
      } finally {
        r.cleanup();
      }
    });

    test("leaves a command out when its latest run failed", async () => {
      const r = await checkRepo(
        planSource.replace(
          'node -e "process.exit(0)"',
          'node -e "process.exit(7)"'
        )
      );

      try {
        const run = await r.run(["check", "run"]);

        assert.equal(run.output.ok, false);
        assert.deepEqual(Object.keys(readIndex(r)), [CONTRACT]);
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
          const run = await r.run(["check", "run"]);

          assert.equal(run.exit, 0);
          assert.equal(run.output.ok, true);
          assert.equal(rowsOf(r, "evidence").length, 4);

          const { warnings } = narrow(
            defined(run.value, "value"),
            withFields({ warnings: listOf(text) })
          );

          // One failed write per command: the index is refreshed after each record.
          assert.ok(warnings.length >= 1);
          assert.match(run.output.summary, /; \d+ warning/u);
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
          const run = await r.run(["check", "run"]);

          assert.equal(run.output.ok, true);

          const { warnings } = narrow(
            defined(run.value, "value"),
            withFields({ warnings: listOf(text) })
          );

          assert.ok(
            warnings.some((warning) =>
              warning.startsWith("stale evidence index")
            )
          );
        } finally {
          restore();
        }
      } finally {
        r.cleanup();
      }
    });
  });

  test("keeps going after a failing command and records every command with its own exit", async () => {
    const failing = 'node -e "process.exit(7)"';

    const r = await checkRepo(planSource.replace(PASS, failing));

    try {
      const run = await r.run(["check", "run"]);

      assert.equal(run.exit, 0);
      assert.equal(run.output.ok, false);
      assert.equal(run.output.reason, "checks-failed");
      assert.match(
        run.output.summary,
        /; failed node -e "process\.exit\(7\)"$/u
      );
      assert.deepEqual(narrow(run.value, isCheckRun).failed, [failing]);
      assert.deepEqual(evidenceCommands(r), [failing, CONTRACT]);
      assert.deepEqual(
        rowsOf(r, "evidence").map((row) => row.data["exit"]),
        [7, 0]
      );
      assert.deepEqual(
        r.shells.map((shell) => shell.command),
        [failing, CONTRACT]
      );
    } finally {
      r.cleanup();
    }
  });

  test("records a command that changes the tree as mutated, which proves no pass", async () => {
    const mutating = `node -e "require('fs').writeFileSync('src/file.ts','changed')"`;

    const r = await checkRepo(planSource.replace(PASS, mutating));

    try {
      const run = await r.run(["check", "run"]);

      assert.equal(run.output.ok, false);
      assert.equal(run.output.reason, "mutated");
      assert.deepEqual(narrow(run.value, isCheckRun).mutated, [mutating]);

      const { data } = defined(rowsOf(r, "evidence")[0], "evidence");

      assert.equal(data["exit"], 0);
      assert.notEqual(data["before"], data["after"]);
      assert.equal(Object.hasOwn(readIndex(r), mutating), false);
    } finally {
      r.cleanup();
    }
  });

  test("runs a command that several criteria name once per run", async () => {
    const r = await checkRepo(sharedPlan("ignored"));

    try {
      const run = await r.run(["check", "run"]);

      assert.equal(run.exit, 0, JSON.stringify(run));
      assert.equal(
        fs.readFileSync(path.join(r.integration, "ignored"), "utf-8"),
        "x"
      );
      assert.equal(rowsOf(r, "evidence").length, 2);

      const held = await statesOf(r);

      assert.equal(defined(held["SC1"], "SC1").state, "verified");
      assert.equal(defined(held["SC2"], "SC2").state, "verified");
    } finally {
      r.cleanup();
    }
  });

  test("recovers an evidence file written before a crash, then records each later check run", async () => {
    const r = await checkRepo();

    try {
      const crash = await r.run(["check", "run"], (point) => {
        if (point === "check:after-evidence") {
          throw new Error("crash");
        }
      });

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

      const recovered = await r.run(["check", "run"]);
      const repeated = await r.run(["check", "run"]);

      assert.equal(recovered.exit, 0, JSON.stringify(recovered));
      assert.equal(repeated.exit, 0, JSON.stringify(repeated));

      const evidence = rowsOf(r, "evidence");

      assert.equal(evidence.length, 4, JSON.stringify({ recovered, repeated }));
      assert.equal(new Set(evidence.map((row) => row.key)).size, 4);
      assert.equal(new Set(evidence.map((row) => row.data["path"])).size, 4);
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

  test("runs nothing and opens no integration worktree when the plan lists no command", async () => {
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
      "- [SC1] File works (REQ-1 · review)",
      "  - Review: artifact: src/file.ts; scenario: inspect; pass: ok",
      "",
      "## Agent Details",
      "",
      "<details>",
      "<summary>Worker constraints, automated tests & design traceability</summary>",
      "",
      "### Checks & Seams",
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
      assert.equal(narrow(run.value, isCheckRun).executed, 0);
      assert.match(run.output.summary, /^0 checks \(0 executed\)/u);
      assert.equal(rowsOf(r, "evidence").length, 0);
      assert.equal(fs.existsSync(r.integration), false);
    } finally {
      r.cleanup();
    }
  });

  describe("a user waiver of one failing command", () => {
    test("completes the rows, and the next failing command that no waiver names holds them", async () => {
      const failing = 'node -e "process.exit(7)"';

      const r = await checkRepo(planSource.replace(PASS, failing));

      try {
        const run = await r.run(["check", "run"]);

        assert.equal(run.output.reason, "checks-failed");

        const held = await statesOf(r);

        assert.equal(defined(held["SC1"], "SC1").state, "missing");
        assert.deepEqual(defined(held["SC1"], "SC1").commands, [failing]);

        await waive(r, failing);

        const waived = await statesOf(r);

        assert.equal(defined(waived["SC1"], "SC1").state, "waived");
        assert.equal(defined(waived["contract"], "contract").state, "waived");

        // The contract command now fails too: only the waived command stays excused.
        r.script(CONTRACT, () => ({ exit: 2 }));

        const second = await r.run(["check", "run"]);

        assert.deepEqual(narrow(second.value, isCheckRun).failed, [
          failing,
          CONTRACT,
        ]);

        const blocked = await statesOf(r);

        assert.equal(defined(blocked["SC1"], "SC1").state, "missing");
        assert.deepEqual(defined(blocked["SC1"], "SC1").commands, [CONTRACT]);
        assert.equal(defined(blocked["contract"], "contract").state, "missing");
        assert.deepEqual(defined(blocked["contract"], "contract").commands, [
          CONTRACT,
        ]);
      } finally {
        r.cleanup();
      }
    });
  });
});
