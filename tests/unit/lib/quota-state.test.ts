import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";

import { renameRetrying } from "../../../skills/dispatch/scripts/lib/node-fs-ext.ts";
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
import { initSession } from "../../../skills/dispatch/scripts/lib/session.ts";
import {
  H,
  emptyOutputBreakerOpen,
  quotaSnapshot,
} from "../../../skills/dispatch/scripts/policy/quota.ts";
import type {
  DeadCliEntry,
  DeadCliKey,
  DeadCliRecord,
  EmptyOutputKey,
  QuotaKey,
} from "../../../skills/dispatch/scripts/toolkit/types.ts";
import { defined } from "../../helpers/guards.ts";

const key: QuotaKey = { provider: "codex", model: null, mode: "cli" };
const emptyKey: EmptyOutputKey = { provider: "codex", model: "m" };
const now = 100 * H + 100;

const emptyOutputDir = (sessionDir: string, target: EmptyOutputKey) =>
  path.join(
    sessionDir,
    ".state",
    "quota",
    `empty-output-${crypto
      .createHash("sha256")
      .update(JSON.stringify([target.provider, target.model]))
      .digest("hex")}`
  );

const setup = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "quota-state-"));
  const repo = path.join(root, "repo");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });

  const sessionDir = initSession({
    repositoryRoot: repo,
    sessionId: crypto.randomUUID(),
    sessionTitle: "Quota fixture",
    now: new Date("2026-10-19T00:00:00Z"),
  }).path;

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

  const quotaDir = () =>
    path.join(
      sessionDir,
      ".state",
      "quota",
      crypto
        .createHash("sha256")
        .update(JSON.stringify([key.provider, key.model, key.mode]))
        .digest("hex")
    );

  return {
    root,
    repo,
    sessionDir,
    options,
    capture,
    quotaDir,
    cleanup: () => {
      try {
        fs.rmSync(root, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 100,
        });
      } catch {
        /* Windows locked handle */
      }
    },
  };
};

test("reprobe race: Windows can replace the generation after a prolonged sharing lock", ({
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
    platform: "win32",
    rename() {
      if (waited < 3200) {
        throw sharingViolation;
      }

      generation = "new";
    },
  });
  assert.equal(generation, "new");
});

test("old bucket volume cannot hide valid current and previous bucket evidence", () => {
  const f = setup();

  try {
    const { generation } = defined(f.capture().generations[0]);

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
    assert.equal(fs.readdirSync(f.quotaDir()).length, 13);
    fs.writeFileSync(path.join(f.quotaDir(), `${generation}.100.json`), "{");
    assert.equal(
      defined(f.capture([key], 100 * H + 1).snapshot.decisions[0]).skipped,
      true
    );
  } finally {
    f.cleanup();
  }
});

test("malformed oversized unsupported and future records use normal routing", () => {
  for (const corrupt of [
    "{",
    "x".repeat(8193),
    JSON.stringify({ schemaVersion: 2 }),
  ]) {
    const f = setup();

    try {
      f.capture();
      fs.writeFileSync(path.join(f.quotaDir(), "generation.json"), corrupt);
      const state = f.capture();
      assert.equal(defined(state.snapshot.decisions[0]).skipped, false);
      assert.equal(state.warnings.length, 1);
    } finally {
      f.cleanup();
    }
  }

  for (const corrupt of [
    "{",
    "x".repeat(4097),
    JSON.stringify({ schemaVersion: 2 }),
    "future",
  ]) {
    const f = setup();

    try {
      const marker = defined(f.capture().generations[0]);

      const observation = path.join(
        f.quotaDir(),
        `${marker.generation}.${Math.floor(now / H)}.json`
      );

      fs.writeFileSync(
        observation,
        corrupt === "future"
          ? JSON.stringify({
              ...marker,
              bucket: Math.floor(now / H),
              observedAt: now + 1,
            })
          : corrupt
      );
      const state = f.capture();
      assert.equal(defined(state.snapshot.decisions[0]).skipped, false);
      assert.equal(state.warnings.length, 1);
    } finally {
      f.cleanup();
    }
  }
});

