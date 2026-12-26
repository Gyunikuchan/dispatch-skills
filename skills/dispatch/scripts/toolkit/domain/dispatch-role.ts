import path from "node:path";

import { escapeRegExp } from "../../lib/escape-regexp.ts";
import { toPosixPath } from "../../lib/fs-ext.ts";
import { sha256 } from "../../lib/hash.ts";

export const LAUNCH_ROLES = [
  "explorer",
  "writer",
  "utility",
  "reviewer",
  "voice",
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

export const promptFileDigest = (session: string, file: string) =>
  launchDigest(toPosixPath(path.relative(session, file)));

// NOTE: A path token ends at whitespace, quotes, backticks, angle brackets, pipes, commas or parentheses; brackets stay in the path.
// A sentence mark (`.`, `:`, `;`, `!`, `?`) directly before a token end is not part of the path.
const TOKEN_END = "\\s\"'`<>|,()";

export interface LaunchScope {
  sessionName: string;
  launches: readonly LaunchRecord[];
}

export const launchesIn = (prompt: string, scope: LaunchScope | undefined) => {
  if (scope === undefined || scope.launches.length === 0) {
    return [];
  }

  const known = new Map(scope.launches.map((launch) => [launch.file, launch]));

  // NOTE: A bound design path is canonical, so lower case on a case-insensitive OS; the flag matches the folder name either way, and the digest still reads the path as written.
  const pattern = new RegExp(
    `(?<![\\w.-])${escapeRegExp(scope.sessionName)}/([^${TOKEN_END}]*?\\.md)(?![^${TOKEN_END}.:;!?]|[.:;!?][^${TOKEN_END}])`,
    "giu"
  );

  return [...toPosixPath(prompt).matchAll(pattern)].flatMap(
    (match) => known.get(launchDigest(match[1] ?? "")) ?? []
  );
};

export const sharedRole = <R extends string>(
  entries: readonly R[]
): R | "unknown" => {
  const [only, ...others] = new Set(entries);

  return only !== undefined && others.length === 0 ? only : "unknown";
};

/** The records of every scope match, those of an increment's design session too; no record or two roles give `unknown`. */
export const dispatchRoleOf = (
  prompt: string | undefined,
  scopes: readonly (LaunchScope | undefined)[]
): DispatchRole =>
  sharedRole(
    scopes.flatMap((scope) =>
      launchesIn(prompt ?? "", scope).map((launch) => launch.role)
    )
  );
