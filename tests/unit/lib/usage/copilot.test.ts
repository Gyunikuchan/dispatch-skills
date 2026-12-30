import assert from "node:assert/strict";
import test from "node:test";

import type { JsonObject } from "../../../../skills/dispatch/scripts/lib/json.ts";
import { mergeEvidence } from "../../../../skills/dispatch/scripts/lib/usage/folds.ts";
import { launchDigest } from "../../../../skills/dispatch/scripts/toolkit/domain/dispatch-role.ts";
import {
  readHostUsage,
  readRaw,
  readStore,
} from "../../../helpers/host-usage.ts";
import { lines, usageFs, query } from "../../../helpers/usage-fs.ts";

test("Copilot receipts preserve canonical counters and verified or unknown lineage", () => {
  const usage = {
    accounting: {
      sourceSessionId: "accounting",
      sequence: 1,
      usageId: "receipt",
    },
    model: "custom/model",
    reasoningEffort: "high",
    inputTokens: 100,
    cacheReadTokens: 40,
    cacheWriteTokens: 10,
    outputTokens: 20,
    reasoningTokens: 5,
    copilotUsage: { totalNanoAiu: 200 },
    aiCreditsStatus: "complete",
    cost: 2,
  };

  const fs = usageFs({
    "/home/.copilot/session-state/host/events.jsonl": lines(
      {
        type: "subagent.started",
        agentId: "child",
        parentId: "unrelated-envelope",
        data: { toolCallId: "task-1" },
      },
      {
        type: "subagent.started",
        agentId: "nested",
        data: { toolCallId: "task-2", parentId: "child" },
      },
      {
        type: "session.usage_record",
        timestamp: new Date(500).toISOString(),
        agentId: "child",
        data: {
          usage: {
            ...usage,
            accounting: { ...usage.accounting, usageId: "direct", sequence: 0 },
          },
        },
      },
      {
        type: "session.usage_record",
        timestamp: new Date(1000).toISOString(),
        agentId: "nested",
        data: { usage },
      },
      {
        type: "session.usage_record",
        timestamp: new Date(1500).toISOString(),
        agentId: "orphan",
        data: {
          usage: {
            ...usage,
            accounting: { ...usage.accounting, usageId: "orphan", sequence: 2 },
            reasoningEffort: undefined,
          },
        },
      }
    ),
  });

  const result = readHostUsage(
    "copilot",
    {
      ...query,
      env: (name) => (name === "COPILOT_AGENT_SESSION_ID" ? "host" : undefined),
    },
    fs
  );

  assert.equal(result.rows.length, 3);
  assert.deepEqual(
    readStore("copilot", { ...query, sessionId: "host" }, fs).childSessionIds,
    ["child", "nested", "orphan", "accounting"]
  );
  assert.deepEqual(
    result.rows.map((r) => [
      r.input,
      r.output,
      r.cacheRead,
      r.cacheWrite,
      r.reasoning,
    ]),
    [
      [50, 20, 40, 10, 5],
      [50, 20, 40, 10, 5],
      [50, 20, 40, 10, 5],
    ]
  );
  assert.deepEqual(
    result.rows.filter((r) => r.effort === "high").map((r) => r.maxDepth),
    [1, 2]
  );
  assert.equal(result.rows.find((r) => r.effort === null)?.maxDepth, undefined);
  assert.ok(!JSON.stringify(result).includes("accounting"));
});

const receipt = (sequence: number, over: JsonObject = {}, actor?: string) => ({
  type: "session.usage_record",
  timestamp: new Date(1000 + sequence).toISOString(),
  // eslint-disable-next-line typescript/strict-boolean-expressions -- test predicate intentionally checks fixture value truthiness.
  ...(actor && { agentId: actor }),
  data: {
    usage: {
      accounting: {
        sourceSessionId: "accounting",
        usageId: `receipt-${sequence}`,
        sequence,
      },
      model: "custom/model",
      inputTokens: 100,
      outputTokens: 30,
      ...over,
    },
  },
});

