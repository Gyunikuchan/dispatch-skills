import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

import { isRecord, parseJson } from "../../skills/dispatch/scripts/lib/json.ts";
import { readDb } from "../../skills/dispatch/scripts/lib/session-db.ts";
import {
  appendRecords,
  currentHashes,
  foldLedger,
} from "../../skills/dispatch/scripts/toolkit/ledger.ts";
import { latest } from "../../skills/dispatch/scripts/toolkit/records.ts";
import { submit } from "../../skills/dispatch/scripts/toolkit/writers.ts";
import {
  defined,
  flag,
  listOf,
  narrow,
  nullable,
  numeric,
  text,
  withFields,
} from "../helpers/guards.ts";
import { DELIVER, planSource, toolkitRepo } from "./helpers/toolkit-repo.ts";

const isPath = withFields({ path: text });

const isStatus = withFields({
  criteria: listOf(text),
  writers: listOf(withFields({ state: text, path: text })),
  integration: withFields({
    undelivered: flag,
    pendingConflict: nullable(withFields({ task: text, paths: listOf(text) })),
    head: nullable(text),
    branch: nullable(text),
    state: text,
    closed: flag,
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
    (record) => record.kind === "integrate" && record.data.phase === "conflict"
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

  for (const [file, body] of Object.entries(files)) {
    fs.writeFileSync(path.resolve(f.session, writerRel, file), body);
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
        withFields({ reason: text })
      );

      assert.equal(resume.reason, "integration-conflict");

      const started = defined(
        foldLedger(f.session).records.findLast(
          (record) =>
            record.kind === "integrate" && record.data.phase === "started"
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
        // Reading status holds no `session` lease, and none remains afterwards.
        assert.deepEqual(
          readDb(f.session, (db) =>
            db.prepare("SELECT name FROM leases WHERE name = 'session'").all()
          ),
          []
        );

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

      await appendRecords(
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

      const editSeq = narrow(edit.value, withFields({ seq: numeric })).seq;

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
          rows.find((row) => row.data.phase === "finished"),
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
            (entry) => isRecord(entry) && text(entry["path"])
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
      withFields({ ok: flag, path: text })
    );

    assert.equal(output.ok, true);

    const value = narrow(
      parseJson(fs.readFileSync(output.path, "utf-8")),
      withFields({ count: numeric })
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
