import assert from "node:assert/strict";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { TestContext } from "node:test";

import {
  opencodeDbPath,
  readOpencodeMessages,
} from "../../../../skills/dispatch/scripts/lib/usage/opencode-db.ts";
import { seedOpencodeDb } from "../../../helpers/usage-db.ts";
import type { MessageSeed } from "../../../helpers/usage-db.ts";

const openDatabase = (t: TestContext) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => {
    db.close();
  });

  return db;
};

const assistant = (tokens: unknown, model?: unknown) => ({
  ...(!(model === undefined) && { model }),
  ...(!(tokens === undefined) && { tokens }),
});

const execSql = (db: DatabaseSync, statements: string[]) => {
  for (const statement of statements) {
    db.exec(statement);
  }
};

const threeAssistantMessages: MessageSeed[] = [
  {
    id: "a1",
    sessionId: "root",
    createdMs: 1000,
    data: assistant({ input: 10, output: 2 }),
  },
  {
    id: "a2",
    sessionId: "root",
    createdMs: 2000,
    data: assistant({ input: 20, output: 4 }),
  },
  {
    id: "a3",
    sessionId: "root",
    createdMs: 3000,
    data: assistant({ input: 30, output: 6 }),
  },
];

const expectedCallsWithoutToolCounts = [
  {
    role: "host",
    depth: 0,
    responseActor: "root",
    atMs: 1000,
    model: "",
    effort: null,
    input: 10,
    output: 2,
    turns: 1,
  },
  {
    role: "host",
    depth: 0,
    responseActor: "root",
    atMs: 2000,
    model: "",
    effort: null,
    input: 20,
    output: 4,
    turns: 1,
  },
  {
    role: "host",
    depth: 0,
    responseActor: "root",
    atMs: 3000,
    model: "",
    effort: null,
    input: 30,
    output: 6,
    turns: 1,
  },
];

test("readOpencodeMessages returns root and nested descendant messages with model effort and counters", (t) => {
  const db = openDatabase(t);
  seedOpencodeDb(
    db,
    [
      { id: "root" },
      { id: "child", parentId: "root" },
      { id: "grandchild", parentId: "child" },
    ],
    [
      {
        sessionId: "root",
        createdMs: 1000,
        data: assistant(
          { input: 10, output: 4, reasoning: 2, cache: { read: 3, write: 1 } },
          {
            providerID: "opencode-go",
            id: "deepseek-v4.1-flash",
            variant: "max",
          }
        ),
      },
      {
        sessionId: "child",
        createdMs: 2000,
        data: assistant(
          { input: 20, output: 5 },
          { providerID: "opencode-go", id: "muse-spark", variant: "high" }
        ),
      },
      {
        sessionId: "grandchild",
        createdMs: 3000,
        data: assistant(
          { input: 30, output: 6 },
          { providerID: "opencode-go", id: "muse-spark" }
        ),
      },
    ]
  );

  assert.deepEqual(
    readOpencodeMessages(db, "root", { fromMs: 0, toMs: 5000 }),
    {
      calls: [
        {
          role: "host",
          depth: 0,
          responseActor: "root",
          atMs: 1000,
          model: "opencode-go/deepseek-v4.1-flash",
          effort: "max",
          input: 10,
          output: 4,
          reasoning: 2,
          cacheRead: 3,
          cacheWrite: 1,
          turns: 1,
        },
        {
          role: "subagent",
          depth: 1,
          responseActor: "child",
          atMs: 2000,
          model: "opencode-go/muse-spark",
          effort: "high",
          input: 20,
          output: 5,
          turns: 1,
        },
        {
          role: "subagent",
          depth: 2,
          responseActor: "grandchild",
          atMs: 3000,
          model: "opencode-go/muse-spark",
          effort: null,
          input: 30,
          output: 6,
          turns: 1,
        },
      ],
      userMessages: [],
      agents: [
        { id: "child", launchPrompt: undefined },
        { id: "grandchild", launchPrompt: undefined },
      ],
      notes: {},
    }
  );
});

