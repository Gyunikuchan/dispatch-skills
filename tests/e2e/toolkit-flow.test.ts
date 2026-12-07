import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

import { isRecord } from "../../skills/dispatch/scripts/lib/config.ts";
import { parseJson } from "../../skills/dispatch/scripts/lib/integrity.ts";
import { initSession } from "../../skills/dispatch/scripts/lib/session.ts";
import { main } from "../../skills/dispatch/scripts/toolkit/cli.ts";
import { parsePlan } from "../../skills/dispatch/scripts/toolkit/domain/plan.ts";
import {
  appendRecord,
  currentHashes,
  foldLedger,
  latest,
} from "../../skills/dispatch/scripts/toolkit/ledger.ts";
import { redGaps } from "../../skills/dispatch/scripts/toolkit/red.ts";
import { submit } from "../../skills/dispatch/scripts/toolkit/writers.ts";
import {
  arrayOf,
  defined,
  isBoolean,
  isNumber,
  isString,
  narrow,
  nullable,
  objectWith,
} from "./helpers/json.ts";
import { DELIVER, planSource, toolkitRepo } from "./helpers/toolkit-repo.ts";

const isPath = objectWith({ path: isString });

const isStatus = objectWith({
  criteria: arrayOf(isString),
  writers: arrayOf(objectWith({ state: isString, path: isString })),
  integration: objectWith({
    undelivered: isBoolean,
    pendingConflict: nullable(
      objectWith({ task: isString, paths: arrayOf(isString) })
    ),
    head: nullable(isString),
    branch: nullable(isString),
    state: isString,
    closed: isBoolean,
  }),
});

type Repo = Awaited<ReturnType<typeof toolkitRepo>>;

const twoFilePlan = planSource
  .replace(
    "#### [MODIFY] src/file.ts\n- Purpose: implements behavior.\n",
    "#### [MODIFY] src/file.ts\n- Purpose: implements behavior.\n\n#### [MODIFY] src/other.ts\n- Purpose: implements behavior.\n"
  )
  .replace(
    "  - Changes: src/file.ts\n",
    "  - Changes: src/file.ts, src/other.ts\n"
  );

const conflictRecords = (session: string) =>
  foldLedger(session).records.filter(
    (record) =>
      record.kind === "integrate" && record.data["phase"] === "conflict"
  );

// Runs only the submit step of `worktree land`, so the T1 candidate stays unintegrated.
const submitOnly = async (f: Repo) =>
  await f.run(["worktree", "land", "T1"], undefined, true, undefined, {
    handler: submit,
  });

// Submits the T1 writer with `files` (a path-to-text map) and leaves the candidate unintegrated.
const submitT1 = async (f: Repo, files: Record<string, string>) => {
  const created = await f.run(["worktree", "create", "T1"]);
  const { path: writerRel } = narrow(created.value, isPath);

  for (const [file, text] of Object.entries(files)) {
    fs.writeFileSync(path.resolve(f.session, writerRel, file), text);
  }

  const submitted = await submitOnly(f);

  assert.equal(submitted.exit, 0, JSON.stringify(submitted.output));
};

// NOTE: destructuring keeps member access off the awaited run result, which lint forbids.
const exitOf = async (f: Repo, args: string[]) => {
  const { exit } = await f.run(args);

  return exit;
};

const reasonOf = async (f: Repo, args: string[]) => {
  const { output } = await f.run(args);

  return output.reason;
};

const valueOf = async (f: Repo, args: string[]) => {
  const { value } = await f.run(args);

  return value;
};

