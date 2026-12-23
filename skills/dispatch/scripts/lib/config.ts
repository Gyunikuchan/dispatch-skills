// Dispatch config load and strict validation (ADR 0001,
// spec §14). The first existing candidate loads wholly (no merge); `config.sample.jsonc` is the validation
// reference only. Every problem names the sample so users can diff against it.

import path from "node:path";

import type {
  DispatchConfig,
  LaunchEntry,
  PhaseName,
  PhasePolicy,
  ReasoningEntry,
  TargetEntry,
  UtilityEntry,
  WrapUpEntry,
} from "./config-types.ts";
import { errorMessage } from "./fs-ext.ts";
import { sortedJson } from "./integrity.ts";
import {
  isCount,
  isNonBlank,
  isPositiveInt,
  isRecord,
  parseJson,
} from "./json.ts";
import type { JsonObject } from "./json.ts";
import { isLevel, LEVELS } from "./level.ts";
import type { LevelMap } from "./level.ts";
import { readTextIfPresent } from "./node-fs-ext.ts";
import {
  normalizePlatform,
  isPlatformId,
  PLATFORMS,
  SANDBOX_PLATFORMS,
} from "./platform-registry.ts";
import type { PlatformId } from "./platform-registry.ts";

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

// SECTION: Validation
// Each parser adds every fault it finds to `problems` and returns the part it could read, so one pass gives both.

export const goodName = (value: unknown): value is string =>
  isNonBlank(value) && !value.trim().endsWith(":");

const isModel = (value: unknown): value is string | string[] =>
  goodName(value) ||
  (Array.isArray(value) && value.length > 0 && value.every(goodName));

const parseTarget = (
  where: string,
  value: unknown,
  problems: string[],
  utility = false
): TargetEntry => {
  if (!isRecord(value)) {
    problems.push(
      `${where} must be an object with ${utility ? "model, context-limit and optional effort" : "model and optional effort"} (${HINT}).`
    );

    return {};
  }

  const valid = utility
    ? ["model", "effort", "context-limit"]
    : ["model", "effort"];

  for (const key of Object.keys(value)) {
    if (!valid.includes(key)) {
      problems.push(
        `${where} has unrecognized key "${key}". Valid keys: ${valid.join(", ")} (${HINT}).`
      );
    }
  }

  const { model, effort } = value;
  const target: TargetEntry = {};

  if (model === undefined) {
    problems.push(`${where}.model is required (${HINT}).`);
  } else if (isModel(model)) {
    target.model = model;

    const dup = Array.isArray(model)
      ? model.find((item, index) => model.indexOf(item) !== index)
      : undefined;

    if (dup !== undefined) {
      problems.push(`${where}.model has duplicate alias "${dup}" (${HINT}).`);
    }
  } else {
    problems.push(
      `${where}.model must be a nonblank string or non-empty array of nonblank strings (${HINT}).`
    );
  }

  if (goodName(effort)) {
    target.effort = effort;
  } else if ("effort" in value) {
    problems.push(
      `${where}.effort must be a string and not blank; omit it for the platform default (${HINT}).`
    );
  }

  return target;
};

const launchEntry = ({ model, effort }: TargetEntry): LaunchEntry | null =>
  model === undefined
    ? null
    : {
        models: typeof model === "string" ? [model] : model,
        effort: effort ?? null,
      };

const parseUtility = (
  where: string,
  value: unknown,
  problems: string[]
): UtilityEntry | null => {
  const launch = launchEntry(parseTarget(where, value, problems, true));

  if (!isRecord(value)) {
    return null;
  }

  const contextLimit = value["context-limit"];

  if (!isPositiveInt(contextLimit)) {
    problems.push(
      `${where}.context-limit must be a positive integer (${HINT}).`
    );

    return null;
  }

  return launch && { ...launch, contextLimit };
};

const parseLevels = <T>(
  where: string,
  value: unknown,
  problems: string[],
  one: (target: TargetEntry) => T | null
) => {
  const levels: LevelMap<T> = {};

  if (!isRecord(value)) {
    problems.push(`${where} must be an object keyed by level (${HINT}).`);

    return levels;
  }

  if (!Object.keys(value).length) {
    problems.push(`${where} must define at least one level (${HINT}).`);
  }

  for (const [key, entry] of Object.entries(value)) {
    if (isLevel(key)) {
      const parsed = one(parseTarget(`${where}.${key}`, entry, problems));

      if (parsed !== null) {
        levels[key] = parsed;
      }
    } else {
      problems.push(
        `${where} has unrecognized key "${key}". Valid keys: ${LEVELS.join(", ")} (${HINT}).`
      );
    }
  }

  return levels;
};

