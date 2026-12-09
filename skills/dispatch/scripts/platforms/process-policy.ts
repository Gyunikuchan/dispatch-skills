import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";

import { nodeErrorCode } from "../lib/fs-ext.ts";
import { configEnv, PLATFORMS } from "../lib/platform-registry.ts";
import type { OsEnv } from "../lib/platform.ts";
import type { Launch, ProcessPort, ProcessResult } from "./types.ts";

// cmd.exe's own command-line ceiling (8191 chars) sits far below CreateProcess's 32767.
const BATCH_LAUNCHER_ARG_BYTE_LIMIT = 8000;

// SECTION: Credential stripping

/** Non-secret variables delegates may inherit; every credential is stripped by omission. */
const SAFE_ENV_WHITELIST: ReadonlySet<string> = new Set([
  "PATH",
  "Path",
  "PATHEXT",
  "SYSTEMROOT",
  "SystemRoot",
  "WINDIR",
  "windir",
  "TEMP",
  "TMP",
  "TMPDIR",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "ProgramData",
  "PROGRAMFILES",
  "ProgramFiles",
  "PROGRAMFILES(X86)",
  "ProgramFiles(x86)",
  "COMMONPROGRAMFILES",
  "CommonProgramFiles",
  "ALLUSERSPROFILE",
  "SYSTEMDRIVE",
  "SystemDrive",
  "NODE_ENV",
  "TERM",
  "LANG",
  "LC_ALL",
  "SHELL",
  "COMSPEC",
  "ComSpec",
  "GIT_EXEC_PATH",

  // Reachability and identity: endpoints and paths, never tokens.
  "HTTP_PROXY",
  "http_proxy",
  "HTTPS_PROXY",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
  "NO_PROXY",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "USER",
  "USERNAME",
  "LOGNAME",
  "TZ",

  // Each platform's config home, so a delegate uses the host's configuration.
  ...PLATFORMS.flatMap(configEnv),
]);

// NOTE: redundant with the whitelist by construction; catches a credential-shaped name added to it by mistake.
const SENSITIVE_ENV_KEY =
  /(?<rg1>KEY|SECRET|TOKEN|PASSWORD|AUTH|CREDENTIAL|PRIVATE)/iu;

export interface EnvVars {
  [name: string]: string;
}

export const sanitizeEnv = (
  env: Readonly<Record<string, string | undefined>>
) => {
  const clean: EnvVars = {};

  for (const [key, value] of Object.entries(env)) {
    if (
      value !== undefined &&
      SAFE_ENV_WHITELIST.has(key) &&
      !SENSITIVE_ENV_KEY.test(key)
    ) {
      clean[key] = value;
    }
  }

  return clean;
};

/** The host's cmd.exe from ComSpec (Windows keeps the key as `ComSpec`; lookup is case-insensitive), else `cmd.exe`. */
export const resolveComSpec = (
  env: Readonly<Record<string, string | undefined>>
) => {
  for (const [key, value] of Object.entries(env)) {
    if (
      key.toUpperCase() === "COMSPEC" &&
      value !== undefined &&
      value !== ""
    ) {
      return value;
    }
  }

  return "cmd.exe";
};

// SECTION: Argv spill

export const isBatchLauncher = (os: string, binary: string) =>
  os === "win32" && /\.(?:bat|cmd)$/iu.test(binary);

/** Whether the prompt must spill: over the argv ceiling, unsafe for a Windows command shim, or too large for a batch launcher. */
export const mustSpill = (
  prompt: string,
  env: OsEnv,
  binary: string,
  reservedBytes = 0
) => {
  const size = Buffer.byteLength(prompt, "utf-8");
  const windowsShim = env.os === "win32" && /[\r\n%]/u.test(prompt);

  const batch =
    isBatchLauncher(env.os, binary) &&
    size > Math.max(0, BATCH_LAUNCHER_ARG_BYTE_LIMIT - reservedBytes);

  return size > env.argvLimit || windowsShim || batch;
};

// SECTION: Tree kill

/** The bound on each tree-kill step: SIGTERM to SIGKILL, and taskkill or group settlement after a kill. */
export const KILL_ESCALATION_MS = 1000;

/** The Windows tree-kill launch; POSIX signals the negative pid (process group) instead. */
export const killArgv = (pid: number) => [
  "taskkill",
  "/pid",
  String(pid),
  "/T",
  "/F",
];

/**
 * Spawns a child whose tree `signalGroup` and `killChildTree` can end: its own POSIX process group (`detached`), hidden on Windows, no shell,
 * and a `.bat`/`.cmd` launcher routed through the host's ComSpec with every argument escaped. Stdout and stderr are pipes.
 */
export const spawnTree = (
  command: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; stdin: "ignore" | "pipe" }
) => {
  const batch = isBatchLauncher(process.platform, command)
    ? batchInvocation(command, args, resolveComSpec(process.env))
    : undefined;

  const child = spawn(batch?.command ?? command, batch?.args ?? args, {
    cwd: options.cwd,
    env: options.env,
    detached: process.platform !== "win32",
    stdio: [options.stdin, "pipe", "pipe"],
    windowsHide: true,
    shell: false,
    windowsVerbatimArguments: batch !== undefined,
  });

  const { stdout, stderr } = child;

  if (stdout === null || stderr === null) {
    throw new Error("spawnTree: a piped stream is missing");
  }

  // Re-states the piped streams so callers get them typed non-null.
  return Object.assign(child, { stdout, stderr });
};

