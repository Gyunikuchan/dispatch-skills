import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import {
  decodeAgyGenMetadata,
  normalizeAgyModelEffort,
} from "../../../../skills/dispatch/scripts/lib/usage/agy.ts";
import { MAX_FILE_BYTES } from "../../../../skills/dispatch/scripts/lib/usage/read.ts";
import { launchDigest } from "../../../../skills/dispatch/scripts/toolkit/domain/dispatch-role.ts";
import { billedTokens } from "../../../../skills/dispatch/scripts/toolkit/domain/usage-math.ts";
import { buildGenMetadataBlob } from "../../../helpers/agy-blob.ts";
import { readHostUsage, readStore } from "../../../helpers/host-usage.ts";
import { agyDb } from "../../../helpers/usage-db.ts";
import { lines, usageFs, query } from "../../../helpers/usage-fs.ts";

const createAgyFs = (
  files: Record<string, string | Buffer>,
  times: Record<string, number> = {},
  sqliteDbs: Record<
    string,
    readonly Uint8Array[] | (() => readonly Uint8Array[])
  > = {}
) => {
  const base = usageFs(files, times);

  return {
    ...base,
    readDb: agyDb((file) => {
      const entry = sqliteDbs[path.normalize(file)] ?? sqliteDbs[file];

      return typeof entry === "function" ? entry() : (entry ?? []);
    }),
  };
};

test("agy model names normalize to one id with the effort of the display name, the record or the suffix, in that order", () => {
  const cases: [
    args: Parameters<typeof normalizeAgyModelEffort>,
    model: string,
    effort: string | null,
  ][] = [
    [
      ["gemini-3.8-flash-low", "high", "Gemini 3.8 Flash (Medium)"],
      "gemini-3.8-flash",
      "medium",
    ],
    [
      ["gemini-3.8-flash-low", "high", "Gemini 3.8 Flash"],
      "gemini-3.8-flash",
      "high",
    ],
    [
      ["gemini-3.8-flash-low", null, "Gemini 3.8 Flash"],
      "gemini-3.8-flash",
      "low",
    ],
    [["gemini-3.8-flash", null, null], "gemini-3.8-flash", null],
    // Backend suffixes that the vendor adds to a slug.
    [["gemini-4-argon-trial"], "gemini-4-argon", null],
    [["gemini-3.8-flash-tiered"], "gemini-3.8-flash", null],
    [["gemini-3.8-flash-control"], "gemini-3.8-flash", null],
    [["gemini-3.8-flash-n"], "gemini-3.8-flash", null],
    [["c0", "low", "Claude Opus 5.5 (Low)"], "claude-opus-5-5", "low"],
    [[null, null, "GPT-OSS 120B (High)"], "gpt-oss-120b", "high"],
    [["Gemini 4 Argon (Medium)"], "gemini-4-argon", "medium"],
  ];

  for (const [args, model, effort] of cases) {
    assert.deepEqual(
      normalizeAgyModelEffort(...args),
      { model, effort },
      JSON.stringify(args)
    );
  }
});

test("agy generation metadata decodes the vendor record and survives a truncated or malformed one", () => {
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
});

