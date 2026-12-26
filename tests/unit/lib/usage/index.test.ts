import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { zstdCompressSync } from "node:zlib";

import {
  dispatchRoleOf,
  launchDigest,
} from "../../../../skills/dispatch/scripts/lib/usage/dispatch-role.ts";
import {
  foldHostUsage,
  nodeHostUsageFs,
} from "../../../../skills/dispatch/scripts/lib/usage/index.ts";
import {
  MAX_FILE_BYTES,
  MAX_TOTAL_BYTES,
  readTranscript,
  stageAt,
} from "../../../../skills/dispatch/scripts/lib/usage/read.ts";
import { pickCounters } from "../../../../skills/dispatch/scripts/lib/usage/rows.ts";
import type {
  ModelCall,
  StoreQuery,
  UsageRow,
} from "../../../../skills/dispatch/scripts/lib/usage/rows.ts";
import { sanitizeFacts } from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-facts.ts";
import { buildGenMetadataBlob } from "../../../helpers/agy-blob.ts";
import { defined } from "../../../helpers/guards.ts";
import { readHostUsage, readRaw } from "../../../helpers/host-usage.ts";
import { EMPTY_RUN } from "../../../helpers/run-facts.ts";
import { opencodeDb } from "../../../helpers/usage-db.ts";
import { missingDb, usageFs, query, lines } from "../../../helpers/usage-fs.ts";

// A query's own session id would name the session and bypass the env lookups under test.
const { sessionId: _queryId, ...unnamedQuery } = query;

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

  const fs = usageFs({
    "/home/.copilot/session-state/agent-session/events.jsonl": lines(
      ...records
    ),
  });

  const result = readHostUsage("copilot", { ...unnamedQuery, env }, fs);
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
  assert.equal(overflow.evidence?.billing.totalNanoAiu, 300);
  assert.equal(overflow.evidence?.actor, "partial");
  assert.ok(
    result.rows.every((r) => r.effort === null && r.maxDepth === undefined)
  );
  assert.doesNotMatch(JSON.stringify(result), /private-|wrong-session/u);
  assert.deepEqual(fs.reads, [
    path.normalize("/home/.copilot/session-state/agent-session/events.jsonl"),
  ]);
});

const input = {
  ...unnamedQuery,
  env: (_: string): string | undefined => undefined,
};

