import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { mock, test } from "node:test";

import { readConfig } from "../../../skills/dispatch/scripts/lib/config.ts";
import { generateSkillHashes } from "../../../skills/dispatch/scripts/lib/integrity.ts";
import type { PlatformId } from "../../../skills/dispatch/scripts/lib/platform-registry.ts";
import { writeDb } from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { getSqlite } from "../../../skills/dispatch/scripts/lib/sqlite.ts";
import type { ProbeDeps } from "../../../skills/dispatch/scripts/platforms/probe.ts";
import { doctorReport } from "../../../skills/dispatch/scripts/toolkit/doctor.ts";
import { writeJson } from "../../helpers/files.ts";
import {
  defined,
  dictionaryOf,
  flag,
  listOf,
  nullable,
  numeric,
  optional,
  readJson,
  text,
  withFields,
  narrow,
} from "../../helpers/guards.ts";
import { recordLevel } from "../../helpers/ledger-setup.ts";
import { expectCall } from "../../helpers/session-call.ts";
import { sessionFixture } from "../../helpers/session-world.ts";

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
        readingBudget: text,
        launchAs: text,
      })
    )
  ),
});

const probedDoctorCheck = withFields({
  ok: flag,
  reason: optional(text),
  probes: optional(listOf(withFields({ platform: text }))),
  probeSummary: optional(dictionaryOf(numeric)),
});

const reportOf = (
  session: string,
  skillRoot: string,
  { host = null, level }: { host?: PlatformId | null; level?: string }
) =>
  doctorReport({
    session,
    skillRoot,
    config: readConfig(skillRoot),
    host,
    sandboxSupported: {},
    ...(level !== undefined && { level }),
  });

const probedDoctor = async (
  f: ReturnType<typeof sessionFixture>,
  skillRoot: string,
  probe: ProbeDeps
) => {
  const { value } = await expectCall(
    f,
    0,
    ["doctor", "run", "--host", "codex", "--probe"],
    { skillRoot, probe }
  );

  return narrow(value, probedDoctorCheck);
};

const readDoctorOutput = (filePath: string | null | undefined) => {
  assert.ok((filePath ?? "") !== "", "doctor output path");

  return readJson(defined(filePath), doctorRunCheck);
};

interface DoctorOptions {
  host?: string;
  level?: string;
}

const doctorOutput = async (
  f: ReturnType<typeof sessionFixture>,
  skillRoot: string,
  { host = "codex", level }: DoctorOptions = {},
  deps: Parameters<typeof expectCall>[3] = {}
) => {
  const { output } = await expectCall(
    f,
    0,
    [
      "doctor",
      "run",
      "--host",
      host,
      ...(level === undefined ? [] : ["--level", level]),
    ],
    { skillRoot, ...deps }
  );

  return output;
};

const runDoctor = async (...args: Parameters<typeof doctorOutput>) => {
  const output = await doctorOutput(...args);
  const report = readDoctorOutput(output.path);

  assert.equal(output.ok, report.ok);

  return report;
};

const writeConfig = (skill: string, config: unknown) => {
  writeJson(path.join(skill, "config.jsonc"), config);
};

const writeHashes = (skill: string) => {
  writeJson(path.join(skill, "skill-hashes.json"), generateSkillHashes(skill));
};

const writeSkill = (root: string, config: unknown, name = "skill") => {
  const skill = path.join(root, name);
  writeConfig(skill, config);
  fs.writeFileSync(path.join(skill, "SKILL.md"), "test");
  writeHashes(skill);

  return skill;
};

const READER = {
  reasoning: { codex: { targets: [{ low: { model: "reader" } }] } },
};

const CODEX_CONFIG = {
  ...READER,
  coding: { codex: { low: { model: "writer" } } },
  utility: { codex: { model: "reader", "context-limit": 300_000 } },
};

