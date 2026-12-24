// The one delegate runner: credential stripping, sensitive-file guardrail, argv spill, timeout with tree kill, output cap,
// then `spec.report`. `nextLaunch` chooses what follows each launch.

import { nodeErrorCode } from "../lib/fs-ext.ts";
import { hasText } from "../lib/json.ts";
import type { OsEnv } from "../lib/platform.ts";
import { validSessionId } from "../lib/session-id.ts";
import type { SessionRead } from "../lib/usage/delegate.ts";
import type { DelegateQuery, DiagnosticUsage } from "../lib/usage/rows.ts";
import {
  CONTINUE_PROMPT,
  deadlineNotice,
  firstPrompt,
  nudgeLine,
  withPrompt,
  WRAP_UP_PROMPT,
} from "./launch-prompt.ts";
import { measureLaunch } from "./measure.ts";
import { nextLaunch, WRAP_UP_LEAD_MS } from "./next-launch.ts";
import { startOwned } from "./owned-process.ts";
import { KILL_ESCALATION_MS, sanitizeEnv } from "./process-policy.ts";
import { failOutcome } from "./response.ts";
import { launchMarksOf, NEW_SESSION } from "./types.ts";
import type {
  Clock,
  DelegateRequest,
  Invocation,
  Launch,
  LifecycleStep,
  LaunchRequest,
  LaunchStart,
  ModeId,
  PlatformSpec,
  Prelaunch,
  ProcessPort,
  ProcessResult,
  RunOutcome,
  RunnerFs,
  SessionBaseline,
  StdoutReport,
} from "./types.ts";

export interface RunnerPorts {
  process: ProcessPort;
  clock: Clock;
  fs: RunnerFs;
  /** Reads one launch's own records from the platform's session store. */
  readSession: (query: Omit<DelegateQuery, "fs" | "budget">) => SessionRead;
  env: Readonly<Record<string, string | undefined>>;
  osEnv: OsEnv;
  /** Resolved executable for the mode (discovery); null when it is missing. */
  binary: string | null;
  nonce: () => string;
}

type Failure = Extract<RunOutcome, { status: "fail" }>;

/** One delegate call: what it asks for, and the rows that journal its launches. */
interface Call {
  spec: PlatformSpec;
  mode: ModeId;
  /** The caller's request, or the effective one once the CLI's own settings are known. */
  req: DelegateRequest;
  ports: RunnerPorts;
  /** One row per launch attempt, including the effort retry and attempts that never launched. */
  invocations: Invocation[];
  /** Steps that ran before the first launch and that no row holds yet. */
  preflight: LifecycleStep[];
  /** The effort of the next launch; null once the CLI rejected the requested one. */
  effort: string | null;
}

/** The launches of one call, updated as each one starts and ends. */
interface Run extends Call {
  current: LaunchRequest;
  attempts: number;
  deadline: number;
  wrapUpPossible: boolean;
  /** The next launch is the wrap-up launch, which is always the last. */
  wrappingUp: boolean;
  softState: "triggered" | "skipped" | null;
  baseline: SessionBaseline;
  previousEndMs: number | null;
}

// SECTION: Invocation rows

const attributionOf = (
  { spec, req: { model }, effort }: Call,
  usage: DiagnosticUsage | undefined
) => {
  const policy = spec.invocationAttribution;

  if (!policy) {
    return { model, effort };
  }

  if (policy.measured === "measured-only") {
    return {
      model: usage?.actualModels?.[0] ?? null,
      effort: usage?.actualEffort ?? null,
      ...(hasText(effort) && { configuredEffort: effort }),
    };
  }

  const fallback = policy.normalize?.(model, effort) ?? { model, effort };

  return {
    model: usage?.actualModels?.[0] ?? fallback.model,
    effort:
      usage?.actualEffort === undefined ? fallback.effort : usage.actualEffort,
  };
};

const notifyObserver = (notify: () => void) => {
  try {
    notify();
  } catch {
    // Caller hooks must not affect runner outcome.
  }
};

