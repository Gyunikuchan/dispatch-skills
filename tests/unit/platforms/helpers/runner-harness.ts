import assert from "node:assert/strict";

import type { OsEnv } from "../../../../skills/dispatch/scripts/lib/platform.ts";
import { readDelegateSession } from "../../../../skills/dispatch/scripts/lib/usage/delegate.ts";
import type { HostUsageFs } from "../../../../skills/dispatch/scripts/lib/usage/store.ts";
import { claude } from "../../../../skills/dispatch/scripts/platforms/claude.ts";
import { reportedSession } from "../../../../skills/dispatch/scripts/platforms/response.ts";
import { IDLE_TIMEOUT_MS } from "../../../../skills/dispatch/scripts/platforms/runner.ts";
import type { RunnerPorts } from "../../../../skills/dispatch/scripts/platforms/runner.ts";
import type {
  DelegateRequest,
  Launch,
  PlatformSpec,
  Prepare,
  ProcessResult,
  StdoutReport,
  StdoutUsage,
} from "../../../../skills/dispatch/scripts/platforms/types.ts";
import { missingDb, usageFs } from "../../../helpers/usage-fs.ts";

const defaultFiles = () => ({
  "/r/p.md": "Review it",
});

/** The shared usage fake over `files` read live (a test may grow a file mid-run), every file at mtime 0, plus port overrides. */
export const memUsageFs = (
  files: Record<string, string | Buffer> = {},
  extra: Partial<HostUsageFs> = {}
): HostUsageFs => {
  const now = () =>
    usageFs(
      files,
      Object.fromEntries(Object.keys(files).map((name) => [name, 0]))
    );

  return {
    list: (dir) => now().list(dir),
    stat: (file) => now().stat(file),
    read: (file, maxBytes) => now().read(file, maxBytes),
    decompress: null,
    readDb: missingDb,
    ...extra,
  };
};

export const storeOf =
  (fs: HostUsageFs): RunnerPorts["readSession"] =>
  (query) =>
    readDelegateSession({ ...query, fs });

const noop = () => {
  // These ports have no timer, signal or lease to act on.
};

export const withReport = (
  spec: PlatformSpec,
  {
    usage,
    session,
    answer,
    fault,
  }: {
    usage?: (stdout: string) => StdoutUsage | undefined;
    session?: (stdout: string) => string | null;
    answer?: (stdout: string) => string;
    fault?: StdoutReport["fault"];
  }
): PlatformSpec => ({
  ...spec,
  report: (stdout) => ({
    ...spec.report(stdout),
    ...(answer && { answer: answer(stdout) }),
    ...(fault && { fault }),
    ...(session && { session: () => session(stdout) }),
    ...(usage && { usage: usage(stdout) }),
  }),
});

const nothingToPrepare: Prepare = async () =>
  await Promise.resolve({ kind: "launch", env: {}, release: noop });

/** `spec` with the CLI's own settings already read, so a test drives only `prepare` and the launches. */
export const withSettings = (
  spec: PlatformSpec,
  prepare = nothingToPrepare
): PlatformSpec => ({
  ...spec,
  resolveLaunch: async (_binary, request) =>
    await Promise.resolve({ kind: "launch", request, prepare }),
});

export const posix: OsEnv = {
  os: "linux",
  bubblewrap: true,
  argvLimit: 100_000,
  home: "/h",
  path: [],
  pathExt: [],
};

/** The runner's session read for the session that `stdout` names; undefined when it names none. */
export const sessionReadOf = (
  spec: PlatformSpec,
  stdout: string,
  over: {
    fs: HostUsageFs;
    startMs: number;
    endMs: number;
    env?: Record<string, string>;
    sessionId?: string;
  }
) => {
  const sessionId =
    over.sessionId ??
    reportedSession(spec.report(stdout), { stderrTail: "", resume: null });

  return sessionId === null
    ? undefined
    : storeOf(over.fs)({
        platform: spec.id,
        sessionId,
        startMs: over.startMs,
        endMs: over.endMs,
        home: "/home",
        env: (name) => over.env?.[name],
        cwd: "/repo",
        resumed: false,
        ...(spec.storeDir && {
          storeDir: spec.storeDir({ ...posix, home: "/home" }, "cli"),
        }),
      });
};

export const windows: OsEnv = {
  ...posix,
  os: "win32",
  bubblewrap: false,
  argvLimit: 24_000,
};

export const req: DelegateRequest = {
  promptPath: "/r/p.md",
  model: null,
  effort: null,
  sandbox: false,
  resume: null,
  cwd: "/repo",
  timeoutMs: 5000,
  logPath: "/r/log",
  briefPath: "/r/brief.md",
};

export const ok = (over: Partial<ProcessResult> = {}) => ({
  exit: 0,
  stdout: '{"result":"R"}',
  stderrTail: "",
  durationMs: 1,
  truncated: false,
  ...over,
});

export const memFs = (
  files: Record<string, string>,
  links: Record<string, string> = {}
) => {
  const map = new Map(Object.entries(files));

  return {
    files: map,
    readText: (f: string) => map.get(f) ?? "",
    writeText: (f: string, t: string) => {
      map.set(f, t);
    },
    realpath: (f: string) => links[f] ?? (map.has(f) ? f : null),
    readdir: (_dir: string): string[] => [],
  };
};

/** Each read is one millisecond later, so a bounded wait ends without real time. */
const tickingElapsed = () => {
  let ticks = 0;

  return () => {
    ticks += 1;

    return ticks;
  };
};

