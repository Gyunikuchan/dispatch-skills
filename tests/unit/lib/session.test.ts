import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import {
  createSessionDb,
  readDb,
  SESSION_DB_VERSION,
  writeDb,
} from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { SESSION_ROOT } from "../../../skills/dispatch/scripts/lib/session-paths.ts";
import {
  canonicalRepositoryRoot,
  findRepoRoot,
  folderName,
  FOLDER_NAME,
  initSession,
  isManifestError,
  readManifest,
  reactivateSession,
  recordHost,
  scanSession,
} from "../../../skills/dispatch/scripts/lib/session.ts";
import type { Manifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { ToolError } from "../../../skills/dispatch/scripts/lib/tool-error.ts";
import { memoryFs } from "../../helpers/memory-fs.ts";
import { useMemorySessionDb } from "../../helpers/session-db.ts";

const now = new Date("2026-09-29T17:54:00.000Z");

const seed = (seq: number) => ({
  seq,
  kind: "note",
  key: `k${seq}`,
  by: "tool",
  at: now.toISOString(),
});

/** A repository on a temporary folder with its session databases in memory, so only empty session folders reach the disk. */
const repo = (t: TestContext) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "session-"));
  const root = path.join(base, "repo");
  const restoreDb = useMemorySessionDb(base);

  fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  t.after(() => {
    restoreDb();
    fs.rmSync(base, { recursive: true, force: true });
  });

  return { root, temp: path.join(base, "tmp") };
};

/** A folder root held entirely in memory; the real path of a memory entry reads back lowercased on Windows, so only tests that never resolve it use this. */
const memoryRoot = (t: TestContext) => {
  const root = path.join(os.tmpdir(), `session-${crypto.randomUUID()}`);
  const restoreFs = memoryFs(root);
  const restoreDb = useMemorySessionDb(root);

  t.after(() => {
    restoreDb();
    restoreFs();
  });

  return root;
};

const manifestFor = (name: string, sessionId: string): Manifest => ({
  schemaVersion: 1,
  folderName: name,
  sessionId,
  safeSessionId: sessionId,
  repositoryRoot: "/repo",
  sessionTitle: "demo",
  objective: "demo",
  createdAt: now.toISOString(),
});

/** A folder under `root` whose session database holds the manifest of `sessionId`. */
const sessionFolder = (root: string, name: string, sessionId: string) => {
  const dir = path.join(root, name);

  fs.mkdirSync(dir, { recursive: true });
  createSessionDb(dir, { manifest: { ...manifestFor(name, sessionId) } });

  return dir;
};

const refusalOf = (action: () => unknown) => {
  try {
    action();
  } catch (error) {
    return error;
  }

  return assert.fail("expected a refusal");
};

// SECTION: Session directory and lifecycle

test("timestamp-slug format without session ID", () => {
  assert.equal(
    folderName(now, "Rewrite Dispatch As!"),
    "20260929T1754Z-rewrite-dispatch-as"
  );
  assert.match(folderName(now, "x"), FOLDER_NAME);
});

test("repository root: ancestor Git metadata identifies the root; absence returns null", () => {
  const existing = new Set([path.resolve("/w/repo/.git")]);
  assert.equal(
    findRepoRoot("/w/repo/src/deep", (file) =>
      existing.has(path.resolve(file))
    ),
    path.resolve("/w/repo")
  );
  assert.equal(
    findRepoRoot("/nowhere", () => false),
    null
  );
});

test("session matching skips corrupt unrelated directories and matches by manifest", (t) => {
  const { root } = repo(t);

  const created = initSession({
    repositoryRoot: root,
    sessionId: "s1",
    sessionTitle: "demo",
    objective: "demo",
    now,
  });

  assert.equal(created.reused, false);
  const dir = created.path;
  assert.equal(path.basename(dir), "20260929T1754Z-demo");
  assert.equal(readManifest(dir).sessionTitle, "demo");
  assert.deepEqual(
    initSession({
      repositoryRoot: root,
      sessionId: "s1",
      sessionTitle: "other",
      objective: "other",
      now,
    }),
    {
      path: dir,
      reused: true,
    }
  );

  // Corrupt or unreadable unrelated directory does not block session matching or initialization.
  const damaged = path.join(path.dirname(dir), "20260929T1754Z-damaged");
  fs.mkdirSync(damaged);
  fs.writeFileSync(path.join(damaged, "corrupt.txt"), "data");

  // Existing session matching still succeeds despite damaged sibling.
  assert.equal(
    initSession({
      repositoryRoot: root,
      sessionId: "s1",
      sessionTitle: "demo",
      objective: "demo",
      now,
    }).path,
    dir
  );

  // Initializing an unrelated session still succeeds.
  const session = initSession({
    repositoryRoot: root,
    sessionId: "s3",
    sessionTitle: "healthy",
    objective: "healthy",
    now,
  }).path;

  assert.equal(path.basename(session), "20260929T1754Z-healthy");
  assert.equal(readManifest(session).sessionId, "s3");

  // Initializing with same title as damaged folder avoids conflict by appending suffix.
  const salvaged = initSession({
    repositoryRoot: root,
    sessionId: "s4",
    sessionTitle: "damaged",
    objective: "damaged",
    now,
  }).path;

  assert.equal(path.basename(salvaged), "20260929T1754Z-damaged-1");
  assert.equal(readManifest(salvaged).sessionId, "s4");
});

