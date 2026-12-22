import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { TestContext } from "node:test";
import { test } from "node:test";

import { writeDb } from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { withLockFile } from "../../../skills/dispatch/scripts/toolkit/lock.ts";
import { leaseNames, sessionFixture } from "./helpers/session.ts";

test("lock file creates parents refuses a live owner and reclaims a dead owner", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const file = path.join(f.root, ".git", "dispatch-deliver.lock");
    assert.equal(
      // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
      await withLockFile(file, "worktree deliver", f.deps, 0, async () => 7),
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
      withLockFile(file, "worktree deliver", f.deps, 0, async () => {
        throw new Error("launched");
      }),
      { exit: 3, reason: "lock-held" }
    );
    assert.deepEqual(f.sleeps, []);
    f.deps.isAlive = () => false;
    assert.equal(
      await withLockFile(
        file,
        "worktree deliver",
        f.deps,
        0,
        // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
        async () => fs.existsSync(file)
      ),
      true
    );
    assert.equal(fs.existsSync(file), false);
  } finally {
    f.cleanup();
  }
});

test("session lease waits refuses reclaims and releases on failure", async () => {
  const f = sessionFixture({ memory: true });

  try {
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

    const plant = (pid: number, host: string) => {
      writeDb(f.session, (tx) => {
        tx.prepare(
          "INSERT OR REPLACE INTO leases(name, pid, host, at) VALUES ('session', ?, ?, 'now')"
        ).run(pid, host);
      });
    };

    f.deps.isAlive = () => true;
    plant(99, f.deps.host);
    assert.equal(await run(), 3);
    assert.equal(
      f.sleeps.reduce((a, b) => a + b, 0),
      10_000
    );
    assert.match(f.output().summary, /99/u);
    assert.deepEqual(leaseNames(f.session), ["session"]);
    f.deps.isAlive = () => false;
    assert.equal(await run(), 0);
    assert.deepEqual(leaseNames(f.session), []);

    const records = foldLedger(f.session).records.map((row) => [
      row.by,
      row.key,
    ]);

    assert.deepEqual(records, [
      ["tool", `stale-lock:${f.deps.host}:99:now`],
      ["tool", "a"],
    ]);
    fs.writeFileSync(input, '{"kind":"bad"}');
    assert.equal(await run(), 1);
    assert.deepEqual(leaseNames(f.session), []);
    plant(99, "foreign");
    assert.equal(await run(), 3);
    assert.deepEqual(leaseNames(f.session), ["session"]);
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

test("a transient read refusal keeps a contender waiting until the holder releases, then acquires", async (t) => {
  for (const code of TRANSIENT_CODES) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- subtests run in order against one mocked fs.
    await t.test(code, async (st) => {
      const f = sessionFixture({ memory: true });
      const restoreOs = pretendOs("win32");

      try {
        const lock = path.join(f.session, ".state", "test.lock");
        fs.mkdirSync(path.dirname(lock));
        fs.writeFileSync(lock, FOREIGN_HOLDER);
        f.deps.isAlive = () => true;
        let reads = 0;

        refuseRead(st, lock, code, () => {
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
          "ran",
          `${code}: contender should acquire after the holder released`
        );
        assert.deepEqual(
          f.sleeps,
          [100],
          `${code}: one wait, taken while the holder still held the lock`
        );
      } finally {
        restoreOs();
        f.cleanup();
      }
    });
  }
});

test("a transient read refusal on every lock read ends in lock-held after the wait", async (t) => {
  for (const code of TRANSIENT_CODES) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- subtests run in order against one mocked fs.
    await t.test(code, async (st) => {
      const f = sessionFixture({ memory: true });
      const restoreOs = pretendOs("win32");

      try {
        const lock = path.join(f.session, ".state", "test.lock");
        fs.mkdirSync(path.dirname(lock));
        fs.writeFileSync(lock, FOREIGN_HOLDER);
        f.deps.isAlive = () => true;
        refuseRead(st, lock, code, () => true);
        await assert.rejects(
          // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
          withLockFile(lock, "test", f.deps, 300, async () => "ran"),
          { exit: 3, reason: "lock-held" },
          `${code}: every read refused should end in lock-held`
        );
        assert.equal(
          f.sleeps.reduce((a, b) => a + b, 0),
          300,
          `${code}: the wait should total the 300 ms bound`
        );
      } finally {
        restoreOs();
        f.cleanup();
      }
    });
  }
});

test("a transient exclusive-create refusal waits then acquires, or ends in lock-held", async (t) => {
  for (const code of TRANSIENT_CODES) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- subtests run in order against one mocked fs.
    await t.test(code, async (st) => {
      const f = sessionFixture({ memory: true });
      const restoreOs = pretendOs("win32");

      try {
        const lock = path.join(f.session, ".state", "test.lock");
        fs.mkdirSync(path.dirname(lock));
        let failures = 2;

        refuseWrite(st, lock, code, () => {
          failures -= 1;

          return failures >= 0;
        });

        assert.equal(
          // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
          await withLockFile(lock, "test", f.deps, 10_000, async () => "ran"),
          "ran",
          `${code}: two refused creates should then acquire`
        );
        assert.deepEqual(f.sleeps, [100, 100], `${code}: two waits`);
        assert.equal(fs.existsSync(lock), false, `${code}: lock released`);
        failures = Infinity;
        f.sleeps.length = 0;
        await assert.rejects(
          // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
          withLockFile(lock, "test", f.deps, 300, async () => "ran"),
          { exit: 3, reason: "lock-held" },
          `${code}: every create refused should end in lock-held`
        );
        assert.equal(
          f.sleeps.reduce((a, b) => a + b, 0),
          300,
          `${code}: the wait should total the 300 ms bound`
        );
      } finally {
        restoreOs();
        f.cleanup();
      }
    });
  }
});

for (const waitMs of [10_000, 0]) {
  test(`a transient read refusal at release still removes the lock when waitMs is ${waitMs}`, async (t) => {
    for (const code of TRANSIENT_CODES) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- subtests run in order against one mocked fs.
      await t.test(code, async (st) => {
        const f = sessionFixture({ memory: true });
        const restoreOs = pretendOs("win32");

        try {
          const lock = path.join(f.session, ".state", "test.lock");
          fs.mkdirSync(path.dirname(lock));
          let armed = false;
          let failures = 2;

          refuseRead(st, lock, code, () => {
            if (!armed) {
              return false;
            }

            failures -= 1;

            return failures >= 0;
          });

          await withLockFile(lock, "test", f.deps, waitMs, async () => {
            await Promise.resolve();
            armed = true;
          });
          assert.equal(
            fs.existsSync(lock),
            false,
            `${code}: lock should be removed after release retries`
          );
          assert.deepEqual(
            f.sleeps,
            [100, 100],
            `${code}: two release retries`
          );
        } finally {
          restoreOs();
          f.cleanup();
        }
      });
    }
  });
}

test("a non-contention read error still throws without waiting", async (t) => {
  for (const [osId, code] of [
    ["win32", "EIO"],
    ["linux", "EPERM"],
  ] as const) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- subtests run in order against one mocked fs.
    await t.test(`${code} on ${osId}`, async (st) => {
      const f = sessionFixture();
      const restoreOs = pretendOs(osId);

      try {
        const lock = path.join(f.session, ".state", "test.lock");
        fs.mkdirSync(path.dirname(lock));
        fs.writeFileSync(lock, FOREIGN_HOLDER);
        f.deps.isAlive = () => true;
        refuseRead(st, lock, code, () => true);
        await assert.rejects(
          // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
          withLockFile(lock, "test", f.deps, 300, async () => 1),
          { code },
          `${code} on ${osId}: should surface as-is, not as contention`
        );
        assert.deepEqual(f.sleeps, [], `${code} on ${osId}: no wait`);
      } finally {
        restoreOs();
        f.cleanup();
      }
    });
  }
});