/** Tells the caller of one launch and returns its row. */
const reportRow = (
  call: Call,
  facts: Omit<Invocation, "platform" | "model" | "effort" | "mode">
): Invocation => {
  const row: Invocation = {
    platform: call.spec.id,
    ...attributionOf(call, facts.usage),
    mode: call.mode,
    ...facts,
  };

  notifyObserver(() => {
    call.req.onInvocation?.(row);
  });

  return row;
};

/** Journals one launch of this call. Preflight ran once for the whole call, so only the first row takes its steps. */
const record = (
  call: Call,
  steps: readonly LifecycleStep[] | undefined,
  facts: Parameters<typeof reportRow>[1]
) => {
  const lifecycleSteps = [...call.preflight.splice(0), ...(steps ?? [])];

  call.invocations.push(
    reportRow(call, {
      ...facts,
      ...(lifecycleSteps.length > 0 && { lifecycleSteps }),
    })
  );
};

/** Ends the call on a launch that never started. */
const refuse = (
  call: Call,
  outcome: Failure,
  {
    attempts = 0,
    briefFile = null,
    steps,
  }: {
    attempts?: number;
    briefFile?: string | null;
    steps?: readonly LifecycleStep[] | undefined;
  } = {}
) => {
  record(call, steps, { launched: false, outcome: outcome.cls });

  return {
    outcome,
    result: null,
    attempts,
    briefFile,
    invocations: call.invocations,
  };
};

// SECTION: Sessions

interface Ended {
  result: ProcessResult;
  report: StdoutReport;
}

/** The session that the current launch shows in its report, its stop and its ids. */
const sessionOf = (
  { current }: Run,
  stdout: StdoutReport,
  stop: Pick<ProcessResult, "stderrTail" | "idleMs" | "wrapUpStop">
) =>
  validSessionId(
    stdout.session({
      stderrTail: stop.stderrTail,
      idleMs: stop.idleMs,
      wrapUpStop: stop.wrapUpStop,
      resume: current.resume,
      sessionPreset: current.sessionPreset,
    })
  );

/** The session that a wrap-up can resume once the current launch is stopped. */
const wrapUpSession = (
  run: Run,
  stdout: StdoutReport,
  stop: Parameters<typeof sessionOf>[2]
) =>
  sessionOf(run, stdout, stop) ??
  (run.spec.stopHidesSession ? null : validSessionId(run.current.resume));

const readSession = (
  { spec, mode, req, ports }: Run,
  launch: Pick<DelegateQuery, "sessionId" | "startMs" | "endMs" | "resumed">
): SessionRead => {
  try {
    return ports.readSession({
      ...launch,
      platform: spec.id,
      home: ports.osEnv.home,
      env: (name) => ports.env[name],
      cwd: req.cwd,
      ...(spec.storeDir && { storeDir: spec.storeDir(ports.osEnv, mode) }),
    });
  } catch {
    return { complete: false };
  }
};

/** Reports the launch that an earlier process began without a row; its window ends where the resume window starts. */
const reportInterrupted = (run: Run, open: LaunchStart, sessionId: string) => {
  const endMs = run.ports.clock.now();

  // An empty window cannot hold a record, so the read is skipped as unusable.
  const { usage, coverage, baseline } = measureLaunch({
    read:
      endMs > open.startMs
        ? readSession(run, {
            sessionId,
            startMs: open.startMs,
            endMs,
            resumed: open.nudge === true,
          })
        : { complete: false },
    stdout: undefined,
    ok: false,
    baseline: run.baseline,
  });

  // Without a session record this launch keeps the baseline that its stdout report would have moved.
  run.baseline = { ...(usage ? baseline : run.baseline), endMs };
  run.previousEndMs = endMs;

  reportRow(run, {
    launched: true,
    startMs: open.startMs,
    endMs,
    outcome: "timeout",
    baseline: run.baseline,
    ...launchMarksOf(open),
    ...(usage && { usage }),
    ...(coverage.length > 0 && { coverage }),
  });
};

