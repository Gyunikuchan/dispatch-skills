import type {
  Handler,
  HandlerContext,
  HandlerResult,
} from "../../skills/dispatch/scripts/toolkit/handler.ts";
import { oneTaskId } from "../../skills/dispatch/scripts/toolkit/input.ts";

/** A handler that runs only `step` of `worktree land` for its one task argument. */
export const taskStep =
  (
    step: (ctx: HandlerContext, id: string) => Promise<HandlerResult>
  ): Handler =>
  async (ctx) =>
    await step(ctx, oneTaskId(ctx));
