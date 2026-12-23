import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { renameRetrying } from "../../../skills/dispatch/scripts/lib/node-fs-ext.ts";
import type {
  DeadCliEntry,
  DeadCliKey,
  DeadCliRecord,
  EmptyOutputKey,
  QuotaKey,
} from "../../../skills/dispatch/scripts/lib/quota-record.ts";
import {
  publishDeadCli,
  publishQuotaFailure,
  readDeadCliBreaker,
  readEmptyOutputBreaker,
  readQuotaState,
  recordEmptyOutputFailure,
  reprobeDeadCliBreaker,
  reprobeEmptyOutputBreaker,
  reprobeQuota,
  resetEmptyOutputBreaker,
} from "../../../skills/dispatch/scripts/lib/quota-store.ts";
import {
  createSessionDb,
  listDocs,
  putDoc,
  readDb,
  setSessionDbFactory,
  writeDb,
} from "../../../skills/dispatch/scripts/lib/session-db.ts";
import type { DocStore } from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { canonicalRepositoryRoot } from "../../../skills/dispatch/scripts/lib/session.ts";
import {
  H,
  emptyOutputBreakerOpen,
  quotaSnapshot,
} from "../../../skills/dispatch/scripts/policy/quota.ts";
import { defined } from "../../helpers/guards.ts";
import { memoryFs } from "../../helpers/memory-fs.ts";
import { memorySessionDbFactory } from "../../helpers/session-db.ts";

const key: QuotaKey = { platform: "codex", model: null, mode: "cli" };
const emptyKey: EmptyOutputKey = { platform: "codex", model: "m" };
const now = 100 * H + 100;

const deadFailure: DeadCliEntry = {
  kind: "round-failure",
  review: "A",
  round: 1,
  cls: "empty-output",
};

// SECTION: fixture

// Independent of the store: these helpers spell the docs keys the way the former files were named.
const hashOf = (parts: readonly (string | null)[]) =>
  crypto
    .createHash("sha256")
    .update(JSON.stringify(["v2", ...parts]))
    .digest("hex");

const quotaBase = (target: QuotaKey = key) =>
  `.state/quota/${hashOf([target.platform, target.model, target.mode])}`;

const emptyOutputBase = (target: EmptyOutputKey) =>
  `.state/quota/empty-output-${hashOf([target.platform, target.model])}`;

const deadCliBase = (target: DeadCliKey) =>
  `.state/quota/dead-cli/${hashOf([target.platform, target.slot])}`;

/** A session whose files and database both live in memory, so the test creates nothing on disk. */
const setup = () => {
  const root = path.join(
    path.parse(os.tmpdir()).root,
    `quota-state-${crypto.randomUUID()}`
  );

  const restoreFs = memoryFs(root);
  const memory = memorySessionDbFactory();

  setSessionDbFactory(memory.factory);

  const repo = path.join(root, "repo");

  const sessionDir = path.join(
    repo,
    ".scratch",
    "dispatch-skills",
    "20261023T0000Z-test"
  );

  fs.mkdirSync(sessionDir, { recursive: true });
  createSessionDb(sessionDir, {
    manifest: {
      schemaVersion: 1,
      folderName: path.basename(sessionDir),
      sessionId: "test",
      safeSessionId: "test",
      repositoryRoot: canonicalRepositoryRoot(repo),
    },
  });

  const options = { sessionDir, repositoryRoot: repo, bucketWidth: H };

  const capture = (keys: QuotaKey[] = [key], clock = now) => {
    const state = readQuotaState(options, keys, clock);

    return {
      ...state,
      snapshot: quotaSnapshot(
        keys,
        state.generations,
        state.observations,
        clock
      ),
    };
  };

  const docs = (store: DocStore, prefix = "") =>
    readDb(sessionDir, (db) => listDocs(db, store, prefix));

  const put = (store: DocStore, docKey: string, body: unknown) => {
    writeDb(sessionDir, (tx) => {
      putDoc(tx, store, docKey, body);
    });
  };

  return {
    root,
    repo,
    sessionDir,
    options,
    memory,
    capture,
    docs,
    put,
    cleanup: () => {
      setSessionDbFactory(null);
      memory.dispose();
      restoreFs();
    },
  };
};

