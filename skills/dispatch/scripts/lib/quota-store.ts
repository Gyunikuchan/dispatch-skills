import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type {
  DeadCliEntry,
  DeadCliKey,
  DeadCliRecord,
  EmptyOutputKey,
  EmptyOutputRecord,
  QuotaGeneration,
  QuotaKey,
  QuotaObservation,
} from "../toolkit/types.ts";
import { isRecord } from "./config.ts";
import { nodeErrorCode, publishExclusive } from "./fs-ext.ts";
import { parseJson, sha256 } from "./integrity.ts";
import type { JsonValue } from "./integrity.ts";
import { nodeLinkFs } from "./node-fs-ext.ts";
import { canonicalRepositoryRoot, readManifest } from "./session.ts";

interface QuotaStoreOptions {
  sessionDir: string;
  repositoryRoot: string;
  bucketWidth: number;
}

interface QuotaState {
  generations: QuotaGeneration[];
  observations: QuotaObservation[];
  warnings: string[];
}

const WARNING = "Quota state unavailable; use the normal platform cascade.";

const REPROBE_WARNING =
  "Quota reprobe not applied; kept the prior generation after repeated file-sharing refusals.";

// NOTE: the codes renameRetrying treats as transient (private to lib/node-fs-ext.ts); the fallback read refuses the same way.
const TRANSIENT_REPLACE = new Set(["EPERM", "EACCES", "EBUSY"]);

const samePath = (a: string, b: string) =>
  process.platform === "win32"
    ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
    : path.resolve(a) === path.resolve(b);

const tuple = (key: QuotaKey) =>
  JSON.stringify(["v2", key.platform, key.model, key.mode]);

const copyKey = (key: QuotaKey) => ({
  platform: key.platform,
  model: key.model,
  mode: key.mode,
});

const validKey = (key: QuotaKey) =>
  typeof key.platform === "string" &&
  !!key.platform.trim() &&
  typeof key.mode === "string" &&
  !!key.mode.trim() &&
  (key.model === null ||
    (typeof key.model === "string" && !!key.model.trim())) &&
  Buffer.byteLength(tuple(key)) <= 2048;

const isKeyShape = (value: unknown): value is QuotaKey =>
  isRecord(value) &&
  typeof value["platform"] === "string" &&
  typeof value["mode"] === "string" &&
  (value["model"] === null || typeof value["model"] === "string");

const isGenerationId = (value: unknown) =>
  typeof value === "string" && /^[a-f0-9-]{36}$/u.test(value);

const validGeneration = (
  value: unknown,
  key: QuotaKey
): value is QuotaGeneration =>
  isRecord(value) &&
  value["schemaVersion"] === 2 &&
  isKeyShape(value["key"]) &&
  validKey(value["key"]) &&
  tuple(value["key"]) === tuple(key) &&
  isGenerationId(value["generation"]);

const isObservation = (row: QuotaGeneration): row is QuotaObservation =>
  "observedAt" in row &&
  typeof row.observedAt === "number" &&
  Number.isSafeInteger(row.observedAt) &&
  "bucket" in row &&
  typeof row.bucket === "number";

const missing = (error: unknown) => nodeErrorCode(error) === "ENOENT";

const realAncestors = (file: string) => {
  const target = path.resolve(file);
  const { root } = path.parse(target);

  let current = root;

  for (const part of target
    .slice(root.length)
    .split(path.sep)
    .filter(Boolean)) {
    current = path.join(current, part);

    try {
      const info = fs.lstatSync(current);

      if (
        info.isSymbolicLink() ||
        !samePath(fs.realpathSync(current), current)
      ) {
        throw new Error("Linked quota path");
      }
    } catch (error) {
      if (!missing(error)) {
        throw error;
      }
    }
  }
};