describe("toolkit status sections", () => {
  test("reports the pending conflict and missing writer worktree", async () => {
    const f = await toolkitRepo();

    try {
      await f.level();

      const made = await f.run(["worktree", "create", "T1"]);

      const { path: writerRel } = narrow(made.value, isPath);

      const writer = path.resolve(f.session, writerRel);

      fs.rmSync(writer, { recursive: true, force: true });

      const missing = await f.run(["status", "show"]);

      assert.equal(
        defined(narrow(missing.value, isStatus).writers[0], "writer").state,
        "missing-worktree"
      );

      const recreated = await f.run(["worktree", "create", "T1"]);

      assert.equal(recreated.exit, 0);

      fs.writeFileSync(path.join(writer, "src/file.ts"), "writer\n");

      const submitted = await submitOnly(f);

      assert.equal(submitted.exit, 0);

      fs.writeFileSync(
        path.join(f.integration, "src/file.ts"),
        "integration\n"
      );

      const committed = await f.run([
        "worktree",
        "commit",
        "--reason",
        "conflict",
      ]);

      assert.equal(committed.exit, 0);

      const picked = await f.run(["worktree", "land", "T1"]);

      assert.equal(picked.output.reason, "conflict");

      const status = await f.run(["status", "show"]);

      assert.equal(status.exit, 0);

      const conflict = defined(
        narrow(status.value, isStatus).integration.pendingConflict,
        "pending conflict"
      );

      assert.equal(conflict.task, "T1");
      assert.deepEqual(conflict.paths, ["src/file.ts"]);
    } finally {
      f.cleanup();
    }
  });

  test("an abort and relaunch that conflicts on the same paths appends a new conflict record", async () => {
    const f = await toolkitRepo();

    try {
      await f.level();
      await submitT1(f, { "src/file.ts": "first\n" });

      fs.writeFileSync(
        path.join(f.integration, "src/file.ts"),
        "integration\n"
      );

      assert.equal(
        await exitOf(f, ["worktree", "commit", "--reason", "conflict"]),
        0
      );
      assert.equal(await reasonOf(f, ["worktree", "land", "T1"]), "conflict");
      assert.equal(
        await exitOf(f, ["worktree", "abort", "T1", "--reason", "reject"]),
        0
      );

      // The relaunched writer starts from the integration HEAD, so a later integration commit makes its candidate conflict again.
      await submitT1(f, { "src/file.ts": "second\n" });

      fs.writeFileSync(
        path.join(f.integration, "src/file.ts"),
        "integration again\n"
      );

      assert.equal(
        await exitOf(f, ["worktree", "commit", "--reason", "conflict again"]),
        0
      );
      assert.equal(await reasonOf(f, ["worktree", "land", "T1"]), "conflict");

      const status = await f.run(["status", "show"]);

      const conflict = defined(
        narrow(status.value, isStatus).integration.pendingConflict,
        "pending conflict"
      );

      assert.deepEqual(conflict.paths, ["src/file.ts"]);

      const resume = narrow(
        await valueOf(f, ["status", "show", "--resume"]),
        objectWith({ reason: isString })
      );

      assert.equal(resume.reason, "integration-conflict");

      const started = defined(
        foldLedger(f.session).records.findLast(
          (record) =>
            record.kind === "integrate" && record.data["phase"] === "started"
        ),
        "started record"
      );

      assert.ok(
        defined(conflictRecords(f.session).at(-1), "conflict record").seq >
          started.seq
      );
    } finally {
      f.cleanup();
    }
  });

  test("rerunning land after resolving one of two conflicting paths records the rest without key-conflict", async () => {
    const f = await toolkitRepo(twoFilePlan, { "src/other.ts": "initial\n" });

    try {
      await f.level();
      await submitT1(f, {
        "src/file.ts": "writer\n",
        "src/other.ts": "writer\n",
      });

      fs.writeFileSync(
        path.join(f.integration, "src/file.ts"),
        "integration\n"
      );
      fs.writeFileSync(
        path.join(f.integration, "src/other.ts"),
        "integration\n"
      );

      assert.equal(
        await exitOf(f, ["worktree", "commit", "--reason", "conflict"]),
        0
      );
      assert.equal(await reasonOf(f, ["worktree", "land", "T1"]), "conflict");
      assert.deepEqual(
        defined(conflictRecords(f.session).at(-1), "conflict record").data[
          "paths"
        ],
        ["src/file.ts", "src/other.ts"]
      );

      fs.writeFileSync(path.join(f.integration, "src/file.ts"), "resolved\n");
      f.git(["add", "src/file.ts"], f.integration);

      const rerun = await f.run(["worktree", "land", "T1"]);

      assert.equal(rerun.output.reason, "conflict");
      assert.deepEqual(
        defined(conflictRecords(f.session).at(-1), "conflict record").data[
          "paths"
        ],
        ["src/other.ts"]
      );
    } finally {
      f.cleanup();
    }
  });

  test("tracks writer integration evidence dirtiness missing directory and closure without locking", async () => {
    const f = await toolkitRepo();

    try {
      const status = async () => {
        const result = await f.run(["status", "show"]);

        assert.equal(result.exit, 0);
        assert.equal(fs.existsSync(path.join(f.session, ".state/lock")), false);

        return narrow(result.value, isStatus);
      };

      await f.level();

      const created = await f.run(["worktree", "create", "T1"]);

      assert.equal(created.exit, 0);

      let s = await status();

      assert.equal(defined(s.writers[0], "writer").state, "no-progress");
      assert.deepEqual(s.criteria, ["SC1", "contract"]);

      const writer = path.resolve(
        f.session,
        defined(s.writers[0], "writer").path
      );

      fs.writeFileSync(path.join(writer, "src/file.ts"), "changed\n");

      const ready = await status();

      assert.equal(
        defined(ready.writers[0], "writer").state,
        "ready-to-submit"
      );

      const submitted = await submitOnly(f);

      assert.equal(submitted.exit, 0);

      const candidate = await status();

      assert.equal(
        defined(candidate.writers[0], "writer").state,
        "candidate-unintegrated"
      );

      const landed = await f.run(["worktree", "land", "T1"]);

      assert.equal(landed.exit, 0, JSON.stringify(landed.output));

      s = await status();

      assert.equal(defined(s.writers[0], "writer").state, "integrated");
      assert.equal(s.integration.undelivered, true);
      assert.equal(s.integration.pendingConflict, null);
      assert.equal(
        s.integration.head,
        f.git(["rev-parse", "HEAD"], f.integration)
      );
      assert.equal(s.integration.branch, "dispatch/test/integration");

      const checked = await f.run(["check", "run"]);

      assert.equal(checked.exit, 0);

      const afterCheck = await status();

      assert.deepEqual(afterCheck.criteria, []);

      const tracked = path.join(f.integration, "src/file.ts");
      const original = fs.readFileSync(tracked);

      const extra = path.join(f.integration, "extra");

      fs.writeFileSync(extra, "extra");
      fs.writeFileSync(tracked, "dirty");

      const dirty = await status();

      assert.deepEqual(dirty.criteria, ["SC1", "contract"]);

      fs.writeFileSync(tracked, original);
      fs.rmSync(extra);

      const clean = await status();

      assert.deepEqual(clean.criteria, []);

      fs.writeFileSync(tracked, "fix\n");

      const repaired = await f.run([
        "worktree",
        "commit",
        "--reason",
        "repair",
      ]);

      assert.equal(repaired.exit, 0);

      const needsCheck = await status();

      assert.deepEqual(needsCheck.criteria, ["SC1", "contract"]);

      const rechecked = await f.run(["check", "run"]);

      assert.equal(rechecked.exit, 0);

      const delivered = await f.run(DELIVER);

      assert.equal(delivered.exit, 0);

      const afterDeliver = await status();

      assert.equal(afterDeliver.integration.undelivered, false);

      fs.rmSync(f.integration, { recursive: true, force: true });

      s = await status();

      assert.equal(s.integration.state, "missing");
      assert.deepEqual(s.criteria, ["SC1", "contract"]);

      const finalCheck = await f.run(["check", "run"]);

      assert.equal(finalCheck.exit, 0);

      const finalStatus = await status();

      assert.deepEqual(finalStatus.criteria, []);

      const closed = await f.run(["worktree", "close", "--reason", "done"]);

      assert.equal(closed.exit, 0);

      const afterClose = await status();

      assert.equal(afterClose.integration.closed, true);
    } finally {
      f.cleanup();
    }
  });
});