test("linked state and records cannot redirect reads or writes", () => {
  for (const locus of [".state", "quota", "key", "generation", "observation"]) {
    const f = setup();

    try {
      const marker = defined(f.capture().generations[0]);
      const outside = path.join(f.root, "outside");
      fs.mkdirSync(outside);
      const sentinel = path.join(outside, "sentinel");
      fs.writeFileSync(sentinel, "intact");

      const target =
        // eslint-disable-next-line eslint/no-nested-ternary -- compact fixture expectation table.
        locus === ".state"
          ? path.join(f.sessionDir, ".state")
          : // eslint-disable-next-line eslint/no-nested-ternary -- compact fixture expectation table.
            locus === "quota"
            ? path.join(f.sessionDir, ".state", "quota")
            : // eslint-disable-next-line eslint/no-nested-ternary -- compact fixture expectation table.
              locus === "key"
              ? f.quotaDir()
              : locus === "generation"
                ? path.join(f.quotaDir(), "generation.json")
                : path.join(
                    f.quotaDir(),
                    `${marker.generation}.${Math.floor(now / H)}.json`
                  );

      const isFile = locus === "generation" || locus === "observation";

      if (fs.existsSync(target)) {
        fs.rmSync(target, { recursive: !isFile });
      }

      fs.symlinkSync(
        isFile ? sentinel : outside,
        target,
        // eslint-disable-next-line eslint/no-nested-ternary -- compact fixture expectation table.
        isFile ? "file" : process.platform === "win32" ? "junction" : "dir"
      );
      const state = f.capture();
      assert.equal(defined(state.snapshot.decisions[0]).skipped, false, locus);
      assert.equal(state.warnings.length, 1, locus);
      assert.equal(
        publishQuotaFailure(f.options, key, marker.generation, now).published,
        false,
        locus
      );

      if (locus !== "observation") {
        assert.throws(() => reprobeQuota(f.options, key), locus);
      }

      assert.equal(fs.readFileSync(sentinel, "utf-8"), "intact");
      assert.deepEqual(fs.readdirSync(outside), ["sentinel"]);
    } finally {
      f.cleanup();
    }
  }
});

test("empty-output breaker persists monotonic records and closes on a later reset", () => {
  const f = setup();

  try {
    const dir = emptyOutputDir(f.sessionDir, emptyKey);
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
    assert.deepEqual(fs.readdirSync(dir).toSorted(), ["1.json", "2.json"]);
    assert.equal(emptyOutputBreakerOpen(snapshot()), true);

    resetEmptyOutputBreaker(f.options, emptyKey, now);
    assert.equal(emptyOutputBreakerOpen(snapshot()), false);

    recordEmptyOutputFailure(f.options, emptyKey, now);
    assert.equal(emptyOutputBreakerOpen(snapshot()), false);
    assert.deepEqual(fs.readdirSync(dir).toSorted(), [
      "1.json",
      "2.json",
      "3.json",
      "4.json",
    ]);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(dir, "3.json"), "utf-8")),
      {
        schemaVersion: 1,
        kind: "empty-output-reset",
        provider: "codex",
        model: "m",
        seq: 3,
        observedAt: now,
      }
    );
  } finally {
    f.cleanup();
  }
});

test("empty-output keys keep a null model and the string null apart", () => {
  const f = setup();

  try {
    const nullKey: EmptyOutputKey = { provider: "codex", model: null };
    const stringKey: EmptyOutputKey = { provider: "codex", model: "null" };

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
    assert.equal(fs.existsSync(emptyOutputDir(f.sessionDir, stringKey)), false);
  } finally {
    f.cleanup();
  }
});

test("empty-output sequence allocation skips an existing record without overwriting it", () => {
  const f = setup();

  try {
    const dir = emptyOutputDir(f.sessionDir, emptyKey);

    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "2.json"), "pre-existing");

    const result = recordEmptyOutputFailure(f.options, emptyKey, now);

    assert.equal(result.published, true);
    assert.equal(
      fs.readFileSync(path.join(dir, "2.json"), "utf-8"),
      "pre-existing"
    );
    assert.equal(
      fs.existsSync(path.join(dir, "3.json")),
      true,
      "the new failure takes the seq after the highest existing name"
    );
  } finally {
    f.cleanup();
  }
});