type Fixture = ReturnType<typeof setup>;

/** Runs `body` on a fresh fixture and always cleans it up. */
const withFixture = (body: (f: Fixture) => void) => () => {
  const f = setup();

  try {
    body(f);
  } finally {
    f.cleanup();
  }
};

const marker = (f: Fixture, target: QuotaKey = key) =>
  defined(f.capture([target]).generations[0]);

const busy = () =>
  Object.assign(new Error("database is locked"), { errcode: 5 });

/** Refuses every new connection as a busy database. */
const refuseConnections = (f: Fixture) => {
  const { factory } = f.memory;

  setSessionDbFactory({
    ...factory,
    open: () => {
      throw busy();
    },
  });
};

/** Lets connections open and read but refuses every write transaction as busy. */
const refuseWrites = (f: Fixture) => {
  const raw = f.memory.factory.open(f.sessionDir, "existing");
  const exec = raw.exec.bind(raw);

  raw.exec = (sql: string) => {
    if (sql === "BEGIN IMMEDIATE") {
      throw busy();
    }

    exec(sql);
  };
};

const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;

/** Makes the first claim of `docKey` meet `body`, as if another process had inserted it between the claimer's read and its insert; a claim that then finds the row keeps it. */
const competeFor = (
  f: Fixture,
  store: DocStore,
  docKey: string,
  body: unknown
) => {
  writeDb(f.sessionDir, (tx) => {
    tx.exec(
      `CREATE TRIGGER compete BEFORE INSERT ON docs WHEN NEW.store = ${literal(store)} AND NEW.key = ${literal(docKey)} AND NOT EXISTS (SELECT 1 FROM docs WHERE store = NEW.store AND key = NEW.key) BEGIN INSERT INTO docs(store, key, body) VALUES (NEW.store, NEW.key, ${literal(JSON.stringify(body))}); END`
    );
  });
};

// SECTION: session access

test("a legacy session without session.db refuses quota access as legacy-session", () => {
  const f = setup();

  try {
    const legacy = path.join(f.root, "legacy-session");
    fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(path.join(legacy, "manifest.json"), "{}");

    const read = readQuotaState(
      { ...f.options, sessionDir: legacy },
      [key],
      now
    );

    assert.equal(read.warnings.length, 1);
    assert.deepEqual(read.generations, []);
    assert.throws(
      () => reprobeQuota({ ...f.options, sessionDir: legacy }, key),
      { reason: "legacy-session", exit: 4 }
    );
  } finally {
    f.cleanup();
  }
});

test(
  "a foreign repository root refuses every quota access and writes no row",
  withFixture((f) => {
    const otherRepo = path.join(f.root, "other-repo");
    const foreign = { ...f.options, repositoryRoot: otherRepo };

    fs.mkdirSync(otherRepo);

    assert.throws(
      () => reprobeQuota(foreign, key),
      /Quota session ownership mismatch/u
    );
    assert.throws(
      () => reprobeEmptyOutputBreaker(foreign, emptyKey, now),
      /Quota session ownership mismatch/u
    );
    assert.deepEqual(readQuotaState(foreign, [key], now).generations, []);
    assert.equal(readQuotaState(foreign, [key], now).warnings.length, 1);
    assert.equal(
      publishQuotaFailure(
        foreign,
        key,
        "00000000-0000-4000-8000-000000000001",
        now
      ).published,
      false
    );
    assert.equal(
      recordEmptyOutputFailure(foreign, emptyKey, now).published,
      false
    );
    assert.throws(() =>
      publishDeadCli(
        foreign,
        { platform: "codex", slot: "codex[0]" },
        deadFailure,
        now
      )
    );

    for (const store of ["quota", "empty_output", "dead_cli"] as const) {
      assert.deepEqual(f.docs(store), [], store);
    }
  })
);

const invalidScope = { message: /Invalid quota key or bucket width/u };

