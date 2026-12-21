import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";

import { foldRows } from "../../../../skills/dispatch/scripts/lib/usage/bands.ts";
import {
  claudeCode,
  claudeUsage,
} from "../../../../skills/dispatch/scripts/lib/usage/claude.ts";
import { readHostUsage } from "../../../../skills/dispatch/scripts/lib/usage/index.ts";
import { lines, usageFs, query } from "../../../helpers/usage-fs.ts";

const effortMessage = (
  id: string,
  at: number,
  input: number,
  model = "opus"
) => ({
  type: "assistant",
  timestamp: new Date(at).toISOString(),
  effort: "high",
  message: {
    id,
    model,
    usage: {
      input_tokens: input,
      output_tokens: 2,
      cache_read_input_tokens: 3,
    },
    text: "secret transcript",
  },
});

test("turns: claude counts the last in-window message usage row fields once by stage and excludes synthetic usage", () => {
  const fs = usageFs({
    "/home/.claude/projects/p/host.jsonl": lines(
      effortMessage("a", 2000, 1),
      effortMessage("a", 3000, 5),
      effortMessage("second", 4000, 8),
      effortMessage("synthetic", 3000, 100, "<synthetic>"),
      effortMessage("late", 20_000, 100)
    ),
    "/home/.claude/projects/p/host/subagents/agent-1.jsonl": lines(
      effortMessage("a", 2400, 1),
      effortMessage("a", 2500, 7)
    ),
    "/home/.claude/projects/p/host/subagents/agent-2.jsonl": lines(
      effortMessage("a", 2600, 11)
    ),
  });

  const result = claudeCode.read(
    { ...query, startMs: 2000, budget: { remaining: 100_000 } },
    fs
  );

  assert.deepEqual(result.childSessionIds?.toSorted(), ["1", "2"]);

  assert.deepEqual(result.rows, [
    {
      stage: "plan",
      role: "host",
      model: "opus",
      effort: "high",
      depth: 0,
      turns: 1,
      toolCalls: 0,
      toolTurns: 0,
      atMs: 3000,
      reasoningInOutput: true,
      input: 5,
      output: 2,
      cacheRead: 3,
    },
    {
      stage: "plan",
      role: "host",
      model: "opus",
      effort: "high",
      depth: 0,
      atMs: 4000,
      reasoningInOutput: true,
      turns: 1,
      toolCalls: 0,
      toolTurns: 0,
      input: 8,
      output: 2,
      cacheRead: 3,
    },
    {
      stage: "plan",
      role: "subagent",
      model: "opus",
      effort: "high",
      depth: 1,
      dispatchRole: "unknown",
      turns: 1,
      toolCalls: 0,
      toolTurns: 0,
      atMs: 2500,
      reasoningInOutput: true,
      input: 7,
      output: 2,
      cacheRead: 3,
    },
    {
      stage: "plan",
      role: "subagent",
      model: "opus",
      effort: "high",
      depth: 1,
      dispatchRole: "unknown",
      turns: 1,
      toolCalls: 0,
      toolTurns: 0,
      atMs: 2600,
      reasoningInOutput: true,
      input: 11,
      output: 2,
      cacheRead: 3,
    },
  ]);

  const facts = readHostUsage(
    "claude",
    {
      ...query,
      startMs: 2000,
      env: (name) =>
        name === "CLAUDE_CODE_SESSION_ID" ? query.sessionId : undefined,
    },
    fs
  );

  assert.deepEqual(
    facts.responses?.map((r) => [
      r.agent,
      r.basis,
      r.coverage,
      r.observed,
      r.uncachedInput,
    ]),
    [
      ["host-1", "claude-assistant-message", "complete", 2, 13],
      ["subagent-1", "claude-assistant-message", "complete", 1, 7],
      ["subagent-2", "claude-assistant-message", "complete", 1, 11],
    ]
  );
  assert.ok(!JSON.stringify(result).includes("secret transcript"));
});

const plainMessage = (id: string, input: number) => ({
  type: "assistant",
  timestamp: new Date(3000).toISOString(),
  message: { id, model: "m", usage: { input_tokens: input, output_tokens: 1 } },
});

test("claude selects only the current transcript and its children", () => {
  const older = "/home/.claude/projects/old/host.jsonl";
  const newer = "/home/.claude/projects/new/host.jsonl";

  const fs = usageFs(
    {
      [older]: lines(plainMessage("old", 1)),
      [newer]: lines(plainMessage("new", 2)),
      "/home/.claude/projects/old/host/subagents/agent-old.jsonl": lines(
        plainMessage("old-child", 4)
      ),
      "/home/.claude/projects/new/host/subagents/agent-new.jsonl": lines(
        plainMessage("new-child", 8)
      ),
    },
    { [older]: 100, [newer]: 200 }
  );

  const result = claudeCode.read(
    { ...query, budget: { remaining: 100_000 } },
    fs
  );

  assert.deepEqual(
    result.rows.map((row) => row.input),
    [2, 8]
  );
  assert.equal(fs.reads.length, 2);
  assert.ok(fs.reads.every((file) => !file.includes("old")));

  const unrelated = usageFs({
    "/home/.claude/projects/p/other.jsonl": "private",
    "/home/.claude/projects/p/other/subagents/agent-1.jsonl": "private",
  });

  assert.equal(
    claudeCode.read(
      { ...query, sessionId: "missing", budget: { remaining: 1000 } },
      unrelated
    ).unavailable,
    "host id file missing"
  );
  assert.deepEqual(unrelated.reads, []);
});

