import fs from "node:fs";

import { nodeErrorCode } from "../lib/fs-ext.ts";
import { ToolError } from "../lib/tool-error.ts";

// Readers return what they found; each caller decides whether a missing, malformed, unreadable or wrong-shaped file refuses, warns, counts or is skipped.

export type Stored<T> =
  | { file: string; state: "missing" }
  /** Not JSON, or JSON that its guard rejects. */
  | { file: string; state: "malformed"; error: Error }
  | { file: string; state: "unreadable"; error: unknown }
  | { file: string; state: "ok"; value: T };

export const readStored = (file: string): Stored<unknown> => {
  let text: string;

  try {
    text = fs.readFileSync(file, "utf-8");
  } catch (error) {
    return nodeErrorCode(error) === "ENOENT"
      ? { file, state: "missing" }
      : { file, state: "unreadable", error };
  }

  try {
    return { file, state: "ok", value: JSON.parse(text) };
  } catch (error) {
    if (error instanceof SyntaxError) {
      return { file, state: "malformed", error };
    }

    throw error;
  }
};

export const shapedAs = <T>(
  read: Stored<unknown>,
  guard: (value: unknown) => value is T
): Stored<T> => {
  if (read.state !== "ok") {
    return read;
  }

  const { file, value } = read;

  return guard(value)
    ? { file, state: "ok", value }
    : { file, state: "malformed", error: new TypeError("unexpected shape") };
};

export const readStoredAs = <T>(
  file: string,
  guard: (value: unknown) => value is T
) => shapedAs(readStored(file), guard);

export const corruptReview = (file: string): never => {
  throw new ToolError("review-corrupt", `Malformed review JSON at ${file}`);
};

/** A malformed file refuses as `review-corrupt`, and any other read error is rethrown. */
export const valueOrRefuse = <T>(read: Stored<T>) => {
  if (read.state === "ok") {
    return read.value;
  }

  if (read.state === "missing") {
    return null;
  }

  if (read.state === "malformed") {
    return corruptReview(read.file);
  }

  throw read.error;
};

export const entriesOrEmpty = (directory: string) => {
  try {
    return fs.readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (nodeErrorCode(error) === "ENOENT") {
      return [];
    }

    throw error;
  }
};
