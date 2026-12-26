import path from "node:path";

/** A forward-slash path that stays below its root: no drive, no absolute form, no backslash, NUL or `..` escape. */
export const safeRelativePath = (value: string) => {
  if (
    !value ||
    value.includes("\\") ||
    value.includes("\0") ||
    path.isAbsolute(value) ||
    path.win32.isAbsolute(value) ||
    /^[A-Za-z]:/u.test(value)
  ) {
    return false;
  }

  const normalized = path.posix.normalize(value);

  return (
    normalized !== "." &&
    normalized !== ".." &&
    !normalized.startsWith("../") &&
    !path.posix.isAbsolute(normalized)
  );
};

export const HTTPS_LINK = /^https:\/\//iu;

export const isEvidencePath = (value: unknown): value is string => {
  if (typeof value !== "string" || !value || /\s/u.test(value)) {
    return false;
  }

  if (HTTPS_LINK.test(value)) {
    try {
      return new URL(value).protocol === "https:";
    } catch {
      return false;
    }
  }

  if (
    /^[a-z][a-z\d+.-]*:/iu.test(value) ||
    /^[\\/]/u.test(value) ||
    value.includes("\\")
  ) {
    return false;
  }

  return value.includes("/") || /\.[^/.]+$/u.test(value);
};

const IMAGE_TYPES = new Map([
  ["png", "png"],
  ["jpg", "jpeg"],
  ["jpeg", "jpeg"],
  ["gif", "gif"],
  ["webp", "webp"],
  ["svg", "svg+xml"],
]);

/** The `image/` subtype that the extension of an evidence entry names. */
export const imageType = (entry: string) =>
  IMAGE_TYPES.get(entry.slice(entry.lastIndexOf(".") + 1).toLowerCase());

/** Only a session file embeds; an HTTPS evidence address stays text or a link. */
export const isScreenshot = (entry: string) =>
  !HTTPS_LINK.test(entry) && imageType(entry) !== undefined;

/** A plain repository path: relative, forward slashes, no `..` or empty segment, no scheme or drive. */
export const isPlainPath = (file: string) =>
  !/[\\:\0]/u.test(file) &&
  !file.split("/").some((segment) => !segment.trim() || segment === "..");

interface LineRef {
  path: string;
  start: number;
  end: number;
}

export type FileRef = LineRef | { path: string; start: null; end: null };

const LINE_REF = /^(?<cap1>.+):L?(?<cap2>\d+)(?:-L?(?<cap3>\d+))?$/u;

export const parseLineRef = (token: string): LineRef | null => {
  const [, file, start, end = start] = LINE_REF.exec(token) ?? [];

  return file === undefined
    ? null
    : { path: file, start: Number(start), end: Number(end) };
};

/** Lines of a file as an editor numbers them; a final newline adds no line. */
export const lineCount = (content: string) =>
  content === "" ? 0 : content.replace(/\r?\n$/u, "").split(/\r?\n/u).length;

export const lineRangeFits = ({ start, end }: LineRef, content: string) =>
  Number.isSafeInteger(end) &&
  start >= 1 &&
  start <= end &&
  end <= lineCount(content);
