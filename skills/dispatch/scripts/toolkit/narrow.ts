// Narrowing for values the toolkit reads from the open ledger, saved state and config shapes.
import { isRecord } from "../lib/config.ts";
import type {
  PhasePolicy,
  ReasoningEntry,
  LevelMap,
  SubagentEntry,
  UtilityEntry,
} from "../policy/roster.ts";
import { LEVELS } from "./types.ts";
import type { Level } from "./types.ts";

export const isLevel = (value: unknown): value is Level =>
  LEVELS.some((level) => level === value);

/** A value its writer already validated as a string; a violation is a fault, never coerced. */
export const textValue = (value: unknown) => {
  if (typeof value !== "string") {
    throw new TypeError(`Expected a string value, received ${typeof value}`);
  }

  return value;
};

/** A value an earlier invariant guarantees; a violation names what is missing. */
export const present = <T>(value: T | null | undefined, what: string) => {
  if (value === null || value === undefined) {
    throw new TypeError(`Missing ${what}`);
  }

  return value;
};

// SECTION: Config sections
// `validateConfig` owns the entry shapes; these guards only prove the section is a table.

export const isPhaseTable = (
  value: unknown
): value is Readonly<Record<string, PhasePolicy>> => isRecord(value);

export const isReasoningTable = (
  value: unknown
): value is Readonly<Record<string, ReasoningEntry>> => isRecord(value);

export const isCodingTable = (
  value: unknown
): value is Readonly<Record<string, LevelMap<SubagentEntry>>> =>
  isRecord(value);

export const isUtilityTable = (
  value: unknown
): value is Record<string, UtilityEntry> => isRecord(value);

// SECTION: Ledger collections
// `validateRecord` owns element checks; a violation here is a fault.

const isStringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

const isStringMap = (value: unknown): value is Record<string, string> =>
  isRecord(value) &&
  Object.values(value).every((item) => typeof item === "string");

export const stringList = (value: unknown) => {
  if (!isStringList(value)) {
    throw new TypeError("Expected an array of strings");
  }

  return value;
};

export const stringMap = (value: unknown) => {
  if (!isStringMap(value)) {
    throw new TypeError("Expected a string map");
  }

  return value;
};

/** The string items of an optional list field; a missing field or a non-string item drops out. */
export const strings = (value: unknown, key: string) => {
  const list: unknown = isRecord(value) ? value[key] : undefined;

  return Array.isArray(list)
    ? list.filter((item): item is string => typeof item === "string")
    : [];
};