test("readOpencodeMessages filters to the window and notes the rows without valid counters", (t) => {
  const db = openDatabase(t);

  const model = {
    providerID: "opencode-go",
    id: "deepseek-v4.1-flash",
    variant: "max",
  };

  seedOpencodeDb(
    db,
    [{ id: "root" }],
    [
      {
        sessionId: "root",
        createdMs: 500,
        data: assistant({ input: 1, output: 1 }, model),
      },
      {
        sessionId: "root",
        createdMs: 1500,
        data: assistant({ input: 5, output: 1 }, model),
      },
      {
        sessionId: "root",
        createdMs: 2000,
        type: "user",
        data: assistant({ input: 99, output: 99 }, model),
      },
      {
        sessionId: "root",
        createdMs: 2000,
        data: assistant(undefined, model),
      },
      {
        sessionId: "root",
        createdMs: 2500,
        data: assistant({ input: -1, output: 2 }, model),
      },
      {
        sessionId: "root",
        createdMs: 3000,
        data: assistant({ input: 7, output: 2, reasoning: "none" }, model),
      },
      {
        sessionId: "root",
        createdMs: 3500,
        data: assistant({ input: 2, output: 2 }, model),
      },
      {
        sessionId: "root",
        createdMs: 2800,
        data: assistant(null, model),
      },
    ]
  );

  assert.deepEqual(
    readOpencodeMessages(db, "root", { fromMs: 1000, toMs: 3000 }),
    {
      calls: [
        {
          role: "host",
          depth: 0,
          responseActor: "root",
          atMs: 1500,
          model: "opencode-go/deepseek-v4.1-flash",
          effort: "max",
          input: 5,
          output: 1,
          turns: 1,
        },
      ],
      limited: true,
      userMessages: [2000],
      agents: [],
      notes: { host: { "unparsed lines": 3, "unrecorded steps": 1 } },
    }
  );
});

test("readOpencodeMessages returns a compaction record with tokens as a call of another context and passes over one without tokens", (t) => {
  const db = openDatabase(t);
  const model = { providerID: "opencode-go", id: "deepseek-v4.1-flash" };

  seedOpencodeDb(
    db,
    [{ id: "root" }],
    [
      {
        id: "a1",
        sessionId: "root",
        createdMs: 1000,
        data: assistant({ input: 10, output: 2 }, model),
      },
      {
        id: "c1",
        sessionId: "root",
        createdMs: 2000,
        type: "compaction",
        data: assistant({ input: 40, output: 8, cache: { read: 5 } }, model),
      },
      {
        id: "c2",
        sessionId: "root",
        createdMs: 3000,
        type: "compaction",
        data: assistant(undefined, model),
      },
    ]
  );

  const read = readOpencodeMessages(db, "root", { fromMs: 0, toMs: 5000 });

  assert.deepEqual(read.calls, [
    {
      role: "host",
      depth: 0,
      responseActor: "root",
      atMs: 1000,
      model: "opencode-go/deepseek-v4.1-flash",
      effort: null,
      input: 10,
      output: 2,
      turns: 1,
    },
    {
      role: "host",
      depth: 0,
      responseActor: "root",
      atMs: 2000,
      model: "opencode-go/deepseek-v4.1-flash",
      effort: null,
      input: 40,
      output: 8,
      cacheRead: 5,
      skip: "other-context",
    },
  ]);
  assert.deepEqual(read.notes, {});
});

test("readOpencodeMessages returns descendant messages when the root has none", (t) => {
  const db = openDatabase(t);
  seedOpencodeDb(
    db,
    [{ id: "root" }, { id: "child", parentId: "root" }],
    [
      {
        sessionId: "root",
        createdMs: 1000,
        type: "model-switched",
        data: { model: { providerID: "opencode-go", id: "other" } },
      },
      {
        sessionId: "child",
        createdMs: 2000,
        data: assistant(
          { input: 8, output: 3 },
          { providerID: "opencode-go", id: "child-model" }
        ),
      },
      {
        sessionId: "child",
        createdMs: 3000,
        data: assistant({ input: 9, output: 2 }, { providerID: "opencode-go" }),
      },
    ]
  );

  assert.deepEqual(
    readOpencodeMessages(db, "root", { fromMs: 0, toMs: 5000 }).calls,
    [
      {
        role: "subagent",
        depth: 1,
        responseActor: "child",
        atMs: 2000,
        model: "opencode-go/child-model",
        effort: null,
        input: 8,
        output: 3,
        turns: 1,
      },
      {
        role: "subagent",
        depth: 1,
        responseActor: "child",
        atMs: 3000,
        model: "",
        effort: null,
        input: 9,
        output: 2,
        turns: 1,
      },
    ]
  );
});

