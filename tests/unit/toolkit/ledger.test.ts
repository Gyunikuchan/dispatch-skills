import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import {
  insertLedgerRows,
  writeDb,
} from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import { ledgerAppend } from "../../../skills/dispatch/scripts/toolkit/ledger-command.ts";
import {
  appendRecords,
  currentHashes,
  foldLedger,
  withLedger,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { SUMMARY_MAX_BYTES } from "../../../skills/dispatch/scripts/toolkit/output.ts";
import {
  rowsOf,
  validateRecord,
} from "../../../skills/dispatch/scripts/toolkit/records.ts";
import type { Fold } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import {
  defined,
  isError,
  jsonObject,
  narrow,
  readJson,
  refusal,
} from "../../helpers/guards.ts";
import { leaseNames, sessionFixture } from "./helpers/session.ts";
import { planSource, specSource, warnedPlanSource } from "./helpers/spec.ts";

const note = (key: string, text = key) => ({
  kind: "note",
  key,
  by: "orchestrator",
  data: { text },
});

const reasonOf = (error: unknown) => narrow(error, refusal).reason;

test("ledger records preserve retries and refuse a corrupt row", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const input = f.artifact("record.json", "");

    const call = async (record: unknown) => {
      f.lines.length = 0;
      fs.writeFileSync(input, JSON.stringify(record));

      const exit = await main(
        ["ledger", "append", "--session", f.session, input],
        f.deps
      );

      const o = f.output();

      return {
        exit,
        o,
        // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
        value:
          (o.path ?? "").length > 0
            ? JSON.parse(fs.readFileSync(defined(o.path), "utf-8"))
            : null,
      };
    };

    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    const note = {
      kind: "note",
      by: "orchestrator",
      key: "a",
      data: { text: "hello" },
    };

    const callResult = await call(note);

    // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
    assert.equal(callResult.value.seq, 1);
    assert.equal(fs.existsSync(path.join(f.session, "ledger.jsonl")), false);
    const callResult2 = await call(note);

    // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
    assert.equal(callResult2.value.deduped, true);
    assert.equal(foldLedger(f.session).records.length, 1);
    const callResult3 = await call({ ...note, data: { text: "other" } });

    assert.equal(callResult3.o.reason, "key-conflict");
    const callResult5 = await call({ ...note, key: "b" });

    // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
    assert.equal(callResult5.value.seq, 2);

    const waiver = {
      kind: "waiver",
      by: "user",
      quote: "approve",
      data: { criterion: "SC1", reason: "ok" },
    };

    const first = await call(waiver);
    const callResult6 = await call(waiver);

    // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
    assert.equal(callResult6.value.seq, first.value.seq);
    writeDb(f.session, (tx) => {
      tx.prepare(
        "INSERT INTO ledger(seq, kind, key, by, at, record) VALUES (99, 'note', 'bad', 'orchestrator', 'x', 'not json')"
      ).run();
    });
    const callResult7 = await call({ ...note, key: "c" });

    assert.equal(callResult7.o.reason, "ledger-corrupt");
  } finally {
    f.cleanup();
  }
});

test("a corrupt row names its sequence, its kind when readable and the failing field", () => {
  const f = sessionFixture({ memory: true });

  try {
    const stored = {
      seq: 7,
      at: "2026-01-01T00:00:00.000Z",
      by: "orchestrator",
      key: "bad",
    };

    const corrupt = (record: string) => {
      writeDb(f.session, (tx) => {
        tx.prepare("DELETE FROM ledger").run();
        tx.prepare(
          "INSERT INTO ledger(seq, kind, key, by, at, record) VALUES (7, 'note', 'bad', 'orchestrator', 'x', ?)"
        ).run(record);
      });

      try {
        foldLedger(f.session);
      } catch (error) {
        return narrow(error, refusal);
      }

      return assert.fail("the fold read a corrupt row");
    };

    const field = corrupt(
      JSON.stringify({ ...stored, kind: "note", data: {} })
    );

    assert.equal(field.reason, "ledger-corrupt");
    assert.match(
      field.message ?? "",
      /^invalid record at seq 7, kind note: .*data\.text/u
    );

    // An unreadable kind stays out of the message.
    for (const record of ["not json", JSON.stringify({ ...stored, kind: 5 })]) {
      const unreadable = corrupt(record).message ?? "";

      assert.match(unreadable, /^invalid record at seq 7: ./u, record);
    }

    const moved = corrupt(
      JSON.stringify({ ...stored, seq: 8, kind: "note", data: { text: "x" } })
    );

    assert.match(
      moved.message ?? "",
      /^invalid record at seq 7, kind note: seq is 8/u
    );
  } finally {
    f.cleanup();
  }
});

