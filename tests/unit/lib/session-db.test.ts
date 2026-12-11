import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import test, { describe } from "node:test";
import type { TestContext } from "node:test";

import { parseJson } from "../../../skills/dispatch/scripts/lib/json.ts";
import {
  closeSessionDb,
  createSessionDb,
  deleteDocs,
  fileSessionDbFactory,
  getDoc,
  insertLedgerRows,
  isBusy,
  ledgerRecords,
  listDocs,
  openSessionDb,
  peekSessionDb,
  putDoc,
  putDocOnce,
  readDb,
  readManifestBody,
  schemaRefusal,
  SESSION_DB,
  SESSION_DB_VERSION,
  sessionDbExists,
  setSessionDbFactory,
  writeDb,
  writeManifestBody,
} from "../../../skills/dispatch/scripts/lib/session-db.ts";
import type {
  SeedRow,
  SessionDbFactory,
} from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { getSqlite } from "../../../skills/dispatch/scripts/lib/sqlite.ts";
import { ToolError } from "../../../skills/dispatch/scripts/lib/tool-error.ts";
import { memorySessionDbFactory } from "../../helpers/session-db.ts";

const manifest = { id: "s1", title: "demo" };

const seed = (seq: number, key = `k${seq}`): SeedRow => ({
  seq,
  kind: "note",
  key,
  by: "orchestrator",
  at: "2026-01-01T00:00:00Z",
  data: { n: seq },
});

/** Wraps `base` so every case can assert one close per opened handle; a refused open counts as no handle. */
const counting = (base: SessionDbFactory) => {
  const counts = { opens: 0, closes: 0 };
  const handles: DatabaseSync[] = [];

  const factory: SessionDbFactory = {
    exists: (session) => base.exists(session),
    open: (session, mode) => {
      const db = base.open(session, mode);

      counts.opens += 1;
      handles.push(db);

      return db;
    },
    close: (db) => {
      counts.closes += 1;
      base.close(db);
    },
  };

  const reset = () => {
    counts.opens = 0;
    counts.closes = 0;
  };

  return { factory, counts, handles, reset };
};

const memorySession = (t: TestContext) => {
  const memory = memorySessionDbFactory();
  const wrapped = counting(memory.factory);

  setSessionDbFactory(wrapped.factory);
  t.after(() => {
    setSessionDbFactory(null);
    memory.dispose();
  });

  // NOTE: the path is never created; the memory factory must not touch the disk.
  return { ...wrapped, session: path.join(os.tmpdir(), "session-db-memory") };
};

const fileSession = (t: TestContext) => {
  const session = fs.mkdtempSync(path.join(os.tmpdir(), "session-db-"));
  const wrapped = counting(fileSessionDbFactory);

  setSessionDbFactory(wrapped.factory);
  t.after(() => {
    setSessionDbFactory(null);
    fs.rmSync(session, { recursive: true, force: true });
  });

  return { ...wrapped, session };
};

const rows = (db: DatabaseSync, sql: string) =>
  db
    .prepare(sql)
    .all()
    .map((row) => ({ ...row }));

const thrown = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    return error;
  }

  return assert.fail("expected a throw");
};

const toolError = (fn: () => unknown) => {
  const error = thrown(fn);

  assert.ok(
    error instanceof ToolError,
    `expected ToolError, got ${String(error)}`
  );

  return { exit: error.exit, reason: error.reason };
};

const isPlainError = (error: unknown) =>
  error instanceof Error && !(error instanceof ToolError);

const withDocs = (t: TestContext) => {
  const context = memorySession(t);

  createSessionDb(context.session, { manifest });

  return context.session;
};

const setVersion = (session: string, version: number) => {
  writeDb(session, (tx) => {
    tx.exec(`PRAGMA user_version = ${version}`);
  });
};