describe("toolkit session flow", () => {
  test("writer briefs address ignored canonical files outside task worktrees", async () => {
    const f = await toolkitRepo();

    try {
      const directory = path.join(f.session, "canonical inputs");

      fs.mkdirSync(directory, { recursive: true });
      fs.appendFileSync(
        path.join(f.root, ".git/info/exclude"),
        `\n/${path.basename(f.session)}/\n`
      );

      const originals = {
        spec: fs.readFileSync(path.join(f.root, "work.spec.md"), "utf-8"),
        plan: planSource,
        design: "# Strategy\n",
      };

      const bound: Record<string, string> = Object.fromEntries(
        Object.entries(originals).map(([kind, source]) => {
          const file = path.join(directory, `work.${kind}.md`);

          fs.writeFileSync(file, source);

          return [kind, path.relative(f.root, file).split(path.sep).join("/")];
        })
      );

      assert.equal(
        f.git(["check-ignore", "--", ...Object.values(bound)]).split(/\r?\n/u)
          .length,
        3
      );

      await appendRecord(
        f.session,
        {
          kind: "bind",
          key: "session-artifacts",
          by: "orchestrator",
          data: bound,
        },
        f.deps
      );

      await f.level("low");

      const made = await f.run(["worktree", "create", "T1"]);

      assert.equal(made.exit, 0);

      const { path: worktreeRel } = narrow(made.value, isPath);

      const worktree = path.resolve(f.session, worktreeRel);

      const rendered = await f.run(["brief", "render", "T1"]);

      assert.equal(rendered.exit, 0);

      const { path: briefRel } = narrow(rendered.value, isPath);

      const brief = fs.readFileSync(briefRel, "utf-8");

      const hashes = currentHashes(
        f.root,
        latest(foldLedger(f.session), "bind")
      );

      const kinds = [
        ["spec", "Read the governing spec whole"],
        ["plan", "Governing plan"],
        ["design", "Governing design"],
      ] as const;

      for (const [kind, label] of kinds) {
        const address = new RegExp(`${label}: \`(?<target>[^\`]+)\``, "u").exec(
          brief
        )?.groups?.["target"];

        assert.ok(address !== undefined, `${kind} read address`);

        const boundPath = defined(bound[kind], `${kind} bound path`);

        assert.equal(fs.existsSync(path.resolve(worktree, boundPath)), false);
        assert.equal(
          fs.readFileSync(
            path.resolve(worktree, defined(address, "address")),
            "utf-8"
          ),
          originals[kind]
        );
        assert.ok(brief.includes(defined(hashes[kind], `${kind} hash`)));
      }
    } finally {
      f.cleanup();
    }
  });

  test("refuses intent changes and orders brief snapshots with concurrent ledger edits", async () => {
    const f = await toolkitRepo();

    try {
      await f.approve();

      const created = await f.run(["worktree", "create", "T1"]);

      assert.equal(created.exit, 0);

      const before = currentHashes(
        f.root,
        latest(foldLedger(f.session), "bind")
      );

      fs.writeFileSync(
        path.join(f.root, "work.plan.md"),
        // NOTE: the writer brief carries a plan slice, so the clarification sits in the task scope, not the plan summary.
        planSource.replace(
          "implements behavior.",
          "implements behavior. Clarified."
        )
      );

      const after = currentHashes(
        f.root,
        latest(foldLedger(f.session), "bind")
      );

      await f.edit({
        artifact: "plan",
        before: before.plan,
        after: after.plan,
        class: "non-intent",
        affects: ["T1"],
        diffRef: "diff",
        rationale: "clarify",
      });

      const file = path.join(f.session, "edit.json");

      fs.writeFileSync(
        file,
        JSON.stringify({
          kind: "edit",
          key: "clarify",
          by: "orchestrator",
          data: {
            artifact: "plan",
            before: after.plan,
            after: after.plan,
            class: "non-intent",
            affects: ["T1"],
            diffRef: "diff",
            rationale: "record unchanged task scope",
          },
        })
      );

      const [brief, edit] = await Promise.all([
        f.concurrent(["brief", "render", "T1"]),
        f.concurrent(["ledger", "append", file]),
      ]);

      assert.equal(edit.exit, 0, JSON.stringify(edit));
      assert.equal(brief.exit, 0, JSON.stringify(brief));

      const briefPath = narrow(brief.value, isPath).path;

      assert.equal(briefPath, path.join(f.session, ".state/briefs/T1-1.md"));

      const rendered = fs.readFileSync(briefPath, "utf-8");

      assert.match(rendered, /Clarified/u);
      assert.ok(rendered.includes(defined(after.plan, "after plan")));

      const editSeq = narrow(edit.value, objectWith({ seq: isNumber })).seq;

      const recorded = defined(
        foldLedger(f.session).records.find((record) => record.seq === editSeq),
        "edit record"
      );

      assert.equal(recorded.key, "clarify");
      assert.equal(recorded.data["before"], after.plan);
      assert.equal(recorded.data["after"], after.plan);

      // A submitted candidate makes land skip its submit step, so the integrate step meets the intent gate.
      fs.writeFileSync(
        path.resolve(
          f.session,
          narrow(created.value, isPath).path,
          "src/file.ts"
        ),
        "writer\n"
      );

      const submitted = await submitOnly(f);

      assert.equal(submitted.exit, 0, JSON.stringify(submitted.output));

      const bound = currentHashes(
        f.root,
        latest(foldLedger(f.session), "bind")
      );

      fs.appendFileSync(
        path.join(f.root, "work.plan.md"),
        "\nIntent changed.\n"
      );

      const changed = currentHashes(
        f.root,
        latest(foldLedger(f.session), "bind")
      );

      await f.edit({
        artifact: "plan",
        before: bound.plan,
        after: changed.plan,
        class: "intent",
        affects: ["T1"],
        diffRef: "diff",
        rationale: "intent",
      });

      const briefBlocked = await f.concurrent(["brief", "render", "T1"]);

      assert.equal(briefBlocked.exit, 4);
      assert.equal(briefBlocked.output.reason, "intent-change");

      const landBlocked = await f.concurrent(["worktree", "land", "T1"]);

      assert.equal(landBlocked.exit, 4);
      assert.equal(landBlocked.output.reason, "intent-change");
    } finally {
      f.cleanup();
    }
  });

  test("lets submit complete while a spawned verification command runs unlocked", async () => {
    const command = `node -e "const fs=require('fs');fs.writeFileSync('ignored/started','');const deadline=Date.now()+15000;const timer=setInterval(()=>{if(fs.existsSync('ignored/release'))clearInterval(timer);else if(Date.now()>=deadline)process.exit(1)},20)"`;

    const f = await toolkitRepo(
      planSource.replace('node -e "process.exit(0)"', command)
    );

    try {
      await f.level();

      const created = await f.run(["worktree", "create", "T1"]);

      assert.equal(created.exit, 0);

      const { path: writerRel } = narrow(created.value, isPath);

      fs.writeFileSync(
        path.resolve(f.session, writerRel, "src/file.ts"),
        "writer\n"
      );

      const signal = path.join(f.integration, "ignored");

      fs.mkdirSync(signal);

      const started = path.join(signal, "started");

      const watcher = fs.watch(signal, { signal: AbortSignal.timeout(15_000) });

      const ready = (async () => {
        await once(watcher, "change");

        assert.ok(
          fs.existsSync(started),
          "verification command signaled readiness"
        );
      })();

      const verify = f.concurrent(["check", "run"]);

      try {
        await ready;

        // In process: a spawned land would wait on its check step behind the unreleased verification command.
        const submitted = await submitOnly(f);

        assert.equal(submitted.exit, 0, JSON.stringify(submitted.output));
      } finally {
        watcher.close();

        fs.writeFileSync(path.join(signal, "release"), "");

        const checked = await verify;

        assert.equal(checked.output.ok, true, JSON.stringify(checked.output));
      }

      const rows = foldLedger(f.session).records;

      const seqs = rows.map((row) => row.seq);

      assert.equal(new Set(seqs).size, seqs.length);
      assert.deepEqual(
        seqs,
        [...seqs].toSorted((a, b) => a - b)
      );
      assert.ok(
        defined(
          rows.find((row) => row.data["phase"] === "finished"),
          "finished record"
        ).seq <
          defined(
            rows.find((row) => row.kind === "evidence"),
            "evidence record"
          ).seq
      );
    } finally {
      f.cleanup();
    }
  });

  test("one caller commit composes medium writer and exact tree verification", async () => {
    const f = await toolkitRepo();

    try {
      await f.level("medium");
      await f.approve();

      const created = await f.run(["worktree", "create", "T1"]);

      assert.equal(created.exit, 0);

      const briefed = await f.run(["brief", "render", "T1"]);

      assert.equal(briefed.exit, 0);

      const rerun = await f.run(["brief", "render", "T1"]);

      const brief = narrow(rerun.value, isPath);

      assert.ok(fs.existsSync(brief.path));

      const statusOutput = await f.run(["status", "show"]);

      const [writerRel] = narrow(
        parseJson(
          fs.readFileSync(
            defined(statusOutput.output.path, "status path"),
            "utf-8"
          )
        ),
        (candidate): candidate is { writers: { path: string }[] } =>
          isRecord(candidate) &&
          Array.isArray(candidate["writers"]) &&
          candidate["writers"].every(
            (entry) => isRecord(entry) && isString(entry["path"])
          )
      ).writers;

      const writer = defined(writerRel, "writer").path;

      fs.writeFileSync(
        path.resolve(f.session, writer, "src/file.ts"),
        "delivered\n"
      );

      const landed = await f.run(["worktree", "land", "T1"]);

      assert.equal(landed.output.ok, true, JSON.stringify(landed.output));

      const checked = await f.run(["check", "run"]);

      assert.equal(checked.output.ok, true);

      fs.writeFileSync(path.join(f.integration, "src/file.ts"), "fixed\n");

      const fixed = await f.run(["worktree", "commit", "--reason", "fix"]);

      assert.equal(fixed.exit, 0);

      const rechecked = await f.run(["check", "run"]);

      assert.equal(rechecked.exit, 0);

      const status = await f.run(["status", "show"]);

      assert.deepEqual(narrow(status.value, isStatus).criteria, []);

      const callerHead = f.git(["rev-parse", "HEAD"]);

      const delivered = await f.run(DELIVER);

      assert.equal(delivered.exit, 0);
      assert.equal(f.git(["rev-parse", "HEAD^"]), callerHead);
      assert.equal(
        f.git(["rev-parse", "HEAD^{tree}"]),
        f.git(["rev-parse", "HEAD^{tree}"], f.integration)
      );
      assert.equal(
        fs.readFileSync(path.join(f.root, "src/file.ts"), "utf-8"),
        "fixed\n"
      );
      assert.equal(f.git(["diff", "--cached", "--name-only"]), "");
    } finally {
      f.cleanup();
    }
  });
});

