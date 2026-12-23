import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { isRecord } from "../../../skills/dispatch/scripts/lib/json.ts";
import { renameRetrying } from "../../../skills/dispatch/scripts/lib/node-fs-ext.ts";
import type {
  DeadCliEntry,
  DeadCliKey,
  EmptyOutputKey,
  QuotaKey,
} from "../../../skills/dispatch/scripts/lib/quota-record.ts";
import { quotaStore } from "../../../skills/dispatch/scripts/lib/quota-store.ts";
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
  deadCliFailures,
  emptyOutputBreakerOpen,
  quotaBucket,
} from "../../../skills/dispatch/scripts/policy/quota.ts";
import {
  cliHealth,
  reprobeCli,
} from "../../../skills/dispatch/scripts/toolkit/cli-health.ts";
import { defined } from "../../helpers/guards.ts";
import { memoryFs } from "../../helpers/memory-fs.ts";
import { memorySessionDbFactory } from "../../helpers/session-db.ts";

const key: QuotaKey = { platform: "codex", model: null, mode: "cli" };
const HOUR = 3_600_000;
const emptyKey: EmptyOutputKey = { platform: "codex", model: "m" };
const now = 100 * HOUR + 100;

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

  const store = quotaStore(sessionDir, repo);

  /** Whether a new wave at `clock` skips `target`. */
  const cooling = (target: QuotaKey = key, clock = now) =>
    cliHealth(store).quotaCooling(target, clock);

  /** Records a quota failure of `target` at `at`, as a voice launched then does. */
  const fail = (target: QuotaKey, at: number) =>
    store.observe(store.generation(target), quotaBucket(at), at);

  const docs = (name: DocStore, prefix = "") =>
    readDb(sessionDir, (db) => listDocs(db, name, prefix));

  const put = (name: DocStore, docKey: string, body: unknown) => {
    writeDb(sessionDir, (tx) => {
      putDoc(tx, name, docKey, body);
    });
  };

  return {
    root,
    repo,
    sessionDir,
    store,
    memory,
    cooling,
    fail,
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

const emptyOutput = (f: Fixture, target: EmptyOutputKey = emptyKey) =>
  f.store.appendEmptyOutput(target, "empty-output-failure", now);

const emptyOpen = (f: Fixture, target: EmptyOutputKey = emptyKey) =>
  emptyOutputBreakerOpen(f.store.emptyOutputs(target));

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

test("a legacy session without session.db refuses quota access as legacy-session and skips no launch", () => {
  const f = setup();

  try {
    const legacy = path.join(f.root, "legacy-session");
    fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(path.join(legacy, "manifest.json"), "{}");

    const store = quotaStore(legacy, f.repo);

    assert.throws(() => store.generation(key), {
      reason: "legacy-session",
      exit: 4,
    });
    assert.equal(cliHealth(store).quotaCooling(key, now), false);
  } finally {
    f.cleanup();
  }
});

test(
  "a foreign repository root refuses every quota access and writes no row",
  withFixture((f) => {
    const otherRepo = path.join(f.root, "other-repo");
    const foreign = quotaStore(f.sessionDir, otherRepo);

    fs.mkdirSync(otherRepo);

    for (const refused of [
      () => foreign.generation(key),
      () => foreign.renewGeneration(key),
      () => foreign.appendEmptyOutput(emptyKey, "empty-output-reset", now),
      () =>
        foreign.appendDeadCli(
          { platform: "codex", slot: "codex[0]" },
          deadFailure,
          now
        ),
    ]) {
      assert.throws(refused, /Quota session ownership mismatch/u);
    }

    for (const store of ["quota", "empty_output", "dead_cli"] as const) {
      assert.deepEqual(f.docs(store), [], store);
    }
  })
);

test(
  "an invalid key raises the quota scope error and writes no row",
  withFixture((f) => {
    const blankTarget = { ...key, platform: " " };
    const longModel = { ...key, model: "m".repeat(2048) };

    for (const target of [blankTarget, longModel]) {
      assert.throws(() => f.store.renewGeneration(target), {
        message: /Invalid quota key/u,
        code: "EQUOTA_SCOPE",
      });
      assert.equal(f.cooling(target), false);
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
    const first = f.store.generation(key);

    assert.equal(first.schemaVersion, 2);
    assert.deepEqual(first.key, key);
    assert.deepEqual(f.docs("quota"), [
      { key: `${quotaBase()}/generation.json`, body: first },
    ]);
    assert.deepEqual(f.store.generation(key), first);
    assert.equal(f.docs("quota").length, 1);
  })
);

test(
  "a cooldown covers only the exact platform, model and mode",
  withFixture((f) => {
    f.fail(key, now);

    assert.deepEqual(
      [
        key,
        { ...key, platform: "claude" },
        { ...key, model: "default" },
        { ...key, mode: "desktop" },
      ].map((target) => f.cooling(target)),
      [true, false, false, false]
    );
  })
);

test(
  "old bucket volume cannot hide valid current and previous bucket evidence",
  withFixture((f) => {
    const { generation } = f.store.generation(key);

    for (let bucket = 1; bucket <= 10; bucket += 1) {
      assert.equal(f.fail(key, bucket * HOUR), true);
    }

    f.fail(key, 100 * HOUR - 1);
    f.fail(key, 100 * HOUR);
    assert.equal(f.cooling(key, 100 * HOUR + 1), true);
    assert.equal(f.docs("quota", `${quotaBase()}/`).length, 13);

    f.put("quota", `${quotaBase()}/${generation}.100.json`, "{");
    assert.equal(f.cooling(key, 100 * HOUR + 1), true);
  })
);

test(
  "same-bucket failures coalesce into the first row and a new bucket adds one",
  withFixture((f) => {
    const { generation } = f.store.generation(key);
    const bucketKey = `${quotaBase()}/${generation}.100.json`;

    assert.equal(f.fail(key, now), true);

    const [stored] = f.docs("quota", bucketKey);

    assert.equal(f.fail(key, now + 10), false);
    assert.deepEqual(f.docs("quota", bucketKey), [stored]);
    assert.equal(f.fail(key, now + HOUR), true);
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

    assert.deepEqual(f.store.generation(key), competitor);
    assert.deepEqual(f.docs("quota"), [
      { key: `${quotaBase()}/generation.json`, body: competitor },
    ]);
  })
);

test(
  "a stale-generation completion adds a row beside the marker and never changes it",
  withFixture((f) => {
    const old = f.store.generation(key);
    const fresh = f.store.renewGeneration(key);

    assert.equal(f.store.observe(old, quotaBucket(now), now), true);
    assert.deepEqual(f.store.generation(key), fresh);
    assert.equal(f.cooling(), false);
  })
);

test(
  "a wave records against the generation that admitted its launch, so a reprobe during it wins",
  withFixture((f) => {
    const wave = cliHealth(f.store);

    assert.equal(wave.quotaCooling(key, now), false);
    f.store.renewGeneration(key);
    wave.quotaFailed(key, now);
    assert.equal(f.cooling(), false);
  })
);

test(
  "reprobe replaces the marker with one upsert and returns the stored generation",
  withFixture((f) => {
    const old = f.store.generation(key);

    f.fail(key, now);
    assert.equal(f.cooling(), true);

    const fresh = f.store.renewGeneration(key);

    assert.notEqual(fresh.generation, old.generation);
    assert.deepEqual(
      f.docs("quota", `${quotaBase()}/generation.json`).map((row) => row.body),
      [fresh]
    );
    assert.equal(f.cooling(), false);
    assert.equal(
      fs.existsSync(path.join(f.sessionDir, ".state", "quota")),
      false
    );
  })
);

test(
  "reprobe creates the marker for a key that has none",
  withFixture((f) => {
    const fresh = f.store.renewGeneration(key);

    assert.deepEqual(f.store.generation(key), fresh);
  })
);

test(
  "malformed, oversized, unsupported and future records use normal routing",
  withFixture((f) => {
    const legacyKey = { provider: "codex", model: null, mode: "cli" };

    const badGenerations: [string, object | string][] = [
      ["malformed", "{"],
      ["oversized", { padding: "x".repeat(4097) }],
      ["schemaVersion 1", { schemaVersion: 1 }],
      ["schemaVersion 3", { schemaVersion: 3 }],
      ["legacy provider key", { key: legacyKey }],
      ["generation id", { generation: "not-an-id" }],
    ];

    for (const [index, [label, broken]] of badGenerations.entries()) {
      const target: QuotaKey = { ...key, model: `bad-gen-${index}` };
      const valid = f.store.generation(target);

      f.fail(target, now);
      assert.equal(f.cooling(target), true, label);
      f.put(
        "quota",
        `${quotaBase(target)}/generation.json`,
        typeof broken === "string" ? broken : { ...valid, ...broken }
      );
      assert.equal(f.cooling(target), false, label);
      assert.throws(() => f.store.generation(target), /generation/u, label);
    }

    const badObservations: [string, object | string][] = [
      ["malformed", "{"],
      ["oversized", { padding: "x".repeat(4097) }],
      ["schemaVersion 1", { schemaVersion: 1 }],
      ["schemaVersion 3", { schemaVersion: 3 }],
      ["legacy provider key", { key: legacyKey }],
      ["another key", { key }],
      ["another generation", { generation: crypto.randomUUID() }],
      ["another bucket", { bucket: 99 }],
      ["future", { observedAt: now + 1 }],
    ];

    for (const [index, [label, broken]] of badObservations.entries()) {
      const target: QuotaKey = { ...key, model: `bad-obs-${index}` };
      const { generation } = f.store.generation(target);
      const docKey = `${quotaBase(target)}/${generation}.100.json`;

      f.fail(target, now);

      const [valid] = f.docs("quota", docKey);

      assert.ok(isRecord(valid?.body));
      f.put(
        "quota",
        docKey,
        typeof broken === "string" ? broken : { ...valid.body, ...broken }
      );
      assert.equal(f.cooling(target), false, label);
    }
  })
);

// SECTION: empty-output breaker

test(
  "empty-output breaker persists monotonic records and closes on a later reset",
  withFixture((f) => {
    const base = emptyOutputBase(emptyKey);

    assert.deepEqual(f.store.emptyOutputs(emptyKey), []);

    emptyOutput(f);
    emptyOutput(f);
    assert.deepEqual(
      f.docs("empty_output").map((row) => row.key),
      [`${base}/1.json`, `${base}/2.json`]
    );
    assert.equal(emptyOpen(f), true);

    f.store.appendEmptyOutput(emptyKey, "empty-output-reset", now);
    assert.equal(emptyOpen(f), false);

    emptyOutput(f);
    assert.equal(emptyOpen(f), false);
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

    emptyOutput(f, nullKey);
    emptyOutput(f, nullKey);

    assert.equal(emptyOpen(f, nullKey), true);
    assert.equal(emptyOpen(f, stringKey), false);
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

    assert.equal(emptyOutput(f).seq, 3);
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

    emptyOutput(f);

    const competitor = {
      schemaVersion: 2,
      kind: "empty-output-failure",
      platform: "codex",
      model: "m",
      seq: 2,
      observedAt: now + 7,
    };

    competeFor(f, "empty_output", `${base}/2.json`, competitor);

    assert.equal(emptyOutput(f).seq, 3);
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
      emptyOutput(f);
    }

    f.store.appendEmptyOutput(emptyKey, "empty-output-reset", now);
    assert.equal(emptyOutput(f).seq, 11);
    assert.equal(
      f.docs("empty_output", `${base}/11.json`).length,
      1,
      "the record after seq 10 takes seq 11, not a repeat of text-order 10"
    );
    assert.deepEqual(
      f.store
        .emptyOutputs(emptyKey)
        .slice(0, 3)
        .map((record) => record?.seq),
      [11, 10, 9]
    );
    assert.equal(emptyOpen(f), false);
  })
);

test(
  "malformed, oversized, unsupported and wrong-shape empty-output records fail open",
  withFixture((f) => {
    const cases: [string, object | string][] = [
      ["malformed", "{"],
      ["oversized", { padding: "x".repeat(4097) }],
      ["schemaVersion 1", { schemaVersion: 1 }],
      ["schemaVersion 3", { schemaVersion: 3 }],
      ["legacy provider field", { platform: undefined, provider: "codex" }],
      ["wrong seq", { seq: 9 }],
    ];

    for (const [index, [label, broken]] of cases.entries()) {
      const target: EmptyOutputKey = {
        platform: "codex",
        model: `corrupt-${index}`,
      };

      emptyOutput(f, target);

      const valid = emptyOutput(f, target);

      assert.equal(emptyOpen(f, target), true, label);
      f.put(
        "empty_output",
        `${emptyOutputBase(target)}/2.json`,
        typeof broken === "string" ? broken : { ...valid, ...broken }
      );
      assert.equal(f.store.emptyOutputs(target)[0], null, label);
      assert.equal(emptyOpen(f, target), false, label);
    }
  })
);

test(
  "empty-output records leave mode-keyed quota state unchanged",
  withFixture((f) => {
    f.fail(key, now);
    emptyOutput(f);
    emptyOutput(f);

    assert.equal(f.cooling(), true);
  })
);

// SECTION: dead-CLI store

test(
  "dead-CLI store hashes the slot into the key and gives each publish its own seq",
  withFixture((f) => {
    const target: DeadCliKey = { platform: "codex", slot: "codex[0]" };
    const first = f.store.appendDeadCli(target, deadFailure, now);
    const second = f.store.appendDeadCli(target, deadFailure, now);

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
    assert.deepEqual(f.store.deadClis(target), [second, first]);
    assert.deepEqual(
      f.store.deadClis({ platform: "codex", slot: "codex[1]" }),
      []
    );
  })
);

test(
  "dead-CLI store reads corrupt, oversized, unsupported, wrong-seq and incomplete records as closed",
  withFixture((f) => {
    const rows: [string, object | string][] = [
      ["malformed", "{"],
      ["oversized", { padding: "x".repeat(4097) }],
      ["legacy schemaVersion 1", { schemaVersion: 1 }],
      ["unsupported schemaVersion 3", { schemaVersion: 3 }],
      ["legacy provider field", { platform: undefined, provider: "copilot" }],
      ["wrong seq", { seq: 7 }],
      ["failure without review", { review: undefined }],
      ["failure without round", { round: undefined }],
      ["failure of a class outside the skip set", { cls: "auth" }],
    ];

    for (const [index, [label, broken]] of rows.entries()) {
      const target: DeadCliKey = { platform: "copilot", slot: `slot-${index}` };
      const failures = () => cliHealth(f.store).deadCliFailures(target);

      f.store.appendDeadCli(target, deadFailure, now);

      const valid = f.store.appendDeadCli(target, deadFailure, now);

      assert.equal(failures().length, 2);
      f.put(
        "dead_cli",
        `${deadCliBase(target)}/2.json`,
        typeof broken === "string" ? broken : { ...valid, ...broken }
      );
      assert.deepEqual(failures(), [], label);
    }
  })
);

test(
  "a round failure of every skip class is stored and reads back",
  withFixture((f) => {
    for (const cls of ["timeout", "model-not-found"] as const) {
      const target: DeadCliKey = { platform: "codex", slot: `codex-${cls}` };

      const stored = f.store.appendDeadCli(
        target,
        { ...deadFailure, cls },
        now
      );

      assert.deepEqual(deadCliFailures(f.store.deadClis(target)), [stored]);
    }
  })
);

test(
  "a reprobe resets the key, its empty-output breaker and only the slots of its platform",
  withFixture((f) => {
    const targets: DeadCliKey[] = [
      { platform: "codex", slot: "codex[0]" },
      { platform: "codex", slot: "codex[1]" },
      { platform: "claude", slot: "claude[0]" },
    ];

    const target = { ...key, model: emptyKey.model };

    for (const slot of targets) {
      f.store.appendDeadCli(slot, deadFailure, now);
    }

    emptyOutput(f);
    emptyOutput(f);
    f.fail(target, now);

    reprobeCli(f.store, target, now + 1);

    assert.equal(emptyOpen(f), false);
    assert.equal(f.cooling(target, now + 1), false);
    assert.deepEqual(
      targets.map((slot) => {
        const [newest] = f.store.deadClis(slot);

        return [newest?.kind, newest?.seq, newest?.observedAt];
      }),
      [
        ["round-reset", 2, now + 1],
        ["round-reset", 2, now + 1],
        ["round-failure", 1, now],
      ]
    );
    assert.deepEqual(f.store.deadClis(defined(targets[0]))[0], {
      schemaVersion: 2,
      kind: "round-reset",
      reason: "reprobe",
      platform: "codex",
      slot: "codex[0]",
      seq: 2,
      observedAt: now + 1,
    });
  })
);

test(
  "a reprobe writes no dead-CLI row without a failure and skips a wrong-shape sibling",
  withFixture((f) => {
    reprobeCli(f.store, key, now);
    assert.deepEqual(f.docs("dead_cli"), []);

    const live: DeadCliKey = { platform: "codex", slot: "codex[0]" };
    const corrupt: DeadCliKey = { platform: "codex", slot: "codex[1]" };

    f.store.appendDeadCli(live, deadFailure, now);
    f.store.appendDeadCli(corrupt, deadFailure, now);
    f.put("dead_cli", `${deadCliBase(corrupt)}/1.json`, { not: "a record" });

    reprobeCli(f.store, key, now + 1);

    assert.equal(f.store.deadClis(live)[0]?.kind, "round-reset");
    assert.deepEqual(f.store.deadClis(corrupt), [null]);
  })
);

// SECTION: database refusals

test(
  "a wave survives a busy database while the store surfaces it",
  withFixture((f) => {
    const marker = f.store.generation(key);
    const deadTarget: DeadCliKey = { platform: "codex", slot: "codex[0]" };
    const health = cliHealth(f.store);

    emptyOutput(f);
    emptyOutput(f);
    f.store.appendDeadCli(deadTarget, deadFailure, now);
    refuseConnections(f);

    assert.equal(health.quotaCooling(key, now), false);
    health.quotaFailed(key, now);
    assert.equal(health.emptyOutputOpen(emptyKey), false);
    health.settleEmptyOutput(emptyKey, true, now);
    assert.deepEqual(health.deadCliFailures(deadTarget), []);
    health.settleDeadCli(deadTarget, deadFailure, now);

    for (const refused of [
      () => f.store.renewGeneration(key),
      () => f.store.observe(marker, quotaBucket(now), now),
      () => f.store.appendEmptyOutput(emptyKey, "empty-output-reset", now),
      () => f.store.appendDeadCli(deadTarget, deadFailure, now),
      () => f.store.latestDeadClis(),
      () => {
        reprobeCli(f.store, key, now);
      },
    ]) {
      assert.throws(refused, { reason: "lock-held", exit: 3 });
    }
  })
);

test(
  "a database that refuses writes stays readable, fails open in a wave and throws lock-held on reprobe",
  withFixture((f) => {
    const marker = f.store.generation(key);

    f.fail(key, now);
    refuseWrites(f);

    const health = cliHealth(f.store);

    assert.equal(health.quotaCooling(key, now), true);
    health.quotaFailed(key, now + HOUR);
    health.settleEmptyOutput(emptyKey, true, now);
    assert.throws(
      () => {
        reprobeCli(f.store, key, now);
      },
      { reason: "lock-held", exit: 3 }
    );
    assert.deepEqual(f.store.generation(key), marker);
    assert.equal(f.docs("quota").length, 2);
    assert.deepEqual(f.docs("empty_output"), []);
  })
);
