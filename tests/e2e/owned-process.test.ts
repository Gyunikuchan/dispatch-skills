// A stopped launch ends on time although a detached descendant holds its stdout or its tree kill hangs: the real port and clock in a caller process that must then exit.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import {
  KILL_ESCALATION_MS,
  TREE_KILL_HOLD_MS,
} from "../../skills/dispatch/scripts/platforms/process-policy.ts";
import {
  flag,
  numeric,
  parseJson,
  text,
  withFields,
} from "../helpers/guards.ts";
import { removeReleasedTree } from "./helpers/released-tree.ts";

const TIMEOUT_MS = 900;
const GRACE_MS = 200;
const HOLD_MS = 30_000;

/** Load on a full suite slows timers and process starts. */
const MARGIN_MS = 5000;

const platformModule = (name: string) =>
  pathToFileURL(
    path.resolve(
      import.meta.dirname,
      "../../skills/dispatch/scripts/platforms",
      name
    )
  ).href;

/** The launched program writes, leaves a detached holder of its stdout, and ends, so no tree kill reaches the holder. */
const launched = (pidFile: string) => `
process.stdout.write("before stop\\n");
const holder = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, ${HOLD_MS})"], { detached: true, stdio: ["ignore", "inherit", "inherit"] });
require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(holder.pid));
holder.unref();
`;

const caller = (pidFile: string, confirmTeardown: boolean) => `
import { nodeClock, nodeProcess } from ${JSON.stringify(platformModule("node-process.ts"))};
import { startOwned } from ${JSON.stringify(platformModule("owned-process.ts"))};

const started = Date.now();
const { settled } = startOwned(
  { argv: [process.execPath, "-e", ${JSON.stringify(launched(pidFile))}], env: process.env, cwd: ${JSON.stringify(os.tmpdir())} },
  { process: nodeProcess, clock: nodeClock, os: process.platform },
  { io: { capBytes: 1000 }, timeoutMs: ${TIMEOUT_MS}, graceMs: ${GRACE_MS}, confirmTeardown: ${String(confirmTeardown)} }
);
const { result, stop } = await settled;
process.stdout.write(JSON.stringify({ stdout: result.stdout, stop: stop?.by, settledMs: Date.now() - started }));
`;

// oxlint-disable-next-line typescript/strict-void-return -- promisify wraps the callback form of execFile.
const exec = promisify(execFile);

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);

    return true;
  } catch {
    return false;
  }
};

describe(
  "a stopped launch whose descendant holds stdout",
  {
    concurrency: true,
  },
  () => {
    for (const confirmTeardown of [false, true]) {
      test(`settles and lets the caller exit with confirmTeardown ${String(confirmTeardown)}`, async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "owned-process-"));
        const pidFile = path.join(root, "holder.pid");
        const script = path.join(root, "caller.mjs");
        fs.writeFileSync(script, caller(pidFile, confirmTeardown));

        try {
          const { stdout } = await exec(
            process.execPath,
            [script],
            // A caller that waits for the holder outlasts this and fails.
            { timeout: HOLD_MS / 2 }
          );

          assert.equal(
            isAlive(Number(fs.readFileSync(pidFile, "utf-8"))),
            true
          );

          const report = parseJson(
            stdout,
            withFields({ stdout: text, stop: text, settledMs: numeric })
          );

          assert.equal(report.stop, "deadline");
          // The deadline, the teardown budget and the wait after the release.
          assert.ok(
            report.settledMs <
              TIMEOUT_MS + GRACE_MS + 2 * KILL_ESCALATION_MS + MARGIN_MS,
            `settled after ${report.settledMs} ms`
          );

          if (!confirmTeardown) {
            assert.equal(report.stdout, "before stop\n");
          }
        } finally {
          if (fs.existsSync(pidFile)) {
            const holder = Number(fs.readFileSync(pidFile, "utf-8"));

            if (isAlive(holder)) {
              process.kill(holder, "SIGKILL");
            }
          }

          await removeReleasedTree(root);
        }
      });
    }
  }
);

const readPid = (file: string) =>
  fs.existsSync(file) ? Number(fs.readFileSync(file, "utf-8")) : undefined;

const killRecorded = (...pidFiles: string[]) => {
  for (const pidFile of pidFiles) {
    const pid = readPid(pidFile);

    if (pid !== undefined && isAlive(pid)) {
      process.kill(pid, "SIGKILL");
    }
  }
};