test("turns: agy collects host and recursive subagent usage row fields with gen_metadata model effort and reasoning", () => {
  const hostId = "host-session";
  const child1Id = "child-1";
  const child2Id = "child-2";
  const grandchildId = "grandchild-1";

  const hostStep0 = {
    step_index: 2,
    type: "PLANNER_RESPONSE",
    created_at: new Date(1500).toISOString(),
    input_tokens: 100,
    output_tokens: 10,
    cache_read_tokens: 20,
    tool_calls: [{ name: "invoke_subagent", args: { Model: "flash" } }],
  };

  const hostGeneric = {
    step_index: 3,
    type: "GENERIC",
    created_at: new Date(1600).toISOString(),
    content: `Created the following subagent:\n{\n  "conversationId": "${child2Id}"\n}`,
  };

  const hostStep1 = {
    step_index: 5,
    type: "PLANNER_RESPONSE",
    created_at: new Date(3500).toISOString(),
    input_tokens: 200,
    output_tokens: 25,
    cache_read_tokens: 40,
  };

  const hostOutOfWindow = {
    step_index: 8,
    type: "PLANNER_RESPONSE",
    created_at: new Date(25_000).toISOString(),
    input_tokens: 500,
    output_tokens: 50,
  };

  const child1Step = {
    step_index: 1,
    type: "PLANNER_RESPONSE",
    created_at: new Date(2500).toISOString(),
    input_tokens: 50,
    output_tokens: 5,
    cache_read_tokens: 10,
    tool_calls: [{ name: "invoke_subagent", args: { Model: '"pro"' } }],
  };

  const child1Generic = {
    step_index: 2,
    type: "GENERIC",
    created_at: new Date(2600).toISOString(),
    content: `Created the following subagent:\n{\n  "conversationId": "${grandchildId}"\n}`,
  };

  const child2Step = {
    step_index: 1,
    type: "PLANNER_RESPONSE",
    created_at: new Date(2800).toISOString(),
    input_tokens: 60,
    output_tokens: 6,
  };

  const grandchildStep = {
    step_index: 1,
    type: "PLANNER_RESPONSE",
    created_at: new Date(3200).toISOString(),
    input_tokens: 30,
    output_tokens: 3,
    cache_read_tokens: 5,
  };

  const hostBlob0 = buildGenMetadataBlob({
    input: 100,
    output: 10,
    cacheRead: 20,
    reasoning: 15,
    modelSlug: "gemini-4-argon-trial",
    displayName: "Gemini 4 Argon (Medium)",
    lastStepIndex: 1,
  });

  const hostBlob1 = buildGenMetadataBlob({
    input: 200,
    output: 25,
    cacheRead: 40,
    reasoning: 30,
    modelSlug: "gemini-3.8-flash-n",
    displayName: "Gemini 3.8 Flash (High)",
    lastStepIndex: 4,
  });

  const child1Blob = buildGenMetadataBlob({
    input: 50,
    output: 5,
    cacheRead: 10,
    reasoning: 8,
    modelSlug: "gemini-3.8-flash-tiered",
    displayName: "Gemini 3.8 Flash (Low)",
    lastStepIndex: 0,
  });

  const child2Blob = buildGenMetadataBlob({
    input: 60,
    output: 6,
    reasoning: 4,
    modelSlug: "gemini-3.8-flash",
    displayName: "Gemini 3.8 Flash",
    lastStepIndex: 0,
  });

  const grandchildBlob = buildGenMetadataBlob({
    input: 30,
    output: 3,
    cacheRead: 5,
    reasoning: 2,
    modelSlug: "gemini-3.8-flash",
    displayName: "Gemini 3.8 Flash (Max)",
    lastStepIndex: 0,
  });

  const root = "/home/.gemini/antigravity";

  const hostTranscript = path.join(
    root,
    "brain",
    hostId,
    ".system_generated",
    "logs",
    "transcript.jsonl"
  );

  const hostDb = path.join(root, "conversations", `${hostId}.db`);

  const subagentsDir = path.join(
    root,
    "brain",
    hostId,
    ".system_generated",
    "subagents"
  );

  const child1Descriptor = path.join(subagentsDir, `${child1Id}.json`);

  const child1Transcript = path.join(
    root,
    "brain",
    child1Id,
    ".system_generated",
    "logs",
    "transcript.jsonl"
  );

  const child1Db = path.join(root, "conversations", `${child1Id}.db`);

  const child2Transcript = path.join(
    root,
    "brain",
    child2Id,
    ".system_generated",
    "logs",
    "transcript.jsonl"
  );

  const child2Db = path.join(root, "conversations", `${child2Id}.db`);

  const grandchildTranscript = path.join(
    root,
    "brain",
    grandchildId,
    ".system_generated",
    "logs",
    "transcript.jsonl"
  );

  const grandchildDb = path.join(root, "conversations", `${grandchildId}.db`);

  const files = {
    [hostTranscript]: lines(hostStep0, hostGeneric, hostStep1, hostOutOfWindow),
    [hostDb]: Buffer.alloc(10),
    [child1Descriptor]: JSON.stringify({
      conversationId: child1Id,
      subagentDescriptor: { typeName: "self", role: "Explorer" },
    }),
    [child1Transcript]: lines(child1Step, child1Generic),
    [child1Db]: Buffer.alloc(10),
    [child2Transcript]: lines(child2Step),
    [child2Db]: Buffer.alloc(10),
    [grandchildTranscript]: lines(grandchildStep),
    [grandchildDb]: Buffer.alloc(10),
  };

  const sqliteDbs = {
    [hostDb]: [hostBlob0, hostBlob1],
    [child1Db]: [child1Blob],
    [child2Db]: [child2Blob],
    [grandchildDb]: [grandchildBlob],
  };

  const fs = createAgyFs(files, {}, sqliteDbs);

  const result = readStore(
    "agy",
    {
      ...query,
      sessionId: hostId,
      startMs: 1000,
      endMs: 10_000,
      stages: [
        { stage: "spec", atMs: 1000 },
        { stage: "plan", atMs: 2000 },
      ],
    },
    fs
  );

  const facts = readHostUsage(
    "agy",
    {
      ...query,
      sessionId: hostId,
      startMs: 1000,
      env: (name) =>
        name === "ANTIGRAVITY_CONVERSATION_ID" ? hostId : undefined,
    },
    fs
  );

  assert.deepEqual(
    facts.responses?.map((r) => [
      r.stage,
      r.agent,
      r.basis,
      r.observed,
      r.uncachedInput,
    ]),
    [
      ["spec", "host-1", "agy-planner-response", 1, 100],
      ["plan", "host-1", "agy-planner-response", 1, 200],
      ["plan", "subagent-1", "agy-planner-response", 1, 50],
      ["plan", "subagent-2", "agy-planner-response", 1, 60],
      ["plan", "subagent-3", "agy-planner-response", 1, 30],
    ]
  );
  assert.equal(result.unavailable, undefined);
  assert.deepEqual(result.childSessionIds?.toSorted(), [
    child1Id,
    child2Id,
    grandchildId,
  ]);
  assert.deepEqual(result.rows, [
    {
      stage: "spec",
      role: "host",
      model: "gemini-4-argon",
      turns: 1,
      toolCalls: 1,
      toolTurns: 1,
      effort: "medium",
      depth: 0,
      atMs: 1500,
      responseActor: hostId,
      input: 100,
      output: 10,
      cacheRead: 20,
      reasoning: 15,
    },
    {
      stage: "plan",
      role: "host",
      model: "gemini-3.8-flash",
      turns: 1,
      toolCalls: 0,
      toolTurns: 0,
      effort: "high",
      depth: 0,
      atMs: 3500,
      responseActor: hostId,
      input: 200,
      output: 25,
      cacheRead: 40,
      reasoning: 30,
    },
    {
      stage: "plan",
      role: "subagent",
      model: "gemini-3.8-flash",
      turns: 1,
      toolCalls: 1,
      toolTurns: 1,
      effort: "low",
      depth: 1,
      atMs: 2500,
      responseActor: child1Id,
      input: 50,
      output: 5,
      cacheRead: 10,
      reasoning: 8,
      dispatchRole: "unknown",
      parentActor: hostId,
    },
    {
      stage: "plan",
      role: "subagent",
      model: "gemini-3.8-flash",
      turns: 1,
      toolCalls: 0,
      toolTurns: 0,
      effort: null,
      depth: 1,
      atMs: 2800,
      responseActor: child2Id,
      input: 60,
      output: 6,
      reasoning: 4,
      dispatchRole: "unknown",
      parentActor: hostId,
    },
    {
      stage: "plan",
      role: "subagent",
      model: "gemini-3.8-flash",
      turns: 1,
      toolCalls: 0,
      toolTurns: 0,
      effort: "max",
      depth: 2,
      atMs: 3200,
      responseActor: grandchildId,
      input: 30,
      output: 3,
      cacheRead: 5,
      reasoning: 2,
      dispatchRole: "unknown",
      parentActor: child1Id,
    },
  ]);
});

