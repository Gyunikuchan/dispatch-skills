import { nodeErrorCode } from "../fs-ext.ts";
import type { JsonObject, JsonValue } from "../json.ts";
import { hasText, isCount, parseJson, row } from "../json.ts";
import { storeEnv } from "../platform-registry.ts";
import type { PlatformId } from "../platform-registry.ts";
import { BASE_COUNTER_KEYS, BASE_OPTIONAL_COUNTER_KEYS } from "./counters.ts";
import type { Counters } from "./counters.ts";
import type {
  HostNote,
  HostNotes,
  HostRole,
  HostUnavailable,
  HostUsageFs,
  ReadBudget,
  StoreQuery,
  StoreRead,
} from "./store.ts";

/** `fallback` is the store's folder when neither the launch nor its variable moves it. */
export const storeRoot = (
  { storeDir, env }: StoreQuery,
  platform: PlatformId,
  fallback: string
) => {
  const variable = storeEnv(platform);
  const moved = variable === null ? undefined : env(variable);

  return [storeDir, moved].find(hasText) ?? fallback;
};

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

/** A counter without a name is not read. */
export type FieldMap = { input: string; output: string } & Partial<
  Record<(typeof BASE_OPTIONAL_COUNTER_KEYS)[number], string>
> & {
    /** The counters that the store also counts in its input; `mapCounters` takes them out, because `input` is uncached on every platform. */
    inputHolds?: readonly ("cacheRead" | "cacheWrite")[];
  };

/** Undefined when a mapped counter is no count, or when the input is smaller than what it holds. */
export const mapCounters = (
  value: unknown,
  names: FieldMap
): Counters | undefined => {
  const r = row(value);
  const input = r?.[names.input];
  const output = r?.[names.output];

  if (!r || !isCount(input) || !isCount(output)) {
    return undefined;
  }

  const out: Counters = { input, output };

  for (const key of BASE_OPTIONAL_COUNTER_KEYS) {
    const field = names[key];
    const n = field === undefined ? undefined : r[field];

    if (n === undefined) {
      continue;
    }

    if (!isCount(n)) {
      return undefined;
    }

    out[key] = n;
  }

  for (const key of names.inputHolds ?? []) {
    out.input -= out[key] ?? 0;
  }

  return out.input < 0 ? undefined : out;
};

/** For a store that gives null for a counter that it leaves out. */
export const mapNullableCounters = (value: unknown, names: FieldMap) =>
  mapCounters(
    Object.fromEntries(
      Object.entries(row(value) ?? {}).filter(([, counter]) => counter !== null)
    ),
    names
  );

/** An invalid split, or one above `cacheWrite`, leaves the total alone. */
export const cacheSplit = (target: Counters, short: unknown, long: unknown) => {
  if (
    (short !== undefined && !isCount(short)) ||
    (long !== undefined && !isCount(long)) ||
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

const tryJson = (raw: string): JsonValue | undefined => {
  try {
    return parseJson(raw);
  } catch {
    return undefined;
  }
};

/**
 * Each non-blank transcript line as its object, or null when the JSON is not one.
 *
 * @yields {JsonObject | null | undefined} `undefined` for a line that does not parse; a caller that returns there stops at the first bad line.
 */
export function* transcriptRows(
  text: string
): Generator<JsonObject | null | undefined> {
  for (const line of text.split(/\r?\n/u)) {
    if (!line.trim()) {
      continue;
    }

    const value = tryJson(line);

    yield value === undefined ? undefined : row(value);
  }
}

export interface RecordTime {
  atMs: number;
  /** Set for a time without a fraction, which can lie up to a second before the real time. */
  wholeSecond?: true;
}

export const recordTime = (value: unknown): RecordTime | undefined => {
  const atMs = typeof value === "string" ? Date.parse(value) : Number.NaN;

  return typeof value === "string" && Number.isFinite(atMs)
    ? { atMs, ...(!/\.\d+/u.test(value) && { wholeSecond: true }) }
    : undefined;
};

export const MAX_DESCENDANTS = 256;

export const MAX_FILE_BYTES = 64 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 256 * 1024 * 1024;

/** Whether the budget still covers `size` bytes; one that does not is spent and noted, so the read stops. */
export const fitsBudget = (
  budget: ReadBudget,
  size: number,
  notes: HostNotes,
  role: HostRole
) => {
  if (budget.remaining > 0 && size <= budget.remaining) {
    return true;
  }

  budget.remaining = 0;
  note(notes, role, "read budget reached");

  return false;
};

export const spendBudget = (budget: ReadBudget, bytes: number) => {
  budget.remaining = Math.max(0, budget.remaining - bytes);
};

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
  result: StoreRead,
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
  result: StoreRead,
  role: HostRole,
  oversizedSubagent: HostNote = "subagents over size cap"
): string | undefined => {
  let text: string | undefined;

  try {
    const { text: readText, stop } = readTranscript(fs, file, budget);
    text = readText;

    if (text === undefined) {
      if (stop === "budget") {
        note((result.notes ??= {}), role, "read budget reached");
      } else if (role === "host") {
        result.unavailable = hostUnavailable(stop);
      } else {
        note(
          (result.notes ??= {}),
          role,
          subagentNote(stop, oversizedSubagent)
        );
      }
    }
  } catch (error) {
    readFailed(result, role, readErrorReason(error));
  }

  return text;
};

/** Whether a subagent's file changed since the window started; a file that cannot be checked is noted. */
export const isLiveChild = (
  fs: HostUsageFs,
  file: string,
  { startMs }: StoreQuery,
  notes: HostNotes
) => {
  let stat: ReturnType<HostUsageFs["stat"]> = null;

  try {
    stat = fs.stat(file);
  } catch {
    // The missing stat below names the file as unreadable.
  }

  if (!stat) {
    note(notes, "subagent", "unreadable files");

    return false;
  }

  return stat.mtimeMs >= startMs;
};

const READ_ERROR_CODES = [
  "ENOENT",
  "EACCES",
  "EPERM",
  "EBUSY",
  "EMFILE",
] as const;

/** A record that already names its counters as Dispatch does. */
export const COUNTER_FIELDS: FieldMap = {
  input: "input",
  output: "output",
  cacheRead: "cacheRead",
  cacheWrite: "cacheWrite",
  reasoning: "reasoning",
};

export const baseCounters = (value: unknown): Counters | undefined => {
  const out = mapCounters(value, COUNTER_FIELDS);
  const r = row(value);

  if (out && r) {
    cacheSplit(out, r["cacheWrite5m"], r["cacheWrite1h"]);
  }

  return out;
};

export const hasUsageTokens = (counts: Counters) =>
  BASE_COUNTER_KEYS.some((key) => (counts[key] ?? 0) > 0);
