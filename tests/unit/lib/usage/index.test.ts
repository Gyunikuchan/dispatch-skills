import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { zstdCompressSync } from "node:zlib";

import type { DispatchRole } from "../../../../skills/dispatch/scripts/lib/usage/dispatch-role.ts";
import {
  hostSessionId,
  nodeHostUsageFs,
  readHostUsage,
} from "../../../../skills/dispatch/scripts/lib/usage/index.ts";
import {
  MAX_FILE_BYTES,
  MAX_TOTAL_BYTES,
  readTranscript,
  stageAt,
} from "../../../../skills/dispatch/scripts/lib/usage/read.ts";
import type {
  HostUsageAdapter,
  HostUsageQuery,
} from "../../../../skills/dispatch/scripts/lib/usage/rows.ts";
import { defined } from "../../../helpers/guards.ts";
import { memoryFs, query, lines } from "./helpers/memory-fs.ts";

const env = (name: string) =>
  // eslint-disable-next-line eslint/no-nested-ternary -- compact fixture expectation table.
  name === "COPILOT_AGENT_SESSION_ID"
    ? "agent-session"
    : name === "COPILOT_CLI_SESSION_ID"
      ? "wrong-session"
      : undefined;

test("Copilot host folding preserves bounded actors and unknown effort", () => {
  const records = Array.from({ length: 35 }, (_, i) => ({
    type: "session.usage_record",
    timestamp: new Date(1000).toISOString(),
    agentId: `private-actor-${i}`,
    data: {
      usage: {
        accounting: {
          sourceSessionId: "private-source",
          usageId: `receipt-${i}`,
          sequence: i,
        },
        model: "custom/model",
        inputTokens: 10,
        outputTokens: 2,
        copilotUsage: { totalNanoAiu: 100 },
        cost: 1,
        aiCreditsStatus: "complete",
      },
    },
  }));

  // eslint-disable-next-line eslint/no-shadow -- fixture-local name intentionally mirrors the outer contract.
  const fs = memoryFs({
    "/home/.copilot/session-state/agent-session/events.jsonl": lines(
      ...records
    ),
  });

  const result = readHostUsage("copilot", { ...query, env }, fs);
  assert.equal(
    result.rows.reduce((sum, r) => sum + r.input, 0),
    350
  );
  assert.equal(new Set(result.rows.flatMap((r) => r.agent ?? [])).size, 32);

  const overflow = defined(
    result.rows.find(
      (r) => r.agent === undefined || r.agent === null || r.agent === ""
    )
  );

  assert.equal(overflow.input, 30);
  assert.equal(overflow.copilot?.billing.totalNanoAiu, 300);
  assert.equal(overflow.copilot?.actorCoverage, "partial");
  assert.ok(
    result.rows.every((r) => r.effort === null && r.maxDepth === undefined)
  );
  assert.doesNotMatch(JSON.stringify(result), /private-|wrong-session/u);
  assert.deepEqual(fs.reads, [
    path.normalize("/home/.copilot/session-state/agent-session/events.jsonl"),
  ]);
});

const input = {
  ...query,
  // eslint-disable-next-line unicorn/no-useless-undefined -- explicit undefined keeps the host query env contract.
  env: (_: string): string | undefined => undefined,
};