test("malformed, oversized and linked empty-output records fail open", () => {
  for (const corrupt of ["{", "x".repeat(4097)]) {
    const f = setup();

    try {
      recordEmptyOutputFailure(f.options, emptyKey, now);
      recordEmptyOutputFailure(f.options, emptyKey, now);
      fs.writeFileSync(
        path.join(emptyOutputDir(f.sessionDir, emptyKey), "2.json"),
        corrupt
      );

      const snapshot = readEmptyOutputBreaker(f.options, emptyKey);

      assert.equal(emptyOutputBreakerOpen(snapshot), false);
      assert.equal(snapshot.warnings.length, 1);
    } finally {
      f.cleanup();
    }
  }

  const f = setup();

  try {
    recordEmptyOutputFailure(f.options, emptyKey, now);
    recordEmptyOutputFailure(f.options, emptyKey, now);

    const dir = emptyOutputDir(f.sessionDir, emptyKey);
    const outside = path.join(f.root, "outside");

    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "sentinel"), "intact");
    fs.rmSync(dir, { recursive: true });
    fs.symlinkSync(
      outside,
      dir,
      process.platform === "win32" ? "junction" : "dir"
    );

    const snapshot = readEmptyOutputBreaker(f.options, emptyKey);

    assert.equal(emptyOutputBreakerOpen(snapshot), false);
    assert.equal(snapshot.warnings.length, 1);

    const write = recordEmptyOutputFailure(f.options, emptyKey, now);

    assert.equal(write.published, false);
    assert.ok(write.warning !== undefined);
    assert.deepEqual(fs.readdirSync(outside), ["sentinel"]);
  } finally {
    f.cleanup();
  }
});

test("reprobe appends a reset that closes the breaker and throws on a linked store", () => {
  const f = setup();

  try {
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

    const dir = emptyOutputDir(f.sessionDir, emptyKey);
    const outside = path.join(f.root, "outside");

    fs.mkdirSync(outside);
    fs.rmSync(dir, { recursive: true });
    fs.symlinkSync(
      outside,
      dir,
      process.platform === "win32" ? "junction" : "dir"
    );

    assert.throws(
      () => reprobeEmptyOutputBreaker(f.options, emptyKey, now),
      /Linked quota path/u
    );
    assert.deepEqual(fs.readdirSync(outside), []);
  } finally {
    f.cleanup();
  }
});

test("empty-output records leave mode-keyed quota state unchanged", () => {
  const f = setup();

  try {
    const { generation } = defined(f.capture().generations[0]);

    publishQuotaFailure(f.options, key, generation, now);
    recordEmptyOutputFailure(f.options, emptyKey, now);
    recordEmptyOutputFailure(f.options, emptyKey, now);

    assert.equal(defined(f.capture().snapshot.decisions[0]).skipped, true);
  } finally {
    f.cleanup();
  }
});

// SECTION: Dead-CLI store

const deadFailure: DeadCliEntry = {
  kind: "round-failure",
  review: "A",
  round: 1,
  cls: "empty-output",
};

const deadStoreDir = (sessionDir: string, target: DeadCliKey) =>
  path.join(
    sessionDir,
    ".state",
    "quota",
    "dead-cli",
    crypto
      .createHash("sha256")
      .update(JSON.stringify([target.provider, target.slot]))
      .digest("hex")
  );

const allPaths = (dir: string): string[] =>
  fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => [
      entry.name,
      ...(entry.isDirectory() ? allPaths(path.join(dir, entry.name)) : []),
    ]);

