import type { JsonObject } from "./json.ts";

export class ToolError extends Error {
  readonly exit: number;
  readonly reason: string;
  readonly step: string | undefined;
  /** A ledger record to fill and append; the CLI returns it as `value.skeleton` and ends the summary with it. */
  readonly skeleton: JsonObject | undefined;
  constructor(
    exit: number,
    reason: string,
    message: string,
    step?: string,
    skeleton?: JsonObject
  ) {
    super(message);
    this.name = "ToolError";
    this.exit = exit;
    this.reason = reason;
    this.step = step;
    this.skeleton = skeleton;
  }
}