test("registry requires a registered host and its declared safe session id", () => {
  // eslint-disable-next-line eslint/no-shadow -- fixture-local name intentionally mirrors the outer contract.
  const fs = memoryFs({});
  assert.equal(readHostUsage(null, input, fs).unavailable, "no adapter");
  assert.equal(
    readHostUsage(
      "codex",
      {
        ...input,
        env: (name) => (name === "DISPATCH_CHAT_ID" ? "host" : undefined),
      },
      fs
    ).unavailable,
    "no host id"
  );
  assert.equal(
    readHostUsage("codex", { ...input, env: () => "../host" }, fs).unavailable,
    "invalid host id"
  );

  const invalidStart = readHostUsage(
    "codex",
    { ...input, startMs: Number.NaN, env: () => "host" },
    fs
  );

  assert.equal(invalidStart.unavailable, "invalid session start");
  assert.deepEqual(fs.reads, []);

  const result = readHostUsage("codex", { ...input, env: () => "host" }, fs, {
    codex: {
      sessionEnv: ["CODEX_THREAD_ID"],
      read: (q) => ({
        rows: [
          {
            stage: "spec",
            role: "host",
            model: "m",
            effort: null,
            depth: 0,
            atMs: 0,
            reasoningInOutput: true,
            input: q.budget.remaining,
            output: 0,
          },
        ],
      }),
    },
  });

  assert.equal(result.rows[0]?.input, MAX_TOTAL_BYTES);

  let openCalls = 0;

  const openRead = (id: string | undefined) =>
    readHostUsage(
      "opencode",
      { ...input, env: () => id },
      {
        ...memoryFs({}),
        opencodeMessages: () => {
          openCalls += 1;

          return { messages: [], skipped: 0, truncated: null };
        },
      }
    );

  assert.equal(openRead(undefined).unavailable, "no host id");
  assert.equal(openRead("ses_session-1").unavailable, "no usage records");
  assert.equal(openCalls, 1);

  for (const id of ["ses/1", "ses_1.2", "../ses_1"]) {
    assert.equal(openRead(id).unavailable, "invalid host id");
  }

  assert.equal(openCalls, 1);
});

test("reader caps growing plain files and decoded compressed data", () => {
  let readMax = 0;
  let size = 1;
  let reads = 0;
  assert.ok(nodeHostUsageFs.decompress);

  // eslint-disable-next-line eslint/no-shadow -- fixture-local name intentionally mirrors the outer contract.
  const fs = {
    list: () => [],
    stat: () => ({ size, mtimeMs: 0 }),
    read: (_: string, max: number) => {
      reads += 1;
      readMax = max;

      return Buffer.alloc(max);
    },
    decompress: nodeHostUsageFs.decompress,
  };

  const budget = { remaining: 4 };
  assert.equal(readTranscript(fs, "x", budget).stop, "budget");
  assert.equal(readMax, 5);
  assert.equal(budget.remaining, 0);

  let budgetReads = 0;

  const budgetFs = {
    ...fs,
    stat: () => ({ size: 6, mtimeMs: 0 }),
    read: () => {
      budgetReads += 1;

      return Buffer.alloc(0);
    },
  };

  assert.equal(readTranscript(budgetFs, "x", { remaining: 5 }).stop, "budget");
  assert.equal(budgetReads, 0);

  const compressed = zstdCompressSync(Buffer.from("abcdefghij"));

  const compressedFs = {
    ...fs,
    stat: () => ({ size: compressed.length, mtimeMs: 0 }),
    read: () => compressed,
  };

  const decoded = { remaining: 20 };
  assert.equal(
    readTranscript(compressedFs, "x.zst", decoded).text,
    "abcdefghij"
  );
  assert.equal(decoded.remaining, 10);
  const stopped = { remaining: 5 };
  assert.equal(readTranscript(compressedFs, "x.zst", stopped).stop, "budget");
  assert.equal(stopped.remaining, 0);

  size = MAX_FILE_BYTES + 1;
  assert.equal(
    readTranscript(fs, "x", { remaining: MAX_TOTAL_BYTES }).stop,
    "file cap"
  );
  size = MAX_FILE_BYTES * 2 + 1;
  assert.equal(readTranscript(fs, "x.zst", { remaining: 1 }).stop, "file cap");
  assert.equal(reads, 1);

  const overflowFs = {
    list: () => [],
    stat: () => ({ size: 1, mtimeMs: 0 }),
    read: () => Buffer.from("x"),
    decompress: () => {
      throw Object.assign(new Error("large"), { code: "ERR_BUFFER_TOO_LARGE" });
    },
  };

  const overflowBudget = { remaining: MAX_FILE_BYTES * 2 };
  assert.equal(
    readTranscript(overflowFs, "a.zst", overflowBudget).stop,
    "file cap"
  );
  assert.equal(overflowBudget.remaining, MAX_FILE_BYTES);
  assert.equal(
    readTranscript(overflowFs, "b.zst", overflowBudget).stop,
    "file cap"
  );
  assert.equal(overflowBudget.remaining, 0);
  assert.equal(
    readTranscript(overflowFs, "c.zst", overflowBudget).stop,
    "budget"
  );
});

