import crypto from "node:crypto";

// SECTION: Launch roles

export const LAUNCH_ROLES = [
  "explorer",
  "writer",
  "utility",
  "reviewer",
  "child-orchestrator",
] as const;

export type LaunchRole = (typeof LAUNCH_ROLES)[number];

export type DispatchRole = LaunchRole | "unknown";

export interface LaunchRecord {
  role: LaunchRole;
  file: string;
}

/** A digest keeps the file name out of stored facts; the path is session-relative with forward slashes. */
export const launchDigest = (relativePath: string) =>
  crypto.createHash("sha256").update(relativePath).digest("hex").slice(0, 16);

// NOTE: A path token ends at whitespace, quotes, backticks, angle brackets, pipes, commas or parentheses; brackets stay in the path.
// A sentence mark (`.`, `:`, `;`, `!`, `?`) directly before a token end is not part of the path.
const TOKEN_END = "\\s\"'`<>|,()";

const escapePattern = (text: string) =>
  text.replaceAll(/[$()*+.?[\\\]^{|}]/gu, "\\$&");

/**
 * Matches the role of a launch from the first prompt of an agent. The prompt names a brief or prompt
 * file of the session as `<session folder>/<relative path>.md`; one launch record of one role gives
 * that role, and no record or two roles give `unknown`.
 */
export const dispatchRoleOf = (
  prompt: string | undefined,
  sessionName: string | undefined,
  launches: readonly LaunchRecord[] | undefined
): DispatchRole => {
  if (
    prompt === undefined ||
    sessionName === undefined ||
    launches === undefined ||
    launches.length === 0
  ) {
    return "unknown";
  }

  const known = new Map(launches.map((launch) => [launch.file, launch.role]));

  const pattern = new RegExp(
    `(?<![\\w.-])${escapePattern(sessionName)}/([^${TOKEN_END}]*?\\.md)(?![^${TOKEN_END}.:;!?]|[.:;!?][^${TOKEN_END}])`,
    "gu"
  );

  const roles = new Set<LaunchRole>();

  for (const match of prompt.replaceAll("\\", "/").matchAll(pattern)) {
    const role = known.get(launchDigest(match[1] ?? ""));

    if (role !== undefined) {
      roles.add(role);
    }
  }

  const [only] = roles;

  return roles.size === 1 && only !== undefined ? only : "unknown";
};