const capturePlanSource = [
  "# Capture RED output",
  "",
  "## Task Map",
  "| ID | Title | Outcome | Prerequisites | Criteria |",
  "| --- | --- | --- | --- | --- |",
  "| T1 | Capture | Preserve subprocess evidence | none | SC1 |",
  "",
  "## Proposed Changes",
  "### T1 — Capture",
  "#### [MODIFY] src/file.ts",
  "- Purpose: Holds the implementation under test.",
  "#### [NEW] `tests/with space.test.ts`",
  "- Purpose: Gives the capture command a path that needs shell quoting.",
  "",
  "## Success Criteria",
  "- [SC1] Captured output is retained",
  "  - Satisfies: REQ-1",
  "  - Changes: src/file.ts, `tests/with space.test.ts`",
  "  - Tests: `tests/with space.test.ts`",
  '  - Check: `node -e "process.exit(0)"`',
  "  - RED: `node -e \"process.stdout.write('raw stdout'); process.stderr.write('raw stderr'); process.exit(7)\" {files}`",
  "  - Evidence: red",
  "",
  "## Verification Plan",
  "Seams: tests/e2e/toolkit-flow.test.ts",
  "### Automated Tests",
  "- `node -e \"process.stdout.write('contract')\"`",
  "",
].join("\n");