test(
  "an invalid key or bucket width raises the quota scope error and writes no row",
  withFixture((f) => {
    const blankTarget = { ...key, platform: " " };
    const longModel = { ...key, model: "m".repeat(2048) };

    for (const target of [blankTarget, longModel]) {
      assert.throws(() => reprobeQuota(f.options, target), invalidScope);
      assert.equal(f.capture([target]).warnings.length, 1);
    }

    for (const bucketWidth of [0, -1, 1.5]) {
      assert.throws(
        () => reprobeQuota({ ...f.options, bucketWidth }, key),
        invalidScope
      );
    }

    assert.deepEqual(f.docs("quota"), []);
  })
);

test("a transient sharing refusal on rename is retried before the rename succeeds", ({
  mock,
}) => {
  let waited = 0;
  mock.method(
    Atomics,
    "wait",
    (_array: Int32Array, _index: number, _value: number, timeout: number) => {
      waited += timeout;

      return "timed-out";
    }
  );
  let generation = "old";

  const sharingViolation = Object.assign(
    new Error("Generation marker is open"),
    { code: "EPERM" }
  );

  renameRetrying("pending.json", "generation.json", {
    os: "win32",
    rename() {
      if (waited < 3200) {
        throw sharingViolation;
      }

      generation = "new";
    },
  });
  assert.equal(generation, "new");
});

// SECTION: generations and buckets

test(
  "a first read claims one generation and later reads return it without writing",
  withFixture((f) => {
    const first = marker(f);

    assert.equal(first.schemaVersion, 2);
    assert.deepEqual(first.key, key);
    assert.deepEqual(f.docs("quota"), [
      { key: `${quotaBase()}/generation.json`, body: first },
    ]);
    assert.deepEqual(marker(f), first);
    assert.equal(f.docs("quota").length, 1);
  })
);

test(
  "old bucket volume cannot hide valid current and previous bucket evidence",
  withFixture((f) => {
    const { generation } = marker(f);

    for (let bucket = 1; bucket <= 10; bucket += 1) {
      assert.equal(
        publishQuotaFailure(f.options, key, generation, bucket * H).published,
        true
      );
    }

    const at = 100 * H - 1;
    publishQuotaFailure(f.options, key, generation, at);
    publishQuotaFailure(f.options, key, generation, 100 * H);
    const state = f.capture([key], 100 * H + 1);
    assert.equal(defined(state.snapshot.decisions[0]).skipped, true);
    assert.equal(state.observations.length, 2);
    assert.equal(f.docs("quota", `${quotaBase()}/`).length, 13);

    f.put("quota", `${quotaBase()}/${generation}.100.json`, "{");
    assert.equal(
      defined(f.capture([key], 100 * H + 1).snapshot.decisions[0]).skipped,
      true
    );
  })
);

test(
  "same-bucket failures coalesce into the first row and a new bucket adds one",
  withFixture((f) => {
    const { generation } = marker(f);
    const bucketKey = `${quotaBase()}/${generation}.${Math.floor(now / H)}.json`;

    assert.equal(
      publishQuotaFailure(f.options, key, generation, now).published,
      true
    );

    const [stored] = f.docs("quota", bucketKey);

    assert.equal(
      publishQuotaFailure(f.options, key, generation, now + 10).published,
      false
    );
    assert.deepEqual(f.docs("quota", bucketKey), [stored]);
    assert.equal(
      publishQuotaFailure(f.options, key, generation, now + H).published,
      true
    );
    assert.equal(f.docs("quota", `${quotaBase()}/`).length, 3);
  })
);

test(
  "a marker row inserted between the read and the claim is adopted, not the creator's generation",
  withFixture((f) => {
    const competitor = {
      schemaVersion: 2,
      key,
      generation: crypto.randomUUID(),
    };

    competeFor(f, "quota", `${quotaBase()}/generation.json`, competitor);

    const state = f.capture();

    assert.deepEqual(state.generations, [competitor]);
    assert.deepEqual(f.docs("quota"), [
      { key: `${quotaBase()}/generation.json`, body: competitor },
    ]);
  })
);

test(
  "a stale-generation completion adds a row beside the marker and never changes it",
  withFixture((f) => {
    const old = marker(f);
    const fresh = reprobeQuota(f.options, key);

    assert.equal(
      publishQuotaFailure(f.options, key, old.generation, now).published,
      true
    );
    assert.deepEqual(marker(f), fresh);
    assert.equal(defined(f.capture().snapshot.decisions[0]).skipped, false);
  })
);

