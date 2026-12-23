// One delegate call before its first process: the executable, the CLI's own effective settings and the deadline that both share with the run.
import { hasText } from "../lib/json.ts";
import { failOutcome } from "./response.ts";
import { runDelegate, sandboxBlocked } from "./runner.ts";
import type { RunnerPorts } from "./runner.ts";
import type {
  DelegateRequest,
  Invocation,
  LifecycleStep,
  ModeId,
  PlatformSpec,
  RunOutcome,
  RunResult,
} from "./types.ts";

type LaunchPorts = Omit<RunnerPorts, "binary"> & {
  /** Resolved executable for the mode (discovery); null when it is missing. */
  binary: string | null;
};

export const launchDelegate = async (
  spec: PlatformSpec,
  request: DelegateRequest,
  mode: ModeId,
  ports: LaunchPorts
): Promise<RunResult> => {
  const preflight: LifecycleStep[] = [];

  const refuse = (
    outcome: Extract<RunOutcome, { status: "fail" }>
  ): RunResult => {
    const row: Invocation = {
      platform: spec.id,
      model: request.model,
      mode,
      effort: request.effort,
      launched: false,
      outcome: outcome.cls,
      ...(preflight.length > 0 && { lifecycleSteps: preflight }),
    };

    try {
      request.onInvocation?.(row);
    } catch {
      // An observer failure must not change the delegate outcome.
    }

    return { outcome, invocations: [row] };
  };

  const { binary } = ports;

  if (!hasText(binary)) {
    return refuse(failOutcome("not-found", `${spec.id}: missing ${mode}`));
  }

  const deadline = ports.clock.now() + request.timeoutMs;
  let effective = request;

  // A blocked sandbox skips introspection so the runner gate refuses before any process starts.
  if (
    spec.resolveLaunch !== undefined &&
    !sandboxBlocked(spec, request.sandbox, ports.osEnv)
  ) {
    const resolved = await spec.resolveLaunch(
      binary,
      request,
      ports.env,
      request.collectLifecycle === true ? preflight : undefined
    );

    if (resolved.kind === "fail") {
      return refuse(resolved.outcome);
    }

    effective = {
      ...resolved.request,
      timeoutMs: Math.max(1, deadline - ports.clock.now()),
    };
  }

  return await runDelegate(
    spec,
    effective,
    mode,
    { ...ports, binary },
    preflight
  );
};