// eslint-disable-next-line eslint/complexity -- scenario matrix test keeps all cases in one place.
test("Copilot rejects corrupt receipts but retains measured partial tokens and billing", () => {
  const event = receipt(1, {
    copilotUsage: { totalNanoAiu: 0 },
    aiCreditsStatus: "pending",
    cost: 3,
  });

  const result = readStore(
    "copilot",
    { ...query },
    usageFs({
      "/home/.copilot/session-state/host/events.jsonl": `${lines(
        event,
        event,
        receipt(2, { cacheReadTokens: 90, cacheWriteTokens: 20 }),
        receipt(3, { reasoningTokens: 40 }),
        receipt(4, { inputTokens: -1 }),
        receipt(5),
        receipt(5, { inputTokens: 101 })
      )}\n{broken`,
    })
  );

  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0]?.input, 100);
  assert.equal(result.rows[0]?.evidence?.billing.coverage, "partial");
  assert.equal(result.rows[0]?.evidence?.billing.totalNanoAiu, 0);
  assert.equal(result.rows[0]?.evidence?.tokens, "partial");
  assert.ok(
    result.notes?.host?.["unparsed lines"] !== undefined &&
      result.notes?.host?.["unparsed lines"] !== null &&
      result.notes?.host?.["unparsed lines"] !== 0
  );
  assert.ok(
    result.notes?.host?.["unverified candidates"] !== undefined &&
      result.notes?.host?.["unverified candidates"] !== null &&
      result.notes?.host?.["unverified candidates"] !== 0
  );
});

test("Copilot skips a sound conversation event, and notes a broken line, one without a type and an unknown usage event", () => {
  const conversation = {
    type: "assistant.message",
    data: { content: 'private text of a "usage" report' },
  };

  const file = "/home/.copilot/session-state/host/events.jsonl";

  const notesOf = (...raw: string[]) => {
    const result = readStore(
      "copilot",
      query,
      usageFs({ [file]: [lines(receipt(1)), ...raw].join("\n") })
    );

    assert.equal(result.rows.length, 1);
    assert.doesNotMatch(JSON.stringify(result), /private/u);

    return result.notes?.host;
  };

  assert.equal(
    notesOf(lines(conversation, { type: "session.usage_checkpoint" })),
    undefined
  );

  for (const bad of [
    lines(conversation).slice(0, -5),
    lines({ data: { type: "assistant.message" } }),
    lines({ type: "session.usage_mystery", data: {} }),
  ]) {
    assert.deepEqual(notesOf(bad), { "unparsed lines": 1 }, bad);
  }
});

const start = (actor: string, task: string, parent: string) => ({
  type: "subagent.started",
  agentId: actor,
  data: { toolCallId: task, parentId: parent },
});

test("Copilot orphan, cyclic and conflicting links never become root work", () => {
  const result = readStore(
    "copilot",
    query,
    usageFs({
      "/home/.copilot/session-state/host/events.jsonl": lines(
        start("a", "ta", "b"),
        start("b", "tb", "a"),
        start("orphan", "to", "absent"),
        start("conflict", "tc", "a"),
        start("conflict", "tc", "b"),
        receipt(1, {}, "a"),
        receipt(2, {}, "orphan"),
        receipt(3, {}, "conflict")
      ),
    })
  );

  assert.equal(result.rows.length, 3);
  assert.ok(
    result.rows.every(
      (r) =>
        r.role === "subagent" &&
        r.depth === undefined &&
        r.evidence?.lineage === "unknown"
    )
  );
  assert.ok(result.rows.every((r) => r.evidence?.tokens === "complete"));
});

test("Copilot missing storage avoids reads and never enumerates sessions", () => {
  const fs = usageFs({});
  fs.list = () => {
    throw new Error("must not enumerate");
  };

  assert.equal(
    readStore("copilot", query, fs).unavailable,
    "host id file missing"
  );
  assert.deepEqual(fs.reads, []);
});