const commandFrom = (brief: string) => {
  const marker = "## RED capture commands\n";

  const start = brief.indexOf(marker);

  assert.notEqual(start, -1, "brief includes a RED capture section");

  const section = defined(
    brief.slice(start + marker.length).split("\n## ", 1)[0],
    "RED section"
  );

  const match = /`(?<command>node [^`]+)`/u.exec(section);

  assert.ok(
    match?.groups?.["command"] !== undefined,
    "brief includes a runnable node command"
  );

  return defined(match?.groups?.["command"], "capture command");
};

const commandData = (command: string) => {
  const match = /(?<payload>[A-Za-z0-9_-]+)$/u.exec(command);

  assert.ok(
    match?.groups?.["payload"] !== undefined,
    "capture command ends with one base64url payload"
  );

  const payload = defined(match?.groups?.["payload"], "payload");

  return {
    data: narrow(
      parseJson(Buffer.from(payload, "base64url").toString("utf-8")),
      objectWith({
        command: isString,
        cwd: isString,
        logDir: isString,
        criterion: isString,
      })
    ),
  };
};

test("captured RED command preserves raw output and status and its report clears redGaps", async () => {
  const f = await toolkitRepo(capturePlanSource, {
    "tests/with space.test.ts": 'export const caseName = "capture";\n',
  });

  try {
    await f.level("low");

    await appendRecord(
      f.session,
      {
        kind: "writer",
        by: "orchestrator",
        key: "writer:T1:1",
        data: {
          phase: "launched",
          task: "T1",
          path: ".state/worktrees/T1-1",
          base: {
            commit: "a".repeat(40),
            taskSection: `sha256:${"b".repeat(64)}`,
            seq: 1,
          },
        },
      },
      f.deps
    );

    const worktree = path.join(f.session, ".state", "worktrees", "T1-1");

    fs.mkdirSync(path.join(worktree, "tests"), { recursive: true });
    fs.writeFileSync(
      path.join(worktree, "tests", "with space.test.ts"),
      'export const caseName = "capture";\n'
    );

    const rendered = await f.run(["brief", "render", "T1"]);

    assert.equal(rendered.exit, 0);

    const { path: briefRel } = narrow(rendered.value, isPath);

    const brief = fs.readFileSync(briefRel, "utf-8");

    const command = commandFrom(brief);

    const { data } = commandData(command);

    const quotedPath =
      process.platform === "win32"
        ? '"tests/with space.test.ts"'
        : "'tests/with space.test.ts'";

    assert.ok(
      data.command.endsWith(quotedPath),
      "test path is quoted for the shell used by spawnSync"
    );
    assert.equal(data.cwd, worktree);
    assert.equal(
      data.logDir,
      path.join(f.session, ".state", "briefs", "T1-1.red")
    );
    assert.equal(data.criterion, "SC1");
    assert.ok(command.includes("capture.cjs"));
    assert.doesNotMatch(command, /[$%]/u);

    const captured = spawnSync(command, {
      cwd: f.root,
      shell: true,
      encoding: "buffer",
      windowsHide: true,
    });

    assert.ifError(captured.error);
    assert.equal(
      captured.status,
      7,
      defined(captured.stderr).toString("utf-8")
    );
    assert.deepEqual(captured.stdout, Buffer.from("raw stdout"));
    assert.deepEqual(captured.stderr, Buffer.from("raw stderr"));

    const { logDir } = data;

    assert.deepEqual(
      fs.readFileSync(path.join(logDir, "SC1.stdout")),
      Buffer.from("raw stdout")
    );
    assert.deepEqual(
      fs.readFileSync(path.join(logDir, "SC1.stderr")),
      Buffer.from("raw stderr")
    );
    assert.equal(
      narrow(
        parseJson(fs.readFileSync(path.join(logDir, "SC1.exit"), "utf-8")),
        objectWith({ status: isNumber })
      ).status,
      7
    );

    const outer = /^(?<wrapper>node .*) [A-Za-z0-9_-]+$/u.exec(command);

    assert.ok(
      outer?.groups?.["wrapper"] !== undefined,
      "generated wrapper has a reusable bootstrap and encoded input"
    );

    const wrapper = defined(outer?.groups?.["wrapper"], "wrapper");

    const at = 1024 * 1024;

    const above = 1024 * 1024 + 1;

    const boundaries = [
      { name: "stdout at", stdout: at, stderr: 0 },
      { name: "both above", stdout: above, stderr: above },
    ];

    const boundaryFailures: string[] = [];

    for (const boundary of boundaries) {
      const childCommand = `node -e "const fs=require('node:fs');fs.writeSync(1,Buffer.alloc(${boundary.stdout},165));fs.writeSync(2,Buffer.alloc(${boundary.stderr},90));process.exit(7)"`;

      const input = Buffer.from(
        JSON.stringify({
          command: childCommand,
          cwd: data.cwd,
          logDir: data.logDir,
          criterion: data.criterion,
        }),
        "utf-8"
      ).toString("base64url");

      const invoked = spawnSync(`${wrapper} ${input}`, {
        cwd: f.root,
        shell: true,
        encoding: "buffer",
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
      });

      const expectedStdout = Buffer.alloc(boundary.stdout, 165);

      const expectedStderr = Buffer.alloc(boundary.stderr, 90);

      if (invoked.error !== undefined) {
        boundaryFailures.push(
          `${boundary.name}: wrapper error ${invoked.error.message}`
        );
      }

      if (invoked.status !== 7) {
        boundaryFailures.push(
          `${boundary.name}: wrapper status ${invoked.status}, expected 7`
        );
      }

      if (!defined(invoked.stdout, "invoked stdout").equals(expectedStdout)) {
        boundaryFailures.push(`${boundary.name}: replayed stdout bytes differ`);
      }

      if (!defined(invoked.stderr, "invoked stderr").equals(expectedStderr)) {
        boundaryFailures.push(`${boundary.name}: replayed stderr bytes differ`);
      }

      if (
        !fs.readFileSync(path.join(logDir, "SC1.stdout")).equals(expectedStdout)
      ) {
        boundaryFailures.push(`${boundary.name}: captured stdout bytes differ`);
      }

      if (
        !fs.readFileSync(path.join(logDir, "SC1.stderr")).equals(expectedStderr)
      ) {
        boundaryFailures.push(`${boundary.name}: captured stderr bytes differ`);
      }

      const exit = narrow(
        parseJson(fs.readFileSync(path.join(logDir, "SC1.exit"), "utf-8")),
        objectWith({
          status: nullable(isNumber),
          signal: nullable(isString),
          error: nullable(isString),
        })
      );

      if (exit.status !== 7 || exit.signal !== null || exit.error !== null) {
        boundaryFailures.push(
          `${boundary.name}: exit metadata ${JSON.stringify(exit)}`
        );
      }
    }

    assert.deepEqual(boundaryFailures, [], boundaryFailures.join("\n"));

    const reportPath = path.join(
      f.session,
      ".state",
      "briefs",
      "T1-1.report.md"
    );

    assert.ok(brief.includes(reportPath));

    fs.writeFileSync(
      reportPath,
      [
        "## Observed RED failures",
        `SC1 | tests/with space.test.ts | ${path.join(logDir, "SC1.stdout")} | ${path.join(logDir, "SC1.stderr")} | ${path.join(logDir, "SC1.exit")}`,
        "",
      ].join("\n")
    );

    const parsed = parsePlan(capturePlanSource);

    assert.ok(parsed.ok, JSON.stringify(parsed));

    if (parsed.ok) {
      assert.deepEqual(
        redGaps({
          plan: parsed.plan,
          task: "T1",
          changed: [],
          report: fs.readFileSync(reportPath, "utf-8"),
        }),
        []
      );
    }
  } finally {
    f.cleanup();
  }
});

test("RED capture from a shell-unsafe session path writes logs without substitution", async () => {
  const f = await toolkitRepo(capturePlanSource);

  try {
    await f.level("low");

    await appendRecord(
      f.session,
      {
        kind: "writer",
        by: "orchestrator",
        key: "writer:T1:1",
        data: {
          phase: "launched",
          task: "T1",
          path: ".state/worktrees/T1-1",
          base: {
            commit: "a".repeat(40),
            taskSection: `sha256:${"b".repeat(64)}`,
            seq: 1,
          },
        },
      },
      f.deps
    );

    const unsafeParent = path.join(
      f.root,
      process.platform === "win32"
        ? "unsafe'-$`%!"
        : "unsafe'-$`%-$(touch substitution-side-effect)"
    );

    const session = path.join(unsafeParent, path.basename(f.session));

    fs.mkdirSync(unsafeParent, { recursive: true });
    fs.cpSync(f.session, session, { recursive: true });

    const manifestPath = path.join(session, "manifest.json");

    const manifestRaw = parseJson(fs.readFileSync(manifestPath, "utf-8"));

    if (!isRecord(manifestRaw)) {
      assert.fail("manifest must be an object");
    }

    const manifestUpdated = {
      ...manifestRaw,
      folderName: path.basename(session),
    };

    fs.writeFileSync(manifestPath, JSON.stringify(manifestUpdated));
    fs.mkdirSync(path.join(session, ".state/worktrees/T1-1"), {
      recursive: true,
    });

    const lines: string[] = [];

    const exit = await main(
      ["brief", "render", "T1", "--session", session, "--host", "opencode"],
      {
        ...f.deps,
        stdout: (line) => {
          lines.push(line);
        },
      }
    );

    assert.equal(exit, 0, lines.join("\n"));

    const output = narrow(
      parseJson(defined(lines[0], "cli line")),
      objectWith({ path: isString })
    );

    const result = narrow(
      parseJson(fs.readFileSync(output.path, "utf-8")),
      objectWith({ path: isString })
    );

    const command = commandFrom(fs.readFileSync(result.path, "utf-8"));

    assert.match(command, /^node -e /u);

    const { data } = commandData(command);

    const captured = spawnSync(command, {
      cwd: f.root,
      shell: true,
      encoding: "utf-8",
      windowsHide: true,
    });

    assert.equal(captured.status, 7, defined(captured.stderr));
    assert.equal(
      fs.readFileSync(path.join(data.logDir, "SC1.stdout"), "utf-8"),
      "raw stdout"
    );
    assert.equal(
      fs.readFileSync(path.join(data.logDir, "SC1.stderr"), "utf-8"),
      "raw stderr"
    );
    assert.equal(
      narrow(
        parseJson(fs.readFileSync(path.join(data.logDir, "SC1.exit"), "utf-8")),
        objectWith({ status: isNumber })
      ).status,
      7
    );
    assert.equal(
      fs.existsSync(path.join(f.root, "substitution-side-effect")),
      false
    );
  } finally {
    f.cleanup();
  }
});