test(
  "reprobe replaces the marker with one upsert and returns the stored generation without a warning",
  withFixture((f) => {
    const old = marker(f);

    publishQuotaFailure(f.options, key, old.generation, now);
    assert.equal(defined(f.capture().snapshot.decisions[0]).skipped, true);

    const fresh = reprobeQuota(f.options, key);

    assert.deepEqual(Object.keys(fresh).toSorted(), [
      "generation",
      "key",
      "schemaVersion",
    ]);
    assert.notEqual(fresh.generation, old.generation);
    assert.deepEqual(
      f.docs("quota", `${quotaBase()}/generation.json`).map((row) => row.body),
      [fresh]
    );
    assert.equal(defined(f.capture().snapshot.decisions[0]).skipped, false);
    assert.equal(
      fs.existsSync(path.join(f.sessionDir, ".state", "quota")),
      false
    );
  })
);

test(
  "reprobe creates the marker for a key that has none",
  withFixture((f) => {
    const fresh = reprobeQuota(f.options, key);

    assert.deepEqual(marker(f), fresh);
  })
);

test(
  "malformed, oversized, unsupported and future records use normal routing",
  withFixture((f) => {
    const badGenerations: [string, (target: QuotaKey) => unknown][] = [
      ["malformed", () => "{"],
      [
        "oversized",
        (target) => ({
          schemaVersion: 2,
          key: target,
          generation: crypto.randomUUID(),
          padding: "x".repeat(8193),
        }),
      ],
      ["schemaVersion 1", () => ({ schemaVersion: 1 })],
      ["schemaVersion 3", () => ({ schemaVersion: 3 })],
      [
        "legacy provider key",
        (target) => ({
          schemaVersion: 2,
          key: {
            provider: target.platform,
            model: target.model,
            mode: target.mode,
          },
          generation: "00000000-0000-4000-8000-000000000001",
        }),
      ],
    ];

    for (const [index, [label, makeCorrupt]] of badGenerations.entries()) {
      const target: QuotaKey = { ...key, model: `bad-gen-${index}` };
      f.capture([target]);
      f.put(
        "quota",
        `${quotaBase(target)}/generation.json`,
        makeCorrupt(target)
      );
      const state = f.capture([target]);
      assert.equal(defined(state.snapshot.decisions[0]).skipped, false, label);
      assert.equal(state.warnings.length, 1, label);
    }

    const badObservations: [
      string,
      (generation: { generation: string }, target: QuotaKey) => unknown,
    ][] = [
      ["malformed", () => "{"],
      [
        "oversized",
        (generation, target) => ({
          schemaVersion: 2,
          key: target,
          generation: generation.generation,
          bucket: Math.floor(now / H),
          observedAt: now,
          padding: "x".repeat(4097),
        }),
      ],
      ["schemaVersion 1", () => ({ schemaVersion: 1 })],
      ["schemaVersion 3", () => ({ schemaVersion: 3 })],
      [
        "legacy provider key",
        (generation, target) => ({
          schemaVersion: 2,
          key: {
            provider: target.platform,
            model: target.model,
            mode: target.mode,
          },
          generation: generation.generation,
          bucket: Math.floor(now / H),
          observedAt: now,
        }),
      ],
      [
        "future",
        (generation, target) => ({
          schemaVersion: 2,
          key: target,
          generation: generation.generation,
          bucket: Math.floor(now / H),
          observedAt: now + 1,
        }),
      ],
    ];

    for (const [index, [label, makeCorrupt]] of badObservations.entries()) {
      const target: QuotaKey = { ...key, model: `bad-obs-${index}` };
      const stored = marker(f, target);

      f.put(
        "quota",
        `${quotaBase(target)}/${stored.generation}.${Math.floor(now / H)}.json`,
        makeCorrupt(stored, target)
      );
      const state = f.capture([target]);
      assert.equal(defined(state.snapshot.decisions[0]).skipped, false, label);
      assert.equal(state.warnings.length, 1, label);
    }
  })
);

// SECTION: empty-output breaker

