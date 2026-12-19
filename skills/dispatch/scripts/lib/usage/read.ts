import { nodeErrorCode } from "../fs-ext.ts";
import type { JsonObject, JsonValue } from "../json.ts";
import { isRecord, parseJson } from "../json.ts";
import { BASE_OPTIONAL_COUNTER_KEYS } from "./rows.ts";
import type {
  Counters,
  DiagnosticUsage,
  HostNote,
  HostNotes,
  HostRole,
  HostUnavailable,
  HostUsageFs,
  HostUsageResult,
  Milestone,
  PhaseMilestone,
  ReadBudget,
} from "./rows.ts";

export const readErrorReason = (error: unknown) => {
  const code = nodeErrorCode(error);
  const known = READ_ERROR_CODES.find((candidate) => candidate === code);

  const reason: HostUnavailable = known
    ? `read-error:${known}`
    : "read-error:EUNKNOWN";

  return reason;
};

export const note = (
  notes: HostNotes,
  role: HostRole,
  name: HostNote,
  count = 1
) => {
  const target = notes[role] ?? {};
  notes[role] = target;
  target[name] = (target[name] ?? 0) + count;
};

/** One platform's usage record field names; a counter without a name is not read. */
export type FieldMap = { input: string; output: string } & Partial<
  Record<(typeof BASE_OPTIONAL_COUNTER_KEYS)[number], string>
>;

type Valid = (value: unknown) => value is number;

/** Reads a usage record through its field map; undefined when a mapped counter fails `valid`. */
export const mapCounters = (
  value: unknown,
  names: FieldMap,
  valid: Valid = count
): Counters | undefined => {
  const r = row(value);
  const input = r?.[names.input];
  const output = r?.[names.output];

  if (!r || !valid(input) || !valid(output)) {
    return undefined;
  }

  const out: Counters = { input, output };

  for (const key of BASE_OPTIONAL_COUNTER_KEYS) {
    const field = names[key];
    const n = field === undefined ? undefined : r[field];

    if (n === undefined) {
      continue;
    }

    if (!valid(n)) {
      return undefined;
    }

    out[key] = n;
  }

  return out;
};

/** Stdout usage of one invocation, read through the platform field map. */
export const counters = (
  value: unknown,
  names: FieldMap,
  provenance: string,
  inputSemantics: DiagnosticUsage["inputSemantics"]
): DiagnosticUsage | undefined => {
  const mapped = mapCounters(value, names);

  if (!mapped) {
    return undefined;
  }

  const { input, output, ...optional } = mapped;

  return {
    input,
    output,
    scope: "invocation",
    provenance,
    inputSemantics,
    ...optional,
  };
};

/** Sets the 5m/1h cache-write split; an invalid split, or one above `cacheWrite`, leaves the total alone. */
export const cacheSplit = (
  target: Counters,
  short: unknown,
  long: unknown,
  valid: Valid = count
) => {
  if (
    (short !== undefined && !valid(short)) ||
    (long !== undefined && !valid(long)) ||
    (short ?? 0) + (long ?? 0) > (target.cacheWrite ?? 0)
  ) {
    return;
  }

  if (short !== undefined) {
    target.cacheWrite5m = short;
  }

  if (long !== undefined) {
    target.cacheWrite1h = long;
  }
};

/** One JSON document, or undefined when it is malformed. */
export const tryJson = (raw: string): JsonValue | undefined => {
  try {
    return parseJson(raw);
  } catch {
    return undefined;
  }
};

/**
 * Each non-blank transcript line as its object, or null when the JSON is not one.
 *
 * @yields {Row | null | undefined} `undefined` for a line that does not parse; a caller that returns there stops at the first bad line.
 */
export function* transcriptRows(
  text: string
): Generator<Row | null | undefined> {
  for (const line of text.split(/\r?\n/u)) {
    if (!line.trim()) {
      continue;
    }

    const value = tryJson(line);

    yield value === undefined ? undefined : row(value);
  }
}

/** Strict JSONL: the object (or null) of each non-blank line; undefined when any line is malformed. */
export const jsonLines = (raw: string): (Row | null)[] | undefined => {
  const out: (Row | null)[] = [];

  for (const entry of transcriptRows(raw)) {
    if (entry === undefined) {
      return undefined;
    }

    out.push(entry);
  }

  return out;
};

export const MAX_FILE_BYTES = 64 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 256 * 1024 * 1024;

interface TranscriptRead {
  text?: string;
  stop?: "file cap" | "budget" | "zstd";
}

