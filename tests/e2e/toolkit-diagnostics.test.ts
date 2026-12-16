import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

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
import { STRUCTURED_SUMMARY_MAX_BYTES } from "../../skills/dispatch/scripts/toolkit/output.ts";
import {
  defined,
  listOf,
  literal,
  narrow,
  nullable,
  optional,
  text,
  withFields,
} from "../helpers/guards.ts";
import { toolkitRepo } from "./helpers/toolkit-repo.ts";

const outputGuard = withFields({
  summary: text,
  path: optional(nullable(text)),
  reason: optional(text),
});

// NOTE: the delivered-session half (report complete, diagnostics render, run measure) is a unit case in diagnostics-delivered-session.test.ts.
test("diagnostics stay observational across CLI recovery and report render", async () => {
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
            targets: [{ low: { model: "native", effort: "high" } }],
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

      assert.ok(
        Buffer.byteLength(output.summary) <= STRUCTURED_SUMMARY_MAX_BYTES
      );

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

    const data = narrow(
      JSON.parse(
        fs.readFileSync(
          path.join(
            path.dirname(path.resolve(f.session, renderedValue.diagnostics)),
            "diagnostics.json"
          ),
          "utf-8"
        )
      ),
      withFields({
        schemaVersion: literal(2),
        provenance: withFields({ startedAt: withFields({ state: text }) }),
        phases: listOf(withFields({ phase: text })),
      })
    );

    assert.equal(data.schemaVersion, 2);
    assert.ok(data.phases.length > 0);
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
  } finally {
    f.cleanup();
  }
});
