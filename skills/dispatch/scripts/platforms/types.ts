// Platform contracts (spec §6.1–§6.3). Specs are declarative data, pure `argv`/`parse` and the `prepare`/`resolveLaunch`
// launch hooks; the runner owns process I/O through `ProcessPort` (core `SpawnPort` cannot stream, cap, or kill a tree).

import type { FailureClass } from "../lib/failure-class.ts";
import type { JsonValue } from "../lib/json.ts";
import type {
  PlatformId,
  SandboxPlatformId,
} from "../lib/platform-registry.ts";
import type { OsEnv } from "../lib/platform.ts";
import type { SessionRead } from "../lib/usage/delegate.ts";
import type {
  CoverageReason,
  DelegateResponse,
  DiagnosticUsage,
  HostUsageFs,
  ReadBudget,
} from "../lib/usage/rows.ts";

export type { OsEnv } from "../lib/platform.ts";

export const MODE_IDS = ["cli", "desktop", "vscode"] as const;

export type ModeId = (typeof MODE_IDS)[number];

/** Stall resumes one delegate run may spend; saved fan-out state past it is stale. */
export const MAX_RESUMES = 3;

/** The stdout cap of a platform without its own `outputCapBytes`. */
export const DEFAULT_OUTPUT_CAP_BYTES = 10 * 1024 * 1024;

interface ModeSpec {
  id: ModeId;
  candidates: (env: OsEnv) => readonly string[];
}

export type UsageBaseline = "cumulative" | "none";

/** The marks a launch and its invocation row carry: `nudge` on every launch with a resume id (idle stop, empty answer, capacity failure or missing report), `wrapUp` on the wrap-up resume launch. */
export const LAUNCH_MARKS = ["nudge", "wrapUp"] as const;

type LaunchMark = (typeof LAUNCH_MARKS)[number];

export type LaunchMarks = { [Mark in LaunchMark]?: true };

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
  priorUsage?: DiagnosticUsage;
  usageWindowEndMs?: number;
  usageBaseline?: UsageBaseline;
  /** Set only by the diagnostics observer; a spec with `ownedTreeLabel` or `resolveLaunch` then records bounded lifecycle steps. */
  collectLifecycle?: boolean;
  promptPath: string;
  model: string | null;
  effort: string | null;
  sandbox: boolean;
  schemaPath: string | null;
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
  /** Logical slot this reserve attempt substitutes for; set only on reserve attempts. */
  targetSlot?: string;
  timeoutMs: number;
  outputCapBytes: number;
  attachments: readonly string[];
  /** Slot log (stdout stream); the spill brief is written beside it. */
  logPath: string;
  /** Spill target when the prompt cannot ride on argv. */
  briefPath: string;
  /** Per-slot spill file a fresh initial launch writes instead of `briefPath`, so Turn 1 stays identical across rounds. */
  stableBriefPath?: string;
  /** OpenCode endpoint base URL (e.g. `http://127.0.0.1:1234/v1`); null for a remote or default model provider. */
  endpoint?: string | null;
  configSelectors?: Readonly<Record<string, string>>;
}

/** What `argv` receives: the request plus the runner-prepared prompt and resolved binary. */
export type LaunchRequest = DelegateRequest & {
  binary: string;
  /** Prompt text for argv: the guarded prompt, or a pointer to the spilled brief. */
  prompt: string;
  briefFile: string | null;
  schemaText: string | null;
  osEnv: OsEnv;
  /** Pre-assigned session id for a fresh launch; only emitted when the spec presets sessions. */
  sessionPreset?: string | null;
};

