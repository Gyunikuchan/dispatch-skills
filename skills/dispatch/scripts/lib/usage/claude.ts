import path from "node:path";

import { hasText, isCount } from "../json.ts";
import { storeEnv } from "../platform-registry.ts";
import { boundModels } from "./bands.ts";
import { dispatchRoleOf, launchesIn } from "./dispatch-role.ts";
import {
  cacheSplit,
  counter,
  counters,
  mapCounters,
  note,
  readErrorReason,
  readFailed,
  readRoleTranscript,
  row,
  stageAt,
  transcriptRows,
  tryJson,
} from "./read.ts";
import type { FieldMap } from "./read.ts";
import type {
  DiagnosticModelUsage,
  DiagnosticUsage,
  Counters,
  HostNotes,
  HostRole,
  HostStage,
  HostUsageAdapter,
  HostUsageFs,
  HostUsageQuery,
  HostUsageResult,
  UsageRow,
} from "./rows.ts";
import { addCounters } from "./rows.ts";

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

// oxlint-disable-next-line eslint/complexity -- transcript aggregation branches mirror the on-disk schema; refactor deferred to avoid behavior drift.
export const collectClaudeUsage = (
  query: HostUsageQuery,
  fs: HostUsageFs,
  options?: {
    projectDir?: string;
    rootRole?: "host" | "delegate";
    responseStartMs?: number;
  }
) => {
  const notes: HostNotes = {};
  const result: HostUsageResult = { rows: [], notes };
  const rootRole = options?.rootRole ?? "host";

  if (query.collectResponses) {
    result.response = { basis: "claude-assistant-message" };
  }

  const root = path.join(claudeStoreRoot(query.home, query.env), "projects");

  const hosts: {
    file: string;
    stat: { size: number; mtimeMs: number };
  }[] = [];

  const lookup = (dir: string) => {
    const file = path.join(root, dir, `${query.sessionId}.jsonl`);

    try {
      const stat = fs.stat(file);

      if (stat) {
        hosts.push({ file, stat });
      }
    } catch (error) {
      result.unavailable = readErrorReason(error);
    }
  };

  if (options?.projectDir === undefined) {
    let projects: string[] = [];

    try {
      projects = fs.list(root);
    } catch (error) {
      result.unavailable = readErrorReason(error);
    }

    for (const dir of projects) {
      lookup(dir);
    }
  } else {
    lookup(options.projectDir);
  }

  const [newest] = hosts.toSorted((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);

  if (result.unavailable || !newest) {
    return {
      ...result,
      unavailable: result.unavailable ?? "host id file missing",
    };
  }

  const host = newest.file;
  let userTurns = 0;
  const userTurnsByStage: Partial<Record<HostStage, number>> = {};

  // oxlint-disable-next-line eslint/complexity -- recursive transcript walk with per-file fallback branches; refactor deferred to avoid behavior drift.
  const read = (file: string, role: HostRole, depth = 0) => {
    try {
      const text = readRoleTranscript(fs, file, query.budget, result, role);

      if (text === undefined) {
        return;
      }

      const prompt = role === "subagent" ? launchPromptOf(text) : undefined;

      const dispatchRole =
        role === "subagent"
          ? dispatchRoleOf(
              prompt,
              query.sessionName,
              query.launches,
              query.parentLaunches
            )
          : undefined;

      const messages = new Map<
        string,
        {
          at: number;
          firstAt: number;
          model: string;
          effort: string | null;
          calls: ClaudeCalls;
        }
      >();

      const toolUseById = new Map<
        string,
        { ids: Set<string>; unnamed: number }
      >();

      for (const entry of transcriptRows(text)) {
        if (entry === undefined) {
          note(notes, role, "unparsed lines");
          continue;
        }

        if (!entry) {
          continue;
        }

        const message = row(entry["message"]);

        if (
          entry["type"] === "user" &&
          role === "host" &&
          rootRole === "host"
        ) {
          if (
            entry["isMeta"] === true ||
            entry["toolUseResult"] !== undefined
          ) {
            continue;
          }

          const content = message?.["content"];

          if (
            Array.isArray(content) &&
            content.length > 0 &&
            content.every(
              (block: unknown) => row(block)?.["type"] === "tool_result"
            )
          ) {
            continue;
          }

          const at =
            typeof entry["timestamp"] === "string"
              ? Date.parse(entry["timestamp"])
              : Number.NaN;

          if (
            !Number.isFinite(at) ||
            !(at >= query.startMs && at <= query.endMs)
          ) {
            continue;
          }

          userTurns += 1;
          const stage = stageAt(query.stages, at);
          userTurnsByStage[stage] = (userTurnsByStage[stage] ?? 0) + 1;
          continue;
        }

        if (entry["type"] !== "assistant" || !message) {
          continue;
        }

        const content: readonly unknown[] = Array.isArray(message["content"])
          ? message["content"]
          : [];

        if (
          typeof message["id"] === "string" &&
          message["id"] &&
          content.length > 0
        ) {
          let tracker = toolUseById.get(message["id"]);

          if (!tracker) {
            tracker = { ids: new Set<string>(), unnamed: 0 };
            toolUseById.set(message["id"], tracker);
          }

          let unnamed = 0;

          for (const rawBlock of content) {
            const block = row(rawBlock);

            if (block?.["type"] !== "tool_use") {
              continue;
            }

            if (typeof block["id"] === "string" && block["id"]) {
              tracker.ids.add(block["id"]);
            } else {
              unnamed += 1;
            }
          }

          if (unnamed > tracker.unnamed) {
            tracker.unnamed = unnamed;
          }
        }

        if (!("usage" in message)) {
          continue;
        }

        const usage = claudeCounters(message["usage"], counter);

        const at =
          typeof entry["timestamp"] === "string"
            ? Date.parse(entry["timestamp"])
            : Number.NaN;

        if (
          typeof message["id"] !== "string" ||
          !message["id"] ||
          typeof message["model"] !== "string" ||
          !message["model"] ||
          !Number.isFinite(at) ||
          !usage
        ) {
          note(notes, role, "unparsed lines");
          continue;
        }

        const calls = claudeCalls(message["usage"], usage);

        if (calls.malformed > 0) {
          note(notes, role, "unparsed lines", calls.malformed);
        }

        messages.set(message["id"], {
          at,
          firstAt: messages.get(message["id"])?.firstAt ?? at,
          model: message["model"],
          effort: typeof entry["effort"] === "string" ? entry["effort"] : null,
          calls,
        });
      }

      let hits = 0;
      let firstAt = Infinity;
      let lastAt = -Infinity;

      for (const [id, entry] of messages) {
        if (
          entry.model === "<synthetic>" ||
          !(entry.at >= query.startMs && entry.at <= query.endMs)
        ) {
          continue;
        }

        hits += 1;
        firstAt = Math.min(firstAt, entry.firstAt);
        lastAt = Math.max(lastAt, entry.at);
        const tracker = toolUseById.get(id);
        const toolCalls = tracker ? tracker.ids.size + tracker.unnamed : 0;
        const stage = stageAt(query.stages, entry.at);

        // A streaming update can cross the boundary of the launch that owns the message.
        const start = options?.responseStartMs;

        const crossing =
          result.response !== undefined &&
          start !== undefined &&
          (entry.firstAt < start || entry.firstAt > query.endMs);

        const modelCalls = [
          ...entry.calls.main.map((usage, index) => ({
            usage,
            model: entry.model,
            effort: entry.effort,
            advisor: false,
            first: index === 0,
          })),
          ...entry.calls.advisors.map(({ model, usage }) => ({
            usage,
            model,
            effort: null,
            advisor: true,
            first: false,
          })),
        ];

        for (const call of modelCalls) {
          const { input, output, ...cache } = call.usage;
          const tools = call.first ? toolCalls : 0;

          const hostRow: UsageRow & { stage: HostStage } = {
            stage,
            role: role === "host" ? rootRole : role,
            model: call.model,
            effort: call.effort,
            depth,
            atMs: entry.at,
            reasoningInOutput: true,
            turns: call.first ? 1 : 0,
            toolCalls: tools,
            toolTurns: tools > 0 ? 1 : 0,
            input,
            output,
            ...(dispatchRole !== undefined && { dispatchRole }),
            ...cache,
          };

          if (result.response) {
            hostRow.responseActor = file;
          }

          // An advisor call is another context, so it is no response of the agent.
          if (call.advisor || crossing) {
            hostRow.skipResponse = true;
          }

          if (call.advisor) {
            hostRow.advisor = true;
          }

          result.rows.push(hostRow);
        }
      }

      // A native reviewer's wall span: the subagent whose first prompt names a launched prompt file.
      const files = [
        ...new Set(
          launchesIn(prompt ?? "", {
            sessionName: query.sessionName,
            launches: query.launches,
          }).map((launch) => launch.file)
        ),
      ];

      if (hits > 0 && files.length > 0) {
        (result.subagentSpans ??= []).push({
          files,
          startMs: firstAt,
          endMs: lastAt,
        });
      }

      if (role === "host" && !hits && !result.unavailable) {
        result.unavailable = "no usage records";
      }
    } catch (error) {
      readFailed(result, role, readErrorReason(error));
    }
  };

  read(host, "host", 0);

  if (
    rootRole === "host" &&
    result.unavailable === undefined &&
    !Object.keys(notes.host ?? {}).length
  ) {
    result.userTurns = userTurns;
    result.userTurnsByStage = userTurnsByStage;
  }

  const childSessionIds = new Set<string>();

  const walkSubagents = (dir: string, depth: number) => {
    let names: string[];

    try {
      names = fs.list(dir);
    } catch {
      note(notes, "subagent", "unreadable files");

      return;
    }

    for (const name of names) {
      if (notes.subagent?.["read budget reached"] !== undefined) {
        break;
      }

      const entryPath = path.join(dir, name);

      if (/^agent-.*\.jsonl$/u.test(name)) {
        let stat: { size: number; mtimeMs: number } | null;

        try {
          stat = fs.stat(entryPath);
        } catch {
          note(notes, "subagent", "unreadable files");
          continue;
        }

        if (!stat) {
          note(notes, "subagent", "unreadable files");
          continue;
        }

        if (stat.mtimeMs < query.startMs) {
          continue;
        }

        read(entryPath, "subagent", depth);
        childSessionIds.add(name.slice("agent-".length, -".jsonl".length));
      } else if (!name.endsWith(".jsonl")) {
        walkSubagents(entryPath, name === "subagents" ? depth : depth + 1);
      }
    }
  };

  if (notes.host?.["read budget reached"] === undefined) {
    walkSubagents(
      path.join(path.dirname(host), query.sessionId, "subagents"),
      1
    );
  }

  if (childSessionIds.size > 0) {
    result.childSessionIds = [...childSessionIds];
  }

  return result;
};

/** The Claude API `usage` record, shared by transcript messages and the `result` event. */
const CLAUDE_FIELDS: FieldMap = {
  input: "input_tokens",
  output: "output_tokens",
  cacheRead: "cache_read_input_tokens",
  cacheWrite: "cache_creation_input_tokens",
};

const claudeCacheSplit = (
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

/** Keeps a cache-write split that adds up to the entry's own total; a split of another total is not its own. */
const ownCacheSplit = (part: Counters, usage: unknown) => {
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

/** The model calls of one Claude message: the main calls, and each advisor call as a call of its own model. */
interface ClaudeCalls {
  main: Counters[];
  advisors: { model: string; usage: Counters }[];
  /** Advisor entries that lack a model or valid counters. */
  malformed: number;
}

/** One `usage.iterations` entry: its counters and its own cache-write split, which `usage` holds for all main calls together. */
const iterationCounters = (entry: unknown) => {
  const part = mapCounters(entry, CLAUDE_FIELDS, counter);

  if (part) {
    ownCacheSplit(part, entry);
  }

  return part;
};

/** Whether the calls add up to `top`; an absent optional counter counts as 0. */
const sumsTo = (parts: readonly Counters[], top: Counters) => {
  const sum: Counters = { input: 0, output: 0 };

  for (const part of parts) {
    addCounters(sum, part);
  }

  return (
    parts.length > 0 &&
    sum.input === top.input &&
    sum.output === top.output &&
    (sum.cacheRead ?? 0) === (top.cacheRead ?? 0) &&
    (sum.cacheWrite ?? 0) === (top.cacheWrite ?? 0)
  );
};

/** Uses the main calls only when they add up to the top-level `usage`, so a call list that is absent or disagrees leaves the one top-level call. The advisor is never in the top level, so every valid advisor entry counts either way. */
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
  sessionEnv: ["CLAUDE_CODE_SESSION_ID"],
  storeRoot: claudeStoreRoot,
  read(query, fs, delegate) {
    if (!delegate) {
      return collectClaudeUsage(query, fs);
    }

    if (delegate.cwd === undefined || delegate.cwd === "") {
      return { rows: [], unavailable: "host id file missing" };
    }

    return collectClaudeUsage(query, fs, {
      projectDir: delegate.cwd.replaceAll(/[^A-Za-z0-9]/gu, "-"),
      rootRole: "delegate",
      ...(delegate.collectResponses && { responseStartMs: delegate.startMs }),
    });
  },
};

export const CLAUDE_INVOCATION_USAGE = "claude.result.usage";

export const claudeUsage = (raw: string): DiagnosticUsage | undefined => {
  const parsed = tryJson(raw);

  const event = row(
    Array.isArray(parsed)
      ? parsed.findLast((v: unknown) => row(v)?.["type"] === "result")
      : parsed
  );

  if (event?.["type"] !== "result") {
    return undefined;
  }

  const models = row(event["modelUsage"]);

  if (models && Object.keys(models).length > 0) {
    const parts = Object.entries(models).flatMap(([name, value]) => {
      const part = counters(
        value,
        {
          input: "inputTokens",
          output: "outputTokens",
          cacheRead: "cacheReadInputTokens",
          cacheWrite: "cacheCreationInputTokens",
          reasoning: "thinkingTokens",
        },
        "claude.result.modelUsage",
        "uncached"
      );

      if (part) {
        const split = row(row(value)?.["cacheCreation"]);

        if (split) {
          cacheSplit(
            part,
            split["ephemeral5mInputTokens"],
            split["ephemeral1hInputTokens"]
          );
        }

        claudeCacheSplit(part, value, isCount);
      }

      return part ? [{ name, part }] : [];
    });

    // A lone model owns the whole `usage`, so its per-TTL split applies when the totals agree.
    const [lone] = parts;

    if (lone && parts.length === 1) {
      ownCacheSplit(lone.part, event["usage"]);
    }

    if (parts.length !== Object.keys(models).length) {
      return undefined;
    }

    const out: DiagnosticUsage = {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      scope: "invocation",
      provenance: "claude.result.modelUsage",
      inputSemantics: "uncached",
      actualModels: Object.keys(models).slice(0, 8),
    };

    for (const { part } of parts) {
      addCounters(out, part);
    }

    // Per-model counters let the report split a cascade's cost by the model that actually ran.
    const rawModels: Record<string, DiagnosticModelUsage> = Object.fromEntries(
      parts.map(({ name, part }) => [
        name,
        {
          input: part.input,
          output: part.output,
          ...(!(part.cacheRead === undefined) && {
            cacheRead: part.cacheRead,
          }),
          ...(!(part.cacheWrite === undefined) && {
            cacheWrite: part.cacheWrite,
          }),
          ...(!(part.cacheWrite5m === undefined) && {
            cacheWrite5m: part.cacheWrite5m,
          }),
          ...(!(part.cacheWrite1h === undefined) && {
            cacheWrite1h: part.cacheWrite1h,
          }),
          ...(!(part.reasoning === undefined) && {
            reasoning: part.reasoning,
          }),
        },
      ])
    );

    out.models = boundModels(rawModels);

    return Object.values(out).some((v) => typeof v === "number" && !isCount(v))
      ? undefined
      : out;
  }

  const out = counters(
    event["usage"],
    CLAUDE_FIELDS,
    CLAUDE_INVOCATION_USAGE,
    "uncached"
  );

  if (out) {
    claudeCacheSplit(out, event["usage"], isCount);
  }

  return out;
};
