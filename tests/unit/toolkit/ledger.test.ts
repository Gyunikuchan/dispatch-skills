import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";

import type { JsonObject } from "../../../skills/dispatch/scripts/lib/json.ts";
import { writeDb } from "../../../skills/dispatch/scripts/lib/session-db.ts";
import {
  appendRecords,
  assertHandWritten,
  withLedger,
} from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import {
  currentHashes,
  foldLedger,
  queryLedger,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { SUMMARY_MAX_BYTES } from "../../../skills/dispatch/scripts/toolkit/output.ts";
import { validateRecord } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { appendOne } from "../../helpers/append-one.ts";
import { cleanPlan, cleanSpec, warnedPlan } from "../../helpers/artifacts.ts";
import {
  defined,
  flag,
  isError,
  jsonObject,
  narrow,
  numeric,
  refusal,
  withFields,
} from "../../helpers/guards.ts";
import { saveRound } from "../../helpers/review-round.ts";
import { callTool, expectCall } from "../../helpers/session-call.ts";
import { sessionFixture } from "../../helpers/session-world.ts";
import { leaseNames } from "./helpers/session.ts";

const note = (key: string, text = key) => ({
  kind: "note",
  key,
  by: "orchestrator",
  data: { text },
});

const reasonOf = (error: unknown) => narrow(error, refusal).reason;

const seqOf = (value: unknown) =>
  narrow(value, withFields({ seq: numeric })).seq;

test("ledger records preserve retries and refuse a corrupt row", async () => {
  const f = sessionFixture({ memory: true });

  const input = f.artifact("record.json", "");

  const call = async (record: unknown) => {
    fs.writeFileSync(input, JSON.stringify(record));

    return await callTool(f, ["ledger", "append", input]);
  };

  const hello = note("a", "hello");

  const callResult = await call(hello);

  assert.equal(seqOf(callResult.value), 1);
  const callResult2 = await call(hello);

  assert.equal(
    narrow(callResult2.value, withFields({ deduped: flag })).deduped,
    true
  );
  assert.equal(foldLedger(f.session).records.length, 1);
  const callResult3 = await call(note("a", "other"));

  assert.equal(callResult3.output.reason, "key-conflict");
  const callResult5 = await call(note("b"));

  assert.equal(seqOf(callResult5.value), 2);

  const waiver = {
    kind: "waiver",
    by: "user",
    quote: "approve",
    data: { criterion: "SC1", reason: "ok" },
  };

  const first = await call(waiver);
  const callResult6 = await call(waiver);

  assert.equal(seqOf(callResult6.value), seqOf(first.value));
  writeDb(f.session, (tx) => {
    tx.prepare(
      "INSERT INTO ledger(seq, kind, key, by, at, record) VALUES (99, 'note', 'bad', 'orchestrator', 'x', 'not json')"
    ).run();
  });
  const callResult7 = await call(note("c"));

  assert.equal(callResult7.output.reason, "ledger-corrupt");
});

test("a corrupt row names its sequence, its kind when readable and the failing field", () => {
  const f = sessionFixture({ memory: true });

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

  const field = corrupt(JSON.stringify({ ...stored, kind: "note", data: {} }));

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
});

test("a record refuses batchEndSeq, which no row stores", () => {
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
});

test("one batch may bind, confirm and approve, and each record sees the ones before it", async () => {
  const f = sessionFixture({ memory: true });

  f.artifact("mission.spec.md", "# Mission\n");
  f.artifact("work.plan.md", "# Work\n");

  const bind = {
    kind: "bind",
    key: "bind",
    by: "orchestrator",
    data: { spec: "mission.spec.md", plan: "work.plan.md" },
  };

  const hashes = currentHashes(f.root, bind.data);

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

  const appended = await appendRecords(f.session, records, f.deps);

  assert.deepEqual(appended.warnings, []);
  assert.deepEqual(appended.results, [
    { seq: 1, deduped: false },
    { seq: 2, deduped: false },
    { seq: 3, deduped: false },
    { seq: 4, deduped: false },
  ]);
  assert.deepEqual(leaseNames(f.session), []);
  assert.deepEqual(foldLedger(f.session), appended.fold);
});

test("a batch with an invalid bind stores none of its records", async () => {
  const g = sessionFixture({ memory: true });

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
    await assert.rejects(
      appendRecords(g.session, [record, note("after-bind")], g.deps),
      (error) =>
        reasonOf(error) === "invalid-record" &&
        pattern.test(narrow(error, isError).message)
    );
    assert.equal(foldLedger(g.session).lastSeq, 0);
  }
});

