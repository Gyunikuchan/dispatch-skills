import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";

import { getSqlite } from "./sqlite.ts";

export interface OpencodeMessage {
  depth: number;
  sessionId?: string;
  createdMs: number;
  model: string | null;
  effort: string | null;
  input: number;
  output: number;
  reasoning?: number;
  cacheRead?: number;
  cacheWrite?: number;
  toolCalls?: number;
  // A compaction call: spend of the session, no turn of its agent.
  compaction?: true;
}

export interface OpencodeRead {
  messages: OpencodeMessage[];
  skipped: number;
  // Assistant messages with no token record, apart from `skipped`; absent when none.
  unrecorded?: number;
  truncated: "sessions" | "rows" | null;
  userMessageTimes?: number[];
  userTurnsTruncated?: true;
  // Keyed by session id; only the first user message text of each session that has one.
  userTexts?: Map<string, string>;
}

export interface OpencodeReadOptions {
  fromMs: number;
  toMs: number;
  maxSessions?: number;
  maxRows?: number;
  includeSessionIdentity?: true;
  includeUserTexts?: true;
}

const DEFAULT_MAX_SESSIONS = 256;
const DEFAULT_MAX_ROWS = 100_000;

// NOTE: a launch prompt is matched on its first 16 KiB only; a path past that cut gives no role.
const USER_TEXT_BYTES = 16_384;

type SqlCell = SQLOutputValue | undefined;

interface OpencodeRow {
  [field: string]: SqlCell;
}

const token = (value: SqlCell): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const optionalToken = (value: SqlCell): number | undefined | false => {
  if (value === null || value === undefined) {
    return undefined;
  }

  return token(value) ? value : false;
};

const cap = (value: number | undefined, fallback: number) =>
  value === undefined || !Number.isFinite(value)
    ? fallback
    : Math.max(0, Math.floor(value));

/** OpenCode's data directory, which holds its session database. */
export const opencodeDataDir = (
  home: string,
  env: (name: string) => string | undefined
) => {
  const dataHome = env("XDG_DATA_HOME");

  return path.join(
    dataHome !== undefined && dataHome !== ""
      ? dataHome
      : path.join(home, ".local", "share"),
    "opencode"
  );
};

export const opencodeDbPath = (
  home: string,
  env: (name: string) => string | undefined
) => path.join(opencodeDataDir(home, env), "opencode.db");

interface DepthWalk {
  ids: string[];
  depths: Map<string, number>;
  truncated: "sessions" | null;
}

const walkDepths = (
  db: DatabaseSync,
  rootSessionId: string,
  maxSessions: number
): DepthWalk => {
  const depths = new Map<string, number>([[rootSessionId, 0]]);
  let truncated: "sessions" | null = null;
  let frontier = [rootSessionId];
  let depth = 0;
  let remaining = maxSessions;

  while (frontier.length > 0) {
    const placeholders = frontier.map(() => "?").join(",");

    // The extra row only signals that descendants exceed the cap; it never enters the visited set.
    const children = db
      .prepare(
        `SELECT id FROM session_v2 WHERE parent_id IN (${placeholders}) ORDER BY id LIMIT ?`
      )
      .all(...frontier, remaining + 1);

    if (children.length === 0) {
      break;
    }

    const next: string[] = [];

    for (const child of children) {
      const { id } = child;

      if (typeof id !== "string" || depths.has(id)) {
        continue;
      }

      if (next.length >= remaining) {
        truncated = "sessions";
        break;
      }

      depths.set(id, depth + 1);
      next.push(id);
    }

    if (truncated !== null) {
      break;
    }

    frontier = next;
    remaining -= next.length;
    depth += 1;
  }

  return { ids: [...depths.keys()], depths, truncated };
};

