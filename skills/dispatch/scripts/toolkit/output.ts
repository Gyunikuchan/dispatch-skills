import crypto from "node:crypto";
import path from "node:path";

import { errorMessage } from "../lib/fs-ext.ts";
import type { JsonObject } from "../lib/json.ts";
import { isRecord } from "../lib/json.ts";
import { writeAtomic } from "../lib/node-fs-ext.ts";
import { statePath } from "../lib/session-paths.ts";
import { ToolError } from "../lib/tool-error.ts";
import type {
  RefusalReason,
  ReplyReason,
  StepName,
} from "../lib/tool-error.ts";
import type { ToolAction } from "./domain/tool-actions.ts";

export const toolFailure = (error: unknown, reason: "fault" | "usage") =>
  error instanceof ToolError
    ? error
    : new ToolError(reason, errorMessage(error));

/** The reply of a call that no handler answered, so it names no result file. */
export const refusalReply = ({
  reason,
  message,
}: {
  reason: ReplyReason;
  message: string;
}) => ({ ok: false as const, summary: message, path: null, reason });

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
  summary: JSON.stringify(value),
});

export const inStep = (error: unknown, step: StepName, detail?: string) => {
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

export const stepPrefix = (step: StepName) => `${step}: `;

/** The CLI prints the prefix before the summary, and the cap covers both. */
const prefixBytes = (step: StepName | undefined) =>
  step === undefined ? 0 : Buffer.byteLength(stepPrefix(step), "utf-8");

/** Clips only the message so the record stays whole. */
export const skeletonSummary = (
  message: string,
  skeleton: JsonObject,
  step?: StepName
) => {
  const tail = `; skeleton ${JSON.stringify(skeleton)}`;

  const room =
    SUMMARY_MAX_BYTES - prefixBytes(step) - Buffer.byteLength(tail, "utf-8");

  const head = clipBytes(message, room);

  return Buffer.byteLength(head, "utf-8") <= room
    ? `${head}${tail}`
    : capSummary(`${message}${tail}`);
};

export const warningCount = (warnings: readonly string[]) =>
  warnings.length > 0
    ? `; ${warnings.length} warning${warnings.length === 1 ? "" : "s"}`
    : "";

/** Put counts in `head`, because a clipped list drops items. `reserve` leaves room for text the caller adds before the summary cap applies. */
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

export const warnedSummary = (
  outcome: string,
  warnings: readonly string[],
  reserve?: number
) => summaryWithItems(`${outcome}${warningCount(warnings)}`, warnings, reserve);

export const steppedSummary = (
  step: StepName,
  head: string,
  items: readonly string[]
) => summaryWithItems(head, items, prefixBytes(step));

export const resultFilePattern = (name: ToolAction) =>
  new RegExp(
    String.raw`^${name.replace(" ", "-")}-[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}\.json$`,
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