test("held claim waits for the winner and reuses its folder", (t) => {
  const { root } = repo(t);

  const first = initSession({
    repositoryRoot: root,
    sessionId: "c1",
    sessionTitle: "demo",
    objective: "demo",
    now,
  }).path;

  const claim = path.join(path.dirname(first), ".claim-c2");
  fs.mkdirSync(claim);
  const winner = path.join(path.dirname(first), "20260929T1754Z-demo-1");
  fs.mkdirSync(winner);
  createSessionDb(winner, {
    manifest: {
      ...readManifest(first),
      sessionId: "c2",
      safeSessionId: "c2",
      folderName: path.basename(winner),
    },
  });
  assert.equal(
    initSession({
      repositoryRoot: root,
      sessionId: "c2",
      sessionTitle: "demo",
      objective: "demo",
      now,
    }).path,
    fs.realpathSync(winner)
  );
  fs.rmSync(winner, { recursive: true });
  let elapsed = 0;
  t.mock.method(Date, "now", () => elapsed);
  t.mock.method(Atomics, "wait", () => {
    elapsed += 1000;

    return "timed-out";
  });
  assert.throws(
    () =>
      initSession({
        repositoryRoot: root,
        sessionId: "c2",
        sessionTitle: "demo",
        objective: "demo",
        now,
      }),
    /still claimed/u
  );
});

test("session reactivate validates repository and rejects external locations", (t) => {
  const { root, temp } = repo(t);

  const dir = initSession({
    repositoryRoot: root,
    sessionId: "r1",
    sessionTitle: "demo",
    objective: "demo",
    now,
  }).path;

  assert.equal(reactivateSession(dir, root), dir);

  // A different root, such as a worktree of the repository, is rejected with the folder that owns the session.
  const otherRepo = path.join(root, "other-repo");
  fs.mkdirSync(path.join(otherRepo, ".git"), { recursive: true });
  assert.throws(
    () => reactivateSession(dir, otherRepo),
    // oxlint-disable-next-line promise/prefer-await-to-callbacks -- assert.throws validator must stay synchronous; an async rewrite would change the assertion contract
    (error) =>
      error instanceof Error &&
      /different repository/u.test(error.message) &&
      error.message.includes(
        `run the command from ${canonicalRepositoryRoot(root)}`
      )
  );

  // External location with valid repo in manifest is rejected.
  const external = path.join(temp, path.basename(dir));
  fs.mkdirSync(external, { recursive: true });
  createSessionDb(external, { manifest: { ...readManifest(dir) } });
  assert.throws(
    () => reactivateSession(external, root),
    /outside the workspace session root/u
  );
});

// SECTION: Creation

test("two sessions with one objective in one minute land in distinct folders", (t) => {
  const { root } = repo(t);

  const names = ["a", "b", "c"].map((sessionId) =>
    path.basename(
      initSession({
        repositoryRoot: root,
        sessionId,
        sessionTitle: "same objective",
        objective: "same objective",
        now,
      }).path
    )
  );

  assert.deepEqual(names, [
    "20260929T1754Z-same-objective",
    "20260929T1754Z-same-objective-1",
    "20260929T1754Z-same-objective-2",
  ]);
});

test("a failed database creation removes the reserved folder", (t) => {
  const { root } = repo(t);
  const sessions = path.join(root, SESSION_ROOT);

  const options = {
    repositoryRoot: root,
    sessionId: "s1",
    sessionTitle: "demo",
    objective: "demo",
    now,
  };

  const refusal = refusalOf(() =>
    // The duplicate seq violates the ledger primary key after the folder is reserved.
    initSession({ ...options, records: [seed(1), seed(1)] })
  );

  assert.ok(refusal instanceof ToolError);
  assert.equal(refusal.reason, "state-unreadable");
  // The claim is released too, or the retry would wait for it.
  assert.deepEqual(fs.readdirSync(sessions), []);

  const retry = initSession({ ...options, records: [seed(1)] });

  assert.equal(retry.reused, false);
  assert.equal(path.basename(retry.path), "20260929T1754Z-demo");
  assert.equal(readManifest(retry.path).folderName, "20260929T1754Z-demo");
});

