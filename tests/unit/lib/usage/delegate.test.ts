import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { loadPricing } from "../../../../skills/dispatch/scripts/lib/pricing.ts";
import { readDelegateSession } from "../../../../skills/dispatch/scripts/lib/usage/delegate.ts";
import type {
  DelegateQuery,
  MeasuredUsage,
  HostUsageFs,
} from "../../../../skills/dispatch/scripts/lib/usage/rows.ts";
import { billedTokens } from "../../../../skills/dispatch/scripts/toolkit/domain/usage-math.ts";
import { buildGenMetadataBlob } from "../../../helpers/agy-blob.ts";
import { defined, pricedOf } from "../../../helpers/guards.ts";
import { agyDb, opencodeDb } from "../../../helpers/usage-db.ts";
import type { OpencodeStore } from "../../../helpers/usage-db.ts";
import { lines, usageFs } from "../../../helpers/usage-fs.ts";

type DelegateResult = ReturnType<typeof readDelegateSession>;

type DelegateUsage = MeasuredUsage;

const usageOf = (result: DelegateResult): DelegateUsage | undefined =>
  "usage" in result ? result.usage : undefined;

function baseQuery(
  overrides: Partial<DelegateQuery> & { fs: HostUsageFs }
): DelegateQuery {
  return {
    platform: "claude",
    sessionId: "sess-1",
    startMs: 10_000,
    endMs: 20_000,
    resumed: true,
    home: "/home",
    // eslint-disable-next-line unicorn/no-useless-undefined -- intentional test pattern.
    env: () => undefined,
    cwd: "/repo/my app",
    budget: { remaining: 1024 * 1024 },
    ...overrides,
  };
}

const event = (atMs: number, sequence: number) => ({
  type: "session.usage_record",
  timestamp: new Date(atMs).toISOString(),
  data: {
    usage: {
      accounting: {
        sourceSessionId: "source",
        usageId: `receipt-${sequence}`,
        sequence,
      },
      model: "copilot-model",
      inputTokens: 100,
      outputTokens: 20,
    },
  },
});

test("Copilot delegate windows deduplicate replayed receipts", () => {
  const fs = usageFs({
    "/home/.copilot/session-state/sess-1/events.jsonl": lines(
      event(9000, 1),
      event(11_000, 1),
      event(12_000, 2)
    ),
  });

  const result = readDelegateSession(baseQuery({ platform: "copilot", fs }));
  assert.equal(usageOf(result)?.input, 100);
  assert.equal(usageOf(result)?.output, 20);
  assert.equal(usageOf(result)?.actualEffort, null);
});

test("Copilot actor projections retain model-cap subtotals without exposing dropped configuration", () => {
  const records = Array.from({ length: 34 }, (_, i) => ({
    type: "session.usage_record",
    timestamp: new Date(12_000).toISOString(),
    data: {
      usage: {
        accounting: {
          sourceSessionId: "source",
          usageId: `receipt-${i}`,
          sequence: i,
        },
        model: `model-${i}`,
        reasoningEffort: "high",
        inputTokens: 10,
        outputTokens: 2,
        copilotUsage: { totalNanoAiu: 10 },
        aiCreditsStatus: "complete",
        cost: 1,
      },
    },
  }));

  const fs = usageFs({
    "/home/.copilot/session-state/sess-1/events.jsonl": lines(...records),
  });

  const result = readDelegateSession(baseQuery({ platform: "copilot", fs }));
  assert.equal(usageOf(result)?.input, 340);
  assert.equal(usageOf(result)?.actors?.length, 33);
  assert.equal(
    usageOf(result)?.actors?.reduce((s, a) => s + a.input, 0),
    340
  );
  const other = usageOf(result)?.actors?.find((a) => a.model === "other");
  assert.equal(other?.input, 20);
  assert.equal(other?.effort, null);
  assert.equal(other?.evidence.billing.totalNanoAiu, 20);
});