// SECTION: One launch

const patchLaunch = (run: Run, fields: Partial<LaunchRequest>) => {
  run.current = { ...run.current, ...fields };
};

const prepareOutcomeOf = (
  pre: Prelaunch | undefined
): LifecycleStep["outcome"] => {
  if (pre?.kind !== "fail") {
    return "ok";
  }

  return pre.outcome.cls === "timeout" ? "timeout" : "failed";
};

/** Waits past the end of the previous launch, so a resumed request never shares its boundary millisecond; true when the clock stood still. */
const clockBehind = ({ ports: { clock }, deadline, previousEndMs }: Run) => {
  if (previousEndMs === null) {
    return false;
  }

  const waitStart = clock.elapsed();

  while (
    clock.now() <= previousEndMs &&
    clock.elapsed() - waitStart < 5 &&
    clock.now() < deadline
  ) {
    // Spin until the clock advances or the 5 ms / deadline cap is reached.
  }

  return clock.now() <= previousEndMs;
};

interface Launched {
  kind: "ended";
  result: ProcessResult;
  startMs: number;
  endMs: number;
  /** The start time cannot separate this launch's records from the previous launch's. */
  unseparated: boolean;
  /** The session that the wrap-up stop named. */
  named: string | null;
}

type Attempt =
  | Launched
  | { kind: "refused"; outcome: Failure }
  | { kind: "threw"; error: unknown };

/** Prepares the current launch and runs it to its exit. */
const launchCurrent = async (
  run: Run,
  marks: ReturnType<typeof launchMarksOf>,
  steps: LifecycleStep[] | undefined
): Promise<Attempt> => {
  const { spec, req, mode, ports } = run;
  const { clock } = ports;
  const isResume = marks.nudge === true;
  let pre: Prelaunch | undefined;

  if (!isResume) {
    run.baseline = NEW_SESSION;
  }

  if (spec.presetsSession) {
    patchLaunch(run, { sessionPreset: isResume ? null : ports.nonce() });
  }

  if (spec.prepare) {
    const startMs = clock.now();

    try {
      pre = await spec.prepare(run.current, run.deadline);
    } catch (error) {
      return { kind: "threw", error };
    }

    steps?.push({
      step: "prepare",
      elapsedMs: Math.round(clock.now() - startMs),
      budgetMs: Math.max(0, run.deadline - startMs),
      outcome: prepareOutcomeOf(pre),
    });
  }

  if (pre?.kind === "fail") {
    return { kind: "refused", outcome: pre.outcome };
  }

  try {
    const unseparated = isResume && clockBehind(run);
    const remaining = run.deadline - clock.now();

    if (remaining <= 0) {
      return {
        kind: "refused",
        outcome: failOutcome(
          "timeout",
          "preparation exhausted delegate deadline"
        ),
      };
    }

    patchLaunch(run, { timeoutMs: remaining });

    const launch = spec.argv(run.current, mode);
    let named: string | null = null;

    run.attempts += 1;

    // A resumed launch starts after previousEndMs so a shared boundary millisecond stays with the earlier launch.
    const startMs =
      run.previousEndMs === null
        ? clock.now()
        : Math.max(clock.now(), run.previousEndMs + 1);

    if (req.collectUsage === true) {
      notifyObserver(() => {
        req.onLaunch?.({ startMs, ...marks });
      });
    }

    const result = await launchOnce(
      {
        ...launch,
        env: { ...sanitizeEnv(ports.env), ...launch.env, ...pre?.env },
      },
      run.current,
      ports,
      spec,
      steps,
      {
        runDeadline: run.deadline,
        enabled: run.wrapUpPossible && !run.wrappingUp,
        nameSession: () => {
          named = wrapUpSession(
            run,
            spec.report(ports.fs.readText(run.current.logPath)),
            { stderrTail: "", wrapUpStop: true }
          );

          return named;
        },
        soft: isResume ? undefined : softStopOf(run),
      }
    );

    run.previousEndMs = clock.now();

    return {
      kind: "ended",
      result,
      startMs,
      endMs: run.previousEndMs,
      unseparated,
      named,
    };
  } catch (error) {
    return { kind: "threw", error };
  } finally {
    await pre?.release();
  }
};

