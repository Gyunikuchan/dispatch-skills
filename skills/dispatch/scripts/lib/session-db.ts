import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { errorMessage, nodeErrorCode } from "./fs-ext.ts";
import { isRecord, parseJson } from "./json.ts";
import type { JsonObject } from "./json.ts";
import { getSqlite } from "./sqlite.ts";
import { ToolError } from "./tool-error.ts";

export const SESSION_DB = "session.db";
export const SESSION_DB_VERSION = 4;

/** Milliseconds a connection waits on a lock held by another process before the call refuses `lock-held`. */
const BUSY_TIMEOUT_MS = 2000;

/** SQLite's `SQLITE_BUSY` result code; extended codes keep it in their low byte. */
const SQLITE_BUSY = 5;

/** Tests swap in an in-memory factory. */
export interface SessionDbFactory {
  exists: (session: string) => boolean;
  open: (session: string, mode: "existing" | "create") => DatabaseSync;
  close: (db: DatabaseSync) => void;
}

const DOC_STORES = [
  "quota",
  "dead_cli",
  "empty_output",
  "build_cache",
  "diagnostics",
] as const;

export type DocStore = (typeof DOC_STORES)[number];

/** The caller stamps `seq` 1..n; this module never assigns it. */
export type SeedRow = JsonObject & {
  seq: number;
  kind: string;
  key: string;
  by: string;
  at: string;
};

const SCHEMA = [
  "CREATE TABLE ledger(seq INTEGER PRIMARY KEY, kind TEXT NOT NULL, key TEXT NOT NULL UNIQUE, by TEXT NOT NULL, at TEXT NOT NULL, record TEXT NOT NULL)",
  "CREATE VIEW ledger_rows AS SELECT seq, kind, key, by, at, json_extract(record, '$.data') AS data FROM ledger",
  "CREATE TABLE manifest(id INTEGER PRIMARY KEY CHECK (id = 1), body TEXT NOT NULL)",
  "CREATE TABLE docs(store TEXT NOT NULL, key TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (store, key))",
  ...DOC_STORES.map(
    (store) =>
      `CREATE VIEW ${store} AS SELECT key, body FROM docs WHERE store = '${store}'`
  ),
  "CREATE TABLE leases(name TEXT PRIMARY KEY, pid INTEGER NOT NULL, host TEXT NOT NULL, at TEXT NOT NULL)",
  `PRAGMA user_version = ${SESSION_DB_VERSION}`,
].join(";\n");

const applySettings = (db: DatabaseSync) => {
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  db.exec("PRAGMA journal_mode = DELETE");
  db.exec("PRAGMA synchronous = FULL");
  db.exec("PRAGMA foreign_keys = ON");
};

const dbFile = (session: string) => path.join(session, SESSION_DB);

const unreadable = (message: string) =>
  new ToolError("state-unreadable", message);

// SECTION: factories

export const fileSessionDbFactory: SessionDbFactory = {
  exists: (session) => fs.existsSync(dbFile(session)),
  open: (session, mode) => {
    const file = dbFile(session);

    // NOTE: `new DatabaseSync` creates a missing file, so the check comes first.
    if (mode === "existing" && !fs.existsSync(file)) {
      throw unreadable(
        `Session database ${file} is missing; start a new session.`
      );
    }

    return new (getSqlite().DatabaseSync)(file);
  },
  close: (db) => {
    db.close();
  },
};

let factory = fileSessionDbFactory;

export const setSessionDbFactory = (next: SessionDbFactory | null) => {
  factory = next ?? fileSessionDbFactory;
};

export const sessionDbExists = (session: string) => factory.exists(session);

// SECTION: error mapping

/** Reads the message only when the error carries no `errcode`. */
export const isBusy = (error: unknown) => {
  if (!isRecord(error)) {
    return false;
  }

  const { errcode, message } = error;

  return typeof errcode === "number"
    ? // oxlint-disable-next-line no-bitwise -- extended result codes keep the primary code in the low byte.
      (errcode & 0xff) === SQLITE_BUSY
    : errcode === undefined &&
        typeof message === "string" &&
        /database is locked/iu.test(message);
};

