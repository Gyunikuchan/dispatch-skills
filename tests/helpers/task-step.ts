import type {
  Handler,
  HandlerContext,
  HandlerResult,
} from "../../skills/dispatch/scripts/toolkit/handler.ts";
import { present } from "../../skills/dispatch/scripts/toolkit/narrow.ts";

/** A handler that runs only `step` of `worktree land` for its one task argument. */
export const taskStep =
  (
    step: (ctx: HandlerContext, id: string) => Promise<HandlerResult>
  ): Handler =>
  async (ctx) =>
    await step(ctx, present(ctx.args[0], "the task ID argument"));