/** The caller's early stop, which one call takes at most once. */
const softStopOf = (run: Run): WrapUpPort["soft"] => {
  const { softWrapUp } = run.req;

  return softWrapUp === undefined || run.softState !== null
    ? undefined
    : {
        cutoffMs: run.wrapUpPossible
          ? run.deadline - WRAP_UP_LEAD_MS
          : run.deadline,
        subscribe: (arm) => softWrapUp.subscribe(arm),
        onOutcome: (outcome) => {
          run.softState = outcome.state;
          notifyObserver(() => {
            softWrapUp.onOutcome(outcome);
          });
        },
      };
};

const responseOutcomeOf = (result: ProcessResult): LifecycleStep["outcome"] => {
  if (result.timedOut) {
    return "timeout";
  }

  return result.exit === 0 && !result.truncated ? "ok" : "failed";
};

/** Measures one ended launch and journals its row; `sessionId` is the session that the launch itself shows. */
const recordLaunch = (
  run: Run,
  ended: Ended,
  { startMs, endMs, unseparated }: Launched,
  marks: ReturnType<typeof launchMarksOf>,
  steps: LifecycleStep[] | undefined
) => {
  const { spec, req, current } = run;
  const { result } = ended;
  const outcome = settle(spec, current, ended);
  const sessionId = sessionOf(run, ended.report, result);

  steps?.push({
    step: "response",
    elapsedMs: Math.round(result.durationMs),
    budgetMs: current.timeoutMs,
    outcome: responseOutcomeOf(result),
  });

  // Cut output can end before the session id, so the ids the runner holds back it up.
  const measuredId = result.truncated
    ? (sessionId ??
      validSessionId(current.resume) ??
      validSessionId(current.sessionPreset))
    : sessionId;

  let read: SessionRead | undefined;

  if (req.collectUsage === true) {
    read =
      unseparated || measuredId === null
        ? { complete: false }
        : readSession(run, {
            sessionId: measuredId,
            startMs,
            endMs,
            resumed: marks.nudge === true,
          });
  }

  const { usage, coverage, baseline } = measureLaunch({
    read,
    stdout: result.truncated ? undefined : ended.report.usage,
    ok: outcome.status === "ok",
    baseline: run.baseline,
  });

  run.baseline = { ...baseline, endMs };

  if (
    !usage &&
    spec.usageUnavailable &&
    !coverage.includes(spec.usageUnavailable)
  ) {
    coverage.push(spec.usageUnavailable);
  }

  record(run, steps, {
    launched: true,
    durationMs: result.durationMs,
    startMs,
    endMs,
    outcome: outcome.status === "ok" ? "ok" : outcome.cls,
    baseline: run.baseline,
    ...marks,
    ...(usage && { usage }),
    ...(read && {
      responses: read.responses ?? [
        { role: "delegate", basis: "unavailable", coverage: "unknown" },
      ],
      ...(read.agentsDropped && { agentsDropped: true }),
      ...(coverage.length > 0 && { coverage }),
    }),
  });

  return { outcome, sessionId };
};

// SECTION: One call

/** Runs shorter than this never stop for wrap-up. */
const WRAP_UP_FLOOR_MS = 10 * 60_000;

