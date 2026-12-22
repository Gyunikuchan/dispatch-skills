// Dispatch config load and strict validation (ADR 0001,
// spec §14). The first existing candidate loads wholly (no merge); `config.sample.jsonc` is the validation
// reference only. Every problem names the sample so users can diff against it.

import fs from "node:fs";
import path from "node:path";

import { errorMessage, nodeErrorCode } from "./fs-ext.ts";
import { sortedJson } from "./integrity.ts";
import { isNonBlank, isRecord, parseJson } from "./json.ts";
import type { JsonObject } from "./json.ts";
import { isLevel, LEVELS } from "./level.ts";
import {
  normalizePlatform,
  isPlatformId,
  PLATFORMS,
  SANDBOX_PLATFORMS,
} from "./platform-registry.ts";

/** Whether the next significant character (skipping whitespace and comments) closes a container. */
const closesNext = (text: string, from: number) => {
  let index = from;

  while (index < text.length) {
    const char = text[index];

    if (char === " " || char === "\t" || char === "\r" || char === "\n") {
      index += 1;
    } else if (char === "/" && text[index + 1] === "/") {
      while (index < text.length && text[index] !== "\n") {
        index += 1;
      }
    } else if (char === "/" && text[index + 1] === "*") {
      const end = text.indexOf("*/", index + 2);
      index = end === -1 ? text.length : end + 2;
    } else {
      return char === "}" || char === "]";
    }
  }

  return false;
};

const SAMPLE_NAME = "config.sample.jsonc";

export const CONFIG_CANDIDATES = [
  "config.local.jsonc",
  "config.jsonc",
] as const;

export const HINT = `diff against ${SAMPLE_NAME}`;

export const TABLES = [
  "reasoning",
  "coding",
  "utility",
  "phases",
  "diagnostics",
  "write-concurrency",
  "pricing",
];

const PHASES = ["plan-review", "code-review"];
const KNOBS = ["targets", "rounds"];

type DispatchConfig = JsonObject;

// SECTION: JSONC

/** Strips `//` and block comments and trailing commas outside strings. */
export const stripJsonc = (text: string) => {
  let out = "";
  let quote = "";

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] ?? "";
    const next = text[index + 1];

    if (quote) {
      out += char;

      if (char === "\\") {
        out += next ?? "";
        index += 1;
      } else if (char === quote) {
        quote = "";
      }

      continue;
    }

    if (char === '"' || char === "'") {
      quote = char;
      out += char;
      continue;
    }

    if (char === "/" && next === "/") {
      while (index < text.length && text[index] !== "\n") {
        index += 1;
      }

      out += "\n";
      continue;
    }

    if (char === "/" && next === "*") {
      const end = text.indexOf("*/", index + 2);

      if (end === -1) {
        throw new SyntaxError("Unterminated block comment in JSONC");
      }

      index = end + 1;
      continue;
    }

    if (char === "," && closesNext(text, index + 1)) {
      continue;
    }

    out += char;
  }

  return out;
};

export const parseJsonc = (text: string) => parseJson(stripJsonc(text));

// SECTION: Load

export type ReadFile = (file: string) => string | null;

// Only ENOENT means absent: an unreadable higher-precedence file must not silently fall through.
export const readReal: ReadFile = (file) => {
  try {
    return fs.readFileSync(file, "utf-8");
  } catch (error) {
    if (nodeErrorCode(error) === "ENOENT") {
      return null;
    }

    throw error;
  }
};

interface LoadedConfig {
  config: DispatchConfig;
  path: string;
}