const cacheMessage = (
  id: string,
  atMs: number,
  input: number,
  model = "claude-haiku-5-5",
  effort?: string
) => ({
  type: "assistant",
  timestamp: new Date(atMs).toISOString(),
  // eslint-disable-next-line typescript/strict-boolean-expressions -- test predicate intentionally checks fixture value truthiness.
  ...(effort && { effort }),
  message: {
    id,
    model,
    usage: {
      input_tokens: input,
      output_tokens: 10,
      cache_read_input_tokens: 5,
      cache_creation_input_tokens: 20,
      cache_creation: {
        ephemeral_5m_input_tokens: 12,
        ephemeral_1h_input_tokens: 8,
      },
    },
  },
});

test("claude delegate reads encoded cwd path, nested subagents, and window boundaries without scanning other projects", () => {
  const encoded = "-repo-my-app";
  const sessionFile = `/home/.claude/projects/${encoded}/sess-1.jsonl`;
  const nestedSubagent = `/home/.claude/projects/${encoded}/sess-1/subagents/deep/agent-sub1.jsonl`;
  const otherProject = "/home/.claude/projects/other-proj/sess-1.jsonl";

  const baseFs = usageFs(
    {
      [sessionFile]: lines(
        cacheMessage("before", 9999, 100),
        cacheMessage("at-start", 10_000, 1000, "claude-haiku-5-5", "low"),
        cacheMessage("at-end", 20_000, 120_000, "claude-haiku-5-5", "low"),
        cacheMessage("after", 20_001, 100)
      ),
      [nestedSubagent]: lines(
        cacheMessage("sub", 15_000, 500, "claude-sonnet-5-5", "high")
      ),
      [otherProject]: lines(cacheMessage("other", 15_000, 9999)),
    },
    { [nestedSubagent]: 15_000 }
  );

  let listRootCalls = 0;

  const fs: HostUsageFs = {
    ...baseFs,
    list(dir) {
      if (path.normalize(dir) === path.normalize("/home/.claude/projects")) {
        listRootCalls += 1;
      }

      return baseFs.list(dir);
    },
  };

  const res = readDelegateSession(baseQuery({ platform: "claude", fs }));
  assert.equal(listRootCalls, 0);
  assert.ok(baseFs.reads.every((r) => !r.includes("other-proj")));
  assert.equal(res.complete, true);
  assert.equal(usageOf(res)?.input, 121_500);
  assert.deepEqual(res.responses, [
    {
      role: "delegate",
      actor: "sess-1",
      basis: "claude-assistant-message",
      coverage: "complete",
      observed: 2,
      uncachedInput: 121_000,
      cacheWrite: 40,
      toolCalls: 0,
      toolTurns: 0,
    },
    {
      role: "subagent",
      actor: "sub1",
      basis: "claude-assistant-message",
      coverage: "complete",
      observed: 1,
      uncachedInput: 500,
      cacheWrite: 20,
      toolCalls: 0,
      toolTurns: 0,
    },
  ]);
  assert.equal(usageOf(res)?.cacheWrite5m, 36);
  assert.equal(usageOf(res)?.cacheWrite1h, 24);
  assert.deepEqual(usageOf(res)?.models?.["claude-haiku-5-5#low"]?.bands, {
    le100k: {
      input: 1000,
      output: 10,
      cacheRead: 5,
      cacheWrite: 20,
      cacheWrite5m: 12,
      cacheWrite1h: 8,
    },
    le200k: {
      input: 120_000,
      output: 10,
      cacheRead: 5,
      cacheWrite: 20,
      cacheWrite5m: 12,
      cacheWrite1h: 8,
    },
  });
  assert.deepEqual(usageOf(res)?.models?.["claude-sonnet-5-5#high"]?.bands, {
    le100k: {
      input: 500,
      output: 10,
      cacheRead: 5,
      cacheWrite: 20,
      cacheWrite5m: 12,
      cacheWrite1h: 8,
    },
  });
});

