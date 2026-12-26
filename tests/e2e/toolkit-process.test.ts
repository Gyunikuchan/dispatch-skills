import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { stripGeneratedMarkers } from "../../skills/dispatch/scripts/toolkit/contracts.ts";
import { nodeDeps } from "../../skills/dispatch/scripts/toolkit/node-deps.ts";
import { defined } from "../helpers/guards.ts";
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