/** Loads the first existing candidate under `skillRoot` wholly; absent optional tables become empty maps. */
export const loadConfig = (skillRoot: string, read: ReadFile = readReal) => {
  const candidates = CONFIG_CANDIDATES.map((name) =>
    path.join(skillRoot, name)
  );

  for (const file of candidates) {
    const text = read(file);

    if (text === null) {
      continue;
    }

    const parsed: unknown = parseJsonc(text);

    const config: DispatchConfig = isRecord(parsed)
      ? {
          ...parsed,
          coding: parsed["coding"] ?? {},
          utility: parsed["utility"] ?? {},
          phases: parsed["phases"] ?? {},
        }
      : {};

    if (!isRecord(parsed)) {
      throw new Error(`${file}: config must be a JSON object (${HINT}).`);
    }

    return { config, path: file } satisfies LoadedConfig;
  }

  throw new Error(
    `Config file not found: tried ${candidates.join(", ")}. Copy ${SAMPLE_NAME} to config.local.jsonc or config.jsonc.`
  );
};

export type CandidateConfig =
  | ({ ok: true } & LoadedConfig)
  | { ok: false; path: string | null; message: string };

/**
 * `loadConfig` that reports a fault instead of throwing, plus the candidate file that faulted:
 * a null path means "no config", a fault after one existed means "bad config".
 */
export const loadCandidateConfig = (
  skillRoot: string,
  read: ReadFile = readReal
): CandidateConfig => {
  let seen: string | null = null;

  const tracked: ReadFile = (file) => {
    try {
      const text = read(file);
      seen ??= text === null ? null : file;

      return text;
    } catch (error) {
      seen ??= file;
      throw error;
    }
  };

  try {
    return { ok: true, ...loadConfig(skillRoot, tracked) };
  } catch (error) {
    return {
      ok: false,
      path: seen,
      message: errorMessage(error),
    };
  }
};

// SECTION: Validation

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string");

const canonical = (key: string) => normalizePlatform(key.toLowerCase());

const nonNegativeInt = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const positiveInt = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

export const goodName = (value: unknown): value is string =>
  isNonBlank(value) && !value.trim().endsWith(":");

const checkLevelConfig = (
  where: string,
  value: unknown,
  problems: string[],
  utility = false
) => {
  const desc = utility
    ? "model, context-limit and optional effort"
    : "model and optional effort";

  if (!isRecord(value)) {
    problems.push(`${where} must be an object with ${desc} (${HINT}).`);

    return;
  }

  const valid = utility ? "model, effort, context-limit" : "model, effort";

  const validKeys = utility
    ? ["model", "effort", "context-limit"]
    : ["model", "effort"];

  for (const key of Object.keys(value)) {
    if (!validKeys.includes(key)) {
      problems.push(
        `${where} has unrecognized key "${key}". Valid keys: ${valid} (${HINT}).`
      );
    }
  }

  const { model } = value;

  if (model === undefined) {
    problems.push(`${where}.model is required (${HINT}).`);
  } else if (!(
    goodName(model) ||
    (Array.isArray(model) && model.length > 0 && model.every(goodName))
  )) {
    problems.push(
      `${where}.model must be a nonblank string or non-empty array of nonblank strings (${HINT}).`
    );
  } else if (Array.isArray(model)) {
    const dup = model.find((item, index) => model.indexOf(item) !== index);

    if (dup !== undefined) {
      problems.push(`${where}.model has duplicate alias "${dup}" (${HINT}).`);
    }
  }

  if ("effort" in value && !goodName(value["effort"])) {
    problems.push(
      `${where}.effort must be a string and not blank; omit it for the platform default (${HINT}).`
    );
  }

  if (
    utility &&
    (value["context-limit"] === undefined ||
      !positiveInt(value["context-limit"]))
  ) {
    problems.push(
      `${where}.context-limit must be a positive integer (${HINT}).`
    );
  }
};

const checkLevelMap = (where: string, value: unknown, problems: string[]) => {
  if (!isRecord(value)) {
    problems.push(`${where} must be an object keyed by level (${HINT}).`);

    return;
  }

  if (!Object.keys(value).length) {
    problems.push(`${where} must define at least one level (${HINT}).`);
  }

  for (const [key, entry] of Object.entries(value)) {
    if (isLevel(key)) {
      checkLevelConfig(`${where}.${key}`, entry, problems);
    } else {
      problems.push(
        `${where} has unrecognized key "${key}". Valid keys: ${LEVELS.join(", ")} (${HINT}).`
      );
    }
  }
};

