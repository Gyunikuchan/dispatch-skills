/** Portable workspace-relative POSIX path, or the rejection reason. */
export const normalizePlanPath = (raw: string) => {
  const trimmed = raw.trim();

  const rawPath =
    /^`(?<cap1>[^`]+)`.*$/u.exec(trimmed)?.[1] ?? /^\S+/u.exec(trimmed)?.[0];

  if (rawPath === undefined || rawPath === "") {
    return { path: null, reason: "empty" };
  }

  if (rawPath.includes("\\")) {
    return { path: null, reason: "backslash" };
  }

  // NOTE: drive-qualified (`C:/x`, `C:x`) and home (`~`) forms escape the workspace on resolve.
  if (
    rawPath.startsWith("/") ||
    /^[A-Za-z]:/u.test(rawPath) ||
    rawPath.startsWith("~")
  ) {
    return { path: null, reason: "absolute" };
  }

  const segments = rawPath.replace(/^\.\/+/u, "").split("/");

  if (segments.includes("..")) {
    return { path: null, reason: "parent-segment" };
  }

  const normalized = segments
    .filter((segment) => segment !== "" && segment !== ".")
    .join("/");

  return normalized
    ? { path: normalized, reason: null }
    : { path: null, reason: "empty" };
};

// NOTE: case-insensitive filesystems make case variants one file, so path ownership and overlap checks compare this key.
export const planPathKey = (planPath: string) => planPath.toLowerCase();

// A hint from the naming style, not a list of languages; plan `Test paths:` cover the rest. Camel-case "Spec" and bare "test.*" or "spec.*" files do not count, because `PodSpec`, `spec.md` and a CI `test.yml` are not tests.
const TEST_PATH =
  /(?:(?:^|\/)_*[Tt]|\.[Tt]|[A-Za-z0-9]T)ests?_*\/|(?:^|\/)[Ss]pecs?\/|(?:^|\/)[Tt]est_[^/]+\.[^/]+$|(?:[._-][Tt]|[A-Za-z0-9]T)ests?\.[^/]+$|[._-][Ss]pecs?\.[^/]+$/u;

export const isTestPath = (value: string) => TEST_PATH.test(value);

// Paths under these segments are test support files, which the late-fix rules treat like test files.
export const TEST_SUPPORT_PATH = /(?:^|\/)(?:fixtures|helpers|mocks)\//iu;
