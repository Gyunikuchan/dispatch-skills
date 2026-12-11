import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { setSessionDbFactory } from "../../skills/dispatch/scripts/lib/session-db.ts";
import type { SessionDbFactory } from "../../skills/dispatch/scripts/lib/session-db.ts";
import { getSqlite } from "../../skills/dispatch/scripts/lib/sqlite.ts";
import { ToolError } from "../../skills/dispatch/scripts/lib/tool-error.ts";

// Windows paths compare lowercased, as on a case-insensitive file system.
const keyOf = (session: string) =>
  process.platform === "win32"
    ? path.resolve(session).toLowerCase()
    : path.resolve(session);

/** One in-memory database per session path; `dispose` closes every database. */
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

  const dispose = () => {
    for (const db of databases.values()) {
      db.close();
    }

    databases.clear();
  };

  return { factory, dispose };
};

/** Routes session databases to memory until the returned restore runs. */
export const useMemorySessionDb = () => {
  const { factory, dispose } = memorySessionDbFactory();

  setSessionDbFactory(factory);

  return () => {
    setSessionDbFactory(null);
    dispose();
  };
};
