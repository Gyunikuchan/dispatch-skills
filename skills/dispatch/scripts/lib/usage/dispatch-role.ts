import { sha256 } from "../hash.ts";

// SECTION: Launch roles

export const LAUNCH_ROLES = [
  "explorer",
  "writer",
  "utility",
  "reviewer",
  "child-orchestrator",
  "verifier-lead",
] as const;

export type LaunchRole = (typeof LAUNCH_ROLES)[number];

export type DispatchRole = LaunchRole | "unknown";

export interface LaunchRecord {
  role: LaunchRole;
  file: string;
}

/** A digest keeps the file name out of stored facts; the path is session-relative with forward slashes. */
export const launchDigest = (relativePath: string) =>
  sha256(relativePath).slice(0, 16);

// NOTE: A path token ends at whitespace, quotes, backticks, angle brackets, pipes, commas or parentheses; brackets stay in the path.
// A sentence mark (`.`, `:`, `;`, `!`, `?`) directly before a token end is not part of the path.
const TOKEN_END = "\\s\"'`<>|,()";

const escapePattern = (text: string) =>
  text.replaceAll(/[$()*+.?[\\\]^{|}]/gu, "\\$&");

/** The launch records of one session and the folder name its briefs sit under. */
export interface LaunchScope {
  sessionName: string;
  launches: readonly LaunchRecord[];
}

/** The launch records whose files the prompt names under the scope's session folder. */
export const launchesIn = (
  prompt: string,
  scope:
    | {
        sessionName: string | undefined;
        launches: readonly LaunchRecord[] | undefined;
      }
    | undefined
) => {
  if (
    scope?.sessionName === undefined ||
    scope.launches === undefined ||
    scope.launches.length === 0
  ) {
    return [];
  }

  const known = new Map(scope.launches.map((launch) => [launch.file, launch]));

  // NOTE: A bound design path is canonical, so lower case on a case-insensitive OS; the flag matches the folder name either way, and the digest still reads the path as written.
  const pattern = new RegExp(
    `(?<![\\w.-])${escapePattern(scope.sessionName)}/([^${TOKEN_END}]*?\\.md)(?![^${TOKEN_END}.:;!?]|[.:;!?][^${TOKEN_END}])`,
    "giu"
  );

  return [...prompt.replaceAll("\\", "/").matchAll(pattern)].flatMap(
    (match) => known.get(launchDigest(match[1] ?? "")) ?? []
  );
};

/**
 * Matches the role of a launch from the first prompt of an agent. The prompt names a brief or prompt
 * file as `<session folder>/<relative path>.md`; the session's own launch records and the `parent` session's
 * records (an increment's design session) both match, and one launch record of one role gives that role.
 * No record or two roles give `unknown`.
 */
export const dispatchRoleOf = (
  prompt: string | undefined,
  sessionName: string | undefined,
  launches: readonly LaunchRecord[] | undefined,
  parent?: LaunchScope
): DispatchRole => {
  if (prompt === undefined) {
    return "unknown";
  }

  const roles = new Set(
    [
      ...launchesIn(prompt, { sessionName, launches }),
      ...launchesIn(prompt, parent),
    ].map((launch) => launch.role)
  );

  const [only] = roles;

  return roles.size === 1 && only !== undefined ? only : "unknown";
};