/** Extends the call itself, so a launch that throws still finds the rows and the effort of its call. */
const startRun = (call: Call, binary: string): Run => {
  const { spec, mode, req, ports } = call;
  const deadline = ports.clock.now() + req.timeoutMs;
  const wrapUpPossible = req.timeoutMs >= WRAP_UP_FLOOR_MS;

  const prompt = firstPrompt(
    req,
    deadlineNotice(
      deadline,
      req.timeoutMs,
      wrapUpPossible ? deadline - WRAP_UP_LEAD_MS : undefined
    ),
    ports.fs
  );

  const baseline = req.baseline ?? NEW_SESSION;

  return Object.assign(call, {
    current: withPrompt(
      spec,
      mode,
      {
        ...req,
        sandbox: req.sandbox && spec.sandbox !== undefined,
        binary,
        prompt,
        briefFile: null,
        osEnv: ports.osEnv,
      },
      prompt,
      ports.fs,
      req.stableBriefPath
    ),
    attempts: 0,
    deadline,
    wrapUpPossible,
    wrappingUp: false,
    softState: null,
    baseline,
    previousEndMs: baseline.endMs ?? null,
  });
};

const finish = (run: Run, outcome: RunOutcome, ended: Ended) => {
  // A failed launch names its session so the caller can resume it on another model.
  const sessionId =
    outcome.status === "fail"
      ? (sessionOf(run, ended.report, ended.result) ??
        validSessionId(run.current.resume))
      : null;

  return {
    outcome: sessionId === null ? outcome : { ...outcome, sessionId },
    result: ended.result,
    attempts: run.attempts,
    briefFile: run.current.briefFile,
    invocations: run.invocations,
  };
};

const copyStalled = (
  { spec, req, ports: { fs } }: Run,
  { stdout }: ProcessResult
) => {
  try {
    const stalledPath = `${req.logPath}.stalled`;
    let existing = "";

    try {
      existing = fs.readText(stalledPath);
    } catch (error) {
      if (nodeErrorCode(error) !== "ENOENT") {
        throw error;
      }
    }

    const separator = existing && !existing.endsWith("\n") ? "\n" : "";
    const header = `## ${spec.id} ${req.model ?? "unknown"} stalled`;
    fs.writeText(stalledPath, `${existing}${separator}${header}\n${stdout}\n`);
  } catch {
    // Best effort: a copy failure skips the copy, not the resume.
  }
};

const resumeCurrent = (run: Run, resume: string, wrapUp: boolean) => {
  const { spec, mode, ports, deadline } = run;
  const timeoutMs = deadline - ports.clock.now();
  const wrapUpAt = deadline - WRAP_UP_LEAD_MS;

  const notice = deadlineNotice(
    deadline,
    timeoutMs,
    !wrapUp && run.wrapUpPossible && wrapUpAt > ports.clock.now()
      ? wrapUpAt
      : undefined
  );

  run.current = withPrompt(
    spec,
    mode,
    { ...run.current, resume, timeoutMs },
    nudgeLine(notice, wrapUp ? WRAP_UP_PROMPT : CONTINUE_PROMPT),
    ports.fs
  );
};

/** Waits for and builds the next launch; gives the outcome that ends the run when it cannot start. */
const setUpResume = async (
  run: Run,
  next: Extract<ReturnType<typeof nextLaunch>, { kind: "resume" }>,
  outcome: RunOutcome
): Promise<RunOutcome | null> => {
  const { clock } = run.ports;

  if (next.waitMs > 0) {
    await sleep(clock, next.waitMs);
  }

  run.deadline = next.deadline;

  if (run.deadline <= clock.now()) {
    return outcome;
  }

  try {
    resumeCurrent(run, next.sessionId, next.wrapUp);
  } catch {
    // An unbuildable resume (spill write, argv) ends the run as the launch it would continue.
    return next.fallback;
  }

  run.wrappingUp = next.wrapUp;

  return null;
};