export const schemaRefusal = (found: number): ToolError | null => {
  if (found === SESSION_DB_VERSION) {
    return null;
  }

  if (found >= 1 && found < SESSION_DB_VERSION) {
    return new ToolError(
      "legacy-session",
      `Session database version ${found} is older than version ${SESSION_DB_VERSION}; start a new session.`
    );
  }

  return unreadable(
    found === 0
      ? "Session database has no schema version; it was never initialised."
      : `Session database version ${found} is newer than version ${SESSION_DB_VERSION}; update Dispatch.`
  );
};

const mapSqliteError = (error: unknown) => {
  if (error instanceof ToolError) {
    return error;
  }

  if (isBusy(error)) {
    return new ToolError(
      "lock-held",
      `Session database stayed busy past ${BUSY_TIMEOUT_MS} ms; another Dispatch process holds it. Retry the action.`
    );
  }

  if (nodeErrorCode(error) === "ERR_SQLITE_ERROR") {
    return unreadable(`Session database error: ${errorMessage(error)}`);
  }

  return error;
};

const mapped = <T>(fn: () => T) => {
  try {
    return fn();
  } catch (error) {
    throw mapSqliteError(error);
  }
};

// SECTION: manifest and ledger

const requireTransaction = (db: DatabaseSync, operation: string) => {
  if (!db.isTransaction) {
    throw new Error(`${operation} runs only inside a writeDb transaction`);
  }
};

export const readManifestBody = (db: DatabaseSync) => {
  const body = db.prepare("SELECT body FROM manifest WHERE id = 1").get()?.[
    "body"
  ];

  return typeof body === "string" ? parseJson(body) : undefined;
};

export const writeManifestBody = (tx: DatabaseSync, body: JsonObject) => {
  requireTransaction(tx, "writeManifestBody");
  tx.prepare("UPDATE manifest SET body = ? WHERE id = 1").run(
    JSON.stringify(body)
  );
};

/** Unparsed, so the caller maps a bad row to its own refusal. */
export const ledgerRecords = (db: DatabaseSync) =>
  db
    .prepare("SELECT seq, record FROM ledger ORDER BY seq")
    .all()
    .map((row) => ({ seq: Number(row["seq"]), record: String(row["record"]) }));

/** One indexed read tells a cached fold whether the ledger moved. */
export const lastSeq = (session: string) =>
  readDb(session, (db) =>
    Number(db.prepare("SELECT MAX(seq) AS seq FROM ledger").get()?.["seq"] ?? 0)
  );

/** `freedKeys` holds, by seq, the `key` column of a row whose own key a dropped row already holds there; the record keeps its plain key. */
export const insertLedgerRows = (
  tx: DatabaseSync,
  rows: readonly SeedRow[],
  freedKeys: ReadonlyMap<number, string> = new Map()
) => {
  requireTransaction(tx, "insertLedgerRows");

  const insert = tx.prepare(
    "INSERT INTO ledger(seq, kind, key, by, at, record) VALUES (?, ?, ?, ?, ?, ?)"
  );

  for (const row of rows) {
    insert.run(
      row.seq,
      row.kind,
      freedKeys.get(row.seq) ?? row.key,
      row.by,
      row.at,
      JSON.stringify(row)
    );
  }
};

// SECTION: connections

const closing = <T>(db: DatabaseSync, fn: (db: DatabaseSync) => T) => {
  try {
    return mapped(() => fn(db));
  } finally {
    factory.close(db);
  }
};

const connect = (
  session: string,
  refuse: (version: number) => ToolError | null
) =>
  mapped(() => {
    const db = factory.open(session, "existing");

    try {
      applySettings(db);

      const version = db.prepare("PRAGMA user_version").get()?.["user_version"];

      if (typeof version !== "number") {
        throw unreadable("Session database schema version is unreadable.");
      }

      const refusal = refuse(version);

      if (refusal) {
        throw refusal;
      }

      return { db, version };
    } catch (error) {
      factory.close(db);
      throw error;
    }
  });

