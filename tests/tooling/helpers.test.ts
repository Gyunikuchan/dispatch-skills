import assert from "node:assert/strict";
import { spawnSync as namedSpawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { BLOCKED_LAUNCHERS, SPAWN_RULE } from "../helpers/block-spawn.ts";
import { TEMP_ROOT_MARKER } from "../helpers/isolated-temp.ts";
import { memoryFs } from "../helpers/memory-fs.ts";
import { memorySessionDbFactory } from "../helpers/session-db.ts";

const require = createRequire(import.meta.url);

const isLauncher = (
  value: unknown
): value is (command: string, args: string[]) => void =>
  typeof value === "function";

test("every child_process launcher throws a rule-naming error outside tests/e2e/", () => {
  const shared: unknown = require("node:child_process");
  assert.ok(typeof shared === "object" && shared !== null);
  const launchers = new Map<string, unknown>(Object.entries(shared));

  for (const name of BLOCKED_LAUNCHERS) {
    const launcher = launchers.get(name);
    assert.ok(isLauncher(launcher), name);
    assert.throws(
      () => {
        launcher("node", ["-v"]);
      },
      // eslint-disable-next-line promise/prefer-await-to-callbacks -- callback-style mock is the contract under test.
      (error: unknown) =>
        error instanceof Error && error.message.startsWith(SPAWN_RULE)
    );
  }

  assert.throws(
    () => namedSpawnSync("node", ["-v"]),
    /tiers 1-5 spawn no processes/u
  );
});

test("each test process gets its own temp dir inside the run temp root", () => {
  const root = process.env[TEMP_ROOT_MARKER] ?? "";
  assert.notEqual(root, "");
  const own = os.tmpdir();
  assert.equal(fs.statSync(own).isDirectory(), true);
  assert.notEqual(path.resolve(own), path.resolve(root));
  const inward = path.relative(root, own);
  assert.ok(
    inward !== "" && !inward.startsWith("..") && !path.isAbsolute(inward)
  );
});

test("memory fs statSync matches Node for a missing path: throws ENOENT, or returns undefined with throwIfNoEntry false", () => {
  const root = path.join(os.tmpdir(), "memory-fs-stat");
  const restore = memoryFs(root);

  try {
    const missing = path.join(root, "absent.txt");

    assert.equal(fs.statSync(missing, { throwIfNoEntry: false }), undefined);
    assert.throws(() => fs.statSync(missing), { code: "ENOENT" });
  } finally {
    restore();
  }
});

test("memory fs and session databases keep the host path case rule while a test fakes the platform", () => {
  const root = path.join(os.tmpdir(), "Memory-FS-Platform");
  const session = path.join(root, "Session");
  const restore = memoryFs(root);
  const databases = memorySessionDbFactory();
  const host = Object.getOwnPropertyDescriptor(process, "platform");
  assert.ok(host);

  try {
    fs.mkdirSync(session);
    databases.factory.open(session, "create");
    Object.defineProperty(process, "platform", {
      ...host,
      value: process.platform === "win32" ? "linux" : "win32",
    });

    const file = path.join(session, "State.json");
    fs.writeFileSync(file, "{}");
    assert.deepEqual(fs.readdirSync(session), ["State.json"]);
    assert.equal(databases.factory.exists(session), true);
  } finally {
    Object.defineProperty(process, "platform", host);
    databases.dispose();
    restore();
  }
});