export interface Launch {
  argv: readonly string[];
  stdin: string | null;
  env: Readonly<Record<string, string>>;
  cwd: string;
  promptFile?: string;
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
  /** OpenCode-owned teardown failure; callers must retain the path and report the unconfirmed exit. */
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

/** One measured OpenCode lifecycle step: enums and bounded integers only, never raw output or configuration. */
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
  coverage?: CoverageReason[];
  usageBaseline?: UsageBaseline;
  usageWindowEndMs?: number;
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

export interface PreparePorts {
  /** GET `<endpoint>/models`: model ids, or null when the server is offline. */
  fetchModels: (endpoint: string) => Promise<readonly string[] | null>;
  /** Acquires the local GPU concurrency lock; resolves to its release. */
  acquireGpuLock: () => Promise<() => void | Promise<void>>;
}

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

/** What a usage parser receives; DB-backed platforms count only rows created inside the launch window. */
export interface PlatformUsageContext {
  mode: ModeId;
  osEnv: OsEnv;
  env: Readonly<Record<string, string | undefined>>;
  /** Epoch ms immediately before the launch and after its teardown. */
  launchStartMs?: number;
  launchEndMs?: number;
  cwd?: string;
  resumed?: boolean;
  sessionId?: string | undefined;
  collectResponses?: true;
  transcripts?: { fs: HostUsageFs; budget: ReadBudget };
}

export interface PlatformSpec {
  id: PlatformId;
  modes: readonly ModeSpec[];
  argv: (req: LaunchRequest, mode: ModeId) => Launch;
  parse: (out: ProcessResult, req: LaunchRequest) => RunOutcome;
  /** Process-tree ownership requires bounded settlement and optional lifecycle evidence. */
  ownedTreeLabel?: string;
  stepEvent?: (line: string) => "step-start" | "step-end" | null;
  usage?: (
    raw: string,
    context?: PlatformUsageContext
  ) => DiagnosticUsage | undefined;
  sessionUsage?: (
    raw: string,
    context: PlatformUsageContext
  ) => SessionRead | undefined;
  /** An attempt can identify a session even when stdout has no session ID. */
  sessionUsageFromAttempt?: true;
  resumeUsage?: "per-launch" | "cumulative" | undefined;
  /** A stdout record kind that reports only the current launch inside a cumulative session. */
  perLaunchUsageProvenance?: string;
  /** A completed event that proves a zero-token response was observed. */
  zeroUsageProvenance?: string;
  invocationAttribution?: {
    normalize?: (
      model: string | null,
      effort: string | null
    ) => { model: string | null; effort: string | null };
    measured: "prefer-measured" | "measured-only";
    /** A report kind that establishes model attribution even when per-model baselines are missing. */
    retainWithoutBaselineProvenance?: string;
  };
  /** Marks a launched invocation whose platform has no machine-readable usage output. */
  usageUnavailable?: CoverageReason;
  /** Platform-specific stdout cap; launches default to `DEFAULT_OUTPUT_CAP_BYTES`. */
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
  schema?: true;
  /** Classes that advance to the next mode (spec §6.4). */
  modeCascadeOn: readonly FailureClass[];
  /** True when argv sets `--session-id <sessionPreset>` on a fresh launch. */
  presetsSession?: true;
  /** Session id of a finished or killed attempt when its stdout or ids show the session exists; null otherwise. */
  attemptSession?: (stdout: string, ids: AttemptIds) => string | null;
  /** The CLI writes nothing until exit (single JSON envelope), so silence is not idleness; only the deadline applies. */
  silentUntilExit?: true;
  prepare?: (req: LaunchRequest, ports: PreparePorts) => Promise<Prelaunch>;
  /** Resolves the effective request from the CLI's native config before launch; a rejection carries a `launchErrorClass` code. */
  resolveLaunch?: (
    binary: string,
    req: DelegateRequest,
    env: Readonly<Record<string, string | undefined>>,
    steps?: LifecycleStep[]
  ) => Promise<DelegateRequest>;
}

/** One platform's spec: `sandbox` is required when the registry row sets `sandbox: true`, and absent otherwise. */
export type SpecOf<K extends PlatformId> = PlatformSpec & {
  id: K;
} & (K extends SandboxPlatformId
    ? { sandbox: SandboxSpec }
    : { sandbox?: never });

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
  settleGroup?: (pid: number, budgetMs: number) => Promise<boolean>;
}

export interface RunnerFs {
  readText: (file: string) => string;
  writeText: (file: string, text: string) => void;
  /** Resolved real path, or null when missing. */
  realpath: (file: string) => string | null;
  /** Directory entry names; throws when the directory cannot be read. */
  readdir: (directory: string) => readonly string[];
  /** Regular-file size, or null when absent or not a file. */
  size: (file: string) => number | null;
  /** First `maxBytes` bytes decoded as UTF-8. */
  readPrefix: (file: string, maxBytes: number) => string;
}