const checkReasoningKeys = (
  where: string,
  value: JsonObject,
  platform: PlatformId,
  valid: string,
  problems: string[]
) => {
  const sandboxed = SANDBOX_PLATFORMS.has(platform);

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

const parseTargets = (
  where: string,
  value: unknown,
  nativeSubagentsOnly: boolean,
  problems: string[]
) => {
  if (!Array.isArray(value) || !value.length) {
    problems.push(
      `${where} must be a non-empty array of level maps (${HINT}).`
    );

    return [];
  }

  const seen = new Map<string, number>();

  return value.map((raw: unknown, index) => {
    const at = `${where}[${index}]`;
    const target = parseLevels(at, raw, problems, (entry) => entry);

    if (!isRecord(raw)) {
      return target;
    }

    const key = sortedJson(raw);
    const first = seen.get(key);

    if (first === undefined) {
      seen.set(key, index);
    } else {
      problems.push(`${at} duplicates targets[${first}] (${HINT}).`);
    }

    // A native subagent launch has no CLI default effort to fall back on.
    if (nativeSubagentsOnly) {
      for (const [level, entry] of Object.entries(raw)) {
        if (
          isLevel(level) &&
          isRecord(entry) &&
          entry["effort"] === undefined
        ) {
          problems.push(
            `${at}.${level}.effort is required when nativeSubagentsOnly is true (${HINT}).`
          );
        }
      }
    }

    return target;
  });
};

const parseReasoning = (
  where: string,
  value: unknown,
  platform: PlatformId,
  problems: string[]
): ReasoningEntry | null => {
  const sandboxed = SANDBOX_PLATFORMS.has(platform);

  const valid = sandboxed
    ? "sandbox, nativeSubagentsOnly, targets"
    : "nativeSubagentsOnly, targets";

  if (!isRecord(value)) {
    problems.push(`${where} must be an object with keys ${valid} (${HINT}).`);

    return null;
  }

  checkReasoningKeys(where, value, platform, valid, problems);
  const nativeSubagentsOnly = value["nativeSubagentsOnly"] === true;

  return {
    targets: parseTargets(
      `${where}.targets`,
      value["targets"],
      nativeSubagentsOnly,
      problems
    ),
    nativeSubagentsOnly,
    ...(sandboxed && { sandbox: value["sandbox"] !== false }),
  };
};

/** The entries by canonical platform, and `named`: each platform that has a key, its entry usable or not. */
const parsePlatformTable = <T>(
  table: string,
  value: unknown,
  problems: string[],
  one: (where: string, entry: unknown, platform: PlatformId) => T | null
) => {
  const entries: Partial<Record<PlatformId, T>> = {};
  const named = new Map<PlatformId, string>();

  if (!isRecord(value)) {
    problems.push(
      `"${table}" must be an object mapping platform key to settings (${HINT}).`
    );

    return { entries, named };
  }

  for (const [key, entry] of Object.entries(value)) {
    if (key === "all") {
      problems.push(
        `${table} cannot use reserved pin keyword "all" as a platform key (${HINT}).`
      );
      continue;
    }

    const platform = normalizePlatform(key);

    if (!isPlatformId(platform)) {
      problems.push(
        `${table}: unknown platform "${key}" (expected ${PLATFORMS.join(", ")}).`
      );
      continue;
    }

    const prior = named.get(platform);

    if (prior !== undefined) {
      problems.push(
        `${table}: duplicate platform "${platform}" (keys "${prior}" and "${key}" normalize to the same platform).`
      );
      continue;
    }

    named.set(platform, key);
    const parsed = one(`${table}.${key}`, entry, platform);

    if (parsed !== null) {
      entries[platform] = parsed;
    }
  }

  return { entries, named };
};

const WRAP_UP_KEYS = new Set([
  "floorMs",
  "softCapMs",
  "peerGraceFactor",
  "peerGraceMinMs",
]);

const isWrapUpEntry = (entry: unknown): entry is WrapUpEntry => {
  if (!isRecord(entry)) {
    return false;
  }

  const { floorMs, softCapMs, peerGraceFactor, peerGraceMinMs } = entry;

  return (
    Object.keys(entry).every((key) => WRAP_UP_KEYS.has(key)) &&
    isPositiveInt(floorMs) &&
    isPositiveInt(softCapMs) &&
    softCapMs >= floorMs &&
    (peerGraceFactor === undefined ||
      (typeof peerGraceFactor === "number" &&
        Number.isFinite(peerGraceFactor) &&
        peerGraceFactor > 0)) &&
    (peerGraceMinMs === undefined || isCount(peerGraceMinMs))
  );
};

const parseWrapUp = (where: string, value: unknown, problems: string[]) => {
  if (value === false) {
    return false;
  }

  const levels: LevelMap<WrapUpEntry | false> = {};

  if (!isRecord(value) || !Object.keys(value).length) {
    problems.push(
      `${where} must be false or a non-empty object keyed by level (${HINT}).`
    );

    return levels;
  }

  for (const [level, entry] of Object.entries(value)) {
    if (!isLevel(level)) {
      problems.push(
        `${where} has unrecognized level "${level}". Valid levels: ${LEVELS.join(", ")} (${HINT}).`
      );
    } else if (entry === false || isWrapUpEntry(entry)) {
      levels[level] = entry;
    } else {
      problems.push(
        `${where}.${level} must be false or an object with positive integers floorMs and softCapMs (softCapMs >= floorMs), optional positive peerGraceFactor, optional non-negative integer peerGraceMinMs, and no other key (${HINT}).`
      );
    }
  }

  return levels;
};

const parseKnob = <T>(
  where: string,
  value: unknown,
  problems: string[],
  is: (entry: unknown) => entry is T,
  expected: string
) => {
  const levels: LevelMap<T> = {};

  if (!isRecord(value) || !Object.keys(value).length) {
    problems.push(
      `${where} must be a non-empty object keyed by level (${HINT}).`
    );

    return levels;
  }

  for (const [level, entry] of Object.entries(value)) {
    if (!isLevel(level)) {
      problems.push(
        `${where} has unrecognized level "${level}". Valid levels: ${LEVELS.join(", ")} (${HINT}).`
      );
    } else if (is(entry)) {
      levels[level] = entry;
    } else {
      problems.push(`${where}.${level} must be ${expected} (${HINT}).`);
    }
  }

  return levels;
};

const isBreadth = (value: unknown): value is number | "all" =>
  value === "all" || isCount(value);

const parseOnly = (
  where: string,
  only: unknown,
  reasoning: readonly PlatformId[],
  problems: string[]
) => {
  if (
    !Array.isArray(only) ||
    !only.length ||
    !only.every((key): key is string => typeof key === "string")
  ) {
    problems.push(
      `${where} must be a non-empty array of reasoning platform keys (${HINT}).`
    );

    return [];
  }

  const found = only.map((key) =>
    reasoning.find((platform) => platform === normalizePlatform(key))
  );

  const missing = only.filter((_, index) => found[index] === undefined);

  if (missing.length > 0) {
    problems.push(
      `${where} names platform(s) not in reasoning: ${missing.join(", ")} (configured: ${reasoning.join(", ") || "none"}).`
    );
  }

  return found.filter((platform) => platform !== undefined);
};

const PHASE_KEYS = ["targets", "rounds", "only", "wrapUp"];

const parsePhase = (
  where: string,
  policy: JsonObject,
  reasoning: readonly PlatformId[],
  problems: string[]
) => {
  for (const key of Object.keys(policy)) {
    if (!PHASE_KEYS.includes(key)) {
      problems.push(
        `${where} has unrecognized key "${key}". Valid keys: ${PHASE_KEYS.join(", ")} (${HINT}).`
      );
    }
  }

  const { targets, rounds, only, wrapUp } = policy;
  const parsed: PhasePolicy = {};

  if (wrapUp !== undefined) {
    parsed.wrapUp = parseWrapUp(`${where}.wrapUp`, wrapUp, problems);
  }

  if (targets === undefined) {
    problems.push(`${where} is missing required knob "targets" (${HINT}).`);
  } else {
    parsed.targets = parseKnob(
      `${where}.targets`,
      targets,
      problems,
      isBreadth,
      'a non-negative integer or "all"'
    );
  }

  if (rounds === undefined) {
    problems.push(`${where} is missing required knob "rounds" (${HINT}).`);
  } else {
    parsed.rounds = parseKnob(
      `${where}.rounds`,
      rounds,
      problems,
      isCount,
      "a non-negative integer"
    );
  }

  if (only !== undefined) {
    parsed.only = parseOnly(`${where}.only`, only, reasoning, problems);
  }

  return parsed;
};

const PHASES: readonly PhaseName[] = ["plan-review", "code-review"];

const parsePhases = (
  value: unknown,
  reasoning: readonly PlatformId[],
  problems: string[]
) => {
  const phases: Partial<Record<PhaseName, PhasePolicy>> = {};

  if (!isRecord(value)) {
    problems.push(
      `"phases" must be an object keyed by review phase (${HINT}).`
    );

    return phases;
  }

  for (const [key, policy] of Object.entries(value)) {
    const phase = PHASES.find((name) => name === key);

    if (phase === undefined) {
      problems.push(
        `phases has unrecognized phase "${key}". Valid phases: ${PHASES.join(", ")} (${HINT}).`
      );
    } else if (isRecord(policy)) {
      phases[phase] = parsePhase(
        `phases.${phase}`,
        policy,
        reasoning,
        problems
      );
    } else {
      problems.push(`phases.${phase} must be an object (${HINT}).`);
    }
  }

  return phases;
};

/** Active task writers, and verifiers that a verifier lead runs at once, when `write-concurrency` is omitted or the config is unusable. */
export const DEFAULT_WRITE_CONCURRENCY = 5;

/** The typed config with every schema problem in one pass; with problems, the config holds only the readable parts. */
export const parseConfig = (source: JsonObject) => {
  const problems: string[] = [];

  const {
    diagnostics,
    "write-concurrency": writeConcurrency,
    reasoning,
    coding = {},
    utility = {},
    phases = {},
    pricing,
  } = source;

  if (diagnostics !== undefined && typeof diagnostics !== "boolean") {
    problems.push(`diagnostics must be a boolean (${HINT}).`);
  }

  if (writeConcurrency !== undefined && !isPositiveInt(writeConcurrency)) {
    problems.push(`write-concurrency must be a positive integer (${HINT}).`);
  }

  for (const key of Object.keys(source)) {
    if (!TABLES.includes(key)) {
      problems.push(
        `Unrecognized top-level key "${key}". Valid tables: ${TABLES.join(", ")} (${HINT}).`
      );
    }
  }

  if (reasoning === undefined) {
    problems.push(`Missing required table "reasoning" (${HINT}).`);
  }

  const voices = parsePlatformTable(
    "reasoning",
    reasoning === undefined ? {} : reasoning,
    problems,
    (where, entry, platform) => parseReasoning(where, entry, platform, problems)
  );

  if (isRecord(reasoning) && !Object.keys(reasoning).length) {
    problems.push(`reasoning must define at least one platform (${HINT}).`);
  }

  const config: DispatchConfig = {
    diagnostics: diagnostics === true,
    writeConcurrency: isPositiveInt(writeConcurrency)
      ? writeConcurrency
      : DEFAULT_WRITE_CONCURRENCY,
    reasoning: voices.entries,
    coding: parsePlatformTable("coding", coding, problems, (where, entry) =>
      parseLevels(where, entry, problems, launchEntry)
    ).entries,
    utility: parsePlatformTable("utility", utility, problems, (where, entry) =>
      parseUtility(where, entry, problems)
    ).entries,
    phases: parsePhases(phases, [...voices.named.keys()], problems),
    ...(pricing !== undefined && { pricing }),
  };

  return { config, problems };
};

// SECTION: Load

export type ReadFile = (file: string) => string | null;

interface ParsedConfig {
  path: string;
  /** The file's tables as written, for the diagnostics report. */
  source: JsonObject;
  config: DispatchConfig;
}

export type ConfigFile =
  | { state: "absent"; message: string }
  /** The first candidate exists, but it cannot be read or holds no JSON object. */
  | { state: "unreadable"; path: string; message: string }
  | ({ state: "invalid"; problems: string[] } & ParsedConfig)
  | ({ state: "ok" } & ParsedConfig);

/** Why the config cannot be used as it is; empty when valid. */
export const configProblems = (file: ConfigFile) => {
  if (file.state === "ok") {
    return [];
  }

  return file.state === "invalid" ? file.problems : [file.message];
};

const parseFile = (file: string, text: string): ConfigFile => {
  const parsed = parseJsonc(text);

  if (!isRecord(parsed)) {
    return {
      state: "unreadable",
      path: file,
      message: `${file}: config must be a JSON object (${HINT}).`,
    };
  }

  const source = {
    ...parsed,
    coding: parsed["coding"] ?? {},
    utility: parsed["utility"] ?? {},
    phases: parsed["phases"] ?? {},
  };

  const { config, problems } = parseConfig(source);
  const base = { path: file, source, config };

  return problems.length > 0
    ? { state: "invalid", problems, ...base }
    : { state: "ok", ...base };
};

/** Reads the first existing candidate under `skillRoot` wholly. Only a missing file is absent: an unreadable higher-precedence file never falls through. */
export const readConfig = (
  skillRoot: string,
  read: ReadFile = readTextIfPresent
): ConfigFile => {
  const candidates = CONFIG_CANDIDATES.map((name) =>
    path.join(skillRoot, name)
  );

  for (const file of candidates) {
    try {
      const text = read(file);

      if (text !== null) {
        return parseFile(file, text);
      }
    } catch (error) {
      return {
        state: "unreadable",
        path: file,
        message: errorMessage(error),
      };
    }
  }

  return {
    state: "absent",
    message: `Config file not found: tried ${candidates.join(", ")}. Copy ${SAMPLE_NAME} to config.local.jsonc or config.jsonc.`,
  };
};