test("readOpencodeMessages caps descendant sessions with one session cap across breadth and depth", (t) => {
  const breadthDb = openDatabase(t);
  seedOpencodeDb(
    breadthDb,
    [
      { id: "root" },
      { id: "a", parentId: "root" },
      { id: "b", parentId: "root" },
      { id: "c", parentId: "root" },
      { id: "a1", parentId: "a" },
    ],
    [
      {
        sessionId: "root",
        createdMs: 1000,
        data: assistant({ input: 1, output: 1 }),
      },
      {
        sessionId: "a",
        createdMs: 2000,
        data: assistant({ input: 2, output: 1 }),
      },
      {
        sessionId: "b",
        createdMs: 3000,
        data: assistant({ input: 3, output: 1 }),
      },
      {
        sessionId: "c",
        createdMs: 4000,
        data: assistant({ input: 4, output: 1 }),
      },
      {
        sessionId: "a1",
        createdMs: 5000,
        data: assistant({ input: 5, output: 1 }),
      },
    ]
  );

  const breadth = readOpencodeMessages(breadthDb, "root", {
    fromMs: 0,
    toMs: 10_000,
    maxSessions: 2,
  });

  assert.deepEqual(breadth.notes, { subagent: { "too many candidates": 1 } });
  assert.deepEqual(
    breadth.calls.map((call) => [call.responseActor, call.depth, call.input]),
    [
      ["root", 0, 1],
      ["a", 1, 2],
      ["b", 1, 3],
    ]
  );

  const chainDb = openDatabase(t);
  seedOpencodeDb(
    chainDb,
    [
      { id: "root" },
      { id: "a", parentId: "root" },
      { id: "b", parentId: "a" },
      { id: "c", parentId: "b" },
    ],
    [
      {
        sessionId: "root",
        createdMs: 1000,
        data: assistant({ input: 1, output: 1 }),
      },
      {
        sessionId: "a",
        createdMs: 2000,
        data: assistant({ input: 2, output: 1 }),
      },
      {
        sessionId: "b",
        createdMs: 3000,
        data: assistant({ input: 3, output: 1 }),
      },
      {
        sessionId: "c",
        createdMs: 4000,
        data: assistant({ input: 4, output: 1 }),
      },
    ]
  );

  const chain = readOpencodeMessages(chainDb, "root", {
    fromMs: 0,
    toMs: 10_000,
    maxSessions: 2,
  });

  assert.deepEqual(chain.notes, { subagent: { "too many candidates": 1 } });
  assert.deepEqual(
    chain.calls.map((call) => [call.depth, call.input]),
    [
      [0, 1],
      [1, 2],
      [2, 3],
    ]
  );
});

test("readOpencodeMessages caps message rows and reports row truncation", (t) => {
  const db = openDatabase(t);
  seedOpencodeDb(
    db,
    [{ id: "root" }],
    [1000, 2000, 3000, 4000].map((createdMs, index) => ({
      sessionId: "root",
      createdMs,
      data: assistant({ input: index + 1, output: 1 }),
    }))
  );

  const read = readOpencodeMessages(db, "root", {
    fromMs: 0,
    toMs: 10_000,
    maxRows: 2,
  });

  assert.deepEqual(
    read.calls.map((call) => call.atMs),
    [1000, 2000]
  );
  assert.deepEqual(read.notes, { host: { "read budget reached": 1 } });

  assert.deepEqual(
    readOpencodeMessages(db, "root", {
      fromMs: 0,
      toMs: 10_000,
      maxRows: 0,
    }),
    {
      calls: [],
      limited: true,
      userMessages: [],
      agents: [],
      notes: { host: { "read budget reached": 1 } },
    }
  );
});