test("Copilot reads an event file above 64 MiB", () => {
  const fs = usageFs({
    "/home/.copilot/session-state/host/events.jsonl": lines(
      receipt(1, { inputTokens: 7, outputTokens: 1 })
    ),
  });

  const result = readStore("copilot", query, {
    ...fs,
    stat: () => ({ size: 64 * 1024 * 1024 + 1, mtimeMs: 10_000 }),
  });

  assert.equal(result.unavailable, undefined);
  assert.equal(result.rows.length, 1);
});

test("Copilot live copies and root spawning tasks preserve mixed configuration", () => {
  const root = receipt(
    1,
    {
      reasoningEffort: "low",
      copilotUsage: { totalNanoAiu: 0 },
      cost: 0,
      aiCreditsStatus: "complete",
    },
    "child"
  );

  const live = {
    type: "assistant.usage",
    agentId: root.agentId,
    timestamp: new Date(3000).toISOString(),
    data: root.data.usage,
  };

  const result = readStore(
    "copilot",
    query,
    usageFs({
      "/home/.copilot/session-state/host/events.jsonl": lines(
        {
          type: "subagent.started",
          agentId: "child",
          parentId: "irrelevant-envelope",
          data: { toolCallId: "task" },
        },
        root,
        live,
        receipt(
          2,
          {
            model: "other/model",
            reasoningEffort: "max",
            cacheWriteTokens: null,
            copilotUsage: { totalNanoAiu: -1 },
            cost: 2,
            aiCreditsStatus: "complete",
          },
          "child"
        )
      ),
    })
  );

  assert.equal(result.rows.length, 2);
  assert.deepEqual(
    result.rows.map((r) => [r.model, r.effort, r.depth]),
    [
      ["custom/model", "low", 1],
      ["other/model", "max", 1],
    ]
  );
  assert.equal(result.rows[0]?.evidence?.billing.coverage, "complete");
  assert.equal(result.rows[1]?.evidence?.billing.coverage, "unknown");
  assert.equal(result.rows[1]?.evidence?.billing.totalNanoAiu, undefined);
  assert.equal(result.notes, undefined);
});

test("Copilot opaque nested accounting receipts preserve exact bounded dedupe identity", () => {
  const usageId = `${"Ab+/".repeat(128)}AA==`;

  const first = receipt(1, {
    accounting: { sourceSessionId: "source", sequence: 1, usageId },
  });

  const replay = { ...first, timestamp: new Date(9000).toISOString() };

  const invalid = receipt(2, {
    accounting: {
      sourceSessionId: "source",
      sequence: 2,
      usageId: "A".repeat(1025),
    },
  });

  const result = readStore(
    "copilot",
    query,
    usageFs({
      "/home/.copilot/session-state/host/events.jsonl": lines(
        first,
        replay,
        invalid
      ),
    })
  );

  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0]?.input, 100);
  assert.equal(result.rows[0]?.atMs, 1001);
  assert.doesNotMatch(JSON.stringify(result), /Ab\+\//u);

  const resumed = readStore(
    "copilot",
    { ...query, startMs: 8000 },
    usageFs({
      "/home/.copilot/session-state/host/events.jsonl": lines(first, replay),
    })
  );

  assert.equal(resumed.rows.length, 0);
});

const accounted = (
  timestampSequence: number,
  sequence: number,
  usageId: string
) =>
  receipt(timestampSequence, {
    accounting: { sourceSessionId: "source", sequence, usageId },
    copilotUsage: { totalNanoAiu: 50 },
    aiCreditsStatus: "complete",
    cost: 2,
  });

