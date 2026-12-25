import crypto from "node:crypto";
import path from "node:path";

import { errorMessage } from "../lib/fs-ext.ts";
import type { JsonObject } from "../lib/json.ts";
import { isRecord } from "../lib/json.ts";
import { writeAtomic } from "../lib/node-fs-ext.ts";
import { statePath } from "../lib/session-paths.ts";
import { ToolError } from "../lib/tool-error.ts";
import type { RefusalReason } from "../lib/tool-error.ts";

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

export const toolFailure = (error: unknown, reason: "fault" | "usage") =>
  error instanceof ToolError
    ? error
    : new ToolError(reason, errorMessage(error));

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

export const inStep = (error: unknown, step: string, detail?: string) => {
  if (error instanceof ToolError && error.step !== undefined) {
    return error;
  }

  const { reason, message } = toolFailure(error, "fault");

  // The receipt leads so the summary cap clips only the underlying message.
  const rest =
    error instanceof ToolError && message === reason ? "" : `; ${message}`;

  return new ToolError(
    reason,
    detail === undefined ? message : detail + rest,
    step,
    error instanceof ToolError ? error.skeleton : undefined
  );
};

export function refuse(
  reason: RefusalReason,
  message: string = reason,
  skeleton?: JsonObject
): never {
  throw new ToolError(reason, message, undefined, skeleton);
}

// Counts stay in `head` so a truncated list never hides totals; the omission notice is budgeted before any item.
export const SUMMARY_ITEM_LIMIT = 5;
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

/** Clips only the message so the record stays whole; `reserve` leaves room for a step prefix. */
export const skeletonSummary = (
  message: string,
  skeleton: JsonObject,
  reserve = 0
) => {
  const tail = `; skeleton ${JSON.stringify(skeleton)}`;
  const room = SUMMARY_MAX_BYTES - reserve - Buffer.byteLength(tail, "utf-8");
  const head = clipBytes(message, room);

  return Buffer.byteLength(head, "utf-8") <= room
    ? `${head}${tail}`
    : capSummary(`${message}${tail}`);
};

export const stepPrefix = (step: string) => `${step}: `;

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