const ownedSession = (options: QuotaStoreOptions) => {
  const repo = fs.realpathSync(options.repositoryRoot);
  const session = path.resolve(options.sessionDir);

  realAncestors(session);
  realAncestors(path.join(session, "manifest.json"));
  const manifest = readManifest(session);

  if (
    manifest.repositoryRoot !== canonicalRepositoryRoot(repo) ||
    !samePath(
      session,
      path.join(repo, ".scratch", "dispatch-skills", manifest.folderName)
    )
  ) {
    throw new Error("Quota session ownership mismatch");
  }

  return session;
};

const directory = (options: QuotaStoreOptions, key: QuotaKey) => {
  if (
    !Number.isSafeInteger(options.bucketWidth) ||
    options.bucketWidth <= 0 ||
    !validKey(key)
  ) {
    throw new Error("Invalid quota key or bucket width");
  }

  const dir = path.join(
    ownedSession(options),
    ".state",
    "quota",
    sha256(tuple(key))
  );

  realAncestors(dir);

  return dir;
};

const readRecord = (file: string, limit: number) => {
  realAncestors(file);
  let fd: number;

  try {
    if (!fs.lstatSync(file).isFile()) {
      throw new Error("Quota record is not a file");
    }

    fd = fs.openSync(file, "r");
  } catch (error) {
    if (missing(error)) {
      return null;
    }

    throw error;
  }

  try {
    const bytes = Buffer.alloc(limit + 1);

    let count: number;
    let total = 0;

    while (
      total < bytes.length &&
      (count = fs.readSync(fd, bytes, total, bytes.length - total, null)) > 0
    ) {
      total += count;
    }

    if (total > limit) {
      throw new Error("Oversized quota record");
    }

    return parseJson(bytes.subarray(0, total).toString("utf-8"));
  } finally {
    fs.closeSync(fd);
  }
};

const marker = (dir: string, key: QuotaKey, create: boolean) => {
  const file = path.join(dir, "generation.json");
  let value = readRecord(file, 8192);

  if (value === null && create) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

    const fresh: QuotaGeneration = {
      schemaVersion: 2,
      key: copyKey(key),
      generation: crypto.randomUUID(),
    };

    publishExclusive(nodeLinkFs, file, JSON.stringify(fresh));
    value = readRecord(file, 8192);
  }

  if (value === null) {
    return null;
  }

  if (!validGeneration(value, key)) {
    throw new Error("Invalid quota generation");
  }

  return value;
};

/** Read only the exact marker and two buckets for each configured key, including reserves. */
export const readQuotaState = (
  options: QuotaStoreOptions,
  keys: readonly QuotaKey[],
  now: number
) => {
  const result: QuotaState = {
    generations: [],
    observations: [],
    warnings: [],
  };

  if (!Number.isSafeInteger(now) || now < 0) {
    return { ...result, warnings: [WARNING] };
  }

  for (const key of keys) {
    try {
      const dir = directory(options, key);
      const generation = marker(dir, key, true);

      if (generation === null) {
        continue;
      }

      const observations: QuotaObservation[] = [];
      const bucket = Math.floor(now / options.bucketWidth);

      for (const number of [bucket, bucket - 1]) {
        if (number < 0) {
          continue;
        }

        try {
          const value = readRecord(
            path.join(dir, `${generation.generation}.${number}.json`),
            4096
          );

          if (value === null) {
            continue;
          }

          if (
            !validGeneration(value, key) ||
            value.generation !== generation.generation ||
            !isObservation(value) ||
            value.bucket !== number ||
            value.observedAt < 0 ||
            Math.floor(value.observedAt / options.bucketWidth) !== number ||
            value.observedAt > now
          ) {
            throw new Error("Invalid quota observation");
          }

          if (now - value.observedAt < options.bucketWidth) {
            observations.push(value);
          }
        } catch {
          if (!result.warnings.length) {
            result.warnings.push(WARNING);
          }
        }
      }

      result.generations.push(generation);
      result.observations.push(...observations);
    } catch {
      if (!result.warnings.length) {
        result.warnings.push(WARNING);
      }
    }
  }

  return result;
};