test("CLI appends UTF-8 records from piped stdin", async () => {
  const f = await toolkitRepo();

  try {
    const records = [
      {
        kind: "note",
        by: "orchestrator",
        key: "stdin-one",
        data: { text: "“quoted”" },
      },
      {
        kind: "note",
        by: "orchestrator",
        key: "stdin-two",
        data: { text: "second" },
      },
    ];

    const result = spawnSync(
      process.execPath,
      [
        path.resolve("skills/dispatch/scripts/dispatch.ts"),
        "ledger",
        "append",
        "-",
        "--session",
        f.session,
      ],
      {
        input: JSON.stringify(records),
        encoding: "utf-8",
        cwd: f.root,
        windowsHide: true,
      }
    );

    assert.equal(result.status, 0, defined(result.stderr));

    const output = narrow(
      parseJson(defined(result.stdout, "stdout")),
      objectWith({ ok: isBoolean, path: isString })
    );

    assert.equal(output.ok, true);

    const value = narrow(
      parseJson(fs.readFileSync(output.path, "utf-8")),
      objectWith({ count: isNumber })
    );

    assert.equal(value.count, 2);

    const stored = foldLedger(f.session).records.filter(
      (row) => row.key === "stdin-one" || row.key === "stdin-two"
    );

    assert.deepEqual(
      stored.map((row) => row.data),
      records.map((row) => row.data)
    );
  } finally {
    f.cleanup();
  }
});