test("a stored review ruling with a malformed subject still folds", () => {
  const f = sessionFixture({ memory: true });

  try {
    writeDb(f.session, (tx) => {
      insertLedgerRows(tx, [
        {
          seq: 1,
          at: "2026-01-01T00:00:00.000Z",
          kind: "ruling",
          by: "orchestrator",
          key: "legacy",
          data: {
            subject: "review:finding",
            ruling: "rejected",
            rationale: "Verified",
          },
        },
      ]);
    });

    assert.deepEqual(
      rowsOf(foldLedger(f.session), "ruling").map((row) => row.data.subject),
      ["review:finding"]
    );
  } finally {
    f.cleanup();
  }
});

test("ledger append processes record arrays atomically", async () => {
  const stored = {
    kind: "note",
    key: "stored-note",
    by: "orchestrator",
    data: { text: "stored" },
    seq: 2,
    at: "1970-01-01T00:00:00.000Z",
  };

  assert.equal(validateRecord(stored, true).seq, 2);
  assert.throws(
    () => validateRecord({ ...stored, batchEndSeq: 3 }, true),
    // oxlint-disable-next-line promise/prefer-await-to-callbacks -- assert.throws validator must stay synchronous; an async rewrite would change the assertion contract
    (error) => reasonOf(error) === "invalid-record"
  );
  assert.throws(
    () =>
      validateRecord({
        kind: "note",
        key: "unstored",
        by: "orchestrator",
        data: { text: "unstored" },
        batchEndSeq: 3,
      }),
    // oxlint-disable-next-line promise/prefer-await-to-callbacks -- assert.throws validator must stay synchronous; an async rewrite would change the assertion contract
    (error) => reasonOf(error) === "invalid-record"
  );

  // SECTION: sequential in-memory fold
  const f = sessionFixture({ memory: true });

  try {
    f.artifact("mission.spec.md", "# Mission\n");
    f.artifact("work.plan.md", "# Work\n");

    const bind = {
      kind: "bind",
      key: "bind",
      by: "orchestrator",
      data: { spec: "mission.spec.md", plan: "work.plan.md" },
    };

    const hashes = currentHashes(f.root, bind);

    const records = [
      {
        kind: "level",
        key: "level-high",
        by: "orchestrator",
        data: { level: "high" },
      },
      bind,
      {
        kind: "confirm",
        key: "confirm-spec",
        by: "user",
        quote: "confirmed",
        data: { spec: hashes.spec },
      },
      {
        kind: "approval",
        key: "approval-artifacts",
        by: "user",
        quote: "approved",
        data: { spec: hashes.spec, plan: hashes.plan },
      },
    ];

    const commits: Fold[] = [];

    const result = await appendRecords(f.session, records, f.deps, {
      onCommit: (fold) => {
        commits.push(fold);
        assert.deepEqual(
          fold.records.map((row) => row.seq),
          [1, 2, 3, 4]
        );
        assert.deepEqual(leaseNames(f.session), ["session"]);
      },
    });

    assert.deepEqual(result, {
      seq: 4,
      deduped: false,
      count: 4,
      results: [
        { seq: 1, deduped: false },
        { seq: 2, deduped: false },
        { seq: 3, deduped: false },
        { seq: 4, deduped: false },
      ],
    });
    assert.equal(commits.length, 1);
    assert.deepEqual(leaseNames(f.session), []);
    const fold = foldLedger(f.session);
    assert.deepEqual(
      fold.records.map((row) => row.seq),
      [1, 2, 3, 4]
    );
  } finally {
    f.cleanup();
  }

  // SECTION: bind validation rejects every batch item before any write
  const g = sessionFixture({ memory: true });

  try {
    g.artifact("mission.spec.md", "# Mission\n");
    g.artifact("work.plan.md", "# Work\n");
    g.artifact("strategy.design.md", "# Strategy\n");

    const bind = {
      kind: "bind",
      key: "bind",
      by: "orchestrator",
      data: { spec: "mission.spec.md", plan: "work.plan.md" },
    };

    const cases: [object, RegExp][] = [
      [
        { ...bind, data: { ...bind.data, plan: "../escape.plan.md" } },
        /data\.plan/u,
      ],
      [
        { ...bind, data: { ...bind.data, plan: "strategy.design.md" } },
        /data\.plan/u,
      ],
      [
        { ...bind, data: { ...bind.data, plan: "missing.plan.md" } },
        /data\.plan/u,
      ],
    ];

    for (const [record, pattern] of cases) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await assert.rejects(
        appendRecords(g.session, [record, note("after-bind")], g.deps),
        (error) =>
          reasonOf(error) === "invalid-record" &&
          pattern.test(narrow(error, isError).message)
      );
      assert.equal(foldLedger(g.session).lastSeq, 0);
    }
  } finally {
    g.cleanup();
  }

  // SECTION: an outside-repository symlink fails the batch bind check
  const h = sessionFixture();
  const outside = sessionFixture();

  try {
    const linked = path.join(h.root, "linked");
    h.artifact("mission.spec.md", "# Mission\n");
    outside.artifact("escape.plan.md", "# Outside\n");
    fs.symlinkSync(
      outside.root,
      linked,
      process.platform === "win32" ? "junction" : "dir"
    );

    const bind = {
      kind: "bind",
      key: "bind",
      by: "orchestrator",
      data: { spec: "mission.spec.md", plan: "linked/escape.plan.md" },
    };

    await assert.rejects(
      appendRecords(h.session, [bind, note("after-bind")], h.deps),
      (error) =>
        reasonOf(error) === "invalid-record" &&
        narrow(error, isError).message.includes("data.plan")
    );
    assert.equal(foldLedger(h.session).lastSeq, 0);
    fs.unlinkSync(linked);
  } finally {
    h.cleanup();
    outside.cleanup();
  }

  // SECTION: onCommit and AppendResult shapes
  const r = sessionFixture({ memory: true });

  try {
    const rulings = [
      {
        kind: "ruling",
        key: "ruling-F001",
        by: "orchestrator",
        data: {
          subject: "review:plan-work.plan:R1-F001",
          ruling: "accepted",
          fix: "proposed",
          rationale: "Fixed",
        },
      },
      {
        kind: "ruling",
        key: "ruling-F002",
        by: "orchestrator",
        data: {
          subject: "review:plan-work.plan:R1-F002",
          ruling: "deferred",
          rationale: "Later",
        },
      },
    ];

    const committed: number[] = [];

    const result = await appendRecords(r.session, rulings, r.deps, {
      onCommit: (fold) => {
        committed.push(fold.lastSeq);
        assert.deepEqual(leaseNames(r.session), ["session"]);
      },
    });

    assert.deepEqual(result, {
      seq: 2,
      deduped: false,
      count: 2,
      results: [
        { seq: 1, deduped: false },
        { seq: 2, deduped: false },
      ],
    });

    const retried = await appendRecords(r.session, rulings, r.deps, {
      onCommit: (fold) => {
        committed.push(fold.lastSeq);
      },
    });

    assert.deepEqual(retried, {
      seq: 2,
      deduped: true,
      count: 2,
      results: [
        { seq: 1, deduped: true },
        { seq: 2, deduped: true },
      ],
    });
    assert.deepEqual(committed, [2, 2]);

    const mixed = await appendRecords(
      r.session,
      [rulings[0], note("mixed-note")],
      r.deps
    );

    assert.deepEqual(mixed, {
      seq: 3,
      deduped: false,
      count: 2,
      results: [
        { seq: 1, deduped: true },
        { seq: 3, deduped: false },
      ],
    });
    const single = await appendRecords(r.session, note("single-note"), r.deps);
    assert.deepEqual(single, { seq: 4, deduped: false });
    assert.deepEqual(
      await appendRecords(r.session, note("single-note"), r.deps),
      { seq: 4, deduped: true }
    );

    // SECTION: failed batches leave the ledger unchanged
    const before = foldLedger(r.session).records;
    await assert.rejects(
      appendRecords(
        r.session,
        [note("conflict", "first"), note("conflict", "second")],
        r.deps
      ),
      (error) => reasonOf(error) === "key-conflict"
    );
    assert.deepEqual(foldLedger(r.session).records, before);
    await assert.rejects(
      appendRecords(
        r.session,
        [
          note("valid-then-invalid"),
          { kind: "note", key: "bad", by: "orchestrator", data: {} },
        ],
        r.deps
      ),
      (error) => reasonOf(error) === "invalid-record"
    );
    assert.deepEqual(foldLedger(r.session).records, before);
    assert.equal(
      foldLedger(r.session).records.some(
        (row) => row.key === "valid-then-invalid"
      ),
      false
    );

    // SECTION: a failing second insert rolls back the whole batch
    writeDb(r.session, (tx) => {
      tx.exec(
        "CREATE TRIGGER abort_second BEFORE INSERT ON ledger WHEN NEW.key = 'trap' BEGIN SELECT RAISE(ABORT, 'trap'); END"
      );
    });
    await assert.rejects(
      appendRecords(r.session, [note("before-trap"), note("trap")], r.deps),
      (error) => reasonOf(error) === "state-unreadable"
    );
    assert.deepEqual(foldLedger(r.session).records, before);
    assert.deepEqual(leaseNames(r.session), []);
    writeDb(r.session, (tx) => {
      tx.exec("DROP TRIGGER abort_second");
    });

    // SECTION: onCommit runs after COMMIT, so a throwing hook keeps the batch
    await assert.rejects(
      appendRecords(r.session, [note("kept-a"), note("kept-b")], r.deps, {
        onCommit: () => {
          throw new Error("hook failed");
        },
      }),
      /hook failed/u
    );
    assert.deepEqual(
      foldLedger(r.session)
        .records.slice(-2)
        .map((row) => row.key),
      ["kept-a", "kept-b"]
    );
    assert.deepEqual(leaseNames(r.session), []);

    // SECTION: a same-host dead owner's lease yields one stale-lock note
    writeDb(r.session, (tx) => {
      tx.prepare(
        "INSERT INTO leases(name, pid, host, at) VALUES ('session', 7, 'test-host', '2026-01-01T00:00:00.000Z')"
      ).run();
    });
    await appendRecords(r.session, note("after-stale"), r.deps);
    assert.deepEqual(
      foldLedger(r.session)
        .records.map((row) => row.key)
        .filter((key) => key.startsWith("stale-lock:")),
      ["stale-lock:test-host:7:2026-01-01T00:00:00.000Z"]
    );
    assert.deepEqual(leaseNames(r.session), []);
  } finally {
    r.cleanup();
  }

  // SECTION: an empty or non-object batch is refused before any write
  const e = sessionFixture({ memory: true });

  try {
    await assert.rejects(
      appendRecords(e.session, [], e.deps),
      (error) =>
        reasonOf(error) === "invalid-record" &&
        narrow(error, isError).message.includes("non-empty array")
    );

    for (const input of [[null], [1], ["note"]]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await assert.rejects(
        appendRecords(e.session, input, e.deps),
        (error) => reasonOf(error) === "invalid-record"
      );
    }

    assert.equal(foldLedger(e.session).lastSeq, 0);
  } finally {
    e.cleanup();
  }
});