const openSessionDb = (session: string) => connect(session, schemaRefusal).db;

/** No version refusal, so a caller can classify an older database. */
export const peekSessionDb = (session: string) => {
  const { db, version } = connect(session, () => null);

  return closing(db, () => ({
    version,
    manifest: version >= 1 ? readManifestBody(db) : undefined,
  }));
};

export const readDb = <T>(session: string, fn: (db: DatabaseSync) => T) =>
  closing(openSessionDb(session), fn);

const isThenable = (value: unknown) =>
  typeof value === "object" &&
  value !== null &&
  "then" in value &&
  typeof value.then === "function";

/** `fn` stays synchronous so no transaction spans an `await`. */
const transact = <T>(db: DatabaseSync, fn: (tx: DatabaseSync) => T) => {
  // NOTE: `BEGIN` sits outside the rollback scope, so a busy `BEGIN` surfaces as busy, not as a failed rollback.
  db.exec("BEGIN IMMEDIATE");

  try {
    const result = fn(db);

    if (isThenable(result)) {
      throw new Error("writeDb callback must be synchronous");
    }

    db.exec("COMMIT");

    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // NOTE: the original failure explains the rollback; a failed rollback must not replace it.
    }

    throw error;
  }
};

export const writeDb = <T>(session: string, fn: (tx: DatabaseSync) => T) =>
  closing(openSessionDb(session), (db) => transact(db, fn));

/** The caller removes the folder on failure. */
export const createSessionDb = (
  dir: string,
  init: { manifest: JsonObject; records?: readonly SeedRow[] }
) => {
  mapped(() => {
    closing(factory.open(dir, "create"), (db) => {
      applySettings(db);

      transact(db, () => {
        db.exec(SCHEMA);
        db.prepare("INSERT INTO manifest(id, body) VALUES (1, ?)").run(
          JSON.stringify(init.manifest)
        );

        insertLedgerRows(db, init.records ?? []);
      });
    });
  });
};

// SECTION: docs

/** `substr` counts characters as SQLite does, and no character acts as a wildcard. */
const PREFIX_MATCH = "substr(key, 1, length(?)) = ?";

export const getDoc = (db: DatabaseSync, store: DocStore, key: string) => {
  const body = db
    .prepare("SELECT body FROM docs WHERE store = ? AND key = ?")
    .get(store, key)?.["body"];

  return typeof body === "string" ? parseJson(body) : undefined;
};

export const putDoc = (
  db: DatabaseSync,
  store: DocStore,
  key: string,
  body: unknown
) => {
  requireTransaction(db, "putDoc");
  db.prepare(
    "INSERT INTO docs(store, key, body) VALUES (?, ?, ?) ON CONFLICT(store, key) DO UPDATE SET body = excluded.body"
  ).run(store, key, JSON.stringify(body));
};

/** Returns the stored body either way. */
export const putDocOnce = (
  db: DatabaseSync,
  store: DocStore,
  key: string,
  body: unknown
) => {
  requireTransaction(db, "putDocOnce");

  const { changes } = db
    .prepare(
      "INSERT INTO docs(store, key, body) VALUES (?, ?, ?) ON CONFLICT(store, key) DO NOTHING"
    )
    .run(store, key, JSON.stringify(body));

  return { inserted: Number(changes) > 0, body: getDoc(db, store, key) };
};

export const listDocs = (db: DatabaseSync, store: DocStore, prefix: string) =>
  db
    .prepare(
      `SELECT key, body FROM docs WHERE store = ? AND ${PREFIX_MATCH} ORDER BY key`
    )
    .all(store, prefix, prefix)
    .map((row) => ({
      key: String(row["key"]),
      body: parseJson(String(row["body"])),
    }));
