import fs from "node:fs";
import path from "node:path";

import { within } from "../lib/fs-ext.ts";
import { safeRelativePath } from "./domain/relative-path.ts";

/** The real path of a regular file inside the real repository root; undefined for a missing, unreadable or escaping path. */
export const repositoryFile = (root: string, relative: string) => {
  let file: string | undefined;

  try {
    const target = fs.realpathSync(path.resolve(root, relative));

    if (within(fs.realpathSync(root), target) && fs.statSync(target).isFile()) {
      file = target;
    }
  } catch {
    /* A missing, escaping or unreadable path leaves `file` unset. */
  }

  return file;
};

/** The UTF-8 text of a regular file inside the real repository root; null for a missing, unreadable or escaping path. */
export const readRepositoryFile = (root: string, relative: string) => {
  const file = repositoryFile(root, relative);

  try {
    return file === undefined ? null : fs.readFileSync(file, "utf-8");
  } catch {
    return null;
  }
};

/** A memoised reader of repository files: null for an unsafe, escaping, missing or unreadable path. */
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

export const containedSessionPath = (session: string, relative: string) => {
  if (
    !safeRelativePath(relative) ||
    relative !== path.posix.normalize(relative)
  ) {
    throw new Error("Invalid session-relative path");
  }

  const file = fs.realpathSync(path.resolve(session, relative));
  const realSession = fs.realpathSync(session);

  if (path.relative(realSession, file) === "" || !within(realSession, file)) {
    throw new Error("Path escapes session");
  }

  return file;
};

/** The real path of a session-contained regular file, or undefined for a missing, escaping or unreadable path. */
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