describe("session database on the in-memory factory", () => {
  test("creation writes schema, views, manifest and stamped seed rows in one open and close without a file", (t) => {
    const { session, counts } = memorySession(t);

    createSessionDb(session, { manifest, records: [seed(1), seed(2)] });

    assert.deepEqual(counts, { opens: 1, closes: 1 });
    assert.equal(sessionDbExists(session), true);
    assert.equal(fs.existsSync(session), false);

    readDb(session, (db) => {
      assert.deepEqual(rows(db, "PRAGMA user_version"), [
        { user_version: SESSION_DB_VERSION },
      ]);
      assert.deepEqual(
        rows(
          db,
          "SELECT name FROM sqlite_master WHERE type = 'view' ORDER BY name"
        ).map((row) => row["name"]),
        [
          "build_cache",
          "dead_cli",
          "diagnostics",
          "empty_output",
          "ledger_rows",
          "quota",
        ]
      );
      assert.deepEqual(rows(db, "SELECT body FROM manifest"), [
        { body: JSON.stringify(manifest) },
      ]);
      assert.deepEqual(rows(db, "SELECT * FROM ledger_rows ORDER BY seq"), [
        {
          seq: 1,
          kind: "note",
          key: "k1",
          by: "orchestrator",
          at: "2026-01-01T00:00:00Z",
          data: '{"n":1}',
        },
        {
          seq: 2,
          kind: "note",
          key: "k2",
          by: "orchestrator",
          at: "2026-01-01T00:00:00Z",
          data: '{"n":2}',
        },
      ]);
      assert.deepEqual(rows(db, "SELECT * FROM leases"), []);
    });
    assert.deepEqual(counts, { opens: 2, closes: 2 });
  });

  test("a duplicate key among the seed rows rolls the whole creation back", (t) => {
    const { session, counts, handles } = memorySession(t);

    assert.deepEqual(
      toolError(() => {
        createSessionDb(session, {
          manifest,
          records: [seed(1, "same"), seed(2, "same")],
        });
      }),
      { exit: 2, reason: "state-unreadable" }
    );
    assert.deepEqual(counts, { opens: 1, closes: 1 });
    assert.deepEqual(
      rows(
        handles[0] ?? assert.fail("no handle"),
        "SELECT name FROM sqlite_master"
      ),
      []
    );
  });

  test("writeDb commits on return and closes once", (t) => {
    const { session, counts, reset } = memorySession(t);

    createSessionDb(session, { manifest });
    reset();

    assert.equal(
      writeDb(session, (tx) => {
        putDoc(tx, "quota", "a", { n: 1 });

        return "done";
      }),
      "done"
    );
    assert.deepEqual(counts, { opens: 1, closes: 1 });
    assert.deepEqual(
      readDb(session, (db) => getDoc(db, "quota", "a")),
      { n: 1 }
    );
  });

  test("writeDb rolls back and rethrows the original error when its callback throws", (t) => {
    const { session, counts, reset } = memorySession(t);

    createSessionDb(session, { manifest });
    reset();

    const failure = new RangeError("callback failed");

    assert.equal(
      thrown(() =>
        writeDb(session, (tx) => {
          putDoc(tx, "quota", "a", 1);
          throw failure;
        })
      ),
      failure
    );
    assert.deepEqual(counts, { opens: 1, closes: 1 });
    assert.equal(
      readDb(session, (db) => getDoc(db, "quota", "a")),
      undefined
    );
  });

  test("writeDb refuses a callback that returns a thenable with a plain error after rolling back", (t) => {
    const { session, counts, reset } = memorySession(t);

    createSessionDb(session, { manifest });
    reset();

    assert.ok(
      isPlainError(
        thrown(() => {
          void writeDb(session, async (tx) => {
            putDoc(tx, "quota", "a", 1);
            await Promise.resolve();
          });
        })
      )
    );
    assert.deepEqual(counts, { opens: 1, closes: 1 });
    assert.equal(
      readDb(session, (db) => getDoc(db, "quota", "a")),
      undefined
    );
  });

  for (const [version, refusal] of [
    [0, { exit: 2, reason: "state-unreadable" }],
    [1, { exit: 4, reason: "legacy-session" }],
    [2, { exit: 4, reason: "legacy-session" }],
    [SESSION_DB_VERSION + 1, { exit: 2, reason: "state-unreadable" }],
  ] as const) {
    test(`user_version ${version} refuses ${refusal.reason} on every entry point and closes each handle`, (t) => {
      const { session, counts, reset } = memorySession(t);

      createSessionDb(session, { manifest });
      setVersion(session, version);
      reset();

      assert.deepEqual(
        toolError(() => openSessionDb(session)),
        refusal
      );
      assert.deepEqual(
        toolError(() => readDb(session, () => 1)),
        refusal
      );
      assert.deepEqual(
        toolError(() => writeDb(session, () => 1)),
        refusal
      );
      assert.deepEqual(counts, { opens: 3, closes: 3 });
    });
  }

  test("a direct openSessionDb handle stays open until closeSessionDb closes it once", (t) => {
    const { session, counts, reset } = memorySession(t);

    createSessionDb(session, { manifest });
    reset();

    const db = openSessionDb(session);

    assert.deepEqual(counts, { opens: 1, closes: 0 });
    assert.deepEqual(rows(db, "SELECT id FROM manifest"), [{ id: 1 }]);
    closeSessionDb(db);
    assert.deepEqual(counts, { opens: 1, closes: 1 });
  });

  test("peekSessionDb reads the version and manifest of a current and an older database without refusing and closes each handle", (t) => {
    const { session, counts, handles, reset } = memorySession(t);

    createSessionDb(session, { manifest });
    reset();

    assert.deepEqual(peekSessionDb(session), {
      version: SESSION_DB_VERSION,
      manifest,
    });
    assert.deepEqual(counts, { opens: 1, closes: 1 });

    // The shared in-memory handle sets versions that every refusing entry point would reject.
    const raw = handles[0] ?? assert.fail("no handle");

    for (const version of [SESSION_DB_VERSION + 1, 0]) {
      raw.exec(`PRAGMA user_version = ${version}`);
      assert.deepEqual(peekSessionDb(session), {
        version,
        manifest: version === 0 ? undefined : manifest,
      });
    }

    assert.deepEqual(counts, { opens: 3, closes: 3 });
  });

  test("manifest and ledger helpers round-trip rows and refuse writes outside writeDb", (t) => {
    const { session } = memorySession(t);

    createSessionDb(session, { manifest, records: [seed(1)] });

    writeDb(session, (tx) => {
      writeManifestBody(tx, { ...manifest, host: "claude" });
      insertLedgerRows(tx, [seed(2), seed(3)]);
    });

    readDb(session, (db) => {
      assert.deepEqual(readManifestBody(db), { ...manifest, host: "claude" });
      assert.deepEqual(
        ledgerRecords(db).map(({ seq, record }) => [seq, parseJson(record)]),
        [1, 2, 3].map((seq) => [seq, seed(seq)])
      );
      assert.throws(() => {
        writeManifestBody(db, manifest);
      }, isPlainError);
      assert.throws(() => {
        insertLedgerRows(db, [seed(4)]);
      }, isPlainError);
    });

    // A batch whose second row repeats a key leaves no row of the batch behind.
    assert.deepEqual(
      toolError(() => {
        writeDb(session, (tx) => {
          insertLedgerRows(tx, [seed(4), seed(5, "k1")]);
        });
      }),
      { exit: 2, reason: "state-unreadable" }
    );
    assert.deepEqual(
      readDb(session, ledgerRecords).map(({ seq }) => seq),
      [1, 2, 3]
    );
  });

  test("sessions in one factory keep separate databases", (t) => {
    const { session } = memorySession(t);
    const other = `${session}-other`;

    createSessionDb(session, { manifest });
    createSessionDb(other, { manifest });
    writeDb(session, (tx) => {
      putDoc(tx, "quota", "a", 1);
    });

    assert.equal(
      readDb(other, (db) => getDoc(db, "quota", "a")),
      undefined
    );
  });
});

