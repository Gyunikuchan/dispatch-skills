import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { mock, test } from "node:test";

import { generateSkillHashes } from "../../../skills/dispatch/scripts/lib/integrity.ts";
import {
  writeDb,
  writeManifestBody,
} from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { getSqlite } from "../../../skills/dispatch/scripts/lib/sqlite.ts";
import type { ProbeDeps } from "../../../skills/dispatch/scripts/platforms/probe.ts";
import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import {
  doctorFault,
  doctorReport,
  doctorReportWithProbe,
} from "../../../skills/dispatch/scripts/toolkit/doctor.ts";
import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { STRUCTURED_SUMMARY_MAX_BYTES } from "../../../skills/dispatch/scripts/toolkit/output.ts";
import {
  anything,
  defined,
  dictionaryOf,
  flag,
  listOf,
  narrow,
  nullable,
  numeric,
  optional,
  readJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { leaseNames, sessionFixture } from "./helpers/session.ts";

const statusCheck = withFields({ status: text, error: optional(text) });

const doctorRunCheck = withFields({
  ok: flag,
  level: optional(text),
  reason: optional(text),
  integrity: optional(statusCheck),
  ledger: optional(statusCheck),
  codingByLevel: optional(
    dictionaryOf(dictionaryOf(withFields({ launchAs: text })))
  ),
  reasoning: optional(
    dictionaryOf(
      withFields({ levels: listOf(text), targets: numeric, sandbox: flag })
    )
  ),
  explorers: optional(anything),
  writers: optional(anything),
  writersByLevel: optional(anything),
  readDelegates: optional(anything),
  sandboxRemoved: optional(listOf(text)),
  writeConcurrency: optional(numeric),
  config: withFields({
    path: optional(text),
    problems: listOf(text),
    warnings: optional(listOf(text)),
  }),
  coding: optional(
    dictionaryOf(
      withFields({
        models: listOf(text),
        effort: nullable(text),
        launchAs: text,
      })
    )
  ),
  utility: optional(
    dictionaryOf(
      withFields({
        models: listOf(text),
        effort: nullable(text),
        contextLimit: numeric,
        launchAs: text,
      })
    )
  ),
});

const readDoctorOutput = (filePath: string | null | undefined) => {
  assert.ok((filePath ?? "") !== "", "doctor output path");

  return readJson(defined(filePath), doctorRunCheck);
};

test("doctor report resolves writers and level and reports integrity and config failures", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const skill = path.join(f.root, "skill");
    fs.mkdirSync(skill);
    fs.writeFileSync(path.join(skill, "SKILL.md"), "test");
    fs.writeFileSync(
      path.join(skill, "skill-hashes.json"),
      JSON.stringify(generateSkillHashes(skill))
    );
    const config = path.join(skill, "config.jsonc");
    fs.writeFileSync(
      config,
      JSON.stringify({
        reasoning: {
          codex: { targets: [{ low: { model: "reader" } }] },
        },
        utility: {
          codex: { model: "reader", "context-limit": 300_000 },
        },
        coding: {
          codex: {
            low: { model: ["first", "second"], effort: "low" },
            high: { model: "large", effort: "max" },
          },
          claude: { high: { model: "other" } },
        },
      })
    );

    const run = async (args: string[] = []) => {
      f.lines.length = 0;
      assert.equal(
        await main(
          ["doctor", "run", "--session", f.session, "--host", "codex", ...args],
          {
            ...f.deps,
            skillRoot: skill,
          }
        ),
        0
      );

      return readDoctorOutput(f.output().path);
    };

    let report = await run();
    assert.equal(report.ok, true);
    assert.equal(report.level, "medium");
    assert.equal(report.config.path, config);
    assert.deepEqual(report.coding, {
      codex: {
        models: ["first", "second"],
        effort: "low",
        launchAs: "launch: model first, effort low, else second",
      },
    });
    await appendRecords(
      f.session,
      {
        kind: "level",
        by: "orchestrator",
        key: "level",
        data: { level: "high" },
      },
      f.deps
    );
    report = await run();
    assert.equal(report.level, "high");
    assert.deepEqual(report.coding?.["codex"], {
      models: ["large"],
      effort: "max",
      launchAs: "launch: model large, effort max",
    });
    const runResult = await run(["--level", "low"]);

    assert.equal(runResult.level, "low");
    fs.writeFileSync(path.join(skill, "SKILL.md"), "drift");
    report = await run();
    assert.equal(report.reason, "integrity-drift");
    assert.equal(f.output().ok, false);
    fs.writeFileSync(
      path.join(skill, "skill-hashes.json"),
      JSON.stringify(generateSkillHashes(skill))
    );
    fs.writeFileSync(config, '{"unknown":true}');
    report = await run();
    assert.equal(report.reason, "config-invalid");
    assert.ok(report.config.problems.length > 0);
    fs.writeFileSync(config, "{");
    report = await run();
    assert.equal(report.reason, "config-invalid");
    assert.equal(report.config.path, config);
    assert.deepEqual(leaseNames(f.session), []);
  } finally {
    f.cleanup();
  }
});