test("a fresh launch takes a whole-second record of its first second and no earlier call with a fraction", () => {
  const read = (resumed: boolean, ...messages: readonly object[]) =>
    readDelegateSession(
      baseQuery({
        startMs: 10_500,
        resumed,
        fs: usageFs({
          "/home/.claude/projects/-repo-my-app/sess-1.jsonl": lines(
            ...messages
          ),
        }),
      })
    );

  const early = cacheMessage("early", 10_200, 1);
  const own = cacheMessage("own", 12_000, 30);

  const whole = {
    ...cacheMessage("whole", 10_000, 200),
    timestamp: "1970-01-01T00:00:10Z",
  };

  assert.equal(usageOf(read(false, early, own))?.input, 30);

  const fresh = read(false, whole, own);
  assert.equal(fresh.complete, true);
  assert.equal(usageOf(fresh)?.input, 230);

  // After a resume the same record may belong to the launch before.
  const later = { ...whole, timestamp: "1970-01-01T00:00:11Z" };
  assert.equal(read(true, later, own).complete, false);

  const copilotWhole = {
    ...event(10_000, 1),
    timestamp: "1970-01-01T00:00:10Z",
  };

  const copilotRead = readDelegateSession(
    baseQuery({
      platform: "copilot",
      startMs: 10_500,
      resumed: false,
      fs: usageFs({
        "/home/.copilot/session-state/sess-1/events.jsonl": lines(
          copilotWhole,
          event(12_000, 2)
        ),
      }),
    })
  );

  assert.equal(usageOf(copilotRead)?.input, 200);
});

const turnCtx = (model: string, effort: string) => ({
  type: "turn_context",
  payload: { model, effort },
});

const tokenCount = (ts: string, total: number, input: number, cached = 0) => ({
  type: "event_msg",
  timestamp: ts,
  payload: {
    type: "token_count",
    info: {
      total_token_usage: { total_tokens: total },
      last_token_usage: {
        input_tokens: input,
        cached_input_tokens: cached,
        output_tokens: 10,
      },
    },
  },
});

test("codex delegate reads session in window, ignores unrelated concurrent rollout, and handles wholeSecond by resume flag", () => {
  const dateDir = "/home/.codex/sessions/2026/11/14";
  const mainFile = `${dateDir}/rollout-2026-11-14T08-00-00-sess-1.jsonl`;
  const unrelatedFile = `${dateDir}/rollout-2026-11-14T08-00-00-other-sess.jsonl`;

  const startMs = Date.parse("2026-11-14T08:00:10.500Z");
  const endMs = Date.parse("2026-11-14T08:00:20.000Z");

  const fsWithMs = usageFs(
    {
      [mainFile]: lines(
        turnCtx("gpt-6.1-terra", "high"),
        tokenCount("2026-11-14T08:00:15.100Z", 100, 120, 20)
      ),
      [unrelatedFile]: lines(
        {
          type: "session_meta",
          payload: { id: "other-sess", thread_source: "cli" },
        },
        turnCtx("gpt-6.1-terra", "low"),
        tokenCount("2026-11-14T08:00:15.100Z", 999, 999, 0)
      ),
    },
    { [mainFile]: startMs, [unrelatedFile]: startMs }
  );

  const res = readDelegateSession(
    baseQuery({ platform: "codex", startMs, endMs, fs: fsWithMs })
  );

  assert.equal(res.complete, true);
  assert.equal(usageOf(res)?.input, 100);
  assert.equal(usageOf(res)?.cacheRead, 20);
  assert.deepEqual(usageOf(res)?.models?.["gpt-6.1-terra#high"]?.bands, {
    le100k: { input: 100, output: 10, cacheRead: 20 },
  });

  const fsWholeSec = usageFs(
    {
      [mainFile]: lines(
        turnCtx("gpt-6.1-terra", "high"),
        tokenCount("2026-11-14T08:00:10Z", 100, 50, 0)
      ),
    },
    { [mainFile]: startMs }
  );

  assert.equal(
    readDelegateSession(
      baseQuery({
        platform: "codex",
        startMs,
        endMs,
        resumed: true,
        fs: fsWholeSec,
      })
    ).complete,
    false
  );

  const freshRes = readDelegateSession(
    baseQuery({
      platform: "codex",
      startMs,
      endMs,
      resumed: false,
      fs: fsWholeSec,
    })
  );

  assert.equal(freshRes.complete, true);
  assert.equal(usageOf(freshRes)?.input, 50);
});

