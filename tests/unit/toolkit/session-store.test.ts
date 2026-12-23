import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { incrementDesignSource } from "../../../scripts/fixtures/brief-golden-inputs.ts";
import { main as entryMain } from "../../../skills/dispatch/scripts/dispatch.ts";
import {
  closeSessionDb,
  createSessionDb,
  openSessionDb,
} from "../../../skills/dispatch/scripts/lib/session-db.ts";
import {
  canonicalRepositoryRoot,
  readManifest,
  scanSession,
} from "../../../skills/dispatch/scripts/lib/session.ts";
import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import {
  currentHashes,
  foldLedger,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { binding } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import {
  defined,
  flag,
  listOf,
  optional,
  parseJson,
  readJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { sessionFixture } from "./helpers/session.ts";

const LEGACY_FILES = [
  ["manifest.json"],
  ["ledger.jsonl"],
  ["manifest.json", "ledger.jsonl"],
] as const;

/** Every table, view and row of `db`, so a refusal proves a database changed nothing. */
const dumpDb = (db: DatabaseSync) => [
  db.prepare("PRAGMA user_version").get(),
  db.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY name").all(),
  ...["manifest", "ledger", "docs", "leases"].map((table) =>
    db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all()
  ),
];

/** A repository whose session root holds legacy folders: one per file combination and one database of an older version, each with the identity `legacy-id`. */
const legacyRepo = (memory: boolean) => {
  const f = sessionFixture({ memory });
  fs.mkdirSync(path.join(f.root, ".git"), { recursive: true });
  const sessions = path.join(f.root, ".scratch", "dispatch-skills");
  const deps = { ...f.deps, cwd: () => f.root };

  const invoke = async (args: string[]) => {
    f.lines.length = 0;
    const exit = await entryMain(args, deps);

    return { exit, ...f.output() };
  };

  const legacyManifest = (name: string) => ({
    schemaVersion: 1,
    folderName: name,
    sessionId: "legacy-id",
    safeSessionId: "legacy-id",
    repositoryRoot: canonicalRepositoryRoot(f.root),
    objective: "Retired objective",
  });

  const legacy = (name: string, files: readonly string[]) => {
    const dir = path.join(sessions, name);
    fs.mkdirSync(dir, { recursive: true });

    for (const file of files) {
      fs.writeFileSync(
        path.join(dir, file),
        file === "manifest.json" ? JSON.stringify(legacyManifest(name)) : ""
      );
    }

    return dir;
  };

  const outdated = new Map<string, DatabaseSync>();

  // The in-memory factory keeps a handle usable after `closeSessionDb`, so the dump can compare it before and after a refusal.
  const legacyDatabase = (name: string) => {
    const dir = path.join(sessions, name);
    fs.mkdirSync(dir, { recursive: true });
    createSessionDb(dir, { manifest: legacyManifest(name) });

    const db = openSessionDb(dir);

    db.exec("PRAGMA user_version = 1");
    closeSessionDb(db);
    outdated.set(name, db);

    return dir;
  };

  /** The files and bytes of each legacy folder and the rows of each outdated database, so a refusal proves it changed nothing. */
  const snapshot = () => [
    fs
      .readdirSync(sessions)
      .filter((name) => name.endsWith("-legacy"))
      .toSorted()
      .map((name) => [
        name,
        fs
          .readdirSync(path.join(sessions, name))
          .toSorted()
          .map((file) => [
            file,
            fs.readFileSync(path.join(sessions, name, file), "utf-8"),
          ]),
      ]),
    [...outdated].map(([name, db]) => [name, dumpDb(db)]),
  ];

  return { f, deps, sessions, invoke, legacy, legacyDatabase, snapshot };
};

test("status, ledger append and session reactivate refuse a legacy folder or an older database and change nothing", async () => {
  const r = legacyRepo(true);

  try {
    const record = r.f.artifact(
      "record.json",
      JSON.stringify({
        kind: "note",
        key: "n",
        by: "tool",
        data: { text: "x" },
      })
    );

    const dirs = [
      ...LEGACY_FILES.map((files, index) =>
        r.legacy(`2026092${index}T1754Z-legacy`, files)
      ),
      r.legacyDatabase("20260923T1754Z-legacy"),
    ];

    const before = r.snapshot();

    for (const dir of dirs) {
      for (const args of [
        ["status", "show", "--session", dir],
        ["ledger", "append", "--session", dir, record],
        ["session", "reactivate", "--session-dir", dir, "--host", "claude"],
      ]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        const result = await r.invoke(args);

        assert.deepEqual(
          [result.exit, result.ok, result.reason],
          [4, false, "legacy-session"],
          args.join(" ")
        );
      }
    }

    assert.deepEqual(r.snapshot(), before);
  } finally {
    r.f.cleanup();
  }
});

for (const [kind, make] of [
  [
    "folder",
    (r: ReturnType<typeof legacyRepo>, name: string) =>
      r.legacy(name, ["manifest.json"]),
  ],
  [
    "database",
    (r: ReturnType<typeof legacyRepo>, name: string) => r.legacyDatabase(name),
  ],
] as const) {
  test(`session init refuses a same-identity legacy ${kind} and skips legacy folders of other identities`, async () => {
    const r = legacyRepo(false);

    try {
      make(r, "20260929T1754Z-legacy");
      const before = r.snapshot();

      const refused = await r.invoke([
        "session",
        "init",
        "--objective",
        "Fresh work",
        "--host",
        "claude",
        "--session-id",
        "legacy-id",
      ]);

      assert.deepEqual(
        [refused.exit, refused.ok, refused.reason],
        [4, false, "legacy-session"]
      );
      assert.deepEqual(r.snapshot(), before);

      const created = await r.invoke([
        "session",
        "init",
        "--objective",
        "Fresh work",
        "--host",
        "claude",
        "--session-id",
        "other-id",
      ]);

      assert.equal(created.exit, 0, created.summary);

      const child = readManifest(defined(created.path));
      assert.equal(child.sessionId, "other-id");
      assert.equal(scanSession(defined(created.path)).kind, "current");
      assert.deepEqual(r.snapshot(), before);
    } finally {
      r.f.cleanup();
    }
  });
}

test("session list marks every legacy folder and older database and keeps listing the current one", async () => {
  const r = legacyRepo(false);

  try {
    const created = await r.invoke([
      "session",
      "init",
      "--objective",
      "Current work",
      "--host",
      "claude",
      "--session-id",
      "current-id",
    ]);

    assert.equal(created.exit, 0, created.summary);

    const names = LEGACY_FILES.map((files, index) => {
      const name = `2026092${index}T1754Z-legacy`;
      r.legacy(name, files);

      return name;
    });

    r.legacyDatabase("20260923T1754Z-legacy");
    names.push("20260923T1754Z-legacy");

    r.f.lines.length = 0;
    assert.equal(await entryMain(["session", "list"], r.deps), 0);

    const { sessions } = parseJson(
      defined(r.f.lines[0]),
      withFields({
        sessions: listOf(
          withFields({ folderName: text, legacy: optional(flag) })
        ),
      })
    );

    const rows = new Map(sessions.map((row) => [row.folderName, row]));

    for (const name of names) {
      assert.equal(rows.get(name)?.legacy, true, name);
    }

    assert.equal(
      rows.get(path.basename(defined(created.path)))?.legacy,
      undefined
    );
    assert.equal(
      sessions.filter((row) => row.legacy === true).length,
      names.length
    );
  } finally {
    r.f.cleanup();
  }
});

test("a child seeded from a design session resumes from its own session database", async () => {
  const f = sessionFixture();
  fs.mkdirSync(path.join(f.root, ".git"), { recursive: true });
  f.artifact(
    "mission.spec.md",
    "# Mission\n\n> **Status:** draft\n\n## Requirements\n### REQ-1 — Works\n"
  );

  f.artifact(
    "increments.design.md",
    incrementDesignSource([
      ["I01", "none", "I02", "none"],
      ["I02", "I01", "I01", "none"],
    ])
  );

  const append = async (record: {
    kind: string;
    key: string;
    by: string;
    quote?: string;
    data: Record<string, string>;
  }) => await appendRecords(f.session, record, f.deps);

  try {
    await append({
      kind: "bind",
      key: "bind",
      by: "tool",
      data: { spec: "mission.spec.md", design: "increments.design.md" },
    });
    await append({
      kind: "level",
      key: "level",
      by: "orchestrator",
      data: { level: "high" },
    });

    const hashes = currentHashes(f.root, binding(foldLedger(f.session)));

    await append({
      kind: "confirm",
      key: "confirm",
      by: "user",
      quote: "confirmed",
      data: { spec: defined(hashes.spec) },
    });
    await append({
      kind: "approval",
      key: "approval",
      by: "user",
      quote: "approved",
      data: { spec: defined(hashes.spec), design: defined(hashes.design) },
    });

    const deps = { ...f.deps, cwd: () => f.root };
    f.lines.length = 0;

    const seeded = await entryMain(
      [
        "session",
        "seed-increment",
        "--design-session",
        f.session,
        "--increment",
        "I01",
        "--host",
        "claude",
      ],
      deps
    );

    const reply = f.output();
    assert.equal(seeded, 0, reply.summary);

    const child = defined(reply.path);
    assert.equal(readManifest(child).increment, "I01");
    assert.deepEqual(
      foldLedger(child).records.map((row) => row.kind),
      ["bind", "level", "confirm"]
    );

    f.lines.length = 0;

    assert.equal(
      await entryMain(["status", "show", "--resume", "--session", child], deps),
      0
    );

    const resume = readJson(
      defined(f.output().path),
      withFields({ next: text, reason: text, action: text })
    );

    assert.deepEqual(resume, {
      next: "continue",
      reason: "plan-pending",
      action: "plan",
    });
  } finally {
    f.cleanup();
  }
});