/** A well-formed failure record at seq 2 for `target`; corrupt cases spread it and break one field. */
const failureRecord = (target: EmptyOutputKey) => ({
  schemaVersion: 2,
  kind: "empty-output-failure",
  platform: target.platform,
  model: target.model,
  seq: 2,
  observedAt: now,
});

test(
  "empty-output breaker persists monotonic records and closes on a later reset",
  withFixture((f) => {
    const base = emptyOutputBase(emptyKey);
    const snapshot = () => readEmptyOutputBreaker(f.options, emptyKey);

    assert.deepEqual(snapshot(), { records: [], warnings: [] });

    assert.equal(
      recordEmptyOutputFailure(f.options, emptyKey, now).published,
      true
    );
    assert.equal(
      recordEmptyOutputFailure(f.options, emptyKey, now).published,
      true
    );
    assert.deepEqual(
      f.docs("empty_output").map((row) => row.key),
      [`${base}/1.json`, `${base}/2.json`]
    );
    assert.equal(emptyOutputBreakerOpen(snapshot()), true);

    resetEmptyOutputBreaker(f.options, emptyKey, now);
    assert.equal(emptyOutputBreakerOpen(snapshot()), false);

    recordEmptyOutputFailure(f.options, emptyKey, now);
    assert.equal(emptyOutputBreakerOpen(snapshot()), false);
    assert.equal(f.docs("empty_output").length, 4);
    assert.deepEqual(f.docs("empty_output", `${base}/3.json`), [
      {
        key: `${base}/3.json`,
        body: {
          schemaVersion: 2,
          kind: "empty-output-reset",
          platform: "codex",
          model: "m",
          seq: 3,
          observedAt: now,
        },
      },
    ]);
    assert.equal(
      fs.existsSync(path.join(f.sessionDir, ".state", "quota")),
      false
    );
  })
);

test(
  "empty-output keys keep a null model and the string null apart",
  withFixture((f) => {
    const nullKey: EmptyOutputKey = { platform: "codex", model: null };
    const stringKey: EmptyOutputKey = { platform: "codex", model: "null" };

    recordEmptyOutputFailure(f.options, nullKey, now);
    recordEmptyOutputFailure(f.options, nullKey, now);

    assert.equal(
      emptyOutputBreakerOpen(readEmptyOutputBreaker(f.options, nullKey)),
      true
    );
    assert.equal(
      emptyOutputBreakerOpen(readEmptyOutputBreaker(f.options, stringKey)),
      false
    );
    assert.deepEqual(
      f.docs("empty_output", `${emptyOutputBase(stringKey)}/`),
      []
    );
  })
);

test(
  "empty-output sequence allocation takes the seq after the highest stored row without changing it",
  withFixture((f) => {
    const base = emptyOutputBase(emptyKey);

    f.put("empty_output", `${base}/2.json`, "pre-existing");

    assert.equal(
      recordEmptyOutputFailure(f.options, emptyKey, now).published,
      true
    );
    assert.deepEqual(
      f
        .docs("empty_output")
        .map((row) => [row.key, row.body === "pre-existing"]),
      [
        [`${base}/2.json`, true],
        [`${base}/3.json`, false],
      ]
    );
  })
);

test(
  "a row inserted at the next seq between the read and the claim stays unchanged and the record lands one seq later",
  withFixture((f) => {
    const base = emptyOutputBase(emptyKey);

    recordEmptyOutputFailure(f.options, emptyKey, now);

    const competitor = {
      schemaVersion: 2,
      kind: "empty-output-failure",
      platform: "codex",
      model: "m",
      seq: 2,
      observedAt: now + 7,
    };

    competeFor(f, "empty_output", `${base}/2.json`, competitor);

    assert.equal(
      recordEmptyOutputFailure(f.options, emptyKey, now).published,
      true
    );
    assert.deepEqual(
      f.docs("empty_output").map((row) => [row.key, row.body]),
      [
        [`${base}/1.json`, { ...competitor, seq: 1, observedAt: now }],
        [`${base}/2.json`, competitor],
        [`${base}/3.json`, { ...competitor, seq: 3, observedAt: now }],
      ]
    );
  })
);

