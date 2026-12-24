// Platform contracts. Specs are declarative data, pure `argv`/`report` and the `prepare`/`resolveLaunch`
// launch hooks; the runner owns process I/O through `ProcessPort`.

import type { FailureClass } from "../lib/failure-class.ts";
import type { JsonValue } from "../lib/json.ts";
import type {
  PlatformId,
  SandboxPlatformId,
} from "../lib/platform-registry.ts";
import type { OsEnv } from "../lib/platform.ts";
import type {
  CoverageReason,
  DelegateResponse,
  DiagnosticUsage,
  MeasuredUsage,
} from "../lib/usage/rows.ts";

export type { OsEnv } from "../lib/platform.ts";

export type ModeId = "cli" | "desktop" | "vscode";

/** Stall resumes one delegate run may spend; saved fan-out state past it is stale. */
export const MAX_RESUMES = 3;

interface ModeSpec {
  id: ModeId;
  candidates: (env: OsEnv) => readonly string[];
}

/** What the next launch of a session subtracts from a session-wide report, and the time its window starts after. Callers store it and hand it back unread. */
export interface SessionBaseline {
  /** False once a launch left the counted total unknown, so a session-wide report no longer gives a launch's own usage. */
  known: boolean;
  /** Usage of the session that earlier launches already counted. */
  counted?: MeasuredUsage;
  endMs?: number;
}

export const NEW_SESSION: SessionBaseline = { known: true };

/** The marks a launch and its invocation row carry: `nudge` on every launch with a resume id (idle stop, empty answer, capacity failure or missing report), `wrapUp` on the wrap-up resume launch. */
export const LAUNCH_MARKS = ["nudge", "wrapUp"] as const;

type LaunchMark = (typeof LAUNCH_MARKS)[number];

type LaunchMarks = { [Mark in LaunchMark]?: true };

/** The marks that `source` sets to `true`, in `LAUNCH_MARKS` order. */
export const launchMarksOf = (source: {
  [Mark in LaunchMark]?: JsonValue;
}): LaunchMarks =>
  Object.fromEntries(
    LAUNCH_MARKS.flatMap((mark) =>
      source[mark] === true ? [[mark, true]] : []
    )
  );

/** Start of one launch and its retry marks; a saved start is recorded when its launch row is written. */
export type LaunchStart = { startMs: number } & LaunchMarks;

export interface DelegateRequest {
  onInvocation?: (row: Invocation) => void;
  onResume?: (sessionId: string, resumesUsed: number) => void;
  /** Called before each process starts; only with `collectUsage`. */
  onLaunch?: (launch: LaunchStart) => void;
  /** Start of a launch an earlier process began without recording; the resume records it first. */
  openLaunch?: LaunchStart;
  collectUsage?: boolean;
  /** The baseline that the resumed session's last invocation row carried. */
  baseline?: SessionBaseline;
  /** Set only by the diagnostics observer; a spec with `confirmTeardown` or `resolveLaunch` then records bounded lifecycle steps. */
  collectLifecycle?: boolean;
  promptPath: string;
  model: string | null;
  effort: string | null;
  sandbox: boolean;
  resume: string | null;
  /** The prompt file holds only a nudge for the resumed session, so the runner sends it as one line; it never marks a resume with the original brief. */
  inlineNudge?: true;
  /** Resumes already spent in this model attempt; absent means 0. */
  resumesUsed?: number;
  /** An early stop for wrap-up that the caller times; only a fresh launch subscribes. */
  softWrapUp?: {
    /** The runner calls this at launch; `arm` sets or moves the stop time (epoch ms), and null disarms it. */
    subscribe: (arm: (atMs: number | null) => void) => () => void;
    /** Called at most once, when the armed time arrives. */
    onOutcome: (
      outcome:
        | { state: "triggered" }
        | { state: "skipped"; reason: "session-not-nameable" }
    ) => void;
  };
  cwd: string;
  /** Active Dispatch session directory; its artifacts skip the basename word patterns in the guard. */
  sessionRoot?: string;
  timeoutMs: number;
  /** Slot log (stdout stream); the spill brief is written beside it. */
  logPath: string;
  /** Spill target when the prompt cannot ride on argv. */
  briefPath: string;
  /** Per-slot spill file a fresh initial launch writes instead of `briefPath`, so Turn 1 stays identical across rounds. */
  stableBriefPath?: string;
  /** Base URL that the CLI's configuration sets for the model provider (e.g. `http://127.0.0.1:1234/v1`); null when it sets none. */
  endpoint?: string | null;
}

