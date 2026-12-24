// The lifecycle of one toolkit call, shared by the CLI and by a `session` command that renders for a session it just made.
import { observeCall } from "./diagnostics-capture.ts";
import type { ToolCall } from "./diagnostics-capture.ts";
import type { HandlerContext, HandlerResult } from "./handler.ts";
import { phasesOf } from "./host-config.ts";
import { skeletonSummary, stepPrefix, toolFailure } from "./output.ts";

const refusalOf = (error: unknown): HandlerResult => {
  const fault = toolFailure(error, "fault");

  // A stepped refusal keeps its reason ahead of the detail so the prefixed summary reads `<step>: <reason>`.
  const head =
    fault.step === undefined || fault.message === fault.reason
      ? fault.message
      : `${fault.reason}: ${fault.message}`;

  return {
    ok: false,
    summary:
      fault.skeleton === undefined
        ? head
        : skeletonSummary(
            head,
            fault.skeleton,
            fault.step === undefined
              ? 0
              : Buffer.byteLength(stepPrefix(fault.step))
          ),
    reason: fault.reason,
    exit: fault.exit,
    value: {
      reason: fault.reason,
      message: fault.message,
      ...(fault.skeleton !== undefined && { skeleton: fault.skeleton }),
    },
    ...(fault.step !== undefined && { step: fault.step }),
  };
};

/** Runs `handler` under observation; a throw becomes the refusal that the capture and the reply share, with its `error` beside it. */
export const runCall = async <T extends HandlerResult>(
  given: Omit<HandlerContext, "observer" | "phases">,
  call: ToolCall,
  handler: (ctx: HandlerContext) => Promise<T>
) => {
  const context = { ...given, phases: phasesOf(given.config) };
  const observation = observeCall(context, call);

  const settle = <R extends HandlerResult>(outcome: R) => ({
    outcome,
    /** Names the capture that a later review can resume from. */
    resumeRef: observation?.finish(outcome),
  });

  try {
    return settle(
      await handler({
        ...context,
        ...(observation && {
          deps: observation.deps,
          observer: observation.observer,
        }),
      })
    );
  } catch (error) {
    return { ...settle(refusalOf(error)), error };
  }
};
