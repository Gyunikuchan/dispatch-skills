import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { TestContext } from "node:test";

import {
  opencodeDbPath,
  readOpencodeMessages,
} from "../../../skills/dispatch/scripts/lib/opencode-db.ts";

interface SessionSeed {
  id: string;
  parentId?: string;
}

interface MessageSeed {
  sessionId: string;
  seq: number;
  createdMs: number;
  data: unknown;
  type?: string;
  id?: string;
}

const databasePath = (t: TestContext) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-db-"));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  return path.join(dir, "opencode.db");
};

const seedDatabase = (
  dbPath: string,
  sessions: SessionSeed[],
  messages: MessageSeed[]
) => {
  const db = new DatabaseSync(dbPath);

  try {
    db.exec("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT)");
    db.exec(
      "CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT)"
    );

    const insertSession = db.prepare(
      "INSERT INTO session_v2 (id, parent_id) VALUES (?, ?)"
    );

    for (const session of sessions) {
      insertSession.run(session.id, session.parentId ?? null);
    }

    const insertMessage = db.prepare(
      "INSERT INTO session_message (id, session_id, type, seq, time_created, data) VALUES (?, ?, ?, ?, ?, ?)"
    );

    // eslint-disable-next-line unicorn/no-array-for-each -- intentional test pattern.
    messages.forEach((message, index) =>
      // eslint-disable-next-line typescript/strict-void-return -- mock callback intentionally returns void through a wrapper.
      insertMessage.run(
        message.id ?? `m${index}`,
        message.sessionId,
        message.type ?? "assistant",
        message.seq,
        message.createdMs,
        JSON.stringify(message.data)
      )
    );
  } finally {
    db.close();
  }
};

const assistant = (tokens: unknown, model?: unknown) => ({
  ...(!(model === undefined) && { model }),
  ...(!(tokens === undefined) && { tokens }),
});

const execSql = (dbPath: string, statements: string[]) => {
  const db = new DatabaseSync(dbPath);

  try {
    for (const statement of statements) {
      db.exec(statement);
    }
  } finally {
    db.close();
  }
};

const threeAssistantMessages: MessageSeed[] = [
  {
    id: "a1",
    sessionId: "root",
    seq: 1,
    createdMs: 1000,
    data: assistant({ input: 10, output: 2 }),
  },
  {
    id: "a2",
    sessionId: "root",
    seq: 2,
    createdMs: 2000,
    data: assistant({ input: 20, output: 4 }),
  },
  {
    id: "a3",
    sessionId: "root",
    seq: 3,
    createdMs: 3000,
    data: assistant({ input: 30, output: 6 }),
  },
];

// The messages of threeAssistantMessages with no toolCalls key; token counters are still read.
const expectedMessagesWithoutToolCounts = [
  {
    depth: 0,
    createdMs: 1000,
    model: null,
    effort: null,
    input: 10,
    output: 2,
  },
  {
    depth: 0,
    createdMs: 2000,
    model: null,
    effort: null,
    input: 20,
    output: 4,
  },
  {
    depth: 0,
    createdMs: 3000,
    model: null,
    effort: null,
    input: 30,
    output: 6,
  },
];