test("claude hides host read errors and retains child counters", () => {
  const host = "/home/.claude/projects/p/host.jsonl";
  const child = "/home/.claude/projects/p/host/subagents/agent-1.jsonl";

  const message = {
    type: "assistant",
    timestamp: new Date(3000).toISOString(),
    message: {
      id: "a",
      model: "m",
      usage: { input_tokens: 2, output_tokens: 1 },
    },
  };

  const fs = usageFs({ [host]: "x", [child]: lines(message) });

  for (const [code, expected] of [
    ["EACCES", "read-error:EACCES"],
    ["PRIVATE", "read-error:EUNKNOWN"],
  ]) {
    const result = claudeCode.read(
      { ...query, budget: { remaining: 10_000 } },
      {
        ...fs,
        read: (file, max) => {
          if (file.endsWith("host.jsonl")) {
            throw Object.assign(new Error("private sentinel"), { code });
          }

          return fs.read(file, max);
        },
      }
    );

    assert.equal(result.unavailable, expected);
    assert.equal(result.rows[0]?.role, "subagent");
    assert.ok(!JSON.stringify(result).includes("private sentinel"));
  }
});

test("claude ignores unrelated records, rejects malformed usage, and keeps valid children", () => {
  const host = "/home/.claude/projects/p/host.jsonl";

  const good = {
    type: "assistant",
    timestamp: new Date(3000).toISOString(),
    message: {
      id: "retry",
      model: "m",
      usage: { input_tokens: 6, output_tokens: 1 },
    },
  };

  const malformedUsage = {
    ...good,
    message: {
      ...good.message,
      usage: { input_tokens: 2, output_tokens: 1, cache_read_input_tokens: -1 },
    },
  };

  const missingModel = {
    ...good,
    message: { ...good.message, id: "missing-model", model: null },
  };

  const missingTime = {
    ...good,
    timestamp: "invalid",
    message: { ...good.message, id: "missing-time" },
  };

  const fs = usageFs({
    [host]: lines(
      null,
      5,
      { type: "user" },
      malformedUsage,
      missingModel,
      missingTime,
      good
    ),
  });

  const result = claudeCode.read(
    { ...query, budget: { remaining: 10_000 } },
    fs
  );

  assert.equal(result.rows[0]?.input, 6);
  assert.equal(result.notes?.host?.["unparsed lines"], 3);
  assert.equal(result.unavailable, undefined);

  const child = "/home/.claude/projects/p/host/subagents/agent-1.jsonl";

  const childMessage = {
    type: "assistant",
    timestamp: new Date(3000).toISOString(),
    message: {
      id: "child",
      model: "m",
      usage: { input_tokens: 2, output_tokens: 1 },
    },
  };

  const partial = claudeCode.read(
    { ...query, budget: { remaining: 10_000 } },
    usageFs({ [host]: "{bad\n", [child]: lines(childMessage) })
  );

  assert.equal(partial.unavailable, "no usage records");
  assert.equal(partial.notes?.host?.["unparsed lines"], 1);
  assert.equal(partial.rows[0]?.role, "subagent");
});

test("claude honors its config root and skips stale child files", () => {
  const host = "/custom/projects/p/host.jsonl";
  const child = "/custom/projects/p/host/subagents/agent-stale.jsonl";

  const message = {
    type: "assistant",
    timestamp: new Date(3000).toISOString(),
    message: {
      id: "x",
      model: "m",
      usage: { input_tokens: 2, output_tokens: 1 },
    },
  };

  const fs = usageFs(
    { [host]: lines(message), [child]: lines(message) },
    { [child]: 1000 }
  );

  const result = claudeCode.read(
    {
      ...query,
      startMs: 2000,
      env: (name) => (name === "CLAUDE_CONFIG_DIR" ? "/custom" : undefined),
      budget: { remaining: 10_000 },
    },
    fs
  );

  assert.deepEqual(
    result.rows.map((row) => row.role),
    ["host"]
  );
  assert.equal(fs.reads.length, 1);
  assert.ok(!fs.reads.some((file) => file.includes("agent-stale")));
});