describe("docs API", () => {
  test("stores bodies as JSON, upserts, and reads absent keys as undefined", (t) => {
    const session = withDocs(t);

    writeDb(session, (tx) => {
      putDoc(tx, "quota", "k", { n: 1, list: [1, "two", null] });
      putDoc(tx, "quota", "k", { n: 2 });
      putDoc(tx, "dead_cli", "k", "other store");
    });

    readDb(session, (db) => {
      assert.deepEqual(getDoc(db, "quota", "k"), { n: 2 });
      assert.equal(getDoc(db, "dead_cli", "k"), "other store");
      assert.equal(getDoc(db, "quota", "absent"), undefined);
      assert.deepEqual(rows(db, "SELECT key, body FROM quota"), [
        { key: "k", body: '{"n":2}' },
      ]);
    });
  });

  test("putDocOnce keeps the first body and reports whether it inserted", (t) => {
    const session = withDocs(t);

    const result = writeDb(session, (tx) => [
      putDocOnce(tx, "build_cache", "k", { first: true }),
      putDocOnce(tx, "build_cache", "k", { first: false }),
    ]);

    assert.deepEqual(result, [
      { inserted: true, body: { first: true } },
      { inserted: false, body: { first: true } },
    ]);
  });

  test("listDocs and deleteDocs match a literal prefix in key order", (t) => {
    const session = withDocs(t);

    writeDb(session, (tx) => {
      for (const key of ["b/2", "a%x", "b/1", "a_x", "ab", "B/3"]) {
        putDoc(tx, "diagnostics", key, key);
      }
    });

    readDb(session, (db) => {
      assert.deepEqual(
        listDocs(db, "diagnostics", "b/").map((doc) => doc.key),
        ["b/1", "b/2"]
      );
      assert.deepEqual(
        listDocs(db, "diagnostics", "a%").map((doc) => doc.key),
        ["a%x"]
      );
      assert.deepEqual(
        listDocs(db, "diagnostics", "").map((doc) => doc.key),
        ["B/3", "a%x", "a_x", "ab", "b/1", "b/2"]
      );
      assert.deepEqual(listDocs(db, "quota", ""), []);
    });
    assert.equal(
      writeDb(session, (tx) => deleteDocs(tx, "diagnostics", "b/")),
      2
    );
    assert.equal(
      writeDb(session, (tx) => deleteDocs(tx, "diagnostics", "a_")),
      1
    );
    assert.deepEqual(
      readDb(session, (db) => listDocs(db, "diagnostics", "")).map(
        (doc) => doc.key
      ),
      ["B/3", "a%x", "ab"]
    );
  });

  test("doc writes outside a writeDb transaction throw a plain error", (t) => {
    const session = withDocs(t);

    readDb(session, (db) => {
      assert.throws(() => {
        putDoc(db, "quota", "k", 1);
      }, isPlainError);
      assert.throws(() => {
        putDocOnce(db, "quota", "k", 1);
      }, isPlainError);
      assert.throws(() => {
        deleteDocs(db, "quota", "");
      }, isPlainError);
      assert.deepEqual(listDocs(db, "quota", ""), []);
    });
  });
});