test("doctor report resolves writers and level and reports integrity and config failures", async () => {
  const f = sessionFixture({ memory: true });

  const skill = writeSkill(f.root, {
    ...READER,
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
  });

  let report = await runDoctor(f, skill);
  assert.equal(report.ok, true);
  assert.equal(report.level, "medium");
  assert.equal(report.config.path, path.join(skill, "config.jsonc"));
  assert.deepEqual(report.coding, {
    codex: {
      models: ["first", "second"],
      effort: "low",
      launchAs: "launch: model first, effort low, else second",
    },
  });
  await recordLevel(f, "high");
  report = await runDoctor(f, skill);
  assert.equal(report.level, "high");
  assert.deepEqual(report.coding?.["codex"], {
    models: ["large"],
    effort: "max",
    launchAs: "launch: model large, effort max",
  });
  const low = await runDoctor(f, skill, { level: "low" });

  assert.equal(low.level, "low");
  fs.writeFileSync(path.join(skill, "SKILL.md"), "drift");
  report = await runDoctor(f, skill);
  assert.equal(report.ok, false);
  assert.equal(report.reason, "integrity-drift");
  writeHashes(skill);
  writeConfig(skill, { unknown: true });
  report = await runDoctor(f, skill);
  assert.equal(report.reason, "config-invalid");
  assert.ok(report.config.problems.length > 0);
  fs.writeFileSync(path.join(skill, "config.jsonc"), "{");
  report = await runDoctor(f, skill);
  assert.equal(report.reason, "config-invalid");
  assert.equal(report.config.path, path.join(skill, "config.jsonc"));
});

test("doctor resolves the utility entry of the host and reports a missing one", async () => {
  const f = sessionFixture({ memory: true });

  const skill = writeSkill(f.root, {
    ...READER,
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
  });

  const report = await runDoctor(f, skill);
  assert.equal(report.ok, true);
  assert.deepEqual(report.utility?.["codex"], {
    models: ["fast-explorer"],
    effort: "low",
    contextLimit: 300_000,
    readingBudget: "300 KB",
    launchAs: "launch: model fast-explorer, effort low",
  });

  // An entry of another host or a coding entry never stands in for the host's utility entry.
  for (const tables of [
    { utility: { claude: { model: "cheap", "context-limit": 150_000 } } },
    { coding: { codex: { low: { model: "writer-low" } } } },
  ]) {
    writeConfig(skill, { ...READER, ...tables });

    const missing = await runDoctor(f, skill);
    const label = JSON.stringify(tables);

    assert.equal(missing.ok, false, label);
    assert.equal(missing.reason, "config-invalid", label);
    assert.equal(missing.utility?.["codex"], undefined, label);
    assert.ok(
      missing.config.problems.some((problem) =>
        problem.includes("utility.codex")
      ),
      label
    );
  }
});

const platforms = ({
  utility = {},
  coding = {},
}: {
  utility?: object | undefined;
  coding?: object | undefined;
}) => [Object.keys(utility), Object.keys(coding)];

test("doctor reports every platform under its canonical id, and a declared host only itself", async () => {
  const f = sessionFixture({ memory: true });
  const utility = { model: "cheap", "context-limit": 150_000 };
  const coding = { low: { model: "writer" } };

  const skill = writeSkill(f.root, {
    ...READER,
    utility: { "claude-code": utility, "openai-codex": utility },
    coding: { "claude-code": coding, "openai-codex": coding },
  });

  const every = ["claude", "codex"];

  assert.deepEqual(platforms(reportOf(f.session, skill, {})), [every, every]);

  for (const host of every) {
    const report = await runDoctor(f, skill, { host });

    assert.equal(report.ok, true, host);
    assert.deepEqual(platforms(report), [[host], [host]], host);
  }
});

test("doctor lists sandbox removals only for dropped delegates excluding the host platform", async () => {
  const f = sessionFixture({ memory: true });

  const targets = [{ low: { model: "reader" } }];

  const skill = writeSkill(f.root, {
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
  });

  const run = async (
    sandboxSupported: Record<string, boolean> | undefined,
    liveness: Record<string, boolean>
  ) =>
    await runDoctor(
      f,
      skill,
      { host: "agy" },
      { liveness, ...(sandboxSupported && { sandboxSupported }) }
    );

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
  const idle = await run(unsupported, { ...live, opencode: false });

  assert.deepEqual(idle.sandboxRemoved, ["claude"]);
  const unknown = await run(undefined, live);

  assert.deepEqual(unknown.sandboxRemoved, []);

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
});

