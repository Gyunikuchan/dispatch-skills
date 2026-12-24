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
import { memoryFs } from "../../helpers/memory-fs.ts";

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

test("strict validation rejects an unknown key and a missing or empty reasoning table naming config.sample.jsonc; the shipped sample validates", () => {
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

  assert.match(
    validateConfig({
      ...minimal,
      coding: {
        codex: { low: { model: "m", "context-limit": 300_000 } },
      },
    }).join(" "),
    /coding\.codex\.low has unrecognized key "context-limit"/u
  );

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

    return writeConcurrency(readConfig(root));
  } finally {
    restore();
  }
};

test("write-concurrency resolves to the configured value and to the default when omitted", () => {
  assert.equal(
    configuredWrites(JSON.stringify({ ...minimal, "write-concurrency": 2 })),
    2
  );
  assert.equal(
    configuredWrites(JSON.stringify(minimal)),
    DEFAULT_WRITE_CONCURRENCY
  );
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

test("write-concurrency falls back to the default for a missing, unparsable, non-object or invalid config", () => {
  for (const text of [
    null,
    "{",
    "[]",
    JSON.stringify({ ...minimal, "write-concurrency": 0 }),
    JSON.stringify({ "write-concurrency": 2 }),
    '{"unknown":true}',
  ]) {
    assert.equal(
      configuredWrites(text),
      DEFAULT_WRITE_CONCURRENCY,
      String(text)
    );
  }
});

// SECTION: Reasoning platform unknown keys

test("a reasoning platform with an unknown key or a blank effort is a named problem", () => {
  const targets = [{ low: { model: "m" } }];

  const problems = validateConfig({
    ...minimal,
    reasoning: { codex: { bogus: false, targets } },
  });

  assert.deepEqual(problems, [
    'reasoning.codex has unrecognized key "bogus". Valid keys: sandbox, nativeSubagentsOnly, targets (diff against config.sample.jsonc).',
  ]);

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

test("a platform alias in any letter case names its platform in reasoning keys", () => {
  const targets = [{ low: { model: "m" } }];

  const aliases = {
    "claude-code": "claude",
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

  for (const key of ["claude", "openai-codex"]) {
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
    { low: { floorMs: 5 } },
    { medium: { ...entry, peerGraceFactor: 0.5, peerGraceMinMs: 0 } },
  ]) {
    assert.deepEqual(wrapUpProblems(wrapUp), []);
  }

  for (const wrapUp of [
    true,
    {},
    { turbo: entry },
    { low: true },
    { low: { softCapMs: 5 } },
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

const orderProblems = (order: JsonValue) =>
  validateConfig({
    ...minimal,
    phases: {
      "code-review": { targets: { low: 1 }, rounds: { low: 1 }, order },
    },
  });

test("config reads each phase's order and names an invalid one", () => {
  const knobs = { targets: { low: 1 }, rounds: { low: 1 } };

  const { config, problems } = parseConfig({
    ...minimal,
    phases: {
      "plan-review": { ...knobs, order: "diversity-deep" },
      "code-review": { ...knobs, order: "diversity-broad" },
    },
  });

  assert.deepEqual(problems, []);
  assert.equal(config.phases["plan-review"]?.order, "diversity-deep");
  assert.equal(config.phases["code-review"]?.order, "diversity-broad");
  assert.deepEqual(orderProblems("config-order"), []);

  for (const order of [
    "random",
    "Config-Order",
    "",
    1,
    null,
    { low: "config-order" },
  ]) {
    const invalid = orderProblems(order);

    assert.equal(invalid.length, 1, JSON.stringify(order));
    assert.match(
      invalid[0] ?? "",
      /^phases\.code-review\.order .*config-order, diversity-deep, diversity-broad/u
    );
  }
});
