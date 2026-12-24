import path from "node:path";

export const nodeErrorCode = (error: unknown) =>
  error !== null &&
  typeof error === "object" &&
  "code" in error &&
  typeof error.code === "string"
    ? error.code
    : undefined;

export const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** On Windows `path.relative` compares case-insensitively. */
export const within = (root: string, candidate: string) => {
  const relative = path.relative(root, candidate);

  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
};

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

export const isSharingCode = (
  error: unknown,
  extra: readonly string[] = []
) => {
  const code = nodeErrorCode(error);

  return (
    code !== undefined && (SHARING_CODES.has(code) || extra.includes(code))
  );
};

export const isSharingRefusal = (
  error: unknown,
  os: NodeJS.Platform,
  extra: readonly string[] = []
) => os === "win32" && isSharingCode(error, extra);

/** Agent-authored JSON can start with a UTF-8 BOM; a second one still fails the parser. */
export const stripBom = (text: string) =>
  text.startsWith("\uFEFF") ? text.slice(1) : text;

/** Tool output reads the same on every OS, and authored plan paths may use `\` on any OS. */
export const toPosixPath = (value: string) => value.replaceAll("\\", "/");
