import fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

import { nodeErrorCode } from "../../../skills/dispatch/scripts/lib/fs-ext.ts";

const HELD = new Set(["EBUSY", "EPERM", "ENOTEMPTY"]);

/** Removes a tree whose killed process may still hold a directory: Windows releases the handle after it reports exit, and load stretches that gap past a second. A leaked live process still outlasts the deadline. The wait yields, so concurrent scenarios keep their timers. */
export const removeReleasedTree = async (
  target: string,
  deadline = Date.now() + 20_000
): Promise<void> => {
  // NOTE: On Node 22, `rmSync` ignores `maxRetries` and throws at once on a directory that a process holds.
  try {
    fs.rmSync(target, { recursive: true, force: true });
  } catch (error) {
    if (!HELD.has(nodeErrorCode(error) ?? "") || Date.now() >= deadline) {
      throw error;
    }

    await delay(100);
    await removeReleasedTree(target, deadline);
  }
};