const makeFs = (storeOf: () => OpencodeStore) => ({
  ...usageFs({}),
  readDb: opencodeDb("sess-1", storeOf),
});

test("opencode delegate reads DB in window, marks truncated or skipped incomplete, and skips query when budget is spent", () => {
  const okFs = makeFs(() => ({
    messages: [
      {
        sessionId: "ses_0",
        depth: 0,
        createdMs: 10_000,
        model: "opencode-go/m1",
        effort: "high",
        input: 40,
        output: 5,
        reasoning: 2,
      },
      {
        sessionId: "ses_1",
        depth: 1,
        createdMs: 15_000,
        model: "opencode-go/m1",
        effort: "high",
        input: 60,
        output: 5,
      },
    ],
  }));

  const ok = readDelegateSession(baseQuery({ platform: "opencode", fs: okFs }));
  assert.equal(ok.complete, true);
  assert.equal(usageOf(ok)?.input, 100);
  assert.equal(usageOf(ok)?.reasoningInOutput, false);
  assert.deepEqual(usageOf(ok)?.models?.["opencode-go/m1#high"]?.bands, {
    le100k: { input: 100, output: 10, reasoning: 2 },
  });

  const truncatedFs = makeFs(() => ({
    messages: [
      {
        sessionId: "ses_0",
        depth: 0,
        createdMs: 12_000,
        model: "p/m",
        effort: null,
        input: 10,
        output: 1,
      },
    ],
    over: "sessions",
  }));

  assert.equal(
    readDelegateSession(baseQuery({ platform: "opencode", fs: truncatedFs }))
      .complete,
    false
  );

  const skippedFs = makeFs(() => ({
    messages: [
      {
        sessionId: "ses_0",
        depth: 0,
        createdMs: 12_000,
        model: "p/m",
        effort: null,
        input: 10,
        output: 1,
      },
    ],
    skipped: 1,
  }));

  assert.equal(
    readDelegateSession(baseQuery({ platform: "opencode", fs: skippedFs }))
      .complete,
    false
  );

  let called = 0;

  const spentFs = makeFs(() => {
    called += 1;

    return {};
  });

  const spent = readDelegateSession(
    baseQuery({ platform: "opencode", fs: spentFs, budget: { remaining: 0 } })
  );

  assert.equal(spent.complete, false);
  assert.equal(called, 0);
});

const unrecordedRead = (over: OpencodeStore = {}) =>
  readDelegateSession(
    baseQuery({
      platform: "opencode",
      fs: makeFs(() => ({
        messages: [
          {
            sessionId: "ses_0",
            depth: 0,
            createdMs: 12_000,
            model: "p/m",
            effort: null,
            input: 10,
            output: 1,
            toolCalls: 2,
          },
        ],
        unrecorded: 1,
        ...over,
      })),
    })
  );

test("opencode delegate keeps the usage of a read whose only defect is an unrecorded step", () => {
  const kept = unrecordedRead();

  assert.equal(kept.complete, false);
  assert.equal(kept.unrecordedSteps, true);
  assert.equal(usageOf(kept)?.input, 10);
  assert.equal(usageOf(kept)?.turns, 1);
  assert.equal(usageOf(kept)?.toolCalls, 2);
  assert.deepEqual(
    kept.responses?.map((r) => [r.coverage, r.observed, r.toolCalls]),
    [["partial", 1, 2]]
  );

  const bare = unrecordedRead({ messages: [], atMs: 12_000 });

  assert.equal(bare.complete, false);
  assert.equal(bare.unrecordedSteps, true);
  assert.equal(usageOf(bare), undefined);
});

