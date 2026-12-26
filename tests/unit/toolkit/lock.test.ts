import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { TestContext } from "node:test";
import { test } from "node:test";

import { writeDb } from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { withLockFile } from "../../../skills/dispatch/scripts/toolkit/lock.ts";
import { pretendOs } from "../../helpers/host-os.ts";
import { expectCall } from "../../helpers/session-call.ts";
import { sessionFixture } from "../../helpers/session-world.ts";

test("lock file creates parents refuses a live owner and reclaims a dead owner", async () => {
  const f = sessionFixture({ memory: true });

  const file = path.join(f.root, ".git", "dispatch-deliver.lock");
  assert.equal(await withLockFile(file, f.deps, 0, async () => 7), 7);
  assert.equal(fs.existsSync(file), false);
  fs.writeFileSync(
    file,
    JSON.stringify({ pid: 99, host: f.deps.host, at: "now" })
  );
  f.deps.isAlive = () => true;
  await assert.rejects(
    withLockFile(file, f.deps, 0, async () => {
      throw new Error("launched");
    }),
    { exit: 3, reason: "lock-held" }
  );
  assert.deepEqual(f.sleeps, []);
  f.deps.isAlive = () => false;
  assert.equal(
    await withLockFile(file, f.deps, 0, async () => fs.existsSync(file)),
    true
  );
  assert.equal(fs.existsSync(file), false);
});

test("a ledger append waits 10 s for a live session owner and records the takeover of a dead one", async () => {
  const f = sessionFixture({ memory: true });

  const input = f.artifact(
    "r.json",
    JSON.stringify({
      kind: "note",
      key: "a",
      by: "tool",
      data: { text: "ok" },
    })
  );

  const run = async (exit: number) =>
    await expectCall(f, exit, ["ledger", "append", input]);

  writeDb(f.session, (tx) => {
    tx.prepare(
      "INSERT INTO leases(name, pid, host, at) VALUES ('session', 99, ?, 'now')"
    ).run(f.deps.host);
  });
  f.deps.isAlive = () => true;
  const { output } = await run(3);
  assert.equal(output.reason, "lock-held");
  assert.equal(
    f.sleeps.reduce((a, b) => a + b, 0),
    10_000
  );

  f.deps.isAlive = () => false;
  await run(0);
  assert.deepEqual(
    foldLedger(f.session).records.map((row) => row.key),
    [`stale-lock:${f.deps.host}:99:now`, "a"]
  );
});

// SECTION: Windows transient contention

const FOREIGN_HOLDER = JSON.stringify({
  pid: 99,
  host: "foreign",
  at: "now",
});

const codeError = (code: string) =>
  Object.assign(new Error(`${code}: injected`), { code });

const refuseRead = (
  t: TestContext,
  target: string,
  code: string,
  active = () => true
) => {
  const original = fs.readFileSync;

  t.mock.method(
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

const refuseCreate = (t: TestContext, target: string, active = () => true) => {
  const original = fs.writeFileSync;

  t.mock.method(
    fs,
    "writeFileSync",
    (...args: Parameters<typeof fs.writeFileSync>) => {
      if (args[0] === target && active()) {
        throw codeError("EPERM");
      }

      original(...args);
    }
  );
};

const firstTimes = (times: number) => {
  let left = times;

  return () => {
    left -= 1;

    return left >= 0;
  };
};

const onOs = async (
  osId: "win32" | "linux",
  body: (f: ReturnType<typeof sessionFixture>, lock: string) => Promise<void>
) => {
  const f = sessionFixture({ memory: true });
  const restoreOs = pretendOs(osId);

  try {
    const lock = path.join(f.session, ".state", "test.lock");
    fs.mkdirSync(path.dirname(lock));
    f.deps.isAlive = () => true;
    await body(f, lock);
  } finally {
    restoreOs();
  }
};

test("a transient read refusal keeps a contender waiting until the holder releases, then acquires", async (t) => {
  for (const code of ["EPERM", "EACCES", "EBUSY"]) {
    await t.test(code, async (st) => {
      await onOs("win32", async (f, lock) => {
        fs.writeFileSync(lock, FOREIGN_HOLDER);
        refuseRead(st, lock, code, firstTimes(3));
        f.deps.sleep = async (ms) => {
          await Promise.resolve();
          f.sleeps.push(ms);
          fs.rmSync(lock, { force: true });
        };

        assert.equal(
          await withLockFile(lock, f.deps, 10_000, async () => "ran"),
          "ran"
        );
        assert.deepEqual(f.sleeps, [100]);
      });
    });
  }
});

test("a transient read refusal on every lock read ends in lock-held after the wait", async (t) => {
  await onOs("win32", async (f, lock) => {
    fs.writeFileSync(lock, FOREIGN_HOLDER);
    refuseRead(t, lock, "EPERM");
    await assert.rejects(
      withLockFile(lock, f.deps, 300, async () => "ran"),
      { exit: 3, reason: "lock-held" }
    );
    assert.deepEqual(f.sleeps, [100, 100, 100]);
  });
});

test("a transient exclusive-create refusal waits, then acquires", async (t) => {
  await onOs("win32", async (f, lock) => {
    refuseCreate(t, lock, firstTimes(2));
    assert.equal(
      await withLockFile(lock, f.deps, 10_000, async () => "ran"),
      "ran"
    );
    assert.deepEqual(f.sleeps, [100, 100]);
  });
});

test("an exclusive-create refusal that lasts ends in lock-held after the wait", async (t) => {
  await onOs("win32", async (f, lock) => {
    refuseCreate(t, lock);
    await assert.rejects(
      withLockFile(lock, f.deps, 300, async () => "ran"),
      { exit: 3, reason: "lock-held" }
    );
    assert.deepEqual(f.sleeps, [100, 100, 100]);
  });
});

test("a transient read refusal at release still removes the lock, also when the claim may not wait", async (t) => {
  await onOs("win32", async (f, lock) => {
    await withLockFile(lock, f.deps, 0, async () => {
      await Promise.resolve();
      refuseRead(t, lock, "EPERM", firstTimes(2));
    });
    assert.equal(fs.existsSync(lock), false);
    assert.deepEqual(f.sleeps, [100, 100]);
  });
});

test("a non-contention read error still throws without waiting", async (t) => {
  for (const [osId, code] of [
    ["win32", "EIO"],
    ["linux", "EPERM"],
  ] as const) {
    await t.test(`${code} on ${osId}`, async (st) => {
      await onOs(osId, async (f, lock) => {
        fs.writeFileSync(lock, FOREIGN_HOLDER);
        refuseRead(st, lock, code);
        await assert.rejects(
          withLockFile(lock, f.deps, 300, async () => 1),
          { code }
        );
        assert.deepEqual(f.sleeps, []);
      });
    });
  }
});
