// The scenarios that hold the real `nodeProcess` to what the owner and the runner expect of a `ProcessPort`.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { nodeProcess } from "../../skills/dispatch/scripts/platforms/node-process.ts";
import { removeReleasedTree } from "./helpers/released-tree.ts";

interface ProcessProgram {
  out?: { text: string; delayMs?: number }[];
  err?: string;
  exit?: number;
  hang?: true;
  /** Leaves a detached process that holds stdout after the program ends. */
  descendant?: true;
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
  capCalls: number;
  /** A process that did not exit 0, whether by code or by signal. */
  failed: boolean;
  created: string[];
  /** The descendant still runs when `done` settles. */
  descendantAlive: boolean;
}

interface ProcessScenario {
  name: string;
  program: ProcessProgram;
  capBytes: number;
  /** Signals the process right after the start. */
  signal?: "SIGTERM";
  /** An empty argv must refuse before any process or log exists. */
  emptyArgv?: true;
  noLog?: true;
  /** Releases the pipes once the program has exited. */
  release?: true;
  /** Only these observation fields are compared; the others differ by design. */
  expect: Partial<ProcessObservation>;
}

const SCENARIOS: readonly ProcessScenario[] = [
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
      capCalls: 0,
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
    name: "cuts stdout and the log at the cap, says so once and leaves the program running",
    program: {
      out: [{ text: "x".repeat(100) }, { text: "y", delayMs: 100 }],
      exit: 3,
    },
    capBytes: 10,
    expect: {
      exit: 3,
      stdout: "x".repeat(10),
      log: "x".repeat(10),
      truncated: true,
      capCalls: 1,
    },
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
    name: "settles after a release although a descendant holds stdout",
    program: { out: [{ text: "held\n" }], descendant: true, exit: 3 },
    capBytes: 1000,
    release: true,
    expect: {
      exit: 3,
      stdout: "held\n",
      log: "held\n",
      descendantAlive: true,
    },
  },
  {
    name: "refuses an empty argv",
    program: {},
    capBytes: 1000,
    emptyArgv: true,
    expect: {},
  },
];

let root = "";
let parentCwd = "";
const startCwd = process.cwd();

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "process-contract-"));
  // A log that the port names itself would be relative, so it lands in this empty directory.
  parentCwd = fs.mkdtempSync(path.join(root, "cwd-"));
  process.chdir(parentCwd);
});

after(async () => {
  process.chdir(startCwd);
  await removeReleasedTree(root);
});

/** The Node program for `program`; it ends by itself, so no write races a `process.exit`. */
const programScript = (program: ProcessProgram, pidFile: string) => `
${
  program.descendant === true
    ? `const holder = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { detached: true, stdio: ["ignore", "inherit", "inherit"] });
require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(holder.pid));
holder.unref();`
    : ""
}
const steps = ${JSON.stringify(program.out ?? [])};
const next = (at) => {
  if (at >= steps.length) {
    ${program.err === undefined ? "" : `process.stderr.write(${JSON.stringify(program.err)});`}
    ${program.hang === true ? "setInterval(() => {}, 1000);" : `process.exitCode = ${String(program.exit ?? 0)};`}
    return;
  }
  setTimeout(() => {
    process.stdout.write(steps[at].text);
    next(at + 1);
  }, steps[at].delayMs ?? 0);
};
next(0);
`;

const argvOf = ({ program, emptyArgv }: ProcessScenario, pidFile: string) => {
  if (emptyArgv === true) {
    return [];
  }

  return program.missing === true
    ? ["dispatch-contract-missing-binary"]
    : [process.execPath, "-e", programScript(program, pidFile)];
};

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);

    return true;
  } catch {
    return false;
  }
};

/** A released process keeps nothing alive, so this holds the event loop with a timer, as the owner does. */
const settledWithin = async <T>(done: Promise<T>, ms: number) => {
  const settled = new AbortController();

  const expired = async () => {
    await delay(ms, undefined, { signal: settled.signal });
    throw new Error(`not settled within ${ms} ms`);
  };

  try {
    return await Promise.race([done, expired()]);
  } finally {
    settled.abort();
  }
};

const observe = async (scenario: ProcessScenario) => {
  const existing = new Set(fs.readdirSync(parentCwd));
  const logPath = path.join(root, "out.log");
  const lines: string[] = [];
  let activity = false;
  let capCalls = 0;
  const pidFile = path.join(root, "descendant.pid");

  const running = nodeProcess.start(
    {
      argv: argvOf(scenario, pidFile),
      env: Object.fromEntries(
        Object.entries(process.env).filter(
          (entry): entry is [string, string] => entry[1] !== undefined
        )
      ),
      // NOTE: a killed child holds its directory on Windows, so the child runs outside the root that `after` removes.
      cwd: os.tmpdir(),
    },
    {
      ...(scenario.noLog !== true && { logPath }),
      capBytes: scenario.capBytes,
      onActivity: () => {
        activity = true;
      },
      onCap: () => {
        capCalls += 1;
      },
      onLine: (line) => {
        lines.push(line);
      },
    }
  );

  if (scenario.signal !== undefined) {
    nodeProcess.signal(running.pid, scenario.signal);
  }

  if (scenario.release === true) {
    while (lines.length === 0 || isAlive(running.pid)) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- waits for the program to write and exit.
      await delay(20);
    }

    running.release();
  }

  const { exit, stdout, truncated, stderrTail } = await settledWithin(
    running.done,
    10_000
  );

  let descendantAlive = false;

  if (scenario.program.descendant === true) {
    const descendant = Number(fs.readFileSync(pidFile, "utf-8"));
    descendantAlive = isAlive(descendant);

    if (descendantAlive) {
      process.kill(descendant, "SIGKILL");
    }
  }

  return {
    exit,
    stdout,
    log: scenario.noLog === true ? "" : fs.readFileSync(logPath, "utf-8"),
    truncated,
    stderrTail,
    lines,
    activity,
    capCalls,
    failed: exit !== 0,
    created: fs.readdirSync(parentCwd).filter((file) => !existing.has(file)),
    descendantAlive,
  } satisfies ProcessObservation;
};

for (const scenario of SCENARIOS) {
  test(scenario.name, async () => {
    if (scenario.emptyArgv === true) {
      await assert.rejects(observe(scenario), /empty argv/u);

      return;
    }

    const observed = await observe(scenario);

    assert.deepEqual({ ...observed, ...scenario.expect }, observed);
  });
}
