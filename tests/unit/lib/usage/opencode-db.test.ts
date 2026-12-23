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

// The messages of threeAssistantMessages with no toolCalls key; token counters are still read.
const expectedMessagesWithoutToolCounts = [
  {
    depth: 0,
    sessionId: "root",
    createdMs: 1000,
    model: null,
    effort: null,
    input: 10,
    output: 2,
  },
  {
    depth: 0,
    sessionId: "root",
    createdMs: 2000,
    model: null,
    effort: null,
    input: 20,
    output: 4,
  },
  {
    depth: 0,
    sessionId: "root",
    createdMs: 3000,
    model: null,
    effort: null,
    input: 30,
    output: 6,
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
      messages: [
        {
          depth: 0,
          sessionId: "root",
          createdMs: 1000,
          model: "opencode-go/deepseek-v4.1-flash",
          effort: "max",
          input: 10,
          output: 4,
          reasoning: 2,
          cacheRead: 3,
          cacheWrite: 1,
        },
        {
          depth: 1,
          sessionId: "child",
          createdMs: 2000,
          model: "opencode-go/muse-spark",
          effort: "high",
          input: 20,
          output: 5,
        },
        {
          depth: 2,
          sessionId: "grandchild",
          createdMs: 3000,
          model: "opencode-go/muse-spark",
          effort: null,
          input: 30,
          output: 6,
        },
      ],
      skipped: 0,
      truncated: null,
      userMessageTimes: [],
      userTexts: new Map(),
    }
  );
});

test("readOpencodeMessages filters to the window and counts rows without valid counters as skipped", (t) => {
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
      messages: [
        {
          depth: 0,
          sessionId: "root",
          createdMs: 1500,
          model: "opencode-go/deepseek-v4.1-flash",
          effort: "max",
          input: 5,
          output: 1,
        },
      ],
      skipped: 3,
      unrecorded: 1,
      truncated: null,
      userMessageTimes: [2000],
      userTexts: new Map(),
    }
  );
});

