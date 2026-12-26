import { turnWith } from "./counters.ts";
import { opencodeDbPath, readOpencodeMessages } from "./opencode-db.ts";
import type { OpencodeMessage, OpencodeRead } from "./opencode-db.ts";
import { note, readErrorReason } from "./read.ts";
import type { HostNotes, HostUsageAdapter, ModelCall } from "./store.ts";

const callOf = ({
  sessionId,
  createdMs,
  model,
  toolCalls,
  compaction,
  ...counts
}: OpencodeMessage): ModelCall => ({
  ...counts,
  role: counts.depth === 0 ? "host" : "subagent",
  responseActor: sessionId,

  // An empty model fails the report gates and renders as `—`.
  model: model ?? "",
  atMs: createdMs,
  ...(compaction
    ? { skip: "other-context" as const }
    : { turns: 1, ...(toolCalls !== undefined && turnWith(toolCalls)) }),
});

const gapsOf = (read: OpencodeRead) => {
  const notes: HostNotes = {};

  // The reader sums skipped and unrecorded messages across the root and its descendants without a role split.
  if (read.skipped > 0) {
    note(notes, "host", "unparsed lines", read.skipped);
  }

  if (read.unrecorded !== undefined) {
    note(notes, "host", "unrecorded steps", read.unrecorded);
  }

  if (read.truncated === "rows") {
    note(notes, "host", "read budget reached");
  }

  if (read.truncated === "sessions") {
    note(notes, "subagent", "too many candidates");
  }

  return notes;
};

export const opencode: HostUsageAdapter = {
  treeStore: true,
  read(query, fs) {
    if (query.budget.remaining <= 0) {
      return {
        calls: [],
        notes: { host: { "read budget reached": 1 } },
      };
    }

    let read: OpencodeRead;

    try {
      read = fs.readDb(opencodeDbPath(query.home, query.env), (db) =>
        readOpencodeMessages(db, query.sessionId, {
          fromMs: query.startMs,
          toMs: query.endMs,
        })
      );
    } catch (error) {
      return { calls: [], unavailable: readErrorReason(error) };
    }

    const notes = gapsOf(read);

    const descendants = new Set(
      read.messages.flatMap(({ depth, sessionId }) =>
        depth > 0 ? [sessionId] : []
      )
    );

    return {
      calls: read.messages.map(callOf),
      // Skipped, unrecorded or row-capped messages can come from any session in the query.
      ...(notes.host && { limited: true }),
      ...(read.userMessageTimes && { userMessages: read.userMessageTimes }),
      agents: [...descendants].map((id) => ({
        id,
        launchPrompt: read.userTexts.get(id),
      })),
      notes,
    };
  },
};