test("doctor utility entry resolves contextLimit, reports missing host entry, and removes writer fallback", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const skill = path.join(f.root, "skill");
    fs.mkdirSync(skill);
    fs.writeFileSync(path.join(skill, "SKILL.md"), "test");
    fs.writeFileSync(
      path.join(skill, "skill-hashes.json"),
      JSON.stringify(generateSkillHashes(skill))
    );
    const config = path.join(skill, "config.jsonc");
    fs.writeFileSync(
      config,
      JSON.stringify({
        reasoning: {
          codex: { targets: [{ low: { model: "reader" } }] },
        },
        coding: {
          codex: { low: { model: "writer-low", effort: "low" } },
        },
        utility: {
          codex: {
            model: "fast-explorer",
            effort: "low",
            "context-limit": 300_000,
          },
        },
      })
    );

    const run = async (args: string[] = []) => {
      f.lines.length = 0;
      assert.equal(
        await main(
          ["doctor", "run", "--session", f.session, "--host", "codex", ...args],
          {
            ...f.deps,
            skillRoot: skill,
          }
        ),
        0
      );

      return readDoctorOutput(f.output().path);
    };

    // Resolves contextLimit and removes explorers field
    const report = await run();
    assert.equal(report.ok, true);
    assert.equal(report.explorers, undefined);
    assert.deepEqual(report.utility?.["codex"], {
      models: ["fast-explorer"],
      effort: "low",
      contextLimit: 300_000,
      launchAs: "launch: model fast-explorer, effort low",
    });

    // Missing host entry: config has utility for claude only, but host is codex
    fs.writeFileSync(
      config,
      JSON.stringify({
        reasoning: {
          codex: { targets: [{ low: { model: "reader" } }] },
        },
        utility: {
          claude: {
            model: "cheap",
            effort: "medium",
            "context-limit": 150_000,
          },
        },
      })
    );
    const missingHost = await run();
    assert.equal(missingHost.ok, false);
    assert.equal(missingHost.reason, "config-invalid");
    assert.ok(
      missingHost.config.problems.some((p: string) =>
        p.includes("utility.codex")
      )
    );

    // No utility table at all
    fs.writeFileSync(
      config,
      JSON.stringify({
        reasoning: {
          codex: { targets: [{ low: { model: "reader" } }] },
        },
      })
    );
    const absentTable = await run();
    assert.equal(absentTable.ok, false);
    assert.equal(absentTable.reason, "config-invalid");
    assert.ok(
      absentTable.config.problems.some((p: string) =>
        p.includes("utility.codex")
      )
    );

    // No coding fallback: coding present for codex, but no utility
    fs.writeFileSync(
      config,
      JSON.stringify({
        reasoning: {
          codex: { targets: [{ low: { model: "reader" } }] },
        },
        coding: {
          codex: { low: { model: "writer-low", effort: "low" } },
        },
      })
    );
    const writerFallback = await run();
    assert.equal(writerFallback.utility?.["codex"], undefined);
    assert.ok(
      writerFallback.config.problems.some((p: string) =>
        p.includes("utility.codex")
      )
    );
  } finally {
    f.cleanup();
  }
});