test("doctor reports configured writeConcurrency defaulting to 5 when omitted or invalid", async () => {
  const f = sessionFixture({ memory: true });
  const skill = writeSkill(f.root, CODEX_CONFIG);

  for (const [config, expected] of [
    [{ ...CODEX_CONFIG, "write-concurrency": 3 }, 3],
    [CODEX_CONFIG, 5],
    [{ unknown: true }, 5],
  ] as const) {
    writeConfig(skill, config);
    const { writeConcurrency } = await runDoctor(f, skill);

    assert.equal(writeConcurrency, expected, JSON.stringify(config));
  }
});

test("doctor pricing override problems are warnings that never fail the report", async () => {
  const f = sessionFixture({ memory: true });

  const skill = writeSkill(f.root, CODEX_CONFIG);

  const run = async (config: unknown) => {
    writeConfig(skill, config);

    return await runDoctor(f, skill);
  };

  const pricing = {
    "house-model": { rates: { input: 1, output: 1 } },
    bad: 5,
  };

  const warned = await run({ ...CODEX_CONFIG, pricing });

  assert.equal(warned.ok, true);
  assert.deepEqual(warned.config.problems, []);
  assert.equal(warned.config.warnings?.length, 1);
  assert.match(defined(warned.config.warnings[0]), /pricing\.bad/u);

  const invalid = await run({ unknown: true, pricing });

  assert.equal(invalid.reason, "config-invalid");
  assert.deepEqual(invalid.config.warnings, warned.config.warnings);
});

test("doctor requires a coding entry for the host", async () => {
  const f = sessionFixture({ memory: true });

  const skill = writeSkill(f.root, {
    ...CODEX_CONFIG,
    coding: { claude: { low: { model: "writer" } } },
  });

  const missing = await runDoctor(f, skill);
  assert.equal(missing.reason, "config-invalid");
  assert.ok(
    missing.config.problems.some((problem) => problem.includes("coding.codex"))
  );
});

test("doctor run --probe preserves static doctor output and wires sandboxRequired and probe-failed", async () => {
  const f = sessionFixture({ memory: true });

  const skill = path.join(f.root, "skill");
  const targets = [{ low: { model: "reader" } }];

  const calls: string[] = [];

  const probe: ProbeDeps = {
    osEnv: {
      os: "win32",
      bubblewrap: false,
      argvLimit: 10_000,
      home: "/home/probe",
      path: [],
      pathExt: [],
    },
    discovery: {
      resolve: (name) => name,
    },
    exists: () => true,
    cwd: "/work",
    now: () => 0,
    spawn: async (name) => {
      calls.push(name);

      return { exit: 0, stdout: "1.2.3", stderr: "" };
    },
  };

  const unprobed = () => reportOf(f.session, skill, { host: "codex" });

  writeConfig(skill, { unknown: true });
  assert.deepEqual(await probedDoctor(f, skill, probe), unprobed());
  assert.equal(calls.length, 0);

  writeConfig(skill, {
    ...CODEX_CONFIG,
    reasoning: { claude: { sandbox: false, targets } },
  });
  const staticReport = unprobed();
  assert.equal(staticReport.ok, true);
  assert.equal("probes" in staticReport, false);
  const passing = await probedDoctor(f, skill, probe);
  assert.deepEqual(calls, ["claude"]);
  assert.deepEqual(
    passing.probes?.map((item) => item.platform),
    ["claude"]
  );
  assert.deepEqual(
    [passing.ok, passing.probeSummary],
    [true, { ok: 1, failed: 0, unprobeable: 1, unverified: 0 }]
  );

  // The same platform fails once the config wants its sandbox, which this OS lacks.
  writeConfig(skill, { ...CODEX_CONFIG, reasoning: { claude: { targets } } });

  const failing = await probedDoctor(f, skill, probe);

  assert.deepEqual(
    [failing.ok, failing.reason, failing.probeSummary?.["failed"]],
    [false, "probe-failed", 1]
  );
});

const doctorSkill = (root: string, name = "skill") =>
  writeSkill(
    root,
    {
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
    },
    name
  );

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

