// Session paths and lifecycle. Sessions live under
// `<repo>/.scratch/dispatch-skills/<folder>/`. The repo root is found by upward `.git` traversal, never git.

import fs from "node:fs";
import path from "node:path";

import { isEexist, nodeErrorCode, samePath, toPosixPath } from "./fs-ext.ts";
import { sha256 } from "./hash.ts";
import { isRecord, parseJson } from "./json.ts";
import {
  createSessionDb,
  peekSessionDb,
  readDb,
  readManifestBody,
  SESSION_DB,
  schemaRefusal,
  sessionDbExists,
  writeDb,
  writeManifestBody,
} from "./session-db.ts";
import type { SeedRow } from "./session-db.ts";
import { statePath } from "./session-paths.ts";
import { ToolError } from "./tool-error.ts";

/** Names the files of the retired session layout; only the legacy check reads them. */
const MANIFEST = "manifest.json";
const LEDGER_FILE = "ledger.jsonl";
export const SESSION_ROOT = ".scratch/dispatch-skills";
const CLAIM_WAIT_MS = 5000;
const SLUG_MAX = 40;

export const FOLDER_NAME = /^\d{8}T\d{4}Z-[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,11}$/u;

const WIN = process.platform === "win32";

export interface Manifest {
  schemaVersion: 1;
  folderName: string;
  sessionId: string;
  safeSessionId: string;
  repositoryRoot: string;
  sessionTitle: string;
  createdAt: string;
  // canonical PlatformId; absent before host declaration
  host?: string;
  // verbatim `session init --objective`; absent in a legacy manifest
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
  const real = toPosixPath(fs.realpathSync(root).normalize("NFC"));

  return WIN ? real.toLowerCase() : real;
};

// SECTION: Naming grammar

const safePathId = (value: string) =>
  SAFE_ID.test(value) ? value : sha256(value).slice(0, 12);

const safeTitle = (value: string) => {
  const title = value
    .normalize("NFKD")
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, "-")
    .replaceAll(/^-+|-+$/gu, "")
    .slice(0, SLUG_MAX)
    .replaceAll(/-+$/gu, "");

  return title || "session";
};

export const folderName = (now: Date, title: string) =>
  `${now.toISOString().slice(0, 16).replaceAll(/[-:]/gu, "")}Z-${safeTitle(title)}`;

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

export const sessionRootPath = (repositoryRoot: string) =>
  path.join(fs.realpathSync(repositoryRoot), SESSION_ROOT);

const workspaceSessionRoot = (repositoryRoot: string) =>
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

const legacyError = (dir: string) =>
  new ToolError(
    "legacy-session",
    `Session ${dir} predates ${SESSION_DB}; start a new session.`
  );

/** A legacy file is present and the factory reports no `session.db`; file presence only, so it opens nothing. */
const isLegacySession = (dir: string) =>
  !sessionDbExists(dir) &&
  [MANIFEST, LEDGER_FILE].some((file) => fs.existsSync(path.join(dir, file)));

const ownManifestOf = (value: unknown, dir: string) =>
  isOwnManifest(value, path.basename(path.resolve(dir))) ? value : null;

const checkedManifest = (body: unknown, dir: string) => {
  const manifest = ownManifestOf(body, dir);

  if (manifest === null) {
    throw manifestError(
      `Session manifest has an unsupported or unsafe identity: ${path.join(dir, SESSION_DB)}`
    );
  }

  return manifest;
};

/** The single session gate: a legacy folder refuses `legacy-session`, a folder without a database or with a non-JSON manifest body keeps the manifest error, and an unsupported schema version refuses from the database open. It never creates a database. */
export const readManifest = (dir: string) => {
  if (isLegacySession(dir)) {
    throw legacyError(dir);
  }

  const invalid = () =>
    manifestError(
      `Session manifest is missing or invalid: ${path.join(dir, SESSION_DB)}`
    );

  if (!sessionDbExists(dir)) {
    throw invalid();
  }

  return checkedManifest(
    readDb(dir, (db) => {
      try {
        return readManifestBody(db);
      } catch (error) {
        throw error instanceof SyntaxError ? invalid() : error;
      }
    }),
    dir
  );
};

type SessionScan =
  | { kind: "current"; manifest: Manifest }
  | { kind: "legacy"; manifest: Manifest | null }
  | { kind: "unreadable"; error: unknown };

const legacyFileManifest = (dir: string) => {
  try {
    return ownManifestOf(
      parseJson(fs.readFileSync(path.join(dir, MANIFEST), "utf-8")),
      dir
    );
  } catch {
    return null;
  }
};