test("readOpencodeMessages returns root and nested descendant messages with model effort and counters", (t) => {
  const dbPath = databasePath(t);
  seedDatabase(
    dbPath,
    [
      { id: "root" },
      { id: "child", parentId: "root" },
      { id: "grandchild", parentId: "child" },
    ],
    [
      {
        sessionId: "root",
        seq: 1,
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
        seq: 1,
        createdMs: 2000,
        data: assistant(
          { input: 20, output: 5 },
          { providerID: "opencode-go", id: "muse-spark", variant: "high" }
        ),
      },
      {
        sessionId: "grandchild",
        seq: 1,
        createdMs: 3000,
        data: assistant(
          { input: 30, output: 6 },
          { providerID: "opencode-go", id: "muse-spark" }
        ),
      },
    ]
  );

  assert.deepEqual(
    readOpencodeMessages(dbPath, "root", { fromMs: 0, toMs: 5000 }),
    {
      messages: [
        {
          depth: 0,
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
          createdMs: 2000,
          model: "opencode-go/muse-spark",
          effort: "high",
          input: 20,
          output: 5,
        },
        {
          depth: 2,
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
    }
  );
});

test("readOpencodeMessages filters to the window and counts rows without valid counters as skipped", (t) => {
  const dbPath = databasePath(t);

  const model = {
    providerID: "opencode-go",
    id: "deepseek-v4.1-flash",
    variant: "max",
  };

  seedDatabase(
    dbPath,
    [{ id: "root" }],
    [
      {
        sessionId: "root",
        seq: 1,
        createdMs: 500,
        data: assistant({ input: 1, output: 1 }, model),
      },
      {
        sessionId: "root",
        seq: 2,
        createdMs: 1500,
        data: assistant({ input: 5, output: 1 }, model),
      },
      {
        sessionId: "root",
        seq: 3,
        createdMs: 2000,
        type: "user",
        data: assistant({ input: 99, output: 99 }, model),
      },
      {
        sessionId: "root",
        seq: 4,
        createdMs: 2000,
        data: assistant(undefined, model),
      },
      {
        sessionId: "root",
        seq: 5,
        createdMs: 2500,
        data: assistant({ input: -1, output: 2 }, model),
      },
      {
        sessionId: "root",
        seq: 6,
        createdMs: 3000,
        data: assistant({ input: 7, output: 2, reasoning: "none" }, model),
      },
      {
        sessionId: "root",
        seq: 7,
        createdMs: 3500,
        data: assistant({ input: 2, output: 2 }, model),
      },
      {
        sessionId: "root",
        seq: 8,
        createdMs: 2800,
        data: assistant(null, model),
      },
    ]
  );

  assert.deepEqual(
    readOpencodeMessages(dbPath, "root", { fromMs: 1000, toMs: 3000 }),
    {
      messages: [
        {
          depth: 0,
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
    }
  );
});

test("readOpencodeMessages returns a compaction record with tokens as compaction and passes over one without tokens", (t) => {
  const dbPath = databasePath(t);
  const model = { providerID: "opencode-go", id: "deepseek-v4.1-flash" };

  seedDatabase(
    dbPath,
    [{ id: "root" }],
    [
      {
        id: "a1",
        sessionId: "root",
        seq: 1,
        createdMs: 1000,
        data: assistant({ input: 10, output: 2 }, model),
      },
      {
        id: "c1",
        sessionId: "root",
        seq: 2,
        createdMs: 2000,
        type: "compaction",
        data: assistant({ input: 40, output: 8, cache: { read: 5 } }, model),
      },
      {
        id: "c2",
        sessionId: "root",
        seq: 3,
        createdMs: 3000,
        type: "compaction",
        data: assistant(undefined, model),
      },
    ]
  );

  const read = readOpencodeMessages(dbPath, "root", { fromMs: 0, toMs: 5000 });

  assert.deepEqual(read.messages, [
    {
      depth: 0,
      createdMs: 1000,
      model: "opencode-go/deepseek-v4.1-flash",
      effort: null,
      input: 10,
      output: 2,
    },
    {
      depth: 0,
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
  const dbPath = databasePath(t);
  seedDatabase(
    dbPath,
    [{ id: "root" }, { id: "child", parentId: "root" }],
    [
      {
        sessionId: "root",
        seq: 1,
        createdMs: 1000,
        type: "model-switched",
        data: { model: { providerID: "opencode-go", id: "other" } },
      },
      {
        sessionId: "child",
        seq: 1,
        createdMs: 2000,
        data: assistant(
          { input: 8, output: 3 },
          { providerID: "opencode-go", id: "child-model" }
        ),
      },
      {
        sessionId: "child",
        seq: 2,
        createdMs: 3000,
        data: assistant({ input: 9, output: 2 }, { providerID: "opencode-go" }),
      },
    ]
  );

  assert.deepEqual(
    readOpencodeMessages(dbPath, "root", { fromMs: 0, toMs: 5000 }).messages,
    [
      {
        depth: 1,
        createdMs: 2000,
        model: "opencode-go/child-model",
        effort: null,
        input: 8,
        output: 3,
      },
      {
        depth: 1,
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
  const breadthPath = databasePath(t);
  seedDatabase(
    breadthPath,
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
        seq: 1,
        createdMs: 1000,
        data: assistant({ input: 1, output: 1 }),
      },
      {
        sessionId: "a",
        seq: 1,
        createdMs: 2000,
        data: assistant({ input: 2, output: 1 }),
      },
      {
        sessionId: "b",
        seq: 1,
        createdMs: 3000,
        data: assistant({ input: 3, output: 1 }),
      },
      {
        sessionId: "c",
        seq: 1,
        createdMs: 4000,
        data: assistant({ input: 4, output: 1 }),
      },
      {
        sessionId: "a1",
        seq: 1,
        createdMs: 5000,
        data: assistant({ input: 5, output: 1 }),
      },
    ]
  );

  const breadth = readOpencodeMessages(breadthPath, "root", {
    fromMs: 0,
    toMs: 10_000,
    maxSessions: 2,
  });

  const identified = readOpencodeMessages(breadthPath, "root", {
    fromMs: 0,
    toMs: 10_000,
    maxSessions: 2,
    includeSessionIdentity: true,
  });

  assert.deepEqual(
    identified.messages.map((message) => [message.sessionId, message.depth]),
    [
      ["root", 0],
      ["a", 1],
      ["b", 1],
    ]
  );
  assert.ok(
    breadth.messages.every((message) => !Object.hasOwn(message, "sessionId"))
  );
  assert.equal(breadth.truncated, "sessions");
  assert.deepEqual(
    breadth.messages.map((message) => [message.depth, message.input]),
    [
      [0, 1],
      [1, 2],
      [1, 3],
    ]
  );

  const chainPath = databasePath(t);
  seedDatabase(
    chainPath,
    [
      { id: "root" },
      { id: "a", parentId: "root" },
      { id: "b", parentId: "a" },
      { id: "c", parentId: "b" },
    ],
    [
      {
        sessionId: "root",
        seq: 1,
        createdMs: 1000,
        data: assistant({ input: 1, output: 1 }),
      },
      {
        sessionId: "a",
        seq: 1,
        createdMs: 2000,
        data: assistant({ input: 2, output: 1 }),
      },
      {
        sessionId: "b",
        seq: 1,
        createdMs: 3000,
        data: assistant({ input: 3, output: 1 }),
      },
      {
        sessionId: "c",
        seq: 1,
        createdMs: 4000,
        data: assistant({ input: 4, output: 1 }),
      },
    ]
  );

  const chain = readOpencodeMessages(chainPath, "root", {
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
  const dbPath = databasePath(t);
  seedDatabase(
    dbPath,
    [{ id: "root" }],
    [1000, 2000, 3000, 4000].map((createdMs, index) => ({
      sessionId: "root",
      seq: index + 1,
      createdMs,
      data: assistant({ input: index + 1, output: 1 }),
    }))
  );

  const read = readOpencodeMessages(dbPath, "root", {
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
    readOpencodeMessages(dbPath, "root", {
      fromMs: 0,
      toMs: 10_000,
      maxRows: 0,
    }),
    {
      messages: [],
      skipped: 0,
      truncated: "rows",
      userMessageTimes: [],
    }
  );
});

test("readOpencodeMessages throws ENOENT for a missing database without creating it", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-db-"));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const dbPath = path.join(dir, "nested", "opencode.db");

  assert.throws(
    () => readOpencodeMessages(dbPath, "root", { fromMs: 0, toMs: 1000 }),
    // eslint-disable-next-line promise/prefer-await-to-callbacks -- callback-style mock is the contract under test.
    (error: NodeJS.ErrnoException) => error.code === "ENOENT"
  );
  assert.equal(fs.existsSync(dbPath), false);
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
  const dbPath = databasePath(t);
  seedDatabase(
    dbPath,
    [{ id: "root" }, { id: "child", parentId: "root" }],
    [
      {
        sessionId: "root",
        seq: 1,
        createdMs: 1000,
        type: "user",
        data: { text: "u1" },
      },
      {
        sessionId: "root",
        seq: 2,
        createdMs: 1500,
        type: "assistant",
        data: assistant({ input: 5, output: 1 }),
      },
      {
        sessionId: "root",
        seq: 3,
        createdMs: 2000,
        type: "user",
        data: { text: "u2" },
      },
      {
        sessionId: "child",
        seq: 1,
        createdMs: 2200,
        type: "user",
        data: { text: "child-user" },
      },
      {
        sessionId: "root",
        seq: 4,
        createdMs: 3000,
        type: "user",
        data: { text: "u3" },
      },
    ]
  );

  const cappedUsers = readOpencodeMessages(dbPath, "root", {
    fromMs: 0,
    toMs: 5000,
    maxRows: 2,
  });

  assert.equal(cappedUsers.truncated, null);
  assert.equal(cappedUsers.userTurnsTruncated, true);
  assert.equal(cappedUsers.userMessageTimes, undefined);
  assert.equal(cappedUsers.messages.length, 1);

  const uncapped = readOpencodeMessages(dbPath, "root", {
    fromMs: 0,
    toMs: 5000,
    maxRows: 3,
  });

  assert.equal(uncapped.truncated, null);
  assert.equal(uncapped.userTurnsTruncated, undefined);
  assert.deepEqual(uncapped.userMessageTimes, [1000, 2000, 3000]);
});

test("readOpencodeMessages returns the first user text of the root and of each child session when asked", (t) => {
  const dbPath = databasePath(t);
  seedDatabase(
    dbPath,
    [{ id: "root" }, { id: "child", parentId: "root" }],
    [
      {
        sessionId: "root",
        seq: 1,
        createdMs: 1000,
        type: "user",
        data: { text: "root-first" },
      },
      {
        sessionId: "root",
        seq: 2,
        createdMs: 2000,
        type: "user",
        data: { text: "root-second" },
      },
      {
        sessionId: "child",
        seq: 1,
        createdMs: 1500,
        type: "user",
        data: { text: "child-first" },
      },
      {
        sessionId: "child",
        seq: 2,
        createdMs: 1800,
        type: "user",
        data: { text: "child-second" },
      },
      {
        sessionId: "root",
        seq: 3,
        createdMs: 1200,
        data: assistant({ input: 1, output: 1 }),
      },
    ]
  );

  const read = readOpencodeMessages(dbPath, "root", {
    fromMs: 0,
    toMs: 5000,
    includeUserTexts: true,
  });

  assert.deepEqual(
    read.userTexts,
    new Map([
      ["root", "root-first"],
      ["child", "child-first"],
    ])
  );
});

test("readOpencodeMessages has no user text for a session without a user message and no texts without the option", (t) => {
  const dbPath = databasePath(t);
  seedDatabase(
    dbPath,
    [{ id: "root" }, { id: "child", parentId: "root" }],
    [
      {
        sessionId: "root",
        seq: 1,
        createdMs: 1000,
        type: "user",
        data: { text: "root-only" },
      },
      {
        sessionId: "child",
        seq: 1,
        createdMs: 1500,
        data: assistant({ input: 2, output: 1 }),
      },
    ]
  );

  const withOption = readOpencodeMessages(dbPath, "root", {
    fromMs: 0,
    toMs: 5000,
    includeUserTexts: true,
  });

  assert.deepEqual(withOption.userTexts, new Map([["root", "root-only"]]));

  const withoutOption = readOpencodeMessages(dbPath, "root", {
    fromMs: 0,
    toMs: 5000,
  });

  assert.equal("userTexts" in withoutOption, false);
});

test("readOpencodeMessages keeps the first 16384 bytes of a user text", (t) => {
  const dbPath = databasePath(t);
  const longText = `${"x".repeat(16_380)}design/.state/briefs/explorer-1.md`;
  seedDatabase(
    dbPath,
    [{ id: "root" }],
    [
      {
        sessionId: "root",
        seq: 1,
        createdMs: 1000,
        type: "user",
        data: { text: longText },
      },
    ]
  );

  const kept = readOpencodeMessages(dbPath, "root", {
    fromMs: 0,
    toMs: 5000,
    includeUserTexts: true,
  }).userTexts?.get("root");

  assert.equal(Buffer.byteLength(kept ?? ""), 16_384);
  assert.equal(kept?.includes("explorer-1.md"), false);
});

test("readOpencodeMessages reads the messages and no user texts when a user text is unreadable", (t) => {
  const dbPath = databasePath(t);
  seedDatabase(dbPath, [{ id: "root" }], threeAssistantMessages);
  execSql(dbPath, [
    "INSERT INTO session_message (id, session_id, type, seq, time_created, data) VALUES ('u1', 'root', 'user', 9, 900, 'not json')",
  ]);

  const read = readOpencodeMessages(dbPath, "root", {
    fromMs: 0,
    toMs: 5000,
    includeUserTexts: true,
  });

  assert.equal(read.messages.length, 3);
  assert.equal(read.userTexts, undefined);
});

test("readOpencodeMessages counts tool parts from the part parts table when it is the only parts table", (t) => {
  const dbPath = databasePath(t);
  seedDatabase(dbPath, [{ id: "root" }], threeAssistantMessages);
  execSql(dbPath, [
    "CREATE TABLE part (id TEXT, message_id TEXT, data TEXT)",
    `INSERT INTO part VALUES
      ('p1', 'a1', '{"type":"tool","tool":"bash"}'),
      ('p2', 'a1', '{"type":"tool","tool":"read"}'),
      ('p3', 'a1', '{"type":"text"}'),
      ('p4', 'a2', '{"type":"tool","tool":"bash"}')`,
  ]);

  const read = readOpencodeMessages(dbPath, "root", { fromMs: 0, toMs: 5000 });

  assert.deepEqual(
    read.messages.map((message) => message.toolCalls),
    [2, 1, 0]
  );
});

test("readOpencodeMessages counts tool parts from the session_part parts table when it is the only parts table", (t) => {
  const dbPath = databasePath(t);
  seedDatabase(dbPath, [{ id: "root" }], threeAssistantMessages);
  execSql(dbPath, [
    "CREATE TABLE session_part (id TEXT, message_id TEXT, type TEXT)",
    `INSERT INTO session_part VALUES
      ('s1', 'a1', 'tool'),
      ('s2', 'a2', 'tool'),
      ('s3', 'a2', 'tool'),
      ('s4', 'a2', 'text')`,
  ]);

  const read = readOpencodeMessages(dbPath, "root", { fromMs: 0, toMs: 5000 });

  assert.deepEqual(
    read.messages.map((message) => message.toolCalls),
    [1, 2, 0]
  );
});

test("readOpencodeMessages takes each message's tool parts from whichever of two parts tables holds them", (t) => {
  const dbPath = databasePath(t);
  seedDatabase(dbPath, [{ id: "root" }], threeAssistantMessages);
  execSql(dbPath, [
    "CREATE TABLE part (id TEXT, message_id TEXT, data TEXT)",
    `INSERT INTO part VALUES
      ('p1', 'a1', '{"type":"tool"}'),
      ('p2', 'a1', '{"type":"tool"}')`,
    "CREATE TABLE session_part (id TEXT, message_id TEXT, type TEXT)",
    `INSERT INTO session_part VALUES
      ('s1', 'a2', 'tool'),
      ('s2', 'a2', 'text')`,
  ]);

  const read = readOpencodeMessages(dbPath, "root", { fromMs: 0, toMs: 5000 });

  assert.deepEqual(
    read.messages.map((message) => message.toolCalls),
    [2, 1, 0]
  );
});

test("readOpencodeMessages takes the greatest tool count of a message in both parts tables, never their sum", (t) => {
  const dbPath = databasePath(t);
  seedDatabase(dbPath, [{ id: "root" }], threeAssistantMessages);
  execSql(dbPath, [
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

  const read = readOpencodeMessages(dbPath, "root", { fromMs: 0, toMs: 5000 });

  assert.deepEqual(
    read.messages.map((message) => message.toolCalls),
    [2, 3, 2]
  );
});

test("readOpencodeMessages omits tool counts from every message when no parts table exists", (t) => {
  const dbPath = databasePath(t);
  seedDatabase(dbPath, [{ id: "root" }], threeAssistantMessages);

  const read = readOpencodeMessages(dbPath, "root", { fromMs: 0, toMs: 5000 });

  assert.deepEqual(read.messages, expectedMessagesWithoutToolCounts);
});

test("readOpencodeMessages omits tool counts when part is the only parts table and has an unexpected shape", (t) => {
  const dbPath = databasePath(t);
  seedDatabase(dbPath, [{ id: "root" }], threeAssistantMessages);
  execSql(dbPath, ["CREATE TABLE part (id TEXT, data TEXT)"]);

  const read = readOpencodeMessages(dbPath, "root", { fromMs: 0, toMs: 5000 });

  assert.deepEqual(read.messages, expectedMessagesWithoutToolCounts);
});

test("readOpencodeMessages omits tool counts when session_part is the only parts table and has an unexpected shape", (t) => {
  const dbPath = databasePath(t);
  seedDatabase(dbPath, [{ id: "root" }], threeAssistantMessages);
  execSql(dbPath, ["CREATE TABLE session_part (id TEXT, message_id TEXT)"]);

  const read = readOpencodeMessages(dbPath, "root", { fromMs: 0, toMs: 5000 });

  assert.deepEqual(read.messages, expectedMessagesWithoutToolCounts);
});

test("readOpencodeMessages omits tool counts when a row of the only parts table cannot be parsed", (t) => {
  const dbPath = databasePath(t);
  seedDatabase(dbPath, [{ id: "root" }], threeAssistantMessages);
  execSql(dbPath, [
    "CREATE TABLE part (id TEXT, message_id TEXT, data TEXT)",
    "INSERT INTO part VALUES ('p1', 'a1', 'not json')",
  ]);

  const read = readOpencodeMessages(dbPath, "root", { fromMs: 0, toMs: 5000 });

  assert.deepEqual(read.messages, expectedMessagesWithoutToolCounts);
});

test("readOpencodeMessages omits tool counts for every message when part has an unexpected shape beside a readable parts table", (t) => {
  const dbPath = databasePath(t);
  seedDatabase(dbPath, [{ id: "root" }], threeAssistantMessages);
  execSql(dbPath, [
    "CREATE TABLE part (id TEXT, data TEXT)",
    "CREATE TABLE session_part (id TEXT, message_id TEXT, type TEXT)",
    "INSERT INTO session_part VALUES ('s1', 'a2', 'tool')",
  ]);

  const read = readOpencodeMessages(dbPath, "root", { fromMs: 0, toMs: 5000 });

  assert.deepEqual(read.messages, expectedMessagesWithoutToolCounts);
});

test("readOpencodeMessages omits tool counts for every message when session_part has an unexpected shape beside a readable parts table", (t) => {
  const dbPath = databasePath(t);
  seedDatabase(dbPath, [{ id: "root" }], threeAssistantMessages);
  execSql(dbPath, [
    "CREATE TABLE part (id TEXT, message_id TEXT, data TEXT)",
    `INSERT INTO part VALUES ('p1', 'a1', '{"type":"tool"}')`,
    "CREATE TABLE session_part (id TEXT, message_id TEXT)",
  ]);

  const read = readOpencodeMessages(dbPath, "root", { fromMs: 0, toMs: 5000 });

  assert.deepEqual(read.messages, expectedMessagesWithoutToolCounts);
});

test("readOpencodeMessages counts zero tool calls for assistant messages with no tool part in any parts table", (t) => {
  const dbPath = databasePath(t);
  seedDatabase(dbPath, [{ id: "root" }], threeAssistantMessages);
  execSql(dbPath, [
    "CREATE TABLE part (id TEXT, message_id TEXT, data TEXT)",
    `INSERT INTO part VALUES ('p1', 'a1', '{"type":"text"}')`,
    "CREATE TABLE session_part (id TEXT, message_id TEXT, type TEXT)",
    "INSERT INTO session_part VALUES ('s1', 'a2', 'text')",
  ]);

  const read = readOpencodeMessages(dbPath, "root", { fromMs: 0, toMs: 5000 });

  assert.deepEqual(
    read.messages.map((message) => message.toolCalls),
    [0, 0, 0]
  );
});
