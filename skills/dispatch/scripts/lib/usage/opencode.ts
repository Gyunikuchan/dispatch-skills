import { isCount } from "../json.ts";
import { opencodeDataDir, opencodeDbPath } from "../opencode-db.ts";
import type { OpencodeMessage, OpencodeRead } from "../opencode-db.ts";
import { dispatchRoleOf } from "./dispatch-role.ts";
import { jsonLines, note, readErrorReason, row, stageAt } from "./read.ts";
import type {
  DiagnosticUsage,
  HostNotes,
  HostStage,
  HostUsageAdapter,
  HostUsageFs,
  HostUsageQuery,
  HostUsageResult,
  UsageRow,
} from "./rows.ts";
import { addCounters } from "./rows.ts";

/** OpenCode counts reasoning tokens apart from output. */
const REASONING_IN_OUTPUT = false;

const buildRow = (
  message: OpencodeMessage,
  query: HostUsageQuery,
  result: HostUsageResult,
  rootRole: "host" | "delegate",
  userTexts: Map<string, string> | undefined
): UsageRow & { stage: HostStage } => {
  const hostRow: UsageRow & { stage: HostStage } = {
    stage: stageAt(query.stages, message.createdMs),
    role: message.depth === 0 ? rootRole : "subagent",

    // Empty parts fail the report gates and render as `—` without another label.
    model: message.model ?? "",
    effort: message.effort,
    depth: message.depth,
    atMs: message.createdMs,
    reasoningInOutput: REASONING_IN_OUTPUT,
    turns: message.compaction ? 0 : 1,
    ...(message.compaction && {
      toolCalls: 0,
      toolTurns: 0,
      skipResponse: true as const,
    }),
    ...(message.toolCalls !== undefined && {
      toolCalls: message.toolCalls,
      toolTurns: message.toolCalls > 0 ? 1 : 0,
    }),
    input: message.input,
    output: message.output,
  };

  if (hostRow.role === "subagent") {
    const launchText =
      message.sessionId === undefined
        ? undefined
        : userTexts?.get(message.sessionId);

    hostRow.dispatchRole = dispatchRoleOf(
      launchText,
      query.sessionName,
      query.launches,
      query.parentLaunches
    );
  }

  if (result.response) {
    const actor = message.depth === 0 ? query.sessionId : message.sessionId;

    if (actor !== undefined) {
      hostRow.responseActor = actor;
    }
  }

  if (message.cacheRead !== undefined) {
    hostRow.cacheRead = message.cacheRead;
  }

  if (message.cacheWrite !== undefined) {
    hostRow.cacheWrite = message.cacheWrite;
  }

  if (message.reasoning !== undefined) {
    hostRow.reasoning = message.reasoning;
  }

  return hostRow;
};

const recordChildSessions = (
  result: HostUsageResult,
  messages: readonly OpencodeMessage[]
) => {
  const ids = new Set<string>();

  for (const { depth, sessionId } of messages) {
    if (depth > 0 && sessionId !== undefined) {
      ids.add(sessionId);
    }
  }

  if (ids.size > 0) {
    result.childSessionIds = [...ids];
  }
};

const canRecordUserTurns = (
  result: HostUsageResult,
  notes: HostNotes,
  read: OpencodeRead,
  rootRole: "host" | "delegate"
) =>
  rootRole === "host" &&
  result.unavailable === undefined &&
  Object.keys(notes.host ?? {}).length === 0 &&
  read.userTurnsTruncated !== true &&
  read.userMessageTimes !== undefined;

const recordUserTurns = (
  result: HostUsageResult,
  read: OpencodeRead,
  query: HostUsageQuery
) => {
  const userTurnsByStage: Partial<Record<HostStage, number>> = {};
  const times = read.userMessageTimes ?? [];

  for (const at of times) {
    const stage = stageAt(query.stages, at);
    userTurnsByStage[stage] = (userTurnsByStage[stage] ?? 0) + 1;
  }

  result.userTurns = times.length;
  result.userTurnsByStage = userTurnsByStage;
};