test("severity correction and missing-bind approval rejections include current state within the summary cap", async () => {
  const f = sessionFixture({ memory: true });

  try {
    f.artifact("mission.spec.md", "# Mission\n");

    const specHash = currentHashes(f.root, {
      data: { spec: "mission.spec.md" },
    }).spec;

    await assert.rejects(
      appendRecords(
        f.session,
        {
          kind: "approval",
          key: "approval-before-bind",
          by: "user",
          quote: "approved",
          data: { spec: specHash, plan: specHash },
        },
        f.deps
      ),
      (error) => {
        const { message } = narrow(error, isError);

        return (
          reasonOf(error) === "invalid-record" &&
          // NOTE: parity: records.ts emits this allowed-field list that toolkit.md documents.
          /spec,\s*plan\?,\s*design\?/u.test(message) &&
          /none/iu.test(message) &&
          Buffer.byteLength(message, "utf-8") <= SUMMARY_MAX_BYTES
        );
      }
    );

    const reviewDir = path.join(
      f.session,
      ".state",
      "reviews",
      "plan-work.plan",
      "round-1"
    );

    fs.mkdirSync(reviewDir, { recursive: true });
    fs.writeFileSync(
      path.join(reviewDir, "findings.json"),
      JSON.stringify({
        review: "plan-work.plan",
        round: 1,
        findings: [
          {
            id: "R1-F001",
            severity: "SHOULD",
            impact: "degrades",
            trigger: "realistic",
          },
          {
            id: "R1-F002",
            severity: "MUST",
            impact: "critical",
            trigger: "realistic",
          },
        ],
      })
    );

    const cases: [object, RegExp][] = [
      [
        {
          kind: "ruling",
          key: "ruling-unchanged",
          by: "orchestrator",
          data: {
            subject: "review:plan-work.plan:R1-F001",
            ruling: "accepted",
            fix: "proposed",
            rationale: "impact: unchanged",
            impact: "degrades",
            trigger: "realistic",
          },
        },
        /current: impact=degrades, trigger=realistic/u,
      ],
      [
        {
          kind: "ruling",
          key: "ruling-unchanged-lone",
          by: "orchestrator",
          data: {
            subject: "review:plan-work.plan:R1-F002",
            ruling: "accepted",
            fix: "proposed",
            rationale: "same impact",
            impact: "critical",
          },
        },
        /current: impact=critical, trigger=realistic/u,
      ],
    ];

    for (const [record, pattern] of cases) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await assert.rejects(
        appendRecords(f.session, record, f.deps),
        (error) => {
          const { message } = narrow(error, isError);

          return (
            reasonOf(error) === "invalid-record" &&
            pattern.test(message) &&
            Buffer.byteLength(message, "utf-8") <= SUMMARY_MAX_BYTES
          );
        }
      );
    }
  } finally {
    f.cleanup();
  }
});