/** A caller that launches `program`, waits for the settlement and then runs `after`. */
const stoppingCaller = (
  program: string,
  {
    timeoutMs,
    confirmTeardown = false,
    capBytes = 1000,
    after = "",
  }: {
    timeoutMs: number;
    confirmTeardown?: boolean;
    capBytes?: number;
    after?: string;
  }
) => `
import fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { nodeClock, nodeProcess } from ${JSON.stringify(platformModule("node-process.ts"))};
import { startOwned } from ${JSON.stringify(platformModule("owned-process.ts"))};

const startedAt = Date.now();
const { settled } = startOwned(
  { argv: [process.execPath, "-e", ${JSON.stringify(program)}], env: process.env, cwd: ${JSON.stringify(os.tmpdir())} },
  { process: nodeProcess, clock: nodeClock, os: process.platform },
  { io: { capBytes: ${capBytes} }, timeoutMs: ${timeoutMs}, graceMs: ${GRACE_MS}, confirmTeardown: ${String(confirmTeardown)} }
);
const { stop, result } = await settled;
const report = { stop: stop?.by ?? (result.truncated ? "truncated" : "none"), startedAt, settledMs: Date.now() - startedAt };
${after}
process.stdout.write(JSON.stringify(report));
`;

const stopReport = { stop: text, startedAt: numeric, settledMs: numeric };

/** A program that records its pid and stays alive. */
const staysAlive = (pidFile: string) =>
  `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`;

describe(
  "a stopped launch whose program still runs beside an orphaned holder of its stdout",
  { concurrency: true },
  () => {
    // Long enough for two process starts before the stop.
    const timeoutMs = 3000;

    for (const confirmTeardown of [false, true]) {
      test(`ends the program while the caller lives with confirmTeardown ${String(confirmTeardown)}`, async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "owned-process-"));
        const holderPid = path.join(root, "holder.pid");
        const agentPid = path.join(root, "agent.pid");
        const script = path.join(root, "caller.mjs");

        // The intermediate ends at once, so no tree kill finds the holder below it.
        const agent = `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(launched(holderPid))}], { stdio: ["ignore", "inherit", "inherit"] });
${staysAlive(agentPid)}`;

        // On Windows the program dies with its caller, so only the living caller can tell.
        const after = `
const agent = Number(fs.readFileSync(${JSON.stringify(agentPid)}, "utf-8"));
const alive = () => { try { process.kill(agent, 0); return true; } catch { return false; } };
for (let turn = 0; turn < 100 && alive(); turn += 1) await delay(50);
report.agentGone = !alive();
`;

        fs.writeFileSync(
          script,
          stoppingCaller(agent, { timeoutMs, confirmTeardown, after })
        );

        try {
          const { stdout } = await exec(process.execPath, [script], {
            timeout: HOLD_MS / 2,
          });

          assert.equal(isAlive(Number(readPid(holderPid))), true);

          const report = parseJson(
            stdout,
            withFields({ ...stopReport, agentGone: flag })
          );

          assert.equal(report.stop, "deadline");
          assert.equal(report.agentGone, true);
          assert.ok(
            report.settledMs <
              timeoutMs + GRACE_MS + 2 * KILL_ESCALATION_MS + MARGIN_MS,
            `settled after ${report.settledMs} ms`
          );
        } finally {
          killRecorded(holderPid, agentPid);
          await removeReleasedTree(root);
        }
      });
    }
  }
);

/** Outlasts the caller's own time limit, so a caller that waits for the stand-in fails. */
const HUNG_MS = 45_000;

/** Puts a `taskkill.exe` first on the caller's `PATH`: this Node binary, which the preload blocks for `blockMs` before it writes `mark` and ends. */
const standIn = (root: string, blockMs: number) => {
  const bin = path.join(root, "bin");
  const executable = path.join(bin, "taskkill.exe");
  const preload = path.join(root, "stand-in.cjs");
  const pidFile = path.join(root, "stand-in.pid");
  const mark = path.join(root, "stand-in.done");
  fs.mkdirSync(bin);

  try {
    fs.linkSync(process.execPath, executable);
  } catch {
    fs.copyFileSync(process.execPath, executable);
  }

  fs.writeFileSync(
    preload,
    `if (require("node:path").basename(process.execPath).toLowerCase() === "taskkill.exe") {
  const fs = require("node:fs");
  fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${blockMs});
  fs.writeFileSync(${JSON.stringify(mark)}, "");
  process.exit(0);
}
`
  );
  const env = { ...process.env };

  const pathKey =
    Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";

  env[pathKey] = `${bin}${path.delimiter}${env[pathKey] ?? ""}`;
  // NOTE: `NODE_OPTIONS` reads a backslash in quotes as an escape.
  env["NODE_OPTIONS"] = `--require "${preload.replaceAll("\\", "/")}"`;

  return { env, pidFile, mark };
};