/** Launches until one launch gives the outcome of the call. */
const runLaunches = async (run: Run) => {
  const { spec, req, ports } = run;
  let resumesUsed = req.resumesUsed ?? 0;
  /** The launch that the current one resumes, and how the call ends when the current one cannot start. */
  let resumed: { outcome: RunOutcome; ended: Ended } | undefined;

  for (;;) {
    const steps: LifecycleStep[] | undefined =
      req.collectLifecycle === true && spec.confirmTeardown === true
        ? []
        : undefined;

    const marks = launchMarksOf({
      nudge: run.current.resume !== null,
      wrapUp: run.wrappingUp,
    });

    // oxlint-disable-next-line eslint/no-await-in-loop -- launches are sequential by design; they share one process budget.
    const attempt = await launchCurrent(run, marks, steps);

    if (attempt.kind !== "ended") {
      if (resumed) {
        return finish(run, resumed.outcome, resumed.ended);
      }

      if (attempt.kind === "threw") {
        throw attempt.error;
      }

      return refuse(run, attempt.outcome, {
        attempts: run.attempts,
        briefFile: run.current.briefFile,
        steps,
      });
    }

    const { result, named } = attempt;
    const ended: Ended = { result, report: spec.report(result.stdout) };

    const { outcome, sessionId } = recordLaunch(
      run,
      ended,
      attempt,
      marks,
      steps
    );

    const next = nextLaunch(
      {
        outcome,
        result,
        sessionId: result.wrapUpStop
          ? (named ?? wrapUpSession(run, ended.report, result))
          : (sessionId ?? validSessionId(run.current.resume)),
      },
      {
        attempts: run.attempts,
        effort: run.effort,
        resumesUsed,
        resumed: resumed?.outcome,
        wrappingUp: run.wrappingUp,
        stoppedEarly: run.softState === "triggered",
        deadline: run.deadline,
        now: ports.clock.now(),
      }
    );

    if (next.stalled) {
      copyStalled(run, result);
    }

    if (next.kind === "finish") {
      return finish(run, next.outcome, ended);
    }

    if (next.kind === "without-effort") {
      patchLaunch(run, { effort: null });
      run.effort = null;
      continue;
    }

    // oxlint-disable-next-line eslint/no-await-in-loop -- a capacity wait is one bounded pause before the next launch.
    const blocked = await setUpResume(run, next, outcome);

    if (blocked) {
      return finish(run, blocked, ended);
    }

    resumed = { outcome: next.fallback, ended };

    if (!next.wrapUp) {
      resumesUsed += 1;
      const spent = resumesUsed;
      notifyObserver(() => {
        req.onResume?.(next.sessionId, spent);
      });
    }
  }
};

// The capacity wait reuses the runner clock so every test harness keeps its existing ports.
const sleep = async (clock: Clock, ms: number) => {
  // oxlint-disable-next-line promise/avoid-new -- clock.after is callback-only; a deferred promise bridges it to async/await.
  await new Promise<void>((resolve) => {
    clock.after(ms, resolve);
  });
};

/** Parse, then the runner-owned classes: sandbox inactive, timeout, output cap. Partial output stays at `stdoutPath`. */
const settle = (
  spec: PlatformSpec,
  req: LaunchRequest,
  { result, report }: Ended
): RunOutcome => {
  if (hasText(result.lifecycleError)) {
    return failOutcome(
      "timeout",
      `${result.lifecycleError}; partial output at ${result.stdoutPath}`
    );
  }

  if (req.sandbox && spec.sandbox?.inactive.test(result.stderrTail) === true) {
    return failOutcome(
      "sandbox-unsupported",
      `${spec.id} reported its sandbox inactive; set sandbox: false to run unsandboxed`
    );
  }

  if (result.timedOut && result.idleMs !== undefined) {
    return failOutcome(
      "timeout",
      `idle ${Math.round(result.idleMs / 1000)}s; partial output at ${result.stdoutPath}`
    );
  }

  if (result.timedOut) {
    return failOutcome(
      "timeout",
      `timed out after ${req.timeoutMs} ms; partial output at ${result.stdoutPath}`
    );
  }

  if (result.truncated) {
    return failOutcome(
      "buffer",
      `output exceeded ${outputCapOf(spec)} bytes; partial output at ${result.stdoutPath}`
    );
  }

  return report.outcome(result, req);
};

const DEFAULT_OUTPUT_CAP_BYTES = 10 * 1024 * 1024;

