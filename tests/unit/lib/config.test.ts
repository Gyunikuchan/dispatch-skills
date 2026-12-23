import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import {
  DEFAULT_WRITE_CONCURRENCY,
  parseConfig,
  parseJsonc,
  readConfig,
  stripJsonc,
} from "../../../skills/dispatch/scripts/lib/config.ts";
import type { ReadFile } from "../../../skills/dispatch/scripts/lib/config.ts";
import { isRecord } from "../../../skills/dispatch/scripts/lib/json.ts";
import type { JsonValue } from "../../../skills/dispatch/scripts/lib/json.ts";
import { writeConcurrency } from "../../../skills/dispatch/scripts/toolkit/host-config.ts";
import { defined } from "../../helpers/guards.ts";
import { memoryFs } from "../../helpers/memory-fs.ts";

const contextLimit = (entry: unknown) =>
  isRecord(entry) ? entry["context-limit"] : undefined;

const validateConfig = (value: unknown) => {
  assert.ok(isRecord(value));

  return parseConfig(value).problems;
};

/** The parsed file that `read` supplies; its problems do not matter to the caller. */
const parsedFile = (read: ReadFile) => {
  const file = readConfig("/s", read);
  assert.ok(file.state === "ok" || file.state === "invalid", file.state);

  return file;
};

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

  const local = parsedFile((file) => files.get(file) ?? null);
  assert.equal(local.path, path.join("/s", "config.local.jsonc"));
  assert.deepEqual(local.source, {
    reasoning: { claude: [] },
    coding: {},
    utility: {},
    phases: {},
  });

  const only = parsedFile((file) =>
    file.endsWith(`${path.sep}config.jsonc`) ? (files.get(file) ?? null) : null
  );

  assert.equal(only.path, path.join("/s", "config.jsonc"));
  assert.deepEqual(only.source["phases"], { x: 1 });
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
    "read-commands",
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
    assert.doesNotMatch(
      defined(retiredProblems[0]),
      new RegExp(`Valid tables:[^(]*${retired}`, "u"),
      `${retired} is not listed as a valid table`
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

  // Shipped sample limit values: 200,000 for claude and 300,000 for every other listed platform
  const sample = parseJsonc(
    fs.readFileSync(
      new URL("../../../skills/dispatch/config.sample.jsonc", import.meta.url),
      "utf-8"
    )
  );

  assert.ok(isRecord(sample));
  const utilitySample = sample["utility"];
  assert.ok(isRecord(utilitySample), "sample has utility");
  assert.equal(contextLimit(utilitySample["claude"]), 200_000);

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

  // An omitted utility or coding table is empty
  const loaded = parsedFile((file) =>
    file.endsWith("config.jsonc") ? JSON.stringify(minimal) : null
  );

  assert.deepEqual(loaded.config.utility, {});
  assert.deepEqual(loaded.config.coding, {});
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

/** The write concurrency that a config.jsonc with `text` gives; null gives no file. */
const configuredWrites = (text: string | null) => {
  const root = path.resolve("config-test-root");
  const restore = memoryFs(root);

  try {
    if (text !== null) {
      fs.writeFileSync(path.join(root, "config.jsonc"), text);
    }

    return writeConcurrency(root);
  } finally {
    restore();
  }
};

test("write-concurrency resolves to the configured value and to the default 5 when omitted", () => {
  assert.equal(DEFAULT_WRITE_CONCURRENCY, 5);
  assert.equal(
    configuredWrites(JSON.stringify({ ...minimal, "write-concurrency": 2 })),
    2
  );
  assert.equal(configuredWrites(JSON.stringify(minimal)), 5);
});

test("write-concurrency keeps the configured value when optional tables are null", () => {
  assert.equal(
    configuredWrites(
      JSON.stringify({
        ...minimal,
        "write-concurrency": 2,
        coding: null,
        phases: null,
      })
    ),
    2
  );
});

test("write-concurrency falls back to the default 5 when no config file exists", () => {
  assert.equal(configuredWrites(null), 5);
});

test("write-concurrency falls back to the default 5 for an unparsable, non-object or invalid config", () => {
  for (const text of [
    "{",
    "[]",
    JSON.stringify({ ...minimal, "write-concurrency": 0 }),
    JSON.stringify({ "write-concurrency": 2 }),
    '{"unknown":true}',
  ]) {
    assert.equal(configuredWrites(text), 5, text);
  }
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
    parsedFile((file) => files.get(file) ?? null).config.pricing,
    { a: 1 }
  );

  const unset = new Map([
    [path.join("/s", "config.jsonc"), JSON.stringify(minimal)],
  ]);

  assert.equal(
    "pricing" in parsedFile((file) => unset.get(file) ?? null).config,
    false
  );
});

// SECTION: Platform aliases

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

test("the config reader separates a missing config from a faulty one and never falls through a faulty candidate", () => {
  const missing = readConfig("/s", () => null);

  assert.ok(missing.state === "absent");
  assert.match(
    missing.message,
    /Config file not found.*config\.sample\.jsonc/u
  );

  const unparsable = readConfig("/s", (file) =>
    file.endsWith("config.jsonc") ? "{" : null
  );

  assert.ok(unparsable.state === "unreadable");
  assert.equal(unparsable.path, path.join("/s", "config.jsonc"));

  const unreadable = readConfig("/s", (file) => {
    if (file.endsWith("config.local.jsonc")) {
      throw Object.assign(new Error("EACCES: denied"), { code: "EACCES" });
    }

    return JSON.stringify(minimal);
  });

  assert.ok(unreadable.state === "unreadable");
  assert.equal(unreadable.path, path.join("/s", "config.local.jsonc"));
  assert.match(unreadable.message, /EACCES/u);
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