test("doctor run on a declared host adds ledger status, per-level writers and delegate summary", async () => {
  const f = sessionFixture({ memory: true });

  const skill = doctorSkill(f.root);

  const report = await runDoctor(f, skill);

  assert.equal(report.ok, true);
  assert.deepEqual(report.ledger, { status: "ok" });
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

  const claude = await runDoctor(f, skill, { host: "claude" });
  assert.deepEqual(Object.keys(claude.codingByLevel ?? {}), ["claude"]);
  assert.deepEqual(claude.reasoning?.["claude"], {
    levels: ["low"],
    targets: 1,
    sandbox: true,
  });
  assert.deepEqual(Object.keys(claude.utility ?? {}), ["claude"]);

  const level = await runDoctor(f, skill, { level: "high" });
  assert.deepEqual(level.ledger, { status: "skipped" });
  assert.equal(level.level, "high");
});

test("doctor run reports a corrupt ledger as a structured finding and skips it under an explicit level", async () => {
  const f = sessionFixture({ memory: true });

  const skill = doctorSkill(f.root);
  corruptLedger(f.session);

  const corrupt = await doctorOutput(f, skill);
  assert.equal(corrupt.ok, false);
  assert.equal(corrupt.reason, "ledger-corrupt");
  const report = readDoctorOutput(corrupt.path);
  assert.equal(report.reason, "ledger-corrupt");
  assert.equal(report.ledger?.status, "fault");
  assert.match(report.ledger?.error ?? "", /invalid record at seq 99/u);
  assert.equal(report.level, "medium");
  assert.deepEqual(Object.keys(report.coding ?? {}), ["codex"]);
  assert.ok(report.utility?.["codex"]);
  assert.deepEqual(report.config.problems, []);

  const skipped = await doctorOutput(f, skill, { level: "low" });
  assert.equal(skipped.ok, true);
  assert.deepEqual(readDoctorOutput(skipped.path).ledger, {
    status: "skipped",
  });

  corruptLedger(f.session, "{}");
  const invalid = await doctorOutput(f, skill);
  assert.equal(invalid.reason, "ledger-corrupt");
  repairLedger(f.session);
  const repaired = await doctorOutput(f, skill);
  assert.equal(repaired.ok, true);

  // A dropped ledger table is a SQLite fault, so it reports as corruption too.
  writeDb(f.session, (tx) => {
    tx.exec("DROP VIEW ledger_rows; DROP TABLE ledger");
  });
  const dropped = await doctorOutput(f, skill);
  assert.equal(dropped.reason, "ledger-corrupt");
});

test("doctor isolates ledger and integrity faults and ranks the reported reason", () => {
  const f = sessionFixture({ memory: true });

  const skill = doctorSkill(f.root);

  const report = () => reportOf(f.session, skill, { host: "codex" });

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
  writeConfig(skill, { unknown: true });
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

  fs.writeFileSync(path.join(skill, "SKILL.md"), "drift");
  assert.equal(report().reason, "integrity-drift");
  fs.writeFileSync(path.join(skill, "SKILL.md"), "test");
  assert.equal(report().reason, "ledger-corrupt");
  repairLedger(f.session);
  assert.equal(report().reason, "config-invalid");

  const unmanifested = doctorSkill(f.root, "unmanifested");
  fs.unlinkSync(path.join(unmanifested, "skill-hashes.json"));

  const warned = reportOf(f.session, unmanifested, { host: "codex" });

  assert.equal(warned.ok, true);
  assert.equal(warned.integrity.status, "missing-manifest");
  assert.equal("reason" in warned, false);
});

test("a failing probe keeps an earlier doctor reason", async () => {
  const f = sessionFixture({ memory: true });

  const skill = doctorSkill(f.root);

  const probe: ProbeDeps = {
    osEnv: {
      os: "linux",
      bubblewrap: false,
      argvLimit: 10_000,
      home: "/home/probe",
      path: [],
      pathExt: [],
    },
    discovery: {
      resolve: () => null,
    },
    spawn: () => assert.fail("a missing binary must not spawn"),
    exists: () => true,
    cwd: f.root,
    now: () => 0,
  };

  const probed = async () => {
    const value = await probedDoctor(f, skill, probe);
    assert.ok(value.probeSummary);

    return [value.ok, value.reason];
  };

  assert.deepEqual(await probed(), [false, "probe-failed"]);
  corruptLedger(f.session);
  assert.deepEqual(await probed(), [false, "ledger-corrupt"]);
  repairLedger(f.session);
  fs.writeFileSync(path.join(skill, "SKILL.md"), "drift");
  assert.deepEqual(await probed(), [false, "integrity-drift"]);
});
