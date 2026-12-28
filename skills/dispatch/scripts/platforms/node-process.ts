// `owned-process.ts` owns the deadline and the tree kill.

import fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

import { nodeErrorCode } from "../lib/fs-ext.ts";
import { signalGroup, spawnTree } from "./process-policy.ts";
import type { Clock, ProcessPort, ProcessResult, RunnerFs } from "./types.ts";

export const nodeClock: Clock = {
  now: () => Date.now(),
  elapsed: () => performance.now(),
  every: (ms, fn) => {
    const timer = setInterval(fn, ms);

    return () => {
      clearInterval(timer);
    };
  },
  after: (ms, fn) => {
    const timer = setTimeout(fn, ms);

    return () => {
      clearTimeout(timer);
    };
  },
};

export const nodeRunnerFs: RunnerFs = {
  readText: (file) => fs.readFileSync(file, "utf-8"),
  writeText: (file, text) => {
    fs.writeFileSync(file, text, { mode: 0o600 });
  },
  realpath: (file) => {
    try {
      return fs.realpathSync(file);
    } catch {
      return null;
    }
  },
  readdir: (dir) => {
    try {
      return fs.readdirSync(dir);
    } catch (error) {
      if (nodeErrorCode(error) === "ENOENT") {
        return [];
      }

      throw error;
    }
  },
};

const STDERR_TAIL = 4000;
const LINE_CARRY_MAX = 64 * 1024;

export const stdoutLines = (
  onLine: (line: string, fragment?: boolean) => void
) => {
  let carry = Buffer.alloc(0);
  let fragmented = false;

  return {
    write(chunk: Buffer) {
      let data = Buffer.concat([carry, chunk]);

      while (data.length) {
        const newline = data.indexOf(10);

        if (newline !== -1 && newline <= LINE_CARRY_MAX) {
          let line = data.subarray(0, newline);

          if (line.at(-1) === 13) {
            line = line.subarray(0, -1);
          }

          onLine(line.toString("utf-8"), fragmented);
          fragmented = false;
          data = data.subarray(newline + 1);
        } else if (data.length > LINE_CARRY_MAX) {
          fragmented = true;
          onLine(data.subarray(0, LINE_CARRY_MAX).toString("utf-8"), true);
          data = data.subarray(LINE_CARRY_MAX);
        } else {
          break;
        }
      }

      carry = Buffer.from(data);
    },
    end() {
      if (carry.length) {
        onLine(carry.toString("utf-8"), fragmented);
      }

      carry = Buffer.alloc(0);
      fragmented = false;
    },
  };
};

export const nodeProcess: ProcessPort = {
  start(launch, io) {
    const started = process.hrtime.bigint();
    const [command, ...args] = launch.argv;

    if (command === undefined || command === "") {
      throw new Error("nodeProcess.start: empty argv");
    }

    // Open the log first so a failure cannot orphan a running child.
    const log =
      io.logPath === undefined ? null : fs.openSync(io.logPath, "w", 0o600);

    let child: ReturnType<typeof spawnTree>;

    try {
      child = spawnTree(command, args, {
        cwd: launch.cwd,
        env: launch.env,
      });
    } catch (error) {
      if (log !== null) {
        fs.closeSync(log);
      }

      throw error;
    }

    const lines = io.onLine ? stdoutLines(io.onLine) : null;
    const chunks: Buffer[] = [];
    let written = 0;
    let truncated = false;
    let stderr = "";
    let settled = false;

    child.stdout.on("data", (chunk: Buffer) => {
      io.onActivity?.();
      lines?.write(chunk);
      const room = io.capBytes - written;

      if (room > 0) {
        const piece = chunk.subarray(0, room);

        if (log !== null) {
          fs.writeSync(log, piece);
        }

        chunks.push(piece);
        written += piece.length;
      }

      if (chunk.length > room && !truncated) {
        truncated = true;
        io.onCap?.();
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      io.onActivity?.();
      stderr = (stderr + chunk.toString("utf-8")).slice(-STDERR_TAIL);
    });

    // oxlint-disable-next-line promise/avoid-new -- deferred promise resolved by child process events; async/await cannot express this shape.
    const done = new Promise<ProcessResult>((resolve) => {
      // 'error' and 'close' can both fire; settle once.
      const finish = (exit: number | null, extra = "") => {
        if (settled) {
          return;
        }

        settled = true;

        lines?.end();

        if (log !== null) {
          fs.closeSync(log);
        }

        resolve({
          exit,
          stdout: Buffer.concat(chunks).toString("utf-8"),
          stderrTail: (stderr + extra).slice(-STDERR_TAIL),
          durationMs: Number((process.hrtime.bigint() - started) / 1_000_000n),
          truncated,
        });
      };

      child.once("error", (error) => {
        finish(null, `\n${error.message}`);
      });
      child.once("close", (code) => {
        finish(code);
      });
    });

    return {
      pid: child.pid ?? -1,
      done,
      release: () => {
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
      },
    };
  },
  async settleGroup(pid, budgetMs) {
    if (
      process.platform === "win32" ||
      !Number.isSafeInteger(pid) ||
      pid <= 1
    ) {
      return false;
    }

    const state = () => {
      try {
        process.kill(-pid, 0);

        return "alive";
      } catch (error) {
        return nodeErrorCode(error) === "ESRCH" ? "gone" : "unknown";
      }
    };

    const signal = (value: "SIGTERM" | "SIGKILL") => signalGroup(pid, value);

    const initial = state();

    if (initial === "gone") {
      return true;
    }

    if (initial !== "alive" || budgetMs <= 0 || !signal("SIGTERM")) {
      return false;
    }

    const deadline = Date.now() + budgetMs;
    await delay(Math.max(0, Math.floor(budgetMs / 2)));
    const afterTerm = state();

    if (afterTerm === "gone") {
      return true;
    }

    if (afterTerm !== "alive" || !signal("SIGKILL")) {
      return false;
    }

    await delay(Math.max(0, deadline - Date.now()));

    return state() === "gone";
  },
  signal(pid, signal) {
    try {
      process.kill(pid, signal);
    } catch {
      /* already gone */
    }
  },
};