test("readOpencodeMessages returns a compaction record with tokens as compaction and passes over one without tokens", (t) => {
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

  assert.deepEqual(read.messages, [
    {
      depth: 0,
      sessionId: "root",
      createdMs: 1000,
      model: "opencode-go/deepseek-v4.1-flash",
      effort: null,
      input: 10,
      output: 2,
    },
    {
      depth: 0,
      sessionId: "root",
      createdMs: 2000,
      model: "opencode-go/deepseek-v4.1-flash",
      effort: null,
      input: 40,
      output: 8,
      cacheRead: 5,
      compaction: true,
    },
  ]);
  assert.equal(read.skipped, 0);
  assert.equal(read.truncated, null);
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
    readOpencodeMessages(db, "root", { fromMs: 0, toMs: 5000 }).messages,
    [
      {
        depth: 1,
        sessionId: "child",
        createdMs: 2000,
        model: "opencode-go/child-model",
        effort: null,
        input: 8,
        output: 3,
      },
      {
        depth: 1,
        sessionId: "child",
        createdMs: 3000,
        model: null,
        effort: null,
        input: 9,
        output: 2,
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

  assert.equal(breadth.truncated, "sessions");
  assert.deepEqual(
    breadth.messages.map((message) => [
      message.sessionId,
      message.depth,
      message.input,
    ]),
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

  assert.equal(chain.truncated, "sessions");
  assert.deepEqual(
    chain.messages.map((message) => [message.depth, message.input]),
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
    read.messages.map((message) => message.createdMs),
    [1000, 2000]
  );
  assert.equal(read.truncated, "rows");
  assert.equal(read.skipped, 0);

  assert.deepEqual(
    readOpencodeMessages(db, "root", {
      fromMs: 0,
      toMs: 10_000,
      maxRows: 0,
    }),
    {
      messages: [],
      skipped: 0,
      truncated: "rows",
      userMessageTimes: [],
      userTexts: new Map(),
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

test("readOpencodeMessages queries root userMessageTimes and userTurnsTruncated independently of assistant row truncation", (t) => {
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

  assert.equal(cappedUsers.truncated, null);
  assert.equal(cappedUsers.userTurnsTruncated, true);
  assert.equal(cappedUsers.userMessageTimes, undefined);
  assert.equal(cappedUsers.messages.length, 1);

  const uncapped = readOpencodeMessages(db, "root", {
    fromMs: 0,
    toMs: 5000,
    maxRows: 3,
  });

  assert.equal(uncapped.truncated, null);
  assert.equal(uncapped.userTurnsTruncated, undefined);
  assert.deepEqual(uncapped.userMessageTimes, [1000, 2000, 3000]);
});

test("readOpencodeMessages returns the first user text of each child session and none of the root", (t) => {
  const db = openDatabase(t);
  seedOpencodeDb(
    db,
    [{ id: "root" }, { id: "child", parentId: "root" }],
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
        sessionId: "root",
        createdMs: 1200,
        data: assistant({ input: 1, output: 1 }),
      },
    ]
  );

  const read = readOpencodeMessages(db, "root", {
    fromMs: 0,
    toMs: 5000,
  });

  assert.deepEqual(read.userTexts, new Map([["child", "child-first"]]));
});

test("readOpencodeMessages has no user text for a session without a user message", (t) => {
  const db = openDatabase(t);
  seedOpencodeDb(
    db,
    [{ id: "root" }, { id: "child", parentId: "root" }],
    [
      {
        sessionId: "root",
        createdMs: 1000,
        type: "user",
        data: { text: "root-only" },
      },
      {
        sessionId: "child",
        createdMs: 1500,
        data: assistant({ input: 2, output: 1 }),
      },
    ]
  );

  const read = readOpencodeMessages(db, "root", {
    fromMs: 0,
    toMs: 5000,
  });

  assert.deepEqual(read.userTexts, new Map());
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
    ]
  );

  const kept = readOpencodeMessages(db, "root", {
    fromMs: 0,
    toMs: 5000,
  }).userTexts.get("child");

  assert.equal(Buffer.byteLength(kept ?? ""), 16_384);
  assert.equal(kept?.includes("explorer-1.md"), false);
});

test("readOpencodeMessages reads the messages and no user texts when a user text is unreadable", (t) => {
  const db = openDatabase(t);
  seedOpencodeDb(
    db,
    [{ id: "root" }, { id: "child", parentId: "root" }],
    threeAssistantMessages
  );
  execSql(db, [
    "INSERT INTO session_message VALUES ('u1', 'child', 'user', 900, 'not json')",
  ]);

  const read = readOpencodeMessages(db, "root", {
    fromMs: 0,
    toMs: 5000,
  });

  assert.equal(read.messages.length, 3);
  assert.deepEqual(read.userTexts, new Map());
});

test("readOpencodeMessages counts tool parts from the part parts table when it is the only parts table", (t) => {
  const db = openDatabase(t);
  seedOpencodeDb(db, [{ id: "root" }], threeAssistantMessages);
  execSql(db, [
    "CREATE TABLE part (id TEXT, message_id TEXT, data TEXT)",
    `INSERT INTO part VALUES
      ('p1', 'a1', '{"type":"tool","tool":"bash"}'),
      ('p2', 'a1', '{"type":"tool","tool":"read"}'),
      ('p3', 'a1', '{"type":"text"}'),
      ('p4', 'a2', '{"type":"tool","tool":"bash"}')`,
  ]);

  const read = readOpencodeMessages(db, "root", { fromMs: 0, toMs: 5000 });

  assert.deepEqual(
    read.messages.map((message) => message.toolCalls),
    [2, 1, 0]
  );
});

test("readOpencodeMessages counts tool parts from the session_part parts table when it is the only parts table", (t) => {
  const db = openDatabase(t);
  seedOpencodeDb(db, [{ id: "root" }], threeAssistantMessages);
  execSql(db, [
    "CREATE TABLE session_part (id TEXT, message_id TEXT, type TEXT)",
    `INSERT INTO session_part VALUES
      ('s1', 'a1', 'tool'),
      ('s2', 'a2', 'tool'),
      ('s3', 'a2', 'tool'),
      ('s4', 'a2', 'text')`,
  ]);

  const read = readOpencodeMessages(db, "root", { fromMs: 0, toMs: 5000 });

  assert.deepEqual(
    read.messages.map((message) => message.toolCalls),
    [1, 2, 0]
  );
});

test("readOpencodeMessages takes each message's tool parts from whichever of two parts tables holds them", (t) => {
  const db = openDatabase(t);
  seedOpencodeDb(db, [{ id: "root" }], threeAssistantMessages);
  execSql(db, [
    "CREATE TABLE part (id TEXT, message_id TEXT, data TEXT)",
    `INSERT INTO part VALUES
      ('p1', 'a1', '{"type":"tool"}'),
      ('p2', 'a1', '{"type":"tool"}')`,
    "CREATE TABLE session_part (id TEXT, message_id TEXT, type TEXT)",
    `INSERT INTO session_part VALUES
      ('s1', 'a2', 'tool'),
      ('s2', 'a2', 'text')`,
  ]);

  const read = readOpencodeMessages(db, "root", { fromMs: 0, toMs: 5000 });

  assert.deepEqual(
    read.messages.map((message) => message.toolCalls),
    [2, 1, 0]
  );
});

test("readOpencodeMessages takes the greatest tool count of a message in both parts tables, never their sum", (t) => {
  const db = openDatabase(t);
  seedOpencodeDb(db, [{ id: "root" }], threeAssistantMessages);
  execSql(db, [
    "CREATE TABLE part (id TEXT, message_id TEXT, data TEXT)",
    `INSERT INTO part VALUES
      ('p1', 'a1', '{"type":"tool"}'),
      ('p2', 'a1', '{"type":"tool"}'),
      ('p3', 'a2', '{"type":"tool"}'),
      ('p4', 'a3', '{"type":"tool"}'),
      ('p5', 'a3', '{"type":"tool"}')`,
    "CREATE TABLE session_part (id TEXT, message_id TEXT, type TEXT)",
    `INSERT INTO session_part VALUES
      ('s1', 'a1', 'tool'),
      ('s2', 'a1', 'tool'),
      ('s3', 'a2', 'tool'),
      ('s4', 'a2', 'tool'),
      ('s5', 'a2', 'tool'),
      ('s6', 'a3', 'tool')`,
  ]);

  const read = readOpencodeMessages(db, "root", { fromMs: 0, toMs: 5000 });

  assert.deepEqual(
    read.messages.map((message) => message.toolCalls),
    [2, 3, 2]
  );
});

test("readOpencodeMessages omits tool counts from every message when no parts table exists", (t) => {
  const db = openDatabase(t);
  seedOpencodeDb(db, [{ id: "root" }], threeAssistantMessages);

  const read = readOpencodeMessages(db, "root", { fromMs: 0, toMs: 5000 });

  assert.deepEqual(read.messages, expectedMessagesWithoutToolCounts);
});

test("readOpencodeMessages omits tool counts when the only parts table is unusable", (t) => {
  const cases = [
    {
      label: "part has an unexpected shape",
      statements: ["CREATE TABLE part (id TEXT, data TEXT)"],
    },
    {
      label: "session_part has an unexpected shape",
      statements: ["CREATE TABLE session_part (id TEXT, message_id TEXT)"],
    },
    {
      label: "a part row cannot be parsed",
      statements: [
        "CREATE TABLE part (id TEXT, message_id TEXT, data TEXT)",
        "INSERT INTO part VALUES ('p1', 'a1', 'not json')",
      ],
    },
  ];

  for (const { label, statements } of cases) {
    const db = openDatabase(t);
    seedOpencodeDb(db, [{ id: "root" }], threeAssistantMessages);
    execSql(db, statements);

    const read = readOpencodeMessages(db, "root", {
      fromMs: 0,
      toMs: 5000,
    });

    assert.deepEqual(read.messages, expectedMessagesWithoutToolCounts, label);
  }
});

test("readOpencodeMessages omits tool counts for every message when one parts table is unusable beside a readable one", (t) => {
  const cases = [
    {
      label: "part has an unexpected shape",
      statements: [
        "CREATE TABLE part (id TEXT, data TEXT)",
        "CREATE TABLE session_part (id TEXT, message_id TEXT, type TEXT)",
        "INSERT INTO session_part VALUES ('s1', 'a2', 'tool')",
      ],
    },
    {
      label: "session_part has an unexpected shape",
      statements: [
        "CREATE TABLE part (id TEXT, message_id TEXT, data TEXT)",
        `INSERT INTO part VALUES ('p1', 'a1', '{"type":"tool"}')`,
        "CREATE TABLE session_part (id TEXT, message_id TEXT)",
      ],
    },
  ];

  for (const { label, statements } of cases) {
    const db = openDatabase(t);
    seedOpencodeDb(db, [{ id: "root" }], threeAssistantMessages);
    execSql(db, statements);

    const read = readOpencodeMessages(db, "root", {
      fromMs: 0,
      toMs: 5000,
    });

    assert.deepEqual(read.messages, expectedMessagesWithoutToolCounts, label);
  }
});

test("readOpencodeMessages counts zero tool calls for assistant messages with no tool part in any parts table", (t) => {
  const db = openDatabase(t);
  seedOpencodeDb(db, [{ id: "root" }], threeAssistantMessages);
  execSql(db, [
    "CREATE TABLE part (id TEXT, message_id TEXT, data TEXT)",
    `INSERT INTO part VALUES ('p1', 'a1', '{"type":"text"}')`,
    "CREATE TABLE session_part (id TEXT, message_id TEXT, type TEXT)",
    "INSERT INTO session_part VALUES ('s1', 'a2', 'text')",
  ]);

  const read = readOpencodeMessages(db, "root", { fromMs: 0, toMs: 5000 });

  assert.deepEqual(
    read.messages.map((message) => message.toolCalls),
    [0, 0, 0]
  );
});
