import path from "node:path";

import { parseJson, row } from "../json.ts";
import type { JsonObject } from "../json.ts";
import { promptOf } from "./bands.ts";
import { compactionCalls } from "./claude-compactions.ts";
import type { CompactionCall } from "./claude-compactions.ts";
import { addsUpTo, turnWith } from "./counters.ts";
import type { Counters } from "./counters.ts";
import {
  cacheSplit,
  isLiveChild,
  mapCounters,
  note,
  readErrorReason,
  readRoleTranscript,
  recordTime,
  storeRoot,
  transcriptRows,
} from "./read.ts";
import type { FieldMap, RecordTime } from "./read.ts";
import { TOOL_LABELS } from "./store.ts";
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
  ToolLabel,
} from "./store.ts";

/** The content blocks of a record's message, or of a tool result; plain text is one text block. */
const blocksIn = (content: unknown): JsonObject[] => {
  if (typeof content === "string") {
    return [{ type: "text", text: content }];
  }

  return Array.isArray(content)
    ? content.map((block: unknown) => row(block) ?? {})
    : [];
};

const blocksOf = (entry: JsonObject) =>
  blocksIn(row(entry["message"])?.["content"]);

/** Whether a user record is a prompt of the user, not a tool result or a note of the CLI. */
const isPrompt = (entry: JsonObject) => {
  const blocks = blocksOf(entry);
  // Older transcripts name no origin.
  const origin = row(entry["origin"])?.["kind"];

  return (
    (origin === undefined || origin === "human") &&
    entry["isCompactSummary"] !== true &&
    entry["isMeta"] !== true &&
    entry["toolUseResult"] === undefined &&
    !(
      blocks.length > 0 &&
      blocks.every((block) => block["type"] === "tool_result")
    )
  );
};

/** The calls of the tools so far, by their id. */
type ToolUses = ReadonlyMap<unknown, JsonObject>;

const answersQuestion = (entry: JsonObject, uses: ToolUses) =>
  blocksOf(entry).some(
    (block) =>
      block["type"] === "tool_result" &&
      uses.get(block["tool_use_id"])?.["name"] === "AskUserQuestion"
  );

const LOADED_SKILL = /^Base directory for this skill: (?<folder>[^\r\n]+)/u;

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

type CauseFacts = Omit<ContextCause, "textLength">;

const textLength = (blocks: readonly JsonObject[]) =>
  blocks.reduce(
    (length, { text }) =>
      length + (typeof text === "string" ? text.length : UNTEXTED_BLOCK_LENGTH),
    0
  );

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
      return textLength(blocksIn(value));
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

const TOOLS: Readonly<Record<ToolLabel, readonly string[]>> = {
  shell: [
    "Bash",
    "PowerShell",
    "BashOutput",
    "KillShell",
    "Monitor",
    "TaskOutput",
    "TaskStop",
  ],
  "file reads": ["Read", "NotebookRead"],
  "file edits": ["Edit", "MultiEdit", "Write", "NotebookEdit"],
  searches: ["Grep", "Glob", "LS", "ToolSearch"],
  web: ["WebFetch", "WebSearch"],
  skills: ["Skill"],
  "task tracking": [
    "TodoWrite",
    "TaskCreate",
    "TaskGet",
    "TaskList",
    "TaskUpdate",
  ],
  "user questions": ["AskUserQuestion"],
};

const toolCause = (use: JsonObject | undefined): CauseFacts => {
  const tool = use?.["name"];

  if (tool === "Agent" || tool === "Task") {
    return { kind: "agent-reply" };
  }

  const input = row(use?.["input"]);

  const label = TOOL_LABELS.find((name) =>
    TOOLS[name].some((known) => known === tool)
  );

  const skill = tool === "Skill" ? input?.["skill"] : undefined;

  const target =
    tool === "Bash" || tool === "PowerShell"
      ? input?.["command"]
      : tool === "Read" && input?.["file_path"];

  return {
    kind: "tool-result",
    ...(label !== undefined && { tool: label }),
    ...(typeof skill === "string" && { skill }),
    ...(typeof target === "string" && { target }),
  };
};

const originCause = (origin: unknown): CauseFacts | undefined => {
  const kind = row(origin)?.["kind"];

  return kind === "task-notification" || kind === "peer"
    ? { kind: "agent-reply" }
    : undefined;
};