test("readOpencodeMessages resolves its database under XDG_DATA_HOME or the home data directory", () => {
  assert.equal(
    opencodeDbPath("/home/me", (name) =>
      name === "XDG_DATA_HOME" ? "/data/opencode" : undefined
    ),
    path.join("/data/opencode", "opencode", "opencode.db")
  );
  assert.equal(
    opencodeDbPath("/home/me", () => {}),
    path.join("/home/me", ".local", "share", "opencode", "opencode.db")
  );
  assert.equal(
    opencodeDbPath("/home/me", (name) =>
      name === "XDG_DATA_HOME" ? "" : undefined
    ),
    path.join("/home/me", ".local", "share", "opencode", "opencode.db")
  );
});

test("readOpencodeMessages reads the times of the root's user messages independently of assistant row truncation", (t) => {
  const db = openDatabase(t);
  seedOpencodeDb(
    db,
    [{ id: "root" }, { id: "child", parentId: "root" }],
    [
      {
        sessionId: "root",
        createdMs: 1000,
        type: "user",
        data: { text: "u1" },
      },
      {
        sessionId: "root",
        createdMs: 1500,
        type: "assistant",
        data: assistant({ input: 5, output: 1 }),
      },
      {
        sessionId: "root",
        createdMs: 2000,
        type: "user",
        data: { text: "u2" },
      },
      {
        sessionId: "child",
        createdMs: 2200,
        type: "user",
        data: { text: "child-user" },
      },
      {
        sessionId: "root",
        createdMs: 3000,
        type: "user",
        data: { text: "u3" },
      },
    ]
  );

  const cappedUsers = readOpencodeMessages(db, "root", {
    fromMs: 0,
    toMs: 5000,
    maxRows: 2,
  });

  assert.deepEqual(cappedUsers.notes, {});
  assert.equal(cappedUsers.userMessages, undefined);
  assert.equal(cappedUsers.calls.length, 1);

  const uncapped = readOpencodeMessages(db, "root", {
    fromMs: 0,
    toMs: 5000,
    maxRows: 3,
  });

  assert.deepEqual(uncapped.notes, {});
  assert.deepEqual(uncapped.userMessages, [1000, 2000, 3000]);
});

test("readOpencodeMessages names each child session that made a call, with its own first user text", (t) => {
  const db = openDatabase(t);
  seedOpencodeDb(
    db,
    [
      { id: "root" },
      { id: "child", parentId: "root" },
      { id: "silent", parentId: "root" },
    ],
    [
      {
        sessionId: "root",
        createdMs: 1000,
        type: "user",
        data: { text: "root-first" },
      },
      {
        sessionId: "root",
        createdMs: 2000,
        type: "user",
        data: { text: "root-second" },
      },
      {
        sessionId: "child",
        createdMs: 1500,
        type: "user",
        data: { text: "child-first" },
      },
      {
        sessionId: "child",
        createdMs: 1800,
        type: "user",
        data: { text: "child-second" },
      },
      {
        sessionId: "child",
        createdMs: 1900,
        data: assistant({ input: 1, output: 1 }),
      },
      {
        sessionId: "silent",
        createdMs: 1200,
        data: assistant({ input: 1, output: 1 }),
      },
    ]
  );

  const read = readOpencodeMessages(db, "root", {
    fromMs: 0,
    toMs: 5000,
  });

  assert.deepEqual(read.agents, [
    { id: "silent", launchPrompt: undefined },
    { id: "child", launchPrompt: "child-first" },
  ]);
});

test("readOpencodeMessages keeps the first 16384 bytes of a user text", (t) => {
  const db = openDatabase(t);
  const longText = `${"x".repeat(16_380)}design/.state/briefs/explorer-1.md`;
  seedOpencodeDb(
    db,
    [{ id: "root" }, { id: "child", parentId: "root" }],
    [
      {
        sessionId: "child",
        createdMs: 1000,
        type: "user",
        data: { text: longText },
      },
      {
        sessionId: "child",
        createdMs: 2000,
        data: assistant({ input: 1, output: 1 }),
      },
    ]
  );

  const [child] =
    readOpencodeMessages(db, "root", {
      fromMs: 0,
      toMs: 5000,
    }).agents ?? [];

  const kept = child?.launchPrompt ?? "";

  assert.equal(Buffer.byteLength(kept), 16_384);
  assert.equal(kept.includes("explorer-1.md"), false);
});

