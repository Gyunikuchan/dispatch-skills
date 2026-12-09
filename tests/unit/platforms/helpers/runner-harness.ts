import type { HostUsageFs } from "../../../../skills/dispatch/scripts/lib/usage/rows.ts";
import { claude } from "../../../../skills/dispatch/scripts/platforms/claude.ts";
import type { RunnerPorts } from "../../../../skills/dispatch/scripts/platforms/runner.ts";
import type {
  DelegateRequest,
  Launch,
  OsEnv,
  ProcessResult,
} from "../../../../skills/dispatch/scripts/platforms/types.ts";
import { usageFs } from "../../../helpers/usage-fs.ts";

/** The runner test harness: fake process, manual clock, in-memory fs and usage ports. */
export const defaultFiles = () => ({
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
    ...extra,
  };
};

export const posix: OsEnv = {
  os: "linux",
  arch: "x64",
  wsl: false,
  bubblewrap: true,
  argvLimit: 100_000,
  home: "/h",
  path: [],
  pathExt: [],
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
  schemaPath: null,
  resume: null,
  cwd: "/repo",
  timeoutMs: 5000,
  outputCapBytes: 100,
  attachments: [],
  logPath: "/r/log",
  briefPath: "/r/brief.md",
};

export const ok = (over: Partial<ProcessResult> = {}) => ({
  exit: 0,
  signal: null,
  stdout: '{"result":"R"}',
  stdoutPath: "/r/log",
  stderrTail: "",
  durationMs: 1,
  timedOut: false,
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
    // eslint-disable-next-line typescript/no-unsafe-argument -- fixture/mock boundary: values are validated by helpers before use.
    readText: (f: string) => map.get(f) ?? "",
    writeText: (f: string, t: string) => {
      // eslint-disable-next-line typescript/no-unsafe-argument -- fixture/mock boundary: values are validated by helpers before use.
      map.set(f, t);
    },
    // eslint-disable-next-line typescript/no-unsafe-return, typescript/no-unsafe-member-access, typescript/no-unsafe-argument -- fixture/mock boundary: values are validated by helpers before use.
    realpath: (f: string) => links[f] ?? (map.has(f) ? f : null),
    readdir: (_dir: string): string[] => [],
    // eslint-disable-next-line typescript/no-unsafe-argument -- fixture/mock boundary: values are validated by helpers before use.
    size: (f: string) =>
      map.has(f) ? Buffer.byteLength(map.get(f) ?? "") : null,
    readPrefix: (f: string, n: number) =>
      // eslint-disable-next-line typescript/no-unsafe-argument -- fixture/mock boundary: values are validated by helpers before use.
      Buffer.from(map.get(f) ?? "")
        // eslint-disable-next-line typescript/no-unsafe-argument -- fixture/mock boundary: values are validated by helpers before use.
        .subarray(0, n)
        .toString("utf-8"),
  };
};

/** Manual clock: timers fire only when the test advances time. */
export const manualClock = () => {
  let now = 0;

  const timers: { at: number; ms: number; fn: () => void; live: boolean }[] =
    [];

  return {
    now: () => now,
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
  const fs = memFs(files);

  const ports: RunnerPorts = {
    process: {
      start: (launch, io) => {
        launches.push(launch);

        if (io.onActivity) {
          activity = io.onActivity;
        }

        if (io.onLine) {
          line = io.onLine;
        }

        if (launch.argv[0] === "taskkill") {
          return { pid: 99, done: Promise.resolve(ok()) };
        }

        return {
          pid: 50,
          // eslint-disable-next-line typescript/avoid-new -- intentional test pattern.
          done: new Promise<ProcessResult>((resolve) => {
            finish = resolve;
          }),
        };
      },
      signal: (pid, sig) => {
        signals.push(`${pid}:${sig}`);
      },
    },
    clock,
    fs,
    usageFs: memUsageFs({}),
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
    line: (value: string, fragment?: boolean) => {
      activity?.();
      line?.(value, fragment);
    },
  };
};

export const flush = async () => {
  // eslint-disable-next-line typescript/avoid-new -- intentional test pattern.
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
};

const { silentUntilExit: _silent, ...nudgeBase } = claude;

export const makeNudgeSpec = (sessionId: string | null) => ({
  ...nudgeBase,
  id: "codex" as const,
  attemptSession: () => sessionId,
  parse: (out: ProcessResult) =>
    out.stdout.includes("FINAL")
      ? {
          status: "ok" as const,
          text: "FINAL",
          sessionId: "sess1",
        }
      : {
          status: "fail" as const,
          cls: "empty-output" as const,
          detail: "empty",
        },
  // eslint-disable-next-line typescript/no-explicit-any -- intentional partial mock widened to exercise runner edge cases.
  argv: (r: any) => ({
    // eslint-disable-next-line typescript/strict-boolean-expressions, typescript/no-unsafe-member-access -- test predicate intentionally checks fixture value truthiness.
    argv: ["bin", r.resume ? `resume:${r.resume}` : "fresh", r.prompt],
    stdin: null,
    env: {},
    // eslint-disable-next-line typescript/no-unsafe-assignment, typescript/no-unsafe-member-access -- fixture/mock boundary: values are validated by helpers before use.
    cwd: r.cwd,
  }),
});