const outputCapOf = (spec: PlatformSpec) =>
  spec.outputCapBytes ?? DEFAULT_OUTPUT_CAP_BYTES;

/** Silence on both stdout and stderr that stops a delegate before its overall deadline. */
export const IDLE_TIMEOUT_MS = 2 * 60 * 1000;

export const BETWEEN_STEPS_MS = 60_000;
const IDLE_CHECK_MS = 10_000;
export const IN_STEP_MS = 180_000;

interface WrapUpPort {
  runDeadline: number;
  /** Gates the deadline timer only; an armed stop time ignores it. */
  enabled: boolean;
  nameSession: () => string | null;
  soft?:
    | (NonNullable<DelegateRequest["softWrapUp"]> & {
        /** An armed time at or after this one has no effect. */
        cutoffMs: number;
      })
    | undefined;
}

const noop = () => {
  /* no timer scheduled */
};

/** Runs one launch to its exit; the deadline, idleness or the wrap-up time stops it. */
const launchOnce = async (
  launch: Launch,
  req: DelegateRequest,
  ports: RunnerPorts,
  spec: PlatformSpec,
  steps: LifecycleStep[] | undefined,
  wrapUp: WrapUpPort
): Promise<ProcessResult> => {
  const { endsStep } = spec;
  let lastActivity = ports.clock.now();
  let betweenSteps = false;
  const cause: Pick<ProcessResult, "idleMs" | "wrapUpStop"> = {};

  const owned = startOwned(
    launch,
    { process: ports.process, clock: ports.clock, os: ports.osEnv.os },
    {
      io: {
        logPath: req.logPath,
        capBytes: outputCapOf(spec),
        onActivity: () => {
          lastActivity = ports.clock.now();
        },
        ...(endsStep && {
          onLine: (line: string, fragment?: boolean) => {
            betweenSteps = fragment !== true && endsStep(line);
          },
        }),
      },
      timeoutMs: req.timeoutMs,
      graceMs: KILL_ESCALATION_MS,
      confirmTeardown: spec.confirmTeardown === true,
    }
  );

  const stopIdle =
    spec.silentUntilExit === true
      ? noop
      : // oxlint-disable-next-line unicorn/no-array-method-this-argument -- clock.every is a timer, not Array#every; no thisArg is passed.
        ports.clock.every(IDLE_CHECK_MS, () => {
          const silent = ports.clock.now() - lastActivity;
          let idleLimit = IDLE_TIMEOUT_MS;

          if (endsStep !== undefined) {
            idleLimit = betweenSteps ? BETWEEN_STEPS_MS : IN_STEP_MS;
          }

          if (silent < idleLimit || owned.isOver()) {
            return;
          }

          cause.idleMs = silent;
          owned.stop();
        });

  // Run-level wrap-up: at run deadline - lead or an earlier armed time, stop a nameable launch once so it can resume with WRAP_UP_PROMPT.
  const { soft } = wrapUp;
  let closed = false;
  let stopDeadlineTimer: () => void = noop;
  let stopArmedTimer: () => void = noop;
  let unsubscribe: () => void = noop;

  const fire = () => {
    if (owned.isOver()) {
      return null;
    }

    let id: string | null;

    try {
      id = wrapUp.nameSession();
    } catch {
      id = null;
    }

    if (!hasText(id)) {
      return "skipped" as const;
    }

    try {
      owned.stop();
    } catch {
      /* the deadline still kills a launch whose stop failed */
      return null;
    }

    cause.wrapUpStop = true;

    return "triggered" as const;
  };

  if (wrapUp.enabled) {
    const fireIn = wrapUp.runDeadline - WRAP_UP_LEAD_MS - ports.clock.now();

    if (fireIn > 0) {
      stopDeadlineTimer = ports.clock.after(fireIn, () => {
        fire();
      });
    }
  }

  if (soft !== undefined) {
    let fired = false;

    const fireArmed = () => {
      fired = true;
      const state = fire();

      if (state === "triggered") {
        soft.onOutcome({ state });
      } else if (state === "skipped") {
        soft.onOutcome({ state, reason: "session-not-nameable" });
      }
    };

    const arm = (atMs: number | null) => {
      stopArmedTimer();
      stopArmedTimer = noop;

      if (closed || fired || atMs === null || atMs >= soft.cutoffMs) {
        return;
      }

      const wait = atMs - ports.clock.now();

      if (wait <= 0) {
        fireArmed();
      } else {
        stopArmedTimer = ports.clock.after(wait, fireArmed);
      }
    };

    notifyObserver(() => {
      unsubscribe = soft.subscribe(arm);
    });
  }

  const stopWrapUp = () => {
    if (closed) {
      return;
    }

    closed = true;
    stopDeadlineTimer();
    stopArmedTimer();
    notifyObserver(unsubscribe);
  };

  try {
    const { result, teardown } = await owned.settled;
    const unconfirmed = teardown?.unconfirmed;

    // Settlement is measured apart from the response.
    if (teardown) {
      steps?.push({
        step: "teardown",
        elapsedMs: teardown.elapsedMs,
        budgetMs: teardown.budgetMs,
        outcome: unconfirmed === undefined ? "ok" : "unconfirmed",
      });
    }

    return {
      ...result,
      ...(result.timedOut && cause),
      ...(unconfirmed !== undefined && {
        lifecycleError: `${spec.id} ${unconfirmed}`,
      }),
    };
  } finally {
    stopIdle();
    stopWrapUp();
  }
};

