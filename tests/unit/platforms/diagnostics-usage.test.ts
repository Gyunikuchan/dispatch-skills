import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import type { JsonObject } from "../../../skills/dispatch/scripts/lib/json.ts";
import { readDelegateSession } from "../../../skills/dispatch/scripts/lib/usage/delegate.ts";
import { MAX_ACTUAL_MODELS } from "../../../skills/dispatch/scripts/lib/usage/launch-usage.ts";
import { agy } from "../../../skills/dispatch/scripts/platforms/agy.ts";
import { claude } from "../../../skills/dispatch/scripts/platforms/claude.ts";
import { codex } from "../../../skills/dispatch/scripts/platforms/codex.ts";
import { copilot } from "../../../skills/dispatch/scripts/platforms/copilot.ts";
import { measureLaunch } from "../../../skills/dispatch/scripts/platforms/measure.ts";
import { opencode } from "../../../skills/dispatch/scripts/platforms/opencode.ts";
import { NEW_SESSION } from "../../../skills/dispatch/scripts/platforms/types.ts";
import type {
  Invocation,
  PlatformSpec,
} from "../../../skills/dispatch/scripts/platforms/types.ts";
import { sanitizeFacts } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-facts.ts";
import { buildGenMetadataBlob } from "../../helpers/agy-blob.ts";
import { observe } from "../../helpers/call-context.ts";
import { defined } from "../../helpers/guards.ts";
import { reportingDelegate } from "../../helpers/reporting-delegate.ts";
import { sessionFacts } from "../../helpers/session-facts.ts";
import { sessionFixture } from "../../helpers/session-world.ts";
import { slotRequest } from "../../helpers/slot-request.ts";
import { agyDb } from "../../helpers/usage-db.ts";
import { lines, usageFs } from "../../helpers/usage-fs.ts";
import { sessionReadOf } from "./helpers/runner-harness.ts";

const usageOf = (spec: PlatformSpec, stdout: string) =>
  spec.report(stdout).usage?.counters;

/** The facts of a session whose one observed launch gave `invocation`. */
const capturedFacts = async (invocation: Invocation) => {
  const f = sessionFixture({ memory: true });

  const skill = path.join(f.root, "skill");
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(
    path.join(skill, "config.jsonc"),
    JSON.stringify({ diagnostics: true })
  );
  f.deps.skillRoot = skill;
  f.deps.delegate = reportingDelegate(() => ({
    outcome: { status: "ok", text: "done" },
    invocations: [invocation],
  }));

  const observer = defined(observe(f, "delegate run"));

  await observer.deps.delegate(
    invocation.platform,
    slotRequest(f.session, `${invocation.platform}[0]`),
    "cli"
  );
  observer.finish({ ok: true, summary: "done", value: null });

  return sanitizeFacts(
    sessionFacts(f.session, { records: [], lastSeq: 0 }, "complete")
  );
};

test("Copilot platform collection uses proven session identity", () => {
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

  const read = (stdout: string, sessionId?: string) =>
    sessionReadOf(copilot, stdout, {
      fs,
      startMs: 0,
      endMs: 2000,
      env: { COPILOT_AGENT_SESSION_ID: "inherited" },
      ...(sessionId !== undefined && { sessionId }),
    });

  assert.equal(read("Session ID: proven"), undefined);

  const usage = read("", "proven")?.usage;

  assert.equal(usage?.input, 70);
  assert.equal(usage?.actualEffort, "max");
  assert.deepEqual(usage?.actualModels, ["custom/model"]);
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
  const result = usageOf(codex, f.stdout);

  assert.deepEqual(result, {
    input: 54_559,
    output: 1468,
    cacheRead: 221_056,
    cacheWrite: 0,
    reasoning: 70,
  });
});

test("repeated completed summaries never add counters", () => {
  const f = fixture("codex");
  assert.deepEqual(
    usageOf(codex, `${f.stdout}\n${f.stdout}`),
    usageOf(codex, f.stdout)
  );
});

