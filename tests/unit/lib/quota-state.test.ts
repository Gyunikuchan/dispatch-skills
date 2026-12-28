import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { quotaStore } from "../../../skills/dispatch/scripts/lib/quota-store.ts";
import type {
  DeadCliKey,
  EmptyOutputKey,
  QuotaKey,
} from "../../../skills/dispatch/scripts/lib/quota-store.ts";
import {
  listDocs,
  putDoc,
  readDb,
  setSessionDbFactory,
  writeDb,
} from "../../../skills/dispatch/scripts/lib/session-db.ts";
import type { DocStore } from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { cliHealth } from "../../../skills/dispatch/scripts/toolkit/cli-health.ts";
import { memoryFs } from "../../helpers/memory-fs.ts";
import { onRelease } from "../../helpers/release.ts";
import { memorySessionDbFactory } from "../../helpers/session-db.ts";
import { createSession } from "../../helpers/session-world.ts";

const HOUR = 3_600_000;
const now = 100 * HOUR + 100;
const key: QuotaKey = { platform: "codex", model: null, mode: "cli" };
const emptyKey: EmptyOutputKey = { platform: "codex", model: "m" };
const deadKey: DeadCliKey = { platform: "codex", slot: "codex[0]" };

const dead = (round: number) =>
  ({ review: "A", round, cls: "empty-output" }) as const;

// SECTION: fixture

const setup = () => {
  const root = path.join(
    path.parse(os.tmpdir()).root,
    `quota-state-${crypto.randomUUID()}`
  );

  onRelease(memoryFs(root));
  const memory = memorySessionDbFactory();

  setSessionDbFactory(memory.factory);
  onRelease(() => {
    setSessionDbFactory(null);
    memory.dispose();
  });

  const sessionDir = createSession(path.join(root, "repo"));
  const store = quotaStore(sessionDir);

  return {
    root,
    sessionDir,
    store,
    memory,
    /** The answer of a new wave. */
    cooling: (target: QuotaKey = key, clock = now) =>
      cliHealth(store).quotaCooling(target, clock),
    fail: (target: QuotaKey, at: number) => {
      cliHealth(store).quotaFailed(target, at);
    },
    emptyOpen: (target: EmptyOutputKey = emptyKey) =>
      cliHealth(store).emptyOutputOpen(target),
    docs: (name: DocStore) =>
      readDb(sessionDir, (db) => listDocs(db, name, "")),
    put: (name: DocStore, docKey: string, body: unknown) => {
      writeDb(sessionDir, (tx) => {
        putDoc(tx, name, docKey, body);
      });
    },
  };
};

type Fixture = ReturnType<typeof setup>;

const withFixture = (body: (f: Fixture) => void) => () => {
  body(setup());
};

const busy = () =>
  Object.assign(new Error("database is locked"), { errcode: 5 });

const refuseConnections = (f: Fixture) => {
  setSessionDbFactory({
    ...f.memory.factory,
    open: () => {
      throw busy();
    },
  });
};

/** Runs `work` right before each write transaction begins, as another process may do then. */
const beforeWrites = (f: Fixture, work: () => void) => {
  const raw = f.memory.factory.open(f.sessionDir, "existing");
  const exec = raw.exec.bind(raw);
  let nested = false;

  raw.exec = (sql: string) => {
    if (sql === "BEGIN IMMEDIATE" && !nested) {
      nested = true;

      try {
        work();
      } finally {
        nested = false;
      }
    }

    exec(sql);
  };
};

test("a legacy session without session.db refuses quota access and skips no launch", () => {
  const f = setup();

  const legacy = path.join(f.root, "legacy-session");
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(legacy, "manifest.json"), "{}");

  const store = quotaStore(legacy);

  assert.throws(() => store.quota(key), {
    reason: "state-unreadable",
    exit: 2,
  });
  assert.equal(cliHealth(store).quotaCooling(key, now), false);
});

// SECTION: quota cooldown

