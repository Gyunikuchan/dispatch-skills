import fs from "node:fs";
import path from "node:path";

import { toPosixPath } from "../lib/fs-ext.ts";
import { safeRelativePath } from "./domain/relative-path.ts";

type Realpath = (file: string) => string;

/** The canonical repository-relative path, or why the path cannot name a repository file. */
type BindPath = { path: string } | { reason: string };

// A root, drive or UNC form decides how every path is parsed, so a Windows path on a POSIX root refuses instead of misparsing.
const WINDOWS_ROOT = /^(?:[A-Za-z]:|[\\/]{2})/u;
const WINDOWS_ABSOLUTE = /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/u;
const GIT_BASH_DRIVE = /^\/(?<drive>[A-Za-z])(?=\/)/u;
const PARENT_SEGMENT = /(?:^|[\\/])\.\.(?:[\\/]|$)/u;

// NOTE: `realpathSync.native` returns on-disk casing and long names on Windows; POSIX needs NFC for stable keys across macOS normalization forms.
const hostRealpath = (windowsRoot: boolean): Realpath =>
  windowsRoot
    ? (file) => fs.realpathSync.native(file)
    : (file) => fs.realpathSync(file).normalize("NFC");

/** Resolves the nearest existing ancestor and appends the missing remainder, so a deleted file keeps its lexical form; undefined when no ancestor resolves. */
const resolveBelow = (
  mod: typeof path.posix,
  realpath: Realpath,
  target: string
) => {
  const missing: string[] = [];
  let head = target;
  let resolved: string | undefined;

  while (resolved === undefined) {
    try {
      resolved = mod.join(realpath(head), ...missing);
    } catch {
      // A missing or unreadable segment moves the lookup to its parent; the filesystem root ends it.
      const parent = mod.dirname(head);

      if (parent === head) {
        break;
      }

      missing.unshift(mod.basename(head));
      head = parent;
    }
  }

  return resolved;
};

/**
 * Normalizes one `bind` path to the repository-relative forward-slash form with on-disk casing.
 * `root` is the manifest repository root; `os` is the host OS, which alone has Git Bash drive paths (`/c/...`).
 * `realpath` replaces the host lookup so tests can exercise Windows forms on any OS.
 */
export const normalizeBindPath = (
  raw: string,
  root: string,
  os: NodeJS.Platform,
  realpath?: Realpath
): BindPath => {
  if (raw.includes("\0") || PARENT_SEGMENT.test(raw)) {
    return { reason: "it holds a NUL byte or a `..` segment" };
  }

  const windowsRoot = WINDOWS_ROOT.test(root);
  const mod = windowsRoot ? path.win32 : path.posix;
  const real = realpath ?? hostRealpath(windowsRoot);

  const given =
    os === "win32"
      ? raw.replace(
          GIT_BASH_DRIVE,
          (_match, letter: string) => `${letter.toUpperCase()}:`
        )
      : raw;

  const absolute = path.win32.isAbsolute(given) || path.posix.isAbsolute(given);

  if (
    absolute &&
    !(windowsRoot ? WINDOWS_ABSOLUTE.test(given) : path.posix.isAbsolute(given))
  ) {
    return { reason: "its form differs from the repository root's form" };
  }

  const lexical = path.posix.normalize(toPosixPath(given));

  if (!absolute && !safeRelativePath(lexical)) {
    return { reason: "it is not a plain repository-relative path" };
  }

  let canonicalRoot: string;

  try {
    canonicalRoot = real(root);
  } catch {
    return { reason: "the repository root cannot be resolved" };
  }

  const target = resolveBelow(
    mod,
    real,
    absolute ? mod.normalize(given) : mod.join(canonicalRoot, lexical)
  );

  const relative =
    target === undefined
      ? undefined
      : toPosixPath(mod.relative(canonicalRoot, target));

  // `safeRelativePath` also enforces segment-boundary containment: a path outside the root relates through `..` or a drive.
  if (relative !== undefined && safeRelativePath(relative)) {
    return { path: relative };
  }

  if (!absolute) {
    // A relative path that resolves out of the repository keeps its lexical form; the existence check refuses it.
    return { path: lexical };
  }

  return {
    reason:
      target === undefined
        ? "its drive or root cannot be resolved"
        : "it is outside the repository or not a plain repository path",
  };
};