test("malformed or truncated structured output is unavailable", () => {
  for (const p of [codex, claude]) {
    for (const raw of [
      "text only",
      "{",
      '{"type":"result","usage":{"input_tokens":-1,"output_tokens":1}}',
    ]) {
      assert.equal(usageOf(p, raw), undefined);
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
  const parsed = usageOf(claude, JSON.stringify(event));
  assert.equal(parsed?.reasoning, 11);
  assert.equal(parsed?.models?.[model]?.reasoning, 4);
  assert.equal(parsed?.models?.["second"]?.reasoning, 7);
  // eslint-disable-next-line typescript/no-unsafe-member-access -- fixture/mock boundary: values are validated by helpers before use.
  event.modelUsage.second.thinkingTokens = Number.MAX_SAFE_INTEGER;
  assert.equal(usageOf(claude, JSON.stringify(event)), undefined);
});

test("Claude modelUsage keeps per-model counters beside the aggregate; Codex reports none", () => {
  const f = fixture("claude");
  const base = usageOf(claude, f.stdout);

  assert.equal(base?.input, 2759);
  assert.equal(base?.actualModels?.[0], "claude-haiku-4-5-20251001");

  // eslint-disable-next-line typescript/no-unsafe-assignment -- fixture/mock boundary: values are validated by helpers before use.
  const event = JSON.parse(f.stdout);
  // eslint-disable-next-line typescript/no-unsafe-member-access -- fixture/mock boundary: values are validated by helpers before use.
  event.modelUsage["claude-opus-4-1"] = {
    inputTokens: 10,
    outputTokens: 20,
    cacheReadInputTokens: 30,
    cacheCreationInputTokens: 40,
  };
  const result = usageOf(claude, JSON.stringify(event));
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
  assert.deepEqual(
    [result?.input, result?.output, result?.cacheRead, result?.cacheWrite],
    [2769, 36, 30, 40]
  );
  assert.deepEqual(result?.actualModels, [
    "claude-haiku-4-5-20251001",
    "claude-opus-4-1",
  ]);
  assert.equal(usageOf(codex, fixture("codex").stdout)?.models, undefined);
});

const capturedModelNames = async (modelUsage: JsonObject) => {
  const facts = await capturedFacts({
    platform: "claude",
    model: null,
    effort: null,
    mode: "cli",
    launched: true,
    outcome: "ok",
    usage: {
      ...defined(
        usageOf(claude, JSON.stringify({ type: "result", modelUsage }))
      ),
      provenance: "stdout",
    },
  });

  return Object.keys(facts.invocations[0]?.usage?.models ?? {});
};

test("key bound: a captured Claude launch keeps 9 models and bounds 40 models to 32 plus other", async () => {
  const nineModels = Object.fromEntries(
    Array.from({ length: 9 }, (_, i) => [
      `m${i}`,
      { inputTokens: (i + 1) * 10, outputTokens: 1 },
    ])
  );

  const nine = await capturedModelNames(nineModels);
  assert.equal(nine.length, 9);

  const fortyModels = Object.fromEntries(
    Array.from({ length: 40 }, (_, i) => [
      `m${String(i).padStart(2, "0")}`,
      { inputTokens: (i + 1) * 100, outputTokens: 1 },
    ])
  );

  const keys = await capturedModelNames(fortyModels);
  assert.equal(keys.length, 33);
  assert.ok(keys.includes("other"));
  assert.equal(keys.includes("m00"), false);
  assert.equal(keys.includes("m07"), false);
  assert.ok(keys.includes("m08"));
});

test("Claude's aggregate usage keeps its per-TTL cache-write split", () => {
  const stdoutUsage = usageOf(
    claude,
    JSON.stringify({
      type: "result",
      usage: {
        input_tokens: 12,
        output_tokens: 3,
        cache_read_input_tokens: 4,
        cache_creation_input_tokens: 25,
        cache_creation: {
          ephemeral_5m_input_tokens: 5,
          ephemeral_1h_input_tokens: 20,
        },
      },
    })
  );

  assert.deepEqual(stdoutUsage, {
    input: 12,
    output: 3,
    cacheRead: 4,
    cacheWrite: 25,
    cacheWrite5m: 5,
    cacheWrite1h: 20,
  });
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

  // The answer is read past a notice that the CLI prints first, so its usage counts too.
  for (const raw of [stdout, `notice: update available\n${stdout}`]) {
    assert.deepEqual(usageOf(agy, raw), {
      input: 364,
      output: 45,
      cacheRead: 7824,
      reasoning: 39,
    });
  }

  for (const raw of [
    "text only",
    "{",
    '{"usage":{"input_tokens":-1,"output_tokens":1}}',
  ]) {
    assert.equal(usageOf(agy, raw), undefined);
  }
});

const opencodeProbe = fs.readFileSync(
  new URL("fixtures/opencode-format-json.jsonl", import.meta.url),
  "utf-8"
);

test("opencode json usage parses probe fixture", () => {
  // Copy of the sanitized live probe: `tokens.input` excludes cache reads (installed v2.2.5 maps
  // nonCachedInputTokens to input and cache.read to cacheReadInputTokens).
  assert.deepEqual(usageOf(opencode, opencodeProbe), {
    input: 1491,
    output: 8,
    reasoning: 40,
    cacheRead: 70,
    cacheWrite: 0,
  });
});

const codexStarted = () => JSON.stringify({ type: "turn.started" });

const codexCompleted = (input: number, output: number, cached = 0) =>
  JSON.stringify({
    type: "turn.completed",
    usage: {
      input_tokens: input,
      output_tokens: output,
      cached_input_tokens: cached,
      cache_write_input_tokens: 0,
      reasoning_output_tokens: 0,
    },
  });

test("codex takes cached reads out of the input, and a turn with more cached than input tokens leaves the usage unmeasured", () => {
  const sound = [codexStarted(), codexCompleted(100, 10, 40)];

  assert.deepEqual(usageOf(codex, sound.join("\n")), {
    input: 60,
    output: 10,
    cacheRead: 40,
    cacheWrite: 0,
    reasoning: 0,
  });
  assert.equal(
    usageOf(
      codex,
      [...sound, codexStarted(), codexCompleted(20, 2, 30)].join("\n")
    ),
    undefined
  );
});

test("codex sums distinct turns with uncached input", () => {
  const usage = usageOf(
    codex,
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
  });

  const equalTurns = usageOf(
    codex,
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

/** One agy launch whose transcript is gone: the generations of its conversation store name the models of its report. */
const agyAttributed = (
  id: string,
  reported: Record<string, number>,
  blobs: Uint8Array[]
) => {
  const stdout = JSON.stringify({ conversation_id: id, usage: reported });

  const read = readDelegateSession({
    platform: "agy",
    sessionId: id,
    startMs: 0,
    endMs: 1,
    home: "/home",
    cwd: "/work",
    env: () => "/other/host/dir",
    resumed: false,
    storeDir: "/home/.gemini/antigravity-cli",
    fs: {
      ...usageFs({
        [`/home/.gemini/antigravity-cli/conversations/${id}.db`]: "sqlite",
      }),
      readDb: agyDb(() => blobs),
    },
  });

  return measureLaunch({
    read,
    stdout: agy.report(stdout).usage,
    ok: true,
    baseline: NEW_SESSION,
  }).usage;
};

test("agy's stored generations name the models and effort of its session report", () => {
  // The last generation has a display name without an effort.
  assert.deepEqual(
    agyAttributed(
      "c1-multi",
      {
        input_tokens: 364,
        output_tokens: 45,
        thinking_tokens: 39,
        cache_read_tokens: 7824,
      },
      [
        buildGenMetadataBlob({
          input: 100,
          output: 10,
          displayName: "Gemini 4 Argon (High)",
          modelSlug: "gemini-4-argon",
        }),
        buildGenMetadataBlob({
          input: 264,
          output: 35,
          displayName: "Gemini 4 Argon",
          modelSlug: "gemini-4-argon",
        }),
      ]
    ),
    {
      input: 364,
      output: 45,
      cacheRead: 7824,
      reasoning: 39,
      provenance: "stdout",
      actualModels: ["gemini-4-argon"],
      models: {
        "gemini-4-argon": {
          input: 364,
          output: 45,
          cacheRead: 7824,
          reasoning: 39,
        },
      },
      actualEffort: null,
    }
  );

  const unlabelled = agyAttributed(
    "c2-no-display",
    { input_tokens: 50, output_tokens: 5 },
    [
      buildGenMetadataBlob({
        input: 50,
        output: 5,
        modelSlug: "gemini-3.8-flash",
      }),
    ]
  );

  assert.equal(unlabelled?.actualEffort, undefined);
  assert.deepEqual(unlabelled?.actualModels, ["gemini-3.8-flash"]);
});

test("agy's envelope names its models and effort", () => {
  assert.deepEqual(
    usageOf(
      agy,
      JSON.stringify({
        model: "gemini-3.8-flash-tiered",
        effort: "high",
        usage: { input_tokens: 20, output_tokens: 5 },
      })
    ),
    {
      input: 20,
      output: 5,
      actualModels: ["gemini-3.8-flash"],
      actualEffort: "high",
      models: {
        "gemini-3.8-flash": { input: 20, output: 5 },
      },
    }
  );

  const listed = usageOf(
    agy,
    JSON.stringify({
      model: "Gemini 4 Argon (Medium)",
      usage: { input_tokens: 300, output_tokens: 40 },
      models: {
        "Gemini 4 Argon (Medium)": { input_tokens: 200, output_tokens: 30 },
        "gemini-3.8-flash": { input_tokens: 100, output_tokens: 10 },
      },
    })
  );

  assert.deepEqual(listed?.actualModels, [
    "gemini-4-argon",
    "gemini-3.8-flash",
  ]);
  assert.equal(listed?.actualEffort, "medium");
  assert.equal(listed?.models?.["gemini-4-argon"]?.input, 200);

  // Keys of one model add up; their efforts disagree.
  const collision = usageOf(
    agy,
    JSON.stringify({
      usage: { input_tokens: 300, output_tokens: 40 },
      models: {
        "Gemini 4 Argon (Low)": { input_tokens: 150, output_tokens: 20 },
        "Gemini 4 Argon (High)": { input_tokens: 150, output_tokens: 20 },
      },
    })
  );

  assert.deepEqual(collision?.actualModels, ["gemini-4-argon"]);
  assert.equal(collision?.actualEffort, null);
  assert.equal(collision?.models?.["gemini-4-argon"]?.input, 300);

  const agreed = usageOf(
    agy,
    JSON.stringify({
      usage: { input_tokens: 300, output_tokens: 40 },
      models: {
        "Gemini 4 Argon (Medium)": { input_tokens: 150, output_tokens: 20 },
        "Gemini 3.8 Flash (Medium)": { input_tokens: 150, output_tokens: 20 },
      },
    })
  );

  assert.deepEqual(agreed?.actualModels, [
    "gemini-4-argon",
    "gemini-3.8-flash",
  ]);
  assert.equal(agreed?.actualEffort, "medium");
});

test("a captured launch names at most MAX_ACTUAL_MODELS models without false ambiguity, resumed or not", async () => {
  const names = Array.from(
    { length: MAX_ACTUAL_MODELS + 2 },
    (_, i) => `gemini-m${i}`
  );

  const reportOf = (input: number) =>
    agy.report(
      JSON.stringify({
        usage: { input_tokens: 10 * input, output_tokens: 50 },
        models: Object.fromEntries(
          names.map((name) => [name, { input_tokens: input, output_tokens: 5 }])
        ),
      })
    ).usage;

  let baseline = NEW_SESSION;

  for (const input of [10, 20]) {
    const measured = measureLaunch({
      read: undefined,
      stdout: reportOf(input),
      ok: true,
      baseline,
    });

    ({ baseline } = measured);

    const facts = await capturedFacts({
      platform: "agy",
      model: "gemini-m0",
      effort: null,
      mode: "cli",
      launched: true,
      outcome: "ok",
      usage: defined(measured.usage),
    });

    const inv = defined(facts.invocations[0]);
    assert.equal(inv.usage?.input, 100);
    assert.deepEqual(inv.reportedModels, names.slice(0, MAX_ACTUAL_MODELS));
    assert.equal(inv.reportedModelAmbiguous, undefined);
  }
});

test("wrapUp and delegate turns/toolCalls/toolTurns survive session read -> observeCall -> sanitizeFacts without leaking session data", async () => {
  const claudeFile = "/home/.claude/projects/-repo/c-wrapup-1.jsonl";

  const startMs = Date.parse("2026-11-14T08:00:10.500Z");
  const endMs = Date.parse("2026-11-14T08:00:20.000Z");

  const sessionRead = sessionReadOf(
    claude,
    JSON.stringify({
      type: "result",
      session_id: "c-wrapup-1",
      result: "secret text",
    }),
    {
      startMs,
      endMs,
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
    }
  );

  const { complete, usage, responses } = defined(sessionRead);
  assert.equal(complete, true);

  const facts = await capturedFacts({
    platform: "claude",
    model: "claude-haiku-5-5",
    effort: null,
    mode: "cli",
    launched: true,
    outcome: "ok",
    wrapUp: true,
    usage: { ...defined(usage), provenance: "session" },
    responses: defined(responses),
  });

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
  assert.doesNotMatch(JSON.stringify(facts), /c-wrapup-1|secret|private\.ts/u);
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
  const usage = usageOf(
    claude,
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