test("claude retains host rows and notes child size and exhausted-budget stops", () => {
  const host = "/home/.claude/projects/p/host.jsonl";
  const child = "/home/.claude/projects/p/host/subagents/agent-1.jsonl";

  const message = {
    type: "assistant",
    timestamp: new Date(3000).toISOString(),
    message: {
      id: "a",
      model: "m",
      usage: { input_tokens: 2, output_tokens: 1 },
    },
  };

  const text = lines(message);
  const oversizedFs = usageFs({ [host]: text, [child]: "x" });

  const oversized = claudeCode.read(
    { ...query, budget: { remaining: 256 * 1024 * 1024 } },
    {
      ...oversizedFs,
      stat: (file) =>
        file.endsWith("agent-1.jsonl")
          ? { size: 64 * 1024 * 1024 + 1, mtimeMs: 10_000 }
          : oversizedFs.stat(file),
    }
  );

  assert.equal(oversized.rows.length, 1);
  assert.equal(oversized.notes?.subagent?.["subagents over size cap"], 1);
  assert.equal(oversizedFs.reads.length, 1);

  const budgetFs = usageFs({ [host]: text, [child]: text });

  const exhausted = claudeCode.read(
    { ...query, budget: { remaining: Buffer.byteLength(text) } },
    budgetFs
  );

  assert.equal(exhausted.rows.length, 1);
  assert.equal(exhausted.notes?.subagent?.["read budget reached"], 1);
  assert.equal(budgetFs.reads.length, 1);

  const hostOversizedFs = usageFs({ [host]: "x", [child]: text });

  const hostOversized = claudeCode.read(
    { ...query, budget: { remaining: 256 * 1024 * 1024 } },
    {
      ...hostOversizedFs,
      stat: (file) =>
        file.endsWith("host.jsonl")
          ? { size: 64 * 1024 * 1024 + 1, mtimeMs: 10_000 }
          : hostOversizedFs.stat(file),
    }
  );

  assert.equal(hostOversized.unavailable, "transcript over size cap");
  assert.equal(hostOversized.rows[0]?.role, "subagent");
});

test("claude preserves host counters when child listing or stat fails", () => {
  const host = "/home/.claude/projects/p/host.jsonl";
  const child = "/home/.claude/projects/p/host/subagents/agent-1.jsonl";

  const msg = {
    type: "assistant",
    timestamp: new Date(3000).toISOString(),
    message: {
      id: "x",
      model: "m",
      usage: { input_tokens: 2, output_tokens: 1 },
    },
  };

  const fs = usageFs({ [host]: lines(msg), [child]: lines(msg) });

  const listFailure = claudeCode.read(
    { ...query, budget: { remaining: 10_000 } },
    {
      ...fs,
      list: (dir) => {
        if (dir.endsWith("subagents")) {
          throw new Error("private");
        }

        return fs.list(dir);
      },
    }
  );

  assert.equal(listFailure.rows[0]?.role, "host");
  assert.equal(listFailure.notes?.subagent?.["unreadable files"], 1);

  const statFailure = claudeCode.read(
    { ...query, budget: { remaining: 10_000 } },
    {
      ...fs,
      stat: (file) => {
        if (file.endsWith("agent-1.jsonl")) {
          throw new Error("private");
        }

        return fs.stat(file);
      },
    }
  );

  assert.equal(statFailure.rows[0]?.role, "host");
  assert.equal(statFailure.notes?.subagent?.["unreadable files"], 1);
});

test("claude refuses all attribution when a matching project cannot be inspected", () => {
  const host = "/home/.claude/projects/accessible/host.jsonl";
  const inaccessible = "/home/.claude/projects/blocked/host.jsonl";

  const msg = {
    type: "assistant",
    timestamp: new Date(3000).toISOString(),
    message: {
      id: "x",
      model: "m",
      usage: { input_tokens: 2, output_tokens: 1 },
    },
  };

  const fs = usageFs({ [host]: lines(msg), [inaccessible]: "x" });

  const result = claudeCode.read(
    { ...query, budget: { remaining: 10_000 } },
    {
      ...fs,
      stat: (file) => {
        if (file.includes("blocked")) {
          throw Object.assign(new Error("private"), { code: "EACCES" });
        }

        return fs.stat(file);
      },
    }
  );

  assert.equal(result.unavailable, "read-error:EACCES");
  assert.deepEqual(result.rows, []);
  assert.deepEqual(fs.reads, []);
});

test("claude reports selected host and child files that vanish before read", () => {
  const host = "/home/.claude/projects/p/host.jsonl";
  const child = "/home/.claude/projects/p/host/subagents/agent-1.jsonl";

  const msg = {
    type: "assistant",
    timestamp: new Date(3000).toISOString(),
    message: {
      id: "x",
      model: "m",
      usage: { input_tokens: 2, output_tokens: 1 },
    },
  };

  const fs = usageFs({ [host]: lines(msg), [child]: lines(msg) });

  for (const role of ["host", "subagent"]) {
    let calls = 0;

    const result = claudeCode.read(
      { ...query, budget: { remaining: 10_000 } },
      {
        ...fs,
        stat: (file) => {
          const selected =
            role === "host"
              ? file.endsWith("host.jsonl")
              : file.endsWith("agent-1.jsonl");

          return selected && (calls += 1) === 2 ? null : fs.stat(file);
        },
      }
    );

    if (role === "host") {
      assert.equal(result.unavailable, "read-error:ENOENT");
    } else {
      assert.equal(result.notes?.subagent?.["unreadable files"], 1);
      assert.equal(result.rows[0]?.role, "host");
    }
  }

  const vanished =
    "/home/.claude/projects/p/host/subagents/agent-vanished.jsonl";

  const discoveryFs = usageFs({
    [host]: lines(msg),
    [vanished]: lines(msg),
    [child]: lines(msg),
  });

  const discoveryResult = claudeCode.read(
    { ...query, budget: { remaining: 10_000 } },
    {
      ...discoveryFs,
      stat: (file) =>
        file.endsWith("agent-vanished.jsonl") ? null : discoveryFs.stat(file),
    }
  );

  assert.equal(discoveryResult.notes?.subagent?.["unreadable files"], 1);
  assert.deepEqual(
    discoveryResult.rows.map((row) => row.role),
    ["host", "subagent"]
  );
});