const readToolCounts = (
  db: DatabaseSync,
  placeholders: string,
  ids: string[],
  options: OpencodeReadOptions
) => {
  const tables = new Set(
    db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name IN ('part', 'session_part')`
      )
      .all()
      .map((r) => r["name"])
      .filter((n): n is string => typeof n === "string")
  );

  const partQueries: string[] = [];

  if (tables.has("part")) {
    partQueries.push(
      `SELECT message_id, COUNT(*) AS tool_calls FROM part WHERE message_id IN (SELECT id FROM session_message WHERE type = 'assistant' AND session_id IN (${placeholders}) AND time_created >= ? AND time_created <= ?) AND json_extract(data, '$.type') = 'tool' GROUP BY message_id`
    );
  }

  if (tables.has("session_part")) {
    partQueries.push(
      `SELECT message_id, COUNT(*) AS tool_calls FROM session_part WHERE message_id IN (SELECT id FROM session_message WHERE type = 'assistant' AND session_id IN (${placeholders}) AND time_created >= ? AND time_created <= ?) AND type = 'tool' GROUP BY message_id`
    );
  }

  if (partQueries.length === 0) {
    return null;
  }

  const counts = new Map<string, number>();

  for (const partQuery of partQueries) {
    try {
      const toolRows = db
        .prepare(partQuery)
        .all(...ids, options.fromMs, options.toMs);

      for (const tr of toolRows) {
        const msgId = tr["message_id"];
        const cnt = tr["tool_calls"];

        // Greatest, not sum: a message copied into both tables has equal counts in each.
        if (typeof msgId === "string" && token(cnt)) {
          counts.set(msgId, Math.max(counts.get(msgId) ?? 0, cnt));
        }
      }
    } catch {
      // An unreadable parts table leaves the count unknown: the other table alone can undercount.
      return null;
    }
  }

  return counts;
};

// A text read failure leaves the texts unknown; usage rows never depend on them.
const readUserTexts = (
  db: DatabaseSync,
  placeholders: string,
  ids: string[]
): Map<string, string> | undefined => {
  let texts: Map<string, string> | undefined;

  try {
    const found = new Map<string, string>();

    const rows = db
      .prepare(
        `SELECT session_id, substr(json_extract(data, '$.text'), 1, ?) AS text
        FROM session_message
        WHERE type = 'user' AND session_id IN (${placeholders})
        ORDER BY session_id, time_created, id`
      )
      .all(USER_TEXT_BYTES, ...ids);

    for (const row of rows) {
      const sessionId = row["session_id"];
      const { text } = row;

      if (
        typeof sessionId === "string" &&
        typeof text === "string" &&
        !found.has(sessionId)
      ) {
        found.set(
          sessionId,
          Buffer.from(text).subarray(0, USER_TEXT_BYTES).toString("utf-8")
        );
      }
    }

    texts = found;
  } catch {
    // NOTE: A read failure leaves the texts unknown.
  }

  return texts;
};

// Tool counts belong to assistant messages; the part tables hold none for a compaction call.
const toolCallsOf = (msgId: SqlCell, toolCounts: Map<string, number> | null) =>
  toolCounts !== null && typeof msgId === "string"
    ? { toolCalls: toolCounts.get(msgId) ?? 0 }
    : {};

const buildMessage = (
  row: OpencodeRow,
  depths: Map<string, number>,
  options: OpencodeReadOptions,
  toolCounts: Map<string, number> | null
): OpencodeMessage | "unrecorded" | null => {
  const sessionId = row["session_id"];

  if (typeof sessionId !== "string") {
    return null;
  }

  const createdMs = row["time_created"];
  const { input } = row;
  const { output } = row;
  const messageDepth = depths.get(sessionId);

  if (messageDepth === undefined || !token(createdMs)) {
    return null;
  }

  // NOTE: only the absent key counts, because error and finish fields are written after the launch ends.
  if (row["no_tokens"] === 1) {
    return "unrecorded";
  }

  if (!token(input) || !token(output)) {
    return null;
  }

  const reasoning = optionalToken(row["reasoning"]);
  const cacheRead = optionalToken(row["cache_read"]);
  const cacheWrite = optionalToken(row["cache_write"]);

  if (reasoning === false || cacheRead === false || cacheWrite === false) {
    return null;
  }

  const providerId = row["provider_id"];
  const modelId = row["model_id"];
  const { variant } = row;
  const msgId = row["id"];
  const compaction = row["type"] === "compaction";

  return {
    depth: messageDepth,
    ...(options.includeSessionIdentity && { sessionId }),
    createdMs,
    model:
      typeof providerId === "string" && typeof modelId === "string"
        ? `${providerId}/${modelId}`
        : null,
    effort: typeof variant === "string" ? variant : null,
    input,
    output,
    ...(reasoning !== undefined && { reasoning }),
    ...(cacheRead !== undefined && { cacheRead }),
    ...(cacheWrite !== undefined && { cacheWrite }),
    ...(compaction
      ? { compaction: true as const }
      : toolCallsOf(msgId, toolCounts)),
  };
};

export const readOpencodeMessages: (
  dbPath: string,
  rootSessionId: string,
  options: OpencodeReadOptions
) => OpencodeRead = (dbPath, rootSessionId, options) => {
  // A read-only open of a missing file must not create it; stat keeps the native ENOENT code for callers.
  fs.statSync(dbPath);
  const maxSessions = cap(options.maxSessions, DEFAULT_MAX_SESSIONS);
  const maxRows = cap(options.maxRows, DEFAULT_MAX_ROWS);
  const { DatabaseSync } = getSqlite();
  const db = new DatabaseSync(dbPath, { readOnly: true });

  try {
    const walk = walkDepths(db, rootSessionId, maxSessions);
    let truncated: OpencodeRead["truncated"] = walk.truncated;
    const { ids, depths } = walk;
    const placeholders = ids.map(() => "?").join(",");

    const rows = db
      .prepare(`
      SELECT id, session_id, type, time_created,
        json_type(data, '$.tokens') IS NULL AS no_tokens,
        json_extract(data, '$.tokens.input') AS input,
        json_extract(data, '$.tokens.output') AS output,
        json_extract(data, '$.tokens.reasoning') AS reasoning,
        json_extract(data, '$.tokens.cache.read') AS cache_read,
        json_extract(data, '$.tokens.cache.write') AS cache_write,
        json_extract(data, '$.model.providerID') AS provider_id,
        json_extract(data, '$.model.id') AS model_id,
        json_extract(data, '$.model.variant') AS variant
      FROM session_message
      WHERE (type = 'assistant'
          OR (type = 'compaction' AND json_extract(data, '$.tokens') IS NOT NULL))
        AND session_id IN (${placeholders})
        AND time_created >= ? AND time_created <= ?
      ORDER BY time_created, id
      LIMIT ?
    `)
      .all(...ids, options.fromMs, options.toMs, maxRows + 1);

    const toolCounts = readToolCounts(db, placeholders, ids, options);

    const messages: OpencodeMessage[] = [];
    let skipped = 0;
    let unrecorded = 0;

    for (const row of rows.slice(0, maxRows)) {
      const message = buildMessage(row, depths, options, toolCounts);

      if (message === null) {
        skipped += 1;
        continue;
      }

      if (message === "unrecorded") {
        unrecorded += 1;
        continue;
      }

      messages.push(message);
    }

    // Session truncation wins: it limits which sessions the row cap is applied to.
    if (rows.length > maxRows && truncated === null) {
      truncated = "rows";
    }

    const userRows = db
      .prepare(`
      SELECT time_created
      FROM session_message
      WHERE type = 'user' AND session_id = ?
        AND time_created >= ? AND time_created <= ?
      ORDER BY time_created, id
      LIMIT ?
    `)
      .all(rootSessionId, options.fromMs, options.toMs, maxRows + 1);

    const userTurnsTruncated = userRows.length > maxRows;

    const userTexts = options.includeUserTexts
      ? readUserTexts(db, placeholders, ids)
      : undefined;

    return {
      messages,
      skipped,
      ...(unrecorded > 0 && { unrecorded }),
      truncated,
      ...(userTurnsTruncated
        ? { userTurnsTruncated: true as const }
        : {
            userMessageTimes: userRows
              .map((r) => r["time_created"])
              .filter(token),
          }),
      ...(userTexts !== undefined && { userTexts }),
    };
  } finally {
    db.close();
  }
};
