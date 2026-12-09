// Session paths and lifecycle. Sessions live under
// `<repo>/.scratch/dispatch-skills/<folder>/`. The repo root is found by upward `.git` traversal, never git.

import fs from "node:fs";
import path from "node:path";

import { isEexist, nodeErrorCode, samePath } from "./fs-ext.ts";
import { sha256 } from "./hash.ts";
import { isRecord } from "./json.ts";
import { writeAtomic } from "./node-fs-ext.ts";

const waitForClaim = (
  root: string,
  sessionId: string,
  repo: string,
  claim: string,
  waitMs: number
) => {
  const deadline = Date.now() + waitMs;
  const pause = new Int32Array(new SharedArrayBuffer(4));

  for (;;) {
    const found = matchingSession(root, sessionId, repo);

    if (found !== undefined) {
      return fs.realpathSync(found);
    }

    if (!fs.existsSync(claim)) {
      return null;
    }

    if (Date.now() >= deadline) {
      throw new Error(
        `Session initialization is still claimed at ${claim}; inspect the path and retry.`
      );
    }

    Atomics.wait(pause, 0, 0, 10);
  }
};

export const MANIFEST = "manifest.json";
export const SESSION_ROOT = ".scratch/dispatch-skills";
export const CLAIM_WAIT_MS = 5000;
const SLUG_MAX = 40;

const CHAT_ID_ENV_VARS = [
  "DISPATCH_CHAT_ID",
  "CODEX_THREAD_ID",
  "CODEX_SESSION_ID",
  "OPENAI_CODEX_THREAD_ID",
  "ANTIGRAVITY_CONVERSATION_ID",
  "ANTIGRAVITY_SESSION_ID",
  "CLAUDE_CODE_SESSION_ID",
  "COPILOT_CLI_SESSION_ID",
] as const;

export const FOLDER_NAME = /^\d{8}T\d{4}Z-[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,11}$/u;

/** Shell-safe session ids only: ids ride on argv and the win32 batch launcher. */
const VALID_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/u;

export const validSessionId = (id: string | null | undefined) =>
  typeof id === "string" && VALID_SESSION_ID.test(id) ? id : null;

const WIN = process.platform === "win32";

export interface Manifest {
  schemaVersion: 1;
  folderName: string;
  sessionId: string;
  safeSessionId: string;
  repositoryRoot: string;
  sessionTitle: string;
  createdAt: string;
  lastUsedAt: string;
  location: "workspace";
  // canonical PlatformId; absent before host declaration
  host?: string;
  // verbatim `session init --objective`; absent in older manifests
  objective?: string;
  // the increment ID of a session that `session seed-increment` created
  increment?: string;
}

// SECTION: Repository root

/** Nearest ancestor of `start` holding a `.git` directory or file (worktrees), or null. */
export const findRepoRoot = (
  start: string,
  exists: (file: string) => boolean = fs.existsSync
) => {
  let dir = path.resolve(start);

  for (;;) {
    if (exists(path.join(dir, ".git"))) {
      return dir;
    }

    const parent = path.dirname(dir);

    if (parent === dir) {
      return null;
    }

    dir = parent;
  }
};

export const canonicalRepositoryRoot = (root: string) => {
  const real = fs.realpathSync(root).normalize("NFC").replaceAll("\\", "/");

  return WIN ? real.toLowerCase() : real;
};

// SECTION: Naming grammar

export const safePathId = (value: string) =>
  SAFE_ID.test(value) ? value : sha256(value).slice(0, 12);

export const safeTitle = (value: string) => {
  const title = value
    .normalize("NFKD")
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, "-")
    .replaceAll(/^-+|-+$/gu, "")
    .slice(0, SLUG_MAX)
    .replaceAll(/-+$/gu, "");

  return title || "session";
};

/** `<YYYYMMDDTHHMMZ>-<title>`. */
export const folderName = (now: Date, title: string) =>
  `${now.toISOString().slice(0, 16).replaceAll(/[-:]/gu, "")}Z-${safeTitle(title)}`;

export const platformSessionId = (
  env: (name: string) => string | undefined
) => {
  for (const name of CHAT_ID_ENV_VARS) {
    const value = env(name)?.trim();

    if (value !== undefined && value !== "") {
      return value;
    }
  }

  return null;
};

