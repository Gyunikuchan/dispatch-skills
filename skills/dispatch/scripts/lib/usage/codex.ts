import path from "node:path";

import { isCount, row } from "../json.ts";
import type { JsonObject } from "../json.ts";
import { turnWith } from "./counters.ts";
import {
  lastRecordTime,
  mapCounters,
  note,
  readErrorReason,
  readFailed,
  readRoleTranscript,
  recordTime,
  storeRoot,
  transcriptRows,
} from "./read.ts";
import type { FieldMap } from "./read.ts";
import type {
  HostNotes,
  HostRole,
  HostUsageAdapter,
  HostUsageFs,
  ModelCall,
  StoreQuery,
  StoreRead,
} from "./store.ts";

const MODEL_ITEMS: ReadonlySet<unknown> = new Set([
  "reasoning",
  "function_call",
  "custom_tool_call",
  "local_shell_call",
  "web_search_call",
]);

/** The time of a `response_item` that the model produced; a whole second could put it before the start of the launch that owns it. */
const producedAt = (
  entry: JsonObject,
  payload: JsonObject | null | undefined
) => {
  const produced =
    payload?.["type"] === "message"
      ? payload["role"] === "assistant"
      : MODEL_ITEMS.has(payload?.["type"]);

  const time = produced ? recordTime(entry["timestamp"]) : undefined;

  return time?.wholeSecond ? undefined : time?.atMs;
};

/** The parent thread that the first record names; undefined when the file is no subagent's. */
const parentIdOf = (first: JsonObject | null | undefined) => {
  const payload = row(first?.["payload"]);
  const parentId = payload?.["parent_thread_id"];

  return first?.["type"] === "session_meta" &&
    payload?.["thread_source"] === "subagent" &&
    typeof parentId === "string" &&
    parentId
    ? parentId
    : undefined;
};

const sessionsRoot = (query: Pick<StoreQuery, "storeDir" | "env" | "home">) =>
  path.join(
    storeRoot(query, "codex", path.join(query.home, ".codex")),
    "sessions"
  );

/** The `<year>/<month>/<day>` folders that hold the rollouts, in the order of `list`. */
const dayFolders = (root: string, list: (dir: string) => string[]) =>
  list(root)
    .filter((y) => /^\d{4}$/u.test(y))
    .flatMap((y) =>
      list(path.join(root, y))
        .filter((m) => /^\d{2}$/u.test(m))
        .flatMap((m) =>
          list(path.join(root, y, m))
            .filter((d) => /^\d{2}$/u.test(d))
            .map((d) => ({
              dir: path.join(root, y, m, d),
              date: `${y}-${m}-${d}`,
            }))
        )
    );