const recordCause = (
  entry: JsonObject,
  blocks: readonly JsonObject[]
): CauseFacts => {
  const text = blocks[0]?.["text"];

  const skill =
    entry["isMeta"] === true && typeof text === "string"
      ? LOADED_SKILL.exec(text)?.groups?.["folder"]?.split(/[\\/]/u).at(-1)
      : undefined;

  return (
    originCause(entry["origin"]) ?? {
      kind: isPrompt(entry) ? "user-message" : "other",
      ...(skill !== undefined && { skill }),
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
    return [{ kind: "other", textLength: length }];
  }

  const human = row(attachment?.["origin"])?.["kind"] === "human";

  const cause: CauseFacts = originCause(attachment?.["origin"]) ?? {
    kind: human ? "user-message" : "other",
  };

  return [{ ...cause, textLength: length }];
};

// The results of these tools carry what a script returned, not what a tool of their own did.
const SCRIPT_DELIVERY_TOOLS: ReadonlySet<unknown> = new Set(["REPL", "Poll"]);

/** The length of the script output that an attachment carries; null when it can hold anything else. */
const scriptOutputLength = (attachment: ReturnType<typeof row>) => {
  if (attachment?.["type"] !== "poll_events") {
    return null;
  }

  const { envelopes, kinds } = attachment;

  if (!Array.isArray(envelopes)) {
    return null;
  }

  // Without envelopes there is no output whose kind matters.
  const isOutput =
    envelopes.length === 0 ||
    (envelopes.every((envelope) => typeof envelope === "string") &&
      Array.isArray(kinds) &&
      kinds.every(
        (kind) => typeof kind === "string" && kind.startsWith("repl-")
      ));

  return isOutput ? textLength(envelopes.flatMap(blocksIn)) : null;
};

/** A successful call of a script keeps its result in `hostContent`, a failed one in its message. */
const recordedLength = (entry: JsonObject, result: JsonObject) => {
  const kept = blocksIn(entry["hostContent"]).find(
    (block) =>
      block["type"] === "tool_result" &&
      block["tool_use_id"] === result["tool_use_id"]
  );

  return textLength(blocksIn((kept ?? result)["content"]));
};

/** The model got the delivered text, not the results of the calls, so those only weigh their shares of it. */
const scriptedCauses = (
  delivered: number,
  calls: readonly ContextCause[]
): ContextCause[] => {
  if (delivered === 0) {
    return [];
  }

  const total = calls.reduce((sum, call) => sum + call.textLength, 0);

  return total === 0
    ? [{ kind: "tool-result", textLength: delivered }]
    : calls.map((call) => ({
        ...call,
        textLength: (delivered * call.textLength) / total,
      }));
};

/** Collects what enters the session between its messages. */
const causeCollector = (uses: ToolUses) => {
  let pending: ContextCause[] = [];
  let compacted = false;
  let delivered = 0;
  let scripted: ContextCause[] = [];

  return {
    received(entry: JsonObject) {
      if (entry["type"] === "system") {
        compacted ||= entry["subtype"] === "compact_boundary";

        return;
      }

      if (entry["type"] === "attachment") {
        const output = scriptOutputLength(row(entry["attachment"]));

        if (output === null) {
          pending.push(...attachmentCauses(entry));
        } else {
          delivered += output;
        }

        return;
      }

      const others = blocksOf(entry).filter((block) => {
        if (block["type"] !== "tool_result") {
          return true;
        }

        const use = uses.get(block["tool_use_id"]);

        if (entry["isVirtual"] === true) {
          scripted.push({
            ...toolCause(use),
            textLength: recordedLength(entry, block),
          });
        } else if (SCRIPT_DELIVERY_TOOLS.has(use?.["name"])) {
          delivered += textLength(blocksIn(block["content"]));
        } else {
          pending.push({
            ...toolCause(use),
            textLength: textLength(blocksIn(block["content"])),
          });
        }

        return false;
      });

      if (others.length > 0) {
        pending.push({
          ...recordCause(entry, others),
          textLength: textLength(others),
        });
      }
    },
    take() {
      const taken = {
        causes: [...pending, ...scriptedCauses(delivered, scripted)],
        compacted,
      };

      pending = [];
      compacted = false;
      delivered = 0;
      scripted = [];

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
    entered: Pick<ContextMessage, "causes" | "compacted">;
    toolCalls: number;
  }[]
): ContextMessage[] => {
  let previousOutput = 0;

  return messages.map(({ time, calls, entered, toolCalls }) => {
    const last = calls.main.at(-1);

    const message = {
      atMs: time.atMs,
      prompt: last ? promptOf(last) : 0,
      cacheWrite: 0,
      cacheRead: 0,
      previousOutput,
      toolCalls,
      ...entered,
    };

    previousOutput = 0;

    for (const call of calls.main) {
      message.cacheWrite += call.cacheWrite ?? 0;
      message.cacheRead += call.cacheRead ?? 0;
      previousOutput += call.output;
    }

    return message;
  });
};

/** The records of one message can repeat its tool calls. */
const toolCounter = () => {
  const byMessage = new Map<string, { ids: Set<string>; unnamed: number }>();

  return {
    add(id: string, uses: readonly JsonObject[]) {
      const seen = byMessage.get(id) ?? { ids: new Set<string>(), unnamed: 0 };
      byMessage.set(id, seen);
      let unnamed = 0;

      for (const use of uses) {
        if (typeof use["id"] === "string" && use["id"]) {
          seen.ids.add(use["id"]);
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
const parseTranscript = (
  text: Buffer,
  gap: (count?: number) => void,
  wanted: ReadonlySet<string>
) => {
  const messages = new Map<
    string,
    {
      time: RecordTime;
      firstAtMs: number;
      model: string;
      effort: string | null;
      calls: ClaudeCalls;
      surcharged: boolean;
      entered: Pick<ContextMessage, "causes" | "compacted">;
    }
  >();

  const tools = toolCounter();
  const uses = new Map<unknown, JsonObject>();
  const causes = causeCollector(uses);
  const prompts: number[] = [];
  const answers: number[] = [];
  let launchPrompt: string | undefined;
  let opened = false;
  const held = new Set<string>();
  const markers: number[] = [];

  for (const entry of transcriptRows(text)) {
    // The launch prompt of a subagent is its first user record. Other records (queued-command attachments) can precede it; an assistant record means a fork, which has none, and a record that does not parse leaves it unknown.
    if (!opened && entry?.["type"] === "user") {
      launchPrompt = blocksOf(entry)
        .flatMap(({ text: part }) => (typeof part === "string" ? [part] : []))
        .join("\n");
    }

    opened ||=
      entry === undefined ||
      entry?.["type"] === "user" ||
      entry?.["type"] === "assistant";

    if (entry === undefined) {
      gap();
      continue;
    }

    if (!entry) {
      continue;
    }

    const time = recordTime(entry["timestamp"]);
    const { uuid } = entry;

    if (typeof uuid === "string" && wanted.has(uuid)) {
      held.add(uuid);
    }

    if (time && entry["subtype"] === "compact_boundary") {
      markers.push(time.atMs);
    }

    if (entry["type"] === "attachment" || entry["type"] === "system") {
      causes.received(entry);
      continue;
    }

    if (entry["type"] === "user") {
      causes.received(entry);

      if (time && isPrompt(entry)) {
        prompts.push(time.atMs);
      } else if (time && answersQuestion(entry, uses)) {
        answers.push(time.atMs);
      }

      continue;
    }

    const message = row(entry["message"]);

    if (entry["type"] !== "assistant" || !message) {
      continue;
    }

    const { id, model } = message;

    if (typeof id === "string" && id) {
      const called = blocksOf(entry).filter(({ type }) => type === "tool_use");
      tools.add(id, called);

      for (const use of called) {
        uses.set(use["id"], use);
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

    // It is no API call, so what entered the session stays for the next one.
    if (model === "<synthetic>") {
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
      entered: messages.get(id)?.entered ?? causes.take(),
    });
  }

  const counted = [...messages].map(([id, message]) => ({
    ...message,
    toolCalls: tools.count(id),
  }));

  const calls = counted.flatMap(({ toolCalls, ...message }) => {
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

  return {
    calls,
    prompts,
    answers,
    context: contextMessagesOf(counted),
    launchPrompt,
    held,
    markers,
  };
};

const findClaudeTranscript = (
  query: StoreQuery,
  fs: HostUsageFs
): { file: string } | { unavailable: HostUnavailable } => {
  const { cwd, sessionId } = query;

  const root = path.join(
    storeRoot(query, "claude", path.join(query.home, ".claude")),
    "projects"
  );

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

/** A missing or unreadable record file means no recorded call, so the markers of the transcripts name the gap. */
const readCompactions = (
  file: string,
  sessionId: string,
  fs: HostUsageFs
): CompactionCall[] => {
  const record = path.join(
    path.dirname(file),
    sessionId,
    "subagents",
    "model-calls",
    "calls.jsonl.record"
  );

  try {
    return fs.stat(record) ? compactionCalls(fs.read(record)) : [];
  } catch {
    return [];
  }
};

/** One transcript and the compaction calls of its context. */
interface Owner {
  role: HostRole;
  depth: number;
  responseActor: string;
  compactions: CompactionCall[];
  markers: number[];
}

const timeOf = ({ reply, request }: CompactionCall) => (reply ?? request).atMs;

/** One cost-only row per recorded call, and a note for each compaction in the window without usage. */
const addCompactions = (
  { compactions, markers, ...owner }: Owner,
  { startMs, endMs }: StoreQuery,
  calls: ModelCall[],
  notes: HostNotes
) => {
  const inWindow = (atMs: number) => atMs >= startMs && atMs <= endMs;

  let unmeasured = 0;

  for (const compaction of compactions) {
    const { reply, request, model, effort, usage } = compaction;
    const counters = claudeCounters(usage);

    if (reply && model !== undefined && counters) {
      calls.push({
        ...reply,
        ...counters,
        ...owner,
        firstAtMs: request.atMs,
        model,
        effort,
        skip: "other-context",
        surchargedCalls: isSurcharged(usage) ? 1 : 0,
      });
    } else if (inWindow(timeOf(compaction))) {
      unmeasured += 1;
    }
  }

  const callTimes = compactions.map(timeOf);

  // A marker has its call, measured or not, after the previous marker.
  unmeasured += markers.filter(
    (marker, index) =>
      inWindow(marker) &&
      !callTimes.some(
        (atMs) => atMs > (markers[index - 1] ?? -Infinity) && atMs <= marker
      )
  ).length;

  if (unmeasured > 0) {
    note(notes, owner.role, "unmeasured compactions", unmeasured);
  }
};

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

  const pending = new Set(readCompactions(found.file, query.sessionId, fs));

  const wanted = new Set([...pending].flatMap(({ covered }) => covered));
  const owners: Owner[] = [];

  /** Returns the launch prompt. */
  const read = (
    file: string,
    role: HostRole,
    depth: number,
    actor: string
  ): string | undefined => {
    const owner: Owner = {
      role,
      depth,
      responseActor: actor,
      compactions: [],
      markers: [],
    };

    owners.push(owner);

    const text = readRoleTranscript(fs, file, result, role);

    if (text === undefined) {
      return undefined;
    }

    const parsed = parseTranscript(
      text,
      (lines) => {
        note(notes, role, "unparsed lines", lines);
      },
      wanted
    );

    owner.markers = parsed.markers;

    for (const compaction of pending) {
      if (compaction.covered.some((uuid) => parsed.held.has(uuid))) {
        owner.compactions.push(compaction);
        pending.delete(compaction);
      }
    }

    for (const call of parsed.calls) {
      calls.push({ ...call, role, depth, responseActor: actor });
    }

    if (role === "host") {
      result.userMessages = parsed.prompts;
      result.questionAnswers = parsed.answers;
      result.contextMessages = parsed.context;
    }

    return parsed.launchPrompt;
  };

  read(found.file, "host", 0, query.sessionId);

  const files = subagentFiles(
    { file: found.file, sessionId: query.sessionId },
    fs,
    () => {
      note(notes, "subagent", "unreadable files");
    }
  );

  for (const { file, id, folders } of files) {
    const nested = folders.filter((name) => name !== "subagents");

    if (isLiveChild(fs, file, query, notes)) {
      const launchPrompt = read(file, "subagent", 1 + nested.length, id);
      agents.push({ id, launchPrompt });
    }
  }

  // A call that no transcript holds counts to the host, so that no spend is lost.
  owners[0]?.compactions.push(...pending);

  for (const owner of owners) {
    addCompactions(owner, query, calls, notes);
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
    main: mainValid && addsUpTo(main, top) ? main : [top],
    advisors,
    malformed,
  };
};

const compactionTime = (line: string) => {
  try {
    const entry = row(parseJson(line));

    return entry?.["type"] === "system" &&
      entry["subtype"] === "compact_boundary"
      ? (recordTime(entry["timestamp"])?.atMs ?? null)
      : null;
  } catch {
    // The host may be writing the last line.
    return null;
  }
};

/** Searches the bytes backwards and parses only the lines that hold the words, because a parse of every line of a large transcript costs seconds. */
const lastClaudeCompaction: NonNullable<HostUsageAdapter["lastCompaction"]> = (
  session,
  fs
) => {
  // The window bounds a usage read; the search for the transcript ignores it.
  const transcript = findClaudeTranscript(
    { ...session, startMs: 0, endMs: 0 },
    fs
  );

  if ("unavailable" in transcript) {
    return null;
  }

  const data = fs.read(transcript.file);
  let at = data.lastIndexOf('"compact_boundary"');

  while (at !== -1) {
    const start = data.lastIndexOf("\n", at) + 1;
    const end = data.indexOf("\n", at);

    const time = compactionTime(
      data.toString("utf-8", start, end === -1 ? data.length : end)
    );

    if (time !== null) {
      return time;
    }

    // A negative offset would count from the end again.
    at = start === 0 ? -1 : data.lastIndexOf('"compact_boundary"', start - 1);
  }

  return null;
};

export const claudeCode: HostUsageAdapter = {
  read: readClaudeStore,
  lastCompaction: lastClaudeCompaction,
};
