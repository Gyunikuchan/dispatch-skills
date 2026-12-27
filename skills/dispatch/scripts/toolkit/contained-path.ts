import fs from "node:fs";
import path from "node:path";

import {
  errorMessage,
  nodeErrorCode,
  strictlyWithin,
  within,
} from "../lib/fs-ext.ts";
import { safeRelativePath } from "./domain/relative-path.ts";

/** Real path when it resolves, else the resolved input, so a missing file still compares by path. */
export const canonical = (file: string) => {
  try {
    return fs.realpathSync.native(file);
  } catch {
    return path.resolve(file);
  }
};

/** A file or folder that stays below the root through every link. */
export const repositoryEntry = (root: string, relative: string) => {
  let entry: { real: string; stats: fs.Stats } | undefined;

  try {
    const real = fs.realpathSync(path.resolve(root, relative));

    if (within(fs.realpathSync(root), real)) {
      entry = { real, stats: fs.statSync(real) };
    }
  } catch {
    /* A missing, escaping or unreadable path leaves `entry` unset. */
  }

  return entry;
};

export const repositoryFile = (root: string, relative: string) => {
  const entry = repositoryEntry(root, relative);

  return entry?.stats.isFile() === true ? entry.real : undefined;
};

export const readRepositoryFile = (root: string, relative: string) => {
  const file = repositoryFile(root, relative);

  try {
    return file === undefined ? null : fs.readFileSync(file, "utf-8");
  } catch {
    return null;
  }
};

/** Null: an unsafe, escaping, missing or unreadable path. */
export const repositoryReader = (repositoryRoot: string) => {
  const cache = new Map<string, string | null>();

  return (relativePath: string) => {
    if (!cache.has(relativePath)) {
      cache.set(
        relativePath,
        safeRelativePath(relativePath)
          ? readRepositoryFile(repositoryRoot, relativePath)
          : null
      );
    }

    return cache.get(relativePath) ?? null;
  };
};

/** A stored session-relative path: `file` is its lexical path and `real` its real one, null while nothing exists there. */
export type StoredPath =
  | { ok: true; file: string; real: string | null }
  | { ok: false; reason: string };

const refused = (reason: string) => ({ ok: false as const, reason });

/** A missing path is no refusal, but a broken link is. */
export const storedPath = (session: string, relative: string): StoredPath => {
  const unreadable = (error: unknown) =>
    refused(`Stored path unreadable (${relative}): ${errorMessage(error)}`);

  const escaped = refused(`Stored path escapes session: ${relative}`);

  if (
    !safeRelativePath(relative) ||
    relative !== path.posix.normalize(relative)
  ) {
    return escaped;
  }

  const file = path.resolve(session, relative);
  let realSession: string;

  try {
    realSession = fs.realpathSync(path.resolve(session));
  } catch (error) {
    return refused(
      `Session path unreadable for ${relative}: ${errorMessage(error)}`
    );
  }

  // The nearest entry that exists proves where a missing path would land.
  for (let probe = file; ; probe = path.dirname(probe)) {
    try {
      const real = fs.realpathSync(probe);

      if (probe === file) {
        return strictlyWithin(realSession, real)
          ? { ok: true, file, real }
          : escaped;
      }

      return within(realSession, real)
        ? { ok: true, file, real: null }
        : escaped;
    } catch (error) {
      if (nodeErrorCode(error) !== "ENOENT") {
        return unreadable(error);
      }
    }

    // A broken symlink fails realpath with ENOENT while lstat still sees the link entry.
    try {
      fs.lstatSync(probe);

      return refused(`Stored path is a broken symlink: ${relative}`);
    } catch (error) {
      if (nodeErrorCode(error) !== "ENOENT") {
        return unreadable(error);
      }
    }
  }
};

export const containedSessionPath = (session: string, relative: string) => {
  const stored = storedPath(session, relative);

  if (!stored.ok) {
    throw new Error(stored.reason);
  }

  if (stored.real === null) {
    throw new Error(`Stored path is missing: ${relative}`);
  }

  return stored.real;
};

export const sessionRegularFile = (session: string, relative: string) => {
  let regular: string | undefined;

  try {
    const file = containedSessionPath(session, relative);

    if (fs.statSync(file).isFile()) {
      regular = file;
    }
  } catch {
    /* A missing, escaping or unreadable path leaves `regular` unset. */
  }

  return regular;
};
