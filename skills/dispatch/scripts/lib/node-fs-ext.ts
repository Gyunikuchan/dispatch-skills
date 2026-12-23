import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { isSharingRefusal, nodeErrorCode } from "./fs-ext.ts";

/** Whether Node started this module as the script, not through an import. */
// NOTE: Node resolves symlinks for import.meta.url but not argv[1]; compare real paths so symlinked skill installs run.
export const isEntry = (moduleUrl: string, argvPath = process.argv[1]) =>
  argvPath !== undefined &&
  argvPath !== "" &&
  pathToFileURL(fs.realpathSync(path.resolve(argvPath))).href === moduleUrl;

/** The file's text, or `null` when it is missing; any other read error is rethrown. */
export const readTextIfPresent = (file: string) => {
  try {
    return fs.readFileSync(file, "utf-8");
  } catch (error) {
    if (nodeErrorCode(error) === "ENOENT") {
      return null;
    }

    throw error;
  }
};

const writeSynced = (file: string, text: string) => {
  // Effect folders appear lazily, so the first write into one creates it.
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const fd = fs.openSync(file, "wx", 0o600);

  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
};

const tempBeside = (file: string) =>
  path.join(
    path.dirname(file),
    `.${path.basename(file)}.${crypto.randomUUID()}.tmp`
  );

// NOTE: cap each Windows sharing-refusal wait at 640 ms within a ~5 s total retry budget.

export const renameRetrying = (
  from: string,
  to: string,
  { os = process.platform, rename = fs.renameSync } = {}
) => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      rename(from, to);

      return;
    } catch (error) {
      if (!isSharingRefusal(error, os) || attempt >= 14) {
        throw error;
      }

      Atomics.wait(
        new Int32Array(new SharedArrayBuffer(4)),
        0,
        0,
        Math.min(5 * 2 ** attempt, 640)
      );
    }
  }
};

/** Writes a private (0o600) file whole or not at all: a synced temp beside it, then a rename that retries Windows sharing refusals. */
export const writeAtomic = (file: string, text: string) => {
  const temp = tempBeside(file);

  try {
    writeSynced(temp, text);
    renameRetrying(temp, file);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
};

export const writeJsonAtomic = (file: string, value: unknown) => {
  writeAtomic(file, `${JSON.stringify(value)}\n`);
};
