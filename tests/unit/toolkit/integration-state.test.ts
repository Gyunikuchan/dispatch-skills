import assert from "node:assert/strict";
import { test } from "node:test";

import type { JsonObject } from "../../../skills/dispatch/scripts/lib/config.ts";
import {
  currentRuntimeVerification,
  lateFixes,
  verificationCycles,
} from "../../../skills/dispatch/scripts/toolkit/integration-state.ts";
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

// SECTION: cycle fold
const timed = (...rows: [time: string, row: Row][]): Fold => {
  const fold = ledger(...rows.map(([, row]) => row));

  return {
    ...fold,
    records: fold.records.map((record, index) => ({
      ...record,
      at: `2026-11-29T${rows[index]?.[0] ?? "00:00:00"}.000Z`,
    })),
  };
};

const brief = (cycle: number, count = 1): Row => [
  "integrate",
  {
    phase: "verification-brief",
    cycle,
    briefs: Array.from(
      { length: count },
      (_unused, index) => `.state/briefs/verifier-${index + 1}.md`
    ),
  },
];

const claimed = (outcome: string, cycle: number, extra: JsonObject = {}): Row =>
  verification(outcome, cycle, {
    claims: [`verification/${cycle}/claims.json`],
    ...extra,
  });

const spans = (fold: Fold) =>
  verificationCycles(fold).map(({ cycle, span, briefs, verifiers }) => ({
    cycle,
    span,
    briefs,
    verifiers,
  }));

test("cycle fold keeps the first brief as the start across a relaunch and counts every brief", () => {
  assert.deepEqual(
    spans(
      timed(
        ["10:00:00", brief(1)],
        ["10:05:00", brief(1)],
        ["10:12:04", claimed("proved", 1)]
      )
    ),
    [{ cycle: 1, span: { ms: 724_000 }, briefs: 2, verifiers: 1 }]
  );
});

test("cycle fold counts the briefs that one record lists", () => {
  assert.equal(
    verificationCycles(
      timed(["10:00:00", brief(1, 3)], ["10:01:00", claimed("proved", 1)])
    )[0]?.briefs,
    3
  );
});

test("cycle fold gives the step 9 re-check cycle only the run after its launch boundary record", () => {
  assert.deepEqual(
    spans(
      timed(
        ["10:00:00", brief(1)],
        ["10:06:00", claimed("partial", 1, { open: ["1:V1"] })],
        ["11:00:00", verification("partial", 2, { open: ["2:V0"] })],
        ["11:01:00", brief(2)],
        ["11:04:00", claimed("proved", 2)]
      )
    ),
    [
      { cycle: 1, span: { ms: 360_000 }, briefs: 1, verifiers: 1 },
      { cycle: 2, span: { ms: 180_000 }, briefs: 1, verifiers: 1 },
    ]
  );
});

test("cycle fold measures a reused cycle from the brief after its launch boundary record", () => {
  const fold = timed(
    ["10:00:00", brief(1)],
    ["10:06:00", claimed("partial", 1, { open: ["1:V1"] })],
    ["10:30:00", verification("partial", 1, { open: ["1:V0"] })],
    ["10:31:00", brief(1)],
    ["10:35:00", claimed("proved", 1)]
  );

  const [entry] = verificationCycles(fold);

  assert.deepEqual(entry?.span, { ms: 240_000 });
  assert.equal(entry?.boundary?.seq, 3);
  assert.equal(entry?.start?.seq, 4);
  assert.equal(entry?.record?.seq, 5);
  assert.equal(entry?.briefs, 2);
});

test("cycle fold keeps the first brief for a follow-up record and reads its claims", () => {
  assert.deepEqual(
    spans(
      timed(
        ["10:00:00", brief(1)],
        ["10:06:00", claimed("partial", 1, { open: ["1:V1"] })],
        [
          "10:09:00",
          verification("partial", 1, {
            open: ["1:V1"],
            claims: ["verification/1/a.json", "verification/1/b.json"],
          }),
        ]
      )
    ),
    [{ cycle: 1, span: { ms: 540_000 }, briefs: 1, verifiers: 2 }]
  );
});

