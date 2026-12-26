import path from "node:path";

import { hasText, row } from "../json.ts";
import type { JsonObject } from "../json.ts";
import { storeEnv } from "../platform-registry.ts";
import { promptOf } from "./bands.ts";
import {
  addCounters,
  BASE_COUNTER_KEYS,
  sameCounters,
  turnWith,
} from "./counters.ts";
import type { Counters } from "./counters.ts";
import {
  cacheSplit,
  mapCounters,
  note,
  readErrorReason,
  readFailed,
  readRoleTranscript,
  recordTime,
  transcriptRows,
} from "./read.ts";
import type { FieldMap, RecordTime } from "./read.ts";
import { readGap } from "./store.ts";
import type {
  ContextCause,
  ContextMessage,
  HostNotes,
  HostRole,
  HostUnavailable,
  HostUsageAdapter,
  HostUsageFs,
  ModelCall,
  StoreQuery,
  StoreRead,
} from "./store.ts";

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

const claudeStoreRoot = (home: string, env: StoreQuery["env"]) => {
  const configDir = env(storeEnv("claude"));

  return hasText(configDir) ? configDir : path.join(home, ".claude");
};

/** Whether a user record is a prompt of the user, not a tool result or a note of the CLI. */
const isPrompt = (entry: JsonObject) => {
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

const answersOne = (entry: JsonObject, questions: ReadonlySet<unknown>) => {
  const content = row(entry["message"])?.["content"];

  return (
    Array.isArray(content) &&
    content.some((rawBlock: unknown) => {
      const block = row(rawBlock);

      return (
        block?.["type"] === "tool_result" && questions.has(block["tool_use_id"])
      );
    })
  );
};

const DISPATCH_SKILL = /(?:^|:)dispatch(?:-[a-z]+)*$/u;

const LOADED_SKILL = /^Base directory for this skill: (?<folder>[^\r\n]+)/u;

const TOOLKIT_CALL =
  /dispatch\.ts["']?\s+(?<tool>[a-z][a-z-]*)\s+(?<action>[a-z][a-z-]*)/u;

// A shipped rule file below a skill folder of Dispatch or a captured controller folder, with `/` separators.
const RULE_FILE =
  /(?:^|[\s"'=/])(?:dispatch(?:-[a-z]+)*|controller\/[0-9a-f]{40,64})\/(?<file>references\/[\w./-]+?\.md|SKILL\.md)(?![\w-])/u;

// Attachment records that inspected transcripts keep about the session and do not send to the model.
const UNSENT_ATTACHMENTS: ReadonlySet<unknown> = new Set([
  "command_permissions",
  "credential_org",
  "deferred_tools_record",
  "prompt_snapshot",
  "thinking_drop",
]);

// An image is about 1,600 tokens; a block without text counts as one, never as the length of its data.
const UNTEXTED_BLOCK_LENGTH = 6000;

type CauseLabel = Omit<ContextCause, "textLength">;

const SKILL_RULES: CauseLabel = { group: "dispatch-rules", name: "SKILL.md" };

/** The length of a string or of a list of content blocks. */
const textLength = (content: unknown): number => {
  if (typeof content === "string") {
    return content.length;
  }

  const blocks: readonly unknown[] = Array.isArray(content) ? content : [];

  let length = 0;

  for (const block of blocks) {
    const text = row(block)?.["text"];
    length += typeof text === "string" ? text.length : UNTEXTED_BLOCK_LENGTH;
  }

  return length;
};

// The fields in which inspected attachment records hold the text that they send.
const ATTACHMENT_TEXT_FIELDS = [
  "prompt",
  "content",
  "text",
  "turnReminder",
  "snippet",
] as const;

const attachmentLength = (attachment: ReturnType<typeof row>) => {
  for (const field of ATTACHMENT_TEXT_FIELDS) {
    const value = attachment?.[field];

    if (typeof value === "string" || Array.isArray(value)) {
      return textLength(value);
    }
  }

  let images = 0;

  const json = JSON.stringify(attachment ?? {}, (key, value: unknown) => {
    if (key !== "base64") {
      return value;
    }

    images += 1;

    return "";
  });

  return json.length + images * UNTEXTED_BLOCK_LENGTH;
};

const toolCause = (use: JsonObject | undefined): CauseLabel => {
  const tool = use?.["name"];
  const input = row(use?.["input"]);

  if (tool === "Agent" || tool === "Task") {
    return { group: "agent-replies" };
  }

  const skill = input?.["skill"];

  if (
    tool === "Skill" &&
    typeof skill === "string" &&
    DISPATCH_SKILL.test(skill)
  ) {
    return SKILL_RULES;
  }

  const target =
    tool === "Bash" || tool === "PowerShell"
      ? input?.["command"]
      : tool === "Read" && input?.["file_path"];

  if (typeof target === "string") {
    const call = TOOLKIT_CALL.exec(target)?.groups;

    if (call) {
      return {
        group: "toolkit-results",
        name: `${call["tool"]} ${call["action"]}`,
      };
    }

    const file = RULE_FILE.exec(target.replaceAll("\\", "/"))?.groups?.["file"];

    if (file !== undefined) {
      return { group: "dispatch-rules", name: file };
    }
  }

  return { group: "other-tool-results" };
};

const originCause = (origin: unknown): CauseLabel | undefined => {
  const kind = row(origin)?.["kind"];

  return kind === "task-notification" || kind === "peer"
    ? { group: "agent-replies" }
    : undefined;
};

/** The cause of a user record's content that is no tool result. */
const recordCause = (
  entry: JsonObject,
  blocks: readonly unknown[]
): CauseLabel => {
  const content = row(entry["message"])?.["content"];

  const text = typeof content === "string" ? content : row(blocks[0])?.["text"];

  const folder =
    entry["isMeta"] === true && typeof text === "string"
      ? LOADED_SKILL.exec(text)?.groups?.["folder"]
      : undefined;

  if (DISPATCH_SKILL.test(folder?.split(/[\\/]/u).at(-1) ?? "")) {
    return SKILL_RULES;
  }

  return (
    originCause(entry["origin"]) ?? {
      group: isPrompt(entry) ? "user-messages" : "mixed-or-unknown",
    }
  );
};

/** A queued message reaches the model as an attachment record, not as a user record. */
const attachmentCauses = (entry: JsonObject): ContextCause[] => {
  const attachment = row(entry["attachment"]);
  const length = attachmentLength(attachment);
  const type = attachment?.["type"];

  if (UNSENT_ATTACHMENTS.has(type)) {
    return [];
  }

  if (type !== "queued_command") {
    return [{ group: "mixed-or-unknown", textLength: length }];
  }

  const human = row(attachment?.["origin"])?.["kind"] === "human";

  const cause: CauseLabel = originCause(attachment?.["origin"]) ?? {
    group: human ? "user-messages" : "mixed-or-unknown",
  };

  return [{ ...cause, textLength: length }];
};

/** Collects what enters the session between its messages, and keeps no text of it. */
const causeCollector = () => {
  const uses = new Map<unknown, JsonObject>();
  let pending: ContextCause[] = [];

  return {
    called(content: readonly unknown[]) {
      for (const rawBlock of content) {
        const block = row(rawBlock);

        if (block?.["type"] === "tool_use") {
          uses.set(block["id"], block);
        }
      }
    },
    received(entry: JsonObject) {
      if (entry["type"] === "attachment") {
        pending.push(...attachmentCauses(entry));

        return;
      }

      const content = row(entry["message"])?.["content"];
      const blocks: readonly unknown[] = Array.isArray(content) ? content : [];

      const others = blocks.filter((rawBlock) => {
        const block = row(rawBlock);

        if (block?.["type"] !== "tool_result") {
          return true;
        }

        pending.push({
          ...toolCause(uses.get(block["tool_use_id"])),
          textLength: textLength(block["content"]),
        });

        return false;
      });

      if (others.length > 0 || typeof content === "string") {
        pending.push({
          ...recordCause(entry, others),
          textLength: textLength(
            typeof content === "string" ? content : others
          ),
        });
      }
    },
    take() {
      const taken = pending;
      pending = [];

      return taken;
    },
  };
};

const isSurcharged = (usage: unknown) => {
  const fields = row(usage);
  const searches = row(fields?.["server_tool_use"])?.["web_search_requests"];

  return (
    fields?.["speed"] === "fast" ||
    fields?.["inference_geo"] === "us" ||
    (typeof searches === "number" && searches > 0)
  );
};

/** `messages` are in the order of their first records. */
const contextMessagesOf = (
  messages: readonly {
    time: RecordTime;
    calls: ClaudeCalls;
    causes: ContextCause[];
  }[]
): ContextMessage[] => {
  let previousOutput = 0;

  return messages.map(({ time, calls, causes }) => {
    const last = calls.main.at(-1);

    const message = {
      atMs: time.atMs,
      prompt: last ? promptOf(last) : 0,
      cacheWrite: 0,
      previousOutput,
      causes,
    };

    previousOutput = 0;

    for (const call of calls.main) {
      message.cacheWrite += call.cacheWrite ?? 0;
      previousOutput += call.output;
    }

    return message;
  });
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
      time: RecordTime;
      firstAtMs: number;
      model: string;
      effort: string | null;
      calls: ClaudeCalls;
      surcharged: boolean;
      causes: ContextCause[];
    }
  >();

  const tools = toolCounter();
  const causes = causeCollector();
  const prompts: number[] = [];
  const questions = new Set<unknown>();
  const answers: number[] = [];

  for (const entry of transcriptRows(text)) {
    if (entry === undefined) {
      gap();
      continue;
    }

    if (!entry) {
      continue;
    }

    const time = recordTime(entry["timestamp"]);

    if (entry["type"] === "attachment") {
      causes.received(entry);
      continue;
    }

    if (entry["type"] === "user") {
      causes.received(entry);

      if (time && isPrompt(entry)) {
        prompts.push(time.atMs);
      } else if (time && answersOne(entry, questions)) {
        answers.push(time.atMs);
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
      causes.called(content);

      for (const rawBlock of content) {
        const block = row(rawBlock);

        if (block?.["name"] === "AskUserQuestion") {
          questions.add(block["id"]);
        }
      }
    }

    if (!("usage" in message)) {
      continue;
    }

    const usage = claudeCounters(message["usage"]);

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
      surcharged: isSurcharged(message["usage"]),
      // A `<synthetic>` record is no API call, so its causes stay for the next one.
      causes:
        messages.get(id)?.causes ??
        (model === "<synthetic>" ? [] : causes.take()),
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
        ...(index === 0
          ? turnWith(toolCalls)
          : { turns: 0, toolCalls: 0, toolTurns: 0 }),
        surchargedCalls: index === 0 && message.surcharged ? 1 : 0,
      })),
      ...message.calls.advisors.map(({ model, usage }) => ({
        ...shared,
        ...usage,
        model,
        effort: null,
        skip: "other-context" as const,
        advisor: true as const,
        surchargedCalls: 0,
      })),
    ];
  });

  const context = contextMessagesOf(
    [...messages.values()].filter(({ model }) => model !== "<synthetic>")
  );

  return { calls, prompts, answers, context };
};