/** Signals the POSIX process group `pid` leads; true when sent or when the group has already exited (ESRCH). */
export const signalGroup = (
  pid: number,
  signal: NodeJS.Signals | 0
): boolean => {
  try {
    process.kill(-pid, signal);

    return true;
  } catch (error) {
    return nodeErrorCode(error) === "ESRCH";
  }
};

/**
 * Kills the tree of a child this module spawned, without a process port: taskkill on Windows, SIGKILL to the POSIX
 * group, the child alone when either cannot start. Returns the Windows killer so the caller can bound it.
 */
export const killChildTree = (
  child: ChildProcess,
  env?: EnvVars
): ChildProcess | null => {
  const { pid } = child;

  if (pid === undefined || pid <= 0) {
    return null;
  }

  if (process.platform === "win32") {
    const [command = "taskkill", ...args] = killArgv(pid);

    const killer = spawn(command, args, {
      ...(env !== undefined && { env }),
      stdio: "ignore",
      windowsHide: true,
    });

    killer.once("error", () => {
      child.kill("SIGKILL");
    });

    return killer;
  }

  if (!signalGroup(pid, "SIGKILL")) {
    child.kill("SIGKILL");
  }

  return null;
};

/** The taskkill log beside the killed launch's own log. */
export const killLogPath = (logPath: string) => `${logPath}.kill`;

/**
 * Starts the tree kill of a port-launched process: the taskkill launch on Windows (its result, logged at
 * `killLogPath`), else `posixSignal` to the POSIX group. A taskkill launch that cannot start throws.
 */
export const startTreeKill = (
  port: Pick<ProcessPort, "start" | "signal">,
  os: string,
  pid: number,
  launch: Pick<Launch, "env" | "cwd">,
  logPath: string,
  posixSignal: "SIGTERM" | "SIGKILL"
): Promise<ProcessResult> | null => {
  if (os === "win32") {
    return port.start(
      { argv: killArgv(pid), stdin: null, env: launch.env, cwd: launch.cwd },
      { logPath: killLogPath(logPath), capBytes: 4096 }
    ).done;
  }

  port.signal(-pid, posixSignal);

  return null;
};

/** Waits for an owned process effect without allowing teardown to hold a caller indefinitely. */
export const waitWithin = async <T>(promise: Promise<T>, ms: number) =>
  // oxlint-disable-next-line promise/avoid-new -- deferred wraps setTimeout with clearTimeout teardown; timers/promises delay cannot cancel the timer.
  await new Promise<T | null>((resolve, reject) => {
    const timer = setTimeout(
      () => {
        resolve(null);
      },
      Math.max(0, ms)
    );

    // oxlint-disable-next-line promise/catch-or-return, promise/prefer-catch -- two-arg then settles one deferred; a catch chain would split the resolve/reject teardown paths.
    promise.then(
      // oxlint-disable-next-line promise/always-return -- callbacks settle the outer deferred via resolve/reject; a return value would fork an unobserved promise.
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- reason forwarded verbatim from the wrapped promise; wrapping would change caller-observed identity.
        reject(error);
      }
    );
  });

// SECTION: Windows batch launchers

const CMD_META_CHARS = /(?<rg1>[()\]!^"`<>&|;, *?])/gu;

const escapeCmdArgument = (argument: string) => {
  const quoted = `"${argument
    .replaceAll(/(?<rg1>\\*)"/gu, String.raw`$1$1\"`)
    .replace(/(?<rg1>\\*)$/u, "$1$1")}"`.replaceAll(CMD_META_CHARS, "^$1");

  // A .bat re-parses its own arguments, so escapes must survive twice (qntm.org/cmd).
  return quoted.replaceAll(CMD_META_CHARS, "^$1");
};

/**
 * Batch launchers (.cmd/.bat) cannot run without cmd.exe, and `shell: true` concatenates argv unescaped (injection);
 * route through cmd.exe with every argument escaped and verbatim arguments.
 */
export const batchInvocation = (
  binary: string,
  args: readonly string[],
  comSpec = "cmd.exe"
) => {
  if (args.some((arg) => /[\r\n]/u.test(arg))) {
    throw new Error(
      "batch launcher argument contains a newline; spill it to a brief file"
    );
  }

  // NOTE: cmd.exe expands %VAR% before caret escapes apply, so no escape makes % literal.
  if (binary.includes("%")) {
    throw new Error("batch launcher path contains %; cmd.exe would expand it");
  }

  if (args.some((arg) => arg.includes("%"))) {
    throw new Error(
      "batch launcher argument contains %; spill it to a brief file"
    );
  }

  const line = [
    binary.replaceAll(CMD_META_CHARS, "^$1"),
    ...args.map(escapeCmdArgument),
  ].join(" ");

  return { command: comSpec, args: ["/d", "/s", "/c", `"${line}"`] };
};
