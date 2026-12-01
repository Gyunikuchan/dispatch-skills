import path from "node:path";

import { boundModels } from "./bands.ts";
import { dispatchRoleOf } from "./dispatch-role.ts";
import {
  count,
  counter,
  counters,
  note,
  readErrorReason,
  readRoleTranscript,
  row,
  stageAt,
} from "./read.ts";
import type { Row } from "./read.ts";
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

// The launch prompt of a subagent is the first record of its transcript, when that record is a user message.
const launchPromptOf = (text: string): string | undefined => {
  const first = text.trimStart().split("\n", 1)[0] ?? "";
  let prompt: string | undefined;

  try {
    const entry = row(JSON.parse(first));
    const content = row(entry?.["message"])?.["content"];

    if (entry?.["type"] === "user") {
      if (typeof content === "string") {
        prompt = content;
      } else if (Array.isArray(content)) {
        prompt = content
          .map((block: unknown) => row(block)?.["text"])
          .filter((value): value is string => typeof value === "string")
          .join("\n");
      }
    }
  } catch {
    // NOTE: An unparsable first record leaves the prompt unknown.
  }

  return prompt;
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

  const configDir = query.env("CLAUDE_CONFIG_DIR");

  const root = path.join(
    configDir !== undefined && configDir !== ""
      ? configDir
      : path.join(query.home, ".claude"),
    "projects"
  );

  const hosts: {
    file: string;
    stat: { size: number; mtimeMs: number };
  }[] = [];

  if (options?.projectDir === undefined) {
    let projects: string[] = [];

    try {
      projects = fs.list(root);
    } catch (error) {
      result.unavailable = readErrorReason(error);
    }

    for (const dir of projects) {
      const file = path.join(root, dir, `${query.sessionId}.jsonl`);

      try {
        const stat = fs.stat(file);

        if (stat) {
          hosts.push({ file, stat });
        }
      } catch (error) {
        result.unavailable = readErrorReason(error);
      }
    }
  } else {
    const file = path.join(
      root,
      options.projectDir,
      `${query.sessionId}.jsonl`
    );

    try {
      const stat = fs.stat(file);

      if (stat) {
        hosts.push({ file, stat });
      }
    } catch (error) {
      result.unavailable = readErrorReason(error);
    }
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

      const dispatchRole =
        role === "subagent"
          ? dispatchRoleOf(
              launchPromptOf(text),
              query.sessionName,
              query.launches
            )
          : undefined;

      const messages = new Map<
        string,
        {
          at: number;
          firstAt: number;
          model: string;
          effort: string | null;
          usage: Row;
        }
      >();

      const toolUseById = new Map<
        string,
        { ids: Set<string>; unnamed: number }
      >();

      for (const line of text.split("\n")) {
        if (!line.trim()) {
          continue;
        }

        let entry: ReturnType<typeof row>;

        try {
          entry = row(JSON.parse(line));
        } catch {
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

        const usage = row(message["usage"]);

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
          !usage ||
          !counter(usage["input_tokens"]) ||
          !counter(usage["output_tokens"]) ||
          ["cache_read_input_tokens", "cache_creation_input_tokens"].some(
            (key) => usage[key] !== undefined && !counter(usage[key])
          )
        ) {
          note(notes, role, "unparsed lines");
          continue;
        }

        messages.set(message["id"], {
          at,
          firstAt: messages.get(message["id"])?.firstAt ?? at,
          model: message["model"],
          effort: typeof entry["effort"] === "string" ? entry["effort"] : null,
          usage,
        });
      }

      let hits = 0;

      for (const [id, entry] of messages) {
        if (
          entry.model === "<synthetic>" ||
          !(entry.at >= query.startMs && entry.at <= query.endMs)
        ) {
          continue;
        }

        const u = entry.usage;

        if (
          typeof u["input_tokens"] !== "number" ||
          typeof u["output_tokens"] !== "number"
        ) {
          continue;
        }

        hits += 1;
        const tracker = toolUseById.get(id);
        const toolCalls = tracker ? tracker.ids.size + tracker.unnamed : 0;

        const hostRow: UsageRow & { stage: HostStage } = {
          stage: stageAt(query.stages, entry.at),
          role: role === "host" ? rootRole : role,
          model: entry.model,
          effort: entry.effort,
          depth,
          atMs: entry.at,
          reasoningInOutput: true,
          turns: 1,
          toolCalls,
          toolTurns: toolCalls > 0 ? 1 : 0,
          input: u["input_tokens"],
          output: u["output_tokens"],
          ...(dispatchRole !== undefined && { dispatchRole }),
        };

        if (typeof u["cache_read_input_tokens"] === "number") {
          hostRow.cacheRead = u["cache_read_input_tokens"];
        }

        if (typeof u["cache_creation_input_tokens"] === "number") {
          hostRow.cacheWrite = u["cache_creation_input_tokens"];
        }

        applyCacheSplit(hostRow, u, counter);

        if (result.response) {
          hostRow.responseActor = file;

          // A streaming update can cross the boundary of the launch that owns the message.
          const start = options?.responseStartMs;

          if (
            start !== undefined &&
            (entry.firstAt < start || entry.firstAt > query.endMs)
          ) {
            hostRow.skipResponse = true;
          }
        }

        result.rows.push(hostRow);
      }

      if (role === "host" && !hits && !result.unavailable) {
        result.unavailable = "no usage records";
      }
    } catch (error) {
      if (role === "host") {
        result.unavailable = readErrorReason(error);
      } else {
        note(notes, role, "unreadable files");
      }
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

  return result;
};

const applyCacheSplit = (
  target: Counters,
  rawUsage: unknown,
  valid: (v: unknown) => v is number
) => {
  const cc = row(row(rawUsage)?.["cache_creation"]);

  if (!cc) {
    return;
  }

  const c5m = cc["ephemeral_5m_input_tokens"];
  const c1h = cc["ephemeral_1h_input_tokens"];

  if (
    (c5m !== undefined && !valid(c5m)) ||
    (c1h !== undefined && !valid(c1h))
  ) {
    return;
  }

  if ((c5m ?? 0) + (c1h ?? 0) > (target.cacheWrite ?? 0)) {
    return;
  }

  if (typeof c5m === "number") {
    target.cacheWrite5m = c5m;
  }

  if (typeof c1h === "number") {
    target.cacheWrite1h = c1h;
  }
};

export const claudeCode: HostUsageAdapter = {
  sessionEnv: ["CLAUDE_CODE_SESSION_ID"],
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
  let parsed: unknown;

  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }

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

      return part ? [{ name, part }] : [];
    });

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
          ...(!(part.reasoning === undefined) && {
            reasoning: part.reasoning,
          }),
        },
      ])
    );

    out.models = boundModels(rawModels);

    return Object.values(out).some((v) => typeof v === "number" && !count(v))
      ? undefined
      : out;
  }

  const out = counters(
    event["usage"],
    {
      input: "input_tokens",
      output: "output_tokens",
      cacheRead: "cache_read_input_tokens",
      cacheWrite: "cache_creation_input_tokens",
    },
    CLAUDE_INVOCATION_USAGE,
    "uncached"
  );

  if (out) {
    applyCacheSplit(out, event["usage"], count);
  }

  return out;
};