// SECTION: Reads that lose a store, a file or a budget

const root = "/home/.gemini/antigravity";
const hostId = "host-session";

const hostTranscript = path.join(
  root,
  "brain",
  hostId,
  ".system_generated",
  "logs",
  "transcript.jsonl"
);

const child1Id = "child-1";

const child1Transcript = path.join(
  root,
  "brain",
  child1Id,
  ".system_generated",
  "logs",
  "transcript.jsonl"
);

const child1Descriptor = path.join(
  root,
  "brain",
  hostId,
  ".system_generated",
  "subagents",
  `${child1Id}.json`
);

const hostStep = {
  step_index: 1,
  type: "PLANNER_RESPONSE",
  created_at: new Date(1500).toISOString(),
  input_tokens: 150,
  output_tokens: 20,
  tool_calls: [{ name: "invoke_subagent", args: { Model: "pro" } }],
};

const hostGeneric = {
  step_index: 2,
  type: "GENERIC",
  created_at: new Date(1600).toISOString(),
  content: `Created the following subagent:\n{\n  "conversationId": "${child1Id}"\n}`,
};

const hostDb = path.join(root, "conversations", `${hostId}.db`);

const singleStep = {
  step_index: 2,
  type: "PLANNER_RESPONSE",
  created_at: new Date(1500).toISOString(),
  input_tokens: 50,
  output_tokens: 5,
};

const subagentsDir = path.join(
  root,
  "brain",
  hostId,
  ".system_generated",
  "subagents"
);

test("a missing agy database keeps the transcript counters under the fallback model", () => {
  const childStep = {
    step_index: 1,
    type: "PLANNER_RESPONSE",
    created_at: new Date(2500).toISOString(),
    input_tokens: 80,
    output_tokens: 10,
  };

  const fsMissingDb = createAgyFs({
    [hostTranscript]: lines(hostStep, hostGeneric),
    [child1Descriptor]: JSON.stringify({ conversationId: child1Id }),
    [child1Transcript]: lines(childStep),
  });

  const resMissingDb = readStore(
    "agy",
    {
      ...query,
      sessionId: hostId,
      hostModel: "gemini-2.5-flash",
    },
    fsMissingDb
  );

  assert.equal(resMissingDb.unavailable, undefined);
  assert.deepEqual(resMissingDb.rows, [
    {
      stage: "spec",
      role: "host",
      model: "gemini-2.5-flash",
      turns: 1,
      toolCalls: 1,
      toolTurns: 1,
      effort: null,
      depth: 0,
      atMs: 1500,
      modelAssumed: true,
      responseActor: hostId,
      input: 150,
      output: 20,
    },
    {
      stage: "plan",
      role: "subagent",
      model: "pro",
      turns: 1,
      toolCalls: 0,
      toolTurns: 0,
      effort: null,
      depth: 1,
      atMs: 2500,
      modelAssumed: true,
      responseActor: child1Id,
      input: 80,
      output: 10,
      dispatchRole: "unknown",
      parentActor: hostId,
    },
  ]);
});