test("claude usage keeps per-model counters and aggregate totals", () => {
  const usage = claudeUsage(
    JSON.stringify({
      type: "result",
      modelUsage: {
        "claude-sonnet-4-5": {
          inputTokens: 100,
          outputTokens: 20,
          cacheReadInputTokens: 300,
          cacheCreationInputTokens: 40,
        },
        "claude-haiku-4-5": { inputTokens: 5, outputTokens: 1 },
      },
    })
  );

  assert.deepEqual(usage?.models, {
    "claude-sonnet-4-5": {
      input: 100,
      output: 20,
      cacheRead: 300,
      cacheWrite: 40,
    },
    "claude-haiku-4-5": { input: 5, output: 1 },
  });
  assert.deepEqual(
    [usage?.input, usage?.output, usage?.cacheRead, usage?.cacheWrite],
    [105, 21, 300, 40]
  );
  assert.deepEqual(usage?.actualModels, [
    "claude-sonnet-4-5",
    "claude-haiku-4-5",
  ]);
});

test("key bound: claude usage keeps 9 models and bounds 40 models to 32 plus other", () => {
  const nineModels = Object.fromEntries(
    Array.from({ length: 9 }, (_, i) => [
      `m${i}`,
      { inputTokens: (i + 1) * 10, outputTokens: 1 },
    ])
  );

  const nine = claudeUsage(
    JSON.stringify({ type: "result", modelUsage: nineModels })
  );

  assert.equal(nine?.provenance, "claude.result.modelUsage");
  assert.equal(Object.keys(nine?.models ?? {}).length, 9);

  const fortyModels = Object.fromEntries(
    Array.from({ length: 40 }, (_, i) => [
      `m${String(i).padStart(2, "0")}`,
      { inputTokens: (i + 1) * 100, outputTokens: 1 },
    ])
  );

  const forty = claudeUsage(
    JSON.stringify({ type: "result", modelUsage: fortyModels })
  );

  assert.equal(forty?.provenance, "claude.result.modelUsage");
  const keys = Object.keys(forty?.models ?? {});
  assert.equal(keys.length, 33);
  assert.ok(keys.includes("other"));
  assert.equal("m00" in (forty?.models ?? {}), false);
  assert.equal("m07" in (forty?.models ?? {}), false);
  assert.equal("m08" in (forty?.models ?? {}), true);
});

const sonnetMessage = (id: string, input: number) => ({
  type: "assistant",
  timestamp: new Date(3000).toISOString(),
  message: {
    id,
    model: "claude-sonnet-4-5",
    usage: { input_tokens: input, output_tokens: 1 },
  },
});

test("claude nested subagents count depth-2 transcripts", () => {
  const result = claudeCode.read(
    { ...query, budget: { remaining: 100_000 } },
    usageFs({
      "/home/.claude/projects/p/host.jsonl": lines(sonnetMessage("h", 1)),
      "/home/.claude/projects/p/host/subagents/agent-1.jsonl": lines(
        sonnetMessage("s1", 2)
      ),
      "/home/.claude/projects/p/host/subagents/agent-1/subagents/agent-2.jsonl":
        lines(sonnetMessage("s2", 3)),
    })
  );

  assert.deepEqual(
    result.rows.map((r) => [r.role, r.depth, r.input]),
    [
      ["host", 0, 1],
      ["subagent", 1, 2],
      ["subagent", 2, 3],
    ]
  );
});

test("claude cache split carries 5m and 1h counters in host transcripts, stdout, and banded folds", () => {
  const splitMsg = {
    type: "assistant",
    timestamp: new Date(3000).toISOString(),
    message: {
      id: "split",
      model: "claude-haiku-5-5",
      usage: {
        input_tokens: 10,
        output_tokens: 2,
        cache_read_input_tokens: 3,
        cache_creation_input_tokens: 15,
        cache_creation: {
          ephemeral_5m_input_tokens: 5,
          ephemeral_1h_input_tokens: 10,
        },
      },
    },
  };

  const unsplitMsg = {
    type: "assistant",
    timestamp: new Date(3100).toISOString(),
    message: {
      id: "unsplit",
      model: "claude-haiku-5-5",
      usage: {
        input_tokens: 20,
        output_tokens: 4,
        cache_creation_input_tokens: 8,
      },
    },
  };

  const hostResult = claudeCode.read(
    { ...query, budget: { remaining: 100_000 } },
    usageFs({
      "/home/.claude/projects/p/host.jsonl": lines(splitMsg, unsplitMsg),
    })
  );

  assert.equal(hostResult.rows[0]?.cacheWrite, 15);
  assert.equal(hostResult.rows[0]?.cacheWrite5m, 5);
  assert.equal(hostResult.rows[0]?.cacheWrite1h, 10);
  assert.equal(hostResult.rows[1]?.cacheWrite, 8);
  assert.equal(hostResult.rows[1]?.cacheWrite5m, undefined);
  assert.equal(hostResult.rows[1]?.cacheWrite1h, undefined);

  const folded = foldRows(hostResult.rows);
  assert.deepEqual(folded.models["claude-haiku-5-5#"]?.bands?.le100k, {
    input: 30,
    output: 6,
    cacheRead: 3,
    cacheWrite: 23,
    cacheWrite5m: 5,
    cacheWrite1h: 10,
  });

  const stdoutUsage = claudeUsage(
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
    scope: "invocation",
    provenance: "claude.result.usage",
    inputSemantics: "uncached",
  });
});

