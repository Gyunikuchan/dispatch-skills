import assert from "node:assert/strict";
import { test } from "node:test";

import type { JsonObject } from "../../../skills/dispatch/scripts/lib/json.ts";
import {
  baseMoves,
  landedDelivery,
  openFollowUp,
  openingBases,
  openingFixes,
  pendingMove,
  reviewBase,
  steeringCommits,
  unlandedWrite,
  workHistory,
} from "../../../skills/dispatch/scripts/toolkit/integration-state.ts";
import { foldRows } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { owedSyncReview } from "../../../skills/dispatch/scripts/toolkit/lite-debt.ts";
import { rowsOf } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import type { Fold } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import {
  currentRuntimeVerification,
  lateFixes,
  openRechecks,
  verificationCycles,
} from "../../../skills/dispatch/scripts/toolkit/verification-state.ts";
import { defined } from "../../helpers/guards.ts";
import { ledgerRow } from "./helpers/ledger-row.ts";

// SECTION: in-memory ledger builders
type Row = [kind: string, data: JsonObject, key?: string];

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);

const ledger = (...rows: Row[]): Fold => ({
  records: rows.map(([kind, data, key], index) =>
    ledgerRow({
      seq: index + 1,
      key: key ?? `k${index + 1}`,
      at: "2026-11-29T00:00:00.000Z",
      kind,
      by: "orchestrator",
      data,
    })
  ),
  lastSeq: rows.length,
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

const D = "d".repeat(40);
const E = "e".repeat(40);

const recheck = (cycle: number, head: string, reason = "re-check"): Row => [
  "integrate",
  { phase: "verification-recheck", cycle, head, reason },
];

const proofAt = (cycle: number, head: string, extra: JsonObject = {}): Row =>
  verification("proved", cycle, { head, ...extra });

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

test("late fix fold ignores a fix that the first proof tested, also after a no-op record", () => {
  assert.deepEqual(
    lateFixes(ledger(opened(), fix(A), proofAt(1, A))).fixes,
    []
  );

  assert.deepEqual(
    lateFixes(ledger(opened(), verification("no-op", 1), fix(A), proofAt(2, A)))
      .fixes,
    []
  );
});

test("late fix fold reads a fix between the tested head and the first proof as late until a later record covers it or a ruling calls it unaffected", () => {
  const overlapped: Row[] = [opened(), fix(A), fix(B), proofAt(1, A)];

  assert.deepEqual(states(ledger(...overlapped)), [[B, "unaddressed"]]);

  assert.deepEqual(
    states(ledger(...overlapped, proofAt(2, B, { covers: [B] }))),
    [[B, "re-checked"]]
  );

  assert.deepEqual(
    states(ledger(...overlapped, ruling(`late-fix:${B}`, "unaffected"))),
    [[B, "unaffected"]]
  );
});

test("late fix fold starts the window at the opening when the first proof tested no commit that a record advanced to", () => {
  assert.deepEqual(states(ledger(opened(), fix(A), proofAt(1, C))), [
    [A, "unaddressed"],
  ]);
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
  const rechecked = verification("partial", 2, { covers: [A] });

  for (const order of [
    [ruled, rechecked],
    [rechecked, ruled],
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
      ruling(`late-fix:${C}`, "unaffected")
    )
  );

  assert.deepEqual(warnings.integration, [
    `covers ${B} in cycle 2 matches no late fix`,
    `covers ${C} in cycle 2 matches no late fix`,
    `late-fix subject late-fix:${B} matches no late fix`,
    `late-fix subject late-fix:${C} matches no late fix`,
  ]);
});

test("late fix fold reads a covers entry that names a fix before the window as matching no late fix", () => {
  assert.deepEqual(
    lateFixes(
      ledger(
        opened(),
        fix(A),
        proofAt(1, A),
        verification("partial", 2, { covers: [A] })
      )
    ).warnings.integration,
    [`covers ${A} in cycle 2 matches no late fix`]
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

const recheckRow = (fold: Fold) =>
  defined(rowsOf(fold, "integrate", "verification-recheck").at(-1));

const spans = (fold: Fold) =>
  verificationCycles(fold).map(({ cycle, span, briefs, verifiers }) => ({
    cycle,
    span,
    briefs,
    verifiers,
  }));

test("cycle fold keeps the first brief as the start across a relaunch and counts every brief of each record", () => {
  assert.deepEqual(
    spans(
      timed(
        ["10:00:00", brief(1)],
        ["10:05:00", brief(1, 3)],
        ["10:12:04", claimed("proved", 1)]
      )
    ),
    [{ cycle: 1, span: { ms: 724_000 }, briefs: 4, verifiers: 1 }]
  );
});

test("cycle fold gives the step 9 re-check cycle only the run after its launch boundary record", () => {
  assert.deepEqual(
    spans(
      timed(
        ["10:00:00", brief(1)],
        ["10:06:00", claimed("partial", 1, { open: ["1:V1"] })],
        ["11:00:00", recheck(2, A)],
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
    ["10:30:00", recheck(1, A)],
    ["10:31:00", brief(1)],
    ["10:35:00", claimed("proved", 1)]
  );

  const [entry] = verificationCycles(fold);

  assert.deepEqual(entry?.span, { ms: 240_000 });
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
    timed(["10:00:00", recheck(2, A)], ["10:01:00", brief(2)])
  );

  assert.equal(interrupted[0]?.span, "pending");
  assert.equal(interrupted[0]?.record, undefined);

  assert.equal(
    verificationCycles(
      timed(["10:00:00", claimed("proved", 1)], ["10:05:00", brief(1)])
    )[0]?.span,
    "pending"
  );
});

test("cycle fold reads pending, with no start, while an unclosed re-check follows the latest record of a reused cycle", () => {
  const [entry] = verificationCycles(
    timed(
      ["10:00:00", brief(1)],
      ["10:06:00", claimed("partial", 1, { open: ["1:V1"] })],
      ["10:30:00", recheck(1, A)]
    )
  );

  assert.equal(entry?.span, "pending");
  assert.equal(entry?.start, undefined);
  assert.equal(entry?.record?.seq, 2);
  assert.equal(entry?.briefs, 1);
});

test("cycle fold keeps the span of a record whose later re-check closed through rulings", () => {
  const fold = timed(
    ["10:00:00", opened()],
    ["10:01:00", brief(1)],
    ["10:06:00", claimed("proved", 1, { head: A })],
    ["10:10:00", fix(B)],
    ["10:20:00", recheck(1, B)],
    ["10:21:00", ruling(`late-fix:${B}`, "unaffected")]
  );

  assert.deepEqual(openRechecks(fold), []);
  assert.deepEqual(verificationCycles(fold)[0]?.span, { ms: 300_000 });
});

test("cycle fold lists no entry for a re-check of a cycle that has no brief or record", () => {
  assert.deepEqual(
    spans(
      timed(
        ["10:00:00", brief(1)],
        ["10:06:00", claimed("proved", 1)],
        ["11:00:00", recheck(2, A)]
      )
    ),
    [{ cycle: 1, span: { ms: 360_000 }, briefs: 1, verifiers: 1 }]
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

  assert.equal(currentRuntimeVerification(proof)?.data.cycle, 1);
  assert.equal(currentRuntimeVerification(withBrief)?.data.cycle, 1);

  const before = ledger(opened(), brief(1));
  const beforeMore = ledger(opened(), brief(1), brief(2));

  assert.equal(currentRuntimeVerification(before), undefined);
  assert.equal(currentRuntimeVerification(beforeMore), undefined);
});

// SECTION: re-check closure
const closed = (fold: Fold) => !openRechecks(fold).includes(recheckRow(fold));

test("re-check closes through a later integration verification at the expected head that covers every unaddressed fix", () => {
  assert.equal(
    closed(
      ledger(
        opened(),
        proofAt(1, A),
        fix(B),
        recheck(2, B),
        proofAt(2, B, { covers: [B] })
      )
    ),
    true
  );

  // a fresh verification at the head closes a re-check with no fix to cover
  assert.equal(
    closed(ledger(opened(), proofAt(1, A), recheck(2, A), proofAt(2, A))),
    true
  );

  // a fix made after the re-check joins the commits that the closing record covers
  const later = (covers: string[], head: string) =>
    ledger(
      opened(),
      proofAt(1, A),
      fix(B),
      recheck(2, B),
      fix(C),
      proofAt(2, head, { covers })
    );

  assert.equal(closed(later([B, C], C)), true);
  assert.equal(closed(later([B, C], B)), false);
  assert.equal(closed(later([C], C)), false);
});

test("re-check closing verification covers only the fixes still unaddressed before it", () => {
  const withClosing = (covers: string[]) =>
    ledger(
      opened(),
      proofAt(1, A),
      fix(B),
      recheck(2, B),
      ruling(`late-fix:${B}`, "unaffected"),
      fix(C),
      proofAt(2, C, { covers })
    );

  assert.equal(closed(withClosing([C])), true, "B is ruled unaffected");
  assert.equal(closed(withClosing([])), false, "C is not covered");
});

test("re-check stays open for a verification that misses a fix, the head, a pass or the integration target", () => {
  const withClosing = (row: Row) =>
    ledger(opened(), proofAt(1, A), fix(B), recheck(2, B), row);

  assert.equal(closed(withClosing(proofAt(2, B))), false, "covers nothing");
  assert.equal(closed(withClosing(proofAt(2, C, { covers: [B] }))), false);
  assert.equal(
    closed(
      withClosing(
        verification("partial", 2, { head: B, covers: [B], open: ["2:V1"] })
      )
    ),
    false
  );
  assert.equal(
    closed(withClosing(verification("no-op", 2, { head: B, covers: [B] }))),
    false
  );
  assert.equal(
    closed(withClosing(proofAt(2, B, { covers: [B], target: "other" }))),
    false
  );
});

test("re-check closes through unaffected rulings only for a non-empty set with no later commit", () => {
  const withRulings = (...rows: Row[]) =>
    ledger(opened(), proofAt(1, A), fix(B), fix(C), recheck(3, C), ...rows);

  assert.equal(
    closed(
      withRulings(
        ruling(`late-fix:${B}`, "unaffected"),
        ruling(`late-fix:${C}`, "unaffected")
      )
    ),
    true
  );

  assert.equal(
    closed(withRulings(ruling(`late-fix:${B}`, "unaffected"))),
    false
  );

  // a later commit moves the expected head past the checked tree
  assert.equal(
    closed(
      withRulings(
        ruling(`late-fix:${B}`, "unaffected"),
        ruling(`late-fix:${C}`, "unaffected"),
        fix(D)
      )
    ),
    false
  );
});

test("re-check never closes vacuously: no unaddressed fix, one ruled before it or one covered earlier", () => {
  assert.equal(closed(ledger(opened(), proofAt(1, A), recheck(2, A))), false);

  assert.equal(
    closed(
      ledger(
        opened(),
        proofAt(1, A),
        recheck(2, A),
        ruling(`late-fix:${B}`, "unaffected")
      )
    ),
    false
  );

  assert.equal(
    closed(
      ledger(
        opened(),
        proofAt(1, A),
        fix(B),
        ruling(`late-fix:${B}`, "unaffected"),
        recheck(2, B)
      )
    ),
    false
  );

  assert.equal(
    closed(
      ledger(
        opened(),
        proofAt(1, A),
        fix(B),
        proofAt(2, B, { covers: [B] }),
        recheck(3, B)
      )
    ),
    false
  );
});

test("re-check closes only at the latest head that a later record advanced, else at the re-check head", () => {
  // The closing record covers every commit, so only its head decides.
  const closesAt = (head: string, ...rows: Row[]) =>
    closed(
      ledger(
        opened(),
        proofAt(1, A),
        recheck(2, B),
        ...rows,
        proofAt(2, head, { covers: [B, C, D, E] })
      )
    );

  const cases: [Row[], string][] = [
    [[], B],
    [[fix(C)], C],
    [[["integrate", { phase: "done", task: "T1", commit: C }]], C],
    [
      [
        [
          "integrate",
          { phase: "synced", from: A, to: C, head: B, merge: D, resolved: [] },
        ],
      ],
      D,
    ],
    [[ruling(`late-fix:${C}`, "unaffected")], B],
  ];

  for (const [rows, head] of cases) {
    assert.equal(closesAt(head, ...rows), true, `closes at ${head}`);

    if (head !== B) {
      assert.equal(closesAt(B, ...rows), false, `stale head with ${head}`);
    }
  }

  // a record before the re-check does not move the head
  const early = (head: string) =>
    closed(
      ledger(
        opened(),
        proofAt(1, A),
        fix(C),
        recheck(3, B),
        proofAt(3, head, { covers: [C] })
      )
    );

  assert.equal(early(B), true);
  assert.equal(early(C), false);
});

test("a closed re-check stays closed when a later fix lands, and that fix reads as unaddressed", () => {
  const closedThen = (...rows: Row[]) =>
    ledger(
      opened(),
      proofAt(1, A),
      fix(B),
      recheck(2, B),
      proofAt(2, B, { covers: [B] }),
      ...rows
    );

  const rows = closedThen(fix(C));

  assert.equal(closed(rows), true);
  assert.deepEqual(states(rows), [
    [B, "re-checked"],
    [C, "unaddressed"],
  ]);

  // the closing record must still name the head expected at its own record
  assert.equal(
    closed(
      ledger(
        opened(),
        proofAt(1, A),
        fix(B),
        recheck(2, B),
        fix(C),
        proofAt(2, B, { covers: [B] }),
        fix(D)
      )
    ),
    false
  );
});

// SECTION: current proof and re-check
test("current proof is blocked while a re-check follows it and returns once a covering verification or rulings close it", () => {
  assert.equal(
    currentRuntimeVerification(ledger(opened(), proofAt(1, A)))?.data.cycle,
    1
  );

  assert.equal(
    currentRuntimeVerification(
      ledger(opened(), proofAt(1, A), fix(B), recheck(2, B))
    ),
    undefined
  );

  assert.equal(
    currentRuntimeVerification(
      ledger(
        opened(),
        proofAt(1, A),
        fix(B),
        recheck(2, B),
        verification("no-op", 2, { head: B })
      )
    ),
    undefined
  );

  assert.equal(
    currentRuntimeVerification(
      ledger(
        opened(),
        proofAt(1, A),
        fix(B),
        recheck(2, B),
        proofAt(2, B, { covers: [B] })
      )
    )?.data.cycle,
    2
  );

  assert.equal(
    currentRuntimeVerification(
      ledger(
        opened(),
        proofAt(1, A),
        fix(B),
        recheck(2, B),
        ruling(`late-fix:${B}`, "unaffected")
      )
    )?.data.cycle,
    1
  );
});

test("current proof ignores a re-check before the latest proof and one before the opening", () => {
  assert.equal(
    currentRuntimeVerification(ledger(opened(), recheck(1, A), proofAt(1, A)))
      ?.data.cycle,
    1
  );

  assert.equal(
    currentRuntimeVerification(ledger(recheck(1, A), opened(), proofAt(1, A)))
      ?.data.cycle,
    1
  );
});

const withRuling = (subject: string) =>
  ledger(
    opened(),
    proofAt(1, A),
    verification("proved", 2, { head: A, target: "other" }),
    ruling(subject, "accepted")
  );

test("current proof reads a ruling on another tree through the verification subject grammar", () => {
  assert.equal(
    currentRuntimeVerification(withRuling("verification:2:V1"))?.data.cycle,
    1
  );
  assert.equal(
    currentRuntimeVerification(withRuling("verification:1:V1")),
    undefined
  );
  assert.equal(
    currentRuntimeVerification(withRuling("verification:2:V0")),
    undefined
  );
});

test("late fix fold reads no re-check as a fix or a proof window", () => {
  assert.deepEqual(
    states(ledger(opened(), proofAt(1, A), recheck(2, B), fix(C))),
    [[C, "unaddressed"]]
  );

  assert.deepEqual(
    states(ledger(opened(), recheck(1, A), fix(B), proofAt(1, B))),
    []
  );
});

// SECTION: sync lite debt
const synced = (merge: string, resolved: string[] = []): Row => [
  "integrate",
  { phase: "synced", merge, resolved },
];

const syncNote = (merge: string, ...commits: string[]): Row => [
  "note",
  { text: `kind sync; commits=${commits.join(",")}` },
  `sync-review:${merge}:1`,
];

test("a later full round at or after a sync clears both the hand-resolved merge and its repairs", () => {
  const rows = [opened(), synced(C, ["src/a.ts"]), fix(D)];
  const none = new Set<string>();
  const fold = ledger(...rows);
  const syncSeq = rows.findIndex((row) => row[1]["phase"] === "synced") + 1;

  assert.deepEqual(owedSyncReview(fold, none, 0), {
    merge: C,
    paths: ["src/a.ts"],
    repairs: [D],
  });
  assert.deepEqual(owedSyncReview(fold, none, syncSeq - 1), {
    merge: C,
    paths: ["src/a.ts"],
    repairs: [D],
  });
  assert.deepEqual(owedSyncReview(fold, none, syncSeq), {
    merge: C,
    paths: [],
    repairs: [D],
  });
  assert.equal(owedSyncReview(fold, none, rows.length), undefined);
  assert.equal(
    owedSyncReview(ledger(...rows, syncNote(C, C)), none, rows.length),
    undefined
  );
});

test("a later sync never clears an earlier one, and each repair belongs to the latest sync before it", () => {
  const fold = ledger(
    opened(),
    synced(A),
    fix(D),
    synced(B),
    fix(E),
    syncNote(B, B, E)
  );

  assert.deepEqual(owedSyncReview(fold, new Set(), 0), {
    merge: A,
    paths: [],
    repairs: [D],
  });
});

// SECTION: follow-ups

const oid = (digit: string) => digit.repeat(40);

// The first delivery (S1 on BASE lands as L1), then two follow-ups.
const [BASE, S1, L1] = [oid("0"), oid("1"), oid("2")];
const [H1, M1, S2, L2] = [oid("3"), oid("4"), oid("5"), oid("6")];
const [H2, M2] = [oid("7"), oid("8")];
const [NAMED, SQUASH] = [oid("9"), oid("b")];
const REF = "refs/dispatch/test/1";
const DEST = { path: "/repo", branch: "main" };

const integrate = (phase: string, data: JsonObject = {}): Row => [
  "integrate",
  { phase, ...data },
];

const openedAt = integrate("opened", { base: BASE });

const landing = (from: string, source: string, commit: string): Row[] => [
  integrate("deliver-started", { dest: DEST, from, source }),
  integrate("delivered", { dest: DEST, from, source }),
  integrate("committed", { commit, source }),
];

const noopLanding = (from: string, source: string) =>
  integrate("delivered", { dest: DEST, from, source, noop: true });

const move = (action: string, end: JsonObject): Row =>
  integrate("move-started", { action, from: S1, to: M1, end });

const reopening = (
  [from, to, head, merge]: [string, string, string, string],
  ...named: string[]
): Row[] => {
  const end = {
    phase: "reopened",
    from,
    to,
    head,
    merge,
    included: named.map((commit) => ({ commit, reason: "asked for" })),
  };

  return [move("reopen", end), ["integrate", end]];
};

const dropped = { phase: "dropped", reason: "not wanted", head: S2, ref: REF };
const drop: Row[] = [move("drop", dropped), ["integrate", dropped]];

const squash = (...replaced: string[]) =>
  integrate("squashed", { commit: SQUASH, replaced, ref: REF });

/** The sync that takes in the commit `to`, which a hook changed in the delivery from `from`. */
const hooked = (from: string, to: string) =>
  integrate("synced", { from, to, head: S1, merge: S1, own: [to] });

const first = [openedAt, ...landing(BASE, S1, L1)];
const FIRST_UP: [string, string, string, string] = [BASE, H1, S1, M1];
const open = [...first, ...reopening(FIRST_UP), fix(S2)];
const landed = [...open, ...landing(H1, S2, L2)];

const FIRST_LANDING = { from: BASE, source: S1, commit: L1, followUp: 0 };

interface FollowUpView {
  pending: string | undefined;
  followUp: number | undefined;
  bases: string[];
  fixes: [commit: string, included: boolean][];
  base: string;
  landings: object[];
  perUpdate: string[][];
  commits: string[];
  followUpCommits: string[];
  own: string[];
  followUps: number;
  landed: string | undefined;
  unlanded: string | undefined;
}

const DELIVERED: FollowUpView = {
  pending: undefined,
  followUp: undefined,
  bases: [],
  fixes: [],
  base: BASE,
  landings: [FIRST_LANDING],
  perUpdate: [[L1]],
  commits: [L1],
  followUpCommits: [],
  own: [L1],
  followUps: 0,
  landed: L1,
  unlanded: undefined,
};

const LANDED: FollowUpView = {
  ...DELIVERED,
  bases: [H1],
  fixes: [[S2, false]],
  landings: [FIRST_LANDING, { from: H1, source: S2, commit: L2, followUp: 1 }],
  perUpdate: [[L1], [L2]],
  commits: [L1, L2],
  followUpCommits: [L2, S2],
  own: [L1, L2],
  followUps: 1,
  landed: L2,
};

const OPEN: FollowUpView = {
  ...DELIVERED,
  followUp: 1,
  bases: [H1],
  fixes: [[S2, false]],
  followUpCommits: [S2],
  perUpdate: [[L1], []],
  followUps: 1,
  landed: undefined,
};

const SQUASHED: FollowUpView = {
  ...LANDED,
  landings: [
    { ...FIRST_LANDING, commit: SQUASH },
    { from: H1, source: S2, commit: SQUASH, followUp: 1 },
  ],
  perUpdate: [[SQUASH], [SQUASH]],
  commits: [SQUASH],
  own: [L1, L2, SQUASH],
  landed: SQUASH,
};

const followUpView = (fold: Fold): FollowUpView => {
  const { ownCommits, ...history } = workHistory(fold);

  return {
    pending: pendingMove(fold)?.data.action,
    followUp: openFollowUp(fold)?.n,
    bases: baseMoves(fold).map(({ data }) => data.to),
    fixes: openingFixes(fold).map(({ commit, included }) => [commit, included]),
    ...history,
    own: [...ownCommits].toSorted(),
    landed: landedDelivery(fold)?.commit,
    unlanded: unlandedWrite(fold)?.data.source,
  };
};

const FOLLOW_UPS: [name: string, rows: Row[], expected: FollowUpView][] = [
  [
    "before the first delivery",
    [openedAt, fix(S1)],
    {
      ...DELIVERED,
      fixes: [[S1, false]],
      landings: [],
      perUpdate: [[]],
      commits: [],
      own: [],
      landed: undefined,
    },
  ],
  ["the first delivery", first, DELIVERED],
  ["an open follow-up", open, OPEN],
  [
    "an open follow-up with a started delivery",
    [...open, integrate("deliver-started", { from: H1, source: S2 })],
    { ...OPEN, unlanded: S2 },
  ],
  ["a landed follow-up", landed, LANDED],
  [
    "a first delivery whose commit a hook changed, before it lands",
    [openedAt, hooked(BASE, H1)],
    {
      ...DELIVERED,
      bases: [H1],
      landings: [],
      perUpdate: [[H1]],
      commits: [H1],
      own: [H1],
      landed: undefined,
    },
  ],
  [
    "a first delivery whose commit a hook changed, landed with nothing left to write",
    [
      openedAt,
      hooked(BASE, H1),
      integrate("delivered", { from: H1, source: S1, noop: true }),
    ],
    {
      ...DELIVERED,
      bases: [H1],
      landings: [{ from: H1, source: S1, followUp: 0 }],
      perUpdate: [[H1]],
      commits: [H1],
      own: [H1],
      landed: H1,
    },
  ],
  [
    "a first delivery whose commit a hook changed, landed with one more commit",
    [openedAt, hooked(BASE, H1), ...landing(H1, S1, L1)],
    {
      ...DELIVERED,
      bases: [H1],
      landings: [{ ...FIRST_LANDING, from: H1 }],
      perUpdate: [[H1, L1]],
      commits: [H1, L1],
      own: [H1, L1].toSorted(),
    },
  ],
  ["a dropped follow-up", [...open, ...drop], DELIVERED],
  [
    "a dropped follow-up, then an open one",
    [...open, ...drop, ...reopening(FIRST_UP), fix(S2)],
    { ...OPEN, followUp: 2 },
  ],
  [
    "a landed follow-up, then a dropped one",
    [...landed, ...reopening([H1, H2, S2, M2], NAMED), fix(D), ...drop],
    LANDED,
  ],
  ["a squash", [...landed, squash(L1, L2)], SQUASHED],
  [
    "a squash, then an open follow-up",
    [...landed, squash(L1, L2), ...reopening([H1, H2, S2, M2])],
    {
      ...SQUASHED,
      followUp: 2,
      bases: [H1, H2],
      perUpdate: [[SQUASH], [SQUASH], []],
      followUps: 2,
      landed: undefined,
    },
  ],
  [
    "a no-op landing of named commits only",
    [...first, ...reopening(FIRST_UP, NAMED), noopLanding(H1, M1)],
    {
      ...LANDED,
      fixes: [[NAMED, true]],
      followUpCommits: [NAMED],
      landings: [FIRST_LANDING, { from: H1, source: M1, followUp: 1 }],
      perUpdate: [[L1], [NAMED]],
      commits: [L1, NAMED],
      own: [L1, NAMED],
      landed: H1,
    },
  ],
  [
    "a no-op landing of a named commit and a fix",
    [...first, ...reopening(FIRST_UP, NAMED), fix(S2), noopLanding(H1, S2)],
    {
      ...LANDED,
      fixes: [
        [NAMED, true],
        [S2, false],
      ],
      landings: [
        FIRST_LANDING,
        { from: H1, source: S2, commit: H1, followUp: 1 },
      ],
      perUpdate: [[L1], [NAMED, H1]],
      commits: [L1, NAMED, H1],
      followUpCommits: [NAMED, H1, S2],
      own: [L1, H1, NAMED],
      landed: H1,
    },
  ],
  [
    "a pending reopening",
    [...first, ...reopening(FIRST_UP).slice(0, 1)],
    { ...DELIVERED, pending: "reopen" },
  ],
  [
    "a pending drop",
    [...open, ...drop.slice(0, 1)],
    { ...OPEN, pending: "drop" },
  ],
  [
    "a cancelled drop that withdrew a delivery write",
    [
      ...open,
      integrate("deliver-started", { from: H1, source: S2 }),
      ...drop.slice(0, 1),
      integrate("withdrawn", { from: H1, source: S2 }),
      integrate("move-cancelled", { action: "drop" }),
    ],
    OPEN,
  ],
  [
    "a cancelled reopening, then a completed one",
    [
      ...first,
      ...reopening(FIRST_UP).slice(0, 1),
      integrate("move-cancelled", { action: "reopen" }),
      ...reopening(FIRST_UP),
      fix(S2),
    ],
    OPEN,
  ],
];

for (const [name, rows, expected] of FOLLOW_UPS) {
  test(`follow-up helpers read ${name}`, () => {
    assert.deepEqual(followUpView(foldRows(ledger(...rows).records)), expected);
  });
}

test("a reopening keeps the proof and a re-check that rulings closed before it", () => {
  const settled = [
    openedAt,
    proofAt(1, A),
    fix(S1),
    recheck(1, S1),
    ruling(`late-fix:${S1}`, "unaffected"),
    ...landing(BASE, S1, L1),
  ];

  const reopenedFold = ledger(...settled, ...reopening(FIRST_UP, NAMED));

  assert.equal(closed(reopenedFold), true);
  assert.equal(currentRuntimeVerification(reopenedFold)?.data.cycle, 1);
  assert.deepEqual(states(reopenedFold), [
    [S1, "unaffected"],
    [NAMED, "unaddressed"],
  ]);

  // A re-check of the follow-up closes only at the merge.
  const again = [...settled, ...reopening(FIRST_UP, NAMED), recheck(2, M1)];

  assert.equal(closed(ledger(...again)), false);
  assert.equal(
    closed(ledger(...again, proofAt(2, M1, { covers: [NAMED] }))),
    true
  );
});

test("the review starts before the included commits while their follow-up is open, and its base still applies afterwards", () => {
  const rows: Row[] = [
    ["integrate", { phase: "opened", base: A }],
    [
      "integrate",
      {
        phase: "reopened",
        from: A,
        to: B,
        included: [{ commit: C, reason: "by hand" }],
        reviewFrom: D,
      },
    ],
  ];

  assert.equal(reviewBase(ledger(...rows)), D);
  assert.equal(
    reviewBase(ledger(...rows, ["integrate", { phase: "synced", to: E }])),
    D
  );

  const landed = ledger(...rows, [
    "integrate",
    { phase: "delivered", noop: true, from: B, source: B },
  ]);

  assert.equal(reviewBase(landed), B);
  assert.ok(openingBases(landed).includes(D));
});

test("steering notes of dropped follow-ups still name their commits", () => {
  const note: Row = ["note", { text: "steered" }, `steering:${A}`];
  const other: Row = ["note", { text: "steered" }, `steering:${B}`];
  const fold = ledger(note, ["note", { text: "unrelated" }, "note:1"]);
  const [dropped] = ledger(other).records;

  assert.deepEqual(
    steeringCommits({ ...fold, dropped: [defined(dropped)] }),
    new Set([A, B])
  );
});
