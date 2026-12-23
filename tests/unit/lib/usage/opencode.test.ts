import assert from "node:assert/strict";
import { test } from "node:test";

import { launchDigest } from "../../../../skills/dispatch/scripts/lib/usage/dispatch-role.ts";
import { opencodeDbPath } from "../../../../skills/dispatch/scripts/lib/usage/opencode-db.ts";
import type { OpencodeMessage } from "../../../../skills/dispatch/scripts/lib/usage/opencode-db.ts";
import { opencode } from "../../../../skills/dispatch/scripts/lib/usage/opencode.ts";
import { readHostUsage } from "../../../helpers/host-usage.ts";
import { opencodeDb } from "../../../helpers/usage-db.ts";
import type { OpencodeStore } from "../../../helpers/usage-db.ts";
import { usageFs, query } from "../../../helpers/usage-fs.ts";

const session = (name: string) =>
  name === "OPENCODE_SESSION_ID" ? "ses_host-1" : undefined;

// A query's own session id would name the session and bypass the env lookup under test.
const { sessionId: _queryId, ...unnamedQuery } = query;
const input = { ...unnamedQuery, env: session };

const port = (storeOf: (file: string) => OpencodeStore) => ({
  ...usageFs({}),
  readDb: opencodeDb("ses_host-1", storeOf),
});

const message = (
  depth: number,
  createdMs: number,
  model: string | null,
  effort: string | null,
  // eslint-disable-next-line eslint/no-shadow -- fixture-local name intentionally mirrors the outer contract.
  input: number,
  output: number,
  extra: Partial<OpencodeMessage> = {}
) => ({ depth, createdMs, model, effort, input, output, ...extra });

test("turns: opencode host usage keeps each message model and effort for host and nested subagent rows", () => {
  let seen: string | undefined;

  const result = readHostUsage(
    "opencode",
    {
      ...input,
      startMs: 2000,
      endMs: 5000,
      stages: [
        { stage: "spec", atMs: 0 },
        { stage: "plan", atMs: 3000 },
      ],
    },
    port((file) => {
      seen = file;

      return {
        messages: [
          message(0, 1999, "p/before", null, 100, 100),
          message(0, 5001, "p/after", null, 100, 100),
          message(0, 2500, "opencode-go/deepseek-v4.1-flash", "max", 10, 5, {
            cacheRead: 2,
            cacheWrite: 1,
            reasoning: 3,
          }),
          message(0, 3000, "lmstudio/qwen3.8-27b@iq4_xs", "high", 7, 4),
          message(1, 3500, "anthropic/claude-opus", null, 20, 8, {
            sessionId: "ses_child-1",
          }),
          message(2, 4000, "openai/gpt-5", "low", 3, 1, {
            cacheRead: 0,
            sessionId: "ses_child-2",
          }),
          message(0, 4500, null, null, 1, 2),
        ],
      };
    })
  );

  assert.equal(seen, opencodeDbPath("/home", session));
  assert.equal(result.unavailable, undefined);
  assert.deepEqual(result.rows, [
    {
      stage: "spec",
      agent: "host-1",
      role: "host",
      rebuilds: { count: 0, longestWaitMs: 0, bands: {} },
      model: "opencode-go/deepseek-v4.1-flash",
      turns: 1,
      effort: "max",
      input: 10,
      output: 5,
      cacheRead: 2,
      cacheWrite: 1,
      reasoning: 3,
      bands: {
        le100k: {
          input: 10,
          output: 5,
          cacheRead: 2,
          cacheWrite: 1,
          reasoning: 3,
        },
      },
      reasoningInOutput: false,
    },
    {
      stage: "plan",
      agent: "host-1",
      role: "host",
      rebuilds: { count: 0, longestWaitMs: 0, bands: {} },
      model: "",
      turns: 1,
      effort: null,
      input: 1,
      output: 2,
      bands: { le100k: { input: 1, output: 2 } },
      reasoningInOutput: false,
    },
    {
      stage: "plan",
      agent: "host-1",
      role: "host",
      rebuilds: { count: 0, longestWaitMs: 0, bands: {} },
      model: "lmstudio/qwen3.8-27b@iq4_xs",
      turns: 1,
      effort: "high",
      input: 7,
      output: 4,
      bands: { le100k: { input: 7, output: 4 } },
      reasoningInOutput: false,
    },
    {
      stage: "plan",
      agent: "subagent-1",
      role: "subagent",
      model: "anthropic/claude-opus",
      turns: 1,
      maxDepth: 1,
      effort: null,
      input: 20,
      output: 8,
      bands: { le100k: { input: 20, output: 8 } },
      reasoningInOutput: false,
      dispatchRole: "unknown",
    },
    {
      stage: "plan",
      agent: "subagent-2",
      role: "subagent",
      model: "openai/gpt-5",
      turns: 1,
      maxDepth: 2,
      effort: "low",
      input: 3,
      output: 1,
      cacheRead: 0,
      bands: { le100k: { input: 3, output: 1, cacheRead: 0 } },
      reasoningInOutput: false,
      dispatchRole: "unknown",
    },
  ]);
  assert.deepEqual(
    result.responses?.map((r) => [
      r.stage,
      r.agent,
      r.basis,
      r.coverage,
      r.observed,
      r.uncachedInput,
    ]),
    [
      ["spec", "host-1", "opencode-assistant-message", "complete", 1, 10],
      ["plan", "host-1", "opencode-assistant-message", "complete", 2, 8],
      ["plan", "subagent-1", "opencode-assistant-message", "complete", 1, 20],
      ["plan", "subagent-2", "opencode-assistant-message", "complete", 1, 3],
    ]
  );
  assert.ok(!JSON.stringify(result).includes("ses_"));
  assert.ok(!JSON.stringify(result).includes(opencodeDbPath("/home", session)));
});