test("streaming tool_use blocks accumulate unique ids across chunks without duplicating tool calls", () => {
  const host = "/home/.claude/projects/p/host.jsonl";

  const chunk1 = {
    type: "assistant",
    timestamp: new Date(2500).toISOString(),
    message: {
      id: "msg-stream",
      model: "claude-sonnet-4-5",
      content: [
        {
          type: "tool_use",
          id: "toolu_1",
          name: "Read",
          input: { path: "/secret/file.ts" },
        },
      ],
      usage: { input_tokens: 10, output_tokens: 2 },
    },
  };

  const chunk2 = {
    type: "assistant",
    timestamp: new Date(2600).toISOString(),
    message: {
      id: "msg-stream",
      model: "claude-sonnet-4-5",
      content: [
        {
          type: "tool_use",
          id: "toolu_1",
          name: "Read",
          input: { path: "/secret/file.ts" },
        },
        {
          type: "tool_use",
          id: "toolu_2",
          name: "Grep",
          input: { pattern: "secret-arg" },
        },
      ],
      usage: { input_tokens: 10, output_tokens: 8 },
    },
  };

  const textOnly = {
    type: "assistant",
    timestamp: new Date(2800).toISOString(),
    message: {
      id: "msg-text",
      model: "claude-sonnet-4-5",
      content: [{ type: "text", text: "secret answer" }],
      usage: { input_tokens: 5, output_tokens: 3 },
    },
  };

  const fs = usageFs({ [host]: lines(chunk1, chunk2, textOnly) });

  const result = claudeCode.read(
    { ...query, budget: { remaining: 100_000 } },
    fs
  );

  assert.equal(result.rows.length, 2);
  assert.equal(result.rows[0]?.toolCalls, 2);
  assert.equal(result.rows[0]?.toolTurns, 1);
  assert.equal(result.rows[1]?.toolCalls, 0);
  assert.equal(result.rows[1]?.toolTurns, 0);
  assert.ok(!JSON.stringify(result).includes("secret"));
});

const assistant = (id: string, at: number) => ({
  type: "assistant",
  timestamp: new Date(at).toISOString(),
  message: {
    id,
    model: "claude-sonnet-4-5",
    content: [{ type: "text", text: "ok" }],
    usage: { input_tokens: 4, output_tokens: 2 },
  },
});

test("claude extracts root host user turns by stage while excluding meta and tool_result wrappers", () => {
  const host = "/home/.claude/projects/p/host.jsonl";
  const child = "/home/.claude/projects/p/host/subagents/agent-1.jsonl";

  const fs = usageFs({
    [host]: lines(
      {
        type: "user",
        timestamp: new Date(500).toISOString(),
        message: { role: "user", content: "spec prompt secret" },
      },
      {
        type: "user",
        timestamp: new Date(1000).toISOString(),
        isMeta: true,
        message: { role: "user", content: "meta" },
      },
      {
        type: "user",
        timestamp: new Date(1500).toISOString(),
        toolUseResult: { stdout: "x" },
        message: { role: "user", content: "tool result wrapper" },
      },
      {
        type: "user",
        timestamp: new Date(1800).toISOString(),
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "t1", content: "out" }],
        },
      },
      assistant("h1", 1900),
      {
        type: "user",
        timestamp: new Date(2500).toISOString(),
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "t2", content: "out" },
            { type: "text", text: "user follow-up" },
          ],
        },
      },
      {
        type: "user",
        timestamp: new Date(3000).toISOString(),
        message: { role: "user", content: "second plan prompt" },
      },
      assistant("h2", 3200),
      {
        type: "user",
        timestamp: new Date(20_000).toISOString(),
        message: { role: "user", content: "out of window" },
      }
    ),
    [child]: lines(
      {
        type: "user",
        timestamp: new Date(2600).toISOString(),
        message: { role: "user", content: "subagent prompt" },
      },
      assistant("c1", 2700)
    ),
  });

  const result = claudeCode.read(
    { ...query, budget: { remaining: 100_000 } },
    fs
  );

  assert.equal(result.userTurns, 3);
  assert.deepEqual(result.userTurnsByStage, { spec: 1, plan: 2 });
  assert.ok(!JSON.stringify(result).includes("spec prompt secret"));
});

const toolMessage = (id: string, at: number, tools: number) => ({
  type: "assistant",
  timestamp: new Date(at).toISOString(),
  message: {
    id,
    model: "claude-sonnet-4-5",
    content: Array.from({ length: tools }, (_, i) => ({
      type: "tool_use",
      id: `${id}-t${i}`,
      name: "Read",
      input: {},
    })),
    usage: { input_tokens: 5, output_tokens: 2 },
  },
});