test("cleanup checkpoint refusal names the brief that appends the skip", async () => {
  const f = sessionFixture({ memory: true });

  try {
    await assert.rejects(
      ledgerAppend({
        session: f.session,
        manifest: readManifest(f.session),
        args: ["-"],
        values: { cleanup: "skip" },
        deps: { ...f.deps, readStdin: () => "{}" },
        phases: {},
      }),
      (error) => {
        const failure = narrow(error, refusal);
        assert.equal(failure.reason, "invalid-input");
        assert.match(failure.message ?? "", /brief test-cleanup/u);

        return true;
      }
    );
  } finally {
    f.cleanup();
  }
});

const lite = (n: number, by: string, text: string) => ({
  ...note(`fix-review-lite:plan-work.plan:1:${n}`, text),
  by,
});

test("external append refuses a mode=skipped lite note whoever the author and keeps reviewed and internal appends", async () => {
  const f = sessionFixture({ memory: true });
  const hash = `sha256:${"a".repeat(64)}`;
  const skipped = `mode=skipped; hash=${hash}; reason=Glance only`;

  try {
    for (const [n, by] of [
      [1, "tool"],
      [2, "orchestrator"],
    ] as const) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each refusal runs against the one session
      await assert.rejects(
        appendRecords(f.session, lite(n, by, skipped), f.deps),
        (error) => {
          const failure = narrow(error, refusal);
          assert.equal(failure.reason, "invalid-input");
          assert.match(failure.message ?? "", /brief fix-review-lite --skip/u);

          return true;
        },
        by
      );
    }

    await assert.rejects(
      appendRecords(
        f.session,
        [lite(3, "orchestrator", "MODE=Skipped; x")],
        f.deps
      ),
      (error) => narrow(error, refusal).reason === "invalid-input"
    );
    assert.deepEqual(foldLedger(f.session).records, []);

    await appendRecords(
      f.session,
      lite(
        1,
        "orchestrator",
        `mode=reviewed; hash=${hash}; kind plan; raised 1`
      ),
      f.deps
    );
    await withLedger(f.session, f.deps, async ({ append }) => {
      await append(lite(2, "tool", skipped));
    });
    assert.deepEqual(
      foldLedger(f.session).records.map((row) => row.key),
      [
        "fix-review-lite:plan-work.plan:1:1",
        "fix-review-lite:plan-work.plan:1:2",
      ]
    );
  } finally {
    f.cleanup();
  }
});

