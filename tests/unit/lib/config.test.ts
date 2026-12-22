import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import {
  DEFAULT_WRITE_CONCURRENCY,
  loadCandidateConfig,
  loadConfig,
  parseJsonc,
  resolveWriteConcurrency,
  stripJsonc,
  validateConfig,
} from "../../../skills/dispatch/scripts/lib/config.ts";
import type {
  JsonObject,
  JsonValue,
} from "../../../skills/dispatch/scripts/lib/json.ts";
import { defined } from "../../helpers/guards.ts";

const isObject = (value: JsonValue | undefined): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const contextLimit = (entry: JsonValue | undefined) =>
  isObject(entry) ? entry["context-limit"] : undefined;

// SECTION: Configuration loading and validation

test("config resolution is first-existing-wins with no merge", () => {
  const files = new Map([
    [
      path.join("/s", "config.local.jsonc"),
      '{ "reasoning": { "claude": [] } }',
    ],
    [
      path.join("/s", "config.jsonc"),
      '{ "reasoning": { "codex": [] }, "phases": { "x": 1 } }',
    ],
  ]);

  const local = loadConfig("/s", (file) => files.get(file) ?? null);
  assert.equal(local.path, path.join("/s", "config.local.jsonc"));
  assert.deepEqual(local.config, {
    reasoning: { claude: [] },
    coding: {},
    utility: {},
    phases: {},
  });

  const only = loadConfig("/s", (file) =>
    file.endsWith(`${path.sep}config.jsonc`) ? (files.get(file) ?? null) : null
  );

  assert.deepEqual(only.config["phases"], { x: 1 });
  assert.throws(
    () => loadConfig("/s", () => null),
    /Config file not found.*config\.sample\.jsonc/u
  );
  // A read error other than absence propagates instead of falling through to config.jsonc.
  assert.throws(
    () =>
      loadConfig("/s", (file) => {
        if (file.endsWith("config.local.jsonc")) {
          throw Object.assign(new Error("EACCES"), { code: "EACCES" });
        }

        return files.get(file) ?? null;
      }),
    /EACCES/u
  );
});

test("JSONC comments and trailing commas strip without touching strings", () => {
  assert.deepEqual(
    parseJsonc('{ // c\n "a": "x // not a comment", /* b */ "b": [1, 2,], }'),
    {
      a: "x // not a comment",
      b: [1, 2],
    }
  );
  assert.equal(stripJsonc('"a,}"'), '"a,}"');
});

test("strict validation rejects unknown and retired keys naming config.sample.jsonc; the shipped sample validates", () => {
  const problems = validateConfig({
    reasoning: { claude: [] },
    bogus: 1,
  });

  assert.ok(
    problems.some((problem) =>
      /Unrecognized top-level key "bogus".*config\.sample\.jsonc/u.test(problem)
    )
  );
  assert.ok(
    validateConfig({}).some((problem) =>
      problem.includes('Missing required table "reasoning"')
    )
  );
  assert.ok(
    validateConfig({ reasoning: {} }).some((problem) =>
      problem.includes("reasoning must define at least one platform")
    )
  );

  for (const retired of [
    "utility-subagents",
    "write-subagents",
    "read-delegates",
    "explore-subagents",
  ]) {
    const retiredProblems = validateConfig({
      ...minimal,
      [retired]: {},
    });

    assert.equal(retiredProblems.length, 1, retired);
    assert.match(
      defined(retiredProblems[0]),
      new RegExp(
        `Unrecognized top-level key "${retired}"\\. Valid tables: reasoning, coding, utility,.*config\\.sample\\.jsonc`,
        "u"
      ),
      retired
    );
  }

  assert.deepEqual(
    validateConfig(
      parseJsonc(
        fs.readFileSync(
          new URL(
            "../../../skills/dispatch/config.sample.jsonc",
            import.meta.url
          ),
          "utf-8"
        )
      )
    ),
    []
  );
});

