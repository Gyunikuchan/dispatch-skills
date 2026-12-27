// A stopped launch ends on time although a detached descendant holds its stdout: the real port and clock in a caller process that must then exit.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { KILL_ESCALATION_MS } from "../../skills/dispatch/scripts/platforms/process-policy.ts";
import { numeric, parseJson, text, withFields } from "../helpers/guards.ts";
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
