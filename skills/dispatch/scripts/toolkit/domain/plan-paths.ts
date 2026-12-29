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

/** Only a closed pair of backticks hides a comma, so a missing one costs no other path. */
const listItems = (text: string) =>
  text
    .replaceAll(/`[^`]*`|,/gu, (part) => (part === "," ? "\0" : part))
    .split("\0");

/** Every path list of a plan: comma-separated, with a path that holds a space or a comma in backticks. `unread` is the text after a path. */
export const planPathList = (text: string) => {
  const items = listItems(text).map((item) => {
    const [path = ""] = /^(?:`[^`]+`|[^\s`]*)/u.exec(item.trim()) ?? [];

    return { path, after: item.trim().slice(path.length).trim() };
  });

  return {
    listed: items.map(({ path }) => normalizePlanPath(path)),
    unread: items.flatMap(({ after }) => after || []).join(", "),
  };
};

/** The paths of a bullet field. `report` gets each fault of the list; an `unsafe` path was refused, any other fault is only text that no path was read from. */
export const fieldPaths = (
  text: string,
  report: (fault: string, unsafe: boolean) => void
) => {
  const { listed, unread } = planPathList(text);

  if (unread !== "") {
    report(
      `text after a path is not read: "${unread}"; separate paths with commas and backtick a path that holds a space or a comma`,
      false
    );
  }

  return listed.flatMap(({ path, reason }) => {
    if (path !== null) {
      return [path];
    }

    report(reason, reason !== "empty");

    return [];
  });
};

// NOTE: case-insensitive filesystems make case variants one file, so path ownership and overlap checks compare this key.
export const planPathKey = (planPath: string) => planPath.toLowerCase();

export const atOrBelow = (file: string, folder: string) =>
  file === folder || file.startsWith(`${folder}/`);

// A hint from the naming style, not a list of languages; plan `Test paths:` cover the rest. Camel-case "Spec" and bare "test.*" or "spec.*" files do not count, because `PodSpec`, `spec.md` and a CI `test.yml` are not tests.
const TEST_PATH =
  /(?:(?:^|\/)_*[Tt]|\.[Tt]|[A-Za-z0-9]T)ests?_*\/|(?:^|\/)[Ss]pecs?\/|(?:^|\/)[Tt]est_[^/]+\.[^/]+$|(?:[._-][Tt]|[A-Za-z0-9]T)ests?\.[^/]+$|[._-][Ss]pecs?\.[^/]+$/u;

export const isTestPath = (value: string) => TEST_PATH.test(value);

/** `testPaths` are the plan's `Test paths:` entries. */
export const isTestFile = (file: string, testPaths: readonly string[]) =>
  isTestPath(file) || testPaths.some((entry) => atOrBelow(file, entry));

// Paths under these segments are test support files, which the late-fix rules treat like test files.
export const TEST_SUPPORT_PATH = /(?:^|\/)(?:fixtures|helpers|mocks)\//iu;
