import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { measureRuns, parsePairs } from "../../scripts/measure-runs.ts";
import { parseJson } from "../../skills/dispatch/scripts/lib/json.ts";
import {
  listDocs,
  putDoc,
  readDb,
  writeDb,
} from "../../skills/dispatch/scripts/lib/session-db.ts";
import {
  readManifest,
  recordHost,
} from "../../skills/dispatch/scripts/lib/session.ts";
import {
  defined,
  listOf,
  narrow,
  nullable,
  numeric,
  optional,
  text,
  withFields,
} from "../helpers/guards.ts";
import {
  DELIVER,
  captureIntegrationReview,
  toolkitRepo,
} from "./helpers/toolkit-repo.ts";

const outputGuard = withFields({
  summary: text,
  path: optional(nullable(text)),
  reason: optional(text),
});

test("diagnostics stay observational across CLI recovery and report completion", async () => {
  const f = await toolkitRepo();

  try {
    await f.level("low");

    const skill = path.join(f.session, "private-skill");

    fs.cpSync(f.deps.skillRoot, skill, { recursive: true });

    const configPath = path.join(skill, "config.local.jsonc");

    fs.writeFileSync(
      configPath,
      JSON.stringify({
        diagnostics: true,
        reasoning: {
          codex: {
            nativeSubagentsOnly: true,
            targets: [{ low: { model: "native" } }],
          },
        },
        coding: {
          codex: { low: { model: "native", effort: "low" } },
        },
        utility: {
          codex: { model: "native", effort: "low", "context-limit": 300_000 },
        },
      })
    );

    const {
      OPENCODE_CONFIG: _dropConfig,
      OPENCODE_CONFIG_DIR: _dropConfigDir,
      NODE_OPTIONS: _dropNodeOptions,
      NODE_TEST_CONTEXT: _dropTestContext,
      ...env
    } = process.env;

    const entry = path.join(skill, "scripts/dispatch.ts");

    // The host comes from `session init --host`; the fixture session predates it, so copy the recorded host over.
    const init = spawnSync(
      process.execPath,
      [
        entry,
        "session",
        "init",
        "--objective",
        "Declared host",
        "--session-id",
        "declared-host",
        "--host",
        "codex",
      ],
      { cwd: f.root, env, encoding: "utf-8" }
    );

    assert.equal(init.status, 0, init.stderr + init.stdout);

    const initOutput = narrow(
      parseJson(init.stdout),
      withFields({ path: text })
    );

    const declared = defined(readManifest(initOutput.path).host);

    assert.equal(declared, "codex");

    recordHost(f.session, declared);

    const run = (args: string[], expected = 0) => {
      const child = f.spawned(args, entry, env);

      assert.equal(child.status, expected, child.stderr + child.stdout);

      const lines = child.stdout.trim().split(/\r?\n/u);

      assert.equal(lines.length, 1);

      const output = narrow(parseJson(defined(lines[0])), outputGuard);

      assert.ok(Buffer.byteLength(output.summary) <= 1024);

      const value =
        output.path === undefined || output.path === null || output.path === ""
          ? null
          : parseJson(fs.readFileSync(output.path, "utf-8"));

      return { output, value };
    };

    const doctor = run(["doctor", "run", "--host", "codex"]);

    const doctorValue = narrow(
      defined(doctor.value),
      withFields({ config: withFields({ path: text }) })
    );

    assert.equal(doctorValue.config.path, configPath);

    const question = path.join(f.session, "question.md");

    fs.writeFileSync(question, "Explain the fixture behavior");

    const pending = run(["delegate", "run", question, "--host", "codex"], 4);

    const pendingValue = narrow(
      defined(pending.value),
      withFields({ native: listOf(withFields({ replyPath: text })) })
    );

    assert.equal(pending.output.reason, "native-pending");
    assert.equal(pendingValue.native.length, 1);

    const reply = defined(pendingValue.native[0]).replyPath;

    fs.writeFileSync(reply, "Retained native answer");

    const captures = ".state/diagnostics/";

    assert.ok(
      readDb(f.session, (db) => listDocs(db, "diagnostics", captures)).length >
        0
    );

    // An interrupted optional collection must survive process readback as partial evidence.
    writeDb(f.session, (tx) => {
      putDoc(tx, "diagnostics", `${captures}interrupted.json`, {
        phases: [],
        invocations: [],
        reviews: [],
        capture: { state: "opened", start: 1 },
      });
    });

    const answered = run(["delegate", "run", question, "--host", "codex"]);

    const answeredValue = narrow(
      defined(answered.value),
      withFields({ answers: listOf(withFields({ text })) })
    );

    assert.deepEqual(
      answeredValue.answers.map((answer) => answer.text),
      ["Retained native answer"]
    );
    assert.equal(fs.readFileSync(reply, "utf-8"), "Retained native answer");

    const delegates = path.join(f.session, ".state", "delegates");

    assert.deepEqual(
      fs
        .readdirSync(delegates)
        .filter((digest) =>
          fs.existsSync(path.join(delegates, digest, "claim"))
        ),
      []
    );
    assert.deepEqual(
      readDb(f.session, (db) => db.prepare("SELECT name FROM leases").all()),
      []
    );

    fs.writeFileSync(path.join(f.session, ".state/retro.json"), "[]");

    const rendered = run(["report", "render"]);

    const renderedValue = narrow(
      defined(rendered.value),
      withFields({ path: text, diagnostics: text })
    );

    assert.ok(fs.existsSync(path.resolve(f.session, renderedValue.path)));

    const report = fs.readFileSync(
      path.resolve(f.session, renderedValue.diagnostics),
      "utf-8"
    );

    assert.match(report, /Collection warning: partial[\s\S]*incomplete 1/iu);
    assert.equal(
      fs.existsSync(path.join(f.session, ".state/diagnostics")),
      false
    );
    assert.equal(
      fs.existsSync(path.join(f.session, ".state/build-cache.json")),
      false
    );
    assert.match(report, /completed/iu);
    assert.doesNotMatch(
      report,
      /Explain the fixture behavior|Retained native answer/u
    );

    const writer = run(["worktree", "create", "T1"]);

    const writerValue = narrow(
      defined(writer.value),
      withFields({ path: text })
    );

    fs.writeFileSync(
      path.resolve(f.session, writerValue.path, "src/file.ts"),
      "delivered\n"
    );

    run(["worktree", "land", "T1"]);
    run(["check", "run"]);

    const proof = path.join(f.session, "proof.json");

    fs.writeFileSync(
      proof,
      JSON.stringify({
        kind: "integrate",
        by: "orchestrator",
        data: {
          phase: "verification",
          cycle: 1,
          outcome: "no-op",
          head: f.git(["rev-parse", "HEAD"], f.integration),
          reason: "fixture",
          open: [],
        },
      })
    );

    run(["ledger", "append", proof]);
    captureIntegrationReview(f);
    run(DELIVER);

    const complete = run(["report", "complete"]);

    const completeValue = narrow(
      defined(complete.value),
      withFields({
        path: text,
        diagnostics: text,
        statuses: listOf(withFields({ criterion: text })),
      })
    );

    assert.ok(fs.existsSync(path.resolve(f.session, completeValue.path)));
    assert.ok(
      completeValue.statuses.some((status) => status.criterion === "contract")
    );

    const diagnosticsRender = f.spawned(["diagnostics", "render"], entry, env);

    assert.equal(
      diagnosticsRender.status,
      0,
      diagnosticsRender.stderr + diagnosticsRender.stdout
    );

    const machineReadable = narrow(
      parseJson(
        fs.readFileSync(path.join(f.session, "diagnostics.json"), "utf-8")
      ),
      withFields({ schemaVersion: numeric })
    );

    assert.equal(machineReadable.schemaVersion, 1);

    const pairs = parsePairs({
      pairs: [
        {
          name: "delivered",
          sides: [
            {
              label: "current",
              session: f.session,
              host: "codex",
              reportComplete: path
                .relative(f.session, complete.output.path ?? "")
                .split(path.sep)
                .join("/"),
            },
          ],
        },
      ],
    });

    const comparison = measureRuns(pairs, {
      baseDir: f.root,
      home: f.root,
      env,
      pricing: {
        path: "pricing.json",
        text: fs.readFileSync(
          path.join(skill, "references/pricing.json"),
          "utf-8"
        ),
      },
    });

    assert.deepEqual(
      comparison.pairs[0]?.sides[0]?.efficiency.verification?.criteria,
      [{ id: "SC1", state: "verified" }]
    );
    assert.equal(
      fs.readFileSync(path.join(f.root, "src/file.ts"), "utf-8"),
      "delivered\n"
    );

    run(["worktree", "cleanup"]);
  } finally {
    f.cleanup();
  }
});