test(
  "sequence order is numeric past 9 to 10, for both the next seq and the reset boundary",
  withFixture((f) => {
    const base = emptyOutputBase(emptyKey);

    for (let count = 0; count < 9; count += 1) {
      recordEmptyOutputFailure(f.options, emptyKey, now);
    }

    assert.equal(reprobeEmptyOutputBreaker(f.options, emptyKey, now).seq, 10);
    recordEmptyOutputFailure(f.options, emptyKey, now);

    assert.equal(f.docs("empty_output").length, 11);
    assert.equal(
      f.docs("empty_output", `${base}/11.json`).length,
      1,
      "the record after seq 10 takes seq 11, not a repeat of text-order 10"
    );

    const snapshot = readEmptyOutputBreaker(f.options, emptyKey);

    assert.deepEqual(
      snapshot.records.map((record) => record.seq),
      [10, 11]
    );
    assert.equal(emptyOutputBreakerOpen(snapshot), false);
  })
);

test(
  "malformed, oversized, unsupported and wrong-shape empty-output records fail open",
  withFixture((f) => {
    const cases: [string, (target: EmptyOutputKey) => unknown][] = [
      ["malformed", () => "{"],
      [
        "oversized",
        (target) => ({ ...failureRecord(target), padding: "x".repeat(4097) }),
      ],
      [
        "schemaVersion 1",
        (target) => ({ ...failureRecord(target), schemaVersion: 1 }),
      ],
      [
        "schemaVersion 3",
        (target) => ({ ...failureRecord(target), schemaVersion: 3 }),
      ],
      [
        "legacy provider field",
        (target) => ({
          ...failureRecord(target),
          platform: undefined,
          provider: "codex",
        }),
      ],
      ["wrong seq", (target) => ({ ...failureRecord(target), seq: 9 })],
    ];

    for (const [index, [label, makeCorrupt]] of cases.entries()) {
      const target: EmptyOutputKey = {
        platform: "codex",
        model: `corrupt-${index}`,
      };

      recordEmptyOutputFailure(f.options, target, now);
      recordEmptyOutputFailure(f.options, target, now);
      assert.equal(
        emptyOutputBreakerOpen(readEmptyOutputBreaker(f.options, target)),
        true,
        label
      );
      f.put(
        "empty_output",
        `${emptyOutputBase(target)}/2.json`,
        makeCorrupt(target)
      );

      const snapshot = readEmptyOutputBreaker(f.options, target);

      assert.equal(emptyOutputBreakerOpen(snapshot), false, label);
      assert.equal(snapshot.warnings.length, 1, label);
    }
  })
);

test(
  "reprobe appends a reset that closes the breaker",
  withFixture((f) => {
    recordEmptyOutputFailure(f.options, emptyKey, now);
    recordEmptyOutputFailure(f.options, emptyKey, now);
    assert.equal(
      emptyOutputBreakerOpen(readEmptyOutputBreaker(f.options, emptyKey)),
      true
    );

    const reset = reprobeEmptyOutputBreaker(f.options, emptyKey, now);

    assert.equal(reset.kind, "empty-output-reset");
    assert.equal(reset.seq, 3);
    assert.equal(
      emptyOutputBreakerOpen(readEmptyOutputBreaker(f.options, emptyKey)),
      false
    );
  })
);

test(
  "empty-output records leave mode-keyed quota state unchanged",
  withFixture((f) => {
    const { generation } = marker(f);

    publishQuotaFailure(f.options, key, generation, now);
    recordEmptyOutputFailure(f.options, emptyKey, now);
    recordEmptyOutputFailure(f.options, emptyKey, now);

    assert.equal(defined(f.capture().snapshot.decisions[0]).skipped, true);
  })
);

// SECTION: dead-CLI store