test("doctor resolves the utility entry per canonical platform", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const skill = path.join(f.root, "skill");
    fs.mkdirSync(skill);
    fs.writeFileSync(path.join(skill, "SKILL.md"), "test");
    fs.writeFileSync(
      path.join(skill, "skill-hashes.json"),
      JSON.stringify(generateSkillHashes(skill))
    );
    const config = path.join(skill, "config.jsonc");
    fs.writeFileSync(
      config,
      JSON.stringify({
        reasoning: {
          codex: { targets: [{ low: { model: "reader" } }] },
        },
        utility: {
          "claude-code": {
            model: "cheap",
            effort: "medium",
            "context-limit": 150_000,
          },
          "openai-codex": {
            model: ["mid-a", "mid-b"],
            effort: "low",
            "context-limit": 300_000,
          },
          agy: { model: "agy-high", "context-limit": 300_000 },
          opencode: {
            model: "anthropic/claude-haiku",
            effort: "low",
            "context-limit": 200_000,
          },
        },
        coding: {
          claude: { low: { model: "writer-low", effort: "low" } },
          "openai-codex": {
            medium: { model: ["mid-a", "mid-b"], effort: "low" },
            max: { model: "huge", effort: "max" },
          },
          agy: { high: { model: "agy-high" } },
          opencode: { max: { model: "openai/gpt-5", effort: "high" } },
        },
      })
    );

    const run = async (args: string[] = []) => {
      f.lines.length = 0;
      assert.equal(
        await main(
          ["doctor", "run", "--session", f.session, "--host", "codex", ...args],
          {
            ...f.deps,
            skillRoot: skill,
          }
        ),
        0,
        JSON.stringify(f.lines)
      );

      return readDoctorOutput(f.output().path);
    };

    const expected = {
      claude: {
        models: ["cheap"],
        effort: "medium",
        contextLimit: 150_000,
        launchAs: "launch: model cheap, effort medium",
      },
      codex: {
        models: ["mid-a", "mid-b"],
        effort: "low",
        contextLimit: 300_000,
        launchAs: "launch: model mid-a, effort low, else mid-b",
      },
      agy: {
        models: ["agy-high"],
        effort: null,
        contextLimit: 300_000,
        launchAs: "launch: model agy-high, no effort set",
      },
      opencode: {
        models: ["anthropic/claude-haiku"],
        effort: "low",
        contextLimit: 200_000,
        launchAs: "launch: model anthropic/claude-haiku, effort low",
      },
    };

    for (const level of ["low", "medium", "max"]) {
      // NOTE: without a declared host the report lists every configured platform; a declared host scopes `coding` and `utility` to itself.
      const unscoped = doctorReport({
        session: f.session,
        skillRoot: skill,
        level,
      });

      assert.deepEqual(unscoped.utility, expected, level);
      assert.equal(Object.hasOwn(unscoped.utility, "copilot"), false);

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const scoped = await run(["--level", level]);
      assert.deepEqual(scoped.utility, { codex: expected.codex }, level);
      assert.deepEqual(Object.keys(scoped.coding ?? {}), ["codex"], level);
    }

    const max = await run(["--level", "max"]);
    assert.equal(max.explorers, undefined);
    assert.deepEqual(
      doctorReport({ session: f.session, skillRoot: skill, level: "max" })
        .coding,
      {
        claude: {
          models: ["writer-low"],
          effort: "low",
          launchAs: "launch: model writer-low, effort low",
        },
        codex: {
          models: ["huge"],
          effort: "max",
          launchAs: "launch: model huge, effort max",
        },
        agy: {
          models: ["agy-high"],
          effort: null,
          launchAs: "launch: model agy-high, no effort set",
        },
        opencode: {
          models: ["openai/gpt-5"],
          effort: "high",
          launchAs: "launch: model openai/gpt-5, effort high",
        },
      }
    );
    assert.deepEqual(Object.keys(max.coding ?? {}), ["codex"]);
    fs.writeFileSync(config, '{"unknown":true}');
    const invalid = await run();
    assert.equal(invalid.reason, "config-invalid");
    assert.deepEqual(invalid.utility, {});
  } finally {
    f.cleanup();
  }
});

const entry = (name: string) => ({
  low: { model: `${name}-model-with-a-long-identifier`, effort: "low" },
});

test("doctor reports the session host and keeps it inside the capped summary", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const skill = path.join(f.root, "skill");
    fs.mkdirSync(skill);

    const platforms = ["claude", "agy", "copilot", "opencode", "codex"];
    fs.writeFileSync(
      path.join(skill, "config.jsonc"),
      JSON.stringify({
        reasoning: {
          codex: { targets: [{ low: { model: "reader" } }] },
        },
        coding: Object.fromEntries(
          platforms.map((name) => [name, entry(name)])
        ),
        utility: Object.fromEntries(
          platforms.map((name) => [
            name,
            {
              model: `${name}-explorer-with-a-long-identifier`,
              effort: "low",
              "context-limit": 300_000,
            },
          ])
        ),
      })
    );

    const run = async (host: string) => {
      f.lines.length = 0;
      assert.equal(
        await main(["doctor", "run", "--session", f.session, "--host", host], {
          ...f.deps,
          skillRoot: skill,
        }),
        0
      );
      const out = f.output();

      return {
        out,
        // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
        value: JSON.parse(fs.readFileSync(defined(out.path), "utf-8")),
      };
    };

    const manifest = { ...readManifest(f.session), host: "copilot" };

    writeDb(f.session, (tx) => {
      writeManifestBody(tx, manifest);
    });
    const declared = await run("copilot");
    // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
    assert.deepEqual(declared.value.host, {
      platform: "copilot",
      source: "declared",
    });
    assert.ok(Buffer.byteLength(JSON.stringify(declared.value)) > 1024);
    assert.ok(
      Buffer.byteLength(declared.out.summary) <= STRUCTURED_SUMMARY_MAX_BYTES
    );
    assert.ok(
      declared.out.summary.includes(
        '"host":{"platform":"copilot","source":"declared"}'
      )
    );
  } finally {
    f.cleanup();
  }
});