test("readOpencodeMessages reads the messages and no user texts when a user text is unreadable", (t) => {
  const db = openDatabase(t);
  seedOpencodeDb(
    db,
    [{ id: "root" }, { id: "child", parentId: "root" }],
    [
      ...threeAssistantMessages,
      {
        sessionId: "child",
        createdMs: 4000,
        data: assistant({ input: 1, output: 1 }),
      },
    ]
  );
  execSql(db, [
    "INSERT INTO session_message VALUES ('u1', 'child', 'user', 900, 'not json')",
  ]);

  const read = readOpencodeMessages(db, "root", {
    fromMs: 0,
    toMs: 5000,
  });

  assert.equal(read.calls.length, 4);
  assert.deepEqual(read.agents, [{ id: "child", launchPrompt: undefined }]);
});

const PART = "CREATE TABLE part (id TEXT, message_id TEXT, data TEXT)";

const SESSION_PART =
  "CREATE TABLE session_part (id TEXT, message_id TEXT, type TEXT)";

const partRow = (id: string, messageId: string, type = "tool") =>
  `INSERT INTO part VALUES ('${id}', '${messageId}', '{"type":"${type}"}')`;

const sessionPartRow = (id: string, messageId: string, type = "tool") =>
  `INSERT INTO session_part VALUES ('${id}', '${messageId}', '${type}')`;

const callsWithParts = (t: TestContext, statements: string[]) => {
  const db = openDatabase(t);
  seedOpencodeDb(db, [{ id: "root" }], threeAssistantMessages);
  execSql(db, statements);

  return readOpencodeMessages(db, "root", { fromMs: 0, toMs: 5000 }).calls;
};

test("readOpencodeMessages takes each message's greatest tool part count over the parts tables that exist", (t) => {
  const cases = [
    {
      label: "only part",
      statements: [
        PART,
        partRow("p1", "a1"),
        partRow("p2", "a1"),
        partRow("p3", "a1", "text"),
        partRow("p4", "a2"),
      ],
      toolCalls: [2, 1, 0],
    },
    {
      label: "only session_part",
      statements: [
        SESSION_PART,
        sessionPartRow("s1", "a1"),
        sessionPartRow("s2", "a2"),
        sessionPartRow("s3", "a2"),
        sessionPartRow("s4", "a2", "text"),
      ],
      toolCalls: [1, 2, 0],
    },
    {
      label: "both, never summed",
      statements: [
        PART,
        partRow("p1", "a1"),
        partRow("p2", "a1"),
        partRow("p3", "a2"),
        SESSION_PART,
        sessionPartRow("s1", "a1"),
        sessionPartRow("s2", "a2"),
        sessionPartRow("s3", "a2"),
        sessionPartRow("s4", "a3"),
      ],
      toolCalls: [2, 2, 1],
    },
    {
      label: "both without a tool part",
      statements: [
        PART,
        partRow("p1", "a1", "text"),
        SESSION_PART,
        sessionPartRow("s1", "a2", "text"),
      ],
      toolCalls: [0, 0, 0],
    },
  ];

  for (const { label, statements, toolCalls } of cases) {
    assert.deepEqual(
      callsWithParts(t, statements).map((call) => call.toolCalls),
      toolCalls,
      label
    );
  }
});

test("readOpencodeMessages omits tool counts from every message without a parts table or beside an unusable one", (t) => {
  const badPart = "CREATE TABLE part (id TEXT, data TEXT)";
  const badSessionPart = "CREATE TABLE session_part (id TEXT, message_id TEXT)";

  const cases = [
    { label: "no parts table", statements: [] },
    { label: "part has an unexpected shape", statements: [badPart] },
    {
      label: "session_part has an unexpected shape",
      statements: [badSessionPart],
    },
    {
      label: "a part row cannot be parsed",
      statements: [PART, "INSERT INTO part VALUES ('p1', 'a1', 'not json')"],
    },
    {
      label: "an unusable part beside a readable session_part",
      statements: [badPart, SESSION_PART, sessionPartRow("s1", "a2")],
    },
    {
      label: "an unusable session_part beside a readable part",
      statements: [PART, partRow("p1", "a1"), badSessionPart],
    },
  ];

  for (const { label, statements } of cases) {
    assert.deepEqual(
      callsWithParts(t, statements),
      expectedCallsWithoutToolCounts,
      label
    );
  }
});
