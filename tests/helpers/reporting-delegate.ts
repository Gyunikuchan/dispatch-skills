import type { CliDeps } from "../../skills/dispatch/scripts/toolkit/handler.ts";

type Delegate = CliDeps["delegate"];

type Reply = Awaited<ReturnType<Delegate>> & {
  stallResumes?: readonly string[];
};

/** A scripted delegate that keeps the runner's contract: it reports row `i` through `onInvocation`, then `stallResumes[i]`, the session that a stall after that row resumed, through `onResume`. */
export const reportingDelegate =
  (
    answer: (...args: Parameters<Delegate>) => Reply | Promise<Reply>
  ): Delegate =>
  async (platform, request, mode) => {
    const { stallResumes = [], ...reply } = await answer(
      platform,
      request,
      mode
    );

    for (const [index, row] of reply.invocations.entries()) {
      request.onInvocation?.(row);

      const resumed = stallResumes[index];

      if (resumed !== undefined) {
        request.onResume?.(resumed, (request.resumesUsed ?? 0) + index + 1);
      }
    }

    return reply;
  };
