import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";

import {
  nodeLinkFs,
  renameRetrying,
} from "../../../skills/dispatch/scripts/lib/node-fs-ext.ts";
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

const key: QuotaKey = { platform: "codex", model: null, mode: "cli" };

test("a linked ancestor above an existing store refuses reads and writes", () => {
  const f = setup();

  try {
    const marker = defined(f.capture().generations[0]);
    const state = path.join(f.sessionDir, ".state");
    const moved = path.join(f.root, "moved-state");

    // Every record still resolves through the link, so only the ancestor check can refuse it.
    fs.renameSync(state, moved);
    fs.symlinkSync(
      moved,
      state,
      process.platform === "win32" ? "junction" : "dir"
    );

    assert.equal(f.capture().warnings.length, 1);
    assert.equal(
      publishQuotaFailure(f.options, key, marker.generation, now).published,
      false
    );
    assert.throws(() => reprobeQuota(f.options, key));
  } finally {
    f.cleanup();
  }
});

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

const emptyKey: EmptyOutputKey = { platform: "codex", model: "m" };
const now = 100 * H + 100;

const hash = (value: unknown) =>
  crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");

const emptyOutputDir = (sessionDir: string, target: EmptyOutputKey) =>
  path.join(
    sessionDir,
    ".state",
    "quota",
    `empty-output-${hash(["v2", target.platform, target.model])}`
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
        .update(JSON.stringify(["v2", key.platform, key.model, key.mode]))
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
  const f = setup();

  try {
    const keyDir = (target: QuotaKey) =>
      path.join(
        f.sessionDir,
        ".state",
        "quota",
        crypto
          .createHash("sha256")
          .update(
            JSON.stringify(["v2", target.platform, target.model, target.mode])
          )
          .digest("hex")
      );

    const badGenerations: [string, (target: QuotaKey) => string][] = [
      ["malformed", () => "{"],
      ["oversized", () => "x".repeat(8193)],
      ["schemaVersion 1", () => JSON.stringify({ schemaVersion: 1 })],
      ["schemaVersion 3", () => JSON.stringify({ schemaVersion: 3 })],
      [
        "legacy provider key",
        (target) =>
          JSON.stringify({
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
      fs.writeFileSync(
        path.join(keyDir(target), "generation.json"),
        makeCorrupt(target)
      );
      const state = f.capture([target]);
      assert.equal(defined(state.snapshot.decisions[0]).skipped, false, label);
      assert.equal(state.warnings.length, 1, label);
    }

    const badObservations: [
      string,
      (marker: { generation: string }, target: QuotaKey) => string,
    ][] = [
      ["malformed", () => "{"],
      ["oversized", () => "x".repeat(4097)],
      ["schemaVersion 1", () => JSON.stringify({ schemaVersion: 1 })],
      ["schemaVersion 3", () => JSON.stringify({ schemaVersion: 3 })],
      [
        "legacy provider key",
        (marker, target) =>
          JSON.stringify({
            schemaVersion: 2,
            key: {
              provider: target.platform,
              model: target.model,
              mode: target.mode,
            },
            generation: marker.generation,
            bucket: Math.floor(now / H),
            observedAt: now,
          }),
      ],
      [
        "future",
        (marker) =>
          JSON.stringify({
            ...marker,
            bucket: Math.floor(now / H),
            observedAt: now + 1,
          }),
      ],
    ];

    for (const [index, [label, makeCorrupt]] of badObservations.entries()) {
      const target: QuotaKey = { ...key, model: `bad-obs-${index}` };
      const marker = defined(f.capture([target]).generations[0]);

      const observation = path.join(
        keyDir(target),
        `${marker.generation}.${Math.floor(now / H)}.json`
      );

      fs.writeFileSync(observation, makeCorrupt(marker, target));
      const state = f.capture([target]);
      assert.equal(defined(state.snapshot.decisions[0]).skipped, false, label);
      assert.equal(state.warnings.length, 1, label);
    }
  } finally {
    f.cleanup();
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

test("a foreign repository root or a file in place of the quota directory cannot create quota writes", () => {
  const f = setup();

  try {
    const quotaRoot = path.join(f.sessionDir, ".state", "quota");
    const otherRepo = path.join(f.root, "other-repo");
    fs.mkdirSync(otherRepo);

    assert.throws(
      () => reprobeQuota({ ...f.options, repositoryRoot: otherRepo }, key),
      /Quota session ownership mismatch/u
    );
    assert.equal(fs.existsSync(quotaRoot), false);

    fs.mkdirSync(path.join(f.sessionDir, ".state"), { recursive: true });
    fs.writeFileSync(quotaRoot, "unwritable path");

    const state = f.capture();
    assert.equal(defined(state.snapshot.decisions[0]).skipped, false);
    assert.equal(state.warnings.length, 1);

    const failure = publishQuotaFailure(
      f.options,
      key,
      "00000000-0000-4000-8000-000000000001",
      now
    );

    assert.equal(failure.published, false);
    assert.ok(failure.warning !== undefined && failure.warning !== null);
    assert.equal(fs.readFileSync(quotaRoot, "utf-8"), "unwritable path");
  } finally {
    f.cleanup();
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
        schemaVersion: 2,
        kind: "empty-output-reset",
        platform: "codex",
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

test("malformed, oversized, unsupported and linked empty-output records fail open", () => {
  const f = setup();

  try {
    const cases: [string, (target: EmptyOutputKey) => string][] = [
      ["malformed", () => "{"],
      ["oversized", () => "x".repeat(4097)],
      [
        "schemaVersion 1",
        (target) =>
          JSON.stringify({
            schemaVersion: 1,
            kind: "empty-output-failure",
            platform: target.platform,
            model: target.model,
            seq: 2,
            observedAt: now,
          }),
      ],
      [
        "schemaVersion 3",
        (target) =>
          JSON.stringify({
            schemaVersion: 3,
            kind: "empty-output-failure",
            platform: target.platform,
            model: target.model,
            seq: 2,
            observedAt: now,
          }),
      ],
      [
        "legacy provider field",
        (target) =>
          JSON.stringify({
            schemaVersion: 2,
            kind: "empty-output-failure",
            provider: target.platform,
            model: target.model,
            seq: 2,
            observedAt: now,
          }),
      ],
    ];

    for (const [index, [label, makeCorrupt]] of cases.entries()) {
      const target: EmptyOutputKey = {
        platform: "codex",
        model: `corrupt-${index}`,
      };

      recordEmptyOutputFailure(f.options, target, now);
      recordEmptyOutputFailure(f.options, target, now);
      fs.writeFileSync(
        path.join(emptyOutputDir(f.sessionDir, target), "2.json"),
        makeCorrupt(target)
      );

      const snapshot = readEmptyOutputBreaker(f.options, target);

      assert.equal(emptyOutputBreakerOpen(snapshot), false, label);
      assert.equal(snapshot.warnings.length, 1, label);
    }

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
      .update(JSON.stringify(["v2", target.platform, target.slot]))
      .digest("hex")
  );

const allPaths = (dir: string): string[] =>
  fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => [
      entry.name,
      ...(entry.isDirectory() ? allPaths(path.join(dir, entry.name)) : []),
    ]);

// One session serves the cases below; each case keeps its own platform so the stores stay apart.
describe("dead-CLI store", () => {
  let f: ReturnType<typeof setup>;

  before(() => {
    f = setup();
  });

  after(() => {
    f.cleanup();
  });

  test("hashes the slot into the directory name and gives each publish its own seq", () => {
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
      readDeadCliBreaker(f.options, { platform: "codex", slot: "codex[1]" })
        .records,
      []
    );
  });

  test("reads only the records since the latest reset", () => {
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
  });

  test("reads corrupt, oversized, unsupported, wrong-seq and incomplete records as closed", () => {
    const rows: [string, (valid: DeadCliRecord) => string][] = [
      ["malformed", () => "{"],
      ["oversized", () => "x".repeat(4097)],
      [
        "legacy schemaVersion 1",
        (valid) => JSON.stringify({ ...valid, schemaVersion: 1 }),
      ],
      [
        "unsupported schemaVersion 3",
        (valid) => JSON.stringify({ ...valid, schemaVersion: 3 }),
      ],
      [
        "legacy provider field",
        (valid) =>
          JSON.stringify({
            ...valid,
            platform: undefined,
            provider: valid.platform,
          }),
      ],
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
      const target: DeadCliKey = { platform: "copilot", slot: `slot-${index}` };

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
    const target: DeadCliKey = { platform: "codex", slot: "codex[0]" };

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

test("dead-CLI store reprobe resets only the slots of the named platform", () => {
  const f = setup();

  try {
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

    const live: DeadCliKey = { platform: "codex", slot: "codex[0]" };
    const corrupt: DeadCliKey = { platform: "codex", slot: "codex[1]" };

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

test("v2 quota, empty-output and dead-CLI stores isolate from sibling legacy v1 provider directories", ({
  mock,
}) => {
  const f = setup();

  try {
    const v1QuotaDir = path.join(
      f.sessionDir,
      ".state",
      "quota",
      hash([key.platform, key.model, key.mode])
    );

    const v1EmptyDir = path.join(
      f.sessionDir,
      ".state",
      "quota",
      `empty-output-${hash([emptyKey.platform, emptyKey.model])}`
    );

    const deadKey: DeadCliKey = { platform: "codex", slot: "codex[0]" };

    const v1DeadDir = path.join(
      f.sessionDir,
      ".state",
      "quota",
      "dead-cli",
      hash([deadKey.platform, deadKey.slot])
    );

    assert.notEqual(v1QuotaDir, f.quotaDir());
    assert.notEqual(v1EmptyDir, emptyOutputDir(f.sessionDir, emptyKey));
    assert.notEqual(v1DeadDir, deadStoreDir(f.sessionDir, deadKey));

    // Seed legacy v1 provider-keyed stores with active failure records.
    const legacyGen = "00000000-0000-4000-8000-000000000009";
    const legacyBucket = Math.floor(now / H);

    const v1GenJson = JSON.stringify({
      schemaVersion: 1,
      key: { provider: key.platform, model: key.model, mode: key.mode },
      generation: legacyGen,
    });

    const v1ObsJson = JSON.stringify({
      schemaVersion: 1,
      key: { provider: key.platform, model: key.model, mode: key.mode },
      generation: legacyGen,
      bucket: legacyBucket,
      observedAt: now,
    });

    fs.mkdirSync(v1QuotaDir, { recursive: true });
    fs.writeFileSync(path.join(v1QuotaDir, "generation.json"), v1GenJson);
    fs.writeFileSync(
      path.join(v1QuotaDir, `${legacyGen}.${legacyBucket}.json`),
      v1ObsJson
    );

    const v1Empty1 = JSON.stringify({
      schemaVersion: 1,
      kind: "empty-output-failure",
      provider: emptyKey.platform,
      model: emptyKey.model,
      seq: 1,
      observedAt: now,
    });

    const v1Empty2 = JSON.stringify({
      schemaVersion: 1,
      kind: "empty-output-failure",
      provider: emptyKey.platform,
      model: emptyKey.model,
      seq: 2,
      observedAt: now,
    });

    fs.mkdirSync(v1EmptyDir, { recursive: true });
    fs.writeFileSync(path.join(v1EmptyDir, "1.json"), v1Empty1);
    fs.writeFileSync(path.join(v1EmptyDir, "2.json"), v1Empty2);

    const v1Dead1 = JSON.stringify({
      schemaVersion: 1,
      kind: "round-failure",
      provider: deadKey.platform,
      slot: deadKey.slot,
      review: "A",
      round: 1,
      cls: "empty-output",
      seq: 1,
      observedAt: now,
    });

    const v1Dead2 = JSON.stringify({
      schemaVersion: 1,
      kind: "round-failure",
      provider: deadKey.platform,
      slot: deadKey.slot,
      review: "A",
      round: 2,
      cls: "empty-output",
      seq: 2,
      observedAt: now,
    });

    fs.mkdirSync(v1DeadDir, { recursive: true });
    fs.writeFileSync(path.join(v1DeadDir, "1.json"), v1Dead1);
    fs.writeFileSync(path.join(v1DeadDir, "2.json"), v1Dead2);

    // Quota v2 ignores legacy v1, writes v2 cleanly, and reprobes without touching v1.
    const initialQuota = f.capture();
    assert.deepEqual(initialQuota.warnings, []);
    assert.equal(defined(initialQuota.snapshot.decisions[0]).skipped, false);
    const v2Gen = defined(initialQuota.generations[0]);
    assert.equal(v2Gen.schemaVersion, 2);
    assert.deepEqual(v2Gen.key, key);
    assert.equal(
      publishQuotaFailure(f.options, key, v2Gen.generation, now).published,
      true
    );
    assert.equal(defined(f.capture().snapshot.decisions[0]).skipped, true);
    // The injected replace keeps the oracle independent of real rename timing under Windows file sharing.

    const replace = mock.method(
      nodeLinkFs,
      "writeAtomic",
      (file: string, text: string) => {
        fs.writeFileSync(file, text);
      }
    );

    const reprobed = reprobeQuota(f.options, key);
    assert.equal(replace.mock.callCount(), 1);
    replace.mock.restore();
    assert.equal(reprobed.schemaVersion, 2);
    assert.notEqual(reprobed.generation, v2Gen.generation);
    assert.equal(defined(f.capture().snapshot.decisions[0]).skipped, false);

    // Empty-output v2 ignores legacy v1, opens on v2 failures, and reprobes cleanly.
    assert.deepEqual(readEmptyOutputBreaker(f.options, emptyKey), {
      records: [],
      warnings: [],
    });
    assert.equal(
      recordEmptyOutputFailure(f.options, emptyKey, now).published,
      true
    );
    assert.equal(
      recordEmptyOutputFailure(f.options, emptyKey, now).published,
      true
    );
    assert.equal(
      emptyOutputBreakerOpen(readEmptyOutputBreaker(f.options, emptyKey)),
      true
    );
    const emptyReset = reprobeEmptyOutputBreaker(f.options, emptyKey, now + 1);
    assert.equal(emptyReset.schemaVersion, 2);
    assert.equal(emptyReset.platform, emptyKey.platform);
    assert.equal(
      emptyOutputBreakerOpen(readEmptyOutputBreaker(f.options, emptyKey)),
      false
    );

    // Dead-CLI v2 ignores legacy v1, writes v2, and reprobes v2 without failing on sibling v1.
    assert.deepEqual(readDeadCliBreaker(f.options, deadKey).records, []);
    const storedDead = publishDeadCli(f.options, deadKey, deadFailure, now);
    assert.equal(storedDead.schemaVersion, 2);
    assert.equal(storedDead.platform, deadKey.platform);
    reprobeDeadCliBreaker(f.options, deadKey.platform, now + 1);
    assert.deepEqual(
      readDeadCliBreaker(f.options, deadKey).records.map((r) => [
        r.schemaVersion,
        r.kind,
        r.platform,
      ]),
      [[2, "round-reset", deadKey.platform]]
    );

    // Legacy v1 files remain completely untouched.
    assert.equal(
      fs.readFileSync(path.join(v1QuotaDir, "generation.json"), "utf-8"),
      v1GenJson
    );
    assert.equal(
      fs.readFileSync(
        path.join(v1QuotaDir, `${legacyGen}.${legacyBucket}.json`),
        "utf-8"
      ),
      v1ObsJson
    );
    assert.deepEqual(fs.readdirSync(v1EmptyDir).toSorted(), [
      "1.json",
      "2.json",
    ]);
    assert.equal(
      fs.readFileSync(path.join(v1EmptyDir, "1.json"), "utf-8"),
      v1Empty1
    );
    assert.deepEqual(fs.readdirSync(v1DeadDir).toSorted(), [
      "1.json",
      "2.json",
    ]);
    assert.equal(
      fs.readFileSync(path.join(v1DeadDir, "1.json"), "utf-8"),
      v1Dead1
    );
  } finally {
    f.cleanup();
  }
});

// SECTION: reprobe under Windows transient contention

const asOs = (osId: NodeJS.Platform) => {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: osId });

  return () => {
    if (original) {
      Object.defineProperty(process, "platform", original);
    }
  };
};

const withCode = (code: string) =>
  Object.assign(new Error(`${code}: injected`), { code });

const storedGeneration = (f: ReturnType<typeof setup>) =>
  defined(f.capture().generations[0]).generation;

const TRANSIENT_CODES = ["EPERM", "EACCES", "EBUSY"];
let codeUnderTest = "EPERM";

test("a racing reset that completed satisfies a refused reprobe", ({
  mock,
}) => {
  const f = setup();
  const restoreOs = asOs("win32");

  try {
    for (const code of TRANSIENT_CODES) {
      const old = storedGeneration(f);
      const racing = crypto.randomUUID();

      const replace = mock.method(nodeLinkFs, "writeAtomic", (file: string) => {
        fs.writeFileSync(
          file,
          JSON.stringify({ schemaVersion: 2, key, generation: racing })
        );
        throw withCode(code);
      });

      const result = reprobeQuota(f.options, key);
      assert.equal(result.generation, racing, code);
      assert.notEqual(result.generation, old, code);
      assert.equal(storedGeneration(f), racing, code);
      replace.mock.restore();
    }
  } finally {
    restoreOs();
    f.cleanup();
  }
});

test("a refused fallback read retries the replace once", ({ mock }) => {
  const f = setup();
  const restoreOs = asOs("win32");

  try {
    const marker = path.join(f.quotaDir(), "generation.json");
    const { openSync } = fs;
    let replaces = 0;

    mock.method(nodeLinkFs, "writeAtomic", (file: string, text: string) => {
      replaces += 1;

      if (replaces === 1) {
        throw withCode(codeUnderTest);
      }

      fs.writeFileSync(file, text);
    });

    mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
      if (replaces === 1 && args[0] === marker) {
        throw withCode(codeUnderTest);
      }

      return openSync(...args);
    });

    for (const code of TRANSIENT_CODES) {
      codeUnderTest = code;
      replaces = 0;
      const old = storedGeneration(f);
      const result = reprobeQuota(f.options, key);
      assert.equal(replaces, 2, code);
      assert.notEqual(result.generation, old, code);
      assert.equal(storedGeneration(f), result.generation, code);
    }
  } finally {
    restoreOs();
    f.cleanup();
  }
});

test("a marker that refuses every replace is deleted and republished", ({
  mock,
}) => {
  const f = setup();
  const restoreOs = asOs("win32");

  try {
    for (const code of TRANSIENT_CODES) {
      const old = storedGeneration(f);
      publishQuotaFailure(f.options, key, old, now);

      const replace = mock.method(nodeLinkFs, "writeAtomic", () => {
        throw withCode(code);
      });

      const result = reprobeQuota(f.options, key);
      assert.equal(replace.mock.callCount(), 2, code);
      assert.equal(result.warning, undefined, code);
      assert.notEqual(result.generation, old, code);
      assert.equal(storedGeneration(f), result.generation, code);
      assert.equal(
        defined(f.capture([key], now).snapshot.decisions[0]).skipped,
        false,
        code
      );
      replace.mock.restore();
    }
  } finally {
    restoreOs();
    f.cleanup();
  }
});

test("a marker a reader recreates after the delete wins over the republish", ({
  mock,
}) => {
  const f = setup();
  const restoreOs = asOs("win32");

  try {
    const old = storedGeneration(f);
    const racing = crypto.randomUUID();
    const { unlinkSync } = fs;

    mock.method(nodeLinkFs, "writeAtomic", () => {
      throw withCode("EPERM");
    });
    mock.method(fs, "unlinkSync", (file: fs.PathLike) => {
      unlinkSync(file);
      fs.writeFileSync(
        file,
        JSON.stringify({ schemaVersion: 2, key, generation: racing })
      );
    });

    const result = reprobeQuota(f.options, key);
    assert.equal(result.generation, racing);
    assert.notEqual(result.generation, old);
    assert.equal(result.warning, undefined);
    assert.equal(storedGeneration(f), racing);
  } finally {
    restoreOs();
    f.cleanup();
  }
});

test("a deleted marker whose republish is refused reports no generation and never revives", ({
  mock,
}) => {
  const f = setup();
  const restoreOs = asOs("win32");

  try {
    const old = storedGeneration(f);
    publishQuotaFailure(f.options, key, old, now);

    mock.method(nodeLinkFs, "writeAtomic", () => {
      throw withCode("EPERM");
    });

    const link = mock.method(nodeLinkFs, "link", () => {
      throw withCode("EPERM");
    });

    const result = reprobeQuota(f.options, key);
    assert.equal(result.generation, null);
    assert.match(String(result.warning), /\S/u);
    assert.equal(
      fs.existsSync(path.join(f.quotaDir(), "generation.json")),
      false
    );
    link.mock.restore();
    assert.notEqual(storedGeneration(f), old);
    assert.equal(
      defined(f.capture([key], now).snapshot.decisions[0]).skipped,
      false
    );
  } finally {
    restoreOs();
    f.cleanup();
  }
});

test("exhausted replaces and a refused delete keep the prior generation with a warning", ({
  mock,
}) => {
  const f = setup();
  const restoreOs = asOs("win32");

  try {
    const old = storedGeneration(f);
    publishQuotaFailure(f.options, key, old, now);

    for (const code of TRANSIENT_CODES) {
      const replace = mock.method(nodeLinkFs, "writeAtomic", () => {
        throw withCode(code);
      });

      const remove = mock.method(fs, "unlinkSync", () => {
        throw withCode(code);
      });

      const result = reprobeQuota(f.options, key);
      assert.equal(replace.mock.callCount(), 2, code);
      assert.equal(result.generation, old, code);
      assert.match(String(result.warning), /\S/u, code);
      assert.equal(storedGeneration(f), old, code);
      assert.equal(defined(f.capture().snapshot.decisions[0]).skipped, true);
      replace.mock.restore();
      remove.mock.restore();
    }
  } finally {
    restoreOs();
    f.cleanup();
  }
});

test("a refused reprobe with no prior generation warns without inventing one", ({
  mock,
}) => {
  const f = setup();
  const restoreOs = asOs("win32");

  try {
    mock.method(nodeLinkFs, "writeAtomic", () => {
      throw withCode("EPERM");
    });
    mock.method(nodeLinkFs, "link", () => {
      throw withCode("EPERM");
    });

    const result = reprobeQuota(f.options, key);
    assert.match(String(result.warning), /\S/u);
    assert.equal(result.generation, null);
    assert.equal(
      fs.existsSync(path.join(f.quotaDir(), "generation.json")),
      false
    );
  } finally {
    restoreOs();
    f.cleanup();
  }
});

test("a non-transient replace error and a transient code off Windows still throw", ({
  mock,
}) => {
  const f = setup();

  try {
    storedGeneration(f);

    for (const [osId, code] of [
      ["win32", "EIO"],
      ["linux", "EPERM"],
    ] as const) {
      const restoreOs = asOs(osId);

      const replace = mock.method(nodeLinkFs, "writeAtomic", () => {
        throw withCode(code);
      });

      try {
        assert.throws(() => reprobeQuota(f.options, key), { code });
        assert.equal(replace.mock.callCount(), 1);
      } finally {
        replace.mock.restore();
        restoreOs();
      }
    }
  } finally {
    f.cleanup();
  }
});
