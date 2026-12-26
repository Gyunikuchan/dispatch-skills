import {
  acquireLockFile,
  isDead,
  releaseRetrying,
  waiter,
} from "../lib/lock-file.ts";
import type { LockPorts, ProcessRef } from "../lib/lock-file.ts";
import { writeDb } from "../lib/session-db.ts";
import { ToolError } from "../lib/tool-error.ts";

export interface LockOwner extends ProcessRef {
  at: string;
}

export interface LockDeps extends LockPorts {
  pid: number;
}

export const LOCK_WAIT_MS = 10_000;

const ownerOf = (deps: LockDeps): LockOwner => ({
  pid: deps.pid,
  host: deps.host,
  at: new Date(deps.clock()).toISOString(),
});

export const withLockFile = async <T>(
  lock: string,
  deps: LockDeps,
  waitMs: number,
  fn: () => Promise<T>
) => {
  const wait = waiter(deps, waitMs);

  const release = await acquireLockFile(
    lock,
    ownerOf(deps),
    deps,
    async ({ file, owner }) => {
      if (!(await wait())) {
        throw new ToolError(
          "lock-held",
          owner
            ? `lock held by pid ${owner.pid} on ${owner.host}`
            : `lock holder unreadable at ${file}`
        );
      }
    }
  );

  try {
    return await fn();
  } finally {
    await release();
  }
};

// SECTION: session database leases

const isLockHeld = (error: unknown) =>
  error instanceof ToolError && error.reason === "lock-held";

/** `previous` is the dead owner on takeover or the live holder on refusal. */
const claimLease = (
  session: string,
  name: string,
  ours: LockOwner,
  deps: LockDeps
) =>
  writeDb(session, (db) => {
    const row = db
      .prepare("SELECT pid, host, at FROM leases WHERE name = ?")
      .get(name);

    const holder = row
      ? {
          pid: Number(row["pid"]),
          host: String(row["host"]),
          at: String(row["at"]),
        }
      : null;

    if (holder && !isDead(holder, deps)) {
      return { acquired: false, previous: holder };
    }

    db.prepare(
      "INSERT OR REPLACE INTO leases(name, pid, host, at) VALUES (?, ?, ?, ?)"
    ).run(name, ours.pid, ours.host, ours.at);

    return { acquired: true, previous: holder };
  });

const releaseLease = async (
  session: string,
  name: string,
  ours: LockOwner,
  deps: LockDeps
) => {
  await releaseRetrying(deps, isLockHeld, () => {
    writeDb(session, (db) => {
      db.prepare(
        "DELETE FROM leases WHERE name = ? AND pid = ? AND host = ? AND at = ?"
      ).run(name, ours.pid, ours.host, ours.at);
    });
  });
};

/** `fn` runs with no transaction open. */
export const withLease = async <T>(
  session: string,
  name: string,
  deps: LockDeps,
  waitMs: number,
  fn: (broken: LockOwner | null) => Promise<T>
) => {
  const ours = ownerOf(deps);
  const wait = waiter(deps, waitMs);
  let holder: LockOwner | null = null;
  let broken: LockOwner | null = null;

  while (true) {
    try {
      const { acquired, previous } = claimLease(session, name, ours, deps);

      if (acquired) {
        broken = previous;
        break;
      }

      holder = previous;
    } catch (error) {
      if (!isLockHeld(error)) {
        throw error;
      }
    }

    // oxlint-disable-next-line eslint/no-await-in-loop -- each try follows the wait before it.
    if (!(await wait())) {
      throw new ToolError(
        "lock-held",
        holder
          ? `lease ${name} held by pid ${holder.pid} on ${holder.host}`
          : `lease ${name} busy`
      );
    }
  }

  try {
    return await fn(broken);
  } finally {
    await releaseLease(session, name, ours, deps);
  }
};