// SECTION: Roots and manifest

const isRealDirectory = (dir: string) => {
  try {
    const stat = fs.lstatSync(dir);

    return (
      stat.isDirectory() &&
      !stat.isSymbolicLink() &&
      samePath(fs.realpathSync(dir), dir)
    );
  } catch {
    return false;
  }
};

const ensureDir = (dir: string) => {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  if (!isRealDirectory(dir)) {
    throw new Error(`Unsafe session directory: ${dir}`);
  }

  return fs.realpathSync(dir);
};

/** The session root of a repository; it is not created. */
export const sessionRootPath = (repositoryRoot: string) =>
  path.join(fs.realpathSync(repositoryRoot), SESSION_ROOT);

export const workspaceSessionRoot = (repositoryRoot: string) =>
  ensureDir(sessionRootPath(repositoryRoot));

// Validates the identity fields only; the writer owns the rest of the shape.
const isOwnManifest = (value: unknown, name: string): value is Manifest =>
  isRecord(value) &&
  value["schemaVersion"] === 1 &&
  value["folderName"] === name &&
  FOLDER_NAME.test(name) &&
  typeof value["sessionId"] === "string" &&
  value["safeSessionId"] === safePathId(value["sessionId"]) &&
  typeof value["repositoryRoot"] === "string";

const MANIFEST_INVALID = "EMANIFEST";

const manifestError = (message: string) =>
  Object.assign(new Error(message), { code: MANIFEST_INVALID });

/** The session manifest is missing, unreadable or not this folder's own. */
export const isManifestError = (error: unknown): error is Error =>
  error instanceof Error && nodeErrorCode(error) === MANIFEST_INVALID;

