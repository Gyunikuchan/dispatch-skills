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
  StoreQuery,
  StoreRead,
} from "./store.ts";

/** `fallback` is the store's folder when neither the launch nor its variable moves it. */
export const storeRoot = (
  { storeDir, env }: Pick<StoreQuery, "storeDir" | "env">,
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

function* linesOf(input: string | Buffer): Generator<string> {
  if (typeof input === "string") {
    yield* input.split("\n");

    return;
  }

  // One line at a time, because one string cannot hold a file above about 512 MiB.
  for (let start = 0; start < input.length;) {
    const newline = input.indexOf("\n", start);
    const end = newline === -1 ? input.length : newline;

    yield input.toString("utf-8", start, end);
    start = end + 1;
  }
}

/**
 * Each non-blank transcript line as its object, or null when the JSON is not one.
 *
 * @yields {JsonObject | null | undefined} `undefined` for a line that does not parse; a caller that returns there stops at the first bad line.
 */
export function* transcriptRows(
  input: string | Buffer
): Generator<JsonObject | null | undefined> {
  // A `\r` that stays before the split is JSON whitespace.
  for (const line of linesOf(input)) {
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

/** The decoded bytes of a transcript; undefined when it cannot be read, which is noted. */
export const readRoleTranscript = (
  fs: HostUsageFs,
  file: string,
  result: StoreRead,
  role: HostRole
): Buffer | undefined => {
  const unread = (reason: "zstd unavailable" | "read-error:ENOENT") => {
    if (role === "host") {
      result.unavailable = reason;
    } else {
      note(
        (result.notes ??= {}),
        role,
        reason === "zstd unavailable" ? reason : "unreadable files"
      );
    }
  };

  try {
    if (!fs.stat(file)) {
      unread("read-error:ENOENT");
    } else if (!file.endsWith(".zst")) {
      return fs.read(file);
    } else if (fs.decompress) {
      return fs.decompress(fs.read(file));
    } else {
      unread("zstd unavailable");
    }
  } catch (error) {
    readFailed(result, role, readErrorReason(error));
  }

  return undefined;
};

/** The time that `timeOf` gives for the last record it accepts. Searches the bytes backwards and parses only the lines that hold the JSON string `word`, because a parse of every line of a large transcript costs seconds. */
export const lastRecordTime = (
  data: Buffer,
  word: string,
  timeOf: (record: JsonObject) => unknown
) => {
  const quoted = JSON.stringify(word);
  let at = data.lastIndexOf(quoted);

  while (at !== -1) {
    const start = data.lastIndexOf("\n", at) + 1;
    const end = data.indexOf("\n", at);

    // The host may be writing the last line, which then does not parse.
    const record = row(
      tryJson(data.toString("utf-8", start, end === -1 ? data.length : end))
    );

    const time = record && recordTime(timeOf(record));

    if (time) {
      return time.atMs;
    }

    // A negative offset would count from the end again.
    at = start === 0 ? -1 : data.lastIndexOf(quoted, start - 1);
  }

  return null;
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