// SECTION: Gate and scan

const legacyFolder = (root: string, files: Record<string, string>) => {
  const dir = path.join(root, "20260929T1754Z-old");
  fs.mkdirSync(dir, { recursive: true });

  for (const [file, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, file), text);
  }

  return dir;
};

const legacyManifestText = JSON.stringify(
  manifestFor("20260929T1754Z-old", "old")
);

test("a folder with a legacy file and no database refuses legacy-session and a folder with neither keeps the manifest error", (t) => {
  const root = memoryRoot(t);

  for (const files of [
    { "manifest.json": legacyManifestText },
    { "ledger.jsonl": "" },
    { "manifest.json": legacyManifestText, "ledger.jsonl": "" },
  ]) {
    const dir = legacyFolder(root, files);
    const refusal = refusalOf(() => readManifest(dir));

    assert.ok(refusal instanceof ToolError);
    assert.deepEqual([refusal.exit, refusal.reason], [4, "legacy-session"]);
    assert.deepEqual(
      fs.readdirSync(dir).toSorted(),
      Object.keys(files).toSorted()
    );
    fs.rmSync(dir, { recursive: true });
  }

  const empty = legacyFolder(root, {});
  const missing = refusalOf(() => readManifest(empty));

  assert.ok(isManifestError(missing));
  assert.ok(!(missing instanceof ToolError));
  assert.deepEqual(fs.readdirSync(empty), []);
});

test("a manifest row whose body is not JSON keeps the manifest error", (t) => {
  const root = memoryRoot(t);
  const dir = sessionFolder(root, "20260929T1754Z-demo", "s1");

  writeDb(dir, (tx) => {
    tx.prepare("UPDATE manifest SET body = ? WHERE id = 1").run("{not json");
  });

  const refusal = refusalOf(() => readManifest(dir));

  assert.ok(isManifestError(refusal));
  assert.ok(!(refusal instanceof ToolError));
  assert.match(refusal.message, /missing or invalid/u);
  assert.ok(refusal.message.endsWith(path.join(dir, "session.db")));
});

test("scanSession classifies current, legacy and unreadable folders", (t) => {
  const root = memoryRoot(t);
  const current = sessionFolder(root, "20260929T1754Z-demo", "s1");

  const scanned = scanSession(current);

  assert.equal(scanned.kind, "current");
  assert.equal(scanned.kind === "current" && scanned.manifest.sessionId, "s1");

  // A database of an older version is legacy and keeps its manifest; a newer one is unreadable.
  const versioned = (name: string, version: number) => {
    const dir = sessionFolder(root, name, "s1");

    readDb(dir, (db) => {
      db.exec(`PRAGMA user_version = ${version}`);
    });

    return scanSession(dir);
  };

  const older = versioned("20260929T1754Z-older", SESSION_DB_VERSION - 1);

  assert.equal(older.kind, "legacy");
  assert.equal(older.kind === "legacy" && older.manifest?.sessionId, "s1");
  assert.equal(
    versioned("20260929T1754Z-newer", SESSION_DB_VERSION + 1).kind,
    "unreadable"
  );

  const legacy = legacyFolder(root, { "manifest.json": legacyManifestText });
  const legacyScan = scanSession(legacy);

  assert.equal(legacyScan.kind, "legacy");
  assert.equal(
    legacyScan.kind === "legacy" && legacyScan.manifest?.sessionId,
    "old"
  );

  const reserved = path.join(root, "20260929T1754Z-reserved");
  fs.mkdirSync(reserved);

  assert.equal(scanSession(reserved).kind, "unreadable");
});

// SECTION: Host

const sessionDir = (t: TestContext) => {
  const { root } = repo(t);

  return initSession({
    repositoryRoot: root,
    sessionId: "w1",
    sessionTitle: "demo",
    objective: "demo",
    now,
  }).path;
};

test("recording a host replaces another one and writes the manifest row only when it changes", (t) => {
  const dir = sessionDir(t);
  recordHost(dir, "codex");
  recordHost(dir, "claude");
  assert.equal(readManifest(dir).host, "claude");

  // Any later manifest write aborts, so an unchanged host proves no write was attempted.
  writeDb(dir, (tx) => {
    tx.exec(
      "CREATE TRIGGER no_manifest_write BEFORE UPDATE ON manifest BEGIN SELECT RAISE(ABORT, 'manifest written'); END"
    );
  });

  recordHost(dir, "claude");

  const refusal = refusalOf(() => {
    recordHost(dir, "codex");
  });

  assert.ok(refusal instanceof ToolError);
  assert.equal(refusal.reason, "state-unreadable");
  assert.equal(readManifest(dir).host, "claude");
});