test(
  "a cooldown covers only the exact platform, model and mode",
  withFixture((f) => {
    f.fail(key, now);

    assert.deepEqual(
      [
        key,
        { ...key, platform: "claude" },
        { ...key, model: "null" },
        { ...key, mode: "desktop" },
      ].map((target) => f.cooling(target)),
      [true, false, false, false]
    );
  })
);

test(
  "a cooldown runs from the latest failure, and one key keeps one doc",
  withFixture((f) => {
    f.fail(key, now);
    f.fail(key, now + 10);

    assert.equal(f.cooling(key, now + HOUR), true);
    assert.equal(f.cooling(key, now + HOUR + 10), false);
    assert.equal(f.docs("quota").length, 1);
  })
);

test(
  "a wave records against the generation that admitted its launch, so a reprobe during it wins",
  withFixture((f) => {
    for (const reprobed of [1, 2]) {
      const wave = cliHealth(f.store);

      assert.equal(wave.quotaCooling(key, now), false);
      f.store.reprobe(key);
      wave.quotaFailed(key, now);
      assert.equal(f.cooling(), false, `reprobe ${reprobed}`);
    }
  })
);

test(
  "the first answer about a key holds for the whole wave",
  withFixture((f) => {
    const wave = cliHealth(f.store);

    assert.equal(wave.quotaCooling(key, now), false);
    wave.quotaFailed(key, now);
    assert.equal(wave.quotaCooling(key, now), false);
    assert.equal(f.cooling(), true);
  })
);

// SECTION: breakers

test(
  "a reset closes the empty-output breaker, and only later failures count",
  withFixture((f) => {
    const seen = [true, true, false, true, true].map((emptyOutput) => {
      f.store.settleEmptyOutput(emptyKey, emptyOutput);

      return f.emptyOpen();
    });

    assert.deepEqual(seen, [false, true, false, false, true]);
  })
);

test(
  "empty-output keys keep a null model and the string null apart",
  withFixture((f) => {
    const nullKey = { platform: "codex", model: null };

    f.store.settleEmptyOutput(nullKey, true);
    f.store.settleEmptyOutput(nullKey, true);

    assert.equal(f.emptyOpen(nullKey), true);
    assert.equal(f.emptyOpen({ platform: "codex", model: "null" }), false);
  })
);

test(
  "a dead-CLI slot holds its failed rounds, newest first, until a round that the CLI did not fail",
  withFixture((f) => {
    f.store.settleDeadCli(deadKey, dead(1));
    f.store.settleDeadCli(deadKey, { ...dead(2), cls: "timeout" });

    assert.deepEqual(f.store.deadCliFailures(deadKey), [
      { ...dead(2), cls: "timeout" },
      dead(1),
    ]);
    assert.deepEqual(
      f.store.deadCliFailures({ platform: "codex", slot: "codex[1]" }),
      []
    );

    f.store.settleDeadCli(deadKey, null);
    f.store.settleDeadCli(deadKey, dead(4));
    assert.deepEqual(f.store.deadCliFailures(deadKey), [dead(4)]);
  })
);

test(
  "a healthy CLI writes no doc",
  withFixture((f) => {
    const wave = cliHealth(f.store);

    wave.quotaCooling(key, now);
    wave.settleEmptyOutput(emptyKey, false);
    wave.settleDeadCli(deadKey, null);

    assert.deepEqual(
      (["quota", "empty_output", "dead_cli"] as const).flatMap((name) =>
        f.docs(name)
      ),
      []
    );
  })
);

test(
  "a failure that another process commits just before a write is kept",
  withFixture((f) => {
    beforeWrites(f, () => {
      f.store.settleEmptyOutput(emptyKey, true);
      f.store.settleDeadCli(deadKey, dead(1));
    });

    f.store.settleEmptyOutput(emptyKey, true);
    assert.equal(f.store.emptyOutputStreak(emptyKey), 2);

    f.store.settleDeadCli(deadKey, dead(2));
    assert.deepEqual(
      f.store.deadCliFailures(deadKey).map(({ round }) => round),
      [2, 1, 1]
    );
  })
);

