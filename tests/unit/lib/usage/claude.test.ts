import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";

import type { JsonObject } from "../../../../skills/dispatch/scripts/lib/json.ts";
import { claudeCode } from "../../../../skills/dispatch/scripts/lib/usage/claude.ts";
import { readHostUsage, readStore } from "../../../helpers/host-usage.ts";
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

  const result = readStore("claude", { ...query, startMs: 2000 }, fs);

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
      surchargedCalls: 0,
      firstAtMs: 2000,
      atMs: 3000,
      responseActor: query.sessionId,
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
      firstAtMs: 4000,
      atMs: 4000,
      responseActor: query.sessionId,
      turns: 1,
      toolCalls: 0,
      toolTurns: 0,
      surchargedCalls: 0,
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
      surchargedCalls: 0,
      firstAtMs: 2400,
      atMs: 2500,
      responseActor: "1",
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
      surchargedCalls: 0,
      firstAtMs: 2600,
      atMs: 2600,
      responseActor: "2",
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

  const result = readStore("claude", { ...query }, fs);

  assert.deepEqual(
    result.rows.map((row) => row.input),
    [2, 8]
  );
  assert.ok(fs.reads.every((file) => !file.includes("old")));

  const unrelated = usageFs({
    "/home/.claude/projects/p/other.jsonl": "private",
    "/home/.claude/projects/p/other/subagents/agent-1.jsonl": "private",
  });

  assert.equal(
    readStore("claude", { ...query, sessionId: "missing" }, unrelated)
      .unavailable,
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
    const result = readStore(
      "claude",
      { ...query },
      {
        ...fs,
        read: (file) => {
          if (file.endsWith("host.jsonl")) {
            throw Object.assign(new Error("private sentinel"), { code });
          }

          return fs.read(file);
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

  const result = readStore("claude", { ...query }, fs);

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

  const partial = readStore(
    "claude",
    { ...query },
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

  const result = readStore(
    "claude",
    {
      ...query,
      startMs: 2000,
      env: (name) => (name === "CLAUDE_CONFIG_DIR" ? "/custom" : undefined),
    },
    fs
  );

  assert.deepEqual(
    result.rows.map((row) => row.role),
    ["host"]
  );
});

const childFile = (id: number) =>
  `/home/.claude/projects/p/host/subagents/agent-${id}.jsonl`;

test("claude counts files above 64 MiB each and above 256 MiB in total", () => {
  const host = "/home/.claude/projects/p/host.jsonl";

  const message = lines({
    type: "assistant",
    timestamp: new Date(3000).toISOString(),
    message: {
      id: "a",
      model: "m",
      usage: { input_tokens: 2, output_tokens: 1 },
    },
  });

  const fs = usageFs({
    [host]: message,
    [childFile(1)]: message,
    [childFile(2)]: message,
    [childFile(3)]: message,
  });

  const result = readStore("claude", query, {
    ...fs,
    stat: (file) => {
      const info = fs.stat(file);

      return info && { ...info, size: 100 * 1024 * 1024 };
    },
  });

  assert.equal(result.rows.length, 4);
  assert.deepEqual(result.notes, {});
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

  const listFailure = readStore(
    "claude",
    { ...query },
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

  const statFailure = readStore(
    "claude",
    { ...query },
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

  const result = readStore(
    "claude",
    { ...query },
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

    const result = readStore(
      "claude",
      { ...query },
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

  const discoveryResult = readStore(
    "claude",
    { ...query },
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
  const result = readStore(
    "claude",
    { ...query },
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

test("claude reads the 5m and 1h shares of a cache write and leaves an unsplit write whole", () => {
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

  const hostResult = readStore(
    "claude",
    { ...query },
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

  const result = readStore("claude", { ...query }, fs);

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
        timestamp: new Date(2700).toISOString(),
        origin: { kind: "task-notification" },
        message: { role: "user", content: "agent finished" },
      },
      {
        type: "user",
        timestamp: new Date(2800).toISOString(),
        isCompactSummary: true,
        message: { role: "user", content: "summary of the conversation" },
      },
      {
        type: "user",
        timestamp: new Date(3000).toISOString(),
        origin: { kind: "human" },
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

  const result = readStore("claude", { ...query }, fs);

  assert.equal(result.userTurns, 3);
  assert.deepEqual(result.userTurnsByStage, { spec: 1, plan: 2 });
  assert.ok(!JSON.stringify(result).includes("spec prompt secret"));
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
  readStore(
    "claude",
    {
      ...query,
      launches: { sessionName: "design-session", launches },
    },
    usageFs({
      "/home/.claude/projects/p/host.jsonl": lines(sonnetMessage("h", 1)),
      "/home/.claude/projects/p/host/subagents/agent-1.jsonl": subagentText,
    })
  )
    .rows.filter((row) => row.role === "subagent")
    .map((row) => row.dispatchRole);

const explorerRoleOf = (text: string) =>
  subagentRoles(
    lines(launchPrompt(text), sonnetMessage("s1", 2)),
    explorerLaunch
  );

test("dispatch role: a brief path in the launch prompt matches its own file name and never a longer one", () => {
  const rows: [name: string, text: string, role: string][] = [
    [
      "space after the path",
      "Read design-session/.state/briefs/explorer-2.md first.",
      "explorer",
    ],
    [
      "sentence mark after the path",
      "Read design-session/.state/briefs/explorer-2.md.",
      "explorer",
    ],
    [
      "colon after the path",
      "Brief design-session/.state/briefs/explorer-2.md: line 1",
      "explorer",
    ],
    [
      "longer file name",
      "Read design-session/.state/briefs/explorer-2.md.bak first.",
      "unknown",
    ],
    [
      "non-markdown session path before the brief path",
      "Worktree design-session/.state/worktrees/work-a and brief design-session/.state/briefs/explorer-2.md",
      "explorer",
    ],
  ];

  for (const [name, text, role] of rows) {
    assert.deepEqual(explorerRoleOf(text), [role], `case: ${name}`);
  }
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
    readStore(
      "claude",
      {
        ...query,
        launches: { sessionName: "design-session", launches },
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
    {
      actor: "1",
      files: [briefDigest(file)],
      startMs: 2000,
      endMs: 2600,
    },
  ]);
  assert.equal(read([]), undefined);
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
    ["ad hoc"]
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
  readStore(
    "claude",
    { ...query },
    usageFs({ "/home/.claude/projects/p/host.jsonl": lines(...records) })
  );

const project = (rows: ReturnType<typeof readStore>["rows"]) =>
  rows.map((r) => ({
    role: r.role,
    model: r.model,
    effort: r.effort,
    turns: r.turns,
    toolCalls: r.toolCalls,
    toolTurns: r.toolTurns,
    input: r.input,
    output: r.output,
    cacheRead: r.cacheRead,
    cacheWrite: r.cacheWrite,
    cacheWrite5m: r.cacheWrite5m,
    cacheWrite1h: r.cacheWrite1h,
  }));

const expected = (role: "host" | "subagent") => [
  {
    role,
    model: "claude-haiku-5-5",
    effort: "high",
    turns: 1,
    toolCalls: 2,
    toolTurns: 1,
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
    turns: undefined,
    toolCalls: undefined,
    toolTurns: undefined,
    input: 7,
    output: 3,
    cacheRead: 1,
    cacheWrite: 2,
    cacheWrite5m: 2,
    cacheWrite1h: 0,
  },
];

test("claude counts an advisor call at its own model and each main call by its own counters in host and subagent reads", () => {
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

  const host = readStore("claude", { ...query }, usageFs(files));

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
      [3002, "claude-opus-5-5", undefined, 7, undefined],
      [3003, "claude-haiku-5-5", 1, 30, 13],
      [3003, "claude-opus-5-5", undefined, 7, undefined],
      [3004, "claude-haiku-5-5", 1, 30, 13],
      [3004, "claude-opus-5-5", undefined, 7, undefined],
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

const flagged = (id: string, at: number, flags: JsonObject = {}) => {
  const message = effortMessage(id, at, 1);
  Object.assign(message.message.usage, flags);

  return message;
};

test("claude counts each call above the standard rate once in host and subagent reads, and none without a flag", () => {
  const counted = (...records: unknown[]) =>
    readStore(
      "claude",
      { ...query },
      usageFs({
        "/home/.claude/projects/p/host.jsonl": lines(...records),
        "/home/.claude/projects/p/host/subagents/agent-1.jsonl": lines(
          flagged("sub", 2500, { inference_geo: "us" })
        ),
      })
    ).rows.map(({ role, surchargedCalls }) => [role, surchargedCalls]);

  assert.deepEqual(
    counted(
      flagged("fast", 2000, { speed: "fast", inference_geo: "us" }),
      flagged("fast", 2100, { speed: "fast", inference_geo: "us" }),
      flagged("search", 3000, {
        server_tool_use: { web_search_requests: 2 },
      }),
      flagged("plain", 4000, {
        speed: "standard",
        inference_geo: "global",
        server_tool_use: { web_search_requests: 0, web_fetch_requests: 1 },
      })
    ),
    [
      ["host", 1],
      ["host", 1],
      ["host", 0],
      ["subagent", 1],
    ]
  );
});

const toolResult = (at: number, toolUseId: string) => ({
  type: "user",
  timestamp: new Date(at).toISOString(),
  toolUseResult: {},
  message: {
    role: "user",
    content: [{ type: "tool_result", tool_use_id: toolUseId }],
  },
});

test("claude dates the answer to its question tool, which is no user turn", () => {
  const fs = usageFs({
    "/home/.claude/projects/p/host.jsonl": lines(
      {
        ...assistant("h1", 1900),
        message: {
          ...assistant("h1", 1900).message,
          content: [
            { type: "tool_use", id: "ask", name: "AskUserQuestion" },
            { type: "tool_use", id: "run", name: "Bash" },
          ],
        },
      },
      toolResult(2500, "run"),
      toolResult(3000, "ask")
    ),
  });

  const read = readStore("claude", { ...query }, fs);

  assert.deepEqual(read.userMessageTimes, [3000]);
  assert.equal(read.userTurns, 0);
});

// SECTION: compaction calls

const compactRequest = (
  uuid: string,
  at: number,
  covered: string,
  model = "claude-haiku-5-5"
) => ({
  uuid,
  timestamp: new Date(at).toISOString(),
  type: "attachment",
  attachment: {
    type: "model_call",
    source: "compact",
    sent: {
      model,
      output_config: { effort: "low" },
      from: { runs: [{ first: covered, last: "in-no-transcript", count: 2 }] },
    },
  },
});

const compactPrompt = (uuid: string, parentUuid: string) => ({
  uuid,
  parentUuid,
  type: "user",
  isMeta: true,
});

const compactReply = (parentUuid: string, at: number, usage?: CallUsage) => ({
  uuid: `${parentUuid}-reply`,
  parentUuid,
  timestamp: new Date(at).toISOString(),
  type: "attachment",
  attachment: {
    type: "model_call",
    source: "compact",
    came: { isAborted: usage === undefined, ...(usage && { usage }) },
  },
});

const boundary = (at: number) => ({
  type: "system",
  subtype: "compact_boundary",
  timestamp: new Date(at).toISOString(),
});

const covered = (uuid: string, at: number) => ({
  ...callMessage(uuid, at, callUsage(10, 2, 3, 15), undefined, 1),
  uuid,
});

const HOST_FILE = "/home/.claude/projects/p/host.jsonl";
const AGENT_FILE = "/home/.claude/projects/p/host/subagents/agent-1.jsonl";

const RECORD_FILE =
  "/home/.claude/projects/p/host/subagents/model-calls/calls.jsonl.record";

test("claude adds one cost-only row per recorded compaction call to the agent whose messages it covered", () => {
  const read = readStore(
    "claude",
    { ...query, startMs: 1000 },
    usageFs({
      [HOST_FILE]: lines(covered("h1", 2000), boundary(3500)),
      [AGENT_FILE]: lines(covered("s1", 2100), boundary(3600)),
      [RECORD_FILE]: lines(
        compactRequest("sub", 3000, "s1", "claude-opus-5-5"),
        compactRequest("main", 3010, "h1"),
        compactPrompt("sub-prompt", "sub"),
        compactPrompt("main-prompt", "main"),
        compactReply("main-prompt", 3100, callUsage(1, 2, 3, 4, [4, 0])),
        compactReply("sub-prompt", 3200, callUsage(5, 6, 7, 8, [0, 8])),
        compactRequest("unowned", 4000, "gone"),
        compactReply("unowned", 4100, callUsage(9, 1, 0, 0)),
        compactRequest("late", 11_000, "h1"),
        compactReply("late", 11_100, callUsage(100, 1, 0, 0)),
        {
          uuid: "other",
          attachment: { type: "model_call", source: "title", sent: {} },
        }
      ),
    })
  );

  assert.deepEqual(
    read.rows
      .filter((r) => r.skip === "other-context")
      .map((r) => [
        r.responseActor,
        r.role,
        r.depth,
        r.model,
        r.effort,
        r.atMs,
        r.input,
        r.output,
        r.cacheRead,
        r.cacheWrite,
        r.turns,
        r.toolCalls,
      ]),
    [
      ["host", "host", 0, "claude-haiku-5-5", "low", 3100, 1, 2, 3, 4],
      ["host", "host", 0, "claude-haiku-5-5", "low", 4100, 9, 1, 0, 0],
      ["1", "subagent", 1, "claude-opus-5-5", "low", 3200, 5, 6, 7, 8],
    ].map((row) => [...row, undefined, undefined])
  );
  assert.deepEqual(read.notes, {});
});

test("claude counts each compaction without usage in the window once at its owner", () => {
  const read = readStore(
    "claude",
    { ...query, startMs: 2000 },
    usageFs({
      // Before the window: no note, and it ends the search range of the next marker.
      [HOST_FILE]: lines(
        covered("h1", 2000),
        boundary(1000),
        boundary(3000),
        boundary(4000),
        boundary(5000)
      ),
      [AGENT_FILE]: lines(covered("s1", 2100), boundary(2500)),
      [RECORD_FILE]: lines(
        compactRequest("measured", 2800, "h1"),
        compactReply("measured", 2900, callUsage(1, 1, 0, 0)),
        compactRequest("aborted", 4400, "h1"),
        compactReply("aborted", 4500),
        compactRequest("unanswered", 6000, "h1")
      ),
    })
  );

  // Host: the marker at 4000 has no call, and the aborted and the unanswered call have no usage.
  assert.deepEqual(read.notes, {
    host: { "unmeasured compactions": 3 },
    subagent: { "unmeasured compactions": 1 },
  });
});

test("claude turns a call record of an unknown shape into a stated gap", () => {
  const request = compactRequest("c", 2500, "h1");
  const reply = compactReply("c", 2600, callUsage(1, 1, 0, 0));

  const shapes = {
    "no JSON": "{",
    "another source": lines(
      { ...request, attachment: { ...request.attachment, source: "new" } },
      { ...reply, attachment: { ...reply.attachment, source: "new" } }
    ),
    "a request that is no object": lines(
      { ...request, attachment: { ...request.attachment, sent: "text" } },
      reply
    ),
    "usage that is no object": lines(request, {
      ...reply,
      attachment: { ...reply.attachment, came: { usage: "text" } },
    }),
  };

  for (const [shape, record] of Object.entries(shapes)) {
    const read = readStore(
      "claude",
      query,
      usageFs({
        [HOST_FILE]: lines(covered("h1", 2000), boundary(3000)),
        [RECORD_FILE]: record,
      })
    );

    assert.deepEqual(
      [read.rows.length, read.notes],
      [1, { host: { "unmeasured compactions": 1 } }],
      shape
    );
  }
});

const userPrompt = (at: number) => ({
  type: "user",
  timestamp: new Date(at).toISOString(),
  message: { content: "go" },
});

const factsOf = (files: Record<string, string>) =>
  readHostUsage(
    "claude",
    {
      ...query,
      env: (name) =>
        name === "CLAUDE_CODE_SESSION_ID" ? query.sessionId : undefined,
    },
    usageFs(files)
  );

test("claude compaction records change no turn, tool, rebuild, context or user figure of the agent", () => {
  const transcript = lines(
    userPrompt(1000),
    covered("h1", 2000),
    boundary(3000),
    userPrompt(3500),
    { ...callMessage("h2", 4000, callUsage(10, 2, 0, 30)), uuid: "h2" }
  );

  const without = factsOf({ [HOST_FILE]: transcript });

  const withRecords = factsOf({
    [HOST_FILE]: transcript,
    [RECORD_FILE]: lines(
      compactRequest("c", 2500, "h1"),
      compactReply("c", 2600, callUsage(50, 5, 0, 40))
    ),
  });

  const measured = ({
    rows,
    responses,
    userTurns,
    userTurnsByStage,
    contextSources,
  }: typeof without) => ({
    // Compaction calls can add rows of their own, so the rows compare as totals.
    rows: (["turns", "toolCalls", "toolTurns"] as const).map((key) =>
      rows.reduce((n, r) => n + (r[key] ?? Number.NaN), 0)
    ),
    rebuilds: rows.reduce((n, r) => n + (r.rebuilds?.count ?? Number.NaN), 0),
    responses: responses?.map((r) => [r.coverage, r.observed, r.toolCalls]),
    userTurns,
    userTurnsByStage,
    context: contextSources && {
      ...contextSources,
      rows: contextSources.rows.map((r) => [r.tokens, r.rereadTokens]),
    },
  });

  assert.equal(withRecords.userTurns, 2);
  assert.deepEqual(measured(withRecords), measured(without));
  assert.equal(
    withRecords.rows.reduce((n, r) => n + r.input, 0),
    without.rows.reduce((n, r) => n + r.input, 0) + 50
  );
});

const boundaryRecord = (at: number) => ({
  type: "system",
  subtype: "compact_boundary",
  timestamp: new Date(at).toISOString(),
});

const lastCompactionIn = (text: string) =>
  claudeCode.lastCompaction?.(
    {
      ...query,
      env: (name) => (name === "CLAUDE_CONFIG_DIR" ? "/moved" : undefined),
    },
    usageFs({ "/moved/projects/p/host.jsonl": text })
  );

test("claude finds the last real compaction in the moved config folder, past quoted and unfinished records", () => {
  const quoted = {
    type: "assistant",
    message: {
      content: [{ type: "tool_use", input: { pattern: "compact_boundary" } }],
    },
  };

  const unfinished = JSON.stringify(boundaryRecord(9000)).slice(0, -1);

  assert.equal(
    lastCompactionIn(
      `${lines(boundaryRecord(1000), boundaryRecord(2000), quoted, boundaryRecord(3000).subtype)}\n${unfinished}`
    ),
    2000
  );
  assert.equal(lastCompactionIn(lines(quoted)), null);
});