test("standalone verification summary renders through the CLI without a bound plan", async () => {
  const f = await toolkitRepo();

  try {
    const located: unknown = initSession({
      repositoryRoot: f.root,
      sessionId: "standalone",
      sessionTitle: "standalone",
      now: new Date("2026-10-23T00:02:00Z"),
    });

    assert.ok(isRecord(located) && isString(located["path"]));

    const session = located["path"];

    const put = (relative: string, body: string) => {
      fs.mkdirSync(path.dirname(path.join(session, relative)), {
        recursive: true,
      });
      fs.writeFileSync(path.join(session, relative), body);
    };

    put("verification/1/report.txt", "# Report\n");
    put("verification/1/login.png", "png");
    put(
      "verification/1/claims.json",
      JSON.stringify({
        rows: [
          {
            id: "A1",
            req: "REQ-1",
            claim: "login reaches dashboard",
            grade: "observed",
            action: "submitted the form",
            observed: "dashboard shown",
            evidence: ["verification/1/login.png"],
          },
        ],
      })
    );
    await appendRecord(
      session,
      {
        kind: "integrate",
        by: "orchestrator",
        data: {
          phase: "verification",
          cycle: 1,
          outcome: "proved",
          head: "a".repeat(40),
          reason: "named revision",
          open: [],
          report: "verification/1/report.txt",
          claims: ["verification/1/claims.json"],
          target: "other",
        },
      },
      f.deps
    );

    const result = spawnSync(
      process.execPath,
      [
        path.resolve("skills/dispatch/scripts/toolkit/cli.ts"),
        "report",
        "render",
        "--session",
        session,
      ],
      { encoding: "utf-8", windowsHide: true }
    );

    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);

    const summary = fs.readFileSync(
      path.join(session, "verification-summary.md"),
      "utf-8"
    );

    assert.ok(summary.startsWith("# Verification summary\n"), summary);
    assert.ok(
      summary.includes(
        "| A1 | REQ-1 | login reaches dashboard | observed | submitted the form → dashboard shown | 1 | ![login.png](verification/1/login.png) |  |"
      ),
      summary
    );
    assert.ok(
      summary.includes(
        "- **Report:** [verification/1/report.txt](verification/1/report.txt)"
      ),
      summary
    );
    assert.ok(fs.existsSync(path.join(session, "verification/1/login.png")));
  } finally {
    f.cleanup();
  }
});

