import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import {
  insertLedgerRows,
  ledgerRecords,
  readDb,
  writeDb,
} from "../../../skills/dispatch/scripts/lib/session-db.ts";
import {
  foldLedger,
  queryLedger,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { latest } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { appendOne } from "../../helpers/append-one.ts";
import { cleanPlan, cleanSpec } from "../../helpers/artifacts.ts";
import {
  defined,
  flag,
  jsonObject,
  listOf,
  narrow,
  refusal,
  withFields,
} from "../../helpers/guards.ts";
import type { JsonObject } from "../../helpers/guards.ts";
import { callTool, expectCall } from "../../helpers/session-call.ts";
import { sessionFixture } from "../../helpers/session-world.ts";

test("ledger bindings preserve rulings queries and input validation", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const input = f.artifact("record.json", "");
    let n = 0;

    const call = async (record: unknown) => {
      fs.writeFileSync(input, JSON.stringify(record));

      return await callTool(f, ["ledger", "append", input]);
    };

    const add = async (
      kind: string,
      data: JsonObject,
      extra: JsonObject = {}
    ) =>
      await appendOne(
        f.session,
        { kind, data, by: "orchestrator", key: `k${(n += 1) - 1}`, ...extra },
        f.deps
      );

    const hash = `sha256:${"a".repeat(64)}`;
    const git = "a".repeat(40);

    f.artifact("s.spec.md", cleanSpec());
    f.artifact("p.plan.md", cleanPlan());

    const binding = {
      kind: "bind",
      key: "bind",
      by: "orchestrator",
      data: { spec: "s.spec.md", plan: "p.plan.md" },
    };

    const callResult = await call(binding);

    assert.equal(callResult.exit, 0);

    for (const ruling of ["X", "Y", "X"]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const addResult = await add("ruling", {
        subject: "s",
        ruling,
        rationale: "r",
      });

      assert.ok(addResult.seq > 0);
    }

    for (const state of ["open", "resolved", "open"]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const addResult2 = await add("escalation", {
        id: "e",
        state,
        summary: "s",
      });

      assert.ok(addResult2.seq > 0);
    }

    assert.equal(
      latest(foldLedger(f.session), "escalation")?.data.state,
      "open"
    );
    assert.equal(
      foldLedger(f.session).records.filter((r) => r.kind === "ruling").length,
      3
    );
    await assert.rejects(
      add("edit", {
        artifact: "design",
        before: hash,
        after: hash,
        class: "non-intent",
        affects: [],
        rationale: "r",
        diffRef: "d",
      }),
      (error: unknown) => {
        const failure = narrow(error, refusal);
        assert.equal(failure.reason, "invalid-record");
        assert.match(
          failure.message ?? "",
          /append a bind record that includes it first/iu
        );
        assert.match(
          failure.message ?? "",
          /currently bound artifact kinds:.*\bplan\b.*\bspec\b/iu
        );

        return true;
      }
    );
    fs.unlinkSync(path.join(f.root, "s.spec.md"));
    const callResult2 = await call(binding);

    assert.equal(
      narrow(callResult2.value, withFields({ deduped: flag })).deduped,
      true
    );

    for (const phase of ["deliver-started", "delivered"]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const callResult3 = await call({
        kind: "integrate",
        key: phase,
        by: "tool",
        data: {
          phase,
          dest: { branch: "b", path: "p" },
          from: git,
          source: git,
        },
      });

      assert.equal(callResult3.exit, 0);
    }

    assert.equal(
      foldLedger(f.session).records.filter(
        (r) =>
          r.kind === "integrate" &&
          (r.data.phase === "deliver-started" || r.data.phase === "delivered")
      ).length,
      2
    );

    const { value: queried } = await expectCall(f, 0, [
      "ledger",
      "query",
      "--kind",
      "integrate",
    ]);

    assert.equal(narrow(queried, listOf(jsonObject)).length, 2);
    const folded = foldLedger(f.session);
    assert.equal(
      queryLedger(folded, { kind: "integrate", since: "0" }).length,
      2
    );
    assert.equal(
      queryLedger(folded, { since: defined(folded.records[0]).seq }).length,
      folded.records.length - 1
    );
    assert.equal(
      queryLedger(folded, { key: defined(folded.records[0]).key }).length,
      1
    );

    for (const filter of [{ kind: "bad" }, { since: "-1" }, { since: "wat" }]) {
      assert.throws(() => queryLedger(folded, filter), {
        reason: "invalid-input",
      });
    }

    const { output: badKind } = await expectCall(f, 1, [
      "ledger",
      "query",
      "--kind",
      "bad",
    ]);

    assert.equal(badKind.reason, "invalid-input");

    for (const file of ["missing", f.root]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const { output } = await expectCall(f, 1, ["ledger", "append", file]);

      assert.equal(output.reason, "invalid-input");
      assert.equal(
        output.summary,
        `Cannot read ledger append record file ${file}`
      );
    }

    for (const extra of [[], [input, input]]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const { output } = await expectCall(f, 1, ["ledger", "append", ...extra]);

      assert.equal(output.reason, "invalid-input");
      assert.match(
        output.summary,
        extra.length
          ? /ledger append record accepts at most one record\.json\|- input/u
          : /ledger append record requires input/u
      );
    }

    fs.writeFileSync(input, "bad");

    const { output: usage } = await expectCall(f, 1, [
      "ledger",
      "append",
      input,
    ]);

    assert.equal(usage.reason, "invalid-input");
    assert.ok(
      usage.summary.startsWith(
        `ledger append record from ${input} is not valid JSON: `
      )
    );
    const corruptSeq = foldLedger(f.session).lastSeq + 1;

    writeDb(f.session, (tx) => {
      insertLedgerRows(tx, [
        {
          seq: corruptSeq,
          kind: "not-a-ledger-kind",
          key: "corrupt",
          by: "orchestrator",
          at: "2026-12-11T00:00:00.000Z",
        },
      ]);
    });

    const corrupt = readDb(f.session, ledgerRecords);
    await assert.rejects(add("note", { text: "n" }), {
      reason: "ledger-corrupt",
    });
    assert.deepEqual(readDb(f.session, ledgerRecords), corrupt);
  } finally {
    f.cleanup();
  }
});

