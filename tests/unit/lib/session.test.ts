import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  findRepoRoot,
  folderName,
  FOLDER_NAME,
  initSession,
  readManifest,
  reactivateSession,
  recordHost,
} from "../../../skills/dispatch/scripts/lib/session.ts";

const now = new Date("2026-09-29T17:54:00.000Z");

const repo = () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "session-"));
  const root = path.join(base, "repo");
  fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  const temp = path.join(base, "tmp");
  fs.mkdirSync(temp);

  return { root, temp };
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

test("session matching skips corrupt unrelated directories and matches by manifest", () => {
  const { root } = repo();

  const created = initSession({
    repositoryRoot: root,
    sessionId: "s1",
    sessionTitle: "demo",
    now,
  });

  assert.equal(created.reused, false);
  const dir = created.path;
  assert.equal(path.basename(dir), "20260929T1754Z-demo");
  assert.equal(readManifest(dir).location, "workspace");
  assert.deepEqual(
    initSession({
      repositoryRoot: root,
      sessionId: "s1",
      sessionTitle: "other",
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
      now,
    }).path,
    dir
  );

  // Initializing an unrelated session still succeeds.
  const session = initSession({
    repositoryRoot: root,
    sessionId: "s3",
    sessionTitle: "healthy",
    now,
  }).path;

  assert.equal(path.basename(session), "20260929T1754Z-healthy");
  assert.equal(readManifest(session).sessionId, "s3");

  // Initializing with same title as damaged folder avoids conflict by appending suffix.
  const salvaged = initSession({
    repositoryRoot: root,
    sessionId: "s4",
    sessionTitle: "damaged",
    now,
  }).path;

  assert.equal(path.basename(salvaged), "20260929T1754Z-damaged-1");
  assert.equal(readManifest(salvaged).sessionId, "s4");
});

test("held claim waits for the winner and reuses its folder", (t) => {
  const { root } = repo();

  const first = initSession({
    repositoryRoot: root,
    sessionId: "c1",
    sessionTitle: "demo",
    now,
  }).path;

  const claim = path.join(path.dirname(first), ".claim-c2");
  fs.mkdirSync(claim);
  const winner = path.join(path.dirname(first), "20260929T1754Z-demo-1");
  fs.mkdirSync(winner);
  fs.writeFileSync(
    path.join(winner, "manifest.json"),
    fs
      .readFileSync(path.join(first, "manifest.json"), "utf-8")
      .replaceAll('"c1"', '"c2"')
      .replace("20260929T1754Z-demo", "20260929T1754Z-demo-1")
  );
  assert.equal(
    initSession({
      repositoryRoot: root,
      sessionId: "c2",
      sessionTitle: "demo",
      now,
      waitMs: 50,
    }).path,
    fs.realpathSync(winner)
  );
  fs.rmSync(winner, { recursive: true });
  let elapsed = 0;
  t.mock.method(Date, "now", () => elapsed);
  t.mock.method(Atomics, "wait", () => {
    elapsed += 10;

    return "timed-out";
  });
  assert.throws(
    () =>
      initSession({
        repositoryRoot: root,
        sessionId: "c2",
        sessionTitle: "demo",
        now,
        waitMs: 30,
      }),
    /still claimed/u
  );
});

test("session reactivate validates repository and rejects external locations", () => {
  const { root, temp } = repo();

  const dir = initSession({
    repositoryRoot: root,
    sessionId: "r1",
    sessionTitle: "demo",
    now,
  }).path;

  assert.equal(reactivateSession(dir, root), dir);

  // Different repository root is rejected.
  const otherRepo = fs.mkdtempSync(path.join(os.tmpdir(), "other-repo-"));
  fs.mkdirSync(path.join(otherRepo, ".git"), { recursive: true });
  assert.throws(
    () => reactivateSession(dir, otherRepo),
    /different repository/u
  );

  // External location with valid repo in manifest is rejected.
  const external = path.join(temp, path.basename(dir));
  fs.mkdirSync(external, { recursive: true });
  fs.writeFileSync(
    path.join(external, "manifest.json"),
    fs.readFileSync(path.join(dir, "manifest.json"), "utf-8")
  );
  assert.throws(
    () => reactivateSession(external, root),
    /outside the workspace session root/u
  );
});

// SECTION: Manifest writes

const sessionDir = () => {
  const { root } = repo();

  return initSession({
    repositoryRoot: root,
    sessionId: "w1",
    sessionTitle: "demo",
    now,
  }).path;
};

test("manifest write survives a transient Windows rename refusal", (t) => {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
  assert.ok(descriptor);
  Object.defineProperty(process, "platform", { ...descriptor, value: "win32" });
  t.after(() => Object.defineProperty(process, "platform", descriptor));
  const dir = sessionDir();
  const rename = fs.renameSync;
  let refusals = 0;

  // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
  t.mock.method(fs, "renameSync", ((from: fs.PathLike, to: fs.PathLike) => {
    if (String(to).endsWith("manifest.json") && refusals < 2) {
      refusals += 1;

      throw Object.assign(new Error("manifest held open"), { code: "EPERM" });
    }

    rename(from, to);
  }) as typeof fs.renameSync);

  recordHost(dir, "claude");

  assert.equal(refusals, 2);
  assert.equal(readManifest(dir).host, "claude");
  assert.deepEqual(
    fs.readdirSync(dir).filter((name) => name.endsWith(".tmp")),
    []
  );
});

test("recording the host already on the manifest writes nothing", () => {
  const dir = sessionDir();
  recordHost(dir, "claude");
  const manifest = path.join(dir, "manifest.json");
  const before = fs.readFileSync(manifest, "utf-8");
  fs.utimesSync(manifest, new Date(0), new Date(0));

  recordHost(dir, "claude");

  assert.equal(fs.statSync(manifest).mtimeMs, 0);
  assert.equal(fs.readFileSync(manifest, "utf-8"), before);
});

test("recording a different host replaces the manifest host", () => {
  const dir = sessionDir();
  recordHost(dir, "claude");
  recordHost(dir, "codex");

  assert.equal(readManifest(dir).host, "codex");
});