// oxlint-disable-next-line eslint/complexity -- temporal session replay mirrors the JSONL schema; refactor deferred to avoid behavior drift.
const readCodexStore = (query: StoreQuery, fs: HostUsageFs) => {
  const notes: HostNotes = {};
  const calls: ModelCall[] = [];

  const result: StoreRead = {
    calls,
    notes,
  };

  const failedLists = new Set<string>();

  const list = (dir: string, role: HostRole) => {
    try {
      return fs.list(dir);
    } catch (error) {
      failedLists.add(dir);
      readFailed(result, role, readErrorReason(error));

      return [];
    }
  };

  const stat = (file: string, role: HostRole) => {
    try {
      const info = fs.stat(file);

      if (!info) {
        readFailed(result, role, "read-error:ENOENT");
      }

      return info;
    } catch (error) {
      readFailed(result, role, readErrorReason(error));

      return null;
    }
  };

  const dirs = dayFolders(sessionsRoot(query), (dir) => list(dir, "host"));

  const rolloutsIn = (
    days: typeof dirs,
    role: HostRole,
    keep: (id: string) => boolean
  ) =>
    days.flatMap(({ dir, date }) =>
      list(dir, role).flatMap((name): File[] => {
        const id = pattern.exec(name)?.[1];

        if (id === undefined || !keep(id)) {
          return [];
        }

        const file = path.join(dir, name);
        const info = stat(file, role);

        return [
          {
            file,
            id,
            mtime: info?.mtimeMs ?? query.startMs,
            date,
            failed: !info,
          },
        ];
      })
    );

  const hosts = rolloutsIn(dirs, "host", (id) => id === query.sessionId);

  if (failedLists.size) {
    return result;
  }

  const sortedHosts = hosts.toSorted((a, b) => a.file.localeCompare(b.file));
  const [earliest] = sortedHosts;

  if (!earliest) {
    return {
      ...result,
      unavailable: result.unavailable ?? "host id file missing",
    };
  }

  const seen = new Set<number>();
  const userMessages: number[] = [];
  const acceptedDepths = new Map<string, number>([[query.sessionId, 0]]);

  // oxlint-disable-next-line eslint/complexity -- line-event classifier has one branch per recorded Codex event type; refactor deferred.
  const parseLines = (
    rows: Iterable<JsonObject | null | undefined>,
    role: HostRole,
    depth: number,
    totals: Set<number>,
    actor: string
  ) => {
    let model = "";
    let effort: string | null = null;
    let hasResponseItems = false;
    let pendingToolCalls = 0;
    let firstAtMs: number | undefined;
    const fileCalls: ModelCall[] = [];

    for (const entry of rows) {
      if (entry === undefined) {
        note(notes, role, "unparsed lines");
        continue;
      }

      if (!entry) {
        continue;
      }

      const payload = row(entry["payload"]);

      if (entry["type"] === "turn_context") {
        model = typeof payload?.["model"] === "string" ? payload["model"] : "";
        effort =
          typeof payload?.["effort"] === "string" ? payload["effort"] : null;
        // An item of a turn that ended without a count must not date the next turn, which a later launch can own.
        firstAtMs = undefined;
        continue;
      }

      if (entry["type"] === "response_item") {
        hasResponseItems = true;
        firstAtMs ??= producedAt(entry, payload);

        if (
          payload?.["type"] === "function_call" ||
          payload?.["type"] === "custom_tool_call"
        ) {
          pendingToolCalls += 1;
        }

        continue;
      }

      if (entry["type"] !== "event_msg" || !payload) {
        continue;
      }

      const time = recordTime(entry["timestamp"]);

      if (payload["type"] === "user_message") {
        if (time && role === "host") {
          userMessages.push(time.atMs);
        }

        continue;
      }

      if (payload["type"] !== "token_count") {
        continue;
      }

      const info = row(payload["info"]);
      const total = row(info?.["total_token_usage"])?.["total_tokens"];

      const counts = mapCounters(info?.["last_token_usage"], CODEX_FIELDS);

      if (!isCount(total) || !counts || !time || !model) {
        note(notes, role, "unparsed lines");
        continue;
      }

      if (totals.has(total)) {
        continue;
      }

      totals.add(total);
      const toolCalls = pendingToolCalls;
      pendingToolCalls = 0;

      fileCalls.push({
        ...counts,
        role,
        model,
        effort,
        depth,
        ...time,
        ...(firstAtMs !== undefined && { firstAtMs }),
        ...turnWith(toolCalls),
        responseActor: actor,
      });

      firstAtMs = undefined;
    }

    for (const call of fileCalls) {
      if (!hasResponseItems) {
        delete call.toolCalls;
        delete call.toolTurns;
      }

      calls.push(call);
    }
  };

  for (const { file, id, failed } of sortedHosts) {
    const text = failed
      ? undefined
      : readRoleTranscript(fs, file, result, "host");

    if (text === undefined) {
      break;
    }

    parseLines(transcriptRows(text), "host", 0, seen, id);
  }

  // No record at all is read as unknown, not as 0 turns.
  if (userMessages.length > 0) {
    result.userMessages = userMessages;
  }

  const end = new Date(query.endMs + 86_400_000).toISOString().slice(0, 10);

  const candidates = rolloutsIn(
    dirs.filter(({ date }) => date >= earliest.date && date <= end),
    "subagent",
    (id) => id !== query.sessionId
  );

  if (failedLists.size) {
    return result;
  }

  const sorted = candidates.toSorted((a, b) => b.file.localeCompare(a.file));

  // Unknown mtimes count as live so incomplete history remains visible.
  const liveIds = new Set(
    sorted.filter((f) => f.mtime >= query.startMs).map((f) => f.id)
  );

  const incomplete = new Set<string>();

  const childSeen = new Map<string, Set<number>>();
  const parentIds = new Map<File, string>();

  const readChild = (f: File): "accepted" | "waits" | "failed" => {
    const knownParentId = parentIds.get(f);

    if (knownParentId !== undefined && !acceptedDepths.has(knownParentId)) {
      return "waits";
    }

    const text = f.failed
      ? undefined
      : readRoleTranscript(fs, f.file, result, "subagent");

    const rows = transcriptRows(text ?? "");
    const first = rows.next();

    if (first.done === true) {
      return "failed";
    }

    if (first.value === undefined) {
      note(notes, "subagent", "unparsed lines");
    }

    const parentId = parentIdOf(first.value);

    if (parentId === undefined) {
      return "failed";
    }

    const parentDepth = acceptedDepths.get(parentId);

    if (parentDepth === undefined) {
      parentIds.set(f, parentId);

      return "waits";
    }

    const totals = childSeen.get(f.id) ?? new Set<number>();
    childSeen.set(f.id, totals);
    acceptedDepths.set(f.id, parentDepth + 1);
    parseLines(rows, "subagent", parentDepth + 1, totals, f.id);

    return "accepted";
  };

  let queue = sorted.filter((f) => liveIds.has(f.id)).toReversed();
  let accepted = true;

  // A parent's file can sort after its child's, so a file whose parent is not accepted yet waits for the next round.
  while (accepted) {
    const waiting: File[] = [];
    const waitingIds = new Set<string>();
    accepted = false;

    for (const f of queue) {
      // Failed history blocks later files of the same thread.
      if (incomplete.has(f.id)) {
        continue;
      }

      const outcome = waitingIds.has(f.id) ? "waits" : readChild(f);

      if (outcome === "accepted") {
        accepted = true;
      } else if (outcome === "waits") {
        waiting.push(f);
        waitingIds.add(f.id);
      } else {
        incomplete.add(f.id);
      }
    }

    queue = waiting;
  }

  return {
    ...result,
    agents: [...acceptedDepths.keys()].slice(1).map((id) => ({ id })),
  };
};