const checkReadPlatformKeys = (
  where: string,
  value: JsonObject,
  platform: string,
  sandboxed: boolean,
  valid: string,
  problems: string[]
) => {
  for (const [key, field] of Object.entries(value)) {
    if (key === "targets") {
      continue;
    }

    if (key === "nativeSubagentsOnly" || (key === "sandbox" && sandboxed)) {
      if (typeof field !== "boolean") {
        problems.push(`${where}.${key} must be a boolean (${HINT}).`);
      }
    } else if (key === "sandbox") {
      problems.push(
        `${where}.sandbox is not supported for ${platform}; remove it (${HINT}).`
      );
    } else {
      problems.push(
        `${where} has unrecognized key "${key}". Valid keys: ${valid} (${HINT}).`
      );
    }
  }
};

const checkReadPlatform = (
  where: string,
  value: unknown,
  platform: string,
  problems: string[]
) => {
  const sandboxed = SANDBOX_PLATFORMS.has(platform);

  const valid = sandboxed
    ? "sandbox, nativeSubagentsOnly, targets"
    : "nativeSubagentsOnly, targets";

  if (!isRecord(value)) {
    problems.push(`${where} must be an object with keys ${valid} (${HINT}).`);

    return;
  }

  checkReadPlatformKeys(where, value, platform, sandboxed, valid, problems);

  const { targets } = value;

  if (!Array.isArray(targets) || !targets.length) {
    problems.push(
      `${where}.targets must be a non-empty array of level maps (${HINT}).`
    );

    return;
  }

  const seen = new Map<string, number>();

  for (const [index, target] of targets.entries()) {
    checkLevelMap(`${where}.targets[${index}]`, target, problems);

    if (!isRecord(target)) {
      continue;
    }

    const key = sortedJson(target);
    const first = seen.get(key);

    if (first === undefined) {
      seen.set(key, index);
    } else {
      problems.push(
        `${where}.targets[${index}] duplicates targets[${first}] (${HINT}).`
      );
    }

    // A native subagent launch has no CLI default effort to fall back on.
    if (value["nativeSubagentsOnly"] !== true) {
      continue;
    }

    for (const [level, entry] of Object.entries(target)) {
      if (isLevel(level) && isRecord(entry) && entry["effort"] === undefined) {
        problems.push(
          `${where}.targets[${index}].${level}.effort is required when nativeSubagentsOnly is true (${HINT}).`
        );
      }
    }
  }
};

const checkPlatformTable = (
  table: string,
  value: unknown,
  problems: string[],
  one: (where: string, entry: unknown, platform: string) => void
) => {
  if (!isRecord(value)) {
    problems.push(
      `"${table}" must be an object mapping platform key to settings (${HINT}).`
    );

    return [];
  }

  const seen = new Map<string, string>();

  for (const [key, entry] of Object.entries(value)) {
    if (key === "all") {
      problems.push(
        `${table} cannot use reserved pin keyword "all" as a platform key (${HINT}).`
      );
      continue;
    }

    const platform = canonical(key);

    if (!isPlatformId(platform)) {
      problems.push(
        `${table}: unknown platform "${key}" (expected ${PLATFORMS.join(", ")}).`
      );
      continue;
    }

    const prior = seen.get(platform);

    if (prior !== undefined) {
      problems.push(
        `${table}: duplicate platform "${platform}" (keys "${prior}" and "${key}" normalize to the same platform).`
      );
      continue;
    }

    seen.set(platform, key);
    one(`${table}.${key}`, entry, platform);
  }

  return [...seen.keys()];
};

const WRAP_UP_KEYS = new Set([
  "floorMs",
  "softCapMs",
  "peerGraceFactor",
  "peerGraceMinMs",
]);

