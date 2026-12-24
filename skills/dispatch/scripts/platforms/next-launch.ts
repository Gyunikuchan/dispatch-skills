// What a run does after one of its launches ended: a pure choice, so every policy is testable without a process.
import { hasText } from "../lib/json.ts";
import { failOutcome } from "./response.ts";
import { MAX_RESUMES } from "./types.ts";
import type { ProcessResult, RunOutcome } from "./types.ts";

/** Lead time before the run deadline when a nameable launch is stopped for wrap-up. */
export const WRAP_UP_LEAD_MS = 5 * 60_000;

const CAPACITY_WAIT_MS = 30_000;
const CAPACITY_WAIT_CAP_MS = 120_000;

type Failure = Extract<RunOutcome, { status: "fail" }>;

interface EndedLaunch {
  outcome: RunOutcome;
  result: Pick<
    ProcessResult,
    | "idleMs"
    | "lifecycleError"
    | "stdoutPath"
    | "timedOut"
    | "truncated"
    | "wrapUpStop"
  >;
  /** The session that a next launch would resume. */
  sessionId: string | null;
}

interface RunSoFar {
  /** Launches so far, with the ended one. */
  attempts: number;
  effort: string | null;
  resumesUsed: number;
  /** The outcome of the stalled launch that the ended one resumed. */
  resumed: RunOutcome | undefined;
  /** The ended launch was the wrap-up launch, which is always the last. */
  wrappingUp: boolean;
  /** The caller's armed time, not the deadline, stopped the launch for wrap-up. */
  stoppedEarly: boolean;
  deadline: number;
  now: number;
}

type NextLaunch =
  | { kind: "finish"; outcome: RunOutcome; stalled: boolean }
  | { kind: "without-effort"; stalled: false }
  | {
      kind: "resume";
      /** The ended launch left partial output that is worth a copy. */
      stalled: true;
      sessionId: string;
      wrapUp: boolean;
      waitMs: number;
      deadline: number;
      /** How the run ends when the resume cannot start. */
      fallback: RunOutcome;
    };

const wrapUpTimeout = (stdoutPath: string) =>
  failOutcome(
    "timeout",
    `wrap-up resume did not complete; partial output at ${stdoutPath}`
  );

const isStall = (outcome: Failure, result: EndedLaunch["result"]) => {
  const idle = result.idleMs !== undefined;

  return (
    (idle || outcome.cls === "empty-output" || outcome.cls === "capacity") &&
    (idle || !result.timedOut) &&
    outcome.retryWithoutEffort !== true
  );
};

const wrapUpAfter = (
  { outcome, result, sessionId }: EndedLaunch,
  { stoppedEarly, deadline: runDeadline, now }: RunSoFar
): NextLaunch => {
  if (
    outcome.status === "ok" ||
    outcome.cls !== "timeout" ||
    sessionId === null
  ) {
    return { kind: "finish", outcome, stalled: false };
  }

  // An early stop must shorten the wait, so its resume gets the lead time at most.
  const deadline = stoppedEarly
    ? Math.min(runDeadline, now + WRAP_UP_LEAD_MS)
    : runDeadline;

  return deadline <= now
    ? { kind: "finish", outcome, stalled: true }
    : {
        kind: "resume",
        stalled: true,
        sessionId,
        wrapUp: true,
        waitMs: 0,
        deadline,
        fallback: wrapUpTimeout(result.stdoutPath),
      };
};

const continueAfter = (
  outcome: Failure,
  sessionId: string | null,
  { resumed, resumesUsed, deadline, now }: RunSoFar
): NextLaunch => {
  // NOTE: codex reports a session before an empty exit, so a session id alone does not prove the stall is recoverable.
  const emptyAgain =
    outcome.cls === "empty-output" &&
    resumed?.status === "fail" &&
    resumed.cls === "empty-output";

  const waitMs =
    outcome.cls === "capacity"
      ? Math.min(outcome.retryAfterMs ?? CAPACITY_WAIT_MS, CAPACITY_WAIT_CAP_MS)
      : 0;

  return sessionId === null ||
    emptyAgain ||
    resumesUsed >= MAX_RESUMES ||
    deadline - now <= waitMs
    ? { kind: "finish", outcome, stalled: true }
    : {
        kind: "resume",
        stalled: true,
        sessionId,
        wrapUp: false,
        waitMs,
        deadline,
        fallback: outcome,
      };
};

export const nextLaunch = (ended: EndedLaunch, run: RunSoFar): NextLaunch => {
  const { outcome, result, sessionId } = ended;
  const finish = { kind: "finish", outcome, stalled: false } as const;

  if (outcome.status === "ok") {
    return finish;
  }

  if (run.wrappingUp) {
    return { ...finish, outcome: wrapUpTimeout(result.stdoutPath) };
  }

  if (
    outcome.retryWithoutEffort === true &&
    hasText(run.effort) &&
    run.attempts === 1
  ) {
    return { kind: "without-effort", stalled: false };
  }

  if (hasText(result.lifecycleError) || result.truncated) {
    return finish;
  }

  if (result.wrapUpStop) {
    return wrapUpAfter(ended, run);
  }

  return isStall(outcome, result)
    ? continueAfter(outcome, sessionId, run)
    : finish;
};