test("opencode delegate drops the usage of an unrecorded step read with any other defect", () => {
  const invalid = {
    sessionId: "ses_0",
    depth: 0,
    createdMs: 12_000,
    model: "p/m",
    effort: null,
    input: -1,
    output: 1,
  };

  const defects: OpencodeStore[] = [
    { skipped: 1 },
    { over: "rows" },
    { over: "sessions" },
    { messages: [invalid] },
  ];

  for (const over of defects) {
    const read = unrecordedRead(over);

    assert.equal(read.complete, false);
    assert.equal(read.unrecordedSteps, undefined, JSON.stringify(over));
    assert.equal(usageOf(read), undefined, JSON.stringify(over));
  }
});

test("agy delegate reads mode-profile appDataDir and treats wholeSecond created_at as incomplete on resume and complete when fresh", () => {
  const appDataDir = "/home/.gemini/antigravity-cli";
  const transcript = `${appDataDir}/brain/sess-1/.system_generated/logs/transcript.jsonl`;
  const dbFile = `${appDataDir}/conversations/sess-1.db`;
  const startMs = Date.parse("2026-11-14T08:00:10.500Z");
  const endMs = Date.parse("2026-11-14T08:00:20.000Z");

  const blob = buildGenMetadataBlob({
    input: 200,
    output: 20,
    cacheRead: 50,
    reasoning: 10,
    modelSlug: "gemini-4-argon",
    displayName: "Gemini 4 Argon (High)",
    lastStepIndex: 0,
  });

  const makeAgyFs = (createdAt: string) => ({
    ...usageFs({
      [transcript]: lines({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: createdAt,
        input_tokens: 200,
        output_tokens: 20,
        cache_read_tokens: 50,
      }),
      [dbFile]: Buffer.from("sqlite"),
    }),
    readDb: agyDb(() => [blob]),
  });

  const resumedWhole = readDelegateSession(
    baseQuery({
      platform: "agy",
      appDataDir,
      startMs,
      endMs,
      resumed: true,
      fs: makeAgyFs("2026-11-14T08:00:10Z"),
    })
  );

  assert.equal(resumedWhole.complete, false);

  const freshWhole = readDelegateSession(
    baseQuery({
      platform: "agy",
      appDataDir,
      startMs,
      endMs,
      resumed: false,
      fs: makeAgyFs("2026-11-14T08:00:10Z"),
    })
  );

  assert.equal(freshWhole.complete, true);
  assert.equal(usageOf(freshWhole)?.input, 200);
  assert.equal(usageOf(freshWhole)?.reasoning, 10);
  assert.deepEqual(
    usageOf(freshWhole)?.models?.["gemini-4-argon#high"]?.bands,
    {
      le100k: { input: 200, output: 20, cacheRead: 50, reasoning: 10 },
    }
  );

  // Missing SQLite metadata makes an agy delegate read incomplete
  const noDbFs: HostUsageFs = usageFs({
    [transcript]: lines({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      created_at: "2026-11-14T08:00:12.100Z",
      input_tokens: 200,
      output_tokens: 20,
      cache_read_tokens: 50,
    }),
  });

  assert.equal(
    readDelegateSession(
      baseQuery({
        platform: "agy",
        appDataDir,
        startMs,
        endMs,
        resumed: false,
        fs: noDbFs,
      })
    ).complete,
    false
  );
});

