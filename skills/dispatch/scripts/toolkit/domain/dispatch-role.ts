import path from "node:path";

import { escapeRegExp } from "../../lib/escape-regexp.ts";
import { toPosixPath } from "../../lib/fs-ext.ts";
import { sha256 } from "../../lib/hash.ts";
import { hasText } from "../../lib/json.ts";
import { stateRel } from "../../lib/session-paths.ts";
import type { HostStage } from "./stages.ts";

export const LAUNCH_ROLES = [
  "explorer",
  "writer",
  "utility",
  "reviewer",
  "voice",
  "child-orchestrator",
  "verifier-lead",
  "verifier",
] as const;

export type LaunchRole = (typeof LAUNCH_ROLES)[number];

/** `ad hoc` is a host subagent that got no Dispatch brief; `unknown` is a role that cannot be told. */
export type DispatchRole = LaunchRole | "ad hoc" | "unknown";

/** The Dispatch role cell of a group: a host group reads `host`, which no launch record names. */
export type RoleLabel = DispatchRole | "host";

export interface LaunchRecord {
  role: LaunchRole;
  file: string;
}

/** `stage` is where the agent's calls count whenever it runs; without one they follow the clock. It is read from the launch's capture and never stored. */
export type ScopedLaunch = LaunchRecord & { stage?: HostStage };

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
  launches: readonly ScopedLaunch[];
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

// NOTE: Every Dispatch brief and review prompt is a Markdown file in one of these state folders.
const BRIEF_PATH = new RegExp(
  `(?:${[stateRel("briefs"), stateRel("reviews")].map(escapeRegExp).join("|")})/[^${TOKEN_END}]*\\.md`,
  "u"
);

const matchesIn = (
  prompt: string,
  scopes: readonly (LaunchScope | undefined)[]
) => scopes.flatMap((scope) => launchesIn(prompt, scope));

/** The records of every scope match, those of an increment's design session too; two roles give `unknown`, and so does a brief without a record. */
export const dispatchRoleOf = (
  prompt: string | undefined,
  scopes: readonly (LaunchScope | undefined)[]
): DispatchRole => {
  const matched = matchesIn(prompt ?? "", scopes);

  // An empty or absent prompt was not read.
  return matched.length === 0 &&
    hasText(prompt) &&
    !BRIEF_PATH.test(toPosixPath(prompt))
    ? "ad hoc"
    : sharedRole(matched.map((launch) => launch.role));
};

/** The stage that every record that the prompt matches agrees on; none otherwise. */
export const launchStageIn = (
  prompt: string | undefined,
  scopes: readonly (LaunchScope | undefined)[]
) => {
  const [only, ...others] = new Set(
    matchesIn(prompt ?? "", scopes).map((launch) => launch.stage)
  );

  return others.length === 0 ? only : undefined;
};
