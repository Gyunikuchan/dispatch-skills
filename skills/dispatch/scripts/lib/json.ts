// JSON value shapes and the guards that narrow parsed values.

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | JsonObject;

/** A parsed JSON object; absent keys read as undefined. */
export interface JsonObject {
  [key: string]: JsonValue | undefined;
}

/** `JSON.parse` without a reviver produces exactly a JsonValue. */
export const parseJson: (text: string) => JsonValue = JSON.parse;

export const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export const isPositiveInt = (value: unknown): value is number =>
  isCount(value) && value > 0;

/** A string with a non-whitespace character. */
export const isNonBlank = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";

/** A present, non-empty string. */
export const hasText = (value: string | null | undefined): value is string =>
  value !== undefined && value !== null && value !== "";