test("incomplete reads: missing, unreadable, budget-exhausted, empty window, and traversal id", () => {
  const emptyFs = usageFs({});
  assert.equal(
    readDelegateSession(baseQuery({ platform: "claude", fs: emptyFs }))
      .complete,
    false
  );

  const encoded = "-repo-my-app";
  const sessionFile = `/home/.claude/projects/${encoded}/sess-1.jsonl`;

  const noRowsFs = usageFs({
    [sessionFile]: lines({ type: "system", text: "hi" }),
  });

  const noUsage = readDelegateSession(
    baseQuery({ platform: "claude", fs: noRowsFs })
  );

  assert.equal(noUsage.complete, false);
  assert.equal(usageOf(noUsage), undefined);
  assert.deepEqual(noUsage.responses, [
    { role: "delegate", basis: "unavailable", coverage: "unknown" },
  ]);

  const validFileFs = usageFs({
    [sessionFile]: lines({
      type: "assistant",
      timestamp: new Date(15_000).toISOString(),
      message: {
        id: "m1",
        model: "m",
        usage: { input_tokens: 10, output_tokens: 2 },
      },
    }),
  });

  assert.equal(
    readDelegateSession(
      baseQuery({
        platform: "claude",
        fs: validFileFs,
        budget: { remaining: 5 },
      })
    ).complete,
    false
  );

  const throwingFs: HostUsageFs = {
    ...validFileFs,
    read() {
      throw Object.assign(new Error("denied"), { code: "EACCES" });
    },
  };

  assert.equal(
    readDelegateSession(baseQuery({ platform: "claude", fs: throwingFs }))
      .complete,
    false
  );

  let accesses = 0;

  const spyFs: HostUsageFs = {
    list() {
      accesses += 1;

      return [];
    },
    stat() {
      accesses += 1;

      return null;
    },
    read() {
      accesses += 1;

      return Buffer.alloc(0);
    },
    decompress: null,
    readDb() {
      accesses += 1;

      throw new Error("unexpected database read");
    },
  };

  for (const platform of ["claude", "codex", "opencode", "agy"] as const) {
    assert.equal(
      readDelegateSession(baseQuery({ platform, sessionId: "../x", fs: spyFs }))
        .complete,
      false
    );
  }

  assert.equal(accesses, 0);
});

const toolMessage = (
  id: string,
  atMs: number,
  model: string,
  tools: number
) => ({
  type: "assistant",
  timestamp: new Date(atMs).toISOString(),
  effort: "high",
  message: {
    id,
    model,
    content: Array.from({ length: tools }, (_, i) => ({
      type: "tool_use",
      id: `${id}-t${i}`,
      name: "Read",
      input: {},
    })),
    usage: { input_tokens: 100, output_tokens: 10 },
  },
});