test("cycle fold reads no launch for a no-op record and for a corrections-only record without a brief", () => {
  assert.deepEqual(
    spans(
      timed(
        ["10:00:00", brief(1)],
        ["10:01:00", verification("no-op", 1)],
        [
          "10:02:00",
          verification("partial", 2, { corrections: "verification/2/c.md" }),
        ]
      )
    ).map(({ span }) => span),
    ["no verifier launched", "no verifier launched"]
  );
});

test("cycle fold reads a record that names a claims file and has no brief as start not recorded", () => {
  assert.deepEqual(spans(timed(["10:00:00", claimed("proved", 1)])), [
    { cycle: 1, span: "start not recorded", briefs: 0, verifiers: 1 },
  ]);
});

test("cycle fold reads pending for a brief without a record, for an interrupted re-check and for a brief after the only record", () => {
  const [unrecorded] = verificationCycles(timed(["10:00:00", brief(4)]));

  assert.deepEqual(
    { cycle: unrecorded?.cycle, span: unrecorded?.span },
    { cycle: 4, span: "pending" }
  );
  assert.equal(unrecorded?.record, undefined);

  const interrupted = verificationCycles(
    timed(
      ["10:00:00", verification("partial", 2, { open: ["2:V0"] })],
      ["10:01:00", brief(2)]
    )
  );

  assert.equal(interrupted[0]?.span, "pending");
  assert.equal(interrupted[0]?.record?.seq, 1);

  assert.equal(
    verificationCycles(
      timed(["10:00:00", claimed("proved", 1)], ["10:05:00", brief(1)])
    )[0]?.span,
    "pending"
  );
});

test("cycle fold reads pending, with no start, when the latest record opens the re-check of a reused cycle", () => {
  const [entry] = verificationCycles(
    timed(
      ["10:00:00", brief(1)],
      ["10:06:00", claimed("partial", 1, { open: ["1:V1"] })],
      ["10:30:00", verification("partial", 1, { open: ["1:V0"] })]
    )
  );

  assert.equal(entry?.span, "pending");
  assert.equal(entry?.start, undefined);
  assert.equal(entry?.record?.seq, 3);
  assert.equal(entry?.verifiers, 0);
  assert.equal(entry?.briefs, 1);
});

test("cycle fold reads pending for a next-cycle record that opens its re-check before any brief", () => {
  assert.deepEqual(
    spans(
      timed(
        ["10:00:00", brief(1)],
        ["10:06:00", claimed("proved", 1)],
        ["11:00:00", verification("partial", 2, { open: ["2:V0"] })]
      )
    ),
    [
      { cycle: 1, span: { ms: 360_000 }, briefs: 1, verifiers: 1 },
      { cycle: 2, span: "pending", briefs: 0, verifiers: 0 },
    ]
  );
});

test("cycle fold floors a negative span at zero and lists the cycles in ascending order", () => {
  const fold = timed(
    ["10:04:00", brief(3)],
    ["10:05:00", claimed("proved", 3)],
    ["10:09:00", brief(1)],
    ["10:06:00", claimed("proved", 1)]
  );

  assert.deepEqual(
    verificationCycles(fold).map(({ cycle, span }) => [cycle, span]),
    [
      [1, { ms: 0 }],
      [3, { ms: 60_000 }],
    ]
  );
});

test("cycle fold reads records of another tree like integration records", () => {
  assert.deepEqual(
    spans(
      timed(
        ["10:00:00", brief(1)],
        ["10:02:00", claimed("proved", 1, { target: "other" })]
      )
    ),
    [{ cycle: 1, span: { ms: 120_000 }, briefs: 1, verifiers: 1 }]
  );
});

test("cycle fold leaves the proof gate unchanged by brief records", () => {
  const proof = ledger(opened(), verification("proved", 1));

  const withBrief = ledger(
    opened(),
    brief(1),
    verification("proved", 1),
    brief(2)
  );

  assert.equal(currentRuntimeVerification(proof, 1)?.data["cycle"], 1);
  assert.equal(currentRuntimeVerification(withBrief, 1)?.data["cycle"], 1);

  const before = ledger(opened(), brief(1));
  const beforeMore = ledger(opened(), brief(1), brief(2));

  assert.equal(currentRuntimeVerification(before, 1), undefined);
  assert.equal(currentRuntimeVerification(beforeMore, 1), undefined);
});
