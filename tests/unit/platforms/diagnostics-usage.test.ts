import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { currentOs } from "../../../skills/dispatch/scripts/lib/platform.ts";
import {
  agy as agyHost,
  agyUsage,
  normalizeAgyModelEffort,
  decodeAgyGenMetadata,
  readAgySqliteGenMetadata,
} from "../../../skills/dispatch/scripts/lib/usage/agy.ts";
import {
  dispatchRoleOf,
  launchDigest,
} from "../../../skills/dispatch/scripts/lib/usage/dispatch-role.ts";
import { readHostUsage } from "../../../skills/dispatch/scripts/lib/usage/index.ts";
import type { HostUsageAdapter } from "../../../skills/dispatch/scripts/lib/usage/rows.ts";
import { agy } from "../../../skills/dispatch/scripts/platforms/agy.ts";
import { claude } from "../../../skills/dispatch/scripts/platforms/claude.ts";
import { codex } from "../../../skills/dispatch/scripts/platforms/codex.ts";
import { copilot } from "../../../skills/dispatch/scripts/platforms/copilot.ts";
import { opencode } from "../../../skills/dispatch/scripts/platforms/opencode.ts";
import type { OsEnv } from "../../../skills/dispatch/scripts/platforms/types.ts";
import { observeTool } from "../../../skills/dispatch/scripts/toolkit/diagnostics-capture.ts";
import { sessionFacts } from "../../../skills/dispatch/scripts/toolkit/diagnostics.ts";
import { sanitizeFacts } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-gates.ts";
import { buildGenMetadataBlob } from "../../helpers/agy-blob.ts";
import { delegateRequest } from "../../helpers/delegate-request.ts";
import { defined } from "../../helpers/guards.ts";
import { lines, query, usageFs } from "../../helpers/usage-fs.ts";
import { sessionFixture } from "../toolkit/helpers/session.ts";

test("Copilot platform collection uses proven session identity", () => {
  // eslint-disable-next-line eslint/no-shadow -- fixture-local name intentionally mirrors the outer contract.
  const fs = usageFs({
    "/home/.copilot/session-state/proven/events.jsonl": lines({
      type: "session.usage_record",
      timestamp: new Date(1000).toISOString(),
      data: {
        usage: {
          accounting: {
            sourceSessionId: "source",
            sequence: 1,
            usageId: "usage",
          },
          model: "custom/model",
          reasoningEffort: "max",
          inputTokens: 100,
          cacheReadTokens: 10,
          cacheWriteTokens: 20,
          outputTokens: 10,
        },
      },
    }),
  });

  const context = {
    mode: "cli" as const,
    osEnv: {
      os: "linux" as const,
      arch: "x64",
      wsl: false,
      bubblewrap: true,
      argvLimit: 10_000,
      home: "/home",
      path: [],
      pathExt: [],
    },
    env: { COPILOT_AGENT_SESSION_ID: "inherited" },
    launchStartMs: 0,
    launchEndMs: 2000,
    transcripts: { fs, budget: { remaining: 10_000 } },
  };

  assert.equal(
    defined(copilot.sessionUsage)("Session ID: proven", context)?.usage,
    undefined
  );
  assert.deepEqual(fs.reads, []);

  const result = defined(copilot.sessionUsage)("", {
    ...context,
    sessionId: "proven",
  });

  assert.equal(result?.usage?.input, 70);
  assert.equal(result?.usage?.actualEffort, "max");
  assert.deepEqual(result?.usage?.actualModels, ["custom/model"]);
});

interface RawFixture {
  cliVersion: string;
  stdout: string;
}

const rawFixtures = new Map<string, RawFixture>([
  [
    "codex",
    JSON.parse(
      fs.readFileSync(
        new URL("fixtures/diagnostics-codex.json", import.meta.url),
        "utf-8"
      )
    ),
  ],
  [
    "claude",
    JSON.parse(
      fs.readFileSync(
        new URL("fixtures/diagnostics-claude.json", import.meta.url),
        "utf-8"
      )
    ),
  ],
]);

const fixture = (platform: string) => {
  const base = defined(rawFixtures.get(platform));

  return { cliVersion: base.cliVersion, stdout: base.stdout };
};

test("Codex completed turn maps token usage to uncached input", () => {
  const f = fixture("codex");
  const result = defined(codex.usage)(f.stdout);

  assert.deepEqual(result, {
    input: 54_559,
    output: 1468,
    scope: "invocation",
    provenance: "codex.turn.completed",
    inputSemantics: "uncached",
    cacheRead: 221_056,
    cacheWrite: 0,
    reasoning: 70,
  });
});

test("repeated completed summaries never add counters", () => {
  const f = fixture("codex");
  assert.deepEqual(
    defined(codex.usage)(`${f.stdout}\n${f.stdout}`),
    defined(codex.usage)(f.stdout)
  );
});

test("malformed or truncated structured output is unavailable", () => {
  for (const p of [codex, claude]) {
    for (const raw of [
      "text only",
      "{",
      '{"type":"result","usage":{"input_tokens":-1,"output_tokens":1}}',
    ]) {
      assert.equal(defined(p.usage)(raw), undefined);
    }
  }
});

