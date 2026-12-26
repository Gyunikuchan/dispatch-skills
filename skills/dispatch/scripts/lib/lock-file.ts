// One lock in one file: exclusive create, takeover from a dead process of this host, release only by its owner.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { isSharingRefusal, nodeErrorCode } from "./fs-ext.ts";
import { isNonBlank, isPositiveInteger, isRecord } from "./json.ts";
import { readTextIfPresent } from "./node-fs-ext.ts";
import { hostOsOf } from "./platform.ts";

export interface ProcessRef {
  pid: number;
  host: string;
}

export interface LockPorts {
  host: string;
  clock: () => number;
  sleep: (ms: number) => Promise<void>;
  isAlive: (pid: number) => boolean;
  hostOs?: NodeJS.Platform;
}

const POLL_MS = 100;
const RELEASE_WAIT_MS = 10_000;

/** `other-user`: a live process that this user may not signal. */
export const pidState = (pid: number) => {
  try {
    process.kill(pid, 0);

    return "alive";
  } catch (error) {
    return nodeErrorCode(error) === "EPERM" ? "other-user" : "dead";
  }
};

export const nodeLockPorts = (): LockPorts => ({
  host: os.hostname(),
  clock: () => Date.now(),
  sleep: async (ms) => {
    await delay(ms);
  },
  isAlive: (pid) => pidState(pid) !== "dead",
});

/** A wait of at most `waitMs`: each call sleeps before the next try, or answers false once the time is over. */
export const waiter = (
  ports: Pick<LockPorts, "clock" | "sleep">,
  waitMs: number,
  pollMs = POLL_MS
) => {
  const start = ports.clock();
  let waited = 0;

  return async () => {
    if (waited >= waitMs || ports.clock() - start >= waitMs) {
      return false;
    }

    await ports.sleep(pollMs);
    waited += pollMs;

    return true;
  };
};

/** Retries `remove` while another process blocks it, whatever the acquisition wait was, so a lock is never stranded. */
export const releaseRetrying = async (
  ports: LockPorts,
  isBlocked: (error: unknown) => boolean,
  remove: () => void
) => {
  const wait = waiter(ports, RELEASE_WAIT_MS);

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

/** False for another host's process, which cannot be checked. */
export const isDead = (owner: ProcessRef, ports: LockPorts) =>
  owner.host === ports.host && !ports.isAlive(owner.pid);

// A Windows sharing refusal on read or exclusive create means another process holds the file, so the contender polls again.
const transient = (error: unknown, ports: LockPorts) =>
  isSharingRefusal(error, hostOsOf(ports));

const read = (file: string, ports: LockPorts) => {
  try {
    return readTextIfPresent(file);
  } catch (error) {
    if (transient(error, ports)) {
      return null;
    }

    throw error;
  }
};

const releaseFile = async (file: string, bytes: string, ports: LockPorts) => {
  await releaseRetrying(
    ports,
    (error) => transient(error, ports),
    () => {
      if (readTextIfPresent(file) === bytes) {
        fs.unlinkSync(file);
      }
    }
  );
};

const ownerIn = (bytes: string): ProcessRef | null => {
  try {
    const value: unknown = JSON.parse(bytes);

    return isRecord(value) &&
      isPositiveInteger(value["pid"]) &&
      isNonBlank(value["host"])
      ? { pid: value["pid"], host: value["host"] }
      : null;
  } catch {
    return null;
  }
};

const create = (file: string, bytes: string, ports: LockPorts) => {
  try {
    fs.writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });

    return true;
  } catch (error) {
    if (nodeErrorCode(error) === "EEXIST" || transient(error, ports)) {
      return false;
    }

    throw error;
  }
};

// Breaker slots are `lock.break`, `lock.break.1`, ... A breaker that died mid-break never removes its slot, so contenders
// skip dead slots instead of deleting them; removing one could displace a live breaker that replaced it.
const activeBreaker = (breaker: string, ports: LockPorts) => {
  for (let n = 0; ; n += 1) {
    const file = n === 0 ? breaker : `${breaker}.${n}`;
    const bytes = read(file, ports);
    const dead = bytes === null ? null : ownerIn(bytes);

    if (dead && isDead(dead, ports)) {
      continue;
    }

    return { file, bytes };
  }
};

/** What blocked one try. An owner writes its bytes just after it creates the file, so `bytes` can be empty for a moment. */
interface LockHolder {
  file: string;
  /** Null when the holder left or could not be read. */
  bytes: string | null;
  /** Null when `bytes` names no process. */
  owner: ProcessRef | null;
}

/** Tries until it holds `lock` and gives the release. `blocked` runs after each failed try: it waits, or throws to give up. */
export const acquireLockFile = async (
  lock: string,
  owner: ProcessRef,
  ports: LockPorts,
  blocked: (holder: LockHolder) => Promise<void>
) => {
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const breaker = `${lock}.break`;
  const ours = JSON.stringify(owner);

  const release = async () => {
    await releaseFile(lock, ours, ports);
  };

  while (true) {
    const slot = activeBreaker(breaker, ports);
    let held = slot.bytes ?? read(lock, ports);

    if (slot.bytes === null && held === null && create(lock, ours, ports)) {
      return release;
    }

    if (slot.bytes === null && held !== null) {
      const stale = ownerIn(held);

      if (stale && isDead(stale, ports) && create(slot.file, ours, ports)) {
        try {
          if (read(lock, ports) === held) {
            fs.unlinkSync(lock);

            if (create(lock, ours, ports)) {
              return release;
            }
          }
        } finally {
          // oxlint-disable-next-line eslint/no-await-in-loop -- the breaker slot must be free before the next try.
          await releaseFile(slot.file, ours, ports);
        }
      }
    }

    const current = activeBreaker(breaker, ports);
    held = current.bytes ?? read(lock, ports) ?? held;

    // oxlint-disable-next-line eslint/no-await-in-loop -- each try follows the wait before it.
    await blocked({
      file: current.bytes === null ? lock : current.file,
      bytes: held,
      owner: held === null ? null : ownerIn(held),
    });
  }
};