test("an append gives the seq of each record and dedupes a repeated one", async () => {
  const r = sessionFixture({ memory: true });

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

  const append = async (records: readonly unknown[]) => {
    const { results, fold } = await appendRecords(r.session, records, r.deps);

    return { results, lastSeq: fold.lastSeq };
  };

  const result = await append(rulings);

  assert.deepEqual(result, {
    lastSeq: 2,
    results: [
      { seq: 1, deduped: false },
      { seq: 2, deduped: false },
    ],
  });

  const retried = await append(rulings);

  assert.deepEqual(retried, {
    lastSeq: 2,
    results: [
      { seq: 1, deduped: true },
      { seq: 2, deduped: true },
    ],
  });

  const mixed = await append([rulings[0], note("mixed-note")]);

  assert.deepEqual(mixed, {
    lastSeq: 3,
    results: [
      { seq: 1, deduped: true },
      { seq: 3, deduped: false },
    ],
  });
  const single = await appendOne(r.session, note("single-note"), r.deps);
  assert.deepEqual(single, { seq: 4, deduped: false });
  assert.deepEqual(await appendOne(r.session, note("single-note"), r.deps), {
    seq: 4,
    deduped: true,
  });
});

test("a failed batch leaves the ledger unchanged", async () => {
  const r = sessionFixture({ memory: true });

  await appendRecords(r.session, note("stored"), r.deps);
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
});

test("a failing second insert rolls back the whole batch", async () => {
  const r = sessionFixture({ memory: true });

  await appendRecords(r.session, note("stored"), r.deps);
  const before = foldLedger(r.session).records;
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
});

test("work after the append runs inside the lease, and its failure keeps the batch", async () => {
  const r = sessionFixture({ memory: true });

  await assert.rejects(
    withLedger(r.session, r.deps, async ({ appendBatch }) => {
      await appendBatch([note("kept-a"), note("kept-b")]);
      assert.deepEqual(leaseNames(r.session), ["session"]);
      throw new Error("later step failed");
    }),
    /later step failed/u
  );
  assert.deepEqual(
    foldLedger(r.session)
      .records.slice(-2)
      .map((row) => row.key),
    ["kept-a", "kept-b"]
  );
  assert.deepEqual(leaseNames(r.session), []);
});

test("the lease of a dead owner on the same host yields one stale-lock note", async () => {
  const r = sessionFixture({ memory: true });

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
});

test("an empty or non-object batch is refused before any write", async () => {
  const e = sessionFixture({ memory: true });

  const { output } = await expectCall(e, 1, [
    "ledger",
    "append",
    "--json",
    "[]",
  ]);

  assert.equal(output.reason, "invalid-record");
  assert.match(output.summary, /non-empty array/u);

  for (const input of [[null], [1], ["note"]]) {
    await assert.rejects(
      appendRecords(e.session, input, e.deps),
      (error) => reasonOf(error) === "invalid-record"
    );
  }

  assert.equal(foldLedger(e.session).lastSeq, 0);
});

test("severity correction and missing-bind approval rejections include current state within the summary cap", async () => {
  const f = sessionFixture({ memory: true });

  f.artifact("mission.spec.md", "# Mission\n");

  const specHash = currentHashes(f.root, { spec: "mission.spec.md" }).spec;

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

  saveRound(f.session, "plan-work.plan", 1, {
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
  });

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
    await assert.rejects(appendRecords(f.session, record, f.deps), (error) => {
      const { message } = narrow(error, isError);

      return (
        reasonOf(error) === "invalid-record" &&
        pattern.test(message) &&
        Buffer.byteLength(message, "utf-8") <= SUMMARY_MAX_BYTES
      );
    });
  }
});

const lite = (n: number, by: string, text: string) => ({
  ...note(`fix-review-lite:plan-work.plan:1:${n}`, text),
  by,
});

/** Appends as `ledger append` does: each new record must be one that a hand may write. */
const appendHandWritten = async (
  f: ReturnType<typeof sessionFixture>,
  records: readonly unknown[]
) =>
  await withLedger(
    f.session,
    f.deps,
    async ({ appendBatch }) => await appendBatch(records, assertHandWritten)
  );