test("opencode host read lists each child session once and never the root", () => {
  const raw = opencode.read(
    { ...query, sessionId: "ses_host-1", collectResponses: true },
    port(() => ({
      messages: [
        message(0, 100, "p/m", null, 1, 1, { sessionId: "ses_host-1" }),
        message(1, 200, "p/m", null, 1, 1, { sessionId: "ses_child-1" }),
        message(2, 300, "p/m", null, 1, 1, { sessionId: "ses_child-2" }),
        message(1, 400, "p/m", null, 1, 1, { sessionId: "ses_child-1" }),
      ],
    }))
  );

  assert.deepEqual(raw.childSessionIds, ["ses_child-1", "ses_child-2"]);
});

test("opencode host usage notes skipped messages and row and session caps", () => {
  const rows = readHostUsage(
    "opencode",
    input,
    port(() => ({
      messages: [message(0, 1000, "p/m", null, 1, 1)],
      skipped: 2,
      over: "rows",
    }))
  );

  assert.equal(rows.unavailable, undefined);
  assert.equal(rows.notes?.host?.["unparsed lines"], 2);
  assert.equal(rows.notes?.host?.["read budget reached"], 1);
  assert.deepEqual(
    rows.responses?.map((r) => [r.role, r.coverage, r.observed]),
    [
      ["host", "partial", 99_998],
      ["subagent", "unknown", undefined],
    ]
  );

  const sessions = readHostUsage(
    "opencode",
    input,
    port(() => ({
      messages: [message(0, 1000, "p/m", null, 1, 1)],
      over: "sessions",
    }))
  );

  assert.equal(sessions.notes?.subagent?.["too many candidates"], 1);
  assert.equal(sessions.notes?.host, undefined);
});

test("opencode host usage maps read failures to allowlisted reasons without leaking locators", () => {
  const failure = Object.assign(
    new Error(
      "cannot open /home/me/.local/share/opencode/opencode.db for ses_host-1"
    ),
    {
      code: "ENOENT",
    }
  );

  const missing = readHostUsage(
    "opencode",
    input,
    port(() => {
      throw failure;
    })
  );

  assert.equal(missing.unavailable, "read-error:ENOENT");
  assert.deepEqual(missing.responses, [
    {
      stage: "unattributed",
      role: "host",
      basis: "opencode-assistant-message",
      coverage: "unknown",
    },
  ]);
  assert.ok(!JSON.stringify(missing).includes("ses_"));
  assert.ok(!JSON.stringify(missing).includes("/home"));

  const unknown = readHostUsage(
    "opencode",
    input,
    port(() => {
      throw Object.assign(new Error("private detail"), { code: "PRIVATE" });
    })
  );

  assert.equal(unknown.unavailable, "read-error:EUNKNOWN");
  assert.ok(!JSON.stringify(unknown).includes("private detail"));
});

