import { opencodeDbPath, readOpencodeMessages } from "./opencode-db.ts";
import { fitsBudget, readErrorReason } from "./read.ts";
import type { HostNotes, HostUsageAdapter } from "./store.ts";

export const opencode: HostUsageAdapter = {
  treeStore: true,
  read(query, fs) {
    const notes: HostNotes = {};

    if (!fitsBudget(query.budget, 0, notes, "host")) {
      return { calls: [], notes };
    }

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
};