test("doctor lists sandbox removals only for dropped delegates excluding the host platform", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const skill = path.join(f.root, "skill");
    fs.mkdirSync(skill);
    const targets = [{ low: { model: "reader" } }];
    fs.writeFileSync(path.join(skill, "SKILL.md"), "test");
    fs.writeFileSync(
      path.join(skill, "skill-hashes.json"),
      JSON.stringify(generateSkillHashes(skill))
    );
    fs.writeFileSync(
      path.join(skill, "config.jsonc"),
      JSON.stringify({
        reasoning: {
          opencode: { targets },
          claude: { targets },
          codex: { sandbox: false, targets },
          copilot: { targets },
        },
        coding: { agy: { low: { model: "writer" } } },
        utility: {
          agy: { model: "sub", "context-limit": 300_000 },
        },
      })
    );

    const run = async (
      sandboxSupported: Record<string, boolean> | undefined,
      liveness: Record<string, boolean>
    ) => {
      f.lines.length = 0;
      await main(["doctor", "run", "--session", f.session, "--host", "agy"], {
        ...f.deps,
        skillRoot: skill,
        liveness,
        ...(sandboxSupported && { sandboxSupported }),
      });

      return readDoctorOutput(f.output().path);
    };

    const live = { opencode: true, claude: true, codex: true, copilot: true };

    const unsupported = {
      opencode: false,
      claude: false,
      codex: false,
      copilot: true,
    };

    const report = await run(unsupported, live);
    assert.deepEqual(report.sandboxRemoved, ["opencode", "claude"]);
    assert.equal(report.ok, true);
    assert.equal(report.reason, undefined);
    const runResult2 = await run(unsupported, { ...live, opencode: false });

    assert.deepEqual(runResult2.sandboxRemoved, ["claude"]);
    const runResult3 = await run(undefined, live);

    assert.deepEqual(runResult3.sandboxRemoved, []);

    const hostUnsupported = await run(
      {
        opencode: false,
        claude: false,
        codex: false,
        agy: false,
        copilot: true,
      },
      { ...live, agy: true }
    );

    assert.ok(
      hostUnsupported.sandboxRemoved?.includes("agy") !== true,
      `host leaves sandboxRemoved: ${JSON.stringify(hostUnsupported.sandboxRemoved)}`
    );
    assert.ok(
      hostUnsupported.sandboxRemoved?.includes("claude") === true,
      `non-host stays: ${JSON.stringify(hostUnsupported.sandboxRemoved)}`
    );
  } finally {
    f.cleanup();
  }
});

test("doctor reports configured writeConcurrency defaulting to 5 when omitted or invalid", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const skill = path.join(f.root, "skill");
    fs.mkdirSync(skill);
    fs.writeFileSync(path.join(skill, "SKILL.md"), "test");
    fs.writeFileSync(
      path.join(skill, "skill-hashes.json"),
      JSON.stringify(generateSkillHashes(skill))
    );
    const config = path.join(skill, "config.jsonc");
    fs.writeFileSync(
      config,
      JSON.stringify({
        reasoning: {
          codex: { targets: [{ low: { model: "reader" } }] },
        },
        coding: { codex: { low: { model: "writer" } } },
        utility: {
          codex: { model: "reader", "context-limit": 300_000 },
        },
        "write-concurrency": 3,
      })
    );

    const run = async () => {
      f.lines.length = 0;
      assert.equal(
        await main(
          ["doctor", "run", "--session", f.session, "--host", "codex"],
          { ...f.deps, skillRoot: skill }
        ),
        0
      );

      return readDoctorOutput(f.output().path);
    };

    const configured = await run();
    assert.equal(configured.writeConcurrency, 3);

    fs.writeFileSync(
      config,
      JSON.stringify({
        reasoning: {
          codex: { targets: [{ low: { model: "reader" } }] },
        },
        coding: { codex: { low: { model: "writer" } } },
        utility: {
          codex: { model: "reader", "context-limit": 300_000 },
        },
      })
    );
    const omitted = await run();
    assert.equal(omitted.writeConcurrency, 5);

    fs.writeFileSync(config, '{"unknown":true}');
    const invalid = await run();
    assert.equal(invalid.writeConcurrency, 5);
  } finally {
    f.cleanup();
  }
});