test(
  "dead-CLI store hashes the slot into the key and gives each publish its own seq",
  withFixture((f) => {
    const target: DeadCliKey = { platform: "codex", slot: "codex[0]" };
    const first = publishDeadCli(f.options, target, deadFailure, now);
    const second = publishDeadCli(f.options, target, deadFailure, now);

    assert.deepEqual(first, {
      schemaVersion: 2,
      ...deadFailure,
      ...target,
      seq: 1,
      observedAt: now,
    });
    assert.equal(second.seq, 2);

    assert.deepEqual(
      f.docs("dead_cli").map((row) => row.key),
      [`${deadCliBase(target)}/1.json`, `${deadCliBase(target)}/2.json`]
    );
    assert.ok(f.docs("dead_cli").every((row) => !row.key.includes("codex[0]")));
    assert.deepEqual(readDeadCliBreaker(f.options, target).records, [
      first,
      second,
    ]);
    assert.deepEqual(
      readDeadCliBreaker(f.options, { platform: "codex", slot: "codex[1]" })
        .records,
      []
    );
  })
);

test(
  "dead-CLI store reads only the records since the latest reset",
  withFixture((f) => {
    const target: DeadCliKey = { platform: "claude", slot: "claude[0]" };

    publishDeadCli(f.options, target, deadFailure, now);
    publishDeadCli(
      f.options,
      target,
      { kind: "round-reset", reason: "settled" },
      now
    );
    publishDeadCli(f.options, target, deadFailure, now);

    assert.deepEqual(
      readDeadCliBreaker(f.options, target).records.map((record) => record.seq),
      [2, 3]
    );
  })
);

test(
  "dead-CLI sequence order is numeric past 9 to 10",
  withFixture((f) => {
    const target: DeadCliKey = { platform: "codex", slot: "codex[0]" };

    for (let count = 0; count < 9; count += 1) {
      publishDeadCli(f.options, target, deadFailure, now);
    }

    publishDeadCli(
      f.options,
      target,
      { kind: "round-reset", reason: "settled" },
      now
    );
    publishDeadCli(f.options, target, deadFailure, now);

    assert.deepEqual(
      readDeadCliBreaker(f.options, target).records.map((record) => record.seq),
      [10, 11]
    );
  })
);

test(
  "dead-CLI store reads corrupt, oversized, unsupported, wrong-seq and incomplete records as closed",
  withFixture((f) => {
    const rows: [string, (valid: DeadCliRecord) => unknown][] = [
      ["malformed", () => "{"],
      ["oversized", (valid) => ({ ...valid, padding: "x".repeat(4097) })],
      ["legacy schemaVersion 1", (valid) => ({ ...valid, schemaVersion: 1 })],
      [
        "unsupported schemaVersion 3",
        (valid) => ({ ...valid, schemaVersion: 3 }),
      ],
      [
        "legacy provider field",
        (valid) => ({
          ...valid,
          platform: undefined,
          provider: valid.platform,
        }),
      ],
      ["wrong seq", (valid) => ({ ...valid, seq: 7 })],
      ["failure without review", (valid) => ({ ...valid, review: undefined })],
      ["failure without round", (valid) => ({ ...valid, round: undefined })],
      [
        "failure of a class outside the skip set",
        (valid) => ({ ...valid, cls: "auth" }),
      ],
    ];

    for (const [index, [label, corrupt]] of rows.entries()) {
      const target: DeadCliKey = { platform: "copilot", slot: `slot-${index}` };

      publishDeadCli(f.options, target, deadFailure, now);

      const valid = publishDeadCli(f.options, target, deadFailure, now);

      assert.equal(readDeadCliBreaker(f.options, target).records.length, 2);
      f.put("dead_cli", `${deadCliBase(target)}/2.json`, corrupt(valid));
      assert.deepEqual(
        readDeadCliBreaker(f.options, target).records,
        [],
        label
      );
    }
  })
);

test(
  "a timed-out or model-not-found round failure is stored and reads back",
  withFixture((f) => {
    for (const cls of ["timeout", "model-not-found"] as const) {
      const target: DeadCliKey = { platform: "codex", slot: `codex-${cls}` };

      const stored = publishDeadCli(
        f.options,
        target,
        { ...deadFailure, cls },
        now
      );

      assert.deepEqual(readDeadCliBreaker(f.options, target).records, [stored]);
      assert.ok(stored.kind === "round-failure" && stored.cls === cls);
    }
  })
);