test(
  "a malformed doc skips no launch, and the next failure replaces it",
  withFixture((f) => {
    for (const [name, docKey, bodies] of [
      [
        "quota",
        '["codex",null,"cli"]',
        ["{", {}, { generation: -1, failedAt: now }, { failedAt: now }],
      ],
      ["empty_output", '["codex","m"]', ["{", {}, { streak: "2" }]],
      [
        "dead_cli",
        '["codex","codex[0]"]',
        [
          "{",
          {},
          [dead(2), "not a failure"],
          [dead(2), { ...dead(1), cls: "auth" }],
          [dead(2), { review: "A", cls: "timeout" }],
          [dead(2), { round: 1, cls: "timeout" }],
        ],
      ],
    ] as const) {
      for (const body of bodies) {
        f.put(name, docKey, body);

        const label = `${name} ${JSON.stringify(body)}`;
        assert.equal(f.cooling(), false, label);
        assert.equal(f.emptyOpen(), false, label);
        assert.deepEqual(f.store.deadCliFailures(deadKey), [], label);
      }
    }

    f.fail(key, now);
    f.store.settleEmptyOutput(emptyKey, true);
    f.store.settleDeadCli(deadKey, dead(3));

    assert.equal(f.cooling(), true);
    assert.equal(f.store.emptyOutputStreak(emptyKey), 1);
    assert.deepEqual(f.store.deadCliFailures(deadKey), [dead(3)]);
  })
);

test(
  "a reprobe resets the key, its empty-output breaker and only the slots of its platform",
  withFixture((f) => {
    const target = { ...key, model: emptyKey.model };

    const slots: DeadCliKey[] = [
      deadKey,
      { platform: "codex", slot: "codex[1]" },
      { platform: "claude", slot: "claude[0]" },
    ];

    for (const slot of slots) {
      f.store.settleDeadCli(slot, dead(1));
    }

    for (const model of [emptyKey.model, "other"]) {
      f.store.settleEmptyOutput({ platform: "codex", model }, true);
      f.store.settleEmptyOutput({ platform: "codex", model }, true);
      f.fail({ ...key, model }, now);
    }

    f.store.reprobe(target);

    assert.deepEqual(
      [target, { ...key, model: "other" }].map((of) => [
        f.cooling(of),
        f.emptyOpen(of),
      ]),
      [
        [false, false],
        [true, true],
      ]
    );
    assert.deepEqual(
      slots.map((slot) => f.store.deadCliFailures(slot).length),
      [0, 0, 1]
    );
  })
);

// SECTION: database refusals

test(
  "a wave survives a busy database while the store surfaces it",
  withFixture((f) => {
    const wave = cliHealth(f.store);

    f.store.settleEmptyOutput(emptyKey, true);
    f.store.settleEmptyOutput(emptyKey, true);
    f.store.settleDeadCli(deadKey, dead(1));
    refuseConnections(f);

    assert.equal(wave.quotaCooling(key, now), false);
    wave.quotaFailed(key, now);
    assert.equal(wave.emptyOutputOpen(emptyKey), false);
    wave.settleEmptyOutput(emptyKey, true);
    assert.deepEqual(wave.deadCliFailures(deadKey), []);
    wave.settleDeadCli(deadKey, dead(2));

    assert.throws(
      () => {
        f.store.reprobe(key);
      },
      { reason: "lock-held", exit: 3 }
    );
  })
);

test(
  "a database that refuses writes stays readable, fails open in a wave and throws lock-held on reprobe",
  withFixture((f) => {
    f.fail(key, now);
    beforeWrites(f, () => {
      throw busy();
    });

    const wave = cliHealth(f.store);

    assert.equal(wave.quotaCooling(key, now), true);
    wave.quotaFailed(key, now + HOUR);
    wave.settleEmptyOutput(emptyKey, true);
    wave.settleDeadCli(deadKey, dead(1));
    assert.throws(
      () => {
        f.store.reprobe(key);
      },
      { reason: "lock-held", exit: 3 }
    );
    assert.deepEqual(f.store.quota(key), { generation: 0, failedAt: now });
    assert.deepEqual([f.docs("empty_output"), f.docs("dead_cli")], [[], []]);
  })
);