test("utility validates entries, requires context-limit, and rejects context-limit on coding", () => {
  const valid = {
    ...minimal,
    utility: {
      codex: {
        model: "fast-explorer",
        effort: "low",
        "context-limit": 300_000,
      },
      claude: { model: "fast-explorer", "context-limit": 150_000 },
    },
  };

  assert.deepEqual(validateConfig(valid), []);

  // Shipped sample limit values: 150,000 for claude and 300,000 for every other listed platform
  const sample = parseJsonc(
    fs.readFileSync(
      new URL("../../../skills/dispatch/config.sample.jsonc", import.meta.url),
      "utf-8"
    )
  );

  assert.ok(isObject(sample));
  const utilitySample = sample["utility"];
  assert.ok(isObject(utilitySample), "sample has utility");
  assert.equal(contextLimit(utilitySample["claude"]), 150_000);

  for (const [platform, entry] of Object.entries(utilitySample)) {
    if (platform !== "claude") {
      assert.equal(contextLimit(entry), 300_000, platform);
    }
  }

  // Missing, non-positive, or fractional limit, and unknown keys
  const invalidCases: [unknown, RegExp][] = [
    [
      { bogus: { model: "fast-explorer", "context-limit": 300_000 } },
      /utility: unknown platform "bogus"/u,
    ],
    [
      { codex: { bogus: { model: "fast-explorer" } } },
      /utility\.codex has unrecognized key "bogus"/u,
    ],
    [
      { codex: { low: { model: "fast-explorer" } } },
      /utility\.codex has unrecognized key "low"/u,
    ],
    [
      { codex: { model: " " } },
      /utility\.codex\.model must be a nonblank string/u,
    ],
    [
      {
        codex: { model: "fast-explorer", deep: true, "context-limit": 300_000 },
      },
      /utility\.codex has unrecognized key "deep"\. Valid keys: model, effort, context-limit/u,
    ],
    [{ codex: { model: "fast-explorer" } }, /utility\.codex\.context-limit/u],
    [
      { codex: { model: "fast-explorer", "context-limit": 0 } },
      /utility\.codex\.context-limit/u,
    ],
    [
      { codex: { model: "fast-explorer", "context-limit": -100 } },
      /utility\.codex\.context-limit/u,
    ],
    [
      { codex: { model: "fast-explorer", "context-limit": 1.5 } },
      /utility\.codex\.context-limit/u,
    ],
    [
      { codex: { model: "fast-explorer", "context-limit": "300000" } },
      /utility\.codex\.context-limit/u,
    ],
  ];

  for (const [table, expected] of invalidCases) {
    assert.match(
      validateConfig({ ...minimal, utility: table }).join(" "),
      expected
    );
  }

  // context-limit in coding entry is an unrecognized key
  assert.match(
    validateConfig({
      ...minimal,
      coding: {
        codex: { low: { model: "m", "context-limit": 300_000 } },
      },
    }).join(" "),
    /coding\.codex\.low has unrecognized key "context-limit"/u
  );

  // loadConfig defaults utility and coding to {}
  const loaded = loadConfig("/s", (file) =>
    file.endsWith("config.jsonc") ? JSON.stringify(minimal) : null
  );

  assert.deepEqual(loaded.config["utility"], {});
  assert.deepEqual(loaded.config["coding"], {});
});

test("phases.only errors name reasoning platforms", () => {
  const emptyOnly = validateConfig({
    ...minimal,
    phases: {
      "plan-review": {
        targets: { low: 1 },
        rounds: { low: 1 },
        only: [],
      },
    },
  });

  assert.match(
    emptyOnly.join(" "),
    /phases\.plan-review\.only must be a non-empty array of reasoning platform keys/u
  );

  const missingOnly = validateConfig({
    ...minimal,
    phases: {
      "plan-review": {
        targets: { low: 1 },
        rounds: { low: 1 },
        only: ["claude"],
      },
    },
  });

  assert.match(
    missingOnly.join(" "),
    /phases\.plan-review\.only names platform\(s\) not in reasoning: claude \(configured: codex\)\./u
  );
});

// SECTION: Write concurrency

const minimal = {
  reasoning: { codex: { targets: [{ low: { model: "m" } }] } },
};

test("write-concurrency validates positive integers and accepts omission", () => {
  assert.deepEqual(validateConfig(minimal), []);
  assert.deepEqual(validateConfig({ ...minimal, "write-concurrency": 3 }), []);

  for (const value of [0, -1, 1.5, "2", true]) {
    assert.match(
      validateConfig({ ...minimal, "write-concurrency": value }).join(" "),
      /write-concurrency must be a positive integer/u
    );
  }
});

const onlyConfig = (text: string | null) => (file: string) =>
  file.endsWith("config.jsonc") ? text : null;

