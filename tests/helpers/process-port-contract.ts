// One scenario table for `ProcessPort`: the unit fake and the real `nodeProcess` must give the same observations.
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import type {
  Launch,
  ProcessPort,
} from "../../skills/dispatch/scripts/platforms/types.ts";

export interface ProcessProgram {
  out?: { text: string; delayMs?: number }[];
  err?: string;
  exit?: number;
  hang?: true;
  /** The binary does not exist. */
  missing?: true;
}

interface ProcessObservation {
  exit: number | null;
  stdout: string;
  log: string;
  truncated: boolean;
  stderrTail: string;
  lines: string[];
  activity: boolean;
  /** A process that did not exit 0, whether by code or by signal. */
  failed: boolean;
  /** Files that the start added. */
  created: string[];
}

const OBSERVATION_FIELDS: readonly (keyof ProcessObservation)[] = [
  "exit",
  "stdout",
  "log",
  "truncated",
  "stderrTail",
  "lines",
  "activity",
  "failed",
  "created",
];

interface ProcessScenario {
  name: string;
  program: ProcessProgram;
  capBytes: number;
  /** Signals the process right after the start. */
  signal?: "SIGTERM";
  /** An empty argv must refuse before any process or log exists. */
  emptyArgv?: true;
  /** Starts without a log path. */
  noLog?: true;
  /** Only these observation fields are compared; the others differ by design (for example, the exit of a tree killed at the cap). */
  expect: Partial<ProcessObservation>;
}

const PROCESS_SCENARIOS: readonly ProcessScenario[] = [
  {
    name: "reports the exit code, stdout, log, stderr tail and one line per newline",
    program: { out: [{ text: "hello\n" }], err: "boom", exit: 3 },
    capBytes: 1000,
    expect: {
      exit: 3,
      stdout: "hello\n",
      log: "hello\n",
      truncated: false,
      stderrTail: "boom",
      lines: ["hello"],
      activity: true,
      failed: true,
    },
  },
  {
    name: "splits CRLF lines across chunks and keeps the unterminated tail",
    program: {
      out: [{ text: "one\r" }, { text: "\ntwo\nlast", delayMs: 20 }],
      exit: 0,
    },
    capBytes: 1000,
    expect: {
      exit: 0,
      stdout: "one\r\ntwo\nlast",
      lines: ["one", "two", "last"],
      truncated: false,
      failed: false,
    },
  },
  {
    name: "cuts stdout and the log at the cap and flags the truncation",
    program: { out: [{ text: "x".repeat(100) }], exit: 0 },
    capBytes: 10,
    expect: { stdout: "x".repeat(10), log: "x".repeat(10), truncated: true },
  },
  {
    name: "without a log path, caps stdout in memory and creates no file",
    program: { out: [{ text: "x".repeat(100) }], exit: 0 },
    capBytes: 10,
    noLog: true,
    expect: {
      stdout: "x".repeat(10),
      truncated: true,
      activity: true,
      created: [],
    },
  },
  {
    name: "settles a missing binary without an exit code",
    program: { missing: true },
    capBytes: 1000,
    expect: { exit: null, stdout: "", failed: true },
  },
  {
    name: "ends a running process on a signal",
    program: { hang: true },
    capBytes: 1000,
    signal: "SIGTERM",
    expect: { failed: true, truncated: false },
  },
  {
    name: "refuses an empty argv",
    program: {},
    capBytes: 1000,
    emptyArgv: true,
    expect: {},
  },
];

export interface ProcessSubject {
  open: (program: ProcessProgram) => {
    port: ProcessPort;
    launch: Launch;
    readLog: (logPath: string) => string;
    /** The files that a start could have written. */
    files: () => readonly string[];
  };
}

const observe = async (
  subject: ProcessSubject,
  scenario: ProcessScenario,
  root: string
) => {
  const { port, launch, readLog, files } = subject.open(scenario.program);
  const before = new Set(files());
  const logPath = path.join(root, "out.log");
  const lines: string[] = [];
  let activity = false;

  const running = port.start(
    scenario.emptyArgv === true ? { ...launch, argv: [] } : launch,
    {
      ...(scenario.noLog !== true && { logPath }),
      capBytes: scenario.capBytes,
      onActivity: () => {
        activity = true;
      },
      onLine: (line) => {
        lines.push(line);
      },
    }
  );

  if (scenario.signal !== undefined) {
    port.signal(running.pid, scenario.signal);
  }

  const result = await running.done;

  return {
    exit: result.exit,
    stdout: result.stdout,
    log: scenario.noLog === true ? "" : readLog(logPath),
    truncated: result.truncated,
    stderrTail: result.stderrTail,
    lines,
    activity,
    failed: result.exit !== 0,
    created: files().filter((file) => !before.has(file)),
  } satisfies ProcessObservation;
};

export const defineProcessContract = (
  subject: ProcessSubject,
  root: () => string
) => {
  for (const scenario of PROCESS_SCENARIOS) {
    test(scenario.name, async () => {
      if (scenario.emptyArgv === true) {
        await assert.rejects(observe(subject, scenario, root()), /empty argv/u);

        return;
      }

      const observed = await observe(subject, scenario, root());

      for (const field of OBSERVATION_FIELDS) {
        if (field in scenario.expect) {
          assert.deepEqual(observed[field], scenario.expect[field], field);
        }
      }
    });
  }
};
