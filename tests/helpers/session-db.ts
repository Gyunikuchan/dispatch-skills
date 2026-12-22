import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

import {
  fileSessionDbFactory,
  setSessionDbFactory,
} from "../../skills/dispatch/scripts/lib/session-db.ts";
import type { SessionDbFactory } from "../../skills/dispatch/scripts/lib/session-db.ts";
import { getSqlite } from "../../skills/dispatch/scripts/lib/sqlite.ts";
import { ToolError } from "../../skills/dispatch/scripts/lib/tool-error.ts";

// Read once: a test that fakes `process.platform` later must still find the databases it opened.
const FOLD_CASE = process.platform === "win32";

// A created path and its real path name one database; Windows paths compare lowercased, as on a case-insensitive file system.
const keyOf = (session: string) => {
  let resolved = path.resolve(session);

  try {
    resolved = fs.realpathSync.native(resolved);
  } catch {
    // NOTE: a path that does not exist yet keeps its resolved form.
  }

  return FOLD_CASE ? resolved.toLowerCase() : resolved;
};

const isInside = (root: string, key: string) => {
  const relative = path.relative(keyOf(root), key);

  return (
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
};

/** The file factory with a 1 ms busy timeout, so a lock-held test does not wait out the production timeout. */
export const impatientFileSessionDbFactory: SessionDbFactory = {
  ...fileSessionDbFactory,
  open: (session, mode) => {
    const db = fileSessionDbFactory.open(session, mode);
    const exec = db.exec.bind(db);

    db.exec = (sql) => {
      exec(
        sql.startsWith("PRAGMA busy_timeout") ? "PRAGMA busy_timeout = 1" : sql
      );
    };

    return db;
  },
};

/** One in-memory database per session path; `drop` closes the databases under one root and `dispose` closes every database. */
export const memorySessionDbFactory = () => {
  const databases = new Map<string, DatabaseSync>();

  const factory: SessionDbFactory = {
    exists: (session) => databases.has(keyOf(session)),
    open: (session, mode) => {
      const key = keyOf(session);
      const existing = databases.get(key);

      if (existing) {
        return existing;
      }

      if (mode === "existing") {
        throw new ToolError(
          2,
          "state-unreadable",
          `Session database for ${session} is missing; start a new session.`
        );
      }

      const created = new (getSqlite().DatabaseSync)(":memory:");

      databases.set(key, created);

      return created;
    },
    close: () => {
      // NOTE: kept open until dispose.
    },
  };

  const drop = (root: string) => {
    for (const [key, db] of databases) {
      if (isInside(root, key)) {
        db.close();
        databases.delete(key);
      }
    }
  };

  const dispose = () => {
    for (const db of databases.values()) {
      db.close();
    }

    databases.clear();
  };

  return { factory, drop, dispose };
};

let shared:
  | { memory: ReturnType<typeof memorySessionDbFactory>; users: number }
  | undefined;

/** Routes session databases to one shared in-memory factory while any user holds it; the returned restore drops the databases under `root` (all of them when omitted), and the last restore brings back the file factory. */
export const useMemorySessionDb = (root?: string) => {
  if (shared === undefined) {
    shared = { memory: memorySessionDbFactory(), users: 0 };
    setSessionDbFactory(shared.memory.factory);
  }

  const current = shared;
  let released = false;

  current.users += 1;

  return () => {
    if (released) {
      return;
    }

    released = true;
    current.users -= 1;

    if (current.users > 0) {
      if (root !== undefined) {
        current.memory.drop(root);
      }

      return;
    }

    setSessionDbFactory(null);
    current.memory.dispose();
    shared = undefined;
  };
};