test("opencode host usage reports no records only when no valid message remains", () => {
  const emptyRead = readHostUsage(
    "opencode",
    input,
    port(() => ({}))
  );

  assert.equal(emptyRead.unavailable, "no usage records");
  assert.deepEqual(emptyRead.rows, []);

  const skippedRead = readHostUsage(
    "opencode",
    input,
    port(() => ({ skipped: 2 }))
  );

  assert.equal(skippedRead.unavailable, "no usage records");
  assert.equal(skippedRead.notes?.host?.["unparsed lines"], 2);

  const childOnly = readHostUsage(
    "opencode",
    input,
    port(() => ({
      messages: [message(1, 3000, "p/m", "high", 4, 2)],
    }))
  );

  assert.equal(childOnly.unavailable, undefined);
  assert.deepEqual(childOnly.responses, [
    {
      stage: "plan",
      agent: "subagent-1",
      role: "subagent",
      basis: "opencode-assistant-message",
      coverage: "complete",
      observed: 1,
      uncachedInput: 4,
      dispatchRole: "unknown",
      models: {
        "p/m#high": {
          input: 4,
          output: 2,
          bands: { le100k: { input: 4, output: 2 } },
        },
      },
    },
  ]);
  assert.deepEqual(childOnly.rows, [
    {
      agent: "subagent-1",
      stage: "plan",
      role: "subagent",
      model: "p/m",
      turns: 1,
      maxDepth: 1,
      effort: "high",
      input: 4,
      output: 2,
      bands: { le100k: { input: 4, output: 2 } },
      reasoningInOutput: false,
      dispatchRole: "unknown",
    },
  ]);
});

test("opencode compaction record adds tokens to its model with no turn or tool call", () => {
  const result = readHostUsage(
    "opencode",
    input,
    port(() => ({
      messages: [
        message(0, 3000, "opencode-go/m", "high", 10, 2, { toolCalls: 1 }),
        message(0, 3500, "opencode-go/m", "high", 400, 30, {
          cacheRead: 20,
          compaction: true,
        }),
      ],
    }))
  );

  assert.equal(result.rows.length, 1);

  const [folded] = result.rows;

  assert.equal(folded?.turns, 1);
  assert.equal(folded?.toolCalls, 1);
  assert.equal(folded?.input, 410);
  assert.equal(folded?.output, 32);
  assert.equal(folded?.cacheRead, 20);
  assert.deepEqual(folded?.bands?.le100k, {
    input: 410,
    output: 32,
    cacheRead: 20,
  });
  assert.equal(result.responses?.length, 1);

  const [response] = result.responses ?? [];

  assert.equal(response?.observed, 1);
  assert.equal(response?.uncachedInput, 10);
  assert.equal(response?.toolCalls, 1);

  assert.deepEqual(response?.models?.["opencode-go/m#high"], {
    input: 410,
    output: 32,
    cacheRead: 20,
    bands: { le100k: { input: 410, output: 32, cacheRead: 20 } },
  });
});

test("opencode usage row fields carry time, depth and reasoning semantics", () => {
  const result = opencode.read(
    { ...input, sessionId: "ses_host-1", budget: { remaining: 10_000 } },
    port(() => ({
      messages: [
        message(0, 2500, "p/m0", null, 10, 5),
        message(2, 4000, "p/m2", "high", 3, 1),
      ],
    }))
  );

  assert.deepEqual(
    result.rows.map((r) => ({
      role: r.role,
      atMs: r.atMs,
      depth: r.depth,
      reasoningInOutput: r.reasoningInOutput,
    })),
    [
      { role: "host", atMs: 2500, depth: 0, reasoningInOutput: false },
      { role: "subagent", atMs: 4000, depth: 2, reasoningInOutput: false },
    ]
  );
});