const hungCases: readonly {
  name: string;
  blockMs: number;
  timeoutMs: number;
  confirmTeardown?: true;
  capBytes?: number;
  /** Ends by itself after it wrote; else it stays alive. */
  endsItself?: true;
  stop: "deadline" | "truncated";
  settlesWithinMs: number;
}[] = [
  ...[false, true].map((confirmTeardown) => ({
    name: `settles a deadline stop on time with confirmTeardown ${String(confirmTeardown)}`,
    blockMs: HUNG_MS,
    timeoutMs: TIMEOUT_MS,
    ...(confirmTeardown && { confirmTeardown }),
    stop: "deadline" as const,
    settlesWithinMs: TIMEOUT_MS + 2 * KILL_ESCALATION_MS + MARGIN_MS,
  })),
  {
    name: "settles an output-cap stop on time",
    blockMs: HUNG_MS,
    // Far above the hold, so that no deadline stop can settle this launch.
    timeoutMs: 6 * TREE_KILL_HOLD_MS,
    capBytes: 10,
    stop: "truncated",
    settlesWithinMs: 2 * KILL_ESCALATION_MS + MARGIN_MS,
  },
  {
    name: "settles at once when the program that exceeded the output cap ends by itself",
    blockMs: HUNG_MS,
    timeoutMs: 6 * TREE_KILL_HOLD_MS,
    capBytes: 10,
    endsItself: true,
    stop: "truncated",
    settlesWithinMs: MARGIN_MS,
  },
];

const runHungCase = async (
  { blockMs, endsItself, ...options }: (typeof hungCases)[number],
  check: (
    report: { stop: string; startedAt: number; settledMs: number },
    mark: string
  ) => void
) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "owned-process-"));
  const agentPid = path.join(root, "agent.pid");
  const script = path.join(root, "caller.mjs");
  const { env, pidFile, mark } = standIn(root, blockMs);

  const program = `process.stdout.write("x".repeat(100));
${endsItself ? "" : staysAlive(agentPid)}`;

  fs.writeFileSync(script, stoppingCaller(program, options));

  try {
    const { stdout } = await exec(process.execPath, [script], {
      env,
      timeout: HUNG_MS - TREE_KILL_HOLD_MS,
    });

    check(parseJson(stdout, withFields(stopReport)), mark);
  } finally {
    killRecorded(pidFile, agentPid);
    await removeReleasedTree(root);
  }
};

describe(
  "a launch whose tree kill is slow or hangs",
  {
    concurrency: true,
    skip: process.platform !== "win32" && "only Windows starts a tree killer",
  },
  () => {
    for (const scenario of hungCases) {
      test(`${scenario.name}, and the caller exits after the hold`, async () => {
        await runHungCase(scenario, (report) => {
          const exitedMs = Date.now() - report.startedAt;
          assert.equal(report.stop, scenario.stop);
          assert.ok(
            report.settledMs < scenario.settlesWithinMs,
            `settled after ${report.settledMs} ms`
          );

          // The tree kill starts at the deadline, or at once for the output cap.
          const killedAtMs =
            scenario.stop === "deadline" ? scenario.timeoutMs : 0;

          // Not before the hold: the stand-in ran, and Dispatch did not kill it.
          assert.ok(
            exitedMs >= TREE_KILL_HOLD_MS &&
              exitedMs < killedAtMs + TREE_KILL_HOLD_MS + MARGIN_MS,
            `exited after ${exitedMs} ms`
          );
        });
      });
    }

    test("lets a tree kill of three seconds finish although the caller has nothing else to do", async () => {
      await runHungCase(
        {
          name: "slow",
          blockMs: 3000,
          timeoutMs: TIMEOUT_MS,
          stop: "deadline",
          settlesWithinMs: 0,
        },
        (_report, mark) => {
          assert.equal(fs.existsSync(mark), true);
        }
      );
    });
  }
);