test("Claude whole-tree thinking counters remain separate and reject unsafe sums", () => {
  // eslint-disable-next-line typescript/no-unsafe-assignment -- fixture/mock boundary: values are validated by helpers before use.
  const event = JSON.parse(fixture("claude").stdout);
  // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- fixture/mock boundary: values are validated by helpers before use.
  const model = defined(Object.keys(event.modelUsage)[0]);
  // eslint-disable-next-line typescript/no-unsafe-member-access -- fixture/mock boundary: values are validated by helpers before use.
  event.modelUsage[model].thinkingTokens = 4;
  // eslint-disable-next-line typescript/no-unsafe-member-access -- fixture/mock boundary: values are validated by helpers before use.
  event.modelUsage.second = {
    inputTokens: 1,
    outputTokens: 2,
    thinkingTokens: 7,
  };
  const parsed = defined(claude.usage)(JSON.stringify(event));
  assert.equal(parsed?.reasoning, 11);
  assert.equal(parsed?.models?.[model]?.reasoning, 4);
  assert.equal(parsed?.models?.["second"]?.reasoning, 7);
  // eslint-disable-next-line typescript/no-unsafe-member-access -- fixture/mock boundary: values are validated by helpers before use.
  event.modelUsage.second.thinkingTokens = Number.MAX_SAFE_INTEGER;
  assert.equal(defined(claude.usage)(JSON.stringify(event)), undefined);
});

test("Claude modelUsage keeps per-model counters beside the aggregate; Codex reports none", () => {
  const f = fixture("claude");
  const base = defined(claude.usage)(f.stdout);

  assert.equal(base?.input, 2759);
  assert.equal(base?.actualModels?.[0], "claude-haiku-4-5-20251001");
  assert.equal(base?.inputSemantics, "uncached");

  // eslint-disable-next-line typescript/no-unsafe-assignment -- fixture/mock boundary: values are validated by helpers before use.
  const event = JSON.parse(f.stdout);
  // eslint-disable-next-line typescript/no-unsafe-member-access -- fixture/mock boundary: values are validated by helpers before use.
  event.modelUsage["claude-opus-4-1"] = {
    inputTokens: 10,
    outputTokens: 20,
    cacheReadInputTokens: 30,
    cacheCreationInputTokens: 40,
  };
  const result = defined(claude.usage)(JSON.stringify(event));
  assert.deepEqual(result?.models, {
    "claude-haiku-4-5-20251001": {
      input: 2759,
      output: 16,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 0,
    },
    "claude-opus-4-1": { input: 10, output: 20, cacheRead: 30, cacheWrite: 40 },
  });
  assert.equal(result?.input, 2769);
  assert.equal(
    defined(codex.usage)(fixture("codex").stdout)?.models,
    undefined
  );
});

test("agy usage maps the print JSON usage block to uncached counters", () => {
  // Shape of a recorded agy `--output-format json` envelope; counts are synthetic.
  const stdout = JSON.stringify({
    conversation_id: "c1",
    status: "success",
    response: "ok",
    duration_seconds: 12,
    num_turns: 3,
    usage: {
      input_tokens: 364,
      output_tokens: 45,
      thinking_tokens: 39,
      cache_read_tokens: 7824,
      total_tokens: 409,
    },
  });

  assert.deepEqual(agy.usage?.(stdout), {
    input: 364,
    output: 45,
    cacheRead: 7824,
    reasoning: 39,
    scope: "invocation",
    provenance: "agy.usage",
    inputSemantics: "uncached",
    reasoningInOutput: true,
  });

  for (const raw of [
    "text only",
    "{",
    '{"usage":{"input_tokens":-1,"output_tokens":1}}',
  ]) {
    assert.equal(agy.usage?.(raw), undefined);
  }
});

const opencodeProbe = fs.readFileSync(
  new URL("fixtures/opencode-format-json.jsonl", import.meta.url),
  "utf-8"
);

test("opencode json usage parses probe fixture", () => {
  // Copy of the sanitized live probe: `tokens.input` excludes cache reads (installed v2.2.5 maps
  // nonCachedInputTokens to input and cache.read to cacheReadInputTokens).
  assert.deepEqual(opencode.usage?.(opencodeProbe), {
    input: 1491,
    output: 8,
    reasoning: 40,
    cacheRead: 70,
    cacheWrite: 0,
    scope: "invocation",
    provenance: "opencode.step.finish",
    inputSemantics: "uncached",
    reasoningInOutput: false,
  });
});

const codexStarted = () => JSON.stringify({ type: "turn.started" });

const codexCompleted = (input: number, output: number) =>
  JSON.stringify({
    type: "turn.completed",
    usage: {
      input_tokens: input,
      output_tokens: output,
      cached_input_tokens: 0,
      cache_write_input_tokens: 0,
      reasoning_output_tokens: 0,
    },
  });

test("codex sums distinct turns with uncached input", () => {
  const usage = defined(codex.usage)(
    [
      codexStarted(),
      codexCompleted(100, 10),
      codexStarted(),
      codexCompleted(200, 20),
    ].join("\n")
  );

  assert.deepEqual(usage, {
    input: 300,
    output: 30,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    scope: "invocation",
    provenance: "codex.turn.completed",
    inputSemantics: "uncached",
  });

  const equalTurns = defined(codex.usage)(
    [
      codexStarted(),
      codexCompleted(100, 10),
      codexStarted(),
      codexCompleted(100, 10),
    ].join("\n")
  );

  assert.equal(equalTurns?.input, 200);
  assert.equal(equalTurns?.output, 20);
});

const makeOsEnv = (home: string) => ({
  os: currentOs().os,
  arch: "x64",
  wsl: false,
  bubblewrap: false,
  argvLimit: 100_000,
  home,
  path: [],
  pathExt: [],
});