test(
  "dead-CLI reprobe resets only the slots of the named platform",
  withFixture((f) => {
    const targets: DeadCliKey[] = [
      { platform: "codex", slot: "codex[0]" },
      { platform: "codex", slot: "codex[1]" },
      { platform: "claude", slot: "claude[0]" },
    ];

    for (const target of targets) {
      publishDeadCli(f.options, target, deadFailure, now);
    }

    reprobeDeadCliBreaker(f.options, "codex", now + 1);

    assert.deepEqual(
      targets.map((target) =>
        readDeadCliBreaker(f.options, target).records.map((record) => [
          record.kind,
          record.seq,
          record.observedAt,
        ])
      ),
      [
        [["round-reset", 2, now + 1]],
        [["round-reset", 2, now + 1]],
        [["round-failure", 1, now]],
      ]
    );

    const [reset] = readDeadCliBreaker(f.options, defined(targets[0])).records;

    assert.ok(reset?.kind === "round-reset" && reset.reason === "reprobe");
    assert.equal("round" in reset, false);
  })
);

test(
  "dead-CLI reprobe writes nothing without a store and skips a wrong-shape sibling",
  withFixture((f) => {
    reprobeDeadCliBreaker(f.options, "codex", now);
    assert.deepEqual(f.docs("dead_cli"), []);

    const live: DeadCliKey = { platform: "codex", slot: "codex[0]" };
    const corrupt: DeadCliKey = { platform: "codex", slot: "codex[1]" };

    publishDeadCli(f.options, live, deadFailure, now);
    publishDeadCli(f.options, corrupt, deadFailure, now);
    f.put("dead_cli", `${deadCliBase(corrupt)}/1.json`, { not: "a record" });

    reprobeDeadCliBreaker(f.options, "codex", now + 1);

    assert.deepEqual(
      readDeadCliBreaker(f.options, live).records.map((record) => record.kind),
      ["round-reset"]
    );
    assert.deepEqual(readDeadCliBreaker(f.options, corrupt).records, []);
    assert.equal(f.docs("dead_cli", `${deadCliBase(corrupt)}/`).length, 1);
  })
);

// SECTION: database refusals

test(
  "fail-open reads and publishes survive a busy database while the reprobe surfaces it",
  withFixture((f) => {
    const { generation } = marker(f);
    const deadTarget: DeadCliKey = { platform: "codex", slot: "codex[0]" };

    recordEmptyOutputFailure(f.options, emptyKey, now);
    refuseConnections(f);

    const state = readQuotaState(f.options, [key], now);

    assert.deepEqual(state.generations, []);
    assert.equal(state.warnings.length, 1);
    assert.equal(
      publishQuotaFailure(f.options, key, generation, now).published,
      false
    );
    assert.equal(
      recordEmptyOutputFailure(f.options, emptyKey, now).published,
      false
    );
    assert.equal(
      resetEmptyOutputBreaker(f.options, emptyKey, now).published,
      false
    );
    assert.deepEqual(readEmptyOutputBreaker(f.options, emptyKey).records, []);
    assert.equal(
      readEmptyOutputBreaker(f.options, emptyKey).warnings.length,
      1
    );
    assert.deepEqual(readDeadCliBreaker(f.options, deadTarget).records, []);

    for (const refused of [
      () => reprobeQuota(f.options, key),
      () => reprobeEmptyOutputBreaker(f.options, emptyKey, now),
      () => publishDeadCli(f.options, deadTarget, deadFailure, now),
      () => {
        reprobeDeadCliBreaker(f.options, "codex", now);
      },
    ]) {
      assert.throws(refused, { reason: "lock-held", exit: 3 });
    }
  })
);

test(
  "a database that refuses writes stays readable, fails open on publish and throws lock-held on reprobe",
  withFixture((f) => {
    const { generation } = marker(f);

    publishQuotaFailure(f.options, key, generation, now);
    refuseWrites(f);

    assert.equal(defined(f.capture().snapshot.decisions[0]).skipped, true);
    assert.equal(
      publishQuotaFailure(f.options, key, generation, now + H).published,
      false
    );
    assert.equal(
      recordEmptyOutputFailure(f.options, emptyKey, now).published,
      false
    );
    assert.throws(() => reprobeQuota(f.options, key), {
      reason: "lock-held",
      exit: 3,
    });
    assert.deepEqual(marker(f).generation, generation);
  })
);
