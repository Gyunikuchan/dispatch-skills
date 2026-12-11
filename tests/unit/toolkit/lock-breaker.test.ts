import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { withLockFile } from "../../../skills/dispatch/scripts/toolkit/lock.ts";
import { sessionFixture } from "./helpers/session.ts";

test("file lock skips dead breaker slots without displacing a live breaker", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const state = path.join(f.session, ".state");
    fs.mkdirSync(state);
    const lock = path.join(state, "test.lock");

    const dead = JSON.stringify({ pid: 999, host: f.deps.host, at: "dead" });
    const live = JSON.stringify({ pid: 7, host: f.deps.host, at: "live" });

    fs.writeFileSync(`${lock}.break`, dead);
    fs.writeFileSync(`${lock}.break.1`, live);
    fs.writeFileSync(
      lock,
      JSON.stringify({ pid: 998, host: f.deps.host, at: "old", tool: "old" })
    );

    f.deps.isAlive = (pid) => pid === 7;
    await assert.rejects(
      // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
      withLockFile(lock, "test", f.deps, 0, async () => "ran"),
      { exit: 3, reason: "lock-held", message: /pid 7 /u }
    );
    assert.equal(fs.readFileSync(`${lock}.break`, "utf-8"), dead);
    assert.equal(fs.readFileSync(`${lock}.break.1`, "utf-8"), live);
    // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
    assert.equal(JSON.parse(fs.readFileSync(lock, "utf-8")).pid, 998);
    assert.equal(fs.existsSync(`${lock}.break.2`), false);
    fs.unlinkSync(`${lock}.break.1`);
    assert.equal(
      // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
      await withLockFile(lock, "test", f.deps, 0, async () => "ran"),
      "ran"
    );
    assert.deepEqual(
      fs
        .readdirSync(state)
        .filter((x) => x.startsWith("test.lock"))
        .toSorted(),
      ["test.lock.break"]
    );
  } finally {
    f.cleanup();
  }
});

test("file lock stale contenders preserve the replacement owner", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const state = path.join(f.session, ".state");
    fs.mkdirSync(state);
    const file = path.join(state, "test.lock");
    fs.writeFileSync(
      file,
      JSON.stringify({ pid: 99, host: f.deps.host, at: "old", tool: "old" })
    );

    const order: string[] = [];
    let first: Promise<void> | undefined;

    const contender = {
      ...f.deps,
      pid: 43,
      isAlive: (pid: number) => {
        if (pid === 99 && !first) {
          first = withLockFile(file, "a", f.deps, 0, async () => {
            await Promise.resolve();
            order.push("A");
          });
        }

        return pid === 42;
      },
      sleep: async () => {
        // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
        assert.equal(JSON.parse(fs.readFileSync(file, "utf-8")).pid, 42);
        await first;
      },
    };

    await withLockFile(file, "b", contender, 10_000, async () => {
      await Promise.resolve();
      order.push("B");
    });

    assert.deepEqual(order, ["A", "B"]);
    assert.equal(fs.existsSync(file), false);
  } finally {
    f.cleanup();
  }
});