test("claude emits tool calls and unified turns on subagent and delegate rows", async () => {
  const { collectClaudeUsage } =
    await import("../../../../skills/dispatch/scripts/lib/usage/claude.ts");

  const host = "/home/.claude/projects/p/host.jsonl";
  const child = "/home/.claude/projects/p/host/subagents/agent-1.jsonl";

  const fs = usageFs({
    [host]: lines(
      {
        type: "user",
        timestamp: new Date(1000).toISOString(),
        message: { role: "user", content: "delegate prompt" },
      },
      toolMessage("d1", 1500, 1)
    ),
    [child]: lines(toolMessage("s1", 2500, 3)),
  });

  const delegateResult = collectClaudeUsage(
    { ...query, budget: { remaining: 100_000 } },
    fs,
    {
      projectDir: "p",
      rootRole: "delegate",
    }
  );

  assert.equal(delegateResult.userTurns, undefined);
  assert.equal(delegateResult.userTurnsByStage, undefined);
  assert.deepEqual(
    delegateResult.rows.map((r) => [r.role, r.turns, r.toolCalls, r.toolTurns]),
    [
      ["delegate", 1, 1, 1],
      ["subagent", 1, 3, 1],
    ]
  );
});

const briefDigest = (relative: string) =>
  crypto.createHash("sha256").update(relative).digest("hex").slice(0, 16);

const launchPrompt = (content: unknown) => ({
  type: "user",
  parentUuid: null,
  timestamp: new Date(3000).toISOString(),
  message: { role: "user", content },
});

const explorerLaunch = [
  {
    role: "explorer" as const,
    file: briefDigest(".state/briefs/explorer-2.md"),
  },
];

const subagentRoles = (
  subagentText: string,
  launches: {
    role: "explorer" | "writer" | "reviewer" | "utility" | "child-orchestrator";
    file: string;
  }[]
) =>
  claudeCode
    .read(
      {
        ...query,
        budget: { remaining: 100_000 },
        sessionName: "design-session",
        launches,
      },
      usageFs({
        "/home/.claude/projects/p/host.jsonl": lines(sonnetMessage("h", 1)),
        "/home/.claude/projects/p/host/subagents/agent-1.jsonl": subagentText,
      })
    )
    .rows.filter((row) => row.role === "subagent")
    .map((row) => row.dispatchRole);

test("dispatch role: a subagent whose first record names a brief of its session takes that launch role", () => {
  assert.deepEqual(
    subagentRoles(
      lines(
        launchPrompt("Read design-session/.state/briefs/explorer-2.md first."),
        sonnetMessage("s1", 2)
      ),
      explorerLaunch
    ),
    ["explorer"]
  );
});

const explorerRoleOf = (text: string) =>
  subagentRoles(
    lines(launchPrompt(text), sonnetMessage("s1", 2)),
    explorerLaunch
  );

test("dispatch role: a sentence mark after the path keeps the match, and a longer file name does not match", () => {
  assert.deepEqual(
    explorerRoleOf("Read design-session/.state/briefs/explorer-2.md."),
    ["explorer"]
  );
  assert.deepEqual(
    explorerRoleOf("Brief design-session/.state/briefs/explorer-2.md: line 1"),
    ["explorer"]
  );
  assert.deepEqual(
    explorerRoleOf(
      "Read design-session/.state/briefs/explorer-2.md.bak first."
    ),
    ["unknown"]
  );
});

test("dispatch role: Windows backslash paths in the decoded prompt match the record", () => {
  assert.deepEqual(
    subagentRoles(
      lines(
        launchPrompt(
          "Brief: C:\\work\\design-session\\.state\\briefs\\explorer-2.md"
        ),
        sonnetMessage("s1", 2)
      ),
      explorerLaunch
    ),
    ["explorer"]
  );
});

test("dispatch role: a session path that is not a markdown file does not hide the brief path after it", () => {
  assert.deepEqual(
    subagentRoles(
      lines(
        launchPrompt(
          "Worktree design-session/.state/worktrees/work-a and brief design-session/.state/briefs/explorer-2.md"
        ),
        sonnetMessage("s1", 2)
      ),
      explorerLaunch
    ),
    ["explorer"]
  );
});

test("dispatch role: a native prompt name with an index bracket stays part of the matched path", () => {
  const file = ".state/reviews/r1/prompts/reviewer[0].md";

  assert.deepEqual(
    subagentRoles(
      lines(
        launchPrompt(`Prompt design-session/${file}`),
        sonnetMessage("s1", 2)
      ),
      [{ role: "reviewer", file: briefDigest(file) }]
    ),
    ["reviewer"]
  );
});

const sonnetAt = (id: string, ms: number) => ({
  ...sonnetMessage(id, 1),
  timestamp: new Date(ms).toISOString(),
});

test("subagent spans: a subagent that names a launched file reports its first and last message time", () => {
  const file = ".state/reviews/r1/prompts/reviewer[0].md";

  const read = (launches: { role: "reviewer"; file: string }[]) =>
    claudeCode.read(
      {
        ...query,
        budget: { remaining: 100_000 },
        sessionName: "design-session",
        launches,
      },
      usageFs({
        "/home/.claude/projects/p/host.jsonl": lines(sonnetMessage("h", 1)),
        "/home/.claude/projects/p/host/subagents/agent-1.jsonl": lines(
          launchPrompt(`Prompt design-session/${file}`),
          sonnetAt("s1", 2000),
          sonnetAt("s2", 2600)
        ),
        "/home/.claude/projects/p/host/subagents/agent-2.jsonl": lines(
          launchPrompt("Prompt design-session/.state/other.md"),
          sonnetAt("s3", 2200)
        ),
      })
    ).subagentSpans;

  assert.deepEqual(read([{ role: "reviewer", file: briefDigest(file) }]), [
    { files: [briefDigest(file)], startMs: 2000, endMs: 2600 },
  ]);
  assert.equal(read([]), undefined);
});