test("doctor pricing override problems are warnings that never fail the report", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const skill = path.join(f.root, "skill");
    fs.mkdirSync(skill);
    fs.writeFileSync(path.join(skill, "SKILL.md"), "test");
    fs.writeFileSync(
      path.join(skill, "skill-hashes.json"),
      JSON.stringify(generateSkillHashes(skill))
    );

    const base = {
      reasoning: { codex: { targets: [{ low: { model: "reader" } }] } },
      coding: { codex: { low: { model: "writer" } } },
      utility: {
        codex: { model: "reader", "context-limit": 300_000 },
      },
    };

    const run = async (config: string) => {
      fs.writeFileSync(path.join(skill, "config.jsonc"), config);
      f.lines.length = 0;
      assert.equal(
        await main(
          ["doctor", "run", "--session", f.session, "--host", "codex"],
          { ...f.deps, skillRoot: skill }
        ),
        0
      );

      return readDoctorOutput(f.output().path);
    };

    let report = await run(JSON.stringify(base));
    assert.deepEqual(
      [report.ok, report.config.problems, report.config.warnings],
      [true, [], []]
    );
    report = await run(
      JSON.stringify({
        ...base,
        pricing: {
          "house-model": { rates: { input: 1, output: 1 } },
          bad: { rates: { output: 1 } },
          worse: 5,
          legacy: { rates: { input: 1, output: 1 }, reasoning: "output" },
          badPeriod: {
            rates: { input: 1, output: 1 },
            periods: [{ from: "2026-13-01", rates: { input: 2, output: 2 } }],
          },
        },
      })
    );
    assert.equal(report.ok, true);
    assert.equal(report.reason, undefined);
    assert.deepEqual(report.config.problems, []);
    assert.deepEqual(report.config.warnings, [
      "pricing.bad: rates.input missing",
      "pricing.worse: not an object",
      "pricing.legacy: unknown key reasoning",
      "pricing.badPeriod: periods[0].from must be a valid YYYY-MM-DD date",
    ]);
    report = await run(JSON.stringify({ ...base, pricing: "cheap" }));
    assert.deepEqual(
      [report.ok, report.config.warnings],
      [true, ["pricing: not an object"]]
    );
    report = await run('{"unknown":true,"pricing":{"bad":1}}');
    assert.equal(report.reason, "config-invalid");
    assert.deepEqual(
      report.config.warnings,
      ["pricing.bad: not an object"],
      "warnings do not depend on other config problems"
    );
    report = await run("{");
    assert.deepEqual(
      [report.reason, report.config.warnings],
      ["config-invalid", []],
      "a config that fails to load has no warnings"
    );
  } finally {
    f.cleanup();
  }
});

test("doctor requires an alias-normalized coding entry for the host", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const skill = path.join(f.root, "skill");
    fs.mkdirSync(skill);
    fs.writeFileSync(path.join(skill, "SKILL.md"), "test");
    fs.writeFileSync(
      path.join(skill, "skill-hashes.json"),
      JSON.stringify(generateSkillHashes(skill))
    );
    const config = path.join(skill, "config.jsonc");

    const run = async (host: string) => {
      f.lines.length = 0;
      assert.equal(
        await main(["doctor", "run", "--session", f.session, "--host", host], {
          ...f.deps,
          skillRoot: skill,
        }),
        0
      );

      return readDoctorOutput(f.output().path);
    };

    // Missing host writer entry (other host present)
    fs.writeFileSync(
      config,
      JSON.stringify({
        reasoning: {
          codex: { targets: [{ low: { model: "reader" } }] },
        },
        utility: {
          codex: { model: "reader", "context-limit": 300_000 },
        },
        coding: {
          claude: { low: { model: "writer", effort: "low" } },
        },
      })
    );
    const missing = await run("codex");
    assert.equal(missing.ok, false);
    assert.equal(missing.reason, "config-invalid");
    assert.ok(
      missing.config.problems.some((p: string) => p.includes("coding.codex"))
    );

    // Alias key satisfies canonical host and normalizes coding key
    fs.writeFileSync(
      config,
      JSON.stringify({
        reasoning: {
          codex: { targets: [{ low: { model: "reader" } }] },
        },
        utility: {
          claude: { model: "reader", "context-limit": 150_000 },
        },
        coding: {
          "claude-code": { low: { model: "writer", effort: "low" } },
        },
      })
    );
    const aliased = await run("claude");
    assert.equal(aliased.ok, true);
    assert.deepEqual(aliased.coding, {
      claude: {
        models: ["writer"],
        effort: "low",
        launchAs: "launch: model writer, effort low",
      },
    });
  } finally {
    f.cleanup();
  }
});

