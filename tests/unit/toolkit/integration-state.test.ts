import assert from "node:assert/strict";
import { test } from "node:test";

import type { JsonObject } from "../../../skills/dispatch/scripts/lib/config.ts";
import { lateFixes } from "../../../skills/dispatch/scripts/toolkit/integration-state.ts";
import type { Fold } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";

// SECTION: in-memory ledger builders
type Row = [kind: string, data: JsonObject, key?: string];

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);

const ledger = (...rows: Row[]): Fold => ({
  records: rows.map(([kind, data, key], index) => ({
    seq: index + 1,
    key: key ?? `k${index + 1}`,
    at: "2026-11-29T00:00:00.000Z",
    kind,
    by: "orchestrator",
    data,
  })),
  lastSeq: rows.length,
  torn: null,
});

const opened = (): Row => ["integrate", { phase: "opened" }];

const verification = (
  outcome: string,
  cycle: number,
  extra: JsonObject = {}
): Row => [
  "integrate",
  { phase: "verification", cycle, outcome, open: [], ...extra },
];

const fix = (commit: string): Row => [
  "integrate",
  { phase: "fix", commit, reason: `fix ${commit.slice(0, 1)}` },
];

const ruling = (subject: string, value: string): Row => [
  "ruling",
  { subject, ruling: value, rationale: `why ${value}` },
];

const zeroNote = (openingSeq: number, commit: string): Row => [
  "note",
  { text: "{}" },
  `test-cleanup:zero:${openingSeq}:${commit}`,
];

const states = (fold: Fold) =>
  lateFixes(fold).fixes.map(({ commit, state }) => [commit, state]);

// SECTION: window and states
test("late fix fold finds no fix without an opening or an empty-open integration record", () => {
  assert.deepEqual(
    lateFixes(
      ledger(verification("proved", 1), fix(A), verification("proved", 2))
    ).fixes,
    []
  );

  assert.deepEqual(
    lateFixes(
      ledger(opened(), verification("partial", 1, { open: ["1:V1"] }), fix(A))
    ).fixes,
    []
  );

  assert.deepEqual(lateFixes(ledger(opened(), fix(A))).fixes, []);
});

test("late fix fold ignores a fix before the first proof and one between a no-op record and the proof", () => {
  assert.deepEqual(
    lateFixes(ledger(opened(), fix(A), verification("proved", 1))).fixes,
    []
  );

  assert.deepEqual(
    lateFixes(
      ledger(
        opened(),
        verification("no-op", 1),
        fix(A),
        verification("proved", 2)
      )
    ).fixes,
    []
  );
});

test("late fix fold treats a fix after a no-op-only history as late and unaddressed", () => {
  assert.deepEqual(states(ledger(opened(), verification("no-op", 1), fix(A))), [
    [A, "unaddressed"],
  ]);
});

test("late fix fold reads a fix after proof as unaddressed and records its reason and seq", () => {
  const { fixes, warnings } = lateFixes(
    ledger(opened(), verification("proved", 1), fix(A))
  );

  assert.deepEqual(fixes, [
    { commit: A, reason: "fix a", seq: 3, state: "unaddressed" },
  ]);

  assert.deepEqual(warnings, { integration: [], other: [] });
});

test("late fix fold reads an unaffected ruling after the fix with its latest rationale", () => {
  const fold = ledger(
    opened(),
    verification("proved", 1),
    fix(A),
    ruling(`late-fix:${A}`, "unaffected"),
    [
      "ruling",
      {
        subject: `late-fix:${A}`,
        ruling: "unaffected",
        rationale: "later reason",
      },
    ]
  );

  assert.deepEqual(lateFixes(fold).fixes, [
    {
      commit: A,
      reason: "fix a",
      seq: 3,
      state: "unaffected",
      rationale: "later reason",
    },
  ]);

  assert.deepEqual(lateFixes(fold).warnings.integration, []);
});

test("late fix fold keeps a fix unaddressed when the unaffected ruling precedes it in an ordered batch", () => {
  const { fixes, warnings } = lateFixes(
    ledger(
      opened(),
      verification("proved", 1),
      ruling(`late-fix:${A}`, "unaffected"),
      fix(A)
    )
  );

  assert.deepEqual(
    fixes.map((row) => row.state),
    ["unaddressed"]
  );

  assert.deepEqual(warnings.integration, [
    `late-fix subject late-fix:${A} matches no late fix`,
  ]);
});

test("late fix fold leaves a fix unaddressed after a ruling with another value and warns once", () => {
  const { fixes, warnings } = lateFixes(
    ledger(
      opened(),
      verification("proved", 1),
      fix(A),
      ruling(`late-fix:${A}`, "accepted"),
      ruling(`late-fix:${A}`, "accepted")
    )
  );

  assert.deepEqual(
    fixes.map((row) => row.state),
    ["unaddressed"]
  );

  assert.deepEqual(warnings.integration, [
    `late-fix ruling accepted on late-fix:${A} is not unaffected`,
  ]);
});

test("late fix fold keeps a fix unaddressed after a later record that does not list it", () => {
  assert.deepEqual(
    states(
      ledger(
        opened(),
        verification("proved", 1),
        fix(A),
        verification("partial", 2, { covers: [B] })
      )
    ),
    [[A, "unaddressed"]]
  );
});