// eslint-disable-next-line eslint/complexity -- scenario matrix test keeps all cases in one place.
test("agy model and effort normalization and gen_metadata attribution", () => {
  // 1. normalizeAgyModelEffort
  // display-name effort precedence over rawEffort and rawModel suffix
  assert.deepEqual(
    normalizeAgyModelEffort(
      "gemini-3.8-flash-low",
      "high",
      "Gemini 3.8 Flash (Medium)"
    ),
    {
      model: "gemini-3.8-flash",
      effort: "medium",
    }
  );
  assert.deepEqual(
    normalizeAgyModelEffort("gemini-3.8-flash-low", "high", "Gemini 3.8 Flash"),
    {
      model: "gemini-3.8-flash",
      effort: "high",
    }
  );
  assert.deepEqual(
    normalizeAgyModelEffort("gemini-3.8-flash-low", null, "Gemini 3.8 Flash"),
    {
      model: "gemini-3.8-flash",
      effort: "low",
    }
  );
  assert.deepEqual(normalizeAgyModelEffort("gemini-3.8-flash", null, null), {
    model: "gemini-3.8-flash",
    effort: null,
  });

  // backend suffixes -trial, -tiered, -control, -n
  assert.deepEqual(normalizeAgyModelEffort("gemini-4-argon-trial"), {
    model: "gemini-4-argon",
    effort: null,
  });
  assert.deepEqual(normalizeAgyModelEffort("gemini-3.8-flash-tiered"), {
    model: "gemini-3.8-flash",
    effort: null,
  });
  assert.deepEqual(normalizeAgyModelEffort("gemini-3.8-flash-control"), {
    model: "gemini-3.8-flash",
    effort: null,
  });
  assert.deepEqual(normalizeAgyModelEffort("gemini-3.8-flash-n"), {
    model: "gemini-3.8-flash",
    effort: null,
  });

  // Claude / Gemini / GPT-OSS naming
  assert.deepEqual(
    normalizeAgyModelEffort("c0", "low", "Claude Opus 5.5 (Low)"),
    {
      model: "claude-opus-5-5",
      effort: "low",
    }
  );
  assert.deepEqual(
    normalizeAgyModelEffort(null, null, "Gemini 4 Argon (Medium)"),
    {
      model: "gemini-4-argon",
      effort: "medium",
    }
  );
  assert.deepEqual(normalizeAgyModelEffort(null, null, "GPT-OSS 120B (High)"), {
    model: "gpt-oss-120b",
    effort: "high",
  });
  // rawModel containing display name with parenthesized effort
  assert.deepEqual(normalizeAgyModelEffort("Gemini 4 Argon (Medium)"), {
    model: "gemini-4-argon",
    effort: "medium",
  });

  // 2. decodeAgyGenMetadata
  const blob = buildGenMetadataBlob({
    input: 1200,
    output: 80,
    cacheRead: 300,
    reasoning: 50,
    modelSlug: "gemini-4-argon-trial",
    displayName: "Gemini 4 Argon (Medium)",
    lastStepIndex: 42,
    unknownField: true,
  });

  const decoded = decodeAgyGenMetadata(blob);
  assert.deepEqual(decoded, {
    model: "gemini-4-argon",
    effort: "medium",
    hasDisplayName: true,
    lastStepIndex: 42,
    input: 1200,
    output: 80,
    cacheRead: 300,
    reasoning: 50,
  });

  // non-throwing on truncated or malformed buffers
  assert.doesNotThrow(() => decodeAgyGenMetadata(blob.subarray(0, 15)));
  assert.doesNotThrow(() =>
    decodeAgyGenMetadata(new Uint8Array([0xff, 0xff, 0xff]))
  );
  assert.deepEqual(decodeAgyGenMetadata(new Uint8Array(0)), {
    model: null,
    effort: null,
  });
  // varint negative/overflow does not hang
  assert.deepEqual(
    decodeAgyGenMetadata(new Uint8Array([0x0a, 0xfa, 0xff, 0xff, 0xff, 0x0f])),
    {
      model: null,
      effort: null,
    }
  );

  // 3. readAgySqliteGenMetadata
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-usage-test-"));

  try {
    const dbPath = path.join(tmpDir, "test.db");
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE gen_metadata (idx INTEGER, data BLOB)");

    const insertStmt = db.prepare(
      "INSERT INTO gen_metadata (idx, data) VALUES (?, ?)"
    );

    insertStmt.run(0, blob);
    db.close();

    const readBlobs = readAgySqliteGenMetadata(dbPath);
    assert.equal(readBlobs?.length, 1);
    assert.deepEqual(readBlobs[0], blob);

    // 64 MiB MAX_FILE_BYTES cap
    assert.equal(readAgySqliteGenMetadata(dbPath, { maxBytes: 10 }), null);
    assert.throws(
      () =>
        readAgySqliteGenMetadata(dbPath, { maxBytes: 10, throwOnError: true }),
      /maxBytes/u
    );

    // 4. agy.usage with context and profile resolution
    const tempHome = path.join(tmpDir, "home");

    const cliConvDir = path.join(
      tempHome,
      ".gemini",
      "antigravity-cli",
      "conversations"
    );

    fs.mkdirSync(cliConvDir, { recursive: true });

    // multi-turn DB: turn 0 has effort, turn 1 has no effort
    const conv1Id = "c1-multi";
    const conv1Path = path.join(cliConvDir, `${conv1Id}.db`);
    const db1 = new DatabaseSync(conv1Path);
    db1.exec("CREATE TABLE gen_metadata (idx INTEGER, data BLOB)");

    const insert1 = db1.prepare(
      "INSERT INTO gen_metadata (idx, data) VALUES (?, ?)"
    );

    const turn0 = buildGenMetadataBlob({
      input: 100,
      output: 10,
      displayName: "Gemini 4 Argon (High)",
      modelSlug: "gemini-4-argon",
    });

    const turn1 = buildGenMetadataBlob({
      input: 264,
      output: 35,
      displayName: "Gemini 4 Argon",
      modelSlug: "gemini-4-argon",
    });

    insert1.run(0, turn0);
    insert1.run(1, turn1);
    db1.close();

    const stdout1 = JSON.stringify({
      conversation_id: conv1Id,
      usage: {
        input_tokens: 364,
        output_tokens: 45,
        thinking_tokens: 39,
        cache_read_tokens: 7824,
      },
    });

    const parsed1 = agy.usage?.(stdout1, {
      mode: "cli",
      osEnv: makeOsEnv(tempHome),
      env: { ANTIGRAVITY_APP_DATA_DIR: "/other/host/dir" },
    });

    assert.deepEqual(parsed1, {
      input: 364,
      output: 45,
      cacheRead: 7824,
      reasoning: 39,
      reasoningInOutput: true,
      scope: "invocation",
      provenance: "agy.usage",
      inputSemantics: "uncached",
      actualModels: ["gemini-4-argon"],
      models: {
        "gemini-4-argon": {
          input: 364,
          output: 45,
          cacheRead: 7824,
          reasoning: 39,
        },
      },
      // turn 1 had Tag 1.21 without effort!
      actualEffort: null,
    });

    // DB where Tag 1.21 is absent
    const conv2Id = "c2-no-display";
    const conv2Path = path.join(cliConvDir, `${conv2Id}.db`);
    const db2 = new DatabaseSync(conv2Path);
    db2.exec("CREATE TABLE gen_metadata (idx INTEGER, data BLOB)");

    const insert2 = db2.prepare(
      "INSERT INTO gen_metadata (idx, data) VALUES (?, ?)"
    );

    insert2.run(
      0,
      buildGenMetadataBlob({
        input: 50,
        output: 5,
        modelSlug: "gemini-3.8-flash",
      })
    );
    db2.close();

    const stdout2 = JSON.stringify({
      conversation_id: conv2Id,
      usage: { input_tokens: 50, output_tokens: 5 },
    });

    const parsed2 = agy.usage?.(stdout2, {
      mode: "cli",
      osEnv: makeOsEnv(tempHome),
      env: {},
    });

    assert.equal(parsed2?.actualEffort, undefined);
    assert.deepEqual(parsed2?.actualModels, ["gemini-3.8-flash"]);

    // Envelope model/effort fallback when DB is absent
    const stdoutEnv = JSON.stringify({
      conversation_id: "c-no-db",
      model: "gemini-3.8-flash-tiered",
      effort: "high",
      usage: { input_tokens: 20, output_tokens: 5 },
    });

    const parsedEnv = agy.usage?.(stdoutEnv, {
      mode: "cli",
      osEnv: makeOsEnv(tempHome),
      env: {},
    });

    assert.deepEqual(parsedEnv, {
      input: 20,
      output: 5,
      scope: "invocation",
      provenance: "agy.usage.envelope",
      inputSemantics: "uncached",
      reasoningInOutput: true,
      actualModels: ["gemini-3.8-flash"],
      actualEffort: "high",
      models: {
        "gemini-3.8-flash": { input: 20, output: 5 },
      },
    });

    // Envelope with display name and per-model usage when DB is absent
    const stdoutEnvModels = JSON.stringify({
      conversation_id: "c-models-env",
      model: "Gemini 4 Argon (Medium)",
      usage: { input_tokens: 300, output_tokens: 40 },
      models: {
        "Gemini 4 Argon (Medium)": { input_tokens: 200, output_tokens: 30 },
        "gemini-3.8-flash": { input_tokens: 100, output_tokens: 10 },
      },
    });

    const parsedEnvModels = agy.usage?.(stdoutEnvModels, {
      mode: "cli",
      osEnv: makeOsEnv(tempHome),
      env: {},
    });

    assert.deepEqual(parsedEnvModels?.actualModels, [
      "gemini-4-argon",
      "gemini-3.8-flash",
    ]);
    assert.equal(parsedEnvModels?.actualEffort, "medium");
    assert.equal(parsedEnvModels?.models?.["gemini-4-argon"]?.input, 200);

    // Envelope models map keys accumulate counters across identical slugs and infer key effort
    const stdoutCollision = JSON.stringify({
      conversation_id: "c-collision",
      usage: { input_tokens: 300, output_tokens: 40 },
      models: {
        "Gemini 4 Argon (Low)": { input_tokens: 150, output_tokens: 20 },
        "Gemini 4 Argon (High)": { input_tokens: 150, output_tokens: 20 },
      },
    });

    const parsedCollision = agy.usage?.(stdoutCollision, {
      mode: "cli",
      osEnv: makeOsEnv(tempHome),
      env: {},
    });

    assert.deepEqual(parsedCollision?.actualModels, ["gemini-4-argon"]);
    assert.equal(parsedCollision?.actualEffort, null);
    assert.equal(parsedCollision?.models?.["gemini-4-argon"]?.input, 300);

    // Consensus key effort when all model keys agree
    const stdoutAgree = JSON.stringify({
      conversation_id: "c-agree",
      usage: { input_tokens: 300, output_tokens: 40 },
      models: {
        "Gemini 4 Argon (Medium)": { input_tokens: 150, output_tokens: 20 },
        "Gemini 3.8 Flash (Medium)": { input_tokens: 150, output_tokens: 20 },
      },
    });

    const parsedAgree = agy.usage?.(stdoutAgree, {
      mode: "cli",
      osEnv: makeOsEnv(tempHome),
      env: {},
    });

    assert.deepEqual(parsedAgree?.actualModels, [
      "gemini-4-argon",
      "gemini-3.8-flash",
    ]);
    assert.equal(parsedAgree?.actualEffort, "medium");

    // Traversal conversation_id rejection
    const stdoutTraversal = JSON.stringify({
      conversation_id: "../../x",
      usage: { input_tokens: 10, output_tokens: 2 },
    });

    const parsedTraversal = agy.usage?.(stdoutTraversal, {
      mode: "cli",
      osEnv: makeOsEnv(tempHome),
      env: {},
    });

    assert.equal(parsedTraversal?.actualModels, undefined);
    assert.equal(parsedTraversal?.actualEffort, undefined);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("delegate session id extraction across platforms and agy budget skip", () => {
  const osEnv: OsEnv = {
    os: currentOs().os,
    arch: "x64",
    wsl: false,
    bubblewrap: false,
    argvLimit: 100_000,
    home: "/home",
    path: [],
    pathExt: [],
  };

  const startMs = Date.parse("2026-11-14T08:00:10.500Z");
  const endMs = Date.parse("2026-11-14T08:00:20.000Z");

  // Claude session_id
  const claudeFile = "/home/.claude/projects/-repo/c-sess-1.jsonl";

  const claudeFs = usageFs({
    [claudeFile]: lines({
      type: "assistant",
      timestamp: "2026-11-14T08:00:12.100Z",
      message: {
        id: "m1",
        model: "claude-haiku-5-5",
        usage: { input_tokens: 15, output_tokens: 3 },
      },
    }),
  });

  const claudeRes = claude.sessionUsage?.(
    JSON.stringify({ type: "result", session_id: "c-sess-1", result: "ok" }),
    {
      mode: "cli",
      osEnv,
      env: {},
      cwd: "/repo",
      launchStartMs: startMs,
      launchEndMs: endMs,
      transcripts: { fs: claudeFs, budget: { remaining: 100_000 } },
    }
  );

  assert.equal(claudeRes?.complete, true);
  assert.equal(claudeRes?.usage?.input, 15);

  // Codex thread.started.thread_id
  const codexFile =
    "/home/.codex/sessions/2026/11/14/rollout-2026-11-14T08-00-00-x-sess-1.jsonl";

  const codexFs = usageFs(
    {
      [codexFile]: lines(
        {
          type: "turn_context",
          payload: { model: "gpt-6.1-terra", effort: "high" },
        },
        {
          type: "event_msg",
          timestamp: "2026-11-14T08:00:12.100Z",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: { total_tokens: 25 },
              last_token_usage: { input_tokens: 20, output_tokens: 5 },
            },
          },
        }
      ),
    },
    { [codexFile]: startMs }
  );

  const codexRes = codex.sessionUsage?.(
    lines({ type: "thread.started", thread_id: "x-sess-1" }),
    {
      mode: "cli",
      osEnv,
      env: {},
      launchStartMs: startMs,
      launchEndMs: endMs,
      transcripts: { fs: codexFs, budget: { remaining: 100_000 } },
    }
  );

  assert.equal(codexRes?.complete, true);
  assert.equal(codexRes?.usage?.input, 20);

  // OpenCode sessionID
  const opencodeFs = {
    ...usageFs({}),
    opencodeMessages: () => ({
      messages: [
        {
          sessionId: "ses_0",
          depth: 0,
          createdMs: startMs + 1000,
          model: "opencode-go/m1",
          effort: "low",
          input: 30,
          output: 6,
        },
      ],
      skipped: 0,
      truncated: null,
    }),
  };

  const opencodeRes = opencode.sessionUsage?.(
    lines({
      type: "step_finish",
      sessionID: "o-sess-1",
      part: { tokens: { input: 30, output: 6 } },
    }),
    {
      mode: "cli",
      osEnv,
      env: {},
      launchStartMs: startMs,
      launchEndMs: endMs,
      transcripts: { fs: opencodeFs, budget: { remaining: 100_000 } },
    }
  );

  assert.equal(opencodeRes?.complete, true);
  assert.equal(opencodeRes?.usage?.input, 30);

  // agy conversationId, conversation_id, conversation.id
  const agyTranscript =
    "/home/.gemini/antigravity-cli/brain/a-sess-1/.system_generated/logs/transcript.jsonl";

  const agyDb = "/home/.gemini/antigravity-cli/conversations/a-sess-1.db";

  const agyBlob = buildGenMetadataBlob({
    input: 40,
    output: 8,
    modelSlug: "gemini-4-argon",
    displayName: "Gemini 4 Argon (High)",
    lastStepIndex: 0,
  });

  const agyFs = {
    ...usageFs({
      [agyTranscript]: lines({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-14T08:00:12.100Z",
        input_tokens: 40,
        output_tokens: 8,
      }),
      [agyDb]: Buffer.from("sqlite"),
    }),
    sqliteGenMetadata: () => [agyBlob],
  };

  for (const payload of [
    { conversationId: "a-sess-1", response: "ok" },
    { conversation_id: "a-sess-1", response: "ok" },
    { conversation: { id: "a-sess-1" }, response: "ok" },
  ]) {
    const agyRes = agy.sessionUsage?.(JSON.stringify(payload), {
      mode: "cli",
      osEnv,
      env: {},
      launchStartMs: startMs,
      launchEndMs: endMs,
      transcripts: { fs: agyFs, budget: { remaining: 100_000 } },
    });

    assert.equal(agyRes?.complete, true);
    assert.equal(agyRes?.usage?.input, 40);
  }

  // agy usage skips SQLite read when budget is spent
  let sqliteCalls = 0;

  const spentAgy = agyUsage(
    JSON.stringify({
      conversation_id: "a-sess-1",
      usage: { input_tokens: 10, output_tokens: 2 },
    }),
    {
      readSqliteGenMetadata: () => {
        sqliteCalls += 1;

        return [];
      },
      budget: { remaining: 0 },
    }
  );

  assert.equal(sqliteCalls, 0);
  assert.equal(spentAgy?.input, 10);
});

test("agy fallback models omits models map on mismatched sums or undecodable model row", () => {
  const blobA = buildGenMetadataBlob({
    input: 100,
    output: 10,
    modelSlug: "gemini-4-argon",
    displayName: "Gemini 4 Argon (High)",
  });

  const blobB = buildGenMetadataBlob({
    input: 50,
    output: 5,
    modelSlug: "gemini-3.8-flash",
    displayName: "Gemini 3.8 Flash (Low)",
  });

  const blobNoModel = buildGenMetadataBlob({ input: 50, output: 5 });

  // Multi-model sums differ from envelope totals (150 != 200)
  const mismatched = agyUsage(
    JSON.stringify({
      conversation_id: "c-mismatch",
      usage: { input_tokens: 200, output_tokens: 15 },
    }),
    { readSqliteGenMetadata: () => [blobA, blobB] }
  );

  assert.deepEqual(mismatched?.actualModels, [
    "gemini-4-argon",
    "gemini-3.8-flash",
  ]);
  assert.equal(mismatched?.models, undefined);

  // One known model + one undecodable model row
  const undecodable = agyUsage(
    JSON.stringify({
      conversation_id: "c-undecodable",
      usage: { input_tokens: 150, output_tokens: 15 },
    }),
    { readSqliteGenMetadata: () => [blobA, blobNoModel] }
  );

  assert.deepEqual(undecodable?.actualModels, ["gemini-4-argon"]);
  assert.equal(undecodable?.models, undefined);
});

test("wrapUp and delegate turns/toolCalls/toolTurns survive runner -> observeTool -> sanitizeFacts without leaking session data", async () => {
  const claudeFile = "/home/.claude/projects/-repo/c-wrapup-1.jsonl";

  const osEnv: OsEnv = {
    os: currentOs().os,
    arch: "x64",
    wsl: false,
    bubblewrap: false,
    argvLimit: 100_000,
    home: "/home",
    path: [],
    pathExt: [],
  };

  const startMs = Date.parse("2026-11-14T08:00:10.500Z");
  const endMs = Date.parse("2026-11-14T08:00:20.000Z");

  const sessionRead = claude.sessionUsage?.(
    JSON.stringify({
      type: "result",
      session_id: "c-wrapup-1",
      result: "secret text",
    }),
    {
      mode: "cli",
      osEnv,
      env: {},
      cwd: "/repo",
      launchStartMs: startMs,
      launchEndMs: endMs,
      collectResponses: true,
      transcripts: {
        fs: usageFs({
          [claudeFile]: lines(
            {
              type: "assistant",
              timestamp: "2026-11-14T08:00:12.100Z",
              message: {
                id: "m1",
                model: "claude-haiku-5-5",
                content: [
                  {
                    type: "tool_use",
                    id: "tu1",
                    name: "Read",
                    input: { file_path: "/secret/private.ts" },
                  },
                ],
                usage: { input_tokens: 15, output_tokens: 3 },
              },
            },
            {
              type: "assistant",
              timestamp: "2026-11-14T08:00:13.100Z",
              message: {
                id: "m2",
                model: "claude-haiku-5-5",
                content: [{ type: "text", text: "secret transcript answer" }],
                usage: { input_tokens: 20, output_tokens: 5 },
              },
            }
          ),
        }),
        budget: { remaining: 100_000 },
      },
    }
  );

  assert.equal(sessionRead?.complete, true);
  const f = sessionFixture({ memory: true });

  try {
    const skill = path.join(f.root, "skill");
    fs.mkdirSync(skill, { recursive: true });
    fs.writeFileSync(
      path.join(skill, "config.jsonc"),
      JSON.stringify({ diagnostics: true })
    );
    f.deps.skillRoot = skill;
    f.deps.delegate = async () => {
      await Promise.resolve();

      return {
        outcome: {
          status: "ok",
          text: "done",
          sessionId: "c-wrapup-1",
        },
        invocations: [
          {
            platform: "claude",
            model: "claude-haiku-5-5",
            effort: null,
            mode: "cli",
            launched: true,
            outcome: "ok",
            wrapUp: true,
            ...(sessionRead?.usage && { usage: sessionRead.usage }),
            ...(sessionRead?.responses && { responses: sessionRead.responses }),
          },
        ],
      };
    };

    const observer = defined(
      observeTool(f.session, "delegate", "run", undefined, f.deps)
    );

    await observer.deps.delegate(
      "claude",
      delegateRequest({
        logPath: path.join(f.session, "logs", "claude[0].log"),
      }),
      "cli"
    );
    observer.finish({ ok: true, exit: 0, summary: "done", value: null });

    const facts = sanitizeFacts(
      sessionFacts(f.session, { records: [], lastSeq: 0 }, "complete")
    );

    const inv = defined(facts.invocations[0]);
    assert.equal(inv.wrapUp, true);
    assert.deepEqual(
      [inv.usage?.turns, inv.usage?.toolCalls, inv.usage?.toolTurns],
      [2, 1, 1]
    );
    assert.deepEqual(
      [
        inv.usage?.models?.["claude-haiku-5-5#"]?.turns,
        inv.usage?.models?.["claude-haiku-5-5#"]?.toolCalls,
        inv.usage?.models?.["claude-haiku-5-5#"]?.toolTurns,
      ],
      [2, 1, 1]
    );
    assert.deepEqual(
      [inv.responses?.[0]?.toolCalls, inv.responses?.[0]?.toolTurns],
      [1, 1]
    );
    assert.doesNotMatch(
      JSON.stringify(facts),
      /c-wrapup-1|secret|private\.ts/u
    );
  } finally {
    f.cleanup();
  }
});

interface CacheCreation {
  ephemeral_5m_input_tokens: number;
  ephemeral_1h_input_tokens: number;
}

const claudeModel = (
  cacheWrite: number,
  nested: Record<string, CacheCreation | Record<string, number>> = {}
) => ({
  inputTokens: 1,
  outputTokens: 1,
  cacheCreationInputTokens: cacheWrite,
  ...nested,
});

const ttl = (fiveMinutes: number, oneHour: number): CacheCreation => ({
  ephemeral_5m_input_tokens: fiveMinutes,
  ephemeral_1h_input_tokens: oneHour,
});

/** The 5m and 1h cache-write counters of the aggregate and then of each model, in model order. */
const ttlSplits = (
  modelUsage: Record<string, ReturnType<typeof claudeModel>>,
  split: CacheCreation
) => {
  const usage = defined(claude.usage)(
    JSON.stringify({
      type: "result",
      usage: { cache_creation: split },
      modelUsage,
    })
  );

  return [
    [usage?.cacheWrite5m, usage?.cacheWrite1h],
    ...Object.keys(modelUsage).map((name) => [
      usage?.models?.[name]?.cacheWrite5m,
      usage?.models?.[name]?.cacheWrite1h,
    ]),
  ];
};

test("Claude modelUsage inherits the per-TTL cache-write split only from a matching single-model usage", () => {
  assert.deepEqual(ttlSplits({ solo: claudeModel(20) }, ttl(12, 8)), [
    [12, 8],
    [12, 8],
  ]);

  assert.deepEqual(ttlSplits({ solo: claudeModel(20) }, ttl(10, 8)), [
    [undefined, undefined],
    [undefined, undefined],
  ]);

  assert.deepEqual(
    ttlSplits({ one: claudeModel(12), two: claudeModel(8) }, ttl(12, 8)),
    [
      [undefined, undefined],
      [undefined, undefined],
      [undefined, undefined],
    ]
  );

  assert.deepEqual(
    ttlSplits(
      {
        one: claudeModel(12, {
          cacheCreation: {
            ephemeral5mInputTokens: 9,
            ephemeral1hInputTokens: 3,
          },
        }),
        two: claudeModel(8, { cache_creation: ttl(8, 0) }),
      },
      ttl(1, 1)
    ),
    [
      [17, 3],
      [9, 3],
      [8, 0],
    ]
  );
});

const resyncStep = (index: number, input: number, output: number) => ({
  step_index: index,
  type: "PLANNER_RESPONSE",
  created_at: new Date(1000 + index).toISOString(),
  input_tokens: input,
  output_tokens: output,
});

const genBlob = (
  lastStepIndex: number,
  input: number,
  output: number,
  model: string,
  effort: string,
  reasoning: number
) =>
  buildGenMetadataBlob({
    input,
    output,
    reasoning,
    lastStepIndex,
    modelSlug: model,
    displayName: `${model} (${effort})`,
  });

test("agy gen_metadata resync keeps later steps attributed past one mismatched step", () => {
  const id = "resync-host";

  const transcript = `/home/.gemini/antigravity/brain/${id}/.system_generated/logs/transcript.jsonl`;

  // The third blob disagrees with its step; the fourth step repeats the second step's counters.
  const blobs = [
    genBlob(0, 10, 1, "gemini-4-argon", "High", 1),
    genBlob(2, 20, 2, "gemini-3.8-flash", "Low", 2),
    genBlob(4, 31, 3, "gemini-4-argon", "High", 3),
    genBlob(6, 20, 2, "gemini-3.8-pro", "Medium", 4),
    genBlob(8, 50, 5, "gemini-4-argon", "Low", 5),
  ];

  const result = agyHost.read(
    { ...query, sessionId: id, startMs: 0, endMs: 10_000 },
    {
      ...usageFs({
        [transcript]: lines(
          resyncStep(1, 10, 1),
          resyncStep(3, 20, 2),
          resyncStep(5, 30, 3),
          resyncStep(7, 20, 2),
          resyncStep(9, 50, 5)
        ),
        [`/home/.gemini/antigravity/conversations/${id}.db`]: Buffer.alloc(10),
      }),
      sqliteGenMetadata: () => blobs,
    }
  );

  assert.deepEqual(
    result.rows.map((r) => [r.model, r.effort, r.reasoning]),
    [
      ["gemini-4-argon", "high", 1],
      ["gemini-3.8-flash", "low", 2],
      ["unknown", null, undefined],
      ["gemini-3.8-pro", "medium", 4],
      ["gemini-4-argon", "low", 5],
    ]
  );
  assert.ok(result.notes?.host?.["unparsed lines"] !== undefined);
});

type AdapterRow = ReturnType<HostUsageAdapter["read"]>["rows"][number];

// A query's own session id would name the session and bypass the env lookup under test.
const { sessionId: _queryId, ...unnamedQuery } = query;

const stagedAgent = (
  actor: string,
  stage: AdapterRow["stage"],
  atMs: number,
  dispatchRole?: "verifier-lead" | "writer"
): AdapterRow => ({
  stage,
  role: "subagent",
  model: "m",
  effort: null,
  input: 10,
  output: 2,
  depth: 1,
  reasoningInOutput: false,
  turns: 1,
  atMs,
  responseActor: actor,
  ...(dispatchRole !== undefined && { dispatchRole }),
});

const stagesOf = (
  entries: readonly { stage: string; dispatchRole?: string; role: string }[]
) =>
  entries
    .map((e) => `${e.role}/${e.dispatchRole ?? "-"}/${e.stage}`)
    .toSorted();

test("verifier-lead rows fold into verification in rows and responses, and nothing else changes stage", () => {
  const result = readHostUsage(
    "claude",
    {
      ...unnamedQuery,
      env: () => "host",
      stages: [{ stage: "spec", atMs: 1000 }],
    },
    usageFs({}),
    {
      claude: {
        sessionEnv: ["CLAUDE_CODE_SESSION_ID"],
        read: () => ({
          rows: [
            stagedAgent("v", "implementation", 2000, "verifier-lead"),
            stagedAgent("v", "code review", 3000, "verifier-lead"),
            stagedAgent("v", "spec", 500, "verifier-lead"),
            stagedAgent("w", "implementation", 2000, "writer"),
            stagedAgent("u", "code review", 3000),
            { ...stagedAgent("h", "code review", 3000), role: "host" },
          ],
          response: { basis: "claude-assistant-message" },
        }),
      },
    }
  );

  assert.deepEqual(stagesOf(result.rows), [
    "host/-/code review",
    "subagent/unknown/code review",
    "subagent/verifier-lead/verification",
    "subagent/writer/implementation",
  ]);
  assert.equal(
    result.rows.find((r) => r.dispatchRole === "verifier-lead")?.input,
    30
  );
  assert.deepEqual(stagesOf(defined(result.responses)), [
    "host/-/code review",
    "subagent/unknown/code review",
    "subagent/verifier-lead/unattributed",
    "subagent/verifier-lead/verification",
    "subagent/writer/implementation",
  ]);
});

// SECTION: exclusion windows, parent launch scope and advisor rows

const stubAdapter = (rows: AdapterRow[]) => ({
  sessionEnv: ["CLAUDE_CODE_SESSION_ID"],
  read: () => ({
    rows,
    response: { basis: "claude-assistant-message" as const },
  }),
});

const readStub = (
  platform: "claude" | "codex",
  rows: AdapterRow[],
  excludeWindows: {
    platform: "claude" | "codex" | null;
    hostId: string;
    startMs: number;
    endMs: number;
  }[]
) =>
  readHostUsage(
    platform,
    {
      ...unnamedQuery,
      env: () => "host",
      stages: [{ stage: "spec", atMs: 0 }],
      excludeWindows,
    },
    usageFs({}),
    { [platform]: stubAdapter(rows) }
  );

const inputOf = (result: ReturnType<typeof readStub>) =>
  result.rows.reduce((sum, row) => sum + row.input, 0);

test("an exclusion window drops rows of its host session at both edges and keeps the rest", () => {
  const rows = [999, 1000, 1500, 2000, 2001].map((at) =>
    stagedAgent("a", "spec", at)
  );

  const window = {
    platform: "claude" as const,
    hostId: "host",
    startMs: 1000,
    endMs: 2000,
  };

  assert.equal(inputOf(readStub("claude", rows, [])), 50);
  // Rows at 999 and 2001 stay; the edges 1000 and 2000 and the row between belong to the window.
  assert.equal(inputOf(readStub("claude", rows, [window])), 20);
  assert.equal(
    inputOf(readStub("claude", rows, [{ ...window, hostId: "other" }])),
    50
  );
  assert.equal(
    inputOf(readStub("claude", rows, [{ ...window, platform: "codex" }])),
    50
  );
});

test("an exclusion window also names a descendant session by its actor id", () => {
  const rows = [
    { ...stagedAgent("child", "spec", 1500), role: "host" as const },
    stagedAgent("grandchild", "spec", 1500),
    stagedAgent("child", "spec", 3000),
  ];

  const result = readStub("codex", rows, [
    { platform: "codex", hostId: "child", startMs: 1000, endMs: 2000 },
  ]);

  // The window drops the row of the child at 1500 only; the grandchild and the later child row stay.
  assert.deepEqual(
    result.rows
      .map((row) => row.agent)
      .toSorted((a, b) => String(a).localeCompare(String(b))),
    ["subagent-1", "subagent-2"]
  );
  assert.equal(inputOf(result), 20);
});

test("a role matches a launch in the parent or own scope and nothing else", () => {
  const own = [
    {
      role: "writer" as const,
      file: launchDigest(".state/briefs/writer-1.md"),
    },
  ];

  const parent = {
    sessionName: "design-folder",
    launches: [
      {
        role: "child-orchestrator" as const,
        file: launchDigest(".state/briefs/orch.md"),
      },
    ],
  };

  const roleOf = (prompt: string) =>
    dispatchRoleOf(prompt, "inc-folder", own, parent);

  assert.equal(
    roleOf("Read design-folder/.state/briefs/orch.md"),
    "child-orchestrator"
  );
  assert.equal(roleOf("Read inc-folder/.state/briefs/writer-1.md"), "writer");
  assert.equal(roleOf("Read inc-folder/.state/briefs/orch.md"), "unknown");
  assert.equal(
    roleOf(
      "Read design-folder/.state/briefs/orch.md and inc-folder/.state/briefs/writer-1.md"
    ),
    "unknown"
  );
  // A bound design path is lower case on a case-insensitive OS; the brief path keeps its case.
  assert.equal(
    roleOf("Read DESIGN-FOLDER/.state/briefs/orch.md"),
    "child-orchestrator"
  );
  assert.equal(
    dispatchRoleOf(
      "Read design-folder/.state/briefs/orch.md",
      "inc-folder",
      own
    ),
    "unknown"
  );
});

test("codex rows label host and subagent roles and keep an advisor row apart under its parent agent", () => {
  const advisor: AdapterRow = {
    ...stagedAgent("w", "spec", 1500, "writer"),
    model: "advisor-model",
    turns: 0,
    advisor: true,
    skipResponse: true,
  };

  const result = readStub(
    "codex",
    [
      { ...stagedAgent("h", "spec", 1000), role: "host" },
      stagedAgent("w", "spec", 1400, "writer"),
      advisor,
    ],
    []
  );

  assert.deepEqual(
    result.rows
      .map((row) => [
        row.agent,
        row.model,
        row.dispatchRole,
        row.turns,
        row.advisor,
      ])
      .toSorted((a, b) => String(a[1]).localeCompare(String(b[1]))),
    [
      ["subagent-1", "advisor-model", "writer", 0, true],
      ["host-1", "m", undefined, 1, undefined],
      ["subagent-1", "m", "writer", 1, undefined],
    ]
  );
});
