import {
  lastOpencodeCompaction,
  opencodeDbPath,
  readOpencodeMessages,
} from "./opencode-db.ts";
import { readErrorReason } from "./read.ts";
import type { HostUsageAdapter } from "./store.ts";

export const opencode: HostUsageAdapter = {
  treeStore: true,
  read(query, fs) {
    try {
      return fs.readDb(opencodeDbPath(query.home, query.env), (db) =>
        readOpencodeMessages(db, query.sessionId, {
          fromMs: query.startMs,
          toMs: query.endMs,
        })
      );
    } catch (error) {
      return { calls: [], unavailable: readErrorReason(error) };
    }
  },
  lastCompaction: ({ sessionId, home, env }, fs) =>
    fs.readDb(opencodeDbPath(home, env), (db) =>
      lastOpencodeCompaction(db, sessionId)
    ),
};