const PLACEHOLDER_NOTES = [
  [
    "fix-review-lite:plan-work.plan:1:1",
    `mode=reviewed; hash=sha256:${"a".repeat(64)}; kind plan; raised <n>`,
    `mode=reviewed; hash=sha256:${"a".repeat(64)}; kind plan; took \`Map<string, T>\``,
  ],
  ["sync-review:merge-1:1", "kind sync; raised <n>", "kind sync"],
] as const;

test("external append refuses a lite note with an unfilled placeholder and keeps a filled one, a bracket in code and a tool-minted note", async () => {
  const f = sessionFixture({ memory: true });

  try {
    for (const [key, unfilled, filled] of PLACEHOLDER_NOTES) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each refusal runs against the one session
      await assert.rejects(
        appendRecords(f.session, note(key, unfilled), f.deps),
        (error) => {
          const failure = narrow(error, refusal);
          assert.equal(failure.reason, "invalid-record");
          assert.match(failure.message ?? "", /unfilled placeholder <n>/u);

          return true;
        },
        key
      );
      assert.ok(
        !foldLedger(f.session).records.some((row) => row.key === key),
        key
      );

      // oxlint-disable-next-line eslint/no-await-in-loop -- the filled note follows its refusal
      await appendRecords(f.session, note(key, filled), f.deps);
    }

    assert.deepEqual(
      foldLedger(f.session).records.map((row) => row.key),
      PLACEHOLDER_NOTES.map(([key]) => key)
    );

    // A note under another key may hold any text.
    await appendRecords(f.session, note("other-note", "raised <n>"), f.deps);

    // The toolkit mints its own notes through the internal append, which no placeholder rule covers.
    await withLedger(f.session, f.deps, async ({ append }) => {
      await append({
        ...note("sync-review:merge-1:2", "kind sync; <n>"),
        by: "tool",
      });
    });
    assert.ok(
      foldLedger(f.session).records.some(
        (row) => row.key === "sync-review:merge-1:2"
      )
    );
  } finally {
    f.cleanup();
  }
});