const noteReadGaps = (notes: HostNotes, read: OpencodeRead) => {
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
};

const collectOpencodeUsage: (
  query: HostUsageQuery,
  fs: HostUsageFs,
  options?: { rootRole?: "host" | "delegate" }
) => HostUsageResult = (query, fs, options) => {
  const notes: HostNotes = {};
  const result: HostUsageResult = { rows: [], notes };
  const rootRole = options?.rootRole ?? "host";

  if (query.collectResponses) {
    result.response = { basis: "opencode-assistant-message" };
  }

  if (query.budget.remaining <= 0) {
    note(notes, "host", "read budget reached");

    return result;
  }

  if (!fs.opencodeMessages) {
    return { ...result, unavailable: "read-error:EUNKNOWN" };
  }

  const dbPath = opencodeDbPath(query.home, query.env);
  let read: ReturnType<NonNullable<HostUsageFs["opencodeMessages"]>>;
  const launched = query.launches !== undefined && query.launches.length > 0;

  try {
    read = fs.opencodeMessages(dbPath, query.sessionId, {
      fromMs: query.startMs,
      toMs: query.endMs,
      ...((result.response !== undefined || launched) && {
        includeSessionIdentity: true,
      }),
      ...(launched && { includeUserTexts: true }),
    });
  } catch (error) {
    return { ...result, unavailable: readErrorReason(error) };
  }

  // Skipped, unrecorded or row-capped messages can come from any session in the query.
  if (
    result.response &&
    (read.skipped > 0 ||
      read.unrecorded !== undefined ||
      read.truncated === "rows")
  ) {
    result.response.limited = true;
  }

  for (const message of read.messages) {
    result.rows.push(
      buildRow(message, query, result, rootRole, read.userTexts)
    );
  }

  recordChildSessions(result, read.messages);

  noteReadGaps(notes, read);

  if (read.messages.length === 0) {
    result.unavailable = "no usage records";
  }

  if (canRecordUserTurns(result, notes, read, rootRole)) {
    recordUserTurns(result, read, query);
  }

  return result;
};

export const opencode: HostUsageAdapter = {
  sessionEnv: ["OPENCODE_SESSION_ID"],
  storeRoot: opencodeDataDir,
  read: (query, fs, delegate) =>
    collectOpencodeUsage(
      query,
      fs,
      delegate ? { rootRole: "delegate" } : undefined
    ),
};

export const OPENCODE_COMPLETION_USAGE = "opencode.step.finish";

/** OpenCode `run --format json`: one `step_finish` per turn carries usage; `tokens.input` already excludes cache reads. */
export const opencodeUsage = (raw: string): DiagnosticUsage | undefined => {
  let total: DiagnosticUsage | undefined;
  const events = jsonLines(raw);

  if (!events) {
    return undefined;
  }

  for (const event of events) {
    if (event?.["type"] !== "step_finish") {
      continue;
    }

    const tokens = row(row(event["part"])?.["tokens"]);

    const rawInput = tokens?.["input"];
    const rawOutput = tokens?.["output"];

    if (!tokens || !isCount(rawInput) || !isCount(rawOutput)) {
      return undefined;
    }

    const cache = row(tokens["cache"]);

    const usage: DiagnosticUsage = {
      input: rawInput,
      output: rawOutput,
      scope: "invocation",
      provenance: OPENCODE_COMPLETION_USAGE,
      inputSemantics: "uncached",
      reasoningInOutput: REASONING_IN_OUTPUT,
    };

    for (const [key, value] of [
      ["reasoning", tokens["reasoning"]],
      ["cacheRead", cache?.["read"]],
      ["cacheWrite", cache?.["write"]],
    ] as const) {
      if (value === undefined) {
        continue;
      }

      if (!isCount(value)) {
        return undefined;
      }

      usage[key] = value;
    }

    if (total) {
      addCounters(total, usage);
    } else {
      total = usage;
    }
  }

  return total;
};
