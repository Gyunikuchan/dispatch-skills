import { isRecord } from "../lib/json.ts";
// Narrowing for values the toolkit reads from the open ledger and saved state.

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

// SECTION: Ledger collections
// `validateRecord` owns element checks; a violation here is a fault.

const isStringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

export const stringList = (value: unknown) => {
  if (!isStringList(value)) {
    throw new TypeError("Expected an array of strings");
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