test("Copilot conflicting accounting identities for one source receipt remain unmeasured", () => {
  const cases: [name: string, records: string][] = [
    [
      "one usage id under two sequences",
      lines(
        accounted(1, 1, "reused"),
        accounted(2, 2, "reused"),
        accounted(3, 3, "unrelated")
      ),
    ],
    [
      "one sequence under two usage ids",
      lines(
        accounted(1, 1, "first"),
        accounted(2, 1, "second"),
        accounted(3, 3, "unrelated")
      ),
    ],
  ];

  for (const [name, records] of cases) {
    const result = readStore(
      "copilot",
      query,
      usageFs({
        "/home/.copilot/session-state/host/events.jsonl": records,
      })
    );

    assert.equal(result.rows.length, 1, name);
    assert.equal(result.rows[0]?.input, 100, name);
    assert.equal(result.rows[0]?.output, 30, name);
    assert.equal(result.rows[0]?.evidence?.tokens, "partial", name);
    assert.equal(result.rows[0]?.evidence?.billing.coverage, "partial", name);
    assert.notEqual(
      result.notes?.host?.["unverified candidates"] ?? 0,
      0,
      name
    );
  }
});

test("Copilot malformed envelope actors retain unnamed partial subagent usage", () => {
  const root = receipt(1);
  const malformedNumber = { ...receipt(2), agentId: 424_242 };
  const malformedString = { ...receipt(3), agentId: "bad actor" };
  const transcript = lines(root, malformedNumber, malformedString);
  const file = "/home/.copilot/session-state/host/events.jsonl";
  const result = readStore("copilot", query, usageFs({ [file]: transcript }));
  assert.equal(result.rows.length, 3);
  assert.equal(result.rows[0]?.role, "host");
  assert.equal(result.rows[0]?.responseActor, "host");
  const unnamed = result.rows.slice(1);
  assert.ok(
    unnamed.every(
      (row) => row.role === "subagent" && row.input === 100 && row.output === 30
    )
  );
  assert.ok(
    unnamed.every(
      (row) =>
        row.depth === undefined &&
        row.responseActor === undefined &&
        row.parentActor === undefined
    )
  );
  assert.ok(
    unnamed.every(
      (row) =>
        row.evidence?.actor === "unknown" && row.evidence?.lineage === "unknown"
    )
  );
  assert.equal(result.notes?.subagent?.["unverified candidates"], 2);
  assert.doesNotMatch(JSON.stringify(result), /424242|bad actor/u);

  const facts = readHostUsage(
    "copilot",
    {
      ...query,
      env: (name) => (name === "COPILOT_AGENT_SESSION_ID" ? "host" : undefined),
    },
    usageFs({ [file]: transcript })
  );

  const unnamedFact = facts.rows.find((row) => row.role === "subagent");
  assert.ok(unnamedFact);
  assert.equal(unnamedFact.input, 200);
  assert.equal(unnamedFact.output, 60);
  assert.equal(unnamedFact.agent, undefined);
  assert.equal(unnamedFact.parent, undefined);
  assert.equal(unnamedFact.maxDepth, undefined);
  assert.equal(unnamedFact.evidence?.actor, "partial");
  assert.equal(unnamedFact.evidence?.lineage, "unknown");
  assert.doesNotMatch(JSON.stringify(facts), /424242|bad actor/u);
});

test("Copilot nesting resolves registry actors rather than tool-call or chronology identities", () => {
  const result = readStore(
    "copilot",
    query,
    usageFs({
      "/home/.copilot/session-state/host/events.jsonl": lines(
        {
          type: "subagent.started",
          agentId: "parent",
          data: { toolCallId: "parent-tool-call" },
        },
        {
          type: "subagent.started",
          agentId: "parent",
          data: { toolCallId: "different-tool-call" },
        },
        {
          type: "subagent.started",
          agentId: "child",
          parentId: "chronology-only",
          data: { toolCallId: "child-tool-call", parentId: "parent" },
        },
        {
          type: "subagent.started",
          agentId: "unproved",
          data: {
            toolCallId: "unproved-tool-call",
            parentId: "parent-tool-call",
          },
        },
        receipt(1, {}, "child"),
        receipt(2, {}, "unproved")
      ),
    })
  );

  assert.equal(result.rows[0]?.depth, 2);
  assert.equal(result.rows[0]?.parentActor, "parent");
  assert.equal(result.rows[1]?.depth, undefined);
  assert.equal(result.rows[1]?.role, "subagent");
  assert.equal(result.rows[1]?.effort, null);
});