const isWrapUpEntry = (entry: unknown) => {
  if (!isRecord(entry)) {
    return false;
  }

  const { floorMs, softCapMs, peerGraceFactor, peerGraceMinMs } = entry;

  return (
    Object.keys(entry).every((key) => WRAP_UP_KEYS.has(key)) &&
    positiveInt(floorMs) &&
    positiveInt(softCapMs) &&
    Number(softCapMs) >= Number(floorMs) &&
    (peerGraceFactor === undefined ||
      (typeof peerGraceFactor === "number" &&
        Number.isFinite(peerGraceFactor) &&
        peerGraceFactor > 0)) &&
    (peerGraceMinMs === undefined || nonNegativeInt(peerGraceMinMs))
  );
};

const checkWrapUp = (where: string, value: unknown, problems: string[]) => {
  if (value === undefined || value === false) {
    return;
  }

  if (!isRecord(value) || !Object.keys(value).length) {
    problems.push(
      `${where} must be false or a non-empty object keyed by level (${HINT}).`
    );

    return;
  }

  for (const [level, entry] of Object.entries(value)) {
    if (!isLevel(level)) {
      problems.push(
        `${where} has unrecognized level "${level}". Valid levels: ${LEVELS.join(", ")} (${HINT}).`
      );
    } else if (entry !== false && !isWrapUpEntry(entry)) {
      problems.push(
        `${where}.${level} must be false or an object with positive integers floorMs and softCapMs (softCapMs >= floorMs), optional positive peerGraceFactor, optional non-negative integer peerGraceMinMs, and no other key (${HINT}).`
      );
    }
  }
};

const checkPhaseKnobs = (
  where: string,
  policy: JsonObject,
  problems: string[]
) => {
  const keys = [...KNOBS, "only", "wrapUp"];

  for (const key of Object.keys(policy)) {
    if (!keys.includes(key)) {
      problems.push(
        `${where} has unrecognized key "${key}". Valid keys: ${keys.join(", ")} (${HINT}).`
      );
    }
  }

  checkWrapUp(`${where}.wrapUp`, policy["wrapUp"], problems);

  for (const knob of KNOBS) {
    const map = policy[knob];

    if (map === undefined) {
      problems.push(`${where} is missing required knob "${knob}" (${HINT}).`);
      continue;
    }

    if (!isRecord(map) || !Object.keys(map).length) {
      problems.push(
        `${where}.${knob} must be a non-empty object keyed by level (${HINT}).`
      );
      continue;
    }

    for (const [level, entry] of Object.entries(map)) {
      if (!isLevel(level)) {
        problems.push(
          `${where}.${knob} has unrecognized level "${level}". Valid levels: ${LEVELS.join(", ")} (${HINT}).`
        );
      } else if (
        knob === "rounds"
          ? !nonNegativeInt(entry)
          : entry !== "all" && !nonNegativeInt(entry)
      ) {
        problems.push(
          `${where}.${knob}.${level} must be a non-negative integer${knob === "targets" ? ' or "all"' : ""} (${HINT}).`
        );
      }
    }
  }
};

const checkPhaseOnly = (
  where: string,
  only: unknown,
  reasoningKeys: readonly string[],
  problems: string[]
) => {
  if (!isStringArray(only) || !only.length) {
    problems.push(
      `${where}.only must be a non-empty array of reasoning platform keys (${HINT}).`
    );

    return;
  }

  const missing = only.filter((key) => !reasoningKeys.includes(canonical(key)));

  if (missing.length > 0) {
    problems.push(
      `${where}.only names platform(s) not in reasoning: ${missing.join(", ")} (configured: ${reasoningKeys.join(", ") || "none"}).`
    );
  }
};

