// One scenario table for `ProbeSpawnPort`: the unit fake and the real `nodeProbeSpawn` must give the same outputs.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { ProbeSpawnPort } from "../../skills/dispatch/scripts/platforms/probe.ts";

/** What a probed program does: write to both streams, then exit with `exit`, or hang until the timeout. */
export interface ProbeProgram {
  stdout?: string;
  stderr?: string;
  /** Extra `y` bytes written to stderr after `stderr`. */
  stderrFill?: number;
  exit?: number;
  hang?: true;
  /** The binary does not exist. */
  missing?: true;
}

export interface ProbeObservation {
  exit: number | null;
  stdout: string;
  stderrBytes: number;
  stdoutTruncated: boolean;
  timedOut: boolean;
  errorCode: string | undefined;
}

export interface ProbeScenario {
  name: string;
  program: ProbeProgram;
  timeoutMs: number;
  stdoutCapBytes?: number;
  expect: ProbeObservation;
}

const STREAM_CAP = 64 * 1024;

const base: ProbeObservation = {
  exit: 0,
  stdout: "",
  stderrBytes: 0,
  stdoutTruncated: false,
  timedOut: false,
  errorCode: undefined,
};

export const PROBE_SCENARIOS: readonly ProbeScenario[] = [
  {
    name: "returns the exit code and both streams",
    program: { stdout: "v1\n", stderr: "warn", exit: 4 },
    timeoutMs: 10_000,
    expect: { ...base, exit: 4, stdout: "v1\n", stderrBytes: 4 },
  },
  {
    name: "cuts stdout at the requested cap and flags the truncation",
    program: { stdout: "x".repeat(100) },
    timeoutMs: 10_000,
    stdoutCapBytes: 16,
    expect: { ...base, stdout: "x".repeat(16), stdoutTruncated: true },
  },
  {
    name: "cuts stderr at 64 KiB while stdout stays whole",
    program: { stdout: "ok", stderrFill: STREAM_CAP + 1000 },
    timeoutMs: 10_000,
    expect: { ...base, stdout: "ok", stderrBytes: STREAM_CAP },
  },
  {
    name: "reports a missing binary by its error code",
    program: { missing: true },
    timeoutMs: 10_000,
    expect: { ...base, exit: null, errorCode: "ENOENT" },
  },
  {
    name: "reports a process that outlives its timeout and no output",
    program: { stdout: "late", hang: true },
    timeoutMs: 500,
    expect: { ...base, exit: null, timedOut: true },
  },
];

/** The port for one program, with the binary and arguments that launch it. */
export interface ProbeSubject {
  open: (program: ProbeProgram) => {
    spawn: ProbeSpawnPort;
    binary: string;
    args: readonly string[];
  };
}

/** Registers one test per scenario against `subject`; `cwd` is a directory the probe may run in. */
export const defineProbeSpawnContract = (
  subject: ProbeSubject,
  cwd: () => string
) => {
  for (const scenario of PROBE_SCENARIOS) {
    test(scenario.name, async () => {
      const { spawn, binary, args } = subject.open(scenario.program);

      const output = await spawn(binary, args, {
        cwd: cwd(),
        timeoutMs: scenario.timeoutMs,
        ...(scenario.stdoutCapBytes !== undefined && {
          stdoutCapBytes: scenario.stdoutCapBytes,
        }),
      });

      const observed: ProbeObservation = {
        exit: output.exit,
        stdout: output.stdout,
        stderrBytes: Buffer.byteLength(output.stderr),
        stdoutTruncated: output.stdoutTruncated === true,
        timedOut: output.timedOut === true,
        errorCode: output.errorCode,
      };

      assert.deepEqual(observed, scenario.expect);
    });
  }
};
