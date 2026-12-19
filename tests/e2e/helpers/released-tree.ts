import fs from "node:fs";

import { nodeErrorCode } from "../../../skills/dispatch/scripts/lib/fs-ext.ts";

export const pause = (ms: number) => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

const HELD = new Set(["EBUSY", "EPERM", "ENOTEMPTY"]);

/** Removes a tree whose killed process may still hold a directory: Windows releases the handle after it reports exit, and load stretches that gap past a second. A leaked live process still outlasts the deadline. */
export const removeReleasedTree = (
  target: string,
  deadline = Date.now() + 20_000
) => {
  // NOTE: On Node 22, `rmSync` ignores `maxRetries` and throws at once on a directory that a process holds.
  try {
    fs.rmSync(target, { recursive: true, force: true });
  } catch (error) {
    if (!HELD.has(nodeErrorCode(error) ?? "") || Date.now() >= deadline) {
      throw error;
    }

    pause(100);
    removeReleasedTree(target, deadline);
  }
};
