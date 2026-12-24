import { isRecord } from "../lib/json.ts";

/** The writer already validated the value, so a violation is a fault, never coerced. */
export const textValue = (value: unknown) => {
  if (typeof value !== "string") {
    throw new TypeError(`Expected a string value, received ${typeof value}`);
  }

  return value;
};

export const present = <T>(value: T | null | undefined, what: string) => {
  if (value === null || value === undefined) {
    throw new TypeError(`Missing ${what}`);
  }

  return value;
};

export const strings = (value: unknown, key: string) => {
  const list: unknown = isRecord(value) ? value[key] : undefined;

  return Array.isArray(list)
    ? list.filter((item): item is string => typeof item === "string")
    : [];
};