// One session serves the cases below; each case keeps its own provider so the stores stay apart.
describe("dead-CLI store", () => {
  let f: ReturnType<typeof setup>;

  before(() => {
    f = setup();
  });

  after(() => {
    f.cleanup();
  });

  test("hashes the slot into the directory name and gives each publish its own seq", () => {
    const target: DeadCliKey = { provider: "codex", slot: "codex[0]" };
    const first = publishDeadCli(f.options, target, deadFailure, now);
    const second = publishDeadCli(f.options, target, deadFailure, now);

    assert.deepEqual(first, {
      schemaVersion: 1,
      ...deadFailure,
      ...target,
      seq: 1,
      observedAt: now,
    });
    assert.equal(second.seq, 2);

    assert.deepEqual(
      fs.readdirSync(deadStoreDir(f.sessionDir, target)).toSorted(),
      ["1.json", "2.json"]
    );

    assert.ok(
      allPaths(path.join(f.sessionDir, ".state")).every(
        (name) => !name.includes("codex[0]")
      )
    );

    assert.deepEqual(readDeadCliBreaker(f.options, target).records, [
      first,
      second,
    ]);

    assert.deepEqual(
      readDeadCliBreaker(f.options, { provider: "codex", slot: "codex[1]" })
        .records,
      []
    );
  });

  test("reads only the records since the latest reset", () => {
    const target: DeadCliKey = { provider: "claude", slot: "claude[0]" };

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
  });

  test("reads corrupt, oversized, wrong-seq and incomplete records as closed", () => {
    const rows: [string, (valid: DeadCliRecord) => string][] = [
      ["malformed", () => "{"],
      ["oversized", () => "x".repeat(4097)],
      ["wrong seq", (valid) => JSON.stringify({ ...valid, seq: 7 })],
      [
        "failure without review",
        (valid) => JSON.stringify({ ...valid, review: undefined }),
      ],
      [
        "failure without round",
        (valid) => JSON.stringify({ ...valid, round: undefined }),
      ],
    ];

    for (const [index, [label, corrupt]] of rows.entries()) {
      const target: DeadCliKey = { provider: "copilot", slot: `slot-${index}` };

      publishDeadCli(f.options, target, deadFailure, now);

      const valid = publishDeadCli(f.options, target, deadFailure, now);
      const file = path.join(deadStoreDir(f.sessionDir, target), "2.json");

      assert.equal(readDeadCliBreaker(f.options, target).records.length, 2);
      fs.writeFileSync(file, corrupt(valid));
      assert.deepEqual(
        readDeadCliBreaker(f.options, target).records,
        [],
        label
      );
    }
  });
});

test("timed-out round failure is stored and reads back", () => {
  const f = setup();

  try {
    const target: DeadCliKey = { provider: "codex", slot: "codex[0]" };

    const stored = publishDeadCli(
      f.options,
      target,
      { ...deadFailure, cls: "timeout" },
      now
    );

    assert.deepEqual(readDeadCliBreaker(f.options, target).records, [stored]);
    assert.ok(stored.kind === "round-failure" && stored.cls === "timeout");
  } finally {
    f.cleanup();
  }
});

test("dead-CLI store reprobe resets only the slots of the named provider", () => {
  const f = setup();

  try {
    const targets: DeadCliKey[] = [
      { provider: "codex", slot: "codex[0]" },
      { provider: "codex", slot: "codex[1]" },
      { provider: "claude", slot: "claude[0]" },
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
  } finally {
    f.cleanup();
  }
});

test("dead-CLI store reprobe is a no-op without a store, skips a corrupt sibling and throws on a quota file", () => {
  const f = setup();

  try {
    reprobeDeadCliBreaker(f.options, "codex", now);
    assert.equal(
      fs.existsSync(path.join(f.sessionDir, ".state", "quota", "dead-cli")),
      false
    );

    const live: DeadCliKey = { provider: "codex", slot: "codex[0]" };
    const corrupt: DeadCliKey = { provider: "codex", slot: "codex[1]" };

    publishDeadCli(f.options, live, deadFailure, now);
    publishDeadCli(f.options, corrupt, deadFailure, now);
    fs.writeFileSync(
      path.join(deadStoreDir(f.sessionDir, corrupt), "1.json"),
      "{"
    );

    reprobeDeadCliBreaker(f.options, "codex", now + 1);

    assert.deepEqual(
      readDeadCliBreaker(f.options, live).records.map((record) => record.kind),
      ["round-reset"]
    );
    assert.deepEqual(readDeadCliBreaker(f.options, corrupt).records, []);

    fs.rmSync(path.join(f.sessionDir, ".state", "quota"), { recursive: true });
    fs.writeFileSync(path.join(f.sessionDir, ".state", "quota"), "blocks");
    assert.throws(() => {
      reprobeDeadCliBreaker(f.options, "codex", now);
    });
  } finally {
    f.cleanup();
  }
});