const findClaudeTranscript = (
  { cwd, sessionId, home, env }: StoreQuery,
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
 * @yields {{ file: string, id: string, folders: readonly string[] }} One transcript; `folders` leads to it from the subagent folder.
 */
function* subagentFiles(
  { file, sessionId }: { file: string; sessionId: string },
  fs: Pick<HostUsageFs, "list">,
  onUnlisted: () => void
): Generator<{ file: string; id: string; folders: readonly string[] }> {
  const walk = function* walk(
    dir: string,
    folders: readonly string[]
  ): ReturnType<typeof subagentFiles> {
    let names: string[] = [];

    try {
      names = fs.list(dir);
    } catch {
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
        result.questionAnswers = parsed.answers;
        result.contextMessages = parsed.context;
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

const CLAUDE_FIELDS: FieldMap = {
  input: "input_tokens",
  output: "output_tokens",
  cacheRead: "cache_read_input_tokens",
  cacheWrite: "cache_creation_input_tokens",
};

export const claudeCacheSplit = (target: Counters, usage: unknown) => {
  const split = row(row(usage)?.["cache_creation"]);

  if (split) {
    cacheSplit(
      target,
      split["ephemeral_5m_input_tokens"],
      split["ephemeral_1h_input_tokens"]
    );
  }
};

/** A split of another total is not the entry's own. */
export const ownCacheSplit = (part: Counters, usage: unknown) => {
  const probe = { ...part };
  claudeCacheSplit(probe, usage);

  if (
    (probe.cacheWrite5m ?? 0) + (probe.cacheWrite1h ?? 0) ===
    part.cacheWrite
  ) {
    Object.assign(part, probe);
  }
};

/** The Claude API `usage` record, shared by transcript messages and the `result` event. */
export const claudeCounters = (usage: unknown) => {
  const out = mapCounters(usage, CLAUDE_FIELDS);

  if (out) {
    claudeCacheSplit(out, usage);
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
  const part = mapCounters(entry, CLAUDE_FIELDS);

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
  read: readClaudeStore,
};