const run = async (text: string) => {
  const f = sessionFixture({ memory: true });

  try {
    const { exit, output } = await callTool(f, ["ledger", "append", "-"], {
      readStdin: () => text,
    });

    return {
      exit,
      reason: output.reason,
      summary: output.summary,
      records: foldLedger(f.session).records,
    };
  } finally {
    f.cleanup();
  }
};

test("stdin ledger appends validate records and preserve atomic batches", async () => {
  const single = JSON.stringify({
    kind: "note",
    by: "orchestrator",
    key: "one",
    data: { text: "one" },
  });

  const batch = JSON.stringify([
    { kind: "note", by: "orchestrator", key: "one", data: { text: "one" } },
    { kind: "note", by: "orchestrator", key: "two", data: { text: "two" } },
  ]);

  const invalidBatch = JSON.stringify([
    { kind: "note", by: "orchestrator", key: "one", data: { text: "one" } },
    { kind: "invalid" },
  ]);

  // Valid single, batch and BOM-prefixed batch append atomically.
  for (const text of [single, batch, `\uFEFF${batch}`]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const r = await run(text);
    assert.equal(r.exit, 0, text);
    assert.equal(r.records.length, text === single ? 1 : 2, text);
  }

  // Malformed stdin (including empty input) is invalid-input with no records.
  for (const text of ["bad", ""]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const r = await run(text);
    assert.equal(r.exit, 1, JSON.stringify(text));
    assert.equal(r.reason, "invalid-input");
    assert.match(
      r.summary,
      /^ledger append record from stdin is not valid JSON: .+/u
    );
    assert.deepEqual(r.records, []);
  }

  // Invalid records (including an empty batch) fail atomically with no records.
  for (const text of [invalidBatch, "[]"]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const r = await run(text);
    assert.equal(r.reason, "invalid-record", text);
    assert.deepEqual(r.records, [], text);
  }

  // Unreadable stdin fails before validation.
  for (const readStdin of [
    undefined,
    () => {
      throw new Error("read failed");
    },
  ]) {
    const f = sessionFixture({ memory: true });

    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const { output } = await expectCall(f, 1, ["ledger", "append", "-"], {
        ...(readStdin && { readStdin }),
      });

      assert.equal(output.reason, "invalid-input");
      assert.equal(
        output.summary,
        "Cannot read ledger append record from stdin"
      );
      assert.deepEqual(foldLedger(f.session).records, []);
    } finally {
      f.cleanup();
    }
  }
});