test("dispatch role: a path in another session folder gives unknown", () => {
  assert.deepEqual(
    subagentRoles(
      lines(
        launchPrompt("Read other-session/.state/briefs/explorer-2.md first."),
        sonnetMessage("s1", 2)
      ),
      explorerLaunch
    ),
    ["unknown"]
  );
});

test("dispatch role: a prompt that names briefs of two roles gives unknown", () => {
  assert.deepEqual(
    subagentRoles(
      lines(
        launchPrompt(
          "design-session/.state/briefs/explorer-2.md and design-session/.state/briefs/writer-3.md"
        ),
        sonnetMessage("s1", 2)
      ),
      [
        ...explorerLaunch,
        { role: "writer", file: briefDigest(".state/briefs/writer-3.md") },
      ]
    ),
    ["unknown"]
  );
});

test("dispatch role: a transcript that starts with an assistant record is a fork, so a later brief path gives unknown", () => {
  assert.deepEqual(
    subagentRoles(
      lines(
        sonnetMessage("s1", 2),
        launchPrompt("design-session/.state/briefs/explorer-2.md")
      ),
      explorerLaunch
    ),
    ["unknown"]
  );
});

test("dispatch role: an unreadable first record and an empty launch list give unknown", () => {
  assert.deepEqual(
    subagentRoles(
      `not json\n${lines(launchPrompt("design-session/.state/briefs/explorer-2.md"), sonnetMessage("s1", 2))}`,
      explorerLaunch
    ),
    ["unknown"]
  );
  assert.deepEqual(
    subagentRoles(
      lines(
        launchPrompt("design-session/.state/briefs/explorer-2.md"),
        sonnetMessage("s1", 2)
      ),
      []
    ),
    ["unknown"]
  );
});

test("dispatch role: the first user record is the launch prompt when queued-command attachments precede it", () => {
  const queued = {
    type: "attachment",
    attachment: { type: "queued_command", prompt: "invented queued text" },
  };

  assert.deepEqual(
    subagentRoles(
      lines(
        queued,
        queued,
        launchPrompt("design-session/.state/briefs/explorer-2.md"),
        sonnetMessage("s1", 2)
      ),
      explorerLaunch
    ),
    ["explorer"]
  );
  assert.deepEqual(
    subagentRoles(
      lines(
        queued,
        launchPrompt("no brief here"),
        launchPrompt("design-session/.state/briefs/explorer-2.md"),
        sonnetMessage("s1", 2)
      ),
      explorerLaunch
    ),
    ["unknown"]
  );
});

// SECTION: advisor calls and per-call rows

const callUsage = (
  input: number,
  output: number,
  cacheRead: number,
  cacheWrite: number,
  split?: [number, number]
) => ({
  input_tokens: input,
  output_tokens: output,
  cache_read_input_tokens: cacheRead,
  cache_creation_input_tokens: cacheWrite,
  ...(split && {
    cache_creation: {
      ephemeral_5m_input_tokens: split[0],
      ephemeral_1h_input_tokens: split[1],
    },
  }),
});

type CallUsage = ReturnType<typeof callUsage>;

const callMessage = (
  id: string,
  at: number,
  usage: CallUsage,
  iterations?: unknown[],
  tools = 0
) => ({
  type: "assistant",
  timestamp: new Date(at).toISOString(),
  effort: "high",
  message: {
    id,
    model: "claude-haiku-5-5",
    content: Array.from({ length: tools }, (_, i) => ({
      type: "tool_use",
      id: `${id}-t${i}`,
      name: "Read",
      input: {},
    })),
    usage: { ...usage, ...(iterations && { iterations }) },
  },
});

const mainCall = (usage: CallUsage) => ({
  type: "message",
  ...usage,
});

const advisorCall = (usage: CallUsage) => ({
  type: "advisor_message",
  model: "claude-opus-5-5",
  ...usage,
});

const readCalls = (...records: unknown[]) =>
  claudeCode.read(
    { ...query, budget: { remaining: 100_000 } },
    usageFs({ "/home/.claude/projects/p/host.jsonl": lines(...records) })
  );

const project = (rows: ReturnType<typeof claudeCode.read>["rows"]) =>
  rows.map((r) => ({
    role: r.role,
    model: r.model,
    effort: r.effort,
    turns: r.turns,
    toolCalls: r.toolCalls,
    toolTurns: r.toolTurns,
    skipResponse: r.skipResponse,
    input: r.input,
    output: r.output,
    cacheRead: r.cacheRead,
    cacheWrite: r.cacheWrite,
    cacheWrite5m: r.cacheWrite5m,
    cacheWrite1h: r.cacheWrite1h,
  }));