test("doctorReportWithProbe preserves static doctor output and wires sandboxRequired and probe-failed", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const skill = path.join(f.root, "skill");
    fs.mkdirSync(skill);
    const config = path.join(skill, "config.jsonc");
    const targets = [{ low: { model: "reader" } }];

    const base = {
      coding: { codex: { low: { model: "writer" } } },
      utility: {
        codex: { model: "reader", "context-limit": 300_000 },
      },
    };

    const calls: string[] = [];

    const probe: ProbeDeps = {
      osEnv: {
        os: "win32",
        bubblewrap: false,
        arch: "x64",
        wsl: false,
        argvLimit: 10_000,
        home: "/home/probe",
        path: [],
        pathExt: [],
      },
      discovery: {
        resolve: (name) => ({ status: "path", path: name }),
        doctor: () => [],
        probes: 0,
      },
      // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
      spawn: async (name) => {
        calls.push(name);

        return { exit: 0, stdout: "1.2.3", stderr: "" };
      },
    };

    const options = {
      session: f.session,
      skillRoot: skill,
      level: "low",
      host: "codex",
    } as const;

    fs.writeFileSync(config, '{"unknown":true}');
    assert.deepEqual(
      await doctorReportWithProbe(options, probe),
      doctorReport(options)
    );
    assert.equal(calls.length, 0);

    fs.writeFileSync(
      config,
      JSON.stringify({
        ...base,
        reasoning: { claude: { sandbox: false, targets } },
      })
    );
    const staticReport = doctorReport(options);
    assert.equal(staticReport.ok, true);
    assert.equal("probes" in staticReport, false);
    const passing = await doctorReportWithProbe(options, probe);
    assert.deepEqual(calls, ["claude"]);
    assert.ok("probeSummary" in passing);
    assert.deepEqual(
      narrow(
        passing,
        withFields({ probes: listOf(withFields({ platform: text })) })
      ).probes.map((item) => item.platform),
      ["claude"]
    );
    assert.deepEqual(
      [passing.ok, passing.probeSummary],
      [true, { ok: 1, failed: 0, unprobeable: 1, unverified: 0 }]
    );

    calls.length = 0;
    fs.writeFileSync(
      config,
      JSON.stringify({
        ...base,
        reasoning: { "openai-codex": { targets } },
      })
    );

    const failing = await doctorReportWithProbe(options, {
      ...probe,
      discovery: {
        ...defined(probe.discovery),
        resolve(name) {
          calls.push(name);

          return { status: "missing", path: null };
        },
      },
      spawn: () => assert.fail("a missing host binary must not spawn"),
    });

    assert.ok(calls.length > 0 && calls.every((name) => name === "codex"));
    assert.ok("probeSummary" in failing);
    assert.deepEqual(
      narrow(
        failing,
        withFields({ probes: listOf(withFields({ platform: text })) })
      ).probes.map((item) => item.platform),
      ["codex"]
    );
    assert.deepEqual(
      [failing.ok, failing.reason, failing.probeSummary],
      [
        false,
        "probe-failed",
        { ok: 0, failed: 1, unprobeable: 0, unverified: 1 },
      ]
    );
  } finally {
    f.cleanup();
  }
});

/** A skill root with a valid config across codex, claude and agy and a matching integrity manifest. */
const doctorSkill = (
  root: string,
  name = "skill",
  extra: Record<string, boolean | string> = {}
) => {
  const skill = path.join(root, name);
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(path.join(skill, "SKILL.md"), "test");
  fs.writeFileSync(
    path.join(skill, "config.jsonc"),
    JSON.stringify({
      ...extra,
      reasoning: {
        codex: {
          sandbox: false,
          targets: [
            { high: { model: "r-high" } },
            { low: { model: "r-low" }, medium: { model: "r-mid" } },
          ],
        },
        copilot: { targets: [{ low: { model: "cp" } }] },
        claude: {
          nativeSubagentsOnly: true,
          targets: [{ low: { model: "native", effort: "low" } }],
        },
      },
      utility: {
        codex: { model: "u-codex", "context-limit": 300_000 },
        claude: { model: "u-claude", "context-limit": 300_000 },
        agy: { model: "u-agy", effort: "low", "context-limit": 300_000 },
      },
      coding: {
        codex: {
          low: { model: "w-low", effort: "low" },
          high: { model: "w-high", effort: "max" },
        },
        claude: { medium: { model: "w-claude" } },
      },
    })
  );
  fs.writeFileSync(
    path.join(skill, "skill-hashes.json"),
    JSON.stringify(generateSkillHashes(skill))
  );

  return skill;
};

// A row that holds `record` instead of a stored record corrupts the fold at seq 99.
const corruptLedger = (session: string, record = "not json") => {
  writeDb(session, (tx) => {
    tx.prepare(
      "INSERT OR REPLACE INTO ledger(seq, kind, key, by, at, record) VALUES (99, 'note', 'bad', 'tool', 'x', ?)"
    ).run(record);
  });
};

const repairLedger = (session: string) => {
  writeDb(session, (tx) => {
    tx.prepare("DELETE FROM ledger WHERE seq = 99").run();
  });
};

