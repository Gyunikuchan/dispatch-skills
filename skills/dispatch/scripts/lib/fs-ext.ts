import path from "node:path";

// Link-capable filesystem port for exclusive publication (wave claims) and atomic replacement
// (heartbeats, outcome files). Core `FsPort` has no hard link, so this lives beside it.

export interface LinkFs {
  /** Writes complete content to a fresh temp file beside `near` and fsyncs it; returns the temp path. */
  writeTemp: (near: string, text: string) => string;
  /** Hard-links `temp` to `final`; throws an error with code `EEXIST` when `final` exists. */
  link: (temp: string, final: string) => void;
  /** Temp file + fsync + rename over `file`. */
  writeAtomic: (file: string, text: string) => void;
  /** File text, or null when absent. */
  readText: (file: string) => string | null;
  /** Entry names in `dir`, or [] when absent. */
  list: (dir: string) => string[];
  remove: (file: string) => void;
}

export const nodeErrorCode = (error: unknown) =>
  error !== null &&
  typeof error === "object" &&
  "code" in error &&
  typeof error.code === "string"
    ? error.code
    : undefined;

/** The message of a thrown value; a non-Error throw renders as its string. */
export const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** Whether `candidate` is `root` or sits under it; on Windows `path.relative` compares case-insensitively. */
export const within = (root: string, candidate: string) => {
  const relative = path.relative(root, candidate);

  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
};

/** Whether `candidate` sits under `root` and is not `root` itself. */
export const strictlyWithin = (root: string, candidate: string) =>
  path.relative(root, candidate) !== "" && within(root, candidate);

/** Whether two paths name the same location: resolved, without the Windows `\\?\` prefix, and case-insensitive on Windows. */
export const samePath = (a: string, b: string) => {
  const left = path.resolve(a).replace(/^\\\\\?\\/u, "");
  const right = path.resolve(b).replace(/^\\\\\?\\/u, "");

  return process.platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
};

export const isEexist = (error: unknown) => nodeErrorCode(error) === "EEXIST";

// NOTE: Windows refuses a rename, read, unlink or exclusive create while another process briefly holds the file.
const SHARING_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

/** Whether `error` carries a sharing-refusal code, or one of the caller's `extra` codes, on any OS. */
export const isSharingCode = (
  error: unknown,
  extra: readonly string[] = []
) => {
  const code = nodeErrorCode(error);

  return (
    code !== undefined && (SHARING_CODES.has(code) || extra.includes(code))
  );
};

/** Whether `error` is a transient Windows sharing refusal that a retry may clear; always false off Windows. */
export const isSharingRefusal = (
  error: unknown,
  os: NodeJS.Platform,
  extra: readonly string[] = []
) => os === "win32" && isSharingCode(error, extra);

/** Removes one leading UTF-8 BOM so agent-authored JSON parses; a second BOM still fails the parser. */
export const stripBom = (text: string) =>
  text.startsWith("\uFEFF") ? text.slice(1) : text;

/**
 * Publishes `text` at `final` only when no file holds that name: temp write, fsync, then hard link, so a
 * reader never sees partial content. Returns false on `EEXIST`; the temp file is always removed.
 */
export const publishExclusive = (fs: LinkFs, final: string, text: string) => {
  const temp = fs.writeTemp(final, text);

  try {
    fs.link(temp, final);

    return true;
  } catch (error) {
    if (isEexist(error)) {
      return false;
    }

    throw error;
  } finally {
    fs.remove(temp);
  }
};