// eslint-disable-next-line eslint/complexity -- scenario matrix test keeps all cases in one place.
test("readDelegateSession keeps delegate turns and tools separate from children on shared and distinct models", () => {
  const encoded = "-repo-my-app";
  const sessionFile = `/home/.claude/projects/${encoded}/sess-1.jsonl`;
  const childFile = `/home/.claude/projects/${encoded}/sess-1/subagents/agent-1.jsonl`;

  // Shared model between delegate root and child subagent
  const sharedFs = usageFs(
    {
      [sessionFile]: lines(
        toolMessage("d1", 12_000, "claude-sonnet-5", 2),
        toolMessage("d2", 14_000, "claude-sonnet-5", 0)
      ),
      [childFile]: lines(toolMessage("c1", 13_000, "claude-sonnet-5", 3)),
    },
    { [childFile]: 13_000 }
  );

  const shared = readDelegateSession(
    baseQuery({ platform: "claude", fs: sharedFs })
  );

  assert.equal(shared.complete, true);
  assert.equal(usageOf(shared)?.turns, 2);
  assert.equal(usageOf(shared)?.toolCalls, 2);
  assert.equal(usageOf(shared)?.toolTurns, 1);
  assert.equal(usageOf(shared)?.models?.["claude-sonnet-5#high"]?.turns, 2);
  assert.equal(usageOf(shared)?.models?.["claude-sonnet-5#high"]?.toolCalls, 2);
  assert.equal(usageOf(shared)?.models?.["claude-sonnet-5#high"]?.toolTurns, 1);
  assert.deepEqual(shared.responses, [
    {
      role: "delegate",
      actor: "sess-1",
      basis: "claude-assistant-message",
      coverage: "complete",
      observed: 2,
      uncachedInput: 200,
      toolCalls: 2,
      toolTurns: 1,
    },
    {
      role: "subagent",
      actor: "1",
      basis: "claude-assistant-message",
      coverage: "complete",
      observed: 1,
      uncachedInput: 100,
      toolCalls: 3,
      toolTurns: 1,
    },
  ]);

  // Distinct models: root uses model A, child uses model B (gets known-zero turns/tools)
  const splitFs = usageFs(
    {
      [sessionFile]: lines(toolMessage("d1", 12_000, "model-a", 1)),
      [childFile]: lines(toolMessage("c1", 13_000, "model-b", 4)),
    },
    { [childFile]: 13_000 }
  );

  const split = readDelegateSession(
    baseQuery({ platform: "claude", fs: splitFs })
  );

  assert.equal(split.complete, true);
  assert.equal(usageOf(split)?.turns, 1);
  assert.equal(usageOf(split)?.toolCalls, 1);
  assert.equal(usageOf(split)?.toolTurns, 1);
  assert.equal(usageOf(split)?.models?.["model-a#high"]?.turns, 1);
  assert.equal(usageOf(split)?.models?.["model-a#high"]?.toolCalls, 1);
  assert.equal(usageOf(split)?.models?.["model-a#high"]?.toolTurns, 1);
  assert.equal(usageOf(split)?.models?.["model-b#high"]?.turns, 0);
  assert.equal(usageOf(split)?.models?.["model-b#high"]?.toolCalls, 0);
  assert.equal(usageOf(split)?.models?.["model-b#high"]?.toolTurns, 0);
  assert.deepEqual(split.responses, [
    {
      role: "delegate",
      actor: "sess-1",
      basis: "claude-assistant-message",
      coverage: "complete",
      observed: 1,
      uncachedInput: 100,
      toolCalls: 1,
      toolTurns: 1,
    },
    {
      role: "subagent",
      actor: "1",
      basis: "claude-assistant-message",
      coverage: "complete",
      observed: 1,
      uncachedInput: 100,
      toolCalls: 4,
      toolTurns: 1,
    },
  ]);
});

test("readDelegateSession omits toolCalls and toolTurns on responses when read is incomplete", () => {
  const encoded = "-repo-my-app";
  const sessionFile = `/home/.claude/projects/${encoded}/sess-1.jsonl`;

  const msg = {
    type: "assistant",
    timestamp: new Date(12_000).toISOString(),
    message: {
      id: "d1",
      model: "claude-sonnet-5",
      content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }],
      usage: { input_tokens: 50, output_tokens: 5 },
    },
  };

  const partialFs = usageFs({ [sessionFile]: `${lines(msg)}\n{bad-json\n` });

  const partial = readDelegateSession(
    baseQuery({ platform: "claude", fs: partialFs })
  );

  assert.equal(partial.complete, false);
  assert.equal(usageOf(partial), undefined);
  assert.equal(partial.responses?.[0]?.coverage, "partial");
  assert.equal(partial.responses?.[0]?.toolCalls, undefined);
  assert.equal(partial.responses?.[0]?.toolTurns, undefined);
});

