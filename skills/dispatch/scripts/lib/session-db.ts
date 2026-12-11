import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { errorMessage, nodeErrorCode } from "./fs-ext.ts";
import { isRecord, parseJson } from "./json.ts";
import type { JsonObject } from "./json.ts";
import { getSqlite } from "./sqlite.ts";
import { ToolError } from "./tool-error.ts";

export const SESSION_DB = "session.db";
export const SESSION_DB_VERSION = 1;

/** Milliseconds a connection waits on a lock held by another process before the call refuses `lock-held`. */
const BUSY_TIMEOUT_MS = 2000;

/** SQLite's `SQLITE_BUSY` result code; extended codes keep it in their low byte. */
const SQLITE_BUSY = 5;

export type SessionDbMode = "existing" | "create";

/** Opens and closes session databases; tests swap in an in-memory factory. */
export interface SessionDbFactory {
  exists: (session: string) => boolean;
  open: (session: string, mode: SessionDbMode) => DatabaseSync;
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

/** A stored ledger record the caller stamps with `seq` 1..n; this module never assigns `seq`. */
export type SeedRow = JsonObject & {
  seq: number;
  kind: string;
  key: string;
  by: string;
  at: string;
};

export interface SessionDbInit {
  manifest: JsonObject;
  records?: readonly SeedRow[];
}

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

const dbFile = (session: string) => path.join(session, SESSION_DB);

const unreadable = (message: string) =>
  new ToolError(2, "state-unreadable", message);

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

/** Installs `next` as the database factory; `null` restores the file factory. */
export const setSessionDbFactory = (next: SessionDbFactory | null) => {
  factory = next ?? fileSessionDbFactory;
};

export const sessionDbExists = (session: string) => factory.exists(session);

export const closeSessionDb = (db: DatabaseSync) => {
  factory.close(db);
};

// SECTION: error mapping

/** Whether `error` is SQLite's busy refusal; it reads the message only when the error carries no `errcode`. */
export const isBusy = (error: unknown) => {
  if (!isRecord(error)) {
    return false;
  }

  const { errcode, message } = error;

  if (typeof errcode === "number") {
    // oxlint-disable-next-line no-bitwise -- extended result codes keep the primary code in the low byte.
    return (errcode & 0xff) === SQLITE_BUSY;
  }

  return (
    errcode === undefined &&
    typeof message === "string" &&
    /database is locked/iu.test(message)
  );
};

/** The refusal for a version that this Dispatch cannot read, or null for the current version. */
export const schemaRefusal = (
  found: number,
  current = SESSION_DB_VERSION
): ToolError | null => {
  if (found === current) {
    return null;
  }

  if (found >= 1 && found < current) {
    return new ToolError(
      4,
      "legacy-session",
      `Session database version ${found} is older than version ${current}; start a new session.`
    );
  }

  return unreadable(
    found === 0
      ? "Session database has no schema version; it was never initialised."
      : `Session database version ${found} is newer than version ${current}; update Dispatch.`
  );
};

/** A `ToolError` passes; a busy error becomes `lock-held`; any other SQLite error becomes `state-unreadable`; the rest rethrow. */
const mapSqliteError = (error: unknown) => {
  if (error instanceof ToolError) {
    return error;
  }

  if (isBusy(error)) {
    return new ToolError(
      3,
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

/** The manifest row's parsed body, or undefined when the row is absent. */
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

/** Every ledger row in `seq` order with its stored record text, unparsed so the caller maps a bad row to its own refusal. */
export const ledgerRecords = (db: DatabaseSync) =>
  db
    .prepare("SELECT seq, record FROM ledger ORDER BY seq")
    .all()
    .map((row) => ({ seq: Number(row["seq"]), record: String(row["record"]) }));

export const insertLedgerRows = (
  tx: DatabaseSync,
  rows: readonly SeedRow[]
) => {
  requireTransaction(tx, "insertLedgerRows");

  const insert = tx.prepare(
    "INSERT INTO ledger(seq, kind, key, by, at, record) VALUES (?, ?, ?, ?, ?, ?)"
  );

  for (const row of rows) {
    insert.run(row.seq, row.kind, row.key, row.by, row.at, JSON.stringify(row));
  }
};

// SECTION: connections

const applySettings = (db: DatabaseSync) => {
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  db.exec("PRAGMA journal_mode = DELETE");
  db.exec("PRAGMA synchronous = FULL");
  db.exec("PRAGMA foreign_keys = ON");
};

const readUserVersion = (db: DatabaseSync) => {
  const version = db.prepare("PRAGMA user_version").get()?.["user_version"];

  if (typeof version !== "number") {
    throw unreadable("Session database schema version is unreadable.");
  }

  return version;
};

/** Opens an existing database with the shared settings; `refuse` judges the schema version, and a refusal closes the handle first. */
const connect = (
  session: string,
  refuse: (version: number) => ToolError | null
) =>
  mapped(() => {
    const db = factory.open(session, "existing");

    try {
      applySettings(db);

      const version = readUserVersion(db);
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

/** Opens an existing session database for the caller, who closes it with `closeSessionDb`; a refusal closes it first. */
export const openSessionDb = (session: string) =>
  connect(session, schemaRefusal).db;

/** Reads the schema version and, from version 1 on, the manifest body of any session database without a version refusal, so a caller can classify an older database; the handle closes before return. */
export const peekSessionDb = (session: string) => {
  const { db, version } = connect(session, () => null);

  try {
    return mapped(() => ({
      version,
      manifest: version >= 1 ? readManifestBody(db) : undefined,
    }));
  } finally {
    factory.close(db);
  }
};

/** Runs `fn` on a fresh connection without a transaction and closes it. */
export const readDb = <T>(session: string, fn: (db: DatabaseSync) => T) => {
  const db = openSessionDb(session);

  try {
    return mapped(() => fn(db));
  } finally {
    factory.close(db);
  }
};

const isThenable = (value: unknown) =>
  typeof value === "object" &&
  value !== null &&
  "then" in value &&
  typeof value.then === "function";

const rollback = (db: DatabaseSync) => {
  try {
    db.exec("ROLLBACK");
  } catch {
    // NOTE: the original failure explains the rollback; a failed rollback must not replace it.
  }
};

/** Runs `fn` in one `BEGIN IMMEDIATE` transaction and closes the connection; `fn` stays synchronous so no transaction spans an `await`. */
export const writeDb = <T>(session: string, fn: (tx: DatabaseSync) => T) => {
  const db = openSessionDb(session);

  try {
    // NOTE: `BEGIN` sits outside the rollback scope, so a busy `BEGIN` surfaces as busy, not as a failed rollback.
    mapped(() => {
      db.exec("BEGIN IMMEDIATE");
    });

    try {
      const result = fn(db);

      if (isThenable(result)) {
        throw new Error("writeDb callback must be synchronous");
      }

      db.exec("COMMIT");

      return result;
    } catch (error) {
      rollback(db);
      throw mapSqliteError(error);
    }
  } finally {
    factory.close(db);
  }
};

/** Creates `<dir>/session.db` with its schema, the manifest and the seed rows in one transaction; the caller removes the folder on failure. */
export const createSessionDb = (dir: string, init: SessionDbInit) => {
  mapped(() => {
    const db = factory.open(dir, "create");

    try {
      applySettings(db);
      db.exec("BEGIN IMMEDIATE");

      try {
        db.exec(SCHEMA);
        db.prepare("INSERT INTO manifest(id, body) VALUES (1, ?)").run(
          JSON.stringify(init.manifest)
        );

        insertLedgerRows(db, init.records ?? []);

        db.exec("COMMIT");
      } catch (error) {
        rollback(db);
        throw error;
      }
    } finally {
      factory.close(db);
    }
  });
};

// SECTION: docs

/** SQL condition for a literal key prefix: `substr` counts characters as SQLite does, and no character acts as a wildcard. */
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

/** Inserts the doc unless the key exists; returns the stored body either way. */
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

export const deleteDocs = (
  db: DatabaseSync,
  store: DocStore,
  prefix: string
) => {
  requireTransaction(db, "deleteDocs");

  return Number(
    db
      .prepare(`DELETE FROM docs WHERE store = ? AND ${PREFIX_MATCH}`)
      .run(store, prefix, prefix).changes
  );
};