const pattern =
  /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-(?<rg1>.+)\.jsonl(?:\.zst)?$/u;

interface File {
  file: string;
  id: string;
  mtime: number;
  date: string;
  failed: boolean;
}

/** A resumed thread can continue in a new rollout, so the newest file with a compaction holds the last one. */
const lastCodexCompaction: HostUsageAdapter["lastCompaction"] = (
  session,
  fs
) => {
  const files = dayFolders(sessionsRoot(session), fs.list)
    .flatMap(({ dir }) =>
      fs
        .list(dir)
        .filter((name) => pattern.exec(name)?.[1] === session.sessionId)
        .map((name) => path.join(dir, name))
    )
    .toSorted((a, b) => b.localeCompare(a));

  for (const file of files) {
    const stored = fs.read(file);
    const data = file.endsWith(".zst") ? fs.decompress?.(stored) : stored;

    const time =
      data &&
      lastRecordTime(data, "compacted", (record) =>
        record["type"] === "compacted" ? record["timestamp"] : undefined
      );

    if (typeof time === "number") {
      return time;
    }
  }

  return null;
};

export const codex: HostUsageAdapter = {
  read: readCodexStore,
  lastCompaction: lastCodexCompaction,
};

/** Shared by rollout `token_count` events and `turn.completed`. */
export const CODEX_FIELDS: FieldMap = {
  input: "input_tokens",
  output: "output_tokens",
  cacheRead: "cached_input_tokens",
  reasoning: "reasoning_output_tokens",
  inputHolds: ["cacheRead"],
};
