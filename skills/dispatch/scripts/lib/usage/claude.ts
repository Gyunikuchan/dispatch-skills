import path from "node:path";

import { hasText, isCount } from "../json.ts";
import { storeEnv } from "../platform-registry.ts";
import {
  cacheSplit,
  counter,
  mapCounters,
  note,
  readErrorReason,
  readFailed,
  readRoleTranscript,
  recordTime,
  row,
  transcriptRows,
} from "./read.ts";
import type { FieldMap, Row } from "./read.ts";
import type {
  Counters,
  HostNotes,
  HostRole,
  HostUnavailable,
  HostUsageAdapter,
  HostUsageFs,
  ModelCall,
  StoreQuery,
  StoreRead,
} from "./rows.ts";
import {
  addCounters,
  BASE_COUNTER_KEYS,
  readGap,
  sameCounters,
} from "./rows.ts";

// The launch prompt of a subagent is its first user record. Other records (queued-command attachments) can precede it; an assistant record means a fork, which has none.
const launchPromptOf = (text: string): string | undefined => {
  for (const entry of transcriptRows(text)) {
    // NOTE: An unparsable record leaves the prompt unknown.
    if (entry === undefined || entry?.["type"] === "assistant") {
      return undefined;
    }

    if (entry?.["type"] !== "user") {
      continue;
    }

    const content = row(entry["message"])?.["content"];

    if (typeof content === "string") {
      return content;
    }

    return Array.isArray(content)
      ? content
          .map((block: unknown) => row(block)?.["text"])
          .filter((value): value is string => typeof value === "string")
          .join("\n")
      : undefined;
  }

  return undefined;
};

const claudeStoreRoot: HostUsageAdapter["storeRoot"] = (home, env) => {
  const configDir = env(storeEnv("claude"));

  return hasText(configDir) ? configDir : path.join(home, ".claude");
};

/** Whether a user record is a prompt of the user, not a tool result or a note of the CLI. */
const isPrompt = (entry: Row) => {
  const content = row(entry["message"])?.["content"];
  // Older transcripts name no origin.
  const origin = row(entry["origin"])?.["kind"];

  return (
    (origin === undefined || origin === "human") &&
    entry["isCompactSummary"] !== true &&
    entry["isMeta"] !== true &&
    entry["toolUseResult"] === undefined &&
    !(
      Array.isArray(content) &&
      content.length > 0 &&
      content.every((block: unknown) => row(block)?.["type"] === "tool_result")
    )
  );
};

/** The records of one message can repeat its tool calls. */
const toolCounter = () => {
  const byMessage = new Map<string, { ids: Set<string>; unnamed: number }>();

  return {
    add(id: string, content: readonly unknown[]) {
      const seen = byMessage.get(id) ?? { ids: new Set<string>(), unnamed: 0 };
      byMessage.set(id, seen);
      let unnamed = 0;

      for (const rawBlock of content) {
        const block = row(rawBlock);

        if (block?.["type"] !== "tool_use") {
          continue;
        }

        if (typeof block["id"] === "string" && block["id"]) {
          seen.ids.add(block["id"]);
        } else {
          unnamed += 1;
        }
      }

      seen.unnamed = Math.max(seen.unnamed, unnamed);
    },
    count(id: string) {
      const seen = byMessage.get(id);

      return seen ? seen.ids.size + seen.unnamed : 0;
    },
  };
};

// oxlint-disable-next-line eslint/complexity -- each guard rejects one malformed shape of an assistant record.
const parseTranscript = (text: string, gap: (count?: number) => void) => {
  const messages = new Map<
    string,
    {
      time: { atMs: number; wholeSecond?: true };
      firstAtMs: number;
      model: string;
      effort: string | null;
      calls: ClaudeCalls;
    }
  >();

  const tools = toolCounter();
  const prompts: number[] = [];

  for (const entry of transcriptRows(text)) {
    if (entry === undefined) {
      gap();
      continue;
    }

    if (!entry) {
      continue;
    }

    const time = recordTime(entry["timestamp"]);

    if (entry["type"] === "user") {
      if (time && isPrompt(entry)) {
        prompts.push(time.atMs);
      }

      continue;
    }

    const message = row(entry["message"]);

    if (entry["type"] !== "assistant" || !message) {
      continue;
    }

    const { id, model, content } = message;

    if (typeof id === "string" && id && Array.isArray(content)) {
      tools.add(id, content);
    }

    if (!("usage" in message)) {
      continue;
    }

    const usage = claudeCounters(message["usage"], counter);

    if (
      typeof id !== "string" ||
      !id ||
      typeof model !== "string" ||
      !model ||
      !time ||
      !usage
    ) {
      gap();
      continue;
    }

    const calls = claudeCalls(message["usage"], usage);

    if (calls.malformed > 0) {
      gap(calls.malformed);
    }

    messages.set(id, {
      time,
      firstAtMs: messages.get(id)?.firstAtMs ?? time.atMs,
      model,
      effort: typeof entry["effort"] === "string" ? entry["effort"] : null,
      calls,
    });
  }

  const calls = [...messages].flatMap(([id, message]) => {
    if (message.model === "<synthetic>") {
      return [];
    }

    const toolCalls = tools.count(id);

    const shared = {
      ...message.time,
      firstAtMs: message.firstAtMs,
    };

    return [
      ...message.calls.main.map((usage, index) => ({
        ...shared,
        ...usage,
        model: message.model,
        effort: message.effort,
        turns: index === 0 ? 1 : 0,
        toolCalls: index === 0 ? toolCalls : 0,
        toolTurns: index === 0 && toolCalls > 0 ? 1 : 0,
      })),
      // An advisor call is another context, so it is no response of the agent.
      ...message.calls.advisors.map(({ model, usage }) => ({
        ...shared,
        ...usage,
        model,
        effort: null,
        skip: "other-context" as const,
        advisor: true as const,
      })),
    ];
  });

  return { calls, prompts };
};