describe("session database file", () => {
  test("creation then readDb round-trips through session.db and leaves no journal file", (t) => {
    const { session, counts } = fileSession(t);

    createSessionDb(session, { manifest, records: [seed(1)] });

    assert.equal(sessionDbExists(session), true);
    assert.equal(
      readDb(session, (db) => rows(db, "SELECT key FROM ledger_rows")).length,
      1
    );
    assert.deepEqual(counts, { opens: 2, closes: 2 });
    assert.deepEqual(fs.readdirSync(session), [SESSION_DB]);
  });

  test("the file factory refuses existing mode for a missing database without creating a file", (t) => {
    const { session, counts } = fileSession(t);

    assert.deepEqual(
      toolError(() => fileSessionDbFactory.open(session, "existing")),
      { exit: 2, reason: "state-unreadable" }
    );
    assert.deepEqual(
      toolError(() => openSessionDb(session)),
      { exit: 2, reason: "state-unreadable" }
    );
    assert.deepEqual(counts, { opens: 0, closes: 0 });
    assert.deepEqual(fs.readdirSync(session), []);
  });

  test("a file that is not a database refuses state-unreadable and closes its handle", (t) => {
    const { session, counts } = fileSession(t);

    fs.writeFileSync(
      path.join(session, SESSION_DB),
      "this is not a database file, it is plain text padded beyond one header ".repeat(
        8
      )
    );

    assert.deepEqual(
      toolError(() => readDb(session, () => 1)),
      { exit: 2, reason: "state-unreadable" }
    );
    assert.deepEqual(counts, { opens: 1, closes: 1 });
  });

  test("peekSessionDb maps a file that is not a database to state-unreadable and closes its handle", (t) => {
    const { session, counts } = fileSession(t);

    fs.writeFileSync(
      path.join(session, SESSION_DB),
      "this is not a database file, it is plain text padded beyond one header ".repeat(
        8
      )
    );

    assert.deepEqual(
      toolError(() => peekSessionDb(session)),
      { exit: 2, reason: "state-unreadable" }
    );
    assert.deepEqual(counts, { opens: 1, closes: 1 });
  });

  test("peekSessionDb on a database locked by another connection refuses lock-held and closes its handle", (t) => {
    const { session, counts, reset } = fileSession(t);

    createSessionDb(session, { manifest });
    reset();

    const holder = new (getSqlite().DatabaseSync)(
      path.join(session, SESSION_DB)
    );

    try {
      // An exclusive lock blocks readers as well as writers.
      holder.exec("BEGIN EXCLUSIVE");
      assert.deepEqual(
        toolError(() => peekSessionDb(session)),
        { exit: 3, reason: "lock-held" }
      );
      assert.deepEqual(counts, { opens: 1, closes: 1 });
    } finally {
      holder.close();
    }
  });

  test("a writer held by another connection refuses lock-held, writes nothing and closes its handle", (t) => {
    const { session, counts, reset } = fileSession(t);

    createSessionDb(session, { manifest });
    reset();

    const holder = new (getSqlite().DatabaseSync)(
      path.join(session, SESSION_DB)
    );

    try {
      holder.exec("BEGIN IMMEDIATE");

      let called = false;

      assert.deepEqual(
        toolError(() => {
          writeDb(session, (tx) => {
            called = true;
            putDoc(tx, "quota", "k", 1);
          });
        }),
        { exit: 3, reason: "lock-held" }
      );
      assert.equal(called, false);
      assert.deepEqual(counts, { opens: 1, closes: 1 });

      let raw: unknown;

      try {
        const second = new (getSqlite().DatabaseSync)(
          path.join(session, SESSION_DB)
        );

        try {
          second.exec("BEGIN IMMEDIATE");
        } finally {
          second.close();
        }
      } catch (error) {
        raw = error;
      }

      assert.equal(isBusy(raw), true);
    } finally {
      holder.close();
    }

    assert.equal(
      writeDb(session, (tx) => {
        putDoc(tx, "quota", "k", 2);

        return getDoc(tx, "quota", "k");
      }),
      2
    );
  });
});

describe("error classification", () => {
  test("isBusy matches the primary or extended busy code and the locked message only without a code", () => {
    assert.equal(isBusy({ errcode: 5 }), true);
    assert.equal(isBusy({ errcode: 261 }), true);
    assert.equal(isBusy({ errcode: 19, message: "database is locked" }), false);
    assert.equal(isBusy({ message: "database is locked" }), true);
    assert.equal(isBusy({ message: "constraint failed" }), false);
    assert.equal(isBusy("database is locked"), false);
    assert.equal(isBusy(null), false);
  });

  test("schemaRefusal accepts the current version, calls older versions legacy and refuses unknown ones", () => {
    assert.equal(schemaRefusal(SESSION_DB_VERSION), null);
    assert.equal(schemaRefusal(2, 2), null);

    for (const [found, current, expected] of [
      [1, 2, { exit: 4, reason: "legacy-session" }],
      [0, 2, { exit: 2, reason: "state-unreadable" }],
      [3, 2, { exit: 2, reason: "state-unreadable" }],
    ] as const) {
      const refusal = schemaRefusal(found, current);

      assert.deepEqual(
        refusal && { exit: refusal.exit, reason: refusal.reason },
        expected
      );
    }
  });
});