/** What `argv` receives: the request plus the runner-prepared prompt and resolved binary. */
export type LaunchRequest = DelegateRequest & {
  binary: string;
  /** Prompt text for argv: the guarded prompt, or a pointer to the spilled brief. */
  prompt: string;
  briefFile: string | null;
  osEnv: OsEnv;
  /** Pre-assigned session id for a fresh launch; only emitted when the spec presets sessions. */
  sessionPreset?: string | null;
};

export interface Launch {
  argv: readonly string[];
  env: Readonly<Record<string, string>>;
  cwd: string;
}

export interface ProcessResult {
  exit: number | null;
  signal: string | null;
  /** Captured stdout text (at most the output cap). */
  stdout: string;
  stdoutPath: string;
  stderrTail: string;
  durationMs: number;
  timedOut: boolean;
  truncated: boolean;
  /** Silence length when the runner stopped the process for idleness. */
  idleMs?: number;
  /** Set when the wrap-up timer stopped the launch; the session may still be resumable. */
  wrapUpStop?: true;
  /** The process tree is not proven gone; callers must retain the path and report the unconfirmed exit. */
  lifecycleError?: string;
}

/** What an attempt shows about its session beside stdout; a saved log alone carries none of it. */
export interface AttemptIds {
  stderrTail?: string | undefined;
  idleMs?: number | undefined;
  wrapUpStop?: true | undefined;
  resume?: string | null | undefined;
  sessionPreset?: string | null | undefined;
}

export type RunOutcome =
  | {
      status: "ok";
      text: string;
      sessionId: string | null;
    }
  | {
      status: "fail";
      cls: FailureClass;
      detail: string;
      retryAfterMs?: number;
      retryWithoutEffort?: boolean;
      /** The session the failed launch created or resumed, so a caller can resume it on another model. */
      sessionId?: string;
    };

export const LIFECYCLE_STEPS = [
  "debug-config",
  "prepare",
  "response",
  "teardown",
] as const;

export const LIFECYCLE_OUTCOMES = [
  "ok",
  "failed",
  "timeout",
  "unconfirmed",
] as const;

/** One measured lifecycle step: enums and bounded integers only, never raw output or configuration. */
export interface LifecycleStep {
  step: (typeof LIFECYCLE_STEPS)[number];
  elapsedMs: number;
  budgetMs: number;
  outcome: (typeof LIFECYCLE_OUTCOMES)[number];
}

/** One launch attempt, journaled on the slot row; `outcome` is `ok` or a failure class (`launch-failed` when the launch threw). */
export interface Invocation extends LaunchMarks {
  platform: PlatformId;
  model: string | null;
  mode: ModeId;
  effort: string | null;
  configuredEffort?: string;
  launched: boolean;
  durationMs?: number;
  startMs?: number;
  endMs?: number;
  outcome: string;
  usage?: DiagnosticUsage;
  responses?: DelegateResponse[];
  /** More agents answered than the responses can name. */
  agentsDropped?: true;
  coverage?: CoverageReason[];
  /** What the next launch of this session starts from. */
  baseline?: SessionBaseline;
  lifecycleSteps?: LifecycleStep[];
}

/** What a wave worker run returns: the platform outcome plus every attempt it took. */
export interface RunResult {
  outcome: RunOutcome;
  invocations: Invocation[];
}

export type Prelaunch =
  | {
      kind: "launch";
      env: Readonly<Record<string, string>>;
      release: () => void | Promise<void>;
    }
  | { kind: "fail"; outcome: Extract<RunOutcome, { status: "fail" }> };

interface SandboxSpec {
  /** Output signature meaning the sandbox did not take effect. */
  inactive: RegExp;
  supported: (env: OsEnv) => boolean;
  /** What the probe checks on an OS that can run the sandbox; a failed check reports `unavailable`, not `unsupported`. */
  check?: {
    toolMissing: (env: OsEnv) => boolean;
    /** Argv of a command that proves the sandbox starts in `cwd`, or null when it cannot (a bind source is missing). */
    argv: (
      cwd: string,
      env: OsEnv,
      exists: (path: string) => boolean
    ) => readonly string[] | null;
    remediation: string;
  };
}

/** One probe command's captured output. */
export interface ProbeOutput {
  exit: number | null;
  stdout: string;
  stderr: string;
  stdoutTruncated?: boolean;
  errorCode?: string;
  timedOut?: boolean;
}

/** The tokens that one launch's stdout reports. */
export interface StdoutUsage {
  counters: MeasuredUsage;
  /** Whether the counters hold this launch alone or the whole session so far. */
  covers: "launch" | "session";
  /** A completed event proves the response, so zero tokens are a measurement. */
  observed?: true;
  /** The report itself names its model, so a session total keeps it without a per-model baseline. */
  attributed?: true;
}