test("external append refuses a lite note by tool and keeps the same note by orchestrator", async () => {
  const f = sessionFixture({ memory: true });

  try {
    for (const [key, , filled] of PLACEHOLDER_NOTES) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each refusal runs against the one session
      await assert.rejects(
        appendRecords(f.session, { ...note(key, filled), by: "tool" }, f.deps),
        (error) => {
          const failure = narrow(error, refusal);
          assert.equal(failure.reason, "invalid-input");
          assert.match(failure.message ?? "", /by orchestrator/u);

          return true;
        },
        key
      );
    }

    assert.deepEqual(foldLedger(f.session).records, []);

    await appendRecords(
      f.session,
      note(defined(PLACEHOLDER_NOTES[0])[0], defined(PLACEHOLDER_NOTES[0])[2]),
      f.deps
    );
    assert.equal(foldLedger(f.session).records.length, 1);
  } finally {
    f.cleanup();
  }
});

// SECTION: Lint gate on bind

const lintFixture = (files: Record<string, string>) => {
  const f = sessionFixture({ memory: true });

  for (const [name, source] of Object.entries(files)) {
    f.artifact(name, source);
  }

  const append = async (record: unknown) => {
    const input = f.artifact("record.json", JSON.stringify(record));
    f.lines.length = 0;

    const exit = await main(
      ["ledger", "append", input, "--session", f.session],
      f.deps
    );

    const output = f.output();

    return {
      exit,
      output,
      value: readJson(defined(output.path), jsonObject),
    };
  };

  return { ...f, append };
};