const claudeSubagentLines = (id: string) =>
  lines({
    type: "assistant",
    timestamp: new Date(3000).toISOString(),
    message: {
      id,
      model: "claude-sonnet-4-5",
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  });

const delegateSubagentFiles = (count: number) => {
  const files: [string, string][] = [
    ["/home/.claude/projects/p/sess-1.jsonl", claudeSubagentLines("host")],
    ...Array.from({ length: count }, (_, index): [string, string] => [
      `/home/.claude/projects/p/sess-1/subagents/agent-${index}.jsonl`,
      claudeSubagentLines(`sub-${index}`),
    ]),
  ];

  return Object.fromEntries(files);
};

const delegateRead = (count: number) =>
  readDelegateSession({
    platform: "claude",
    sessionId: "sess-1",
    startMs: 0,
    endMs: 10_000,
    resumed: false,
    home: "/home",
    env: () => {},
    cwd: "p",
    fs: usageFs(delegateSubagentFiles(count)),
    budget: { remaining: 1024 * 1024 },
  });

test("agents dropped: a delegate read whose root and 32 subagents exceed the label cap reports the drop, 31 subagents do not", () => {
  assert.equal(delegateRead(32).agentsDropped, true);
  assert.equal(delegateRead(31).agentsDropped, undefined);
});

const tokens = (input: number, output: number) => ({
  input_tokens: input,
  output_tokens: output,
});

const advisorMessage = (id: string, atMs: number, withAdvisor: boolean) => ({
  type: "assistant",
  timestamp: new Date(atMs).toISOString(),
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
        ...(withAdvisor
          ? [
              {
                type: "advisor_message",
                model: "claude-opus-5-5",
                ...tokens(7, 3),
              },
            ]
          : []),
      ],
    },
  },
});

test("readDelegateSession counts a Claude advisor call as its own model without a turn, an effort or a response", () => {
  const sessionFile = "/home/.claude/projects/-repo-my-app/sess-1.jsonl";

  const result = readDelegateSession(
    baseQuery({
      fs: usageFs({
        [sessionFile]: lines(
          advisorMessage("d1", 12_000, true),
          advisorMessage("d2", 14_000, false)
        ),
      }),
    })
  );

  const delegate = usageOf(result);

  assert.equal(result.complete, true);
  assert.deepEqual(
    [delegate?.input, delegate?.output, delegate?.turns],
    [67, 15, 2]
  );
  assert.deepEqual(delegate?.actualModels, [
    "claude-haiku-5-5",
    "claude-opus-5-5",
  ]);
  assert.equal(delegate?.actualEffort, "high");
  assert.deepEqual(
    Object.entries(delegate?.models ?? {}).map(([key, m]) => [
      key,
      m.input,
      m.output,
      m.turns,
      m.toolCalls,
      m.toolTurns,
    ]),
    [
      ["claude-haiku-5-5#high", 60, 12, 2, 2, 2],
      ["claude-opus-5-5#", 7, 3, 0, 0, 0],
    ]
  );

  assert.deepEqual(result.responses, [
    {
      role: "delegate",
      actor: "sess-1",
      basis: "claude-assistant-message",
      coverage: "complete",
      observed: 2,
      uncachedInput: 60,
      toolCalls: 2,
      toolTurns: 2,
    },
  ]);
});

test("agy delegate usage bills thinking tokens as part of output", () => {
  const appDataDir = "/home/.gemini/antigravity-cli";

  const fs = {
    ...usageFs({
      [`${appDataDir}/brain/sess-1/.system_generated/logs/transcript.jsonl`]:
        lines({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at: new Date(12_000).toISOString(),
          input_tokens: 0,
          output_tokens: 310,
        }),
      [`${appDataDir}/conversations/sess-1.db`]: Buffer.from("sqlite"),
    }),
    readDb: agyDb(() => [
      buildGenMetadataBlob({
        input: 0,
        output: 310,
        reasoning: 160,
        modelSlug: "gemini-helium",
        displayName: "Gemini Helium (High)",
        lastStepIndex: 0,
      }),
    ]),
  };

  const usage = defined(
    usageOf(readDelegateSession(baseQuery({ platform: "agy", appDataDir, fs })))
  );

  const pricer = defined(
    loadPricing(
      fileURLToPath(new URL("../../../../skills/dispatch/", import.meta.url))
    )
  );

  assert.equal(usage.reasoning, 160);
  assert.equal(billedTokens(usage, usage.reasoningInOutput), 310);
  assert.equal(
    pricedOf(pricer.price("gemini-helium", usage, usage.reasoningInOutput)).low,
    (310 * 7.5) / 1_000_000
  );
});