/** Publication never changes a marker, including for a late old-generation completion. */
export const publishQuotaFailure = (
  options: QuotaStoreOptions,
  key: QuotaKey,
  generation: string,
  observedAt: number
) => {
  try {
    const row: QuotaObservation = {
      schemaVersion: 2,
      key: copyKey(key),
      generation,
      observedAt,
      bucket: Math.floor(observedAt / options.bucketWidth),
    };

    if (
      !validKey(row.key) ||
      !isGenerationId(row.generation) ||
      !Number.isSafeInteger(observedAt) ||
      observedAt < 0
    ) {
      throw new Error("Invalid quota observation");
    }

    const dir = directory(options, key);
    const file = path.join(dir, `${generation}.${row.bucket}.json`);

    realAncestors(path.join(dir, "generation.json"));
    realAncestors(file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

    return {
      published: publishExclusive(nodeLinkFs, file, JSON.stringify(row)),
    };
  } catch {
    return { published: false, warning: WARNING };
  }
};

/** Reset one exact key; concurrent replacements retain the last complete generation. */
export const reprobeQuota = (
  options: QuotaStoreOptions,
  key: QuotaKey
): Omit<QuotaGeneration, "generation"> & {
  generation: string | null;
  warning?: string;
} => {
  const dir = directory(options, key);
  const file = path.join(dir, "generation.json");

  realAncestors(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  let previous: JsonValue | null;

  try {
    previous = readRecord(file, 8192);
  } catch {
    previous = null;
  }

  const generation: QuotaGeneration = {
    schemaVersion: 2,
    key: copyKey(key),
    generation: crypto.randomUUID(),
  };

  /* oxlint-disable anti-slop/no-known-value-widening -- previous is parsed JSON of the same generation schema; the unknown shape guard is intentional. */
  const prior: QuotaGeneration | null = validGeneration(previous, key)
    ? previous
    : null;

  // NOTE: Windows can refuse an overlapping rename; a completed concurrent reset satisfies this reprobe.
  const concurrent = () => {
    let current: JsonValue | null;

    try {
      current = readRecord(file, 8192);
    } catch {
      return null;
    }

    return validGeneration(current, key) &&
      (prior === null || current.generation !== prior.generation)
      ? current
      : null;
  };
  /* oxlint-enable anti-slop/no-known-value-widening */

  for (let attempt = 0; ; attempt += 1) {
    try {
      nodeLinkFs.writeAtomic(file, JSON.stringify(generation));

      return generation;
    } catch (error) {
      if (
        process.platform !== "win32" ||
        !TRANSIENT_REPLACE.has(String(nodeErrorCode(error)))
      ) {
        throw error;
      }

      const won = concurrent();

      if (won !== null) {
        return won;
      }

      if (attempt >= 1) {
        // The prior generation stays on disk; a missing marker is recreated fresh on the next read, so nothing old revives.
        // An unpersisted generation ID is never returned.
        return prior === null
          ? { ...generation, generation: null, warning: REPROBE_WARNING }
          : { ...prior, warning: REPROBE_WARNING };
      }
    }
  }
};

// SECTION: Empty-output breaker

export interface EmptyOutputSnapshot {
  records: EmptyOutputRecord[];
  warnings: string[];
}

const RECORD_LIMIT = 4096;

const emptyOutputKeyValid = (key: EmptyOutputKey) =>
  typeof key.platform === "string" &&
  !!key.platform.trim() &&
  (key.model === null ||
    (typeof key.model === "string" && !!key.model.trim())) &&
  Buffer.byteLength(JSON.stringify(["v2", key.platform, key.model])) <= 2048;

const emptyOutputDirectory = (
  options: QuotaStoreOptions,
  key: EmptyOutputKey
) => {
  if (!emptyOutputKeyValid(key)) {
    throw new Error("Invalid empty-output key");
  }

  const dir = path.join(
    ownedSession(options),
    ".state",
    "quota",
    `empty-output-${sha256(JSON.stringify(["v2", key.platform, key.model]))}`
  );

  realAncestors(dir);

  return dir;
};

// Newest first; a store that does not exist yet holds no records.
const recordSeqs = (dir: string) => {
  let names: string[];

  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    if (missing(error)) {
      return [];
    }

    throw error;
  }

  return names
    .flatMap((name) => {
      const seq = /^(?<seq>[1-9]\d*)\.json$/u.exec(name)?.groups?.["seq"];

      return seq === undefined ? [] : [Number(seq)];
    })
    .filter((seq) => Number.isSafeInteger(seq))
    .toSorted((a, b) => b - a);
};

const emptyOutputRecordOf = (
  value: unknown,
  key: EmptyOutputKey,
  seq: number
): EmptyOutputRecord => {
  if (!isRecord(value)) {
    throw new Error("Invalid empty-output record");
  }

  const { kind, observedAt } = value;

  if (
    value["schemaVersion"] !== 2 ||
    (kind !== "empty-output-failure" && kind !== "empty-output-reset") ||
    value["platform"] !== key.platform ||
    value["model"] !== key.model ||
    value["seq"] !== seq ||
    typeof observedAt !== "number" ||
    !Number.isSafeInteger(observedAt) ||
    observedAt < 0
  ) {
    throw new Error("Invalid empty-output record");
  }

  return {
    schemaVersion: 2,
    kind,
    platform: key.platform,
    model: key.model,
    seq,
    observedAt,
  };
};

// Stops at the latest reset (every reset kind ends in "-reset"): older records cannot change the open state.
const readSinceReset = <T extends { kind: string }>(
  dir: string,
  parse: (value: unknown, seq: number) => T
) => {
  const records: T[] = [];

  for (const seq of recordSeqs(dir)) {
    const record = parse(
      readRecord(path.join(dir, `${seq}.json`), RECORD_LIMIT),
      seq
    );

    records.push(record);

    if (record.kind.endsWith("-reset")) {
      break;
    }
  }

  return records.toReversed();
};

export const readEmptyOutputBreaker = (
  options: QuotaStoreOptions,
  key: EmptyOutputKey
): EmptyOutputSnapshot => {
  try {
    return {
      records: readSinceReset(
        emptyOutputDirectory(options, key),
        (value, seq) => emptyOutputRecordOf(value, key, seq)
      ),
      warnings: [],
    };
  } catch {
    return { records: [], warnings: [WARNING] };
  }
};

// NOTE: EEXIST retries the next seq, so concurrent writers never overwrite or share a seq.
const publishSeq = <T extends object>(
  dir: string,
  record: (seq: number) => T
): T => {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  for (let seq = (recordSeqs(dir)[0] ?? 0) + 1; ; seq += 1) {
    const row = record(seq);

    if (
      publishExclusive(
        nodeLinkFs,
        path.join(dir, `${seq}.json`),
        JSON.stringify(row)
      )
    ) {
      return row;
    }
  }
};

const publishEmptyOutput = (
  options: QuotaStoreOptions,
  key: EmptyOutputKey,
  kind: EmptyOutputRecord["kind"],
  observedAt: number
): EmptyOutputRecord => {
  if (!Number.isSafeInteger(observedAt) || observedAt < 0) {
    throw new Error("Invalid empty-output observation");
  }

  return publishSeq(emptyOutputDirectory(options, key), (seq) => ({
    schemaVersion: 2,
    kind,
    platform: key.platform,
    model: key.model,
    seq,
    observedAt,
  }));
};

const tryPublishEmptyOutput = (
  options: QuotaStoreOptions,
  key: EmptyOutputKey,
  kind: EmptyOutputRecord["kind"],
  observedAt: number
) => {
  try {
    publishEmptyOutput(options, key, kind, observedAt);

    return { published: true };
  } catch {
    return { published: false, warning: WARNING };
  }
};

export const recordEmptyOutputFailure = (
  options: QuotaStoreOptions,
  key: EmptyOutputKey,
  observedAt: number
) => tryPublishEmptyOutput(options, key, "empty-output-failure", observedAt);

export const resetEmptyOutputBreaker = (
  options: QuotaStoreOptions,
  key: EmptyOutputKey,
  observedAt: number
) => tryPublishEmptyOutput(options, key, "empty-output-reset", observedAt);

// Explicit reprobe: a write failure surfaces to the caller instead of failing open.
export const reprobeEmptyOutputBreaker = (
  options: QuotaStoreOptions,
  key: EmptyOutputKey,
  observedAt: number
) => publishEmptyOutput(options, key, "empty-output-reset", observedAt);

// SECTION: Dead-CLI breaker

const safeInt = (value: unknown): value is number =>
  Number.isSafeInteger(value);

const validDeadCli = (value: unknown, seq: number): value is DeadCliRecord =>
  isRecord(value) &&
  value["schemaVersion"] === 2 &&
  value["seq"] === seq &&
  typeof value["platform"] === "string" &&
  typeof value["slot"] === "string" &&
  safeInt(value["observedAt"]) &&
  (value["kind"] === "round-failure"
    ? typeof value["review"] === "string" &&
      safeInt(value["round"]) &&
      (value["cls"] === "empty-output" ||
        value["cls"] === "not-found" ||
        value["cls"] === "timeout")
    : value["kind"] === "round-reset" &&
      (value["reason"] === "settled" || value["reason"] === "reprobe") &&
      (value["review"] === undefined || typeof value["review"] === "string") &&
      (value["round"] === undefined || safeInt(value["round"])));

const deadCliRecordOf = (value: unknown, seq: number) => {
  if (!validDeadCli(value, seq)) {
    throw new Error("Invalid dead-CLI record");
  }

  return value;
};

const deadCliRoot = (options: QuotaStoreOptions) =>
  path.join(ownedSession(options), ".state", "quota", "dead-cli");

// The slot id (for example codex[0]) never reaches the filesystem: the directory name is a hash.
const deadCliDirectory = (options: QuotaStoreOptions, key: DeadCliKey) => {
  const dir = path.join(
    deadCliRoot(options),
    sha256(JSON.stringify(["v2", key.platform, key.slot]))
  );

  realAncestors(dir);

  return dir;
};

// Fail open: a corrupt or unreadable store reads closed.
export const readDeadCliBreaker = (
  options: QuotaStoreOptions,
  key: DeadCliKey
) => {
  try {
    return {
      records: readSinceReset(deadCliDirectory(options, key), deadCliRecordOf),
    };
  } catch {
    return { records: [] };
  }
};

// Throws on a store fault: the reprobe surfaces it, the voice ignores it.
export const publishDeadCli = (
  options: QuotaStoreOptions,
  key: DeadCliKey,
  entry: DeadCliEntry,
  observedAt: number
) =>
  publishSeq(deadCliDirectory(options, key), (seq): DeadCliRecord => ({
    schemaVersion: 2,
    ...entry,
    platform: key.platform,
    slot: key.slot,
    seq,
    observedAt,
  }));

// Explicit reprobe resets every slot of the platform; a write failure surfaces; an absent store may create `.state/quota`, never `dead-cli`.
export const reprobeDeadCliBreaker = (
  options: QuotaStoreOptions,
  platform: string,
  observedAt: number
) => {
  const root = deadCliRoot(options);

  realAncestors(root);
  // A regular file at the quota path fails here on every OS; an absent store gains `.state/quota` only, and `dead-cli` stays absent.
  fs.mkdirSync(path.dirname(root), { recursive: true, mode: 0o700 });

  for (const name of fs.existsSync(root) ? fs.readdirSync(root) : []) {
    let newest: DeadCliRecord | undefined;

    try {
      newest = readSinceReset(path.join(root, name), deadCliRecordOf).at(-1);
    } catch {
      // A corrupt store reads closed, so it holds no open breaker to reset.
      continue;
    }

    if (newest?.platform === platform) {
      publishDeadCli(
        options,
        newest,
        { kind: "round-reset", reason: "reprobe" },
        observedAt
      );
    }
  }
};