test("late fix fold reads a fix re-checked with the cycle of the earliest covering record", () => {
  const fold = ledger(
    opened(),
    verification("proved", 1),
    fix(A),
    fix(B),
    verification("partial", 2, { covers: [A] }),
    verification("partial", 3, { covers: [A, B] })
  );

  assert.deepEqual(
    lateFixes(fold).fixes.map(({ commit, state, cycle }) => [
      commit,
      state,
      cycle,
    ]),
    [
      [A, "re-checked", 2],
      [B, "re-checked", 3],
    ]
  );

  assert.deepEqual(lateFixes(fold).warnings, { integration: [], other: [] });
});

test("late fix fold lets a re-check beat an unaffected ruling in either record order", () => {
  const ruled = ruling(`late-fix:${A}`, "unaffected");
  const recheck = verification("partial", 2, { covers: [A] });

  for (const order of [
    [ruled, recheck],
    [recheck, ruled],
  ]) {
    assert.deepEqual(
      lateFixes(
        ledger(opened(), verification("proved", 1), fix(A), ...order)
      ).fixes.map((row) => [row.state, row.cycle]),
      [["re-checked", 2]]
    );
  }
});

test("late fix fold gives no re-check to a no-op record or a record of another tree and warns", () => {
  const { fixes, warnings } = lateFixes(
    ledger(
      opened(),
      verification("proved", 1),
      fix(A),
      verification("no-op", 2, { covers: [A] }),
      verification("partial", 3, { covers: [A], target: "other" })
    )
  );

  assert.deepEqual(
    fixes.map((row) => row.state),
    ["unaddressed"]
  );

  assert.deepEqual(warnings, {
    integration: ["covers in cycle 2 re-checks nothing (no-op record)"],
    other: ["covers in cycle 3 re-checks nothing (record of another tree)"],
  });
});

test("late fix fold reads a covers list of another tree without an opening and only for its latest record", () => {
  assert.deepEqual(
    lateFixes(
      ledger([
        "integrate",
        {
          phase: "verification",
          cycle: 1,
          outcome: "no-op",
          target: "other",
          open: [],
          covers: [A],
        },
      ])
    ).warnings,
    {
      integration: [],
      other: ["covers in cycle 1 re-checks nothing (record of another tree)"],
    }
  );

  assert.deepEqual(
    lateFixes(
      ledger(
        verification("partial", 1, { target: "other", covers: [A] }),
        verification("partial", 2, { target: "other" })
      )
    ).warnings.other,
    []
  );
});

// SECTION: zero-count cleanup
test("late fix fold excludes a rewrite commit that the zero cleanup note follows directly", () => {
  assert.deepEqual(
    states(
      ledger(
        opened(),
        verification("proved", 1),
        fix(A),
        zeroNote(1, A),
        fix(B)
      )
    ),
    [[B, "unaddressed"]]
  );
});

test("late fix fold keeps a fix late when an integration verification record lies before the zero note", () => {
  assert.deepEqual(
    states(
      ledger(
        opened(),
        verification("proved", 1),
        fix(A),
        verification("partial", 2),
        zeroNote(1, A)
      )
    ),
    [[A, "unaddressed"]]
  );
});

test("late fix fold keeps a fix late when the zero note names another opening or another commit", () => {
  assert.deepEqual(
    states(
      ledger(
        opened(),
        verification("proved", 1),
        fix(A),
        zeroNote(9, A),
        zeroNote(1, B)
      )
    ),
    [[A, "unaddressed"]]
  );
});

test("late fix fold never reads a test-cleanup record as a fix", () => {
  assert.deepEqual(
    lateFixes(
      ledger(opened(), verification("proved", 1), [
        "integrate",
        { phase: "test-cleanup", from: A, to: B },
      ])
    ).fixes,
    []
  );
});

test("late fix fold warns that a covers entry for an excluded rewrite matches no late fix", () => {
  assert.deepEqual(
    lateFixes(
      ledger(
        opened(),
        verification("proved", 1),
        fix(A),
        zeroNote(1, A),
        verification("partial", 2, { covers: [A] })
      )
    ).warnings.integration,
    [`covers ${A} in cycle 2 matches no late fix`]
  );
});

// SECTION: warnings
test("late fix fold warns once per case and stays silent for matched entries", () => {
  const { warnings } = lateFixes(
    ledger(
      opened(),
      verification("proved", 1),
      fix(A),
      verification("partial", 2, { covers: [A, B, C] }),
      ruling(`late-fix:${A}`, "unaffected"),
      ruling(`late-fix:${B}`, "unaffected"),
      ruling(`late-fix:${B}`, "unaffected"),
      ruling(`late-fix:${C}`, "rejected")
    )
  );

  assert.deepEqual(warnings.integration, [
    `covers ${B} in cycle 2 matches no late fix`,
    `covers ${C} in cycle 2 matches no late fix`,
    `late-fix subject late-fix:${B} matches no late fix`,
    `late-fix subject late-fix:${C} matches no late fix`,
    `late-fix ruling rejected on late-fix:${C} is not unaffected`,
  ]);
});

test("late fix fold reads a covers entry that names a fix before the window as matching no late fix", () => {
  assert.deepEqual(
    lateFixes(
      ledger(
        opened(),
        fix(A),
        verification("proved", 1),
        verification("partial", 2, { covers: [A] })
      )
    ).warnings.integration,
    [`covers ${A} in cycle 2 matches no late fix`]
  );
});

test("late fix fold ignores records before the latest opening", () => {
  assert.deepEqual(
    lateFixes(
      ledger(
        opened(),
        verification("proved", 1),
        fix(A),
        ruling(`late-fix:${B}`, "unaffected"),
        opened()
      )
    ),
    { fixes: [], warnings: { integration: [], other: [] } }
  );
});
