import assert from "node:assert/strict";
import { test } from "node:test";

import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import {
  foldLedger,
  queryLedger,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { appendOne } from "../../helpers/append-one.ts";
import { jsonObject, listOf, narrow } from "../../helpers/guards.ts";
import { recordBound } from "../../helpers/ledger-setup.ts";
import {
  callTool,
  expectCall,
  resultFiles,
} from "../../helpers/session-call.ts";
import { sessionFixture } from "../../helpers/session-world.ts";

test("an edit of an artifact that the bind does not hold is refused and names the bound kinds", async () => {
  const f = sessionFixture({ memory: true });
  const hash = `sha256:${"a".repeat(64)}`;

  f.artifact("s.spec.md", "spec");
  f.artifact("p.plan.md", "plan");
  await recordBound(f, { spec: "s.spec.md", plan: "p.plan.md" });

  await assert.rejects(
    appendOne(
      f.session,
      {
        kind: "edit",
        by: "orchestrator",
        key: "edit",
        data: {
          artifact: "design",
          before: hash,
          after: hash,
          class: "non-intent",
          affects: [],
          rationale: "r",
          diffRef: "d",
        },
      },
      f.deps
    ),
    {
      reason: "invalid-record",
      message: /currently bound artifact kinds:.*\bplan\b.*\bspec\b/iu,
    }
  );
});

test("ledger query filters by kind, seq and key and refuses a bad filter", async () => {
  const f = sessionFixture({ memory: true });

  await appendRecords(
    f.session,
    [
      {
        kind: "level",
        by: "orchestrator",
        key: "level",
        data: { level: "low" },
      },
      ...["one", "two"].map((key) => ({
        kind: "note",
        by: "orchestrator",
        key,
        data: { text: key },
      })),
    ],
    f.deps
  );

  const results = resultFiles(f.session);

  const { output, value } = await expectCall(f, 0, [
    "ledger",
    "query",
    "--kind",
    "note",
  ]);

  assert.deepEqual([output.path, output.summary], [null, ""]);
  assert.deepEqual(resultFiles(f.session), results);

  const fold = foldLedger(f.session);

  assert.equal(narrow(value, listOf(jsonObject)).length, 2);

  for (const [filter, seqs] of [
    [{ kind: "note", since: "0" }, [2, 3]],
    [{ since: 1 }, [2, 3]],
    [{ key: "level" }, [1]],
  ] as const) {
    assert.deepEqual(
      queryLedger(fold, filter).map(({ seq }) => seq),
      seqs
    );
  }

  for (const filter of [{ kind: "bad" }, { since: "-1" }, { since: "wat" }]) {
    assert.throws(() => queryLedger(fold, filter), {
      reason: "invalid-input",
    });
  }
});

test("ledger append refuses a missing, extra, unreadable or malformed record file", async () => {
  const f = sessionFixture({ memory: true });
  const input = f.artifact("record.json", "bad");

  for (const [files, summary, reason = "invalid-input"] of [
    [["missing"], "Cannot read ledger append record file missing"],
    [[f.root], `Cannot read ledger append record file ${f.root}`],
    [[], "ledger append record requires input"],
    [[input, input], "Unexpected argument ", "usage"],
    [[input], `ledger append record from ${input} is not valid JSON: `],
  ] as const) {
    const { output } = await expectCall(f, 1, ["ledger", "append", ...files]);

    assert.equal(output.reason, reason);
    assert.ok(output.summary.startsWith(summary), output.summary);
  }
});

const run = async (text: string) => {
  const f = sessionFixture({ memory: true });

  const { exit, output } = await callTool(f, ["ledger", "append", "-"], {
    readStdin: () => text,
  });

  return {
    exit,
    reason: output.reason,
    summary: output.summary,
    records: foldLedger(f.session).records,
  };
};

test("ledger append reads a record or a batch from stdin and refuses malformed or unreadable input", async () => {
  const one = {
    kind: "note",
    by: "orchestrator",
    key: "one",
    data: { text: "one" },
  };

  for (const [text, count] of [
    [JSON.stringify(one), 1],
    // PowerShell writes a byte order mark.
    [`\uFEFF${JSON.stringify([one, { ...one, key: "two" }])}`, 2],
  ] as const) {
    const r = await run(text);
    assert.equal(r.exit, 0, r.summary);
    assert.equal(r.records.length, count, text);
  }

  const empty = await run("");

  assert.equal(empty.reason, "invalid-input");
  assert.match(
    empty.summary,
    /^ledger append record from stdin is not valid JSON: .+/u
  );

  for (const readStdin of [
    undefined,
    () => {
      throw new Error("read failed");
    },
  ]) {
    const f = sessionFixture({ memory: true });

    const { output } = await expectCall(f, 1, ["ledger", "append", "-"], {
      ...(readStdin && { readStdin }),
    });

    assert.equal(output.reason, "invalid-input");
    assert.equal(output.summary, "Cannot read ledger append record from stdin");
  }
});