export const findClaudeTranscript = (
  {
    cwd,
    sessionId,
    home,
    env,
  }: Pick<StoreQuery, "cwd" | "sessionId" | "home" | "env">,
  fs: HostUsageFs
): { file: string } | { unavailable: HostUnavailable } => {
  const root = path.join(claudeStoreRoot(home, env), "projects");
  const found: { file: string; mtimeMs: number }[] = [];
  let failure: HostUnavailable | undefined;

  const attempt = (step: () => void) => {
    try {
      step();
    } catch (error) {
      failure = readErrorReason(error);
    }
  };

  let projects =
    cwd === undefined ? [] : [cwd.replaceAll(/[^A-Za-z0-9]/gu, "-")];

  if (cwd === undefined) {
    attempt(() => {
      projects = fs.list(root);
    });
  }

  for (const dir of projects) {
    const file = path.join(root, dir, `${sessionId}.jsonl`);

    attempt(() => {
      const stat = fs.stat(file);

      if (stat) {
        found.push({ file, mtimeMs: stat.mtimeMs });
      }
    });
  }

  const [newest] = found.toSorted((a, b) => b.mtimeMs - a.mtimeMs);

  return failure === undefined && newest
    ? newest
    : { unavailable: failure ?? "host id file missing" };
};

/**
 * The subagent transcripts of the host transcript at `file`, nested ones included.
 * A folder that cannot be listed throws, unless `onUnlisted` takes it.
 * @yields {{ file: string, id: string, folders: readonly string[] }} One transcript; `folders` leads to it from the subagent folder.
 */
export function* subagentFiles(
  { file, sessionId }: { file: string; sessionId: string },
  fs: Pick<HostUsageFs, "list">,
  onUnlisted?: () => void
): Generator<{ file: string; id: string; folders: readonly string[] }> {
  const walk = function* walk(
    dir: string,
    folders: readonly string[]
  ): ReturnType<typeof subagentFiles> {
    let names: string[] = [];

    try {
      names = fs.list(dir);
    } catch (error) {
      if (!onUnlisted) {
        throw error;
      }

      onUnlisted();
    }

    for (const name of names) {
      const entry = path.join(dir, name);
      const id = /^agent-(?<id>.*)\.jsonl$/u.exec(name)?.groups?.["id"];

      if (id !== undefined) {
        yield { file: entry, id, folders };
      } else if (!name.endsWith(".jsonl")) {
        yield* walk(entry, [...folders, name]);
      }
    }
  };

  yield* walk(path.join(path.dirname(file), sessionId, "subagents"), []);
}