const expected = (role: "host" | "subagent" | "delegate") => [
  {
    role,
    model: "claude-haiku-5-5",
    effort: "high",
    turns: 1,
    toolCalls: 2,
    toolTurns: 1,
    skipResponse: undefined,
    input: 10,
    output: 2,
    cacheRead: 3,
    cacheWrite: 15,
    cacheWrite5m: 5,
    cacheWrite1h: 10,
  },
  {
    role,
    model: "claude-haiku-5-5",
    effort: "high",
    turns: 0,
    toolCalls: 0,
    toolTurns: 0,
    skipResponse: undefined,
    input: 20,
    output: 4,
    cacheRead: 1,
    cacheWrite: 8,
    cacheWrite5m: 8,
    cacheWrite1h: 0,
  },
  {
    role,
    model: "claude-opus-5-5",
    effort: null,
    turns: 0,
    toolCalls: 0,
    toolTurns: 0,
    skipResponse: true,
    input: 7,
    output: 3,
    cacheRead: 1,
    cacheWrite: 2,
    cacheWrite5m: 2,
    cacheWrite1h: 0,
  },
];

test("claude counts an advisor call at its own model and each main call by its own counters in host, subagent and delegate reads", () => {
  const message = callMessage(
    "m1",
    3000,
    callUsage(30, 6, 4, 23, [13, 10]),
    [
      mainCall(callUsage(10, 2, 3, 15, [5, 10])),
      mainCall(callUsage(20, 4, 1, 8, [8, 0])),
      advisorCall(callUsage(7, 3, 1, 2, [2, 0])),
    ],
    2
  );

  const files = {
    "/home/.claude/projects/p/host.jsonl": lines(message),
    "/home/.claude/projects/p/host/subagents/agent-1.jsonl": lines(message),
  };

  const host = claudeCode.read(
    { ...query, collectResponses: true, budget: { remaining: 100_000 } },
    usageFs(files)
  );

  assert.deepEqual(project(host.rows.slice(0, 3)), expected("host"));
  assert.deepEqual(project(host.rows.slice(3)), expected("subagent"));

  assert.ok(
    host.rows.every(
      (r) =>
        r.responseActor !== undefined &&
        r.atMs === 3000 &&
        r.depth !== undefined
    )
  );
  assert.deepEqual(
    host.rows.slice(3).map((r) => [r.depth, r.dispatchRole]),
    [
      [1, "unknown"],
      [1, "unknown"],
      [1, "unknown"],
    ]
  );

  const delegate = claudeCode.read(
    { ...query, budget: { remaining: 100_000 } },
    usageFs(files),
    { cwd: "p", startMs: 0 }
  );

  assert.deepEqual(project(delegate.rows.slice(0, 3)), expected("delegate"));
});

test("claude keeps the top-level call when the call list is absent, invalid or disagrees, and still counts a valid advisor call", () => {
  const top = callUsage(30, 6, 4, 23, [13, 10]);
  const advisor = advisorCall(callUsage(7, 3, 1, 2));

  const result = readCalls(
    callMessage("absent", 3001, top),
    callMessage("disagree", 3002, top, [
      mainCall(callUsage(10, 2, 3, 15)),
      mainCall(callUsage(19, 4, 1, 8)),
      advisor,
    ]),
    callMessage("invalid", 3003, top, [
      mainCall(callUsage(10, 2, 3, 15)),
      mainCall({ ...callUsage(20, 4, 1, 8), output_tokens: -4 }),
      advisor,
    ]),
    callMessage("advisor only", 3004, top, [advisor]),
    callMessage("unknown type", 3005, top, [
      { type: "mystery", ...callUsage(1, 1, 1, 1) },
      mainCall(callUsage(10, 2, 3, 15, [5, 10])),
      mainCall(callUsage(20, 4, 1, 8, [8, 0])),
    ])
  );

  assert.deepEqual(
    result.rows.map((r) => [r.atMs, r.model, r.turns, r.input, r.cacheWrite5m]),
    [
      [3001, "claude-haiku-5-5", 1, 30, 13],
      [3002, "claude-haiku-5-5", 1, 30, 13],
      [3002, "claude-opus-5-5", 0, 7, undefined],
      [3003, "claude-haiku-5-5", 1, 30, 13],
      [3003, "claude-opus-5-5", 0, 7, undefined],
      [3004, "claude-haiku-5-5", 1, 30, 13],
      [3004, "claude-opus-5-5", 0, 7, undefined],
      [3005, "claude-haiku-5-5", 1, 10, 5],
      [3005, "claude-haiku-5-5", 0, 20, 8],
    ]
  );
  assert.deepEqual(result.notes, {});
});

test("claude drops only a malformed advisor entry and notes it as an unparsed line", () => {
  const result = readCalls(
    callMessage("m1", 3000, callUsage(10, 2, 3, 15), [
      mainCall(callUsage(10, 2, 3, 15)),
      { type: "advisor_message", ...callUsage(7, 3, 1, 2) },
      advisorCall({ ...callUsage(7, 3, 1, 2), output_tokens: -3 }),
      advisorCall(callUsage(5, 1, 0, 0)),
    ])
  );

  assert.deepEqual(
    result.rows.map((r) => [r.model, r.input]),
    [
      ["claude-haiku-5-5", 10],
      ["claude-opus-5-5", 5],
    ]
  );
  assert.deepEqual(result.notes, { host: { "unparsed lines": 2 } });
});
