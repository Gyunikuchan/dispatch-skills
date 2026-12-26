/** A pathspec for a Git argument that no shell reads. */
export const literalSpec = (value: string) => `:(literal)${value}`;

export const excludeLiteralSpec = (value: string) =>
  `:(exclude,literal)${value}`;

// Rendered pathspecs are double-quoted; these characters pass bash, PowerShell and cmd unchanged.
const SAFE_CHAR = /[A-Za-z0-9._/@+-]/u;

export const safePathspec = (value: string) =>
  value !== "" && Array.from(value).every((char) => SAFE_CHAR.test(char));

// One `?` per UTF-8 byte outside the safe set, so no shell or pathspec metacharacter survives.
const shellSafeGlob = (value: string) =>
  [...Buffer.from(value, "utf-8")]
    .map((byte) => String.fromCodePoint(byte))
    .map((char) => (SAFE_CHAR.test(char) ? char : "?"))
    .join("");

/** Matches the path in a double-quoted shell argument. */
export const includeSpec = (value: string) =>
  safePathspec(value) ? value : `:(glob)${shellSafeGlob(value)}`;

/** Excludes the path in a double-quoted shell argument. */
export const excludeSpec = (value: string) =>
  safePathspec(value)
    ? excludeLiteralSpec(value)
    : `:(exclude,glob)${shellSafeGlob(value)}`;