/** Classifies one folder without the gate's refusals: legacy files, or a database older than the current version, are legacy with the manifest they still hold; a reserved folder without a database, an uncommitted creation or any other fault is unreadable. */
export const scanSession = (dir: string): SessionScan => {
  try {
    if (isLegacySession(dir)) {
      return { kind: "legacy", manifest: legacyFileManifest(dir) };
    }

    const { version, manifest } = peekSessionDb(dir);
    const refusal = schemaRefusal(version);

    if (refusal === null) {
      return { kind: "current", manifest: checkedManifest(manifest, dir) };
    }

    if (refusal.reason !== "legacy-session") {
      throw refusal;
    }

    return { kind: "legacy", manifest: ownManifestOf(manifest, dir) };
  } catch (error) {
    return { kind: "unreadable", error };
  }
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
    const scan = scanSession(dir);

    if (
      scan.kind === "unreadable" ||
      scan.manifest?.sessionId !== sessionId ||
      scan.manifest.repositoryRoot !== repo
    ) {
      return false;
    }

    if (scan.kind === "legacy") {
      throw legacyError(dir);
    }

    return true;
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
    writeDb(sessionDir, (tx) => {
      writeManifestBody(tx, { ...manifest, host });
    });
  }
};

/** Reserves `<root>/<baseName>[-<n>]` with `mkdir`, then creates the scratch folder that the host rules and briefs name and writes the database with the manifest for that name and the seed rows in one transaction; returns the folder. The caller holds the claim, so one `sessionId` has one creator; a failed creation removes the reserved folder. */
const createSession = (
  root: string,
  baseName: string,
  manifest: (folderName: string) => Manifest,
  records: readonly SeedRow[]
) => {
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

    try {
      fs.mkdirSync(statePath(dir, "scratch"), { recursive: true });
      createSessionDb(dir, { manifest: { ...manifest(name) }, records });
    } catch (error) {
      // A folder without a committed database would stay unreadable beside later sessions.
      fs.rmSync(dir, { recursive: true, force: true });
      throw error;
    }

    return dir;
  }
};

/** Whether this process now holds the claim directory; false while another creator holds it. */
const takeClaim = (claim: string) => {
  try {
    fs.mkdirSync(claim, { mode: 0o700 });

    return true;
  } catch (error) {
    if (isEexist(error)) {
      return false;
    }

    throw error;
  }
};

interface InitOptions extends Pick<
  Manifest,
  "sessionId" | "sessionTitle" | "host" | "objective" | "increment"
> {
  repositoryRoot: string;
  now: Date;
  /** The ledger rows that a new session starts with. */
  records?: readonly SeedRow[];
}

interface SessionLocation {
  path: string;
  reused: boolean;
}

/**
 * Finds or creates the session folder of one identity. A published folder for the same identity is reused as it is;
 * creation is collision-safe: an exclusive claim directory serialises creators, and a same-minute name
 * collision with another identity takes a numeric title suffix.
 */
export const initSession = ({
  repositoryRoot,
  sessionId,
  sessionTitle,
  now,
  records = [],
  ...details
}: InitOptions): SessionLocation => {
  const repo = canonicalRepositoryRoot(repositoryRoot);
  const root = workspaceSessionRoot(repositoryRoot);
  const safeSessionId = safePathId(sessionId);
  const claim = path.join(root, `.claim-${safeSessionId}`);
  const deadline = Date.now() + CLAIM_WAIT_MS;
  const pause = new Int32Array(new SharedArrayBuffer(4));

  const published = (): SessionLocation | undefined => {
    const found = matchingSession(root, sessionId, repo);

    return found === undefined
      ? undefined
      : { path: fs.realpathSync(found), reused: true };
  };

  const create = (): SessionLocation => {
    const title = safeTitle(sessionTitle);

    const dir = createSession(
      root,
      folderName(now, title),
      (name) => ({
        schemaVersion: 1,
        folderName: name,
        sessionId,
        safeSessionId,
        repositoryRoot: repo,
        sessionTitle: title,
        createdAt: now.toISOString(),
        ...details,
      }),
      records
    );

    return { path: fs.realpathSync(dir), reused: false };
  };

  for (;;) {
    const found = published();

    if (found !== undefined) {
      return found;
    }

    if (takeClaim(claim)) {
      try {
        // Another creator may have published and released between the search and the claim.
        return published() ?? create();
      } finally {
        fs.rmSync(claim, { recursive: true, force: true });
      }
    }

    if (Date.now() >= deadline) {
      throw new Error(
        `Session initialization is still claimed at ${claim}; inspect the path and retry.`
      );
    }

    Atomics.wait(pause, 0, 0, 10);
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
  const manifest = readManifest(sessionDir);
  const fault = sessionOwnershipFault(sessionDir, repositoryRoot, manifest);

  // A worktree of the same repository has another root, so the message names the folder that owns the session.
  if (fault === "different-repository") {
    throw new Error(
      `Session belongs to a different repository folder: ${sessionDir}; run the command from ${manifest.repositoryRoot}`
    );
  }

  if (fault === "outside-root") {
    throw new Error(
      `Session directory is outside the workspace session root: ${sessionDir}`
    );
  }

  return fs.realpathSync(sessionDir);
};
