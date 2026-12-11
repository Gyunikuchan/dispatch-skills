import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { isSharingRefusal, nodeErrorCode } from "../lib/fs-ext.ts";
import { isNonBlank, isRecord } from "../lib/json.ts";
import { hostOsOf } from "../lib/platform.ts";
import { writeDb } from "../lib/session-db.ts";
import { statePath } from "../lib/session-paths.ts";
import { ToolError } from "./output.ts";

interface LockOwner {
  pid: number;
  host: string;
  at: string;
  tool?: string;
}

export interface LockDeps {
  pid: number;
  host: string;
  clock: () => number;
  sleep: (ms: number) => Promise<void>;
  isAlive: (pid: number) => boolean;
  hostOs?: NodeJS.Platform;
}

// The session lock bound; release also waits this long, whatever the acquisition `waitMs`.
const LOCK_WAIT_MS = 10_000;

// A Windows sharing refusal on read or exclusive create means another process holds the file, so the contender polls again.
const transient = (error: unknown, deps: LockDeps) =>
  isSharingRefusal(error, hostOsOf(deps));

const readExact = (file: string) => {
  try {
    return fs.readFileSync(file, "utf-8");
  } catch (error) {
    if (nodeErrorCode(error) === "ENOENT") {
      return null;
    }

    throw error;
  }
};

/** A transient refusal reads as not-yet-readable (`null`) so the wait loop polls again. */
const read = (file: string, deps: LockDeps) => {
  try {
    return readExact(file);
  } catch (error) {
    if (transient(error, deps)) {
      return null;
    }

    throw error;
  }
};

/** Removes `file` when it holds `bytes`; a transient refusal retries within `LOCK_WAIT_MS` so a lock is never stranded. */
const release = async (file: string, bytes: string, deps: LockDeps) => {
  for (let waited = 0; ; waited += 100) {
    try {
      if (readExact(file) === bytes) {
        fs.unlinkSync(file);
      }

      return;
    } catch (error) {
      if (!transient(error, deps) || waited >= LOCK_WAIT_MS) {
        throw error;
      }
    }

    // oxlint-disable-next-line eslint/no-await-in-loop -- retries are sequential by design.
    await deps.sleep(100);
  }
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

    if (dead && dead.host === deps.host && !deps.isAlive(dead.pid)) {
      continue;
    }

    return { file, bytes };
  }
};

export const withLock = async <T>(
  session: string,
  tool: string,
  deps: LockDeps,
  fn: (broken: LockOwner | null) => Promise<T>
) =>
  await withLockFile(statePath(session, "lock"), tool, deps, LOCK_WAIT_MS, fn);

// oxlint-disable-next-line eslint/complexity -- acquisition branches per breaker slot, stale-owner liveness, and deadline retry.
export const withLockFile = async <T>(
  lock: string,
  tool: string,
  deps: LockDeps,
  waitMs: number,
  fn: (broken: LockOwner | null) => Promise<T>
) => {
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const breaker = `${lock}.break`;

  const ours = JSON.stringify({
    pid: deps.pid,
    host: deps.host,
    at: new Date(deps.clock()).toISOString(),
    tool,
  });

  const start = deps.clock();
  let waited = 0;
  let broken: LockOwner | null = null;

  while (true) {
    const slot = activeBreaker(breaker, deps);
    let held = slot.bytes ?? read(lock, deps);

    if (slot.bytes === null && held === null && create(lock, ours, deps)) {
      break;
    }

    if (slot.bytes === null && held !== null) {
      const stale = owner(held);

      if (
        stale &&
        stale.host === deps.host &&
        !deps.isAlive(stale.pid) &&
        create(slot.file, ours, deps)
      ) {
        try {
          if (read(lock, deps) === held) {
            fs.unlinkSync(lock);

            if (create(lock, ours, deps)) {
              broken = stale;
              break;
            }
          }
        } finally {
          // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
          await release(slot.file, ours, deps);
        }
      }
    }

    const current = activeBreaker(breaker, deps);
    held = current.bytes ?? read(lock, deps) ?? held;

    if (waited >= waitMs || deps.clock() - start >= waitMs) {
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

    // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
    await deps.sleep(100);
    waited += 100;
  }

  try {
    return await fn(broken);
  } finally {
    await release(lock, ours, deps);
  }
};

// SECTION: session database leases

export interface LeaseOwner {
  pid: number;
  host: string;
  at: string;
}

const isLockHeld = (error: unknown) =>
  error instanceof ToolError && error.reason === "lock-held";

const leaseRow = (db: DatabaseSync, name: string) => {
  const row = db
    .prepare("SELECT pid, host, at FROM leases WHERE name = ?")
    .get(name);

  return row
    ? {
        pid: Number(row["pid"]),
        host: String(row["host"]),
        at: String(row["at"]),
      }
    : null;
};

/** One claim attempt in one transaction: a free or same-host dead-owner lease becomes ours; `previous` is the row it found, the dead owner on takeover or the live holder on refusal. */
const claimLease = (
  session: string,
  name: string,
  ours: LeaseOwner,
  deps: LockDeps
) =>
  writeDb(session, (db) => {
    const holder = leaseRow(db, name);

    if (holder && !(holder.host === deps.host && !deps.isAlive(holder.pid))) {
      return { acquired: false, previous: holder };
    }

    db.prepare(
      "INSERT OR REPLACE INTO leases(name, pid, host, at) VALUES (?, ?, ?, ?)"
    ).run(name, ours.pid, ours.host, ours.at);

    return { acquired: true, previous: holder };
  });

/** Deletes the lease row only while it still names `ours`; a busy refusal retries within `LOCK_WAIT_MS` so a lease is never stranded. */
const releaseLease = async (
  session: string,
  name: string,
  ours: LeaseOwner,
  deps: LockDeps
) => {
  const start = deps.clock();

  for (let waited = 0; ; waited += 100) {
    try {
      writeDb(session, (db) => {
        db.prepare(
          "DELETE FROM leases WHERE name = ? AND pid = ? AND host = ? AND at = ?"
        ).run(name, ours.pid, ours.host, ours.at);
      });

      return;
    } catch (error) {
      if (
        !isLockHeld(error) ||
        waited >= LOCK_WAIT_MS ||
        deps.clock() - start >= LOCK_WAIT_MS
      ) {
        throw error;
      }
    }

    // oxlint-disable-next-line eslint/no-await-in-loop -- retries are sequential by design.
    await deps.sleep(100);
  }
};

/** Serializes a long section across processes with a lease row in the session database; `fn` runs with no transaction open. */
export const withLease = async <T>(
  session: string,
  name: string,
  deps: LockDeps,
  waitMs: number,
  fn: (broken: LeaseOwner | null) => Promise<T>
) => {
  const ours: LeaseOwner = {
    pid: deps.pid,
    host: deps.host,
    at: new Date(deps.clock()).toISOString(),
  };

  const start = deps.clock();
  let waited = 0;
  let holder: LeaseOwner | null = null;
  let broken: LeaseOwner | null = null;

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

    if (waited >= waitMs || deps.clock() - start >= waitMs) {
      throw new ToolError(
        3,
        "lock-held",
        holder
          ? `lease ${name} held by pid ${holder.pid} on ${holder.host}`
          : `lease ${name} busy`
      );
    }

    // oxlint-disable-next-line eslint/no-await-in-loop -- iterations share mutable orchestration state and control flow; sequential execution is by design.
    await deps.sleep(100);
    waited += 100;
  }

  try {
    return await fn(broken);
  } finally {
    await releaseLease(session, name, ours, deps);
  }
};