const readClaudeStore = (query: StoreQuery, fs: HostUsageFs): StoreRead => {
  const notes: HostNotes = {};
  const calls: ModelCall[] = [];
  const agents: NonNullable<StoreRead["agents"]> = [];

  const result: StoreRead = {
    calls,
    agents,
    notes,
  };

  const found = findClaudeTranscript(query, fs);

  if ("unavailable" in found) {
    return { ...result, unavailable: found.unavailable };
  }

  const read = (
    file: string,
    role: HostRole,
    depth: number,
    actor: string
  ): string | undefined => {
    try {
      const text = readRoleTranscript(fs, file, query.budget, result, role);

      if (text === undefined) {
        return undefined;
      }

      const parsed = parseTranscript(text, (lines) => {
        note(notes, role, "unparsed lines", lines);
      });

      for (const call of parsed.calls) {
        calls.push({ ...call, role, depth, responseActor: actor });
      }

      if (role === "host") {
        result.userMessages = parsed.prompts;
      }

      return text;
    } catch (error) {
      readFailed(result, role, readErrorReason(error));

      return undefined;
    }
  };

  const readSubagent = (file: string, id: string, depth: number) => {
    let stat: ReturnType<HostUsageFs["stat"]> = null;

    try {
      stat = fs.stat(file);
    } catch {
      // The missing stat below names the file as unreadable.
    }

    if (!stat) {
      note(notes, "subagent", "unreadable files");
    } else if (stat.mtimeMs >= query.startMs) {
      const text = read(file, "subagent", depth, id);
      agents.push({ id, launchPrompt: launchPromptOf(text ?? "") });
    }
  };

  read(found.file, "host", 0, query.sessionId);

  if (readGap(notes, "host") !== "stopped") {
    const files = subagentFiles(
      { file: found.file, sessionId: query.sessionId },
      fs,
      () => {
        note(notes, "subagent", "unreadable files");
      }
    );

    for (const { file, id, folders } of files) {
      const nested = folders.filter((name) => name !== "subagents");

      readSubagent(file, id, 1 + nested.length);

      if (readGap(notes, "subagent") === "stopped") {
        break;
      }
    }
  }

  return result;
};

/** The Claude API `usage` record, shared by transcript messages and the `result` event. */
export const CLAUDE_FIELDS: FieldMap = {
  input: "input_tokens",
  output: "output_tokens",
  cacheRead: "cache_read_input_tokens",
  cacheWrite: "cache_creation_input_tokens",
};

export const claudeCacheSplit = (
  target: Counters,
  usage: unknown,
  valid: (v: unknown) => v is number
) => {
  const split = row(row(usage)?.["cache_creation"]);

  if (split) {
    cacheSplit(
      target,
      split["ephemeral_5m_input_tokens"],
      split["ephemeral_1h_input_tokens"],
      valid
    );
  }
};

/** A split of another total is not the entry's own. */
export const ownCacheSplit = (part: Counters, usage: unknown) => {
  const probe = { ...part };
  claudeCacheSplit(probe, usage, isCount);

  if (
    (probe.cacheWrite5m ?? 0) + (probe.cacheWrite1h ?? 0) ===
    part.cacheWrite
  ) {
    Object.assign(part, probe);
  }
};

const claudeCounters = (usage: unknown, valid: (v: unknown) => v is number) => {
  const out = mapCounters(usage, CLAUDE_FIELDS, valid);

  if (out) {
    claudeCacheSplit(out, usage, valid);
  }

  return out;
};

interface ClaudeCalls {
  main: Counters[];
  advisors: { model: string; usage: Counters }[];
  /** Advisor entries that lack a model or valid counters. */
  malformed: number;
}

/** `usage` holds one cache-write split for all main calls together. */
const iterationCounters = (entry: unknown) => {
  const part = mapCounters(entry, CLAUDE_FIELDS, counter);

  if (part) {
    ownCacheSplit(part, entry);
  }

  return part;
};

/** Ignores the lifetime split of the cache writes. */
const sumsTo = (parts: readonly Counters[], top: Counters) => {
  const sum: Counters = { input: 0, output: 0 };

  for (const part of parts) {
    addCounters(sum, part);
  }

  return parts.length > 0 && sameCounters(sum, top, BASE_COUNTER_KEYS);
};

/** A call list that is absent or disagrees with the top-level `usage` leaves the one top-level call. The advisor is never in the top level, so its valid entries count either way. */
const claudeCalls = (usage: unknown, top: Counters): ClaudeCalls => {
  const iterations = row(usage)?.["iterations"];
  const entries: unknown[] = Array.isArray(iterations) ? iterations : [];
  const main: Counters[] = [];
  const advisors: ClaudeCalls["advisors"] = [];
  let mainValid = true;
  let malformed = 0;

  for (const raw of entries) {
    const entry = row(raw);
    const type = entry?.["type"];

    if (type === "message") {
      const part = iterationCounters(entry);

      if (part) {
        main.push(part);
      } else {
        mainValid = false;
      }
    } else if (type === "advisor_message") {
      const part = iterationCounters(entry);
      const model = entry?.["model"];

      if (part && typeof model === "string" && model) {
        advisors.push({ model, usage: part });
      } else {
        malformed += 1;
      }
    }
  }

  return {
    main: mainValid && sumsTo(main, top) ? main : [top],
    advisors,
    malformed,
  };
};

export const claudeCode: HostUsageAdapter = {
  storeRoot: claudeStoreRoot,
  read: readClaudeStore,
};
