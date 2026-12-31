import { observeCall } from "./diagnostics-capture.ts";
import type { ToolCall } from "./diagnostics-capture.ts";
import type { HandlerContext, HandlerResult } from "./handler.ts";
import {
  skeletonSummary,
  stepPrefix,
  SUMMARY_MAX_BYTES,
  toolFailure,
} from "./output.ts";

const refusalOf = (error: unknown): HandlerResult => {
  const fault = toolFailure(error, "fault");

  // A stepped refusal keeps its reason ahead of the detail so the prefixed summary reads `<step>: <reason>`.
  const head =
    fault.step === undefined || fault.message === fault.reason
      ? fault.message
      : `${fault.reason}: ${fault.message}`;

  const { skeleton, step } = fault;

  const summary =
    skeleton === undefined ? head : skeletonSummary(head, skeleton, step);

  const whole =
    skeleton === undefined
      ? head
      : `${head}; skeleton ${JSON.stringify(skeleton)}`;

  const clipped =
    summary !== whole ||
    Buffer.byteLength(
      `${step === undefined ? "" : stepPrefix(step)}${summary}`
    ) > SUMMARY_MAX_BYTES;

  return {
    ok: false,
    summary,
    reason: fault.reason,
    // The value repeats the summary, so only a clipped one keeps it.
    ...(clipped && {
      value: {
        reason: fault.reason,
        message: fault.message,
        ...(skeleton !== undefined && { skeleton }),
      },
    }),
    ...(step !== undefined && { step }),
  };
};

export const runCall = async <T extends HandlerResult>(
  given: Omit<HandlerContext, "observer">,
  call: ToolCall,
  handler: (ctx: HandlerContext) => Promise<T>
) => {
  const observation = observeCall(given, call);

  const settle = <R extends HandlerResult>(settled: R) => {
    const resumeRef = observation?.finish(settled);

    const outcome: R =
      resumeRef === undefined
        ? settled
        : {
            ...settled,
            value: {
              ...(typeof settled.value === "object" && settled.value),
              resumeRef,
            },
          };

    return { outcome };
  };

  try {
    return settle(
      await handler({
        ...given,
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