test("a busy agy database notes an unreadable file and keeps the transcript rows", () => {
  const fsDbError = createAgyFs(
    { [hostTranscript]: lines(hostStep), [hostDb]: Buffer.alloc(10) },
    {},
    {
      [hostDb]: () => {
        throw Object.assign(new Error("busy sentinel"), {
          code: "SQLITE_BUSY",
        });
      },
    }
  );

  const resDbError = readStore(
    "agy",
    { ...query, sessionId: hostId },
    fsDbError
  );

  assert.equal(resDbError.notes?.host?.["unreadable files"], 1);
  assert.equal(resDbError.rows.length, 1);
  assert.equal(resDbError.rows[0]?.model, "unknown");
  assert.ok(!JSON.stringify(resDbError).includes("busy sentinel"));
});

test("an extra trailing agy generation notes one unparsed line and keeps the steps enriched", () => {
  const blob0 = buildGenMetadataBlob({
    input: 50,
    output: 5,
    modelSlug: "gemini-4-argon",
    displayName: "Gemini 4 Argon (Medium)",
    lastStepIndex: 1,
  });

  const blobExtra = buildGenMetadataBlob({
    input: 90,
    output: 9,
    modelSlug: "gemini-4-argon",
    lastStepIndex: 3,
  });

  const fsExtraDb = createAgyFs(
    { [hostTranscript]: lines(singleStep), [hostDb]: Buffer.alloc(10) },
    {},
    { [hostDb]: [blob0, blobExtra] }
  );

  const resExtraDb = readStore(
    "agy",
    { ...query, sessionId: hostId },
    fsExtraDb
  );

  assert.equal(resExtraDb.rows.length, 1);
  assert.equal(resExtraDb.rows[0]?.model, "gemini-4-argon");
  assert.equal(resExtraDb.notes?.host?.["unparsed lines"], 1);
});

test("an agy step whose generation disagrees falls back to the host model", () => {
  const stepA = {
    step_index: 2,
    type: "PLANNER_RESPONSE",
    created_at: new Date(1500).toISOString(),
    input_tokens: 10,
    output_tokens: 2,
  };

  const stepB = {
    step_index: 5,
    type: "PLANNER_RESPONSE",
    created_at: new Date(2500).toISOString(),
    input_tokens: 20,
    output_tokens: 4,
  };

  const blobA = buildGenMetadataBlob({
    input: 10,
    output: 2,
    modelSlug: "gemini-4-argon",
    lastStepIndex: 1,
  });

  const blobBMismatched = buildGenMetadataBlob({
    input: 999,
    output: 4,
    modelSlug: "gemini-4-argon",
    lastStepIndex: 3,
  });

  const fsMismatch = createAgyFs(
    { [hostTranscript]: lines(stepA, stepB), [hostDb]: Buffer.alloc(10) },
    {},
    { [hostDb]: [blobA, blobBMismatched] }
  );

  const resMismatch = readStore(
    "agy",
    {
      ...query,
      sessionId: hostId,
      hostModel: "fallback-model",
    },
    fsMismatch
  );

  assert.equal(resMismatch.rows.length, 2);
  assert.equal(resMismatch.rows[0]?.model, "gemini-4-argon");
  assert.equal(resMismatch.rows[1]?.model, "fallback-model");
  assert.equal(resMismatch.rows[1]?.effort, null);
  assert.equal(resMismatch.notes?.host?.["unparsed lines"], 1);
});

test("agy reads at most 256 live subagents and leaves out stale ones", () => {
  const capFiles = {
    [hostTranscript]: lines(hostStep),
  };

  const capTimes: Record<string, number> = {};

  for (let i = 0; i < 262; i += 1) {
    const cid = `sub-${String(i).padStart(3, "0")}`;
    const desc = path.join(subagentsDir, `${cid}.json`);

    const ctrans = path.join(
      root,
      "brain",
      cid,
      ".system_generated",
      "logs",
      "transcript.jsonl"
    );

    capFiles[desc] = JSON.stringify({ conversationId: cid });
    capFiles[ctrans] = lines({
      step_index: 0,
      type: "PLANNER_RESPONSE",
      created_at: new Date(2000).toISOString(),
      input_tokens: 1,
      output_tokens: 1,
    });
    // First 4 are stale (mtimeMs < startMs)
    capTimes[ctrans] = i < 4 ? 500 : 5000;
  }

  const fsCap = createAgyFs(capFiles, capTimes);

  const resCap = readStore(
    "agy",
    { ...query, sessionId: hostId, startMs: 1000 },
    fsCap
  );

  // Of 262 children, 4 are stale and 256 of the 258 live ones are read, so 2 are left out.
  assert.equal(resCap.notes?.subagent?.["too many candidates"], 2);
});