const invoke = (code: string) =>
  readHostUsage("codex", { ...input, env: () => "host" }, memoryFs({}), {
    codex: {
      sessionEnv: ["CODEX_THREAD_ID"],
      read: () => {
        throw Object.assign(new Error("secret"), { code });
      },
    },
  });

test("adapter exceptions expose allowlisted codes without their messages", () => {
  assert.equal(invoke("EACCES").unavailable, "read-error:EACCES");
  assert.equal(invoke("SECRET").unavailable, "read-error:EUNKNOWN");
  assert.ok(!JSON.stringify(invoke("SECRET")).includes("secret"));
});

test("node filesystem treats paths beneath regular files as absent", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "host-usage-"));
  const file = path.join(dir, "file");

  try {
    fs.writeFileSync(file, "x");
    assert.deepEqual(nodeHostUsageFs.list(path.join(file, "missing")), []);
    assert.equal(nodeHostUsageFs.stat(path.join(file, "missing")), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("host discovery ignores non-directory entries without masking missing ids", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "host-discovery-"));

  try {
    const projects = path.join(home, ".claude", "projects");
    const sessions = path.join(home, ".codex", "sessions");
    fs.mkdirSync(path.join(projects, "project"), { recursive: true });
    fs.mkdirSync(path.join(sessions, "1970", "01", "01"), { recursive: true });
    fs.writeFileSync(path.join(projects, ".DS_Store"), "x");
    fs.writeFileSync(path.join(sessions, "1999"), "x");

    const claude = {
      type: "assistant",
      timestamp: new Date(3000).toISOString(),
      message: {
        id: "x",
        model: "m",
        usage: { input_tokens: 2, output_tokens: 1 },
      },
    };

    const context = { type: "turn_context", payload: { model: "m" } };

    const event = {
      type: "event_msg",
      timestamp: new Date(3000).toISOString(),
      payload: {
        type: "token_count",
        info: {
          total_token_usage: { total_tokens: 3 },
          last_token_usage: { input_tokens: 2, output_tokens: 1 },
        },
      },
    };

    fs.writeFileSync(
      path.join(projects, "project", "host.jsonl"),
      JSON.stringify(claude)
    );
    fs.writeFileSync(
      path.join(
        sessions,
        "1970",
        "01",
        "01",
        "rollout-1970-01-01T00-00-01-host.jsonl"
      ),
      [context, event].map((x) => JSON.stringify(x)).join("\n")
    );

    for (const platform of ["claude", "codex"] as const) {
      const result = readHostUsage(
        platform,
        {
          ...input,
          home,
          env: (name) =>
            name === "CODEX_THREAD_ID" || name === "CLAUDE_CODE_SESSION_ID"
              ? "host"
              : undefined,
        },
        nodeHostUsageFs
      );

      assert.equal(result.unavailable, undefined);
      assert.equal(result.rows.length, 1);

      const missing = readHostUsage(
        platform,
        {
          ...input,
          home,
          env: (name) =>
            name === "CODEX_THREAD_ID" || name === "CLAUDE_CODE_SESSION_ID"
              ? "missing"
              : undefined,
        },
        nodeHostUsageFs
      );

      assert.equal(missing.unavailable, "host id file missing");
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("agy adapter is registered and reads sqlite gen_metadata via nodeHostUsageFs", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agy-discovery-"));

  try {
    const brain = path.join(
      home,
      ".gemini",
      "antigravity",
      "brain",
      "host-session",
      ".system_generated",
      "logs"
    );

    const conv = path.join(home, ".gemini", "antigravity", "conversations");
    fs.mkdirSync(brain, { recursive: true });
    fs.mkdirSync(conv, { recursive: true });

    const step = {
      step_index: 2,
      type: "PLANNER_RESPONSE",
      created_at: new Date(3000).toISOString(),
      input_tokens: 120,
      output_tokens: 15,
      cache_read_tokens: 30,
    };

    fs.writeFileSync(
      path.join(brain, "transcript.jsonl"),
      `${JSON.stringify(step)}\n`
    );

    const dbPath = path.join(conv, "host-session.db");
    const db = new DatabaseSync(dbPath);

    try {
      db.exec("CREATE TABLE gen_metadata (idx INTEGER, data BLOB)");
      // Build protobuf blob: Tag 1.4 (input: 120, output: 15, cacheRead: 30, reasoning: 10), Tag 1.19, Tag 1.20, Tag 1.21
      const tag14 = [16, 120, 24, 15, 40, 30, 72, 10];

      const kv = [
        0x0a,
        15,
        ...Buffer.from("last_step_index", "utf-8"),
        0x12,
        1,
        ...Buffer.from("1", "utf-8"),
      ];

      const modelSlug = Buffer.from("gemini-4-argon-trial", "utf-8");
      const dispName = Buffer.from("Gemini 4 Argon (Medium)", "utf-8");

      const tag1 = [
        0x22,
        tag14.length,
        ...tag14,
        0x9a,
        0x01,
        modelSlug.length,
        ...modelSlug,
        0xa2,
        0x01,
        kv.length,
        ...kv,
        0xaa,
        0x01,
        dispName.length,
        ...dispName,
      ];

      const blob = new Uint8Array([0x0a, tag1.length, ...tag1]);

      const stmt = db.prepare(
        "INSERT INTO gen_metadata (idx, data) VALUES (?, ?)"
      );

      stmt.run(0, blob);
    } finally {
      db.close();
    }

    assert.ok(
      nodeHostUsageFs.sqliteGenMetadata,
      "sqliteGenMetadata is defined on nodeHostUsageFs"
    );
    const readBlobs = nodeHostUsageFs.sqliteGenMetadata(dbPath);
    assert.equal(readBlobs?.length, 1);

    const result = readHostUsage(
      "agy",
      {
        ...input,
        home,
        env: (name) =>
          name === "ANTIGRAVITY_CONVERSATION_ID" ? "host-session" : undefined,
      },
      nodeHostUsageFs
    );

    assert.equal(result.unavailable, undefined);
    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0]?.role, "host");
    assert.equal(result.rows[0]?.model, "gemini-4-argon");
    assert.equal(result.rows[0]?.effort, "medium");
    assert.equal(result.rows[0]?.input, 120);
    assert.equal(result.rows[0]?.output, 15);
    assert.equal(result.rows[0]?.cacheRead, 30);
    assert.equal(result.rows[0]?.reasoning, 10);

    const missing = readHostUsage(
      "agy",
      {
        ...input,
        home,
        env: (name) =>
          name === "ANTIGRAVITY_CONVERSATION_ID"
            ? "missing-session"
            : undefined,
      },
      nodeHostUsageFs
    );

    assert.equal(missing.unavailable, "host id file missing");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("index usage row fields project to the persisted HostUsageRow shape", () => {
  const row = {
    stage: "spec" as const,
    role: "host" as const,
    model: "m",
    effort: "high",
    input: 10,
    output: 2,
    cacheRead: 1,
    atMs: 3000,
    depth: 0,
    reasoningInOutput: true,
  };

  const result = readHostUsage(
    "codex",
    { ...input, env: () => "host" },
    memoryFs({}),
    {
      codex: { sessionEnv: ["CODEX_THREAD_ID"], read: () => ({ rows: [row] }) },
    }
  );

  assert.deepEqual(result.rows, [
    {
      stage: "spec",
      role: "host",
      model: "m",
      effort: "high",
      input: 10,
      output: 2,
      cacheRead: 1,
      bands: { le100k: { input: 10, output: 2, cacheRead: 1 } },
      reasoningInOutput: true,
    },
  ]);
  assert.equal("atMs" in defined(result.rows[0]), false);
  assert.equal("depth" in defined(result.rows[0]), false);
  assert.equal(result.rows[0]?.reasoningInOutput, true);
});

test("host phase: folds rows per stage, phase, role and key with bands and bounds each group", () => {
  const rows = [
    {
      stage: "plan" as const,
      role: "host" as const,
      model: "m",
      effort: "high",
      input: 10,
      output: 1,
      atMs: 500,
      depth: 0,
      reasoningInOutput: true,
    },
    {
      stage: "plan" as const,
      role: "host" as const,
      model: "m",
      effort: "high",
      input: 20,
      output: 2,
      atMs: 1500,
      depth: 0,
      reasoningInOutput: true,
    },
    {
      stage: "plan" as const,
      role: "host" as const,
      model: "m",
      effort: "high",
      input: 30,
      output: 3,
      atMs: 2500,
      depth: 0,
      reasoningInOutput: true,
    },
    {
      stage: "plan" as const,
      role: "host" as const,
      model: "m",
      effort: "high",
      input: 40,
      output: 4,
      atMs: 3500,
      depth: 0,
      reasoningInOutput: true,
    },
  ];

  const result = readHostUsage(
    "codex",
    {
      ...input,
      env: () => "host",
      phases: [
        { phase: "phase-a", atMs: 1000 },
        { phase: "phase-b", atMs: 2000 },
        { phase: "phase-a", atMs: 3000 },
      ],
    },
    memoryFs({}),
    {
      codex: { sessionEnv: ["CODEX_THREAD_ID"], read: () => ({ rows }) },
    }
  );

  assert.equal(result.rows.length, 3);
  assert.equal(defined(result.rows[0]).phase, undefined);
  assert.equal(defined(result.rows[1]).phase, "phase-a");
  assert.equal(result.rows[1]?.input, 60);
  assert.equal(defined(result.rows[2]).phase, "phase-b");
  assert.equal(result.rows[2]?.input, 30);
  assert.ok(result.rows[1].bands);
  assert.equal(
    stageAt(
      [
        { stage: "spec", atMs: 100 },
        { stage: "plan", atMs: 200 },
      ],
      0
    ),
    "spec"
  );
});

test("turns: host rows sum per key only when all inputs for that key carry turns", () => {
  const row = {
    stage: "spec" as const,
    role: "host" as const,
    model: "complete",
    effort: null,
    input: 10,
    output: 2,
    atMs: 3000,
    depth: 0,
    reasoningInOutput: true,
  };

  const rows = [
    { ...row, turns: 1 },
    { ...row, turns: 2 },
    { ...row, model: "missing" },
    { ...row, model: "mixed", turns: 1 },
    { ...row, model: "mixed" },
  ];

  const result = readHostUsage(
    "codex",
    { ...input, env: () => "host" },
    memoryFs({}),
    {
      codex: { sessionEnv: ["CODEX_THREAD_ID"], read: () => ({ rows }) },
    }
  );

  assert.deepEqual(
    result.rows.map((item) => [item.model, item.input, item.turns]),
    [
      ["complete", 20, 3],
      ["missing", 10, undefined],
      ["mixed", 20, undefined],
    ]
  );
});

test("Response counts retain stage and agent coverage while token totals reconcile", () => {
  const base = {
    stage: "spec" as const,
    role: "subagent" as const,
    model: "m",
    effort: null,
    input: 10,
    output: 2,
    atMs: 100,
    depth: 1,
    reasoningInOutput: true,
  };

  const rows = [
    { ...base, responseActor: "private-first" },
    { ...base, responseActor: "private-second" },
    {
      ...base,
      responseActor: "private-first",
      stage: "plan" as const,
      atMs: 200,
    },
    {
      ...base,
      responseActor: "private-root",
      role: "host" as const,
      depth: 0,
      atMs: 10,
    },
  ];

  const response = { basis: "claude-assistant-message" as const };

  const facts = readHostUsage(
    "claude",
    {
      ...input,
      env: () => "host",
      stages: [
        { stage: "spec", atMs: 100 },
        { stage: "plan", atMs: 200 },
      ],
    },
    memoryFs({}),
    { claude: { sessionEnv: ["HOST"], read: () => ({ rows, response }) } }
  );

  assert.deepEqual(
    facts.responses
      ?.map((row) => [
        row.stage,
        row.role,
        row.agent,
        row.observed,
        row.uncachedInput,
      ])
      .toSorted(),
    [
      ["plan", "subagent", "subagent-1", 1, 10],
      ["spec", "subagent", "subagent-1", 1, 10],
      ["spec", "subagent", "subagent-2", 1, 10],
      ["unattributed", "host", "host-1", 1, 10],
    ]
  );
  assert.equal(
    facts.rows.reduce((sum, row) => sum + row.input, 0),
    40
  );
  assert.doesNotMatch(JSON.stringify(facts), /private-/u);
});

test("response overflow keeps the observed count and same-subset input by stage", () => {
  const row = {
    stage: "plan" as const,
    role: "subagent" as const,
    model: "m",
    effort: null,
    input: 4,
    output: 2,
    atMs: 3000,
    depth: 1,
    reasoningInOutput: true,
  };

  const rows = Array.from({ length: 34 }, (_, i) => ({
    ...row,
    responseActor: `private-${i}`,
  }));

  const result = readHostUsage(
    "claude",
    { ...input, env: () => "host" },
    memoryFs({}),
    {
      claude: {
        sessionEnv: ["HOST"],
        read: () => ({ rows, response: { basis: "claude-assistant-message" } }),
      },
    }
  );

  const responses = result.responses ?? [];
  // eslint-disable-next-line typescript/strict-boolean-expressions -- test predicate intentionally checks fixture value truthiness.
  assert.equal(responses.filter((r) => r.agent).length, 32);
  assert.deepEqual(
    // eslint-disable-next-line typescript/strict-boolean-expressions -- test predicate intentionally checks fixture value truthiness.
    responses.filter((r) => !r.agent),
    [
      {
        stage: "plan",
        role: "subagent",
        basis: "claude-assistant-message",
        coverage: "partial",
        observed: 2,
        uncachedInput: 8,
        dispatchRole: "unknown",
        models: {
          "m#": {
            input: 8,
            output: 4,
            bands: { le100k: { input: 8, output: 4 } },
          },
        },
      },
    ]
  );
  assert.equal(
    responses.reduce((sum, r) => sum + (r.observed ?? 0), 0),
    34
  );
  assert.equal(result.rows[0]?.input, 136);
});

test("readHostUsage computes subagentCount across 40 distinct subagents before 32-alias cap and tracks maxSubagentDepth", () => {
  const hostRow = {
    stage: "plan" as const,
    role: "host" as const,
    model: "m",
    effort: null,
    input: 10,
    output: 2,
    atMs: 2500,
    depth: 0,
    reasoningInOutput: true,
    turns: 1,
    toolCalls: 2,
    toolTurns: 1,
    responseActor: "private-host",
  };

  const subRows = Array.from({ length: 40 }, (_, i) => ({
    stage: "plan" as const,
    role: "subagent" as const,
    model: "m",
    effort: null,
    input: 4,
    output: 1,
    atMs: 3000 + i,
    depth: i === 39 ? 3 : 1,
    reasoningInOutput: true,
    turns: 1,
    toolCalls: 1,
    toolTurns: 1,
    responseActor: `private-sub-${i}`,
  }));

  const result = readHostUsage(
    "claude",
    { ...input, env: () => "host" },
    memoryFs({}),
    {
      claude: {
        sessionEnv: ["HOST"],
        read: () => ({
          rows: [hostRow, ...subRows],
          response: { basis: "claude-assistant-message" },
          userTurns: 2,
          userTurnsByStage: { plan: 2 },
        }),
      },
    }
  );

  assert.equal(result.subagentCount, 40);
  assert.equal(result.maxSubagentDepth, 3);
  assert.equal(result.userTurns, 2);
  assert.deepEqual(result.userTurnsByStage, { plan: 2 });
  // eslint-disable-next-line typescript/strict-boolean-expressions -- test predicate intentionally checks fixture value truthiness.
  assert.equal(result.responses?.filter((r) => r.agent).length, 32);
  const subSummary = result.rows.find((r) => r.role === "subagent");
  assert.equal(subSummary?.turns, 40);
  assert.equal(subSummary?.toolCalls, 40);
  assert.equal(subSummary?.toolTurns, 40);
  assert.equal(subSummary?.maxDepth, 3);
  assert.doesNotMatch(JSON.stringify(result), /private-/u);

  const { responseActor: _omitActor, ...subWithoutActor } = defined(subRows[0]);

  const missingActor = readHostUsage(
    "claude",
    { ...input, env: () => "host" },
    memoryFs({}),
    {
      claude: {
        sessionEnv: ["HOST"],
        read: () => ({
          rows: [hostRow, subWithoutActor],
          response: { basis: "claude-assistant-message" },
        }),
      },
    }
  );

  assert.equal(missingActor.subagentCount, undefined);
});

test("readHostUsage omits subagentCount, maxSubagentDepth, userTurns, and turn/tool counters on partial transcript reads", () => {
  const hostRow = {
    stage: "plan" as const,
    role: "host" as const,
    model: "m",
    effort: null,
    input: 10,
    output: 2,
    atMs: 2500,
    depth: 0,
    reasoningInOutput: true,
    turns: 1,
    toolCalls: 2,
    toolTurns: 1,
    responseActor: "h",
  };

  const subRow = {
    stage: "plan" as const,
    role: "subagent" as const,
    model: "m",
    effort: null,
    input: 5,
    output: 1,
    atMs: 3000,
    depth: 2,
    reasoningInOutput: true,
    turns: 1,
    toolCalls: 1,
    toolTurns: 1,
    responseActor: "s",
  };

  const hostNoted = readHostUsage(
    "claude",
    { ...input, env: () => "host" },
    memoryFs({}),
    {
      claude: {
        sessionEnv: ["HOST"],
        read: () => ({
          rows: [hostRow, subRow],
          response: { basis: "claude-assistant-message" },
          notes: { host: { "unparsed lines": 1 } },
          userTurns: 3,
          userTurnsByStage: { plan: 3 },
        }),
      },
    }
  );

  assert.equal(hostNoted.userTurns, undefined);
  assert.equal(hostNoted.userTurnsByStage, undefined);
  assert.equal(hostNoted.subagentCount, undefined);
  assert.equal(hostNoted.maxSubagentDepth, undefined);

  for (const row of hostNoted.rows) {
    assert.equal(row.turns, undefined);
    assert.equal(row.toolCalls, undefined);
    assert.equal(row.toolTurns, undefined);
    assert.equal(row.maxDepth, undefined);
  }

  const subNoted = readHostUsage(
    "claude",
    { ...input, env: () => "host" },
    memoryFs({}),
    {
      claude: {
        sessionEnv: ["HOST"],
        read: () => ({
          rows: [hostRow, subRow],
          response: { basis: "claude-assistant-message" },
          notes: { subagent: { "read budget reached": 1 } },
          userTurns: 3,
          userTurnsByStage: { plan: 3 },
        }),
      },
    }
  );

  assert.equal(subNoted.userTurns, 3);
  assert.equal(subNoted.subagentCount, undefined);
  assert.equal(subNoted.maxSubagentDepth, undefined);
  const hostOut = subNoted.rows.find((r) => r.role === "host");
  const subOut = subNoted.rows.find((r) => r.role === "subagent");
  assert.equal(hostOut?.turns, 1);
  assert.equal(hostOut?.toolCalls, 2);
  assert.equal(subOut?.turns, undefined);
  assert.equal(subOut?.toolCalls, undefined);
  assert.equal(subOut?.maxDepth, undefined);
});

test("foldHostRows excludes skipResponse rows from turns and tool sums", () => {
  const base = {
    stage: "spec" as const,
    role: "host" as const,
    model: "m",
    effort: null,
    input: 10,
    output: 2,
    atMs: 1000,
    depth: 0,
    reasoningInOutput: true,
    responseActor: "h",
  };

  const result = readHostUsage(
    "agy",
    { ...input, env: () => "host" },
    memoryFs({}),
    {
      agy: {
        sessionEnv: ["ANTIGRAVITY_CONVERSATION_ID"],
        read: () => ({
          rows: [
            { ...base, turns: 1, toolCalls: 2, toolTurns: 1 },
            { ...base, skipResponse: true as const },
          ],
          response: { basis: "agy-planner-response", limited: true },
        }),
      },
    }
  );

  assert.equal(result.rows[0]?.input, 20);
  assert.equal(result.rows[0]?.turns, 1);
  assert.equal(result.rows[0]?.toolCalls, 2);
  assert.equal(result.rows[0]?.toolTurns, 1);
});

test("hostSessionId validates env session ids and returns undefined when absent or unsafe", () => {
  assert.equal(
    hostSessionId("claude", (n) =>
      n === "CLAUDE_CODE_SESSION_ID" ? "sess-123" : undefined
    ),
    "sess-123"
  );
  assert.equal(
    hostSessionId("claude", (n) =>
      n === "CLAUDE_CODE_SESSION_ID" ? "../bad" : undefined
    ),
    undefined
  );
  assert.equal(
    hostSessionId("copilot", () => "sess-123"),
    "sess-123"
  );
  assert.equal(
    hostSessionId(null, () => "sess-123"),
    undefined
  );
});

const launches = [{ role: "explorer" as const, file: "9f2c41d07ab3e655" }];

const agentRow = (
  actor: string,
  model: string,
  inputTokens: number,
  dispatchRole?: DispatchRole
) => ({
  stage: "spec" as const,
  role: "subagent" as const,
  model,
  effort: null,
  input: inputTokens,
  output: 2,
  cacheRead: 3,
  atMs: 3000,
  depth: 1,
  reasoningInOutput: false,
  turns: 1,
  responseActor: actor,
  ...(dispatchRole !== undefined && { dispatchRole }),
});

// The reads the adapter received, kept for the assertions that follow.
interface SeenQuery {
  query?: HostUsageQuery;
}

type HostRows = ReturnType<HostUsageAdapter["read"]>["rows"];

const agentAdapter = (rows: HostRows, seen: SeenQuery = {}) => ({
  codex: {
    sessionEnv: ["CODEX_THREAD_ID"],
    read: (request: HostUsageQuery) => {
      seen.query = request;

      return {
        rows,
        response: { basis: "codex-token-count" as const },
      };
    },
  },
});

const subagentResponses = (rows: HostRows) =>
  readHostUsage(
    "codex",
    { ...input, env: () => "host" },
    memoryFs({}),
    agentAdapter(rows)
  ).responses?.filter((response) => response.role === "subagent");

test("dispatch role: the host read passes the launch records and the session folder name to the adapter", () => {
  const seen: SeenQuery = {};

  readHostUsage(
    "codex",
    {
      ...input,
      env: () => "host",
      launches,
      sessionName: "design-session",
    },
    memoryFs({}),
    agentAdapter([], seen)
  );

  assert.deepEqual(seen.query?.launches, launches);
  assert.equal(seen.query?.sessionName, "design-session");
});

test("dispatch role: each subagent response record takes the role of its agent and unknown without one", () => {
  const responses = subagentResponses([
    agentRow("a", "m", 1, "explorer"),
    agentRow("a", "m", 2, "explorer"),
    agentRow("b", "m", 3),
  ]);

  assert.deepEqual(
    responses?.map((response) => [response.agent, response.dispatchRole]),
    [
      ["subagent-1", "explorer"],
      ["subagent-2", "unknown"],
    ]
  );
});

test("dispatch role: an agent beyond the label cap is unlabelled and its role is unknown", () => {
  const rows = Array.from({ length: 33 }, (_, index) =>
    agentRow(`actor-${index}`, "m", 1, "writer")
  );

  const responses = subagentResponses(rows);

  assert.equal(responses?.length, 33);
  assert.equal(responses?.at(-1)?.agent, undefined);
  assert.equal(responses?.at(-1)?.dispatchRole, "unknown");
});

test("agents dropped: a read with more than 32 distinct agents reports agentsDropped and 32 or fewer do not", () => {
  const many = Array.from({ length: 33 }, (_, index) =>
    agentRow(`actor-${index}`, "m", 1)
  );

  assert.equal(
    readHostUsage(
      "codex",
      { ...input, env: () => "host" },
      memoryFs({}),
      agentAdapter(many)
    ).agentsDropped,
    true
  );
  assert.equal(
    readHostUsage(
      "codex",
      { ...input, env: () => "host" },
      memoryFs({}),
      agentAdapter(many.slice(0, 32))
    ).agentsDropped,
    false
  );
});

test("model counters: each subagent response record carries summed counters for each model", () => {
  const [response] =
    subagentResponses([
      agentRow("a", "m1", 1),
      agentRow("a", "m1", 1),
      agentRow("a", "m2", 5),
    ]) ?? [];

  assert.deepEqual(
    Object.fromEntries(
      Object.entries(response?.models ?? {}).map(([key, counters]) => [
        key,
        [counters.input, counters.output, counters.cacheRead],
      ])
    ),
    { "m1#": [2, 4, 6], "m2#": [5, 2, 3] }
  );
});
