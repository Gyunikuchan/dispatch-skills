import type { PlatformId } from "../lib/platform-registry.ts";
// Handler contract shared by `cli.ts` and every action module: a type-only leaf, so handlers depend on
// the contract and not on the dispatch hub that imports them.
import type { Orchestrator } from "../lib/platform.ts";
import type { Manifest } from "../lib/session.ts";
import type { LaunchRole } from "../lib/usage/dispatch-role.ts";
import type { HostUsageFs } from "../lib/usage/rows.ts";
import type { ProbeDeps } from "../platforms/probe.ts";
import type { DelegateRequest, ModeId, RunResult } from "../platforms/types.ts";
import type { PhasePolicy } from "../policy/roster.ts";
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

/** The review policies of the validated config; an absent config or an omitted phase leaves its gates required. */
export type Phases = Readonly<{
  "plan-review"?: PhasePolicy;
  "code-review"?: PhasePolicy;
}>;

export interface HandlerContext {
  session: string;
  manifest: Manifest;
  args: string[];
  nativeFailures?: readonly NativeFailure[];
  /** The `--lane-failed` entries, in the shape of a native failure: `attempt` holds `<lane-id>@<attempt>`. */
  laneFailures?: readonly NativeFailure[];
  values: Record<string, string | boolean | (string | boolean)[] | undefined>;
  deps: CliDeps;
  phases: Phases;
}

/** Session state and ports without argv, for readers that parse no flag; `values` stays optional for the flags they may still honour. */
export type SessionScope = Pick<
  HandlerContext,
  "session" | "manifest" | "deps" | "phases"
> &
  Partial<Pick<HandlerContext, "values">>;

export type Handler = (context: HandlerContext) => Promise<HandlerResult>;

export interface CliDeps {
  probe?: ProbeDeps;
  readStdin?: () => string;
  hostUsageFs?: HostUsageFs;
  diagnostics?: (event: DiagnosticEvent) => void;
  launch?: (role: LaunchRole, file: string) => void;
  recovery?: (
    ref: unknown,
    actual: Omit<RecoverySelection, "targetHash"> & {
      target: { base: string; head: string };
    },
    subject: string
  ) =>
    | ((replies: readonly { slot: string; state: string }[]) => void)
    | undefined;
  delegate: (
    platform: PlatformId,
    request: DelegateRequest,
    mode: ModeId
  ) => Promise<RunResult>;
  modes: (platform: PlatformId) => readonly ModeId[];
  orchestrator: Orchestrator | null;
  liveness: Readonly<Record<string, boolean>>;
  sandboxSupported?: Readonly<Record<string, boolean>>;
  run: GitDeps["run"];
  hook?: (point: string) => Promise<void> | void;
  stdout: (line: string) => void;
  env: NodeJS.ProcessEnv;
  clock: () => number;
  sleep: (ms: number) => Promise<void>;
  pid: number;
  host: string;
  isAlive: (pid: number) => boolean;
  skillRoot: string;
  /** Where the config file is read for the review gates; defaults to `skillRoot`. */
  configRoot?: string;
  /** OS that brief renders and Windows-only retries target; defaults to the running OS (`hostOsOf` in `lib/platform.ts`). */
  hostOs?: NodeJS.Platform;
  /** The caller's working directory; defaults to `process.cwd()`. */
  cwd?: () => string;
  handler?: Handler;
  writeResult?: typeof writeResult;
}