test("agy reads no transcript or database over the size cap", () => {
  const oversizedFs = createAgyFs({
    [hostTranscript]: lines(hostStep),
  });

  const resOversizedHost = readStore(
    "agy",
    { ...query, sessionId: hostId, budget: { remaining: 256 * 1024 * 1024 } },
    {
      ...oversizedFs,
      stat: (f) =>
        f.endsWith("transcript.jsonl")
          ? { size: MAX_FILE_BYTES + 1, mtimeMs: 1000 }
          : oversizedFs.stat(f),
    }
  );

  assert.equal(resOversizedHost.unavailable, "transcript over size cap");

  const fsOversizedSub = createAgyFs({
    [hostTranscript]: lines(hostStep, hostGeneric),
    [child1Descriptor]: JSON.stringify({ conversationId: child1Id }),
    [child1Transcript]: "x",
  });

  const resOversizedSub = readStore(
    "agy",
    { ...query, sessionId: hostId, budget: { remaining: 256 * 1024 * 1024 } },
    {
      ...fsOversizedSub,
      stat: (f) =>
        f.includes(child1Id) && f.endsWith("transcript.jsonl")
          ? { size: MAX_FILE_BYTES + 1, mtimeMs: 1000 }
          : fsOversizedSub.stat(f),
    }
  );

  assert.equal(resOversizedSub.notes?.subagent?.["subagents over size cap"], 1);

  const dbBlob = buildGenMetadataBlob({ input: 150, output: 20 });

  const fsOversizedDb = createAgyFs(
    {
      [hostTranscript]: lines(singleStep),
    },
    {},
    {
      [path.join(root, "conversations", `${hostId}.db`)]: [dbBlob],
    }
  );

  const resOversizedDb = readStore(
    "agy",
    { ...query, sessionId: hostId, budget: { remaining: 256 * 1024 * 1024 } },
    {
      ...fsOversizedDb,
      stat: (f) =>
        f.endsWith(".db")
          ? { size: MAX_FILE_BYTES + 1, mtimeMs: 1000 }
          : fsOversizedDb.stat(f),
    }
  );

  assert.equal(resOversizedDb.notes?.host?.["unreadable files"], 1);
  assert.equal(resOversizedDb.rows.length, 1);
  assert.equal(resOversizedDb.rows[0]?.model, "unknown");
});

test("agy subagent discovery stops at the read budget", () => {
  const hostTranscriptContent = lines(hostStep, hostGeneric);
  const descContent = JSON.stringify({ conversationId: child1Id });

  const fsDescBudget = createAgyFs({
    [hostTranscript]: hostTranscriptContent,
    [child1Descriptor]: descContent,
  });

  const resDescBudget = readStore(
    "agy",
    {
      ...query,
      sessionId: hostId,
      budget: {
        remaining:
          Buffer.byteLength(hostTranscriptContent) +
          Buffer.byteLength(descContent) -
          1,
      },
    },
    fsDescBudget
  );

  assert.equal(resDescBudget.notes?.subagent?.["read budget reached"], 1);
});

test("a large agy subagent descriptor spends at most 64 KiB and its file name still finds the child", () => {
  const transcript = lines(singleStep);

  const result = readStore(
    "agy",
    {
      ...query,
      sessionId: hostId,
      budget: { remaining: 64 * 1024 + 2 * Buffer.byteLength(transcript) },
    },
    createAgyFs({
      [hostTranscript]: transcript,
      [child1Descriptor]: JSON.stringify({
        conversationId: child1Id,
        pad: "x".repeat(70_000),
      }),
      [child1Transcript]: transcript,
    })
  );

  assert.deepEqual(
    result.rows.map((row) => row.role),
    ["host", "subagent"]
  );
});

test("ANTIGRAVITY_APP_DATA_DIR moves the agy store root", () => {
  const customRoot = "/custom/data";

  const customTranscript = path.join(
    customRoot,
    "brain",
    hostId,
    ".system_generated",
    "logs",
    "transcript.jsonl"
  );

  const fsCustom = createAgyFs({
    [customTranscript]: lines(singleStep),
  });

  const resCustom = readStore(
    "agy",
    {
      ...query,
      sessionId: hostId,
      env: (n) => (n === "ANTIGRAVITY_APP_DATA_DIR" ? customRoot : undefined),
    },
    fsCustom
  );

  assert.equal(resCustom.rows.length, 1);
  assert.equal(resCustom.unavailable, undefined);
});