test("write-concurrency resolves to the configured value and to the default 5 when omitted", () => {
  assert.equal(DEFAULT_WRITE_CONCURRENCY, 5);
  assert.equal(
    resolveWriteConcurrency(
      "/skill",
      onlyConfig(JSON.stringify({ ...minimal, "write-concurrency": 2 }))
    ),
    2
  );
  assert.equal(
    resolveWriteConcurrency("/skill", onlyConfig(JSON.stringify(minimal))),
    5
  );
});

test("write-concurrency keeps the configured value when optional tables are null", () => {
  assert.equal(
    resolveWriteConcurrency(
      "/skill",
      onlyConfig(
        JSON.stringify({
          ...minimal,
          "write-concurrency": 2,
          coding: null,
          phases: null,
        })
      )
    ),
    2
  );
});

test("write-concurrency falls back to the default 5 when no config file exists", () => {
  assert.equal(
    resolveWriteConcurrency("/skill", () => null),
    5
  );
});

test("write-concurrency falls back to the default 5 for an unparsable, non-object or invalid config", () => {
  for (const text of [
    "{",
    "[]",
    JSON.stringify({ ...minimal, "write-concurrency": 0 }),
    JSON.stringify({ "write-concurrency": 2 }),
    '{"unknown":true}',
  ]) {
    assert.equal(resolveWriteConcurrency("/skill", onlyConfig(text)), 5, text);
  }
});

test("write-concurrency read faults propagate instead of falling back to the default", () => {
  assert.throws(
    () =>
      resolveWriteConcurrency("/skill", (file) => {
        if (file.endsWith("config.local.jsonc")) {
          throw Object.assign(new Error("EACCES"), { code: "EACCES" });
        }

        return onlyConfig(JSON.stringify(minimal))(file);
      }),
    /EACCES/u
  );
});

// SECTION: Reasoning platform unknown keys

test("config rejects removed nativeSubagents via standard unrecognized-key validation", () => {
  const targets = [{ low: { model: "m" } }];

  const problems = validateConfig({
    ...minimal,
    reasoning: { codex: { nativeSubagents: false, targets } },
  });

  assert.deepEqual(problems, [
    'reasoning.codex has unrecognized key "nativeSubagents". Valid keys: sandbox, nativeSubagentsOnly, targets (diff against config.sample.jsonc).',
  ]);

  const dupProblems = validateConfig({
    reasoning: {
      claude: { targets },
      "claude-code": { targets },
    },
  });

  assert.match(
    dupProblems.join(" "),
    /duplicate platform "claude" \(keys "claude" and "claude-code" normalize to the same platform\)/u
  );

  const effortProblems = validateConfig({
    reasoning: {
      codex: { targets: [{ low: { model: "m", effort: " " } }] },
    },
  });

  assert.match(effortProblems.join(" "), /omit it for the platform default/u);
});

// SECTION: Removed keys