test("external append refuses a mode=skipped lite note whoever the author and keeps reviewed and internal appends", async () => {
  const f = sessionFixture({ memory: true });
  const hash = `sha256:${"a".repeat(64)}`;
  const skipped = `mode=skipped; hash=${hash}; reason=Glance only`;

  for (const [n, by] of [
    [1, "tool"],
    [2, "orchestrator"],
  ] as const) {
    await assert.rejects(
      appendHandWritten(f, [lite(n, by, skipped)]),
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
    appendHandWritten(f, [lite(3, "orchestrator", "MODE=Skipped; x")]),
    (error) => narrow(error, refusal).reason === "invalid-input"
  );
  assert.deepEqual(foldLedger(f.session).records, []);

  await appendHandWritten(f, [
    lite(1, "orchestrator", `mode=reviewed; hash=${hash}; kind plan; raised 1`),
  ]);
  await withLedger(f.session, f.deps, async ({ append }) => {
    await append(lite(2, "tool", skipped));
  });
  assert.deepEqual(
    foldLedger(f.session).records.map((row) => row.key),
    ["fix-review-lite:plan-work.plan:1:1", "fix-review-lite:plan-work.plan:1:2"]
  );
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

  for (const [key, unfilled, filled] of PLACEHOLDER_NOTES) {
    await assert.rejects(
      appendHandWritten(f, [note(key, unfilled)]),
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

    await appendHandWritten(f, [note(key, filled)]);
  }

  assert.deepEqual(
    foldLedger(f.session).records.map((row) => row.key),
    PLACEHOLDER_NOTES.map(([key]) => key)
  );

  // A note under another key may hold any text.
  await appendHandWritten(f, [note("other-note", "raised <n>")]);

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
});

test("external append refuses a lite note by tool and keeps the same note by orchestrator", async () => {
  const f = sessionFixture({ memory: true });

  for (const [key, , filled] of PLACEHOLDER_NOTES) {
    await assert.rejects(
      appendHandWritten(f, [{ ...note(key, filled), by: "tool" }]),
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

  await appendHandWritten(f, [
    note(defined(PLACEHOLDER_NOTES[0])[0], defined(PLACEHOLDER_NOTES[0])[2]),
  ]);
  assert.equal(foldLedger(f.session).records.length, 1);
});

// SECTION: Lint gate on bind

const lintFixture = (files: Record<string, string>) => {
  const f = sessionFixture({ memory: true });

  for (const [name, source] of Object.entries(files)) {
    f.artifact(name, source);
  }

  const append = async (record: unknown) => {
    const input = f.artifact("record.json", JSON.stringify(record));

    const { exit, output, value } = await callTool(f, [
      "ledger",
      "append",
      input,
    ]);

    return {
      exit,
      output,
      value: narrow(value, jsonObject),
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
    "mission.spec.md": cleanSpec(),
    "work.plan.md": "# Not a plan\n",
  });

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

  f.artifact("work.plan.md", cleanPlan());
  const bound = await f.append(batch);

  assert.equal(bound.exit, 0, bound.output.summary);
  assert.equal(foldLedger(f.session).records.length, 2);

  // A replay dedupes before any check, whatever the files hold now.
  f.artifact("work.plan.md", "# Not a plan\n");
  const replay = await f.append(PLAN_BIND);

  assert.equal(replay.exit, 0, replay.output.summary);
  assert.equal(replay.value["deduped"], true);
});

test("a bind lints its design only when it names no plan", async () => {
  const f = lintFixture({
    "mission.spec.md": cleanSpec(),
    "work.plan.md": cleanPlan(),
    "work.design.md": "# Not a design\n",
  });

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
});

test("a bind returns every lint warning, and no key for a clean plan", async () => {
  for (const [source, codes] of [
    [warnedPlan(), ["missing-seams", "missing-section"]],
    [cleanPlan(), []],
  ] as const) {
    const f = lintFixture({
      "mission.spec.md": cleanSpec(),
      "work.plan.md": source,
    });

    const result = await f.append(PLAN_BIND);

    assert.equal(result.exit, 0, result.output.summary);
    assert.equal("lintWarnings" in result.value, codes.length > 0);
    const lines = JSON.stringify(result.value["lintWarnings"] ?? []);

    for (const code of codes) {
      assert.ok(lines.includes(` ${code}: `), code);
      assert.ok(result.output.summary.includes(code), code);
    }
  }
});

test("ledger append stores a phase that the toolkit writes with a repair warning, and an agent phase without one", async () => {
  const f = sessionFixture({ memory: true });

  const append = async (phase: string, data: JsonObject) => {
    const { output } = await expectCall(f, 0, [
      "ledger",
      "append",
      f.artifact(
        `${phase}.json`,
        JSON.stringify({
          kind: "integrate",
          by: "orchestrator",
          data: { phase, ...data },
        })
      ),
    ]);

    return output.summary;
  };

  const commit = "a".repeat(40);

  assert.match(
    await append("done", { task: "T1", commit }),
    /the toolkit writes integrate:done; append it only to repair/u
  );
  assert.doesNotMatch(
    await append("verification-recheck", {
      cycle: 1,
      head: commit,
      reason: "late fix",
    }),
    /the toolkit writes/u
  );
  assert.equal(foldLedger(f.session).records.length, 2);
});

test("a tool event with equal data records again unless it follows the same row", async () => {
  const f = sessionFixture({ memory: true });
  const commit = "a".repeat(40);
  const sync = { from: commit, to: commit, head: commit };
  const conflict = { to: commit, paths: ["src/file.ts"] };

  await withLedger(f.session, f.deps, async ({ event }) => {
    await event("integrate", { phase: "sync-started", ...sync });
    await event("integrate", { phase: "sync-started", ...sync });

    const first = { phase: "sync-conflict", ...conflict } as const;

    const recorded = await event("integrate", first, "2:x");
    const rerun = await event("integrate", first, "2:x");

    assert.equal(recorded.deduped, false);
    assert.deepEqual(rerun, { seq: recorded.seq, deduped: true });
  });
  assert.deepEqual(
    foldLedger(f.session).records.map(({ key }) => key),
    [
      "integrate:sync-started:0",
      "integrate:sync-started:1",
      "integrate:sync-conflict:2:x",
    ]
  );
});

const FOLLOW_UP_IDS = {
  from: "a".repeat(40),
  to: "b".repeat(40),
  head: "c".repeat(40),
  merge: "d".repeat(40),
};

const REOPENED = { phase: "reopened", ...FOLLOW_UP_IDS, included: [] };

const DROPPED = {
  phase: "dropped",
  reason: "not wanted",
  head: FOLLOW_UP_IDS.head,
  ref: "refs/dispatch/test/1",
};

test("ledger append stores the row that ends a dropped follow-up or a cancelled move, and only ledger query shows what it ended", async () => {
  const f = sessionFixture({ memory: true });

  const append = async (data: JsonObject) => {
    const { value } = await expectCall(f, 0, [
      "ledger",
      "append",
      f.artifact(
        "row.json",
        JSON.stringify({ kind: "integrate", by: "orchestrator", data })
      ),
    ]);

    return seqOf(value);
  };

  const started = {
    phase: "move-started",
    action: "reopen",
    from: FOLLOW_UP_IDS.head,
    to: FOLLOW_UP_IDS.merge,
    end: REOPENED,
  };

  assert.equal(await append(started), 1);
  assert.equal(await append({ phase: "move-cancelled", action: "reopen" }), 2);
  assert.equal(await append(REOPENED), 3);
  assert.equal(await append(DROPPED), 4);

  const fold = foldLedger(f.session);

  assert.deepEqual(fold.records, []);
  assert.equal(fold.lastSeq, 4);
  assert.deepEqual(
    queryLedger(fold).map(({ seq }) => seq),
    [1, 2, 3, 4]
  );
});

test("a drop frees the keys of its follow-up, and a later row with the same key keeps the plain key", async () => {
  const f = sessionFixture({ memory: true });

  const event = async (data: JsonObject) => {
    await appendOne(f.session, { kind: "integrate", by: "tool", data }, f.deps);
  };

  const rows = [
    note("lint-edit:spec:1"),
    note("fix-review-lite:code-integration:1:1", "kind code"),
  ];

  await appendOne(f.session, note("before"), f.deps);
  await event(REOPENED);
  await appendRecords(f.session, rows, f.deps);
  await event(DROPPED);

  const { results } = await appendRecords(f.session, rows, f.deps);
  const repeated = await appendRecords(f.session, rows, f.deps);

  assert.deepEqual(
    results.map(({ deduped }) => deduped),
    [false, false]
  );
  assert.deepEqual(
    repeated.results,
    results.map(({ seq }) => ({ seq, deduped: true }))
  );
  assert.deepEqual(
    foldLedger(f.session).records.map(({ key }) => key),
    ["before", ...rows.map(({ key }) => key)]
  );
});

test("a drop inside an open transaction leaves its fold with the live rows only", async () => {
  const f = sessionFixture({ memory: true });

  await withLedger(f.session, f.deps, async ({ fold, append }) => {
    await append(note("before"));
    await append({ kind: "integrate", by: "tool", data: REOPENED });
    await append(note("inside"));
    await append({ kind: "integrate", by: "tool", data: DROPPED });

    assert.deepEqual(
      fold.records.map(({ key }) => key),
      ["before"]
    );
    assert.equal(fold.lastSeq, 4);
  });
});