const manualClock = () => {
  let now = 0;

  const timers: { at: number; ms: number; fn: () => void; live: boolean }[] =
    [];

  return {
    now: () => now,
    elapsed: tickingElapsed(),
    every: (ms: number, fn: () => void) => {
      const t = { at: now + ms, ms, fn, live: true };
      timers.push(t);

      return () => {
        t.live = false;
      };
    },
    after: (ms: number, fn: () => void) => {
      const t = { at: now + ms, ms, fn, live: true };
      t.fn = () => {
        t.live = false;
        fn();
      };

      timers.push(t);

      return () => {
        t.live = false;
      };
    },
    advance(ms: number) {
      now += ms;

      // SAFETY: snapshot because t.fn() may mutate timers while iterating.
      // eslint-disable-next-line unicorn/no-useless-spread
      for (const t of [...timers]) {
        while (t.live && t.at <= now) {
          t.at += t.ms;
          t.fn();
        }
      }
    },
  };
};

export const harness = (
  osEnv: OsEnv,
  files: Record<string, string> = defaultFiles()
) => {
  const launches: Launch[] = [];
  const signals: string[] = [];
  const clock = manualClock();
  let finish: ((r: ProcessResult) => void) | undefined;
  let activity: (() => void) | undefined;
  let line: ((value: string, fragment?: boolean) => void) | undefined;
  let cap: (() => void) | undefined;
  const fs = memFs(files);

  const ports: RunnerPorts = {
    process: {
      start: (launch, io) => {
        launches.push(launch);

        if (io.onActivity) {
          activity = io.onActivity;
        }

        if (io.onCap && launch.argv[0] !== "taskkill") {
          cap = io.onCap;
        }

        if (io.onLine) {
          line = io.onLine;
        }

        if (launch.argv[0] === "taskkill") {
          return { pid: 99, done: Promise.resolve(ok()), release: noop };
        }

        return {
          pid: 50,
          // eslint-disable-next-line typescript/avoid-new -- intentional test pattern.
          done: new Promise<ProcessResult>((resolve) => {
            finish = resolve;
          }),
          release: noop,
        };
      },
      settleGroup: async () => await Promise.resolve(true),
      signal: (pid, sig) => {
        signals.push(`${pid}:${sig}`);
      },
    },
    clock,
    fs,
    readSession: storeOf(memUsageFs({})),
    osEnv,
    binary: "claude",
    nonce: () => "N0NCE",
    env: {
      PATH: "/bin",
      HOME: "/h",
      ANTHROPIC_API_KEY: "sk-1",
      GITHUB_TOKEN: "ghp",
      AWS_SECRET_ACCESS_KEY: "x",
      HTTPS_PROXY: "http://p",
    },
  };

  return {
    ports,
    launches,
    signals,
    clock,
    fs,
    finish: (r: ProcessResult) => {
      finish?.(r);
    },
    activity: () => {
      activity?.();
    },
    cap: () => {
      cap?.();
    },
    line: (value: string, fragment?: boolean) => {
      activity?.();
      line?.(value, fragment);
    },
  };
};

/** Ports whose launches end at once with `results` in order, then with an empty failure. */
export const immediatePorts = (
  osEnv: OsEnv,
  ...results: ProcessResult[]
): RunnerPorts & { launches: Launch[] } => {
  const launches: Launch[] = [];
  const pending = [...results];

  return {
    launches,
    process: {
      start: (launch) => {
        launches.push(launch);

        return {
          pid: 7,
          done: Promise.resolve(pending.shift() ?? ok({ exit: 1, stdout: "" })),
          release: noop,
        };
      },
      signal: noop,
      settleGroup: async () => await Promise.resolve(true),
    },
    clock: {
      now: () => 0,
      elapsed: tickingElapsed(),
      every: () => noop,
      after: () => noop,
    },
    fs: memFs(defaultFiles()),
    env: {},
    osEnv,
    binary: "bin",
    nonce: () => "n",
    readSession: () => ({ complete: false }),
  };
};

export const flush = async () => {
  // eslint-disable-next-line typescript/avoid-new -- intentional test pattern.
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
};

/** A run with time for four idle stops, too short for a wrap-up stop. */
export const idleReq: DelegateRequest = { ...req, timeoutMs: 9 * 60_000 };

/** Leaves the running launch silent until the runner stops it, and lets the run go on. */
export const idleStop = async (
  h: ReturnType<typeof harness>,
  stdout = "partial"
) => {
  const signals = h.signals.length;

  h.clock.advance(IDLE_TIMEOUT_MS);
  assert.equal(h.signals.length, signals + 1);
  h.finish(ok({ exit: null, stdout }));
  await flush();
  await flush();
};

const { silentUntilExit: _silent, ...nudgeBase } = claude;

/** Any other stdout is an empty answer. */
export const finalAnswer = (stdout: string) =>
  stdout.includes("FINAL") ? "FINAL" : "";

/** A CLI that rejects every requested effort. */
export const rejectsEffort: StdoutReport["fault"] = (_out, { effort }) =>
  effort === null ? null : { cls: "config", retryWithoutEffort: true };

/** `spec` with one argv shape for every platform, so a test reads the resumed session and the prompt by position. */
export const withNudgeArgv = (spec: PlatformSpec): PlatformSpec => ({
  ...spec,
  argv: (r) => [
    "bin",
    r.resume !== null && r.resume !== "" ? `resume:${r.resume}` : "fresh",
    r.prompt,
  ],
});

export const makeNudgeSpec = (sessionId: string | null) =>
  withReport(withNudgeArgv({ ...nudgeBase, id: "codex" }), {
    session: () => sessionId,
    answer: finalAnswer,
  });