export const readManifest = (dir: string) => {
  const file = path.join(dir, MANIFEST);
  let value: unknown;

  try {
    value = JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch {
    throw manifestError(`Session manifest is missing or invalid: ${file}`);
  }

  if (!isOwnManifest(value, path.basename(path.resolve(dir)))) {
    throw manifestError(
      `Session manifest has an unsupported or unsafe identity: ${file}`
    );
  }

  return value;
};

export const writeManifest = (dir: string, manifest: Manifest) => {
  writeAtomic(
    path.join(dir, MANIFEST),
    `${JSON.stringify(manifest, null, 2)}\n`
  );
};

export class AmbiguousSessionIdentityError extends Error {
  readonly candidates: string[];

  constructor(sessionId: string, matches: string[]) {
    super(`Ambiguous session identity ${sessionId}`);
    this.name = "AmbiguousSessionIdentityError";
    this.candidates = matches.map((dir) => path.basename(dir)).toSorted();
  }
}

/** Session folders directly under `root`; an unreadable root has none. */
export const sessionFolders = (root: string) => {
  let names: string[];

  try {
    names = fs.readdirSync(root);
  } catch {
    return [];
  }

  return names
    .filter((name) => FOLDER_NAME.test(name))
    .map((name) => path.join(root, name));
};

const matchingSession = (
  root: string,
  sessionId: string,
  repo: string
): string | undefined => {
  const found = sessionFolders(root).filter((dir) => {
    try {
      const manifest = readManifest(dir);

      return (
        manifest.sessionId === sessionId && manifest.repositoryRoot === repo
      );
    } catch {
      return false;
    }
  });

  if (found.length > 1) {
    throw new AmbiguousSessionIdentityError(sessionId, found);
  }

  return found[0];
};

// SECTION: Lifecycle

/** Replaces the recorded orchestrator host; callers pass a validated canonical PlatformId. Skips the write when the host is unchanged. */
export const recordHost = (sessionDir: string, host: string) => {
  const manifest = readManifest(sessionDir);

  if (manifest.host !== host) {
    writeManifest(sessionDir, { ...manifest, host });
  }
};

interface InitOptions {
  repositoryRoot: string;
  sessionId: string;
  sessionTitle: string;
  objective?: string;
  now: Date;
  waitMs?: number;
}

interface SessionLocation {
  path: string;
  reused: boolean;
}

/**
 * Finds or creates the chat's session folder. A published folder for the same identity is reactivated;
 * creation is collision-safe: an exclusive claim directory serialises creators, and a same-minute name
 * collision with another identity takes a numeric title suffix.
 */
export const initSession: (options: InitOptions) => SessionLocation = (
  options
) => {
  const repo = canonicalRepositoryRoot(options.repositoryRoot);
  const root = workspaceSessionRoot(options.repositoryRoot);
  const found = matchingSession(root, options.sessionId, repo);

  if (found !== undefined) {
    return { path: fs.realpathSync(found), reused: true };
  }

  return withSessionClaim(
    root,
    options.sessionId,
    repo,
    options.waitMs ?? CLAIM_WAIT_MS,
    (raced) => {
      if (raced !== undefined) {
        return { path: fs.realpathSync(raced), reused: true };
      }

      const baseTitle = safeTitle(options.sessionTitle);
      const baseName = folderName(options.now, baseTitle);

      for (let n = 0; ; n += 1) {
        const name = n === 0 ? baseName : `${baseName}-${n}`;
        const dir = path.join(root, name);

        try {
          fs.mkdirSync(dir, { mode: 0o700 });
        } catch (error) {
          if (isEexist(error)) {
            continue;
          }

          throw error;
        }

        const instant = options.now.toISOString();

        try {
          writeManifest(dir, {
            schemaVersion: 1,
            folderName: name,
            sessionId: options.sessionId,
            safeSessionId: safePathId(options.sessionId),
            repositoryRoot: repo,
            sessionTitle: baseTitle,
            ...(options.objective !== undefined && {
              objective: options.objective,
            }),
            createdAt: instant,
            lastUsedAt: instant,
            location: "workspace",
          });
        } catch (error) {
          // A folder without a manifest would break later identity matching.
          fs.rmSync(dir, { recursive: true, force: true });
          throw error;
        }

        return { path: fs.realpathSync(dir), reused: false };
      }
    }
  );
};

/**
 * Runs `body` under the exclusive claim for `sessionId`, with the session another creator published before the claim
 * was held; a creator that waited for a claim and found the session gets it without holding the claim.
 */
export const withSessionClaim = <T>(
  root: string,
  sessionId: string,
  repo: string,
  waitMs: number,
  body: (existing: string | undefined) => T
): T => {
  const claim = path.join(root, `.claim-${safePathId(sessionId)}`);

  try {
    fs.mkdirSync(claim, { mode: 0o700 });
  } catch (error) {
    if (!isEexist(error)) {
      throw error;
    }

    // Another creator holds the claim: reuse its folder once published, or retry after it releases.
    const appeared = waitForClaim(root, sessionId, repo, claim, waitMs);

    return appeared === null
      ? withSessionClaim(root, sessionId, repo, waitMs, body)
      : body(appeared);
  }

  try {
    return body(matchingSession(root, sessionId, repo));
  } finally {
    fs.rmSync(claim, { recursive: true, force: true });
  }
};

/** Why `manifest` at `sessionDir` is not a session of `repositoryRoot` under its workspace session root; undefined when it is. */
export const sessionOwnershipFault = (
  sessionDir: string,
  repositoryRoot: string,
  manifest: Manifest
) => {
  if (manifest.repositoryRoot !== canonicalRepositoryRoot(repositoryRoot)) {
    return "different-repository";
  }

  return samePath(
    sessionDir,
    path.join(sessionRootPath(repositoryRoot), manifest.folderName)
  )
    ? undefined
    : "outside-root";
};

/** Validates that a session belongs to the repository workspace root and sits under `.scratch/dispatch-skills`. */
export const reactivateSession = (
  sessionDir: string,
  repositoryRoot: string
) => {
  const fault = sessionOwnershipFault(
    sessionDir,
    repositoryRoot,
    readManifest(sessionDir)
  );

  if (fault === "different-repository") {
    throw new Error(`Session belongs to a different repository: ${sessionDir}`);
  }

  if (fault === "outside-root") {
    throw new Error(
      `Session directory is outside the workspace session root: ${sessionDir}`
    );
  }

  return fs.realpathSync(sessionDir);
};
