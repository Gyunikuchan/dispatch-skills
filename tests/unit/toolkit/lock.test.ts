import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { TestContext } from "node:test";
import { test } from "node:test";

import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import { withLockFile } from "../../../skills/dispatch/scripts/toolkit/lock.ts";
import { parseJson, text, withFields } from "../../helpers/guards.ts";
import { sessionFixture } from "./helpers/session.ts";

test("fan-out claim creates parents refuses a live owner and reclaims a dead owner", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const file = path.join(f.session, ".state", "reviews", "plan", "claim");
    assert.equal(
      // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
      await withLockFile(file, "review", f.deps, 0, async () => 7),
      7
    );
    assert.equal(fs.existsSync(file), false);
    fs.writeFileSync(
      file,
      JSON.stringify({ pid: 99, host: f.deps.host, at: "now" })
    );
    f.deps.isAlive = () => true;
    await assert.rejects(
      // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
      withLockFile(file, "review", f.deps, 0, async () => {
        throw new Error("launched");
      }),
      { exit: 3, reason: "lock-held" }
    );
    assert.deepEqual(f.sleeps, []);
    f.deps.isAlive = () => false;
    assert.equal(
      await withLockFile(
        file,
        "review",
        f.deps,
        0,
        // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
        async (broken) => broken?.pid
      ),
      99
    );
    assert.equal(fs.existsSync(file), false);
  } finally {
    f.cleanup();
  }
});

test("session lock waits refuses reclaims and releases on failure", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const state = path.join(f.session, ".state");
    fs.mkdirSync(state);
    const lock = path.join(state, "lock");

    const input = f.artifact(
      "r.json",
      JSON.stringify({
        kind: "note",
        key: "a",
        by: "tool",
        data: { text: "ok" },
      })
    );

    const run = async () => {
      f.lines.length = 0;

      return await main(
        ["ledger", "append", "--session", f.session, input],
        f.deps
      );
    };

    f.deps.isAlive = () => true;
    fs.writeFileSync(
      lock,
      JSON.stringify({ pid: 99, host: f.deps.host, at: "now", tool: "test" })
    );
    assert.equal(await run(), 3);
    assert.equal(
      f.sleeps.reduce((a, b) => a + b, 0),
      10_000
    );
    assert.match(f.output().summary, /99/u);
    f.deps.isAlive = () => false;
    assert.equal(await run(), 0);
    assert.equal(fs.existsSync(lock), false);

    const records = fs
      .readFileSync(path.join(f.session, "ledger.jsonl"), "utf-8")
      .trim()
      .split("\n")
      .map((x) => parseJson(x, withFields({ kind: text, by: text })));

    assert.equal(records[0]?.kind, "note");
    assert.equal(records[0]?.by, "tool");
    assert.equal(records.length, 2);
    fs.writeFileSync(input, '{"kind":"bad"}');
    assert.equal(await run(), 1);
    assert.equal(fs.existsSync(lock), false);
    fs.writeFileSync(
      lock,
      JSON.stringify({ pid: 99, host: "foreign", at: "now", tool: "test" })
    );
    assert.equal(await run(), 3);
    assert.equal(fs.existsSync(lock), true);
    fs.unlinkSync(lock);
    const breaker = path.join(state, "lock.break");
    fs.writeFileSync(
      input,
      JSON.stringify({
        kind: "note",
        key: "b",
        by: "tool",
        data: { text: "ok" },
      })
    );
    f.deps.isAlive = (pid) => pid === 999;
    fs.writeFileSync(
      breaker,
      JSON.stringify({ pid: 999, host: f.deps.host, at: "now" })
    );
    assert.equal(await run(), 3);
    assert.match(f.output().summary, /999/u);
    assert.equal(fs.existsSync(breaker), true);
    fs.writeFileSync(
      breaker,
      JSON.stringify({ pid: 999, host: f.deps.host, at: "now" })
    );
    f.deps.isAlive = () => false;
    fs.writeFileSync(
      lock,
      JSON.stringify({ pid: 999, host: f.deps.host, at: "now", tool: "test" })
    );
    assert.equal(await run(), 0);
    assert.deepEqual(
      fs
        .readdirSync(state)
        .filter((x) => x.startsWith("lock"))
        .toSorted(),
      ["lock.break"]
    );
    // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
    assert.equal(JSON.parse(fs.readFileSync(breaker, "utf-8")).pid, 999);
  } finally {
    f.cleanup();
  }
});

// SECTION: Windows transient contention

const TRANSIENT_CODES = ["EPERM", "EACCES", "EBUSY"];

const FOREIGN_HOLDER = JSON.stringify({
  pid: 99,
  host: "foreign",
  at: "now",
  tool: "test",
});

const pretendOs = (osId: NodeJS.Platform) => {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: osId });

  return () => {
    if (original) {
      Object.defineProperty(process, "platform", original);
    }
  };
};

const codeError = (code: string) =>
  Object.assign(new Error(`${code}: injected`), { code });

/** Makes `fs.readFileSync` throw `code` for `target` while `active()` holds; other calls reach the real function. */
const refuseRead = (
  t: TestContext,
  target: string,
  code: string,
  active: () => boolean
) => {
  const original = fs.readFileSync;

  return t.mock.method(
    fs,
    "readFileSync",
    (...args: Parameters<typeof fs.readFileSync>) => {
      if (args[0] === target && active()) {
        throw codeError(code);
      }

      return original(...args);
    }
  );
};