/** One launch's stdout, parsed once into what the runner needs; the vendor's own fields stay behind the two functions. */
export interface StdoutReport {
  usage?: StdoutUsage | undefined;
  /** The launch's session id when stdout or `ids` show that the session exists; null otherwise. */
  session: (ids: AttemptIds) => string | null;
  outcome: (out: ProcessResult, req: LaunchRequest) => RunOutcome;
}

export interface PlatformSpec {
  id: PlatformId;
  modes: readonly ModeSpec[];
  argv: (req: LaunchRequest, mode: ModeId) => Launch;
  /** Reads the stdout of one launch, whole or cut; the runner calls it once per launch. */
  report: (stdout: string) => StdoutReport;
  /** Each launch must prove that its whole process tree is gone; ADR 0021 states which platforms need the proof. */
  confirmTeardown?: true;
  /** True for a stdout line that ends a model step; without it, silence is not split into in-step and between-step time. */
  endsStep?: (line: string) => boolean;
  /** The session store of a delegate in `mode`, where it differs from the host's. */
  storeDir?: (osEnv: OsEnv, mode: ModeId) => string;
  invocationAttribution?: {
    normalize?: (
      model: string | null,
      effort: string | null
    ) => { model: string | null; effort: string | null };
    measured: "prefer-measured" | "measured-only";
  };
  /** Marks a launched invocation whose platform has no machine-readable usage output. */
  usageUnavailable?: CoverageReason;
  /** Platform-specific stdout cap; absent takes the runner's default. */
  outputCapBytes?: number;
  sandbox?: SandboxSpec;
  /** Readiness commands the probe runs after `--version`, in order; without them the platform is `unprobeable`. */
  probe?: {
    commands: readonly (readonly string[])[];
    stdoutCapBytes: number;
    failure: (
      output: ProbeOutput
    ) => "probe-error" | "unsupported-version" | "config-error" | null;
    /** The way out of `unsupported-version`. */
    upgrade: string;
  };
  /** Classes that advance to the next mode. */
  modeCascadeOn: readonly FailureClass[];
  /** True when argv sets `--session-id <sessionPreset>` on a fresh launch. */
  presetsSession?: true;
  /** The CLI writes nothing until exit (single JSON envelope), so silence is not idleness; only the deadline applies. */
  silentUntilExit?: true;
  /** A launch stopped before its exit proves no session, not even the one it resumed, so no wrap-up can continue it. */
  stopHidesSession?: true;
  /** Checks and reserves what the launch needs before `deadline` (epoch ms). */
  prepare?: (req: LaunchRequest, deadline: number) => Promise<Prelaunch>;
  /** Resolves the effective request from the CLI's native config before launch, and adds what it ran to `steps`. */
  resolveLaunch?: (
    binary: string,
    req: DelegateRequest,
    env: Readonly<Record<string, string | undefined>>,
    steps?: LifecycleStep[]
  ) => Promise<
    | { kind: "launch"; request: DelegateRequest }
    | Extract<Prelaunch, { kind: "fail" }>
  >;
}

/** One platform's spec: `sandbox` is required when the registry row sets `sandbox: true`, and absent otherwise. */
export type SpecOf<K extends PlatformId> = PlatformSpec & {
  id: K;
} & (K extends SandboxPlatformId
    ? { sandbox: SandboxSpec }
    : { sandbox?: never });

export interface Clock {
  now: () => number;
  every: (ms: number, fn: () => void) => () => void;
  /** One-shot timer; the returned stop cancels it before it fires. */
  after: (ms: number, fn: () => void) => () => void;
  /** Monotonic milliseconds, for a wait that must end although `now` stands still. */
  elapsed: () => number;
}

export interface ProcessPort {
  /** Launches detached (own process group on POSIX), streaming stdout to `logPath` up to `capBytes`; `onActivity` fires per stdout or stderr chunk. */
  start: (
    launch: Launch,
    io: {
      logPath: string;
      capBytes: number;
      onActivity?: () => void;
      onLine?: (line: string, fragment?: boolean) => void;
    }
  ) => { pid: number; done: Promise<ProcessResult> };
  signal: (pid: number, signal: "SIGTERM" | "SIGKILL") => void;
  /** Settle only the invocation's POSIX group; false means exit is unconfirmed, not permission to remove its directory. */
  settleGroup: (pid: number, budgetMs: number) => Promise<boolean>;
}

export interface RunnerFs {
  readText: (file: string) => string;
  writeText: (file: string, text: string) => void;
  /** Resolved real path, or null when missing. */
  realpath: (file: string) => string | null;
  /** Directory entry names, none for a missing directory; throws when it cannot be read. */
  readdir: (directory: string) => readonly string[];
}