const checkPhases = (
  value: unknown,
  reasoningKeys: readonly string[],
  problems: string[]
) => {
  if (!isRecord(value)) {
    problems.push(
      `"phases" must be an object keyed by review phase (${HINT}).`
    );

    return;
  }

  for (const [phase, policy] of Object.entries(value)) {
    const where = `phases.${phase}`;

    if (!PHASES.includes(phase)) {
      problems.push(
        `phases has unrecognized phase "${phase}". Valid phases: ${PHASES.join(", ")} (${HINT}).`
      );
      continue;
    }

    if (!isRecord(policy)) {
      problems.push(`${where} must be an object (${HINT}).`);
      continue;
    }

    checkPhaseKnobs(where, policy, problems);

    const { only } = policy;

    if (only === undefined) {
      continue;
    }

    checkPhaseOnly(where, only, reasoningKeys, problems);
  }
};

/** Every schema problem in one pass; empty when valid. */
export const validateConfig = (config: unknown) => {
  if (!isRecord(config)) {
    return [
      `Config must be a JSON object with tables: ${TABLES.join(", ")} (${HINT}).`,
    ];
  }

  const problems: string[] = [];

  if (
    config["diagnostics"] !== undefined &&
    typeof config["diagnostics"] !== "boolean"
  ) {
    problems.push(`diagnostics must be a boolean (${HINT}).`);
  }

  if (
    config["write-concurrency"] !== undefined &&
    !positiveInt(config["write-concurrency"])
  ) {
    problems.push(`write-concurrency must be a positive integer (${HINT}).`);
  }

  for (const key of Object.keys(config)) {
    if (!TABLES.includes(key)) {
      problems.push(
        `Unrecognized top-level key "${key}". Valid tables: ${TABLES.join(", ")} (${HINT}).`
      );
    }
  }

  let reasoningKeys: string[] = [];
  const { reasoning } = config;

  if (reasoning === undefined) {
    problems.push(`Missing required table "reasoning" (${HINT}).`);
  } else {
    reasoningKeys = checkPlatformTable(
      "reasoning",
      reasoning,
      problems,
      (where, entry, platform) => {
        checkReadPlatform(where, entry, platform, problems);
      }
    );

    if (isRecord(reasoning) && !Object.keys(reasoning).length) {
      problems.push(`reasoning must define at least one platform (${HINT}).`);
    }
  }

  const { coding } = config;

  if (coding !== undefined) {
    checkPlatformTable("coding", coding, problems, (where, entry) => {
      checkLevelMap(where, entry, problems);
    });
  }

  const { utility } = config;

  if (utility !== undefined) {
    checkPlatformTable("utility", utility, problems, (where, entry) => {
      checkLevelConfig(where, entry, problems, true);
    });
  }

  if (config["phases"] !== undefined) {
    checkPhases(config["phases"], reasoningKeys, problems);
  }

  return problems;
};

// SECTION: Write concurrency

/** Active task writers, and verifiers that a verifier lead runs at once, when `write-concurrency` is omitted or unusable. */
export const DEFAULT_WRITE_CONCURRENCY = 5;

/** A valid config's `write-concurrency`, else the default. */
export const writeConcurrencyOf = (config: DispatchConfig) => {
  const value = config["write-concurrency"];

  return validateConfig(config).length === 0 && typeof value === "number"
    ? value
    : DEFAULT_WRITE_CONCURRENCY;
};

/** The validated `write-concurrency` of the loaded config, else the default; only a parse or validation fault falls back. */
export const resolveWriteConcurrency = (
  skillRoot: string,
  read: ReadFile = readReal
) => {
  // The absence pass reads the candidates that loadConfig reads, so a read fault throws here, outside the guard.
  if (
    CONFIG_CANDIDATES.every((name) => read(path.join(skillRoot, name)) === null)
  ) {
    return DEFAULT_WRITE_CONCURRENCY;
  }

  try {
    return writeConcurrencyOf(loadConfig(skillRoot, read).config);
  } catch {
    return DEFAULT_WRITE_CONCURRENCY;
  }
};