test("opencode extracts unified turns, user turns by stage, and tool calls when present", () => {
  const result = opencode.read(
    {
      ...input,
      sessionId: "ses_host-1",
      stages: [
        { stage: "spec", atMs: 0 },
        { stage: "plan", atMs: 3000 },
      ],
      budget: { remaining: 10_000 },
    },
    port(() => ({
      messages: [
        message(0, 1500, "p/m0", null, 10, 5, { toolCalls: 2 }),
        message(1, 3500, "p/m1", null, 20, 8, { toolCalls: 0 }),
      ],
      userMessageTimes: [1000, 3200, 3800],
    }))
  );

  assert.equal(result.userTurns, 3);
  assert.deepEqual(result.userTurnsByStage, { spec: 1, plan: 2 });
  assert.deepEqual(
    result.rows.map((r) => [r.role, r.turns, r.toolCalls, r.toolTurns]),
    [
      ["host", 1, 2, 1],
      ["subagent", 1, 0, 0],
    ]
  );
});

test("opencode omits userTurns when userTurnsTruncated is true while preserving assistant turns", () => {
  const result = opencode.read(
    { ...input, sessionId: "ses_host-1", budget: { remaining: 10_000 } },
    port(() => ({
      messages: [message(0, 2500, "p/m0", null, 10, 5)],
      over: "user turns",
    }))
  );

  assert.equal(result.userTurns, undefined);
  assert.equal(result.userTurnsByStage, undefined);
  assert.equal(result.notes?.host, undefined);
  assert.equal(result.rows[0]?.turns, 1);
  assert.equal(result.rows[0]?.toolCalls, undefined);
  assert.equal(result.rows[0]?.toolTurns, undefined);
});

const briefLaunches = [
  {
    role: "explorer" as const,
    file: launchDigest(".state/briefs/explorer-1.md"),
  },
];

const launchedInput = {
  ...input,
  sessionId: "ses_host-1",
  sessionName: "design",
  launches: briefLaunches,
  budget: { remaining: 10_000 },
};

test("dispatch role: a child session takes the role of its own first user message", () => {
  const result = opencode.read(
    launchedInput,
    port(() => ({
      messages: [
        message(0, 1000, "p/m", null, 1, 1),
        message(1, 2000, "p/m", null, 2, 1, { sessionId: "ses_child-1" }),
      ],
      userTexts: new Map([
        ["ses_host-1", "Read design/.state/briefs/other-1.md"],
        ["ses_child-1", "Brief: design/.state/briefs/explorer-1.md"],
      ]),
    }))
  );

  assert.deepEqual(
    result.rows.map((r) => [r.role, r.dispatchRole]),
    [
      ["host", undefined],
      ["subagent", "explorer"],
    ]
  );
});

test("dispatch role: a child without its own user text is unknown even when the root text names the launch", () => {
  const result = opencode.read(
    launchedInput,
    port(() => ({
      messages: [
        message(1, 2000, "p/m", null, 2, 1, { sessionId: "ses_child-1" }),
      ],
      userTexts: new Map([
        ["ses_host-1", "Brief: design/.state/briefs/explorer-1.md"],
      ]),
    }))
  );

  assert.equal(result.rows[0]?.dispatchRole, "unknown");
});

test("opencode host usage keeps the rows of a session with an unrecorded step and notes it", () => {
  const result = readHostUsage(
    "opencode",
    input,
    port(() => ({
      messages: [message(0, 1000, "p/m", null, 1, 1)],
      unrecorded: 2,
      userMessageTimes: [1000],
    }))
  );

  assert.equal(result.unavailable, undefined);
  assert.equal(result.rows.length, 1);
  assert.deepEqual(result.notes?.host, { "unrecorded steps": 2 });
  assert.equal(result.userTurns, undefined);
  assert.deepEqual(
    result.responses?.map((r) => [r.role, r.coverage, r.observed]),
    [["host", "partial", 1]]
  );
});
