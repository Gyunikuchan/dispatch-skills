import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";

import {
  createSessionDb,
  SESSION_DB,
  setSessionDbFactory,
  writeDb,
} from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { getSqlite } from "../../../skills/dispatch/scripts/lib/sqlite.ts";
import { withLease } from "../../../skills/dispatch/scripts/toolkit/lock.ts";
import type {
  LeaseOwner,
  LockDeps,
} from "../../../skills/dispatch/scripts/toolkit/lock.ts";
import {
  impatientFileSessionDbFactory,
  useMemorySessionDb,
} from "../../helpers/session-db.ts";

const HOST = "host-a";
const NAME = "review";

interface Rig {
  deps: LockDeps;
  sleeps: number[];
  alive: Set<number>;
  setNow: (ms: number) => void;
}

/** Deps with a frozen clock unless `step` advances it on every read. */
const rig = (step = 0): Rig => {
  let now = 0;
  const sleeps: number[] = [];
  const alive = new Set<number>();

  return {
    sleeps,
    alive,
    setNow: (ms) => {
      now = ms;
    },
    deps: {
      pid: 1,
      host: HOST,
      clock: () => {
        const value = now;
        now += step;

        return value;
      },
      sleep: async (ms) => {
        await Promise.resolve();
        sleeps.push(ms);
      },
      isAlive: (pid) => alive.has(pid),
    },
  };
};

const seedLease = (session: string, owner: LeaseOwner) => {
  writeDb(session, (db) => {
    db.prepare(
      "INSERT OR REPLACE INTO leases(name, pid, host, at) VALUES (?, ?, ?, ?)"
    ).run(NAME, owner.pid, owner.host, owner.at);
  });
};

const leaseRows = (session: string) =>
  writeDb(session, (db) =>
    db.prepare("SELECT pid, host, at FROM leases WHERE name = ?").all(NAME)
  );

const held = async () => await Promise.resolve("done");

describe("lease on a memory database", () => {
  const session = path.join(os.tmpdir(), "lease-memory-session");
  let restore: (() => void) | null = null;

  beforeEach(() => {
    restore = useMemorySessionDb();
    createSessionDb(session, { manifest: { id: "s" } });
  });

  afterEach(() => {
    restore?.();
  });

  test("claims a free lease, runs fn with the row held and releases it", async () => {
    const { deps } = rig();

    const result = await withLease(session, NAME, deps, 0, async (broken) => {
      assert.equal(broken, null);
      assert.deepEqual(
        leaseRows(session).map((row) => ({
          pid: row["pid"],
          host: row["host"],
        })),
        [{ pid: 1, host: HOST }]
      );

      return await held();
    });

    assert.equal(result, "done");
    assert.deepEqual(leaseRows(session), []);
  });

  test("takes over a same-host dead owner and passes it as broken", async () => {
    const { deps } = rig();
    const dead = { pid: 99, host: HOST, at: "2026-01-01T00:00:00.000Z" };

    seedLease(session, dead);

    const broken = await withLease(session, NAME, deps, 0, async (value) => {
      await Promise.resolve();

      return value;
    });

    assert.deepEqual(broken, dead);
    assert.deepEqual(leaseRows(session), []);
  });

  test("refuses lock-held for a live same-host owner after bounded waits", async () => {
    const { deps, sleeps, alive } = rig();

    alive.add(99);
    seedLease(session, { pid: 99, host: HOST, at: "t" });

    await assert.rejects(withLease(session, NAME, deps, 300, held), {
      exit: 3,
      reason: "lock-held",
      message: /pid 99 on host-a/u,
    });
    assert.deepEqual(sleeps, [100, 100, 100]);
    assert.equal(leaseRows(session).length, 1);
  });

  test("refuses lock-held for a dead owner on another host, which this host cannot probe", async () => {
    const { deps, sleeps } = rig();

    seedLease(session, { pid: 99, host: "host-b", at: "t" });

    await assert.rejects(withLease(session, NAME, deps, 200, held), {
      exit: 3,
      reason: "lock-held",
      message: /pid 99 on host-b/u,
    });
    assert.deepEqual(sleeps, [100, 100]);
  });

  test("refuses a wait-0 claim after one attempt without sleeping", async () => {
    const { deps, sleeps, alive } = rig();

    alive.add(99);
    seedLease(session, { pid: 99, host: HOST, at: "t" });

    await assert.rejects(withLease(session, NAME, deps, 0, held), {
      reason: "lock-held",
    });
    assert.deepEqual(sleeps, []);
  });

  test("refuses on clock time alone when the wait count has not run out", async () => {
    const { deps, sleeps, alive } = rig(1000);

    alive.add(99);
    seedLease(session, { pid: 99, host: HOST, at: "t" });

    await assert.rejects(withLease(session, NAME, deps, 1500, held), {
      reason: "lock-held",
    });
    assert.deepEqual(sleeps, [100]);
  });

  test("release keeps a row that names another owner", async () => {
    const { deps } = rig();
    const other = { pid: 7, host: "host-b", at: "later" };

    await withLease(session, NAME, deps, 0, async () => {
      seedLease(session, other);

      return await held();
    });

    assert.deepEqual(
      leaseRows(session).map((row) => ({ ...row })),
      [other]
    );
  });

  test("releases the lease when fn rejects", async () => {
    const { deps } = rig();

    await assert.rejects(
      withLease(session, NAME, deps, 0, async () => {
        await Promise.resolve();
        throw new Error("boom");
      }),
      { message: "boom" }
    );
    assert.deepEqual(leaseRows(session), []);
  });
});

describe("lease on a database file", () => {
  let session = "";

  beforeEach(() => {
    setSessionDbFactory(impatientFileSessionDbFactory);
    session = fs.mkdtempSync(path.join(os.tmpdir(), "lease-file-"));
  });

  afterEach(() => {
    setSessionDbFactory(null);
    fs.rmSync(session, { recursive: true, force: true });
  });

  const openHolder = () => {
    const holder = new (getSqlite().DatabaseSync)(
      path.join(session, SESSION_DB)
    );

    holder.exec("BEGIN IMMEDIATE");

    return holder;
  };

  test("refuses lock-held while another connection holds the database past the advancing clock bound", async () => {
    createSessionDb(session, { manifest: { id: "s" } });
    const { deps, sleeps } = rig(500);
    const holder = openHolder();

    try {
      await assert.rejects(withLease(session, NAME, deps, 100, held), {
        exit: 3,
        reason: "lock-held",
      });
      assert.deepEqual(sleeps, []);
    } finally {
      holder.close();
    }
  });

  test("retries a busy release after the lease was held past the lock bound", async () => {
    createSessionDb(session, { manifest: { id: "s" } });
    const { deps, sleeps, setNow } = rig(1);
    let holder: ReturnType<typeof openHolder> | null = null;

    deps.sleep = async (ms) => {
      await Promise.resolve();
      sleeps.push(ms);
      holder?.close();
      holder = null;
    };

    await withLease(session, NAME, deps, 0, async () => {
      setNow(60_000);
      holder = openHolder();

      return await held();
    });

    assert.deepEqual(sleeps, [100]);
    assert.deepEqual(leaseRows(session), []);
  });

  test("propagates state-unreadable from a file that is not a database without retrying", async () => {
    fs.writeFileSync(
      path.join(session, SESSION_DB),
      "this is not a database file, it is plain text padded beyond one header ".repeat(
        8
      )
    );

    const { deps, sleeps } = rig();

    await assert.rejects(withLease(session, NAME, deps, 5000, held), {
      exit: 2,
      reason: "state-unreadable",
    });
    assert.deepEqual(sleeps, []);
  });
});