test("read-commands is an unrecognized top-level key", () => {
  const problems = validateConfig({ ...minimal, "read-commands": ["rg"] });

  assert.equal(problems.length, 1);
  assert.match(
    problems[0] ?? "",
    /Unrecognized top-level key "read-commands"/u
  );
  assert.doesNotMatch(problems[0] ?? "", /Valid tables: [^(]*read-commands/u);
});

// SECTION: Pricing override

test("pricing override is a known table that validation never inspects", () => {
  for (const pricing of [
    { "lmstudio/*": { rates: { input: 0, output: 0 } } },
    { bad: 5 },
    "x",
    7,
  ]) {
    assert.deepEqual(validateConfig({ ...minimal, pricing }), []);
  }

  const files = new Map([
    [
      path.join("/s", "config.jsonc"),
      JSON.stringify({ ...minimal, pricing: { a: 1 } }),
    ],
  ]);

  assert.deepEqual(
    loadConfig("/s", (file) => files.get(file) ?? null).config["pricing"],
    { a: 1 }
  );

  const unset = new Map([
    [path.join("/s", "config.jsonc"), JSON.stringify(minimal)],
  ]);

  assert.equal(
    "pricing" in loadConfig("/s", (file) => unset.get(file) ?? null).config,
    false
  );
});

// SECTION: Platform aliases and shared candidate reader

test("every platform alias canonicalizes to its platform in reasoning keys", () => {
  const targets = [{ low: { model: "m" } }];

  const aliases = {
    antigravity: "agy",
    claudecode: "claude",
    "claude-code": "claude",
    "github-copilot": "copilot",
    "openai-codex": "codex",
    "Claude-Code": "claude",
    OPENCODE: "opencode",
  } satisfies Record<string, string>;

  for (const [alias, platform] of Object.entries(aliases)) {
    assert.deepEqual(
      validateConfig({ reasoning: { [alias]: { targets } } }),
      [],
      alias
    );

    assert.match(
      validateConfig({
        reasoning: { [platform]: { targets }, [alias]: { targets } },
      }).join(" "),
      new RegExp(`duplicate platform "${platform}"`, "u"),
      alias
    );
  }

  assert.match(
    validateConfig({ reasoning: { gemini: { targets } } }).join(" "),
    /unknown platform "gemini" \(expected claude, agy, copilot, opencode, codex\)/u
  );
});

test("sandbox is accepted only for sandboxed platforms, aliases included", () => {
  const targets = [{ low: { model: "m" } }];

  for (const key of [
    "claude",
    "claude-code",
    "copilot",
    "github-copilot",
    "opencode",
    "codex",
    "openai-codex",
  ]) {
    assert.deepEqual(
      validateConfig({ reasoning: { [key]: { sandbox: false, targets } } }),
      [],
      key
    );
  }

  for (const key of ["agy", "antigravity"]) {
    assert.match(
      validateConfig({
        reasoning: { [key]: { sandbox: false, targets } },
      }).join(" "),
      /sandbox is not supported for agy/u,
      key
    );
  }
});

test("candidate reader returns the first existing candidate and reports a seen file", () => {
  const files = new Map([
    [path.join("/s", "config.local.jsonc"), '{ "phases": { "a": 1 } }'],
    [path.join("/s", "config.jsonc"), '{ "phases": { "b": 2 } }'],
  ]);

  const local = loadCandidateConfig("/s", (file) => files.get(file) ?? null);

  assert.ok(local.ok);
  assert.equal(local.path, path.join("/s", "config.local.jsonc"));

  const fallback = loadCandidateConfig("/s", (file) =>
    file.endsWith("config.jsonc") ? (files.get(file) ?? null) : null
  );

  assert.ok(fallback.ok);
  assert.equal(fallback.path, path.join("/s", "config.jsonc"));
});

test("candidate reader separates a missing config from a faulty one", () => {
  const missing = loadCandidateConfig("/s", () => null);

  assert.equal(missing.ok, false);
  assert.equal(missing.ok ? "" : missing.path, null);
  assert.match(missing.ok ? "" : missing.message, /Config file not found/u);

  const unparsable = loadCandidateConfig("/s", (file) =>
    file.endsWith("config.jsonc") ? "{" : null
  );

  assert.equal(unparsable.ok, false);
  assert.equal(
    unparsable.ok ? null : unparsable.path,
    path.join("/s", "config.jsonc")
  );

  const unreadable = loadCandidateConfig("/s", (file) => {
    if (file.endsWith("config.local.jsonc")) {
      throw Object.assign(new Error("EACCES: denied"), { code: "EACCES" });
    }

    return null;
  });

  assert.equal(unreadable.ok, false);
  assert.equal(
    unreadable.ok ? null : unreadable.path,
    path.join("/s", "config.local.jsonc")
  );
  assert.match(unreadable.ok ? "" : unreadable.message, /EACCES/u);
});

const wrapUpProblems = (wrapUp: JsonValue) =>
  validateConfig({
    ...minimal,
    phases: {
      "code-review": {
        targets: { low: 1 },
        rounds: { low: 1 },
        wrapUp,
      },
    },
  });

test("config accepts a per-level phase wrapUp and names an invalid one", () => {
  const entry = { floorMs: 5, softCapMs: 5 };

  for (const wrapUp of [
    false,
    { high: false },
    { medium: { ...entry, peerGraceFactor: 0.5, peerGraceMinMs: 0 } },
  ]) {
    assert.deepEqual(wrapUpProblems(wrapUp), []);
  }

  for (const wrapUp of [
    true,
    {},
    { turbo: entry },
    { low: true },
    { low: { floorMs: 5 } },
    { low: { floorMs: 0, softCapMs: 5 } },
    { low: { floorMs: 6, softCapMs: 5 } },
    { low: { ...entry, peerGraceFactor: 0 } },
    { low: { ...entry, peerGraceMinMs: -1 } },
    { low: { ...entry, extra: 1 } },
  ]) {
    const problems = wrapUpProblems(wrapUp);

    assert.equal(problems.length, 1, JSON.stringify(wrapUp));
    assert.match(problems[0] ?? "", /^phases\.code-review\.wrapUp/u);
  }
});
