// Handler contract shared by `cli.ts` and every action module: a type-only leaf, so handlers depend on
// the contract and not on the dispatch hub that imports them.
import type { Phases } from "../lib/config-types.ts";
import type { ConfigFile } from "../lib/config.ts";
import type { PlatformId } from "../lib/platform-registry.ts";
import type { Manifest } from "../lib/session.ts";
import type { LaunchRole } from "../lib/usage/dispatch-role.ts";
import type { HostUsageFs } from "../lib/usage/rows.ts";
import type { ProbeDeps } from "../platforms/probe.ts";
import type { DelegateRequest, ModeId, RunResult } from "../platforms/types.ts";
import type { DiagnosticEvent } from "./domain/diagnostic-events.ts";
import type { RecoverySelection } from "./domain/types.ts";
import type { GitDeps } from "./git.ts";
import type { writeResult } from "./output.ts";
import type { Fold } from "./records.ts";

export interface NativeFailure {
  attempt: string;
  reason: string;
  reasonHash: string;
}

export interface HandlerResult {
  ok: boolean;
  summary: string;
  value: unknown;
  exit: number;
  reason?: string;
  step?: string;
  postFold?: Fold;
  recoverySelection?: RecoverySelection;
}

/** What a diagnostics capture of the call wants to hear. */
export interface CallObserver {
  event: (event: DiagnosticEvent) => void;
  launch: (role: LaunchRole, file: string) => void;
  recovery: (
    ref: unknown,
    actual: Omit<RecoverySelection, "targetHash"> & {
      target: { base: string; head: string };
    },
    subject: string
  ) =>
    | ((replies: readonly { slot: string; state: string }[]) => void)
    | undefined;
}

/** One toolkit call: what it runs on, its arguments, and the ports of its process. */
export interface HandlerContext {
  session: string;
  manifest: Manifest;
  /** The platform that runs the session; null when no call has recorded a known one. */
  host: PlatformId | null;
  /** The config file, read once per call. */
  config: ConfigFile;
  args: string[];
  values: Record<string, string | boolean | (string | boolean)[] | undefined>;
  deps: CliDeps;
  /** The review policies of the validated config; an absent config or an omitted phase leaves its gates required. */
  phases: Phases;
  /** Present only while diagnostics capture the call. */
  observer?: CallObserver;
}

/** Session state and ports without argv, for readers that parse no flag. */
export type SessionScope = Pick<
  HandlerContext,
  "session" | "manifest" | "config" | "deps" | "phases"
>;

export type Handler = (context: HandlerContext) => Promise<HandlerResult>;

/** One CLI launch: the runner's request, and the slot that it serves in the call of `directory`. */
export interface SlotRequest extends DelegateRequest {
  directory: string;
  slot: string;
  /** Logical slot a reserve substitutes for; set only on reserve attempts. */
  targetSlot?: string;
}

/** The ports of the process that runs a call. */
export interface CliDeps {
  probe?: ProbeDeps;
  readStdin?: () => string;
  hostUsageFs?: HostUsageFs;
  delegate: (
    platform: PlatformId,
    request: SlotRequest,
    mode: ModeId
  ) => Promise<RunResult>;
  modes: (platform: PlatformId) => readonly ModeId[];
  liveness: Readonly<Record<string, boolean>>;
  sandboxSupported: Readonly<Record<string, boolean>>;
  run: (
    argv: string[],
    options: Parameters<GitDeps["run"]>[1] & {
      /** Node's spawn option of this name: `cmd.exe` parses the command line itself. */
      windowsVerbatimArguments?: true;
    }
  ) => ReturnType<GitDeps["run"]>;
  hook?: (point: string) => Promise<void> | void;
  stdout: (line: string) => void;
  env: NodeJS.ProcessEnv;
  clock: () => number;
  /** A repeating timer that returns its stop; defaults to an unreferenced interval. */
  every?: (run: () => void, ms: number) => () => void;
  sleep: (ms: number) => Promise<void>;
  pid: number;
  host: string;
  isAlive: (pid: number) => boolean;
  skillRoot: string;
  /** OS that brief renders and Windows-only retries target; defaults to the running OS (`hostOsOf` in `lib/platform.ts`). */
  hostOs?: NodeJS.Platform;
  /** The caller's working directory; defaults to `process.cwd()`. */
  cwd?: () => string;
  writeResult?: typeof writeResult;
}
