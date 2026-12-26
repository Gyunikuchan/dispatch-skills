import path from "node:path";

import { hasText, isCount, row } from "../json.ts";
import type { JsonObject } from "../json.ts";
import { storeEnv } from "../platform-registry.ts";
import { turnWith } from "./counters.ts";
import type { Counters } from "./counters.ts";
import {
  MAX_DESCENDANTS,
  mapCounters,
  note,
  readErrorReason,
  readFailed,
  readRoleTranscript,
  recordTime,
  transcriptRows,
} from "./read.ts";
import type { FieldMap } from "./read.ts";
import { readGap } from "./store.ts";
import type {
  HostNotes,
  HostRole,
  HostUsageAdapter,
  HostUsageFs,
  ModelCall,
  StoreQuery,
  StoreRead,
} from "./store.ts";

const codexStoreRoot = (home: string, env: StoreQuery["env"]) => {
  const codexHome = env(storeEnv("codex"));

  return hasText(codexHome) ? codexHome : path.join(home, ".codex");
};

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

// oxlint-disable-next-line eslint/complexity -- temporal session replay mirrors the JSONL schema; refactor deferred to avoid behavior drift.
const readCodexStore = (query: StoreQuery, fs: HostUsageFs) => {
  const notes: HostNotes = {};
  const calls: ModelCall[] = [];

  const result: StoreRead = {
    calls,
    notes,
  };

  const root = path.join(codexStoreRoot(query.home, query.env), "sessions");

  const dirs: { dir: string; date: string }[] = [];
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

  for (const y of list(root, "host").filter((x) => /^\d{4}$/u.test(x))) {
    for (const m of list(path.join(root, y), "host").filter((x) =>
      /^\d{2}$/u.test(x)
    )) {
      for (const d of list(path.join(root, y, m), "host").filter((x) =>
        /^\d{2}$/u.test(x)
      )) {
        dirs.push({ dir: path.join(root, y, m, d), date: `${y}-${m}-${d}` });
      }
    }
  }

  const hosts: File[] = [];

  for (const { dir, date } of dirs) {
    for (const name of list(dir, "host")) {
      const match = pattern.exec(name);

      if (!match || match[1] !== query.sessionId) {
        continue;
      }

      const file = path.join(dir, name);
      const info = stat(file, "host");
      hosts.push({
        file,
        id: match[1],
        mtime: info?.mtimeMs ?? query.startMs,
        date,
        failed: !info,
      });
    }
  }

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

  interface Deferred {
    f: File;
    parentId: string;
  }

  const deferred: Deferred[] = [];
  const deferredIds = new Set<string>();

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

      if (
        !isCount(total) ||
        !counts ||
        (counts.cacheRead ?? 0) > counts.input ||
        !time ||
        !model
      ) {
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
        ...uncachedInput(counts),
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

  const read = (
    f: File,
    role: HostRole,
    totals: Set<number>,
    verify: boolean,
    forcedDepth?: number
  ) => {
    try {
      const text = readRoleTranscript(
        fs,
        f.file,
        query.budget,
        result,
        role,
        "unverified candidates"
      );

      if (text === undefined) {
        return false;
      }

      const rows = transcriptRows(text);

      if (!verify) {
        parseLines(rows, role, forcedDepth ?? 0, totals, f.id);

        return true;
      }

      // The first record must be the subagent's session_meta; `parseLines` reads the rest.
      const first = rows.next();

      if (first.done === true) {
        return false;
      }

      const entry = first.value;

      if (entry === undefined) {
        note(notes, role, "unparsed lines");

        return false;
      }

      const payload = row(entry?.["payload"]);
      const parentId = payload?.["parent_thread_id"];

      if (
        entry?.["type"] !== "session_meta" ||
        payload?.["thread_source"] !== "subagent" ||
        typeof parentId !== "string" ||
        !parentId
      ) {
        return false;
      }

      const parentDepth = acceptedDepths.get(parentId);

      if (parentDepth === undefined || deferredIds.has(f.id)) {
        deferredIds.add(f.id);
        deferred.push({ f, parentId });

        return true;
      }

      const depth = parentDepth + 1;
      acceptedDepths.set(f.id, depth);
      parseLines(rows, role, depth, totals, f.id);

      return true;
    } catch (error) {
      readFailed(result, role, readErrorReason(error));

      return false;
    }
  };

  for (const host of sortedHosts) {
    if (host.failed === true || !read(host, "host", seen, false)) {
      break;
    }

    if (readGap(notes, "host") === "stopped") {
      return result;
    }
  }

  if (readGap(notes, "host") === "stopped") {
    return result;
  }

  // No record at all is read as unknown, not as 0 turns.
  if (userMessages.length > 0) {
    result.userMessages = userMessages;
  }

  const end = new Date(query.endMs + 86_400_000).toISOString().slice(0, 10);
  const candidates: File[] = [];

  for (const { dir, date } of dirs) {
    if (date < earliest.date || date > end) {
      continue;
    }

    for (const name of list(dir, "subagent")) {
      const id = pattern.exec(name)?.[1];

      if (id === undefined || id === query.sessionId) {
        continue;
      }

      const file = path.join(dir, name);
      const info = stat(file, "subagent");
      candidates.push({
        file,
        id,
        mtime: info?.mtimeMs ?? query.startMs,
        date,
        failed: !info,
      });
    }
  }

  if (failedLists.size) {
    return result;
  }

  const sorted = candidates.toSorted((a, b) => b.file.localeCompare(a.file));

  // Unknown mtimes count as live so incomplete history remains visible.
  const live = sorted
    .filter((f) => f.mtime >= query.startMs)
    .slice(0, MAX_DESCENDANTS);

  const liveIds = new Set(live.map((f) => f.id));
  const eligible = sorted.filter((f) => liveIds.has(f.id));
  const selected = eligible.slice(0, MAX_DESCENDANTS);
  const omitted = eligible.slice(MAX_DESCENDANTS);
  const incomplete = new Set(omitted.map((f) => f.id));

  const excess =
    sorted.filter((f) => f.mtime >= query.startMs && !liveIds.has(f.id))
      .length + omitted.length;

  if (excess) {
    note(notes, "subagent", "too many candidates", excess);
  }

  const childSeen = new Map<string, Set<number>>();

  // Failed history blocks later files of the same thread.
  for (const f of selected.toReversed()) {
    if (incomplete.has(f.id)) {
      continue;
    }

    const totals = childSeen.get(f.id) ?? new Set<number>();

    if (f.failed !== true && read(f, "subagent", totals, true)) {
      childSeen.set(f.id, totals);
    } else {
      incomplete.add(f.id);
    }

    if (readGap(notes, "subagent") === "stopped") {
      break;
    }
  }

  let pending = deferred;
  const deferredIncomplete = new Set<string>();

  while (pending.length > 0 && readGap(notes, "subagent") !== "stopped") {
    const next: Deferred[] = [];
    let added = false;

    for (const item of pending) {
      if (deferredIncomplete.has(item.f.id)) {
        continue;
      }

      const parentDepth = acceptedDepths.get(item.parentId);

      if (parentDepth === undefined) {
        next.push(item);
        continue;
      }

      const depth = parentDepth + 1;
      const totals = childSeen.get(item.f.id) ?? new Set<number>();

      if (read(item.f, "subagent", totals, false, depth)) {
        acceptedDepths.set(item.f.id, depth);
        childSeen.set(item.f.id, totals);
        added = true;
      } else {
        deferredIncomplete.add(item.f.id);
      }

      if (readGap(notes, "subagent") === "stopped") {
        break;
      }
    }

    if (!added) {
      break;
    }

    pending = next;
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
  failed?: boolean;
}

export const codex: HostUsageAdapter = {
  read: readCodexStore,
};

/** Shared by rollout `token_count` events and `turn.completed`. */
export const CODEX_FIELDS: FieldMap = {
  input: "input_tokens",
  output: "output_tokens",
  cacheRead: "cached_input_tokens",
  reasoning: "reasoning_output_tokens",
};

/** Codex counts cached reads inside `input_tokens`; usage rows carry uncached input. */
export const uncachedInput = <T extends Counters>(counts: T) => {
  if (counts.cacheRead !== undefined) {
    counts.input = Math.max(0, counts.input - counts.cacheRead);
  }

  return counts;
};
