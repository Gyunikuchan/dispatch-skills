import type { FailureClass } from "../../skills/dispatch/scripts/lib/failure-class.ts";
import type { RunOutcome } from "../../skills/dispatch/scripts/platforms/types.ts";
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

// SECTION: Recorded launches

export interface Launch {
  platform: Parameters<Delegate>[0];
  request: Parameters<Delegate>[1];
  mode: Parameters<Delegate>[2];
}

export const okReply = (
  text: string,
  sessionId: string | null = null
): RunOutcome => ({ status: "ok", text, sessionId });

export const failReply = (cls: FailureClass, detail: string): RunOutcome => ({
  status: "fail",
  cls,
  detail,
});

/** What a script answers a launch with: the text of a successful run, an outcome without invocation rows, or a whole reply. */
type Answer = string | RunOutcome | Reply;

const replyOf = (answer: Answer): Reply => {
  if (typeof answer === "string") {
    return { outcome: okReply(answer), invocations: [] };
  }

  return "outcome" in answer ? answer : { outcome: answer, invocations: [] };
};

export const scriptDelegate = (
  f: { deps: Pick<CliDeps, "delegate">; launches: Launch[] },
  answer: (...args: Parameters<Delegate>) => Answer | Promise<Answer>
) => {
  f.deps.delegate = reportingDelegate(async (platform, request, mode) => {
    f.launches.push({ platform, request, mode });

    return replyOf(await answer(platform, request, mode));
  });
};