test("an agy subagent descriptor cannot name a path outside the store", () => {
  const invalidDesc = path.join(subagentsDir, "invalid.json");

  const escaped = path.join(
    root,
    "escaped",
    ".system_generated",
    "logs",
    "transcript.jsonl"
  );

  const fsInvalid = createAgyFs({
    [hostTranscript]: lines(hostStep),
    [invalidDesc]: JSON.stringify({ conversationId: "../escaped" }),
    [escaped]: lines(singleStep),
  });

  const resInvalid = readStore(
    "agy",
    { ...query, sessionId: hostId },
    fsInvalid
  );

  assert.deepEqual(
    resInvalid.rows.map((row) => row.role),
    ["host"]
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

  const result = readStore(
    "agy",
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
      readDb: agyDb(() => blobs),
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

test("agy bounds planner response counts when repeated step indexes or malformed metadata occur", () => {
  const host =
    "/home/.gemini/antigravity/brain/host/.system_generated/logs/transcript.jsonl";

  const step = {
    step_index: 2,
    type: "PLANNER_RESPONSE",
    created_at: new Date(1500).toISOString(),
    input_tokens: 8,
    output_tokens: 1,
    tool_calls: [{ name: "read_file" }, { name: "edit_file" }],
  };

  const fs = usageFs({
    [host]: lines(step, step, {
      ...step,
      step_index: 3,
      created_at: undefined,
    }),
  });

  assert.deepEqual(
    readStore("agy", query, fs).rows.map((row) => [row.turns, row.toolCalls]),
    [
      [1, 2],
      [undefined, undefined],
    ]
  );

  const facts = readHostUsage(
    "agy",
    {
      ...query,
      env: (name) =>
        name === "ANTIGRAVITY_CONVERSATION_ID" ? "host" : undefined,
    },
    fs
  );

  assert.deepEqual(facts.responses, [
    {
      stage: "spec",
      role: "host",
      agent: "host-1",
      basis: "agy-planner-response",
      coverage: "partial",
      observed: 1,
      uncachedInput: 8,
      models: {
        "unknown#": {
          input: 8,
          output: 1,
          bands: { le100k: { input: 8, output: 1 } },
        },
      },
    },
  ]);
  assert.equal(facts.rows[0]?.input, 16);
});

test("agy extracts unified turns, USER_EXPLICIT user turns by stage, and PLANNER_RESPONSE tool calls", () => {
  const host =
    "/home/.gemini/antigravity/brain/host/.system_generated/logs/transcript.jsonl";

  const child =
    "/home/.gemini/antigravity/brain/child/.system_generated/logs/transcript.jsonl";

  const desc =
    "/home/.gemini/antigravity/brain/host/.system_generated/subagents/child.json";

  const res = readStore(
    "agy",
    {
      ...query,
      stages: [
        { stage: "spec", atMs: 0 },
        { stage: "plan", atMs: 2000 },
      ],
    },
    usageFs({
      [host]: lines(
        {
          step_index: 1,
          type: "USER_INPUT",
          source: "USER_EXPLICIT",
          created_at: new Date(1000).toISOString(),
          content: "secret prompt",
        },
        {
          step_index: 2,
          type: "USER_INPUT",
          source: "SYSTEM",
          created_at: new Date(1200).toISOString(),
        },
        {
          step_index: 3,
          type: "PLANNER_RESPONSE",
          created_at: new Date(1500).toISOString(),
          input_tokens: 10,
          output_tokens: 2,
          tool_calls: [{ name: "read_file" }, { name: "grep" }],
        },
        {
          step_index: 4,
          type: "USER_INPUT",
          source: "USER_EXPLICIT",
          created_at: new Date(2500).toISOString(),
        },
        {
          step_index: 5,
          type: "PLANNER_RESPONSE",
          created_at: new Date(3000).toISOString(),
          input_tokens: 20,
          output_tokens: 4,
        }
      ),
      [desc]: JSON.stringify({ conversationId: "child" }),
      [child]: lines(
        {
          step_index: 1,
          type: "USER_INPUT",
          source: "USER_EXPLICIT",
          created_at: new Date(2600).toISOString(),
        },
        {
          step_index: 2,
          type: "PLANNER_RESPONSE",
          created_at: new Date(2700).toISOString(),
          input_tokens: 5,
          output_tokens: 1,
          tool_calls: [{ name: "read_file" }],
        }
      ),
    })
  );

  assert.equal(res.userTurns, 2);
  assert.deepEqual(res.userTurnsByStage, { spec: 1, plan: 1 });
  assert.deepEqual(
    res.rows.map((r) => [r.role, r.turns, r.toolCalls, r.toolTurns]),
    [
      ["host", 1, 2, 1],
      ["host", 1, 0, 0],
      ["subagent", 1, 1, 1],
    ]
  );
  assert.ok(!JSON.stringify(res).includes("secret prompt"));
});

const launchRoot = path.join("/home", ".gemini", "antigravity");

const launchQuery = {
  ...query,
  sessionId: "host",
  launches: {
    sessionName: "design",
    launches: [
      {
        role: "explorer" as const,
        file: launchDigest(".state/briefs/explorer-1.md"),
      },
    ],
  },
};

const launchStep = (
  stepIndex: number,
  type: string,
  extra: Record<string, string | number>
) => ({ step_index: stepIndex, type, ...extra });

// A child conversation whose transcript holds the given steps; the host names it in a generic step.
const launchChildFs = (childSteps: unknown[]) =>
  createAgyFs({
    [path.join(
      launchRoot,
      "brain",
      "host",
      ".system_generated",
      "logs",
      "transcript.jsonl"
    )]: lines(
      launchStep(2, "GENERIC", {
        created_at: new Date(1600).toISOString(),
        content:
          'Created the following subagent:\n{\n  "conversationId": "child-1"\n}',
      })
    ),
    [path.join(
      launchRoot,
      "brain",
      "host",
      ".system_generated",
      "subagents",
      "child-1.json"
    )]: JSON.stringify({ conversationId: "child-1" }),
    [path.join(
      launchRoot,
      "brain",
      "child-1",
      ".system_generated",
      "logs",
      "transcript.jsonl"
    )]: lines(...childSteps),
  });

const childPlannerStep = launchStep(1, "PLANNER_RESPONSE", {
  created_at: new Date(2500).toISOString(),
  input_tokens: 80,
  output_tokens: 10,
});

test("dispatch role: a subagent takes the launch role named in its step 0 system message", () => {
  const res = readStore(
    "agy",
    launchQuery,
    launchChildFs([
      launchStep(0, "SYSTEM_MESSAGE", {
        content: "Brief: design/.state/briefs/explorer-1.md",
      }),
      childPlannerStep,
    ])
  );

  assert.deepEqual(
    res.rows.map((r) => [r.role, r.dispatchRole]),
    [["subagent", "explorer"]]
  );
});

test("dispatch role: a launch named only at a later step gives unknown", () => {
  const res = readStore(
    "agy",
    launchQuery,
    launchChildFs([
      childPlannerStep,
      launchStep(2, "SYSTEM_MESSAGE", {
        content: "Brief: design/.state/briefs/explorer-1.md",
      }),
    ])
  );

  assert.deepEqual(
    res.rows.map((r) => [r.role, r.dispatchRole]),
    [["subagent", "unknown"]]
  );
});

test("thinking tokens are part of output for host and subagent rows", () => {
  const root = path.join("/home", ".gemini", "antigravity");

  const logs = (id: string) =>
    path.join(
      root,
      "brain",
      id,
      ".system_generated",
      "logs",
      "transcript.jsonl"
    );

  const step = {
    step_index: 1,
    type: "PLANNER_RESPONSE",
    created_at: new Date(1500).toISOString(),
    input_tokens: 0,
    output_tokens: 310,
  };

  const blob = buildGenMetadataBlob({
    input: 0,
    output: 310,
    reasoning: 160,
    modelSlug: "gemini-helium",
    displayName: "Gemini Helium (High)",
    lastStepIndex: 0,
  });

  const db = (id: string) => path.join(root, "conversations", `${id}.db`);

  const result = readStore(
    "agy",
    { ...query, sessionId: "host", startMs: 1000, endMs: 10_000 },
    createAgyFs(
      {
        [logs("host")]: lines(step, {
          step_index: 2,
          type: "GENERIC",
          created_at: new Date(1600).toISOString(),
          content:
            'Created the following subagent:\n{\n  "conversationId": "child-1"\n}',
        }),
        [db("host")]: Buffer.alloc(10),
        [logs("child-1")]: lines(step),
        [db("child-1")]: Buffer.alloc(10),
      },
      {},
      { [db("host")]: [blob], [db("child-1")]: [blob] }
    )
  );

  assert.deepEqual(
    result.rows.map((r) => r.role),
    ["host", "subagent"]
  );

  for (const r of result.rows) {
    assert.equal(r.reasoning, 160);
    assert.equal(billedTokens(r, "agy"), 310);
  }
});

test("agy ignores consecutive tokenless gen_metadata rows and still flags tokenless-only DB with steps", () => {
  const tokenless = decodeAgyGenMetadata(new Uint8Array(0));
  assert.equal(tokenless.input, undefined);

  const emptyBlob = new Uint8Array(0);
  const blob0 = genBlob(0, 10, 1, "gemini-4-argon", "High", 1);
  const blob1 = genBlob(2, 20, 2, "gemini-3.8-flash", "Low", 2);

  const fsWithTokenless = createAgyFs(
    {
      [hostTranscript]: lines(resyncStep(1, 10, 1), resyncStep(3, 20, 2)),
      [hostDb]: Buffer.alloc(10),
    },
    {},
    {
      [hostDb]: [emptyBlob, emptyBlob, emptyBlob, emptyBlob, blob0, blob1],
    }
  );

  const aligned = readStore(
    "agy",
    { ...query, sessionId: hostId, startMs: 0, endMs: 10_000 },
    fsWithTokenless
  );

  assert.equal(aligned.notes?.host?.["unparsed lines"], undefined);
  assert.deepEqual(
    aligned.rows.map((r) => [r.model, r.effort, r.reasoning]),
    [
      ["gemini-4-argon", "high", 1],
      ["gemini-3.8-flash", "low", 2],
    ]
  );

  const fsTokenlessOnly = createAgyFs(
    {
      [hostTranscript]: lines(resyncStep(1, 10, 1)),
      [hostDb]: Buffer.alloc(10),
    },
    {},
    { [hostDb]: [emptyBlob, emptyBlob] }
  );

  const unmatched = readStore(
    "agy",
    { ...query, sessionId: hostId, startMs: 0, endMs: 10_000 },
    fsTokenlessOnly
  );

  assert.equal(unmatched.notes?.host?.["unparsed lines"], 1);
});

test("agy anchors GENERIC subagent discovery to payload start with optional timestamp headers", () => {
  const realChildId = "real-child";

  const realChildTranscript = path.join(
    root,
    "brain",
    realChildId,
    ".system_generated",
    "logs",
    "transcript.jsonl"
  );

  const fs = createAgyFs({
    [hostTranscript]: lines(
      {
        step_index: 1,
        type: "GENERIC",
        created_at: new Date(1500).toISOString(),
        content:
          'Showing lines 1-3 of 3\n1: Created the following subagent:\n2: {\n3:   "conversationId": "fake-child"\n4: }',
      },
      {
        step_index: 2,
        type: "GENERIC",
        created_at: new Date(1600).toISOString(),
        content: `Created At: 2026-12-26T00:00:00Z\nCompleted At: 2026-12-26T00:00:01Z\nCreated the following subagent:\n{\n  "conversationId": "${realChildId}"\n}`,
      }
    ),
    [realChildTranscript]: lines({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      created_at: new Date(2000).toISOString(),
      input_tokens: 12,
      output_tokens: 3,
    }),
  });

  const res = readStore(
    "agy",
    { ...query, sessionId: hostId, startMs: 0, endMs: 10_000 },
    fs
  );

  assert.equal(res.notes?.subagent?.["unreadable files"], undefined);
  assert.deepEqual(res.childSessionIds, [realChildId]);
  assert.deepEqual(
    res.rows.map((r) => [r.responseActor, r.parentActor]),
    [[realChildId, hostId]]
  );
});

test("agy uses normalized PLANNER_RESPONSE.model when gen_metadata is absent while preferring matched gen_metadata", () => {
  const stepWithModel = {
    step_index: 1,
    type: "PLANNER_RESPONSE",
    created_at: new Date(1500).toISOString(),
    model: "gemini-4-neon-high",
    input_tokens: 10,
    output_tokens: 2,
  };

  const stepWithoutModel = {
    step_index: 3,
    type: "PLANNER_RESPONSE",
    created_at: new Date(2500).toISOString(),
    input_tokens: 20,
    output_tokens: 4,
  };

  const fsNoDb = createAgyFs({
    [hostTranscript]: lines(stepWithModel, stepWithoutModel),
  });

  const noDbRes = readStore(
    "agy",
    {
      ...query,
      sessionId: hostId,
      startMs: 0,
      endMs: 10_000,
      hostModel: "fallback-host",
    },
    fsNoDb
  );

  assert.deepEqual(
    noDbRes.rows.map((r) => [r.model, r.effort, r.modelAssumed]),
    [
      ["gemini-4-neon", "high", undefined],
      ["fallback-host", null, true],
    ]
  );

  const dbBlob = genBlob(0, 10, 2, "gemini-4-argon", "Low", 5);

  const fsWithDb = createAgyFs(
    {
      [hostTranscript]: lines(stepWithModel),
      [hostDb]: Buffer.alloc(10),
    },
    {},
    { [hostDb]: [dbBlob] }
  );

  const withDbRes = readStore(
    "agy",
    { ...query, sessionId: hostId, startMs: 0, endMs: 10_000 },
    fsWithDb
  );

  assert.deepEqual(
    withDbRes.rows.map((r) => [r.model, r.effort, r.reasoning, r.modelAssumed]),
    [["gemini-4-argon", "low", 5, undefined]]
  );
});