export const readTranscript: (
  fs: HostUsageFs,
  file: string,
  budget: ReadBudget
) => TranscriptRead = (fs, file, budget) => {
  const stat = fs.stat(file);

  if (!stat) {
    return {};
  }

  const limit = Math.min(MAX_FILE_BYTES, budget.remaining);

  const stop = () => {
    const reason = limit === MAX_FILE_BYTES ? "file cap" : "budget";

    if (reason === "budget") {
      budget.remaining = 0;
    }

    return { stop: reason } as const;
  };

  if (limit <= 0) {
    return stop();
  }

  const compressed = file.endsWith(".zst");

  if (compressed && stat.size > MAX_FILE_BYTES * 2) {
    return { stop: "file cap" };
  }

  if (!compressed && stat.size > limit) {
    return stop();
  }

  if (compressed && !fs.decompress) {
    return { stop: "zstd" };
  }

  const input = fs.read(file, compressed ? MAX_FILE_BYTES * 2 + 1 : limit + 1);

  if (compressed && input.length > MAX_FILE_BYTES * 2) {
    return { stop: "file cap" };
  }

  if (!compressed && input.length > limit) {
    return stop();
  }

  let decoded: Buffer;

  try {
    decoded = compressed && fs.decompress ? fs.decompress(input, limit) : input;
  } catch (error) {
    if (nodeErrorCode(error) === "ERR_BUFFER_TOO_LARGE") {
      budget.remaining -= limit;

      return stop();
    }

    throw error;
  }

  if (decoded.length > limit) {
    budget.remaining -= limit;

    return stop();
  }

  budget.remaining -= decoded.length;

  return { text: decoded.toString("utf-8") };
};

const hostUnavailable = (stop: "file cap" | "budget" | "zstd" | undefined) => {
  if (stop === "zstd") {
    return "zstd unavailable";
  }

  if (stop !== undefined) {
    return "transcript over size cap";
  }

  return "read-error:ENOENT";
};

const subagentNote = (
  stop: "file cap" | "budget" | "zstd" | undefined,
  oversizedSubagent: HostNote
) => {
  if (stop === "zstd") {
    return "zstd unavailable";
  }

  if (stop !== undefined) {
    return oversizedSubagent;
  }

  return "unreadable files";
};

/** A failed host read makes usage unavailable; a failed subagent read only notes unreadable files. */
export const readFailed = (
  result: HostUsageResult,
  role: HostRole,
  reason: HostUnavailable
) => {
  if (role === "host") {
    result.unavailable = reason;
  } else {
    note((result.notes ??= {}), role, "unreadable files");
  }
};

export const readRoleTranscript = (
  fs: HostUsageFs,
  file: string,
  budget: ReadBudget,
  result: HostUsageResult,
  role: HostRole,
  oversizedSubagent: HostNote = "subagents over size cap"
): string | undefined => {
  let text: string | undefined;

  try {
    const { text: readText, stop } = readTranscript(fs, file, budget);
    text = readText;

    if (text === undefined) {
      const notes = result.notes ?? {};
      result.notes = notes;

      if (stop === "budget") {
        note(notes, role, "read budget reached");
      } else if (role === "host") {
        result.unavailable = hostUnavailable(stop);
      } else {
        note(notes, role, subagentNote(stop, oversizedSubagent));
      }
    }
  } catch (error) {
    readFailed(result, role, readErrorReason(error));
  }

  return text;
};

export const stageAt = (stages: readonly Milestone[], ms: number) => {
  let [selected] = stages;

  for (const stage of stages) {
    if (
      stage.atMs <= ms &&
      (!selected || stage.atMs >= selected.atMs || selected.atMs > ms)
    ) {
      selected = stage;
    }
  }

  return selected?.stage ?? "spec";
};

export const phaseAt = (phases: readonly PhaseMilestone[], ms: number) => {
  let selected: PhaseMilestone | undefined;

  for (const phase of phases) {
    if (phase.atMs <= ms && (!selected || phase.atMs >= selected.atMs)) {
      selected = phase;
    }
  }

  return selected?.phase;
};

const READ_ERROR_CODES = [
  "ENOENT",
  "EACCES",
  "EPERM",
  "EBUSY",
  "EMFILE",
] as const;

export const counter = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

export type Row = JsonObject;

export const row = (v: unknown) => (isRecord(v) ? v : null);

export const count = (v: unknown): v is number =>
  Number.isSafeInteger(v) && Number(v) >= 0;

const COUNTER_FIELDS: FieldMap = {
  input: "input",
  output: "output",
  cacheRead: "cacheRead",
  cacheWrite: "cacheWrite",
  reasoning: "reasoning",
};

/** Validates stored counters; an invalid split does not invalidate the observed total cache writes. */
export const baseCounters = (value: unknown): Counters | undefined => {
  const out = mapCounters(value, COUNTER_FIELDS);
  const r = row(value);

  if (out && r) {
    cacheSplit(out, r["cacheWrite5m"], r["cacheWrite1h"]);
  }

  return out;
};

export const hasUsageTokens = (counts: Counters) =>
  counts.input > 0 ||
  counts.output > 0 ||
  (counts.cacheRead ?? 0) > 0 ||
  (counts.cacheWrite ?? 0) > 0 ||
  (counts.reasoning ?? 0) > 0;