/** Makes `fs.writeFileSync` (the exclusive create) throw `code` for `target` while `active()` holds. */
const refuseWrite = (
  t: TestContext,
  target: string,
  code: string,
  active: () => boolean
) => {
  const original = fs.writeFileSync;

  return t.mock.method(
    fs,
    "writeFileSync",
    (...args: Parameters<typeof fs.writeFileSync>) => {
      if (args[0] === target && active()) {
        throw codeError(code);
      }

      original(...args);
    }
  );
};

for (const code of TRANSIENT_CODES) {
  test(`${code} on lock read keeps a contender waiting until the holder releases, then acquires`, async (t) => {
    const f = sessionFixture({ memory: true });
    const restoreOs = pretendOs("win32");

    try {
      const lock = path.join(f.session, ".state", "lock");
      fs.mkdirSync(path.dirname(lock));
      fs.writeFileSync(lock, FOREIGN_HOLDER);
      f.deps.isAlive = () => true;
      let reads = 0;

      refuseRead(t, lock, code, () => {
        reads += 1;

        return reads <= 3;
      });

      f.deps.sleep = async (ms) => {
        await Promise.resolve();
        f.sleeps.push(ms);
        fs.rmSync(lock, { force: true });
      };

      assert.equal(
        // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
        await withLockFile(lock, "test", f.deps, 10_000, async () => "ran"),
        "ran"
      );
      assert.ok(f.sleeps.length >= 1);
    } finally {
      restoreOs();
      f.cleanup();
    }
  });

  test(`${code} on every lock read ends in lock-held after the wait`, async (t) => {
    const f = sessionFixture({ memory: true });
    const restoreOs = pretendOs("win32");

    try {
      const lock = path.join(f.session, ".state", "lock");
      fs.mkdirSync(path.dirname(lock));
      fs.writeFileSync(lock, FOREIGN_HOLDER);
      f.deps.isAlive = () => true;
      refuseRead(t, lock, code, () => true);
      await assert.rejects(
        // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
        withLockFile(lock, "test", f.deps, 300, async () => "ran"),
        { exit: 3, reason: "lock-held" }
      );
      assert.equal(
        f.sleeps.reduce((a, b) => a + b, 0),
        300
      );
    } finally {
      restoreOs();
      f.cleanup();
    }
  });

  test(`${code} on exclusive create waits then acquires, or ends in lock-held`, async (t) => {
    const f = sessionFixture({ memory: true });
    const restoreOs = pretendOs("win32");

    try {
      const lock = path.join(f.session, ".state", "lock");
      fs.mkdirSync(path.dirname(lock));
      let failures = 2;

      refuseWrite(t, lock, code, () => {
        failures -= 1;

        return failures >= 0;
      });

      assert.equal(
        // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
        await withLockFile(lock, "test", f.deps, 10_000, async () => "ran"),
        "ran"
      );
      assert.deepEqual(f.sleeps, [100, 100]);
      assert.equal(fs.existsSync(lock), false);
      failures = Infinity;
      f.sleeps.length = 0;
      await assert.rejects(
        // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
        withLockFile(lock, "test", f.deps, 300, async () => "ran"),
        { exit: 3, reason: "lock-held" }
      );
      assert.equal(
        f.sleeps.reduce((a, b) => a + b, 0),
        300
      );
    } finally {
      restoreOs();
      f.cleanup();
    }
  });

  test(`${code} while the owner reads its lock at release still removes the lock`, async (t) => {
    const f = sessionFixture({ memory: true });
    const restoreOs = pretendOs("win32");

    try {
      const lock = path.join(f.session, ".state", "lock");
      fs.mkdirSync(path.dirname(lock));
      let armed = false;
      let failures = 2;

      refuseRead(t, lock, code, () => {
        if (!armed) {
          return false;
        }

        failures -= 1;

        return failures >= 0;
      });

      await withLockFile(lock, "test", f.deps, 10_000, async () => {
        await Promise.resolve();
        armed = true;
      });
      assert.equal(fs.existsSync(lock), false);
      assert.deepEqual(f.sleeps, [100, 100]);
    } finally {
      restoreOs();
      f.cleanup();
    }
  });

  test(`${code} at release of a waitMs 0 lock retries and removes the lock`, async (t) => {
    const f = sessionFixture({ memory: true });
    const restoreOs = pretendOs("win32");

    try {
      const lock = path.join(f.session, ".state", "lock");
      fs.mkdirSync(path.dirname(lock));
      let armed = false;
      let failures = 2;

      refuseRead(t, lock, code, () => {
        if (!armed) {
          return false;
        }

        failures -= 1;

        return failures >= 0;
      });

      await withLockFile(lock, "test", f.deps, 0, async () => {
        await Promise.resolve();
        armed = true;
      });
      assert.equal(fs.existsSync(lock), false);
      assert.deepEqual(f.sleeps, [100, 100]);
    } finally {
      restoreOs();
      f.cleanup();
    }
  });
}

for (const [osId, code] of [
  ["win32", "EIO"],
  ["linux", "EPERM"],
] as const) {
  test(`${code} on lock read on ${osId} is not contention and still throws`, async (t) => {
    const f = sessionFixture();
    const restoreOs = pretendOs(osId);

    try {
      const lock = path.join(f.session, ".state", "lock");
      fs.mkdirSync(path.dirname(lock));
      fs.writeFileSync(lock, FOREIGN_HOLDER);
      f.deps.isAlive = () => true;
      refuseRead(t, lock, code, () => true);
      await assert.rejects(
        // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
        withLockFile(lock, "test", f.deps, 300, async () => 1),
        { code }
      );
      assert.deepEqual(f.sleeps, []);
    } finally {
      restoreOs();
      f.cleanup();
    }
  });
}
