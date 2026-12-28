// What a run does after one of its launches ended: a pure choice, so every policy is testable without a process.
import { hasText } from "../lib/json.ts";
import type { Settled, Stop } from "./owned-process.ts";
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
  launch: Pick<Settled, "stop" | "teardown"> & {
    result: Pick<ProcessResult, "truncated">;
  };
  /** The session that the launch reported, else the one it resumed. */
  session: string | null;
}

interface RunSoFar {
  /** Includes the ended launch. */
  attempts: number;
  effort: string | null;
  resumesUsed: number;
  /** The outcome of the stalled launch that the ended one resumed. */
  resumed: RunOutcome | undefined;
  /** The wrap-up launch is always the last. */
  wrappingUp: boolean;
  deadline: number;
  now: number;
  logPath: string;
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

const wrapUpTimeout = (logPath: string) =>
  failOutcome(
    "timeout",
    `wrap-up resume did not complete; partial output at ${logPath}`
  );

const wrapUpAfter = (
  outcome: Failure,
  { sessionId, early }: Extract<Stop, { by: "wrap-up" }>,
  { deadline: runDeadline, now, logPath }: RunSoFar
): NextLaunch => {
  // An early stop must shorten the wait, so its resume gets the lead time at most.
  const deadline = early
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
        fallback: wrapUpTimeout(logPath),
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
    outcome.cls === "capacity" ? (outcome.retryAfterMs ?? CAPACITY_WAIT_MS) : 0;

  return sessionId === null ||
    emptyAgain ||
    resumesUsed >= MAX_RESUMES ||
    // A resume before the hint ends fails again.
    waitMs > CAPACITY_WAIT_CAP_MS ||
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

export const nextLaunch = (
  { outcome, launch, session }: EndedLaunch,
  run: RunSoFar
): NextLaunch => {
  const finish = { kind: "finish", outcome, stalled: false } as const;

  if (outcome.status === "ok") {
    return finish;
  }

  if (run.wrappingUp) {
    return { ...finish, outcome: wrapUpTimeout(run.logPath) };
  }

  if (
    outcome.retryWithoutEffort === true &&
    hasText(run.effort) &&
    run.attempts === 1
  ) {
    return { kind: "without-effort", stalled: false };
  }

  if (
    launch.teardown?.unconfirmed !== undefined ||
    launch.result.truncated ||
    outcome.retryWithoutEffort === true
  ) {
    return finish;
  }

  const { stop } = launch;

  if (!stop) {
    return outcome.cls === "empty-output" || outcome.cls === "capacity"
      ? continueAfter(outcome, session, run)
      : finish;
  }

  // A stopped launch with another class has a fault that its resume would repeat: an inactive sandbox.
  if (stop.by === "deadline" || outcome.cls !== "timeout") {
    return finish;
  }

  return stop.by === "idle"
    ? continueAfter(outcome, session, run)
    : wrapUpAfter(outcome, stop, run);
};