test("dispatch role: a subagent takes the role of the first user message of its agent id", () => {
  const usage = {
    model: "m",
    inputTokens: 10,
    outputTokens: 2,
  };

  const fs = usageFs({
    "/home/.copilot/session-state/host/events.jsonl": lines(
      {
        type: "user.message",
        agentId: "child",
        data: { content: "Brief: design/.state/briefs/explorer-1.md" },
      },
      {
        type: "user.message",
        agentId: "child",
        data: { content: "Brief: design/.state/briefs/writer-1.md" },
      },
      {
        type: "session.usage_record",
        timestamp: new Date(500).toISOString(),
        agentId: "child",
        data: {
          usage: {
            ...usage,
            accounting: { sourceSessionId: "s", sequence: 1, usageId: "u1" },
          },
        },
      },
      {
        type: "session.usage_record",
        timestamp: new Date(600).toISOString(),
        agentId: "other",
        data: {
          usage: {
            ...usage,
            accounting: { sourceSessionId: "s", sequence: 2, usageId: "u2" },
          },
        },
      }
    ),
  });

  const result = readStore(
    "copilot",
    {
      ...query,
      sessionId: "host",
      launches: {
        sessionName: "design",
        launches: [
          {
            role: "explorer",
            file: launchDigest(".state/briefs/explorer-1.md"),
          },
        ],
      },
    },
    fs
  );

  assert.deepEqual(
    result.rows.map((r) => [r.role, r.responseActor, r.dispatchRole]),
    [
      ["subagent", "child", "explorer"],
      ["subagent", "other", "unknown"],
    ]
  );
});

const tokenDetail = (
  tokenType: string,
  tokenCount: number,
  costPerBatch: number
) => ({
  tokenType,
  tokenCount,
  costPerBatch,
  batchSize: 1,
});

const billedReceipt = (sequence: number, tokenDetails?: JsonObject[]) =>
  receipt(sequence, {
    copilotUsage: { totalNanoAiu: 160, tokenDetails },
    aiCreditsStatus: "complete",
    cost: 1,
  });

const readReceipts = (...events: JsonObject[]) =>
  readStore(
    "copilot",
    query,
    usageFs({
      "/home/.copilot/session-state/host/events.jsonl": lines(...events),
    })
  );

const exactDetails = [
  tokenDetail("input", 100, 1),
  tokenDetail("output", 30, 2),
];

test("Copilot checkpoints preserve complete billing and exact token classes", () => {
  const result = readReceipts(billedReceipt(1, exactDetails), {
    type: "session.usage_checkpoint",
  });

  assert.equal(result.notes?.host?.["unparsed lines"], undefined);
  assert.equal(result.rows[0]?.evidence?.tokens, "complete");
  assert.deepEqual(result.rows[0]?.evidence?.billing, {
    coverage: "complete",
    totalNanoAiu: 160,
    statuses: ["complete"],
    multipliers: [1],
    parts: { input: 100, output: 60, cacheRead: 0, cacheWrite: 0 },
    rates: { input: 1, output: 2 },
  });
});

test("Copilot does not infer a rate from details that omit zero-charge tokens", () => {
  const result = readReceipts(
    receipt(1, {
      cacheWriteTokens: 100,
      copilotUsage: {
        totalNanoAiu: 260,
        tokenDetails: [...exactDetails, tokenDetail("cache_write", 25, 4)],
      },
      aiCreditsStatus: "complete",
      cost: 1,
    })
  );

  const billing = result.rows[0]?.evidence?.billing;
  assert.equal(billing?.rates?.cacheWrite, null);
  assert.equal(billing?.totalNanoAiu, 260);
});