// SECTION: launchDelegate

/**
 * Runs one delegate call for `spec` in `mode`: a missing binary, a host that cannot sandbox it and unreadable CLI settings refuse it before any launch.
 * A sandbox-inactive signature also yields `sandbox-unsupported` (never a downgrade).
 */
export const launchDelegate = async (
  spec: PlatformSpec,
  request: DelegateRequest,
  mode: ModeId,
  ports: RunnerPorts
) => {
  const { clock, binary } = ports;

  const call: Call = {
    spec,
    mode,
    req: request,
    ports,
    invocations: [],
    preflight: [],
    effort: request.effort,
  };

  if (!hasText(binary)) {
    return refuse(
      call,
      failOutcome("not-found", `${spec.id}: missing ${mode}`)
    );
  }

  if (sandboxBlocked(spec, request.sandbox, ports.osEnv)) {
    return refuse(
      call,
      failOutcome(
        "sandbox-unsupported",
        `${spec.id} sandbox is unsupported on this host; set sandbox: false to run unsandboxed`
      )
    );
  }

  if (spec.resolveLaunch) {
    const startMs = clock.now();

    const resolved = await spec.resolveLaunch(
      binary,
      request,
      ports.env,
      request.collectLifecycle === true ? call.preflight : undefined
    );

    if (resolved.kind === "fail") {
      return refuse(call, resolved.outcome);
    }

    call.req = {
      ...resolved.request,
      timeoutMs: Math.max(1, request.timeoutMs - (clock.now() - startMs)),
    };
  }

  try {
    const run = startRun(call, binary);

    if (
      call.req.collectUsage === true &&
      call.req.openLaunch !== undefined &&
      hasText(call.req.resume)
    ) {
      reportInterrupted(run, call.req.openLaunch, call.req.resume);
    }

    return await runLaunches(run);
  } catch (error) {
    // NOTE: the original error object is rethrown unchanged; it only gains the attempts so far for the slot row.
    record(call, undefined, { launched: false, outcome: "launch-failed" });

    if (error !== null && typeof error === "object") {
      Object.assign(error, { invocations: [...call.invocations] });
    }

    throw error;
  }
};

/** True when a sandboxed request cannot run on this OS. */
export const sandboxBlocked = (
  spec: PlatformSpec,
  sandbox: boolean,
  osEnv: OsEnv
) => sandbox && spec.sandbox !== undefined && !spec.sandbox.supported(osEnv);
