import { responseBasis } from "../platform-registry.ts";
import {
  opencodeDataDir,
  opencodeDbPath,
  readOpencodeMessages,
} from "./opencode-db.ts";
import type { OpencodeMessage, OpencodeRead } from "./opencode-db.ts";
import { note, readErrorReason } from "./read.ts";
import type { HostNotes, HostUsageAdapter, ModelCall } from "./rows.ts";

/** OpenCode counts reasoning tokens apart from output. */
const REASONING_IN_OUTPUT = false;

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

  // Empty parts fail the report gates and render as `—` without another label.
  model: model ?? "",
  atMs: createdMs,
  reasoningInOutput: REASONING_IN_OUTPUT,
  turns: compaction ? 0 : 1,
  ...(compaction && {
    toolCalls: 0,
    toolTurns: 0,
    skipResponse: true as const,
  }),
  ...(toolCalls !== undefined && {
    toolCalls,
    toolTurns: toolCalls > 0 ? 1 : 0,
  }),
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
  storeRoot: opencodeDataDir,
  treeStore: true,
  read(query, fs) {
    const response = { basis: responseBasis("opencode") };

    if (query.budget.remaining <= 0) {
      return {
        calls: [],
        response,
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
      return { calls: [], response, unavailable: readErrorReason(error) };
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
      response: { ...response, ...(notes.host && { limited: true }) },
      ...(read.userMessageTimes && { userMessages: read.userMessageTimes }),
      agents: [...descendants].map((id) => ({
        id,
        launchPrompt: read.userTexts.get(id),
      })),
      notes,
    };
  },
};
