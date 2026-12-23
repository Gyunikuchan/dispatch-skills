import crypto from "node:crypto";
import path from "node:path";

import { errorMessage } from "../lib/fs-ext.ts";
import type { JsonObject } from "../lib/json.ts";
import { isRecord } from "../lib/json.ts";
import { writeAtomic } from "../lib/node-fs-ext.ts";
import { statePath } from "../lib/session-paths.ts";
import { ToolError } from "../lib/tool-error.ts";

export { ToolError } from "../lib/tool-error.ts";

export interface ToolResult {
  ok: boolean;
  summary: string;
  path: string | null;
  reason?: string;
  step?: string;
  help?: string;
  hint?: string;
  exit: number;
}

/** The refusal a caught value maps to: a `ToolError` keeps its fields; any other error takes the caller's phase class (`usage` while parsing, `fault` after). */
export const toolFailure = (error: unknown, exit: number, reason: string) =>
  error instanceof ToolError
    ? error
    : new ToolError(exit, reason, errorMessage(error));

export const printReply = (
  stdout: (line: string) => void,
  reply: unknown,
  opts?: { summaryMaxBytes?: number }
) => {
  stdout(
    `${JSON.stringify(
      isRecord(reply) && typeof reply["summary"] === "string"
        ? {
            ...reply,
            summary: clipBytes(
              reply["summary"],
              opts?.summaryMaxBytes ?? SUMMARY_MAX_BYTES
            ),
          }
        : reply
    )}
`
  );
};

export const result = <T>(value: T) => ({
  ok: true as const,
  value,
  exit: 0,
  summary: JSON.stringify(value),
});

/** Names the failing step; `detail` is the durable receipt and leads the message. A raw fault becomes a stepped `fault`; an already stepped error passes through. */
export const inStep = (error: unknown, step: string, detail?: string) => {
  if (error instanceof ToolError && error.step !== undefined) {
    return error;
  }

  const { exit, reason, message } = toolFailure(error, 2, "fault");

  // The receipt leads so the summary cap clips only the underlying message.
  const rest =
    error instanceof ToolError && message === reason ? "" : `; ${message}`;

  return new ToolError(
    exit,
    reason,
    detail === undefined ? message : detail + rest,
    step,
    error instanceof ToolError ? error.skeleton : undefined
  );
};

export function refuse(
  reason: string,
  message = reason,
  skeleton?: JsonObject
): never {
  throw new ToolError(4, reason, message, undefined, skeleton);
}

// Counts stay in `head` so a truncated list never hides totals; the omission notice is budgeted before any item.
const SUMMARY_ITEM_LIMIT = 5;
const SUMMARY_ITEM_BYTES = 200;

export const clipBytes = (text: string, max: number) => {
  if (Buffer.byteLength(text, "utf-8") <= max) {
    return text;
  }

  let clipped = "";
  let bytes = Buffer.byteLength("…", "utf-8");

  for (const point of text) {
    const size = Buffer.byteLength(point, "utf-8");

    if (bytes + size > max) {
      break;
    }

    clipped += point;
    bytes += size;
  }

  return `${clipped}…`;
};

export const SUMMARY_MAX_BYTES = 2048;

/** The summary bound of a structured JSON reply (`doctor run`, `status show --resume`): clipping would break the JSON, so a larger one prints a pointer. */
export const STRUCTURED_SUMMARY_MAX_BYTES = 4096;

export const capSummary = (text: string) => clipBytes(text, SUMMARY_MAX_BYTES);

/** Ends `message` with `; skeleton <JSON>` and clips only the message so the record stays whole; `reserve` leaves room for a step prefix. */
export const skeletonSummary = (
  message: string,
  skeleton: JsonObject,
  reserve = 0
) => {
  const tail = `; skeleton ${JSON.stringify(skeleton)}`;
  const room = SUMMARY_MAX_BYTES - reserve - Buffer.byteLength(tail, "utf-8");
  const head = clipBytes(message, room);

  // A record too long for the summary alone falls back to the plain cap; the result file keeps it whole.
  return Buffer.byteLength(head, "utf-8") <= room
    ? `${head}${tail}`
    : capSummary(`${message}${tail}`);
};

// A combined action names the failing step first; the CLI adds this prefix to the handler summary.
export const stepPrefix = (step: string) => `${step}: `;

/** `; N warning(s)` for a summary; the warning texts follow through `summaryWithItems`. */
export const warningCount = (warnings: readonly string[]) =>
  warnings.length > 0
    ? `; ${warnings.length} warning${warnings.length === 1 ? "" : "s"}`
    : "";

/** `reserve` leaves room for text the caller adds before the summary cap applies. */
export const summaryWithItems = (
  head: string,
  items: readonly string[],
  reserve = 0
) => {
  if (!items.length) {
    return head;
  }

  const clipped = items.map((item) => clipBytes(item, SUMMARY_ITEM_BYTES));

  for (
    let shown = Math.min(SUMMARY_ITEM_LIMIT, clipped.length);
    shown > 0;
    shown -= 1
  ) {
    const omitted = clipped.length - shown;

    const text = `${head}; first ${shown}: ${clipped
      .slice(0, shown)
      .join("; ")}${omitted > 0 ? `; +${omitted} more in result` : ""}`;

    if (Buffer.byteLength(text, "utf-8") + reserve <= SUMMARY_MAX_BYTES) {
      return text;
    }
  }

  return head;
};

/** Matches the result file names that `writeResult` gives one action. */
export const resultFilePattern = (tool: string, action: string) =>
  new RegExp(
    String.raw`^${tool}-${action}-[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}\.json$`,
    "iu"
  );

export const writeResult = (
  session: string,
  tool: string,
  action: string,
  value: unknown
) => {
  const directory = statePath(path.resolve(session), "results");

  const target = path.join(
    directory,
    `${tool}-${action}-${crypto.randomUUID()}.json`
  );

  writeAtomic(target, `${JSON.stringify(value, null, 2)}\n`);

  return target;
};