test("doctor run on a declared host adds ledger status, per-level writers and delegate summary, and omits host instructions", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const skill = doctorSkill(f.root);

    const run = async (args: string[]) => {
      f.lines.length = 0;
      assert.equal(
        await main(["doctor", "run", "--session", f.session, ...args], {
          ...f.deps,
          skillRoot: skill,
        }),
        0
      );

      return { out: f.output(), report: readDoctorOutput(f.output().path) };
    };

    const { out, report } = await run(["--host", "codex"]);

    // Session commands own `instructions`, so the doctor report carries no such field.
    const raw: unknown = JSON.parse(
      fs.readFileSync(defined(out.path), "utf-8")
    );

    assert.ok(typeof raw === "object" && raw !== null);
    assert.ok(!Object.hasOwn(raw, "instructions"));
    assert.equal(report.ok, true);
    assert.deepEqual(report.ledger, { status: "ok" });
    assert.equal(report.writers, undefined);
    assert.equal(report.writersByLevel, undefined);
    assert.equal(report.readDelegates, undefined);
    assert.deepEqual(Object.keys(report.codingByLevel ?? {}), ["codex"]);
    assert.deepEqual(
      Object.fromEntries(
        Object.entries(report.codingByLevel?.["codex"] ?? {}).map(
          ([level, writer]) => [level, writer.launchAs]
        )
      ),
      {
        low: "launch: model w-low, effort low",
        medium: "launch: model w-low, effort low",
        high: "launch: model w-high, effort max",
        xhigh: "launch: model w-high, effort max",
        max: "launch: model w-high, effort max",
      }
    );
    assert.deepEqual(report.reasoning, {
      codex: { levels: ["low", "medium", "high"], targets: 2, sandbox: false },
      copilot: { levels: ["low"], targets: 1, sandbox: true },
    });
    assert.deepEqual(Object.keys(report.utility ?? {}), ["codex"]);
    assert.deepEqual(Object.keys(report.coding ?? {}), ["codex"]);
    assert.equal(
      report.utility?.["codex"]?.launchAs,
      "launch: model u-codex, no effort set"
    );
    assert.ok(
      out.summary.startsWith(
        '{"ok":true,"host":{"platform":"codex","source":"declared"},"integrity":{"status":"ok"},"ledger":{"status":"ok"},"config":'
      ),
      out.summary
    );

    const { report: claude } = await run(["--host", "claude"]);
    assert.deepEqual(Object.keys(claude.codingByLevel ?? {}), ["claude"]);
    assert.deepEqual(claude.reasoning?.["claude"], {
      levels: ["low"],
      targets: 1,
      sandbox: true,
    });
    assert.deepEqual(Object.keys(claude.utility ?? {}), ["claude"]);

    const { report: level } = await run(["--host", "codex", "--level", "high"]);
    assert.deepEqual(level.ledger, { status: "skipped" });
    assert.equal(level.level, "high");
  } finally {
    f.cleanup();
  }
});

test("doctor run on a declared host reports a bad diagnostics value as config-invalid", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const skill = doctorSkill(f.root, "skill-yes", { diagnostics: "yes" });

    assert.equal(
      await main(["doctor", "run", "--session", f.session, "--host", "codex"], {
        ...f.deps,
        skillRoot: skill,
      }),
      0
    );

    const invalid = readDoctorOutput(f.output().path);

    assert.equal(invalid.ok, false);
    assert.equal(invalid.reason, "config-invalid");
  } finally {
    f.cleanup();
  }
});

test("doctor run keeps exit 0 and reports config-invalid when the gates would refuse the same config", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const skill = doctorSkill(f.root, "skill-gates", { diagnostics: "yes" });

    f.deps.configRoot = skill;

    assert.equal(
      await main(["doctor", "run", "--session", f.session, "--host", "codex"], {
        ...f.deps,
        skillRoot: skill,
      }),
      0
    );

    const invalid = readDoctorOutput(f.output().path);

    assert.equal(invalid.ok, false);
    assert.equal(invalid.reason, "config-invalid");

    // The same config refuses every other action.
    f.lines.length = 0;
    assert.equal(
      await main(["status", "show", "--session", f.session], {
        ...f.deps,
        skillRoot: skill,
      }),
      2
    );
    assert.equal(f.output().reason, "config-invalid");
  } finally {
    f.cleanup();
  }
});

test("doctor run reports a corrupt ledger as a structured finding and skips it under an explicit level", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const skill = doctorSkill(f.root);
    corruptLedger(f.session);

    const run = async (args: string[]) => {
      f.lines.length = 0;

      const exit = await main(
        ["doctor", "run", "--session", f.session, "--host", "codex", ...args],
        { ...f.deps, skillRoot: skill }
      );

      return { exit, out: f.output() };
    };

    const corrupt = await run([]);
    assert.equal(corrupt.exit, 0, JSON.stringify(corrupt.out));
    assert.equal(corrupt.out.ok, false);
    assert.equal(corrupt.out.reason, "ledger-corrupt");
    const report = readDoctorOutput(corrupt.out.path);
    assert.equal(report.reason, "ledger-corrupt");
    assert.equal(report.ledger?.status, "fault");
    assert.match(report.ledger?.error ?? "", /invalid record at seq 99/u);
    assert.equal(report.level, "medium");
    assert.deepEqual(Object.keys(report.coding ?? {}), ["codex"]);
    assert.ok(report.utility?.["codex"]);
    assert.deepEqual(report.config.problems, []);

    const skipped = await run(["--level", "low"]);
    assert.equal(skipped.exit, 0);
    assert.equal(skipped.out.ok, true);
    assert.deepEqual(readDoctorOutput(skipped.out.path).ledger, {
      status: "skipped",
    });

    corruptLedger(f.session, "{}");
    const invalid = await run([]);
    assert.equal(invalid.out.reason, "ledger-corrupt");
    repairLedger(f.session);
    const repaired = await run([]);
    assert.equal(repaired.out.ok, true);

    // A dropped ledger table is a SQLite fault, so it reports as corruption too.
    writeDb(f.session, (tx) => {
      tx.exec("DROP VIEW ledger_rows; DROP TABLE ledger");
    });
    const dropped = await run([]);
    assert.equal(dropped.out.reason, "ledger-corrupt");
  } finally {
    f.cleanup();
  }
});

