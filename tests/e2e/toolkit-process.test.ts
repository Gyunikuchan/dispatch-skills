import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import {
  setTimeout as delay,
  setImmediate as immediate,
} from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { stripGeneratedMarkers } from "../../skills/dispatch/scripts/toolkit/contracts.ts";
import { nodeDeps } from "../../skills/dispatch/scripts/toolkit/node-deps.ts";
import { defined } from "../helpers/guards.ts";
import { removeReleasedTree } from "./helpers/released-tree.ts";
import { skillCopyEnv } from "./helpers/repo-cli.ts";

test("the command executor returns the whole output of both streams, which a pipe delivers in many chunks", async () => {
  const bytes = 200_000;

  const result = await nodeDeps().run(
    [
      process.execPath,
      "-e",
      `process.stdout.write('x'.repeat(${bytes}));process.stderr.write('y'.repeat(${bytes}));process.exitCode=3`,
    ],
    { cwd: os.tmpdir() }
  );

  assert.deepEqual(result, {
    exit: 3,
    stdout: "x".repeat(bytes),
    stderr: "y".repeat(bytes),
  });
});

/** Longer than the quiet time of `run`, and far shorter than the holder. */
const SILENT_MS = 1500;
const HOLDER_MS = 30_000;

/** A command that leaves a detached holder of its output, which writes `late` to stdout after `lateMs`, and records the holder's pid and its own. */
const leavesHolder = (pidFile: string, lateMs?: number) => `
const holder = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(
  `${lateMs === undefined ? "" : `setTimeout(() => process.stdout.write("late"), ${String(lateMs)});`} setTimeout(() => {}, ${String(HOLDER_MS)})`
)}], { detached: true, stdio: ["ignore", "inherit", "inherit"] });
require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(holder.pid));
holder.unref();
require("node:fs").writeFileSync(${JSON.stringify(`${pidFile}.command`)}, String(process.pid));
process.stdout.write("out");
process.stderr.write("err");
process.exitCode = 3;
`;

/** Waits, with the event loop running, until the command's own process is gone. */
const commandGone = async (pidFile: string) => {
  const file = `${pidFile}.command`;
  const written = fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : "";

  try {
    if (written !== "") {
      process.kill(Number(written), 0);
    }
  } catch {
    return;
  }

  await delay(20);
  await commandGone(pidFile);
};

const withHolder = async (check: (pidFile: string) => Promise<void>) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "command-holder-"));
  const pidFile = path.join(root, "holder.pid");

  try {
    await check(pidFile);
  } finally {
    if (fs.existsSync(pidFile)) {
      try {
        process.kill(Number(fs.readFileSync(pidFile, "utf-8")), "SIGKILL");
      } catch {
        /* already gone */
      }
    }

    await removeReleasedTree(root);
  }
};

describe("a command of the executor", { concurrency: true }, () => {
  test("settles with its code and whole output long before a process that holds its output ends", async () => {
    await withHolder(async (pidFile) => {
      const started = Date.now();

      const result = await nodeDeps().run(
        [process.execPath, "-e", leavesHolder(pidFile)],
        { cwd: os.tmpdir() }
      );

      assert.deepEqual(result, { exit: 3, stdout: "out", stderr: "err" });
      assert.ok(Date.now() - started < HOLDER_MS / 2);
      process.kill(Number(fs.readFileSync(pidFile, "utf-8")), 0);
    });
  });

  test("keeps output that waits unread while the event loop is blocked past the quiet time", async () => {
    await withHolder(async (pidFile) => {
      const pending = nodeDeps().run(
        [process.execPath, "-e", leavesHolder(pidFile, 1500)],
        { cwd: os.tmpdir() }
      );

      // The block starts after `run` saw the exit and before the holder writes.
      await commandGone(pidFile);
      await delay(100);
      // Blocked from the check phase, the loop runs its overdue timers before it reads the pipes.
      await immediate();
      Atomics.wait(
        new Int32Array(new SharedArrayBuffer(4)),
        0,
        0,
        2 * SILENT_MS
      );

      const { stdout } = await pending;
      assert.equal(stdout, "outlate");
    });
  });

  test("does not stop a command that is silent for longer than the quiet time", async () => {
    const result = await nodeDeps().run(
      [
        process.execPath,
        "-e",
        `setTimeout(() => { process.stdout.write("done"); process.exitCode = 3; }, ${SILENT_MS})`,
      ],
      { cwd: os.tmpdir() }
    );

    assert.deepEqual(result, { exit: 3, stdout: "done", stderr: "" });
  });

  test("delays no exit of its caller when the command leaves no process behind", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "command-caller-"));
    const script = path.join(root, "caller.mjs");

    const module = pathToFileURL(
      path.resolve("skills/dispatch/scripts/toolkit/node-deps.ts")
    ).href;

    // The quiet time is one second, so a caller that waits it out reports more.
    fs.writeFileSync(
      script,
      `import { nodeDeps } from ${JSON.stringify(module)};
await nodeDeps().run([process.execPath, "-e", ""], { cwd: process.cwd() });
const settled = performance.now();
process.on("exit", () => process.stdout.write(String(performance.now() - settled)));
`
    );

    try {
      // oxlint-disable-next-line typescript/strict-void-return -- promisify wraps the callback form of execFile.
      const { stdout } = await promisify(execFile)(process.execPath, [script]);
      assert.ok(Number(stdout) < 500, `exited ${stdout} ms after the result`);
    } finally {
      await removeReleasedTree(root);
    }
  });
});

test("help prints the raw section with empty stderr and writes nothing in a CommonJS host project", () => {
  const doc = stripGeneratedMarkers(
    fs.readFileSync(
      path.resolve("skills/dispatch/references/toolkit.md"),
      "utf-8"
    )
  ).replaceAll("\r\n", "\n");

  const afterMarker = defined(doc.split("\n### lint run\n")[1]);
  const firstSection = defined(afterMarker.split(/\n#{1,3} /u)[0]);
  const expected = `${`### lint run\n${firstSection}`.trimEnd()}\n`;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "host-"));

  try {
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "host", type: "commonjs" })
    );
    fs.cpSync(path.resolve("skills/dispatch"), path.join(dir, "dispatch"), {
      recursive: true,
    });

    const result = spawnSync(
      process.execPath,
      [
        path.join(dir, "dispatch", "scripts", "dispatch.ts"),
        "help",
        "lint",
        "run",
      ],
      { cwd: dir, env: skillCopyEnv(), encoding: "utf-8" }
    );

    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.equal(result.stdout, expected);
    assert.deepEqual(fs.readdirSync(dir).toSorted(), [
      "dispatch",
      "package.json",
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
