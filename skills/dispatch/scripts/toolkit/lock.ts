import fs from "node:fs";
import path from "node:path";

import { isSharingRefusal, nodeErrorCode } from "../lib/fs-ext.ts";
import { isNonBlank, isRecord } from "../lib/json.ts";
import { readTextIfPresent } from "../lib/node-fs-ext.ts";
import { hostOsOf } from "../lib/platform.ts";
import { writeDb } from "../lib/session-db.ts";
import { ToolError } from "./output.ts";

export interface LockOwner {
  pid: number;
  host: string;
  at: string;
}

export interface LockDeps {
  pid: number;
  host: string;
  clock: () => number;
  sleep: (ms: number) => Promise<void>;
  isAlive: (pid: number) => boolean;
  hostOs?: NodeJS.Platform;
}

// The session lease wait; release also waits this long, whatever the acquisition `waitMs`.
export const LOCK_WAIT_MS = 10_000;

/** A wait of at most `waitMs`: each call sleeps before the next try, or answers false once the time is over. */
const waiter = (deps: LockDeps, waitMs: number) => {
  const start = deps.clock();
  let waited = 0;

  return async () => {
    if (waited >= waitMs || deps.clock() - start >= waitMs) {
      return false;
    }

    await deps.sleep(100);
    waited += 100;

    return true;
  };
};

/** Retries `remove` while another process blocks it, within `LOCK_WAIT_MS`, so a lock is never stranded. */
const release = async (
  deps: LockDeps,
  isBlocked: (error: unknown) => boolean,
  remove: () => void
) => {
  const wait = waiter(deps, LOCK_WAIT_MS);

  while (true) {
    try {
      remove();

      return;
    } catch (error) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- retries are sequential by design.
      if (!isBlocked(error) || !(await wait())) {
        throw error;
      }
    }
  }
};

const ownerOf = (deps: LockDeps): LockOwner => ({
  pid: deps.pid,
  host: deps.host,
  at: new Date(deps.clock()).toISOString(),
});

/** Whether `owner` is a process of this host that no longer runs; another host's process cannot be checked. */
const isDead = (owner: LockOwner, deps: LockDeps) =>
  owner.host === deps.host && !deps.isAlive(owner.pid);

// SECTION: lock file

// A Windows sharing refusal on read or exclusive create means another process holds the file, so the contender polls again.
const transient = (error: unknown, deps: LockDeps) =>
  isSharingRefusal(error, hostOsOf(deps));

/** A transient refusal reads as not-yet-readable (`null`) so the wait loop polls again. */
const read = (file: string, deps: LockDeps) => {
  try {
    return readTextIfPresent(file);
  } catch (error) {
    if (transient(error, deps)) {
      return null;
    }

    throw error;
  }
};

const releaseFile = async (file: string, bytes: string, deps: LockDeps) => {
  await release(
    deps,
    (error) => transient(error, deps),
    () => {
      if (readTextIfPresent(file) === bytes) {
        fs.unlinkSync(file);
      }
    }
  );
};

const isLockOwner = (value: unknown): value is LockOwner =>
  isRecord(value) &&
  typeof value["pid"] === "number" &&
  Number.isSafeInteger(value["pid"]) &&
  value["pid"] > 0 &&
  isNonBlank(value["host"]) &&
  isNonBlank(value["at"]);

const owner = (bytes: string) => {
  try {
    const value: unknown = JSON.parse(bytes);

    return isLockOwner(value) ? value : null;
  } catch {
    return null;
  }
};

const create = (file: string, bytes: string, deps: LockDeps) => {
  try {
    fs.writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });

    return true;
  } catch (error) {
    if (nodeErrorCode(error) === "EEXIST" || transient(error, deps)) {
      return false;
    }

    throw error;
  }
};

// Breaker slots are `lock.break`, `lock.break.1`, ... A breaker that died mid-break never removes its slot, so contenders
// skip dead slots instead of deleting them; removing one could displace a live breaker that replaced it.
const activeBreaker = (breaker: string, deps: LockDeps) => {
  for (let n = 0; ; n += 1) {
    const file = n === 0 ? breaker : `${breaker}.${n}`;
    const bytes = read(file, deps);
    const dead = bytes === null ? null : owner(bytes);

    if (dead && isDead(dead, deps)) {
      continue;
    }

    return { file, bytes };
  }
};

// oxlint-disable-next-line eslint/complexity -- acquisition branches per breaker slot, stale-owner liveness, and deadline retry.
export const withLockFile = async <T>(
  lock: string,
  deps: LockDeps,
  waitMs: number,
  fn: () => Promise<T>
) => {
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const breaker = `${lock}.break`;

  const ours = JSON.stringify(ownerOf(deps));
  const wait = waiter(deps, waitMs);

  while (true) {
    const slot = activeBreaker(breaker, deps);
    let held = slot.bytes ?? read(lock, deps);

    if (slot.bytes === null && held === null && create(lock, ours, deps)) {
      break;
    }

    if (slot.bytes === null && held !== null) {
      const stale = owner(held);

      if (stale && isDead(stale, deps) && create(slot.file, ours, deps)) {
        try {
          if (read(lock, deps) === held) {
            fs.unlinkSync(lock);

            if (create(lock, ours, deps)) {
              break;
            }
          }
        } finally {
          // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
          await releaseFile(slot.file, ours, deps);
        }
      }
    }

    const current = activeBreaker(breaker, deps);
    held = current.bytes ?? read(lock, deps) ?? held;

    // oxlint-disable-next-line eslint/no-await-in-loop -- each try follows the wait before it.
    if (!(await wait())) {
      const holder = owner(held ?? "");
      const file = current.bytes === null ? lock : current.file;
      throw new ToolError(
        3,
        "lock-held",
        holder
          ? `lock held by pid ${holder.pid} on ${holder.host}`
          : `lock holder unreadable at ${file}`
      );
    }
  }

  try {
    return await fn();
  } finally {
    await releaseFile(lock, ours, deps);
  }
};

// SECTION: session database leases

const isLockHeld = (error: unknown) =>
  error instanceof ToolError && error.reason === "lock-held";

/** One claim attempt in one transaction: a free or same-host dead-owner lease becomes ours; `previous` is the row it found, the dead owner on takeover or the live holder on refusal. */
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

/** Deletes the lease row only while it still names `ours`. */
const releaseLease = async (
  session: string,
  name: string,
  ours: LockOwner,
  deps: LockDeps
) => {
  await release(deps, isLockHeld, () => {
    writeDb(session, (db) => {
      db.prepare(
        "DELETE FROM leases WHERE name = ? AND pid = ? AND host = ? AND at = ?"
      ).run(name, ours.pid, ours.host, ours.at);
    });
  });
};

/** Serializes a long section across processes with a lease row in the session database; `fn` runs with no transaction open. */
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
        3,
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