test("verification append through the CLI stores the owed not proved rows from the assignment", async () => {
  const f = await toolkitRepo();

  try {
    const located: unknown = initSession({
      repositoryRoot: f.root,
      sessionId: "owed",
      sessionTitle: "owed",
      now: new Date("2026-10-23T00:03:00Z"),
    });

    assert.ok(isRecord(located) && isString(located["path"]));

    const session = located["path"];

    const put = (relative: string, body: string) => {
      fs.mkdirSync(path.dirname(path.join(session, relative)), {
        recursive: true,
      });
      fs.writeFileSync(path.join(session, relative), body);
    };

    put("verification/1/report.txt", "# Report\n");
    put(
      "verification/1/assignment.json",
      JSON.stringify({
        claims: [
          { id: "A1", req: "REQ-1", claim: "one" },
          { id: "A2", req: "REQ-2", claim: "two" },
        ],
        uncovered: [{ req: "REQ-3", reason: "needs a browser" }],
      })
    );
    put(
      "verification/1/claims.json",
      JSON.stringify({
        rows: [
          {
            id: "A1",
            req: "REQ-1",
            claim: "one",
            grade: "inspected",
            source: ["README.md:1"],
          },
        ],
      })
    );

    const record = {
      kind: "integrate",
      by: "orchestrator",
      data: {
        phase: "verification",
        cycle: 1,
        outcome: "partial",
        head: "a".repeat(40),
        reason: "named revision",
        open: [],
        report: "verification/1/report.txt",
        claims: ["verification/1/claims.json"],
        target: "other",
      },
    };

    const result = spawnSync(
      process.execPath,
      [
        path.resolve("skills/dispatch/scripts/toolkit/cli.ts"),
        "ledger",
        "append",
        "-",
        "--session",
        session,
      ],
      {
        input: JSON.stringify(record),
        encoding: "utf-8",
        windowsHide: true,
      }
    );

    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);

    const output = narrow(
      parseJson(result.stdout.trim()),
      objectWith({ ok: isBoolean, summary: isString })
    );

    assert.equal(output.ok, true);
    assert.ok(
      output.summary.includes(
        "assembled not proved rows A2, A3; stored in the record"
      ),
      output.summary
    );

    const stored = foldLedger(session).records.findLast(
      (row) => row.kind === "integrate"
    );

    assert.deepEqual(
      Array.isArray(stored?.data["rows"]) &&
        stored.data["rows"].map((row) => isRecord(row) && row["id"]),
      ["A1", "A2", "A3"]
    );
    assert.equal(
      fs.existsSync(path.join(session, "verification/1/corrections.json")),
      false
    );
  } finally {
    f.cleanup();
  }
});