const bindOf = (data: Record<string, string>) => ({
  kind: "bind",
  key: "bind",
  by: "orchestrator",
  data,
});

const PLAN_BIND = bindOf({ spec: "mission.spec.md", plan: "work.plan.md" });

test("a bind of a plan with a lint error stores nothing of its batch and the key binds the repaired plan", async () => {
  const f = lintFixture({
    "mission.spec.md": specSource(),
    "work.plan.md": "# Not a plan\n",
  });

  try {
    const batch = [
      {
        kind: "note",
        key: "first",
        by: "orchestrator",
        data: { text: "before the bind" },
      },
      PLAN_BIND,
    ];

    const refused = await f.append(batch);

    assert.equal(refused.exit, 4, refused.output.summary);
    assert.equal(refused.output.reason, "lint-errors");
    assert.deepEqual(foldLedger(f.session).records, []);

    f.artifact("work.plan.md", planSource());
    const bound = await f.append(batch);

    assert.equal(bound.exit, 0, bound.output.summary);
    assert.equal(foldLedger(f.session).records.length, 2);

    // A replay dedupes before any check, whatever the files hold now.
    f.artifact("work.plan.md", "# Not a plan\n");
    const replay = await f.append(PLAN_BIND);

    assert.equal(replay.exit, 0, replay.output.summary);
    assert.equal(replay.value["deduped"], true);
  } finally {
    f.cleanup();
  }
});

test("a bind lints its design only when it names no plan", async () => {
  const f = lintFixture({
    "mission.spec.md": specSource(),
    "work.plan.md": planSource(),
    "work.design.md": "# Not a design\n",
  });

  try {
    const designOnly = await f.append(
      bindOf({ spec: "mission.spec.md", design: "work.design.md" })
    );

    assert.equal(designOnly.exit, 4, designOnly.output.summary);
    assert.equal(designOnly.output.reason, "lint-errors");
    assert.deepEqual(foldLedger(f.session).records, []);

    const withPlan = await f.append(
      bindOf({ ...PLAN_BIND.data, design: "work.design.md" })
    );

    assert.equal(withPlan.exit, 0, withPlan.output.summary);
  } finally {
    f.cleanup();
  }
});

test("a bind returns every lint warning, and no key for a clean plan", async () => {
  for (const [source, codes] of [
    [warnedPlanSource(), ["missing-seams", "missing-section"]],
    [planSource(), []],
  ] as const) {
    const f = lintFixture({
      "mission.spec.md": specSource(),
      "work.plan.md": source,
    });

    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const result = await f.append(PLAN_BIND);

      assert.equal(result.exit, 0, result.output.summary);
      assert.equal("lintWarnings" in result.value, codes.length > 0);
      const lines = JSON.stringify(result.value["lintWarnings"] ?? []);

      for (const code of codes) {
        assert.ok(lines.includes(` ${code}: `), code);
        assert.ok(result.output.summary.includes(code), code);
      }
    } finally {
      f.cleanup();
    }
  }
});
