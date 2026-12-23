import type { DatabaseSync } from "node:sqlite";

import { getSqlite } from "../../skills/dispatch/scripts/lib/sqlite.ts";
import type { OpencodeMessage } from "../../skills/dispatch/scripts/lib/usage/opencode-db.ts";
import type { HostUsageFs } from "../../skills/dispatch/scripts/lib/usage/rows.ts";

/** A `readDb` port over an in-memory database that `seed` fills on each open. */
const seededDb =
  (seed: (db: DatabaseSync, file: string) => void): HostUsageFs["readDb"] =>
  (file, use) => {
    const { DatabaseSync: Database } = getSqlite();
    const db = new Database(":memory:");

    try {
      seed(db, file);

      return use(db);
    } finally {
      db.close();
    }
  };

/** Agy conversation databases that hold the generation blobs `blobsOf` gives for a file. */
export const agyDb = (blobsOf: (file: string) => readonly Uint8Array[]) =>
  seededDb((db, file) => {
    db.exec("CREATE TABLE gen_metadata (idx INTEGER, data BLOB)");
    const insert = db.prepare("INSERT INTO gen_metadata VALUES (?, ?)");

    for (const [index, blob] of blobsOf(file).entries()) {
      insert.run(index, blob);
    }
  });

export interface SessionSeed {
  id: string;
  parentId?: string;
}

export interface MessageSeed {
  sessionId: string;
  createdMs: number;
  data: unknown;
  type?: string;
  id?: string;
}

/** Creates OpenCode's session tables in `db` with these rows. */
export const seedOpencodeDb = (
  db: DatabaseSync,
  sessions: readonly SessionSeed[],
  messages: readonly MessageSeed[]
) => {
  db.exec("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT)");
  db.exec(
    "CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, time_created INTEGER, data TEXT)"
  );

  const insertSession = db.prepare("INSERT INTO session_v2 VALUES (?, ?)");

  for (const { id, parentId } of sessions) {
    insertSession.run(id, parentId ?? null);
  }

  const insertMessage = db.prepare(
    "INSERT INTO session_message VALUES (?, ?, ?, ?, ?)"
  );

  for (const [index, message] of messages.entries()) {
    insertMessage.run(
      message.id ?? `m${index}`,
      message.sessionId,
      message.type ?? "assistant",
      message.createdMs,
      JSON.stringify(message.data)
    );
  }
};

const FILLERS = {
  sessions:
    "INSERT INTO session_v2 SELECT 'ses_x' || i, $root FROM n WHERE $at > 0 LIMIT 257",
  rows: `INSERT INTO session_message SELECT 'x' || i, $root, 'assistant', $at, '{"tokens":{"input":0,"output":0}}' FROM n`,
  "user turns":
    "INSERT INTO session_message SELECT 'x' || i, $root, 'user', $at, '{}' FROM n",
};

/** What an OpenCode session tree holds; a message without a session id belongs to one made session of its depth. */
export interface OpencodeStore {
  messages?: readonly (Omit<OpencodeMessage, "sessionId"> & {
    sessionId?: string;
  })[];
  /** The time of the rows without one of their own; else that of the first message. */
  atMs?: number;
  /** Assistant messages of the root with counters that are not valid. */
  skipped?: number;
  /** Assistant messages of the root without a token record. */
  unrecorded?: number;
  userMessageTimes?: readonly number[];
  /** The first user text of each session. */
  userTexts?: ReadonlyMap<string, string>;
  /** Adds rows of one kind until the read passes its cap for them. */
  over?: keyof typeof FILLERS;
}

const modelOf = (model: string | null, effort: string | null) => {
  const slash = model?.indexOf("/") ?? -1;

  return {
    ...(model !== null && {
      providerID: model.slice(0, slash),
      id: model.slice(slash + 1),
    }),
    ...(effort !== null && { variant: effort }),
  };
};

/** An OpenCode database whose root session `root` and its descendants hold `storeOf()`. */
export const opencodeDb = (
  root: string,
  storeOf: (file: string) => OpencodeStore
) =>
  seededDb((db, file) => {
    const store = storeOf(file);
    const messages = store.messages ?? [];

    const at = store.atMs ?? messages[0]?.createdMs ?? 0;

    // Each session hangs under the first session one level up.
    const levels = [[root]];

    const sessionOf = (depth: number, id = `ses_depth-${depth}`): string => {
      if (depth === 0) {
        return root;
      }

      while (levels.length < depth) {
        levels.push([`ses_depth-${levels.length}`]);
      }

      levels[depth] = [...new Set([...(levels[depth] ?? []), id])];

      return id;
    };

    const rows = messages.map((message, index) => ({
      id: `a${index}`,
      sessionId: sessionOf(message.depth, message.sessionId),
      createdMs: message.createdMs,
      type: message.compaction ? "compaction" : "assistant",
      data: {
        model: modelOf(message.model, message.effort),
        tokens: {
          input: message.input,
          output: message.output,
          reasoning: message.reasoning,
          cache: { read: message.cacheRead, write: message.cacheWrite },
        },
      },
    }));

    seedOpencodeDb(
      db,
      levels.flatMap((level, depth) =>
        level.map((id) => {
          const parentId = levels[depth - 1]?.[0];

          return { id, ...(parentId !== undefined && { parentId }) };
        })
      ),
      [
        ...rows,
        ...Array.from({ length: store.skipped ?? 0 }, () => ({
          sessionId: root,
          createdMs: at,
          data: { tokens: { input: -1, output: 0 } },
        })),
        ...Array.from({ length: store.unrecorded ?? 0 }, () => ({
          sessionId: root,
          createdMs: at,
          data: {},
        })),
        ...(store.userMessageTimes ?? []).map((createdMs) => ({
          sessionId: root,
          type: "user",
          createdMs,
          data: {},
        })),
        ...[...(store.userTexts ?? [])].map(([sessionId, text]) => ({
          sessionId,
          type: "user",
          createdMs: 0,
          data: { text },
        })),
      ]
    );

    if (messages.some((message) => message.toolCalls !== undefined)) {
      db.exec("CREATE TABLE session_part (message_id TEXT, type TEXT)");
      const insert = db.prepare("INSERT INTO session_part VALUES (?, 'tool')");

      for (const [index, message] of messages.entries()) {
        for (let call = 0; call < (message.toolCalls ?? 0); call += 1) {
          insert.run(`a${index}`);
        }
      }
    }

    if (store.over !== undefined) {
      db.prepare(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 100000)
        ${FILLERS[store.over]}`
      ).run({ root, at });
    }
  });