test("doctor isolates ledger and integrity faults and ranks the reported reason", () => {
  const f = sessionFixture({ memory: true });

  try {
    const skill = doctorSkill(f.root);
    const config = path.join(skill, "config.jsonc");

    const report = () =>
      doctorReport({ session: f.session, skillRoot: skill, host: "codex" });

    // A ledger read failure that is not corruption reports `fault`.
    const { DatabaseSync } = getSqlite();
    // oxlint-disable-next-line typescript/unbound-method -- the replacement calls it with the receiving database as `this`
    const { prepare } = DatabaseSync.prototype;

    const unreadable = mock.method(
      DatabaseSync.prototype,
      "prepare",
      function prepareLedger(this: DatabaseSync, sql: string) {
        if (sql.includes("FROM ledger")) {
          throw new Error("EACCES: ledger denied");
        }

        return prepare.call(this, sql);
      }
    );

    try {
      const value = report();
      assert.deepEqual(
        [value.ok, value.reason, value.ledger, value.level],
        [
          false,
          "fault",
          { status: "fault", error: "EACCES: ledger denied" },
          "medium",
        ]
      );
      assert.ok(value.coding["codex"]);
    } finally {
      unreadable.mock.restore();
    }

    // A throwing integrity check reports `integrity-fault` and outranks every other cause.
    corruptLedger(f.session);
    fs.writeFileSync(config, '{"unknown":true}');
    const stat = fs.statSync;

    const denied = mock.method(
      fs,
      "statSync",
      (file: fs.PathLike, options?: never) => {
        if (file === path.join(skill, "SKILL.md")) {
          throw new Error("EIO: skill unreadable");
        }

        return stat(file, options);
      }
    );

    try {
      const value = report();
      assert.equal(value.reason, "integrity-fault");
      assert.deepEqual(value.integrity, {
        status: "fault",
        error: "EIO: skill unreadable",
      });
      assert.equal(value.ledger.status, "fault");
      assert.ok(value.config.problems.length > 0);
    } finally {
      denied.mock.restore();
    }

    // Drift outranks a corrupt ledger, which outranks an invalid config.
    fs.writeFileSync(path.join(skill, "SKILL.md"), "drift");
    assert.equal(report().reason, "integrity-drift");
    fs.writeFileSync(path.join(skill, "SKILL.md"), "test");
    assert.equal(report().reason, "ledger-corrupt");
    repairLedger(f.session);
    assert.equal(report().reason, "config-invalid");

    // A missing manifest stays a warning.
    const unmanifested = doctorSkill(f.root, "unmanifested");
    fs.unlinkSync(path.join(unmanifested, "skill-hashes.json"));

    const warned = doctorReport({
      session: f.session,
      skillRoot: unmanifested,
      host: "codex",
    });

    assert.equal(warned.ok, true);
    assert.equal(warned.integrity.status, "missing-manifest");
    assert.equal("reason" in warned, false);
  } finally {
    f.cleanup();
  }
});

test("a throwing doctor falls back to a partial report with the default level", () => {
  assert.deepEqual(doctorFault(new Error("EIO: config lookup failed")), {
    ok: false,
    reason: "fault",
    error: "EIO: config lookup failed",
    level: "medium",
    coding: {},
    utility: {},
  });
});

test("a failing probe keeps an earlier doctor reason", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const skill = doctorSkill(f.root);

    const probe: ProbeDeps = {
      osEnv: {
        os: "linux",
        bubblewrap: false,
        arch: "x64",
        wsl: false,
        argvLimit: 10_000,
        home: "/home/probe",
        path: [],
        pathExt: [],
      },
      discovery: {
        resolve: () => ({ status: "missing", path: null }),
        doctor: () => [],
        probes: 0,
      },
      spawn: () => assert.fail("a missing binary must not spawn"),
    };

    const probed = async () => {
      const value = await doctorReportWithProbe(
        { session: f.session, skillRoot: skill, host: "codex" },
        probe
      );

      assert.ok("probeSummary" in value);

      return [value.ok, value.reason];
    };

    assert.deepEqual(await probed(), [false, "probe-failed"]);
    corruptLedger(f.session);
    assert.deepEqual(await probed(), [false, "ledger-corrupt"]);
    repairLedger(f.session);
    fs.writeFileSync(path.join(skill, "SKILL.md"), "drift");
    assert.deepEqual(await probed(), [false, "integrity-drift"]);
  } finally {
    f.cleanup();
  }
});