test("Copilot folds missing and disagreeing receipt rates without borrowing", () => {
  const split = [
    tokenDetail("input", 25, 4),
    tokenDetail("input", 75, 0),
    tokenDetail("output", 30, 2),
    tokenDetail("cache_read", 0, 3),
  ];

  const result = readReceipts(
    billedReceipt(1, split),
    billedReceipt(2, exactDetails),
    billedReceipt(3)
  );

  const evidence = result.rows.map((row) => row.evidence);

  assert.deepEqual(evidence[0]?.billing.parts, {
    input: 100,
    output: 60,
    cacheRead: 0,
    cacheWrite: 0,
  });
  assert.deepEqual(evidence[0]?.billing.rates, {
    input: null,
    output: 2,
    cacheRead: 3,
  });
  assert.deepEqual(mergeEvidence(evidence.slice(0, 2), true)?.billing.rates, {
    input: null,
    output: 2,
    cacheRead: 3,
  });
  assert.deepEqual(mergeEvidence(evidence, true)?.billing.rates, {
    input: null,
    output: null,
    cacheRead: 3,
  });
  assert.equal(mergeEvidence(evidence, true)?.billing.parts, undefined);
});

test("Copilot deduplicates replayed details with reordered keys", () => {
  const reordered = exactDetails
    .toReversed()
    .map(({ tokenType, tokenCount, costPerBatch, batchSize }) => ({
      batchSize,
      costPerBatch,
      tokenCount,
      tokenType,
    }));

  const result = readReceipts(
    billedReceipt(1, exactDetails),
    billedReceipt(1, reordered)
  );

  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0]?.evidence?.billing.totalNanoAiu, 160);
  assert.equal(result.notes?.host?.["unverified candidates"], undefined);
});

test("Copilot incomplete token classes retain the receipt total but no breakdown or rates", () => {
  const result = readReceipts(
    billedReceipt(1, [tokenDetail("input", 100, 1.6)])
  );

  const billing = result.rows[0]?.evidence?.billing;
  assert.equal(billing?.totalNanoAiu, 160);
  assert.equal(billing?.parts, undefined);
  assert.deepEqual(billing?.rates, { input: null, output: null });
});

test("Copilot differing receipt details invalidate the replay and its child id", () => {
  const result = readReceipts(
    billedReceipt(1, exactDetails),
    billedReceipt(1, [tokenDetail("input", 100, 1)])
  );

  assert.deepEqual(result.rows, []);
  assert.equal(result.childSessionIds, undefined);
  assert.equal(result.notes?.host?.["unverified candidates"], 1);
});

const user = (at: number, agentId?: string) => ({
  type: "user.message",
  timestamp: new Date(at).toISOString(),
  agentId,
  data: { content: "not retained" },
});

test("Copilot records dated main turns without counting launch prompts", () => {
  const result = readReceipts(
    user(100),
    billedReceipt(1),
    user(2000, "actor"),
    user(9000)
  );

  assert.deepEqual(result.userMessageTimes, [100, 9000]);
  assert.equal(result.userTurns, 2);
});

test("Copilot sibling ownership removes both the receipt's accounting and actor ids", () => {
  const fs = usageFs({
    "/home/.copilot/session-state/host/events.jsonl": lines(
      receipt(1, {}, "accounting"),
      receipt(2, {}, "alias"),
      receipt(
        3,
        {
          accounting: { sourceSessionId: "kept", sequence: 3, usageId: "kept" },
        },
        "kept-actor"
      )
    ),
  });

  const result = readRaw(
    "copilot",
    {
      ...query,
      excludeWindows: [
        {
          platform: "copilot",
          hostId: "accounting",
          startMs: 1000,
          endMs: 1002,
        },
      ],
    },
    fs
  );

  assert.equal(result.rows.length, 1);
  assert.deepEqual(result.childSessionIds, ["kept-actor", "kept"]);
});