test("registry requires a registered host and its declared safe session id", () => {
  const fs = usageFs({});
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
      read: (q) => ({
        calls: [
          {
            role: "host",
            model: "m",
            effort: null,
            depth: 0,
            atMs: 0,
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
        ...usageFs({}),
        readDb: opencodeDb("ses_session-1", () => {
          openCalls += 1;

          return {};
        }),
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

test("the node database port opens a file read-only and never creates a missing one", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "usage-db-"));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const missing = path.join(dir, "nested", "missing.db");

  assert.throws(() => nodeHostUsageFs.readDb(missing, () => 0), {
    code: "ENOENT",
  });
  assert.equal(fs.existsSync(missing), false);

  const file = path.join(dir, "store.db");
  new DatabaseSync(file).close();

  assert.throws(() => {
    nodeHostUsageFs.readDb(file, (db) => {
      db.exec("CREATE TABLE t (id INTEGER)");
    });
  }, /readonly/u);
});

test("reader caps growing plain files and decoded compressed data", () => {
  let readMax = 0;
  let size = 1;
  let reads = 0;
  assert.ok(nodeHostUsageFs.decompress);

  const fs = {
    list: () => [],
    stat: () => ({ size, mtimeMs: 0 }),
    read: (_: string, max: number) => {
      reads += 1;
      readMax = max;

      return Buffer.alloc(max);
    },
    decompress: nodeHostUsageFs.decompress,
    readDb: nodeHostUsageFs.readDb,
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
    readDb: missingDb,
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
  readHostUsage("codex", { ...input, env: () => "host" }, usageFs({}), {
    codex: {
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

      const blob = buildGenMetadataBlob({
        input: 120,
        output: 15,
        cacheRead: 30,
        reasoning: 10,
        modelSlug: "gemini-4-argon-trial",
        lastStepIndex: 1,
        displayName: "Gemini 4 Argon (Medium)",
      });

      const stmt = db.prepare(
        "INSERT INTO gen_metadata (idx, data) VALUES (?, ?)"
      );

      stmt.run(0, blob);
    } finally {
      db.close();
    }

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
    role: "host" as const,
    model: "m",
    effort: "high",
    input: 10,
    output: 2,
    cacheRead: 1,
    atMs: 3000,
    depth: 0,
  };

  const result = readHostUsage(
    "codex",
    { ...input, env: () => "host" },
    usageFs({}),
    {
      codex: { read: () => ({ calls: [row] }) },
    }
  );

  assert.deepEqual(result.rows, [
    {
      stage: "plan",
      role: "host",
      model: "m",
      effort: "high",
      input: 10,
      output: 2,
      cacheRead: 1,
      bands: { le100k: { input: 10, output: 2, cacheRead: 1 } },
    },
  ]);
});

test("host phase: folds rows per stage, phase, role and key with bands and bounds each group", () => {
  const rows = [
    {
      role: "host" as const,
      model: "m",
      effort: "high",
      input: 10,
      output: 1,
      atMs: 500,
      depth: 0,
    },
    {
      role: "host" as const,
      model: "m",
      effort: "high",
      input: 20,
      output: 2,
      atMs: 1500,
      depth: 0,
    },
    {
      role: "host" as const,
      model: "m",
      effort: "high",
      input: 30,
      output: 3,
      atMs: 2500,
      depth: 0,
    },
    {
      role: "host" as const,
      model: "m",
      effort: "high",
      input: 40,
      output: 4,
      atMs: 3500,
      depth: 0,
    },
  ];

  const result = readHostUsage(
    "codex",
    {
      ...input,
      env: () => "host",
      stages: [{ stage: "plan", atMs: 0 }],
      phases: [
        { phase: "phase-a", atMs: 1000 },
        { phase: "phase-b", atMs: 2000 },
        { phase: "phase-a", atMs: 3000 },
      ],
    },
    usageFs({}),
    {
      codex: { read: () => ({ calls: rows }) },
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
    role: "host" as const,
    model: "complete",
    effort: null,
    input: 10,
    output: 2,
    atMs: 3000,
    depth: 0,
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
    usageFs({}),
    {
      codex: { read: () => ({ calls: rows }) },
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
    role: "subagent" as const,
    model: "m",
    effort: null,
    input: 10,
    output: 2,
    atMs: 100,
    depth: 1,
  };

  const rows = [
    { ...base, responseActor: "private-first" },
    { ...base, responseActor: "private-second" },
    {
      ...base,
      responseActor: "private-first",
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
    usageFs({}),
    { claude: { read: () => ({ calls: rows, response }) } }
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
    role: "subagent" as const,
    model: "m",
    effort: null,
    input: 4,
    output: 2,
    atMs: 3000,
    depth: 1,
  };

  const rows = Array.from({ length: 34 }, (_, i) => ({
    ...row,
    responseActor: `private-${i}`,
  }));

  const result = readHostUsage(
    "opencode",
    { ...input, env: () => "host" },
    usageFs({}),
    {
      opencode: {
        read: () => ({
          calls: rows,
        }),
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
        basis: "opencode-assistant-message",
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
  // The 32 aliased agents keep a row each; the two past the cap share one row without a label.
  assert.equal(result.rows.length, 33);
  assert.equal(
    result.rows.reduce((sum, r) => sum + r.input, 0),
    136
  );
});

test("readHostUsage computes subagentCount across 40 distinct subagents before 32-alias cap and tracks maxSubagentDepth", () => {
  const hostRow = {
    role: "host" as const,
    model: "m",
    effort: null,
    input: 10,
    output: 2,
    atMs: 2500,
    depth: 0,
    turns: 1,
    toolCalls: 2,
    toolTurns: 1,
    responseActor: "private-host",
  };

  const subRows = Array.from({ length: 40 }, (_, i) => ({
    role: "subagent" as const,
    model: "m",
    effort: null,
    input: 4,
    output: 1,
    atMs: 3000 + i,
    depth: i === 39 ? 3 : 1,
    turns: 1,
    toolCalls: 1,
    toolTurns: 1,
    responseActor: `private-sub-${i}`,
  }));

  const result = readHostUsage(
    "claude",
    { ...input, env: () => "host" },
    usageFs({}),
    {
      claude: {
        read: () => ({
          calls: [hostRow, ...subRows],
          userMessages: [2100, 2200],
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
  const subRowsOut = result.rows.filter((r) => r.role === "subagent");

  const sumOf = (
    pick: (r: (typeof subRowsOut)[number]) => number | undefined
  ) => subRowsOut.reduce((sum, r) => sum + (pick(r) ?? 0), 0);

  assert.equal(
    sumOf((r) => r.turns),
    40
  );
  assert.equal(
    sumOf((r) => r.toolCalls),
    40
  );
  assert.equal(
    sumOf((r) => r.toolTurns),
    40
  );
  assert.equal(Math.max(...subRowsOut.map((r) => r.maxDepth ?? 0)), 3);
  assert.doesNotMatch(JSON.stringify(result), /private-/u);

  const { responseActor: _omitActor, ...subWithoutActor } = defined(subRows[0]);

  const missingActor = readHostUsage(
    "claude",
    { ...input, env: () => "host" },
    usageFs({}),
    {
      claude: {
        read: () => ({
          calls: [hostRow, subWithoutActor],
        }),
      },
    }
  );

  assert.equal(missingActor.subagentCount, undefined);
});

test("readHostUsage omits subagentCount, maxSubagentDepth, userTurns, and turn/tool counters on partial transcript reads", () => {
  const hostRow = {
    role: "host" as const,
    model: "m",
    effort: null,
    input: 10,
    output: 2,
    atMs: 2500,
    depth: 0,
    turns: 1,
    toolCalls: 2,
    toolTurns: 1,
    responseActor: "h",
  };

  const subRow = {
    role: "subagent" as const,
    model: "m",
    effort: null,
    input: 5,
    output: 1,
    atMs: 3000,
    depth: 2,
    turns: 1,
    toolCalls: 1,
    toolTurns: 1,
    responseActor: "s",
  };

  const hostNoted = readHostUsage(
    "claude",
    { ...input, env: () => "host" },
    usageFs({}),
    {
      claude: {
        read: () => ({
          calls: [hostRow, subRow],
          notes: { host: { "unparsed lines": 1 } },
          userMessages: [2100, 2200, 2300],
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
    usageFs({}),
    {
      claude: {
        read: () => ({
          calls: [hostRow, subRow],
          notes: { subagent: { "read budget reached": 1 } },
          userMessages: [2100, 2200, 2300],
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

test("foldHostRows excludes skipped rows from turns and tool sums", () => {
  const base = {
    role: "host" as const,
    model: "m",
    effort: null,
    input: 10,
    output: 2,
    atMs: 1000,
    depth: 0,
    responseActor: "h",
  };

  const result = readHostUsage(
    "agy",
    { ...input, env: () => "host" },
    usageFs({}),
    {
      agy: {
        read: () => ({
          calls: [
            { ...base, turns: 1, toolCalls: 2, toolTurns: 1 },
            { ...base, skip: "repeat" as const },
          ],
        }),
      },
    }
  );

  assert.equal(result.rows[0]?.input, 20);
  assert.equal(result.rows[0]?.turns, 1);
  assert.equal(result.rows[0]?.toolCalls, 2);
  assert.equal(result.rows[0]?.toolTurns, 1);
});

const agentRow = (actor: string, model: string, inputTokens: number) => ({
  stage: "spec" as const,
  role: "subagent" as const,
  model,
  effort: null,
  input: inputTokens,
  output: 2,
  cacheRead: 3,
  atMs: 3000,
  depth: 1,
  turns: 1,
  responseActor: actor,
});

const ROLE_BRIEFS = {
  sessionName: "design",
  launches: (["explorer", "writer"] as const).map((role) => ({
    role,
    file: launchDigest(`${role}.md`),
  })),
};

/** A Codex read whose agents each name the brief of their role in `roles`. */
const readAgents = (
  rows: ModelCall[],
  roles: Record<string, "explorer" | "writer"> = {}
) =>
  readHostUsage(
    "codex",
    { ...input, env: () => "host", launches: ROLE_BRIEFS },
    usageFs({}),
    {
      codex: {
        read: () => ({
          calls: rows,
          agents: Object.entries(roles).map(([id, role]) => ({
            id,
            launchPrompt: `Read design/${role}.md`,
          })),
        }),
      },
    }
  );

const subagentResponses = (...read: Parameters<typeof readAgents>) =>
  readAgents(...read).responses?.filter(
    (response) => response.role === "subagent"
  );

test("dispatch role: each subagent response record takes the role of its agent and unknown without one", () => {
  const responses = subagentResponses(
    [agentRow("a", "m", 1), agentRow("a", "m", 2), agentRow("b", "m", 3)],
    { a: "explorer" }
  );

  assert.deepEqual(
    responses?.map((response) => [response.agent, response.dispatchRole]),
    [
      ["subagent-1", "explorer"],
      ["subagent-2", "unknown"],
    ]
  );
});

test("dispatch role: usage rows of one stage and model stay apart per agent and role", () => {
  const { rows } = readAgents(
    [
      agentRow("a", "m", 1),
      agentRow("b", "m", 2),
      agentRow("c", "m", 4),
      agentRow("d", "m", 8),
    ],
    { a: "explorer", b: "writer", c: "explorer" }
  );

  assert.deepEqual(
    rows.map((row) => [row.dispatchRole, row.input]),
    [
      ["explorer", 1],
      ["writer", 2],
      ["explorer", 4],
      ["unknown", 8],
    ]
  );
});

test("dispatch role: an agent beyond the label cap is unlabelled and its role is unknown", () => {
  const rows = Array.from({ length: 33 }, (_, index) =>
    agentRow(`actor-${index}`, "m", 1)
  );

  const responses = subagentResponses(
    rows,
    Object.fromEntries(rows.map((r) => [r.responseActor, "writer" as const]))
  );

  assert.equal(responses?.length, 33);
  assert.equal(responses?.at(-1)?.agent, undefined);
  assert.equal(responses?.at(-1)?.dispatchRole, "unknown");
});

test("agents dropped: a read with more than 32 distinct agents reports agentsDropped and 32 or fewer do not", () => {
  const many = Array.from({ length: 33 }, (_, index) =>
    agentRow(`actor-${index}`, "m", 1)
  );

  assert.equal(readAgents(many).agentsDropped, true);
  assert.equal(readAgents(many.slice(0, 32)).agentsDropped, false);
});

const stagedAgent = (actor: string, atMs: number): ModelCall => ({
  role: "subagent",
  model: "m",
  effort: null,
  input: 10,
  output: 2,
  depth: 1,
  turns: 1,
  atMs,
  responseActor: actor,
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
      stages: [
        { stage: "spec", atMs: 1000 },
        { stage: "implementation", atMs: 2000 },
        { stage: "code review", atMs: 3000 },
      ],
      launches: {
        sessionName: "design",
        launches: [
          { role: "verifier-lead", file: launchDigest("verifier.md") },
          { role: "writer", file: launchDigest("writer.md") },
        ],
      },
    },
    usageFs({}),
    {
      claude: {
        read: () => ({
          calls: [
            stagedAgent("v", 2000),
            stagedAgent("v", 3000),
            stagedAgent("v", 500),
            stagedAgent("w", 2000),
            stagedAgent("u", 3000),
            { ...stagedAgent("h", 3000), role: "host" },
          ],
          agents: [
            { id: "v", launchPrompt: "Read design/verifier.md" },
            { id: "w", launchPrompt: "Read design/writer.md" },
          ],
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

const stubAdapter = (rows: ModelCall[]) => ({
  read: () => ({
    calls: rows,
    agents: [{ id: "w", launchPrompt: "Read design/writer.md" }],
  }),
});

const readStub = (
  platform: "claude" | "codex",
  rows: ModelCall[],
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
      launches: {
        sessionName: "design",
        launches: [{ role: "writer", file: launchDigest("writer.md") }],
      },
      excludeWindows,
    },
    usageFs({}),
    { [platform]: stubAdapter(rows) }
  );

const inputOf = (result: ReturnType<typeof readStub>) =>
  result.rows.reduce((sum, row) => sum + row.input, 0);

test("an exclusion window drops rows of its host session at both edges and keeps the rest", () => {
  const rows = [999, 1000, 1500, 2000, 2001].map((at) => stagedAgent("a", at));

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
    { ...stagedAgent("child", 1500), role: "host" as const },
    stagedAgent("grandchild", 1500),
    stagedAgent("child", 3000),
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
  const own = {
    sessionName: "inc-folder",
    launches: [
      {
        role: "writer" as const,
        file: launchDigest(".state/briefs/writer-1.md"),
      },
    ],
  };

  const parent = {
    sessionName: "design-folder",
    launches: [
      {
        role: "child-orchestrator" as const,
        file: launchDigest(".state/briefs/orch.md"),
      },
    ],
  };

  const roleOf = (prompt: string) => dispatchRoleOf(prompt, [own, parent]);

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
    dispatchRoleOf("Read design-folder/.state/briefs/orch.md", [own]),
    "unknown"
  );
});

test("codex rows label host and subagent roles and keep an advisor row apart under its parent agent", () => {
  const advisor: ModelCall = {
    ...stagedAgent("w", 1500),
    model: "advisor-model",
    turns: 0,
    advisor: true,
    skip: "other-context",
  };

  const result = readStub(
    "codex",
    [
      { ...stagedAgent("h", 1000), role: "host" },
      stagedAgent("w", 1400),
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

// SECTION: named host sessions

const namedRow = (
  role: ModelCall["role"],
  actor: string,
  atMs: number,
  inputTokens = 10
): ModelCall => ({
  role,
  model: "m",
  effort: null,
  input: inputTokens,
  output: 1,
  atMs,
  depth: role === "host" ? 0 : 1,
  turns: 1,
  responseActor: actor,
});

/** An adapter that returns fixed rows and records the session id and call count it was asked for. */
const namedAdapter = (calls: ModelCall[]) => {
  const seen: string[] = [];

  return {
    seen,
    adapters: {
      claude: {
        read: (q: StoreQuery) => {
          seen.push(q.sessionId);

          return {
            calls,
          };
        },
      },
    },
  };
};

test("readHostUsage reads a named host session instead of the env one", () => {
  const { seen, adapters } = namedAdapter([namedRow("host", "h", 2500)]);

  const named = readHostUsage(
    "claude",
    { ...input, env: () => "env-host", sessionId: "named-host" },
    usageFs({}),
    adapters
  );

  assert.deepEqual(seen, ["named-host"]);
  assert.equal(named.unavailable, undefined);

  readHostUsage(
    "claude",
    { ...input, env: () => "env-host" },
    usageFs({}),
    adapters
  );

  assert.deepEqual(seen, ["named-host", "env-host"]);

  assert.equal(
    readHostUsage(
      "claude",
      { ...input, env: () => "env-host", sessionId: "../host" },
      usageFs({}),
      adapters
    ).unavailable,
    "invalid host id"
  );

  assert.equal(
    readHostUsage(
      "claude",
      { ...input, env: () => "env-host", sessionId: "" },
      usageFs({}),
      adapters
    ).unavailable,
    "no host id"
  );

  assert.equal(seen.length, 2);
});

test("readHostUsage reads a named host session with response labels numbered after the alias start", () => {
  const { adapters } = namedAdapter([
    namedRow("host", "h", 2500),
    namedRow("subagent", "s0", 2600),
    namedRow("subagent", "s1", 2700),
  ]);

  const start = { host: 1, subagent: 2 };

  const result = readHostUsage(
    "claude",
    { ...input, env: () => "env", aliasStart: start },
    usageFs({}),
    adapters
  );

  assert.deepEqual(result.aliasNext, { host: 2, subagent: 4 });

  assert.deepEqual(result.responses?.map((r) => r.agent).toSorted(), [
    "host-2",
    "subagent-3",
    "subagent-4",
  ]);

  const fresh = readHostUsage(
    "claude",
    { ...input, env: () => "env" },
    usageFs({}),
    adapters
  );

  assert.deepEqual(fresh.aliasNext, { host: 1, subagent: 2 });
  assert.deepEqual(start, { host: 1, subagent: 2 });
});

test("readHostUsage reads a named host session and returns aliasStart when no label is emitted", () => {
  const start = { host: 3, subagent: 4 };
  const { adapters } = namedAdapter([namedRow("host", "h", 2500)]);
  const base = { ...input, env: () => "env", aliasStart: start };

  const throwing = {
    claude: {
      read: (): never => {
        throw new Error("boom");
      },
    },
  };

  const results = [
    readHostUsage(null, base, usageFs({})),
    readHostUsage("claude", { ...base, env: () => "" }, usageFs({}), adapters),
    readHostUsage(
      "claude",
      { ...base, env: () => "../x" },
      usageFs({}),
      adapters
    ),
    readHostUsage(
      "claude",
      { ...base, startMs: Number.NaN },
      usageFs({}),
      adapters
    ),
    readHostUsage("claude", base, usageFs({}), throwing),
  ];

  for (const result of results) {
    assert.deepEqual(result.aliasNext, start);
    assert.notEqual(result.unavailable, undefined);
  }

  const unlabelled = readHostUsage("claude", base, usageFs({}), {
    claude: {
      read: () => {
        const { responseActor: _actor, ...call } = namedRow("host", "h", 2500);

        return { calls: [call] };
      },
    },
  });

  assert.deepEqual(unlabelled.aliasNext, start);
});

test("readHostUsage reads a named host session and stops labelling at the combined alias cap", () => {
  const { adapters } = namedAdapter(
    Array.from({ length: 5 }, (_, i) => namedRow("subagent", `s${i}`, 2600 + i))
  );

  const result = readHostUsage(
    "opencode",
    {
      ...input,
      env: () => "env",
      aliasStart: { host: 10, subagent: 20 },
    },
    usageFs({}),
    { opencode: adapters.claude }
  );

  const labels = result.responses?.flatMap((r) => r.agent ?? []) ?? [];

  assert.equal(labels.length, 2);
  assert.equal(result.agentsDropped, true);
  assert.deepEqual(result.aliasNext, { host: 10, subagent: 22 });
  assert.equal(result.subagentCount, 5);
});

test("usage rows and response records give one agent the same label", () => {
  const { turns: _turns, ...repeated } = namedRow("subagent", "a", 2600, 7);

  const { adapters } = namedAdapter([
    { ...repeated, skip: "repeat" },
    namedRow("subagent", "b", 2700, 20),
    namedRow("subagent", "a", 2800, 7),
  ]);

  const result = readHostUsage(
    "claude",
    { ...input, env: () => "env" },
    usageFs({}),
    adapters
  );

  assert.deepEqual(
    result.rows.map((row) => [row.agent, row.input]),
    [
      ["subagent-1", 14],
      ["subagent-2", 20],
    ]
  );

  // The repeated record is no response, so its tokens count in the usage row alone.
  assert.deepEqual(
    result.responses
      ?.filter((response) => response.agent !== undefined)
      .map(({ agent, models }) => [agent, models?.["m#"]?.input]),
    [
      ["subagent-2", 20],
      ["subagent-1", 7],
    ]
  );
});

test("readHostUsage reads a named host session once and folds host rows by round phase", () => {
  const rows = [
    namedRow("host", "h", 1000, 10),
    namedRow("host", "h", 1500, 20),
    namedRow("host", "h", 3000, 40),
    namedRow("subagent", "s", 1200, 99),
  ];

  const { seen, adapters } = namedAdapter(rows);

  const result = readHostUsage(
    "claude",
    {
      ...input,
      env: () => "env",
      roundPhases: [
        { phase: "round-a", atMs: 0 },
        { phase: "round-b", atMs: 2000 },
      ],
    },
    usageFs({}),
    adapters
  );

  assert.equal(seen.length, 1);

  assert.deepEqual(
    result.roundRows?.map((row) => [row.phase, row.role, row.input, row.turns]),
    [
      ["round-a", "host", 30, 2],
      ["round-b", "host", 40, 1],
    ]
  );

  const plain = readHostUsage(
    "claude",
    { ...input, env: () => "env" },
    usageFs({}),
    adapters
  );

  assert.equal(plain.roundRows, undefined);
});

test("readHostUsage reports a missing named session as unavailable without throwing", () => {
  const start = { host: 5, subagent: 6 };

  for (const platform of ["claude", "codex"] as const) {
    const result = readHostUsage(
      platform,
      {
        ...input,
        env: () => "other",
        sessionId: "gone",
        aliasStart: start,
      },
      usageFs({})
    );

    assert.equal(result.unavailable, "host id file missing");
    assert.deepEqual(result.rows, []);
    assert.deepEqual(result.aliasNext, start);
  }
});

test("stored facts keep an allowlisted host unavailable reason with no rows", () => {
  const facts = sanitizeFacts({
    ...EMPTY_RUN,
    hostUsages: [
      {
        platform: "claude",
        rows: [],
        unavailable: "host id not captured",
        agentsDropped: false,
      },
    ],
  });

  assert.equal(facts.hostUsages?.[0]?.unavailable, "host id not captured");
});

test("picked counters keep every reported counter and nothing else", () => {
  const record = {
    turns: 9,
    bands: {},
    input: 1,
    output: 2,
    cacheRead: 3,
    cacheWrite: 7,
    cacheWrite5m: 4,
    cacheWrite1h: 3,
    reasoning: 5,
  };

  assert.deepEqual(pickCounters(record), {
    input: 1,
    output: 2,
    cacheRead: 3,
    cacheWrite: 7,
    cacheWrite5m: 4,
    cacheWrite1h: 3,
    reasoning: 5,
  });

  assert.deepEqual(pickCounters({ input: 1, output: 2 }), {
    input: 1,
    output: 2,
  });
});

test("response groups sum cache writes of the rows that report them", () => {
  const write = (cacheWrite?: number) => ({
    ...namedRow("host", "h", 100),
    ...(cacheWrite !== undefined && { cacheWrite }),
  });

  const { adapters } = namedAdapter([
    write(5),
    write(7),
    { ...namedRow("subagent", "s", 100), input: 1 },
  ]);

  const facts = readHostUsage(
    "claude",
    { ...input, env: () => "env" },
    usageFs({}),
    adapters
  );

  assert.deepEqual(
    facts.responses?.map((r) => [r.role, r.observed, r.cacheWrite]),
    [
      ["host", 2, 12],
      ["subagent", 1, undefined],
    ]
  );
});

test("child session ids stay on the raw read and never reach folded facts", () => {
  const { adapters } = namedAdapter([namedRow("host", "h", 100)]);

  const withChildren = {
    claude: {
      ...adapters.claude,
      read: (q: StoreQuery) => ({
        ...adapters.claude.read(q),
        agents: [{ id: "child-secret" }],
      }),
    },
  };

  const named = { ...input, env: () => "env" };
  const raw = readRaw("claude", named, usageFs({}), withChildren);
  assert.deepEqual(raw.childSessionIds, ["child-secret"]);

  for (const facts of [
    foldHostUsage("claude", named, raw),
    readHostUsage("claude", named, usageFs({}), withChildren),
  ]) {
    assert.equal(facts.rows.length, 1);
    assert.doesNotMatch(JSON.stringify(facts), /child-secret|childSessionIds/u);
  }

  assert.deepEqual(readRaw(null, named, usageFs({})), {
    rows: [],
    unavailable: "no adapter",
  });
});

const tokens = (inputTokens: number, outputTokens: number) => ({
  input_tokens: inputTokens,
  output_tokens: outputTokens,
});

const advisorMessage = (id: string, at: number) => ({
  type: "assistant",
  timestamp: new Date(at).toISOString(),
  effort: "high",
  message: {
    id,
    model: "claude-haiku-5-5",
    content: [{ type: "tool_use", id: `${id}-t`, name: "Read", input: {} }],
    usage: {
      ...tokens(30, 6),
      iterations: [
        { type: "message", ...tokens(10, 2) },
        { type: "message", ...tokens(20, 4) },
        {
          type: "advisor_message",
          model: "claude-opus-5-5",
          ...tokens(7, 3),
        },
      ],
    },
  },
});

test("a host read with an advisor call keeps the agent's turns, tool counts and per-turn input", () => {
  const facts = readHostUsage(
    "claude",
    {
      ...query,
      env: (name) =>
        name === "CLAUDE_CODE_SESSION_ID" ? query.sessionId : undefined,
    },
    usageFs({
      "/home/.claude/projects/p/host.jsonl": lines(
        advisorMessage("m1", 3000),
        advisorMessage("m2", 3100)
      ),
    })
  );

  assert.deepEqual(
    facts.rows.map((r) => [
      r.model,
      r.effort,
      r.turns,
      r.toolCalls,
      r.toolTurns,
      r.input,
      r.output,
    ]),
    [
      ["claude-haiku-5-5", "high", 2, 2, 2, 60, 12],
      ["claude-opus-5-5", null, 0, 0, 0, 14, 6],
    ]
  );

  const [response] = facts.responses ?? [];

  assert.equal(facts.responses?.length, 1);
  assert.equal(response?.observed, 2);
  assert.equal(response?.uncachedInput, 60);
  assert.equal(response?.toolCalls, 2);
  assert.equal(response?.toolTurns, 2);
  assert.deepEqual(
    Object.entries(response?.models ?? {}).map(([key, m]) => [
      key,
      m.input,
      m.output,
    ]),
    [
      ["claude-haiku-5-5#high", 60, 12],
      ["claude-opus-5-5#", 14, 6],
    ]
  );
});

// SECTION: Cache rebuilds

const call = (
  actor: string,
  atMs: number,
  counts: Partial<UsageRow>
): UsageRow & { stage: "spec" } => ({
  stage: "spec",
  role: "subagent",
  responseActor: actor,
  model: "m",
  effort: null,
  input: 0,
  output: 1,
  atMs,
  ...counts,
});

const rebuildRows = (rows: (UsageRow & { stage: "spec" })[]) =>
  foldHostUsage("claude", input, { rows }).rows;

test("a rewrite of cached content after a wait counts as one rebuild", () => {
  const rows = rebuildRows([
    // Out of time order: the rule compares calls by time.
    call("a", 400_000, { input: 10, cacheWrite: 200_000 }),
    call("a", 1000, { cacheWrite: 200_000 }),
    call("a", 2000, { model: "adv", advisor: true, skip: "other-context" }),
    // A shrunk prompt (compaction) is no rebuild.
    call("a", 401_000, { cacheWrite: 50_000 }),
  ]);

  assert.deepEqual(
    rows.map((r) => [r.model, r.rebuilds]),
    [
      ["adv", { count: 0, longestWaitMs: 0, bands: {} }],
      [
        "m",
        {
          count: 1,
          longestWaitMs: 399_000,
          bands: {
            le272k: { input: 0, output: 0, cacheWrite: 200_000 },
          },
        },
      ],
    ]
  );
});

test("an agent without a reported cache write has no tally, and a measured one can count 0", () => {
  const rows = rebuildRows([
    call("zero", 1000, { input: 10, cacheWrite: 0 }),
    call("zero", 2000, { input: 10, cacheRead: 5, cacheWrite: 0 }),
    call("warm", 1000, { cacheWrite: 100 }),
    call("warm", 2000, { cacheRead: 100, cacheWrite: 10 }),
  ]);

  assert.deepEqual(
    rows.map((r) => r.rebuilds?.count),
    [undefined, 0]
  );
});

test("a rebuild of a call that wrote both classes survives the read-side gate", () => {
  const rows = rebuildRows([
    call("a", 1000, { cacheWrite: 1000 }),
    call("a", 2000, {
      cacheWrite: 1500,
      cacheWrite5m: 1000,
      cacheWrite1h: 500,
    }),
  ]);

  const tally = {
    count: 1,
    longestWaitMs: 1000,
    bands: {
      le100k: {
        input: 0,
        output: 0,
        cacheWrite: 1000,
        cacheWrite5m: 667,
        cacheWrite1h: 333,
      },
    },
  };

  assert.deepEqual(rows[0]?.rebuilds, tally);

  const kept = sanitizeFacts({
    ...EMPTY_RUN,
    hostUsages: [{ platform: "claude", rows }],
  });

  assert.deepEqual(kept.hostUsages?.[0]?.rows[0]?.rebuilds, tally);
});

const turn = (atMs: number, extra: Partial<ModelCall> = {}): ModelCall => ({
  role: "host",
  model: "m",
  effort: null,
  input: 10,
  output: 2,
  turns: 1,
  atMs,
  ...extra,
});

/** The stage of each call, by its `atMs`, when `marks` are placed on it. */
const markedStages = (
  calls: ModelCall[],
  marks: readonly { atMs: number; hostId?: string }[],
  agents: readonly { id: string; launchPrompt?: string }[] = []
) =>
  readHostUsage(
    "claude",
    {
      ...unnamedQuery,
      endMs: 20_000,
      env: () => "host",
      stages: [{ stage: "code review", atMs: 0 }],
      launches: {
        sessionName: "design",
        launches: [
          { role: "child-orchestrator", file: launchDigest("child.md") },
          { role: "utility", file: launchDigest("cold.md") },
        ],
      },
      renders: {
        marks,
        launches: {
          sessionName: "design",
          launches: [{ role: "utility", file: launchDigest("cold.md") }],
        },
      },
    },
    usageFs({}),
    { claude: { read: () => ({ calls, agents: [...agents] }) } }
  )
    .rows.map((row) => `${row.role}/${row.dispatchRole ?? "-"}/${row.stage}`)
    .toSorted();

/** The inputs of the rows that a mark at `atMs` moves; each call has its own power of two, so a sum names its calls. */
const stageOf = (calls: ModelCall[], atMs: number) => {
  const input = calls.map((call, index) => ({ ...call, input: 2 ** index }));

  return readHostUsage(
    "claude",
    {
      ...unnamedQuery,
      endMs: 20_000,
      env: () => "host",
      stages: [{ stage: "code review", atMs: 0 }],
      renders: {
        marks: [{ atMs }],
        launches: { sessionName: "design", launches: [] },
      },
    },
    usageFs({}),
    { claude: { read: () => ({ calls: input }) } }
  ).rows.flatMap((row) => (row.stage === "walkthrough" ? [row.input] : []));
};

test("a mark takes the latest turn that had started, for later records and whole seconds too", () => {
  // The message's later records follow the mark.
  assert.deepEqual(
    stageOf([turn(1000), turn(5000, { firstAtMs: 2000 }), turn(6000)], 3000),
    [2]
  );
  // A whole-second turn counts from the end of its second, so the next one in the mark's second is not picked.
  assert.deepEqual(
    stageOf(
      [turn(1000, { wholeSecond: true }), turn(3000, { wholeSecond: true })],
      3500
    ),
    [1]
  );
  // A skipped row is never chosen, and every row of the chosen message moves, a skipped one too.
  assert.deepEqual(
    stageOf(
      [
        turn(1000),
        turn(1000),
        turn(1000, { skip: "other-context" }),
        turn(2000, { skip: "other-context" }),
      ],
      3000
    ),
    [7]
  );
  assert.deepEqual(stageOf([turn(1000)], 20_001), []);
});

test("a mark stays with the agent that ran the render, and the cold-read agent is walkthrough", () => {
  const calls = [
    turn(1000),
    turn(2000, {
      role: "subagent",
      responseActor: "c",
    }),
    turn(2500, { role: "subagent", responseActor: "w" }),
    turn(9000, { role: "subagent", responseActor: "r" }),
  ];

  const agents = [
    { id: "c", launchPrompt: "Read design/child.md" },
    { id: "w" },
    { id: "r", launchPrompt: "Read design/cold.md" },
  ];

  // Without a host id of another session, the latest of host and child orchestrator ran it.
  assert.deepEqual(markedStages(calls, [{ atMs: 3000 }], agents), [
    "host/-/code review",
    "subagent/child-orchestrator/walkthrough",
    "subagent/unknown/code review",
    "subagent/utility/walkthrough",
  ]);
  assert.deepEqual(markedStages(calls, [{ atMs: 3000, hostId: "w" }], agents), [
    "host/-/code review",
    "subagent/child-orchestrator/code review",
    "subagent/unknown/walkthrough",
    "subagent/utility/walkthrough",
  ]);
  assert.deepEqual(
    markedStages(calls, [{ atMs: 3000, hostId: "elsewhere" }], agents),
    [
      "host/-/code review",
      "subagent/child-orchestrator/code review",
      "subagent/unknown/code review",
      "subagent/utility/walkthrough",
    ]
  );
});

test("a follow-up starts at the last user message before its reopening, in the session that reopened it", () => {
  const followUps = [
    { reopenedMs: 3000, own: true },
    { reopenedMs: 6000, own: true },
  ];

  const stagesOf = (
    userMessages: number[] | undefined,
    reopenings = followUps
  ) => {
    const read = readHostUsage(
      "claude",
      {
        ...unnamedQuery,
        endMs: 20_000,
        env: () => "host",
        stages: [
          { stage: "code review", atMs: 0 },
          ...reopenings.map(({ reopenedMs }) => ({
            stage: "implementation" as const,
            atMs: reopenedMs,
          })),
        ],
        followUps: reopenings,
      },
      usageFs({}),
      {
        claude: {
          read: () => ({
            calls: [turn(1500, { input: 1 }), turn(2500, { input: 2 })],
            ...(userMessages && { userMessages }),
          }),
        },
      }
    );

    return {
      rows: read.rows.map(({ stage, input }) => `${stage} ${input}`).toSorted(),
      userTurns: read.userTurnsByStage,
    };
  };

  assert.deepEqual(stagesOf([1000, 2000]), {
    rows: ["code review 1", "implementation 2"],
    userTurns: { "code review": 1, implementation: 1 },
  });

  const unmoved = ["code review 3"];

  // Another host session, one on the same platform included.
  assert.deepEqual(
    stagesOf(
      [1000, 2000],
      followUps.map((followUp) => ({ ...followUp, own: false }))
    ).rows,
    unmoved
  );
  assert.deepEqual(stagesOf(undefined).rows, unmoved);

  // A message before the previous reopening starts no later follow-up.
  assert.deepEqual(
    stagesOf(
      [1000],
      [
        { reopenedMs: 1200, own: false },
        { reopenedMs: 3000, own: true },
      ]
    ).rows,
    ["implementation 3"]
  );
});

/** The stages of one turn per step of a first delivery that verifies, and of its follow-up. */
const stagesAroundRequest = (request: number) => {
  const { rows } = readHostUsage(
    "claude",
    {
      ...unnamedQuery,
      endMs: 20_000,
      env: () => "host",
      stages: [
        { stage: "code review", atMs: 0 },
        { stage: "verification", atMs: 1000 },
        { stage: "code review", atMs: 2000 },
        { stage: "implementation", atMs: 3000 },
      ],
      followUps: [{ reopenedMs: 3000, own: true }],
    },
    usageFs({}),
    {
      claude: {
        read: () => ({
          calls: [200, 700, 1200, 1600, 2500, 3500].map((atMs, index) =>
            turn(atMs, { input: 2 ** index })
          ),
          userMessages: [request],
        }),
      },
    }
  );

  // A follow-up keeps its calls in rows of their own, so each stage is summed over its rows.
  return [...Map.groupBy(rows, ({ stage }) => stage)]
    .map(
      ([stage, own]) =>
        `${stage} ${own.reduce((sum, { input }) => sum + input, 0)}`
    )
    .toSorted();
};

test("a request during the first delivery keeps its verification and counts the rest as implementation", () => {
  assert.deepEqual(stagesAroundRequest(1400), [
    "code review 3",
    "implementation 48",
    "verification 12",
  ]);
  assert.deepEqual(stagesAroundRequest(500), [
    "code review 1",
    "implementation 50",
    "verification 12",
  ]);
});

const readFollowUps = (followUps?: { reopenedMs: number; own: boolean }[]) =>
  readHostUsage(
    "claude",
    {
      ...unnamedQuery,
      endMs: 20_000,
      env: () => "host",
      stages: [{ stage: "implementation", atMs: 0 }],
      ...(followUps && { followUps }),
    },
    usageFs({}),
    {
      claude: {
        read: () => ({
          calls: [500, 2500, 4500, 6500].map((atMs, index) =>
            turn(atMs, { input: 2 ** index })
          ),
          userMessages: [200, 2000, 4000],
        }),
      },
    }
  );

test("host calls and user messages of each follow-up fold apart", () => {
  const folded = readFollowUps([
    { reopenedMs: 3000, own: true },
    { reopenedMs: 5000, own: false },
  ]);

  // The first follow-up starts at its request; the second, which another session reopened, at its reopening.
  assert.deepEqual(
    folded.rows.map(({ followUp, input }) => `${followUp ?? "-"} ${input}`),
    ["- 1", "1 6", "2 8"]
  );
  assert.deepEqual(folded.userTurnsByFollowUp, [2, 0]);

  const plain = readFollowUps();
  assert.deepEqual(
    plain.rows.map(({ followUp, input }) => [followUp, input]),
    [[undefined, 15]]
  );
  assert.equal(plain.userTurnsByFollowUp, undefined);
});
