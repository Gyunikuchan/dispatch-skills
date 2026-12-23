import assert from "node:assert/strict";
import { test } from "node:test";

import { findingUnits } from "../../../skills/dispatch/scripts/toolkit/domain/finding-units.ts";
import { stepBackMark } from "../../../skills/dispatch/scripts/toolkit/findings.ts";
import { defined } from "../../helpers/guards.ts";

test("finding units classify and measure sections across rounds", () => {
  const rounds = [
    {
      findings: [{ id: "a", locus: "§ T1 — Old", must: false }],
      text: "## Work\n### T1 — Old\na\n### T10 — Other\nb\n",
      startSeq: 1,
    },
    {
      findings: [{ id: "b", locus: "unresolved-locus: T1 – New", must: false }],
      text: "## Work\n### T1 — New\na longer\n### T10 — Other\nb\n",
      startSeq: 3,
    },
  ];

  const units = findingUnits({
    kind: "plan",
    round: 2,
    rounds,
    ruling: (id, seq) => (id === "a" && seq >= 2 ? "accepted" : undefined),
  });

  assert.equal(defined(units[0]).unit, "T1");
  assert.equal(defined(units[0]).hot, true);
  assert.equal(defined(units[0]).hotStreak, 1);
  assert.ok(defined(defined(units[0]).delta) > 0);
});

test("finding units group locus variants and code findings", () => {
  const text =
    "## Success Criteria\ncriteria\n## Work\n### T1 — First title\none\n### T10 – Shared title\ntwo\n### AD-4 — Shared title\nthree\n";

  const loci = [
    "REQ-3",
    "DEC-15",
    "Spec: Purpose",
    "SC2",
    "unresolved-locus: T10 — wrong",
    "§ First title",
    "Shared title",
    "(none)",
  ];

  const rounds = [
    {
      findings: loci.map((locus, i) => ({ id: String(i), locus, must: false })),
      text,
      startSeq: 1,
    },
  ];

  const units = findingUnits({
    kind: "plan",
    round: 1,
    rounds,
    ruling: () => {},
  });

  assert.deepEqual(
    units.map((u) => u.unit),
    [
      "spec:REQ-3",
      "spec:DEC-15",
      "spec:Purpose",
      "§ Success Criteria",
      "T10",
      "T1",
      "artifact",
    ]
  );
  assert.deepEqual(defined(units.find((u) => u.unit === "T10")).findings, [
    "4",
    "6",
  ]);
  assert.equal(defined(units[0]).bytes, undefined);
  assert.equal(
    defined(units.find((u) => u.unit === "T1")).bytes,
    Buffer.byteLength("### T1 — First title\none\n")
  );

  const code = findingUnits({
    kind: "code",
    round: 1,
    rounds: [
      {
        findings: [
          { id: "a", locus: String.raw`src\x.ts:L4`, must: false },
          { id: "b", locus: "unresolved-locus: x", must: false },
        ],
        startSeq: 0,
      },
    ],
    ruling: () => {},
  });

  assert.deepEqual(
    code.map((u) => u.unit),
    ["src/x.ts", "unresolved"]
  );
  assert.deepEqual(
    findingUnits({
      kind: "plan",
      round: 1,
      rounds: [{ findings: [], text, startSeq: 0 }],
      ruling: () => {},
    }),
    []
  );
});

const ruling = (id: string, seq: number) =>
  (id === "a" || id === "b") && seq >= 4 ? "accepted" : "rejected";

test("finding units preserve round start rulings and count growth without findings", () => {
  const rounds = [
    {
      findings: [
        { id: "a", locus: "T1", must: false },
        { id: "x", locus: "unknown", must: false },
      ],
      text: "### T1 — One\na\n",
      startSeq: 1,
    },
    {
      findings: [{ id: "b", locus: "T1", must: false }],
      text: "### T1 — One\naa\n",
      startSeq: 3,
    },
    {
      findings: [
        { id: "c", locus: "T1", must: false },
        { id: "y", locus: "unknown", must: false },
      ],
      text: "### T1 — One\naaa\n",
      startSeq: 5,
    },
  ];

  const units = findingUnits({
    kind: "plan",
    round: 3,
    rounds,
    ruling,
  });

  const second = findingUnits({
    kind: "plan",
    round: 2,
    rounds,
    ruling,
  });

  assert.deepEqual(
    [defined(second[0]).hot, defined(second[0]).hotStreak],
    [false, 0]
  );
  assert.deepEqual(
    [
      defined(units[0]).hot,
      defined(units[0]).hotStreak,
      defined(units[0]).growthStreak,
    ],
    [true, 1, 2]
  );
  assert.deepEqual(
    [defined(units[1]).hot, defined(units[1]).growthStreak],
    [false, 2]
  );
});

test("finding units resolve renamed IDs and new sections across inputs", () => {
  const rounds = [
    {
      findings: [{ id: "a", locus: "§ AD-4 — Old", must: false }],
      text: "## Design\n### AD-4 — Old\none\n",
      startSeq: 1,
    },
    { findings: [], text: "## Design\n### AD-4 — New\ntwo\n", startSeq: 3 },
    {
      findings: [
        { id: "b", locus: "unresolved-locus: A — AD-4 — New", must: false },
        { id: "c", locus: "T10", must: false },
        { id: "d", locus: "New title", must: false },
      ],
      text: "## Design\n### AD-4 — New\nthree\n### T1 — First\nx\n### T10 — New title\ny\n",
      startSeq: 5,
    },
  ];

  const units = findingUnits({
    kind: "design",
    round: 3,
    rounds,
    ruling: () => "accepted",
  });

  assert.deepEqual(
    units.map((u) => u.unit),
    ["AD-4", "T10"]
  );
  assert.deepEqual(defined(units.find((u) => u.unit === "AD-4")).findings, [
    "b",
  ]);
  assert.deepEqual(defined(units.find((u) => u.unit === "T10")).findings, [
    "c",
    "d",
  ]);
  assert.equal(defined(units[0]).hot, false);
  assert.equal(defined(units[1]).delta, defined(units[1]).bytes);
  assert.equal(defined(units[1]).growthStreak, 1);
});

const unitOf = (locus: string, heading: string) =>
  defined(
    findingUnits({
      kind: "plan",
      round: 1,
      rounds: [
        {
          findings: [{ id: "a", locus, must: false }],
          text: `## Work\n### ${heading} — Title\nbody\n`,
          startSeq: 1,
        },
      ],
      ruling: () => {},
    })[0]
  );

test("a unit matches its heading when one of them pads the ID with zeros", () => {
  const padded = unitOf("§ I1", "I01");

  assert.deepEqual(padded, unitOf("§ I01", "I01"));
  assert.ok(defined(padded.bytes) > 0);
});

test("finding units require the whole heading title", () => {
  const text = "## New\n### T10 — New title\n";

  const findings = [
    { id: "a", locus: "New title extra", must: false },
    { id: "b", locus: "new TITLE", must: false },
    { id: "c", locus: "New", must: false },
  ];

  const units = findingUnits({
    kind: "plan",
    round: 1,
    rounds: [{ findings, text, startSeq: 0 }],
    ruling: () => {},
  });

  assert.deepEqual(
    units.map((u) => [u.unit, u.findings]),
    [
      ["artifact", ["a"]],
      ["T10", ["b"]],
      ["§ New", ["c"]],
    ]
  );
});

test("finding units accept heading markers on exact loci", () => {
  const text = "## Key Interfaces & Data\n### Checks & Seams\n";

  const findings = [
    {
      id: "a",
      locus: "unresolved-locus: ## Key Interfaces & Data",
      must: false,
    },
    {
      id: "b",
      locus: "unresolved-locus: ### Checks & Seams",
      must: false,
    },
    { id: "c", locus: "§ ## Key Interfaces & Data", must: false },
    { id: "d", locus: "§ ### Checks & Seams", must: false },
    {
      id: "e",
      locus: "unresolved-locus: ## Key Interfaces & Data extra",
      must: false,
    },
  ];

  const units = findingUnits({
    kind: "plan",
    round: 1,
    rounds: [{ findings, text, startSeq: 0 }],
    ruling: () => {},
  });

  assert.deepEqual(
    units.map((u) => [u.unit, u.findings]),
    [
      ["§ Key Interfaces & Data", ["a", "c"]],
      ["§ Checks & Seams", ["b", "d"]],
      ["artifact", ["e"]],
    ]
  );
});

// SECTION: MUST recurrence

const recurrence = (input: {
  kind?: "plan" | "code";
  round?: number;
  prior: { locus: string; must: boolean }[];
  current: { locus: string; must: boolean }[];
  priorRuling?: string;
}) =>
  findingUnits({
    kind: input.kind ?? "plan",
    round: input.round ?? 2,
    rounds: [
      {
        findings: input.prior.map((f, i) => ({ id: `p${i}`, ...f })),
        text: "### T1 — One\na\n",
        startSeq: 1,
      },
      {
        findings: input.current.map((f, i) => ({ id: `c${i}`, ...f })),
        text: "### T1 — One\na\n",
        startSeq: 3,
      },
    ],
    ruling: (id, seq) =>
      id.startsWith("p") && seq === 3
        ? (input.priorRuling ?? "accepted")
        : undefined,
  }).map((u) => [u.unit, u.mustRecurrence]);

const mustAt = (locus: string) => [{ locus, must: true }];

test("a unit marks MUST recurrence when an accepted MUST draws a MUST again", () => {
  assert.deepEqual(recurrence({ prior: mustAt("T1"), current: mustAt("T1") }), [
    ["T1", true],
  ]);
  assert.deepEqual(
    recurrence({ prior: mustAt("unknown"), current: mustAt("unknown") }),
    [["artifact", true]]
  );
});

test("MUST recurrence needs an accepted MUST first and a MUST again", () => {
  const must = [{ locus: "T1", must: true }];
  const should = [{ locus: "T1", must: false }];

  assert.deepEqual(recurrence({ prior: should, current: must }), [
    ["T1", undefined],
  ]);
  assert.deepEqual(recurrence({ prior: must, current: should }), [
    ["T1", undefined],
  ]);
  assert.deepEqual(
    recurrence({ prior: must, current: must, priorRuling: "rejected" }),
    [["T1", undefined]]
  );
});

test("MUST recurrence ignores unresolved loci and round 1", () => {
  const unresolved = [{ locus: "unresolved-locus: T1", must: true }];
  const noLocus = [{ locus: "(none)", must: true }];
  const resolved = [{ locus: "T1", must: true }];

  assert.deepEqual(
    recurrence({ kind: "code", prior: noLocus, current: noLocus }),
    [["unresolved", undefined]]
  );
  assert.deepEqual(recurrence({ prior: unresolved, current: unresolved }), [
    ["T1", undefined],
  ]);
  assert.deepEqual(recurrence({ prior: resolved, current: unresolved }), [
    ["T1", undefined],
  ]);
  assert.deepEqual(recurrence({ prior: unresolved, current: resolved }), [
    ["T1", undefined],
  ]);
  assert.deepEqual(
    recurrence({ round: 1, prior: resolved, current: resolved }),
    [["T1", undefined]]
  );
});

// SECTION: Step-back marker

const unitsAt = (...streaks: readonly (readonly [string, number])[]) =>
  streaks.map(([unit, hotStreak]) => ({ unit, hotStreak }));

const marked = (
  round: number,
  units: ReturnType<typeof unitsAt>,
  fixInduced: number,
  total: number
) => stepBackMark({ round, units, cause: { counts: { fixInduced } }, total });

test("step-back marker: a unit needs a streak of two and fix-induced findings need two and a majority", () => {
  assert.equal(marked(2, unitsAt(["T1", 1]), 0, 1), undefined);
  assert.deepEqual(marked(3, unitsAt(["T1", 2], ["T2", 1]), 0, 2), {
    units: ["T1"],
  });
  assert.deepEqual(marked(3, unitsAt(["T1", 3], ["T2", 2]), 0, 2), {
    units: ["T1", "T2"],
  });
  assert.equal(marked(2, [], 1, 1), undefined);
  assert.equal(marked(2, [], 2, 4), undefined);
  assert.deepEqual(marked(2, [], 2, 3), { units: [], fixInduced: [2, 3] });
  assert.deepEqual(marked(3, unitsAt(["T1", 2]), 5, 8), {
    units: ["T1"],
    fixInduced: [5, 8],
  });
});

test("step-back marker: MUST recurrence marks a unit once, in unit order, from round 2", () => {
  const units = [
    { unit: "T1", hotStreak: 0, mustRecurrence: true },
    { unit: "T2", hotStreak: 2 },
    { unit: "T3", hotStreak: 3, mustRecurrence: true },
    { unit: "T4", hotStreak: 1 },
  ];

  assert.deepEqual(marked(2, units, 0, 4), { units: ["T1", "T2", "T3"] });
  assert.equal(marked(1, units, 0, 4), undefined);
});

test("step-back marker: round 1 and a round without cause carry none", () => {
  assert.equal(marked(1, unitsAt(["T1", 2]), 3, 3), undefined);
  assert.equal(
    stepBackMark({ round: 2, units: [], cause: undefined, total: 3 }),
    undefined
  );
  assert.deepEqual(
    stepBackMark({
      round: 2,
      units: unitsAt(["T1", 2]),
      cause: undefined,
      total: 3,
    }),
    { units: ["T1"] }
  );
});

// Compact per-round signals of a plan review over four rounds.
test("step-back marker: the recorded plan review is marked from round 2", () => {
  const rounds = [
    { round: 1, units: [], fixInduced: 0, total: 21, expected: undefined },
    {
      round: 2,
      units: unitsAt(
        ["T3", 1],
        ["§ Verification Plan", 0],
        ["§ Key Interfaces & Data", 1],
        ["T4", 1]
      ),
      fixInduced: 5,
      total: 8,
      expected: { units: [], fixInduced: [5, 8] },
    },
    {
      round: 3,
      units: unitsAt(
        ["§ Key Interfaces & Data", 2],
        ["T3", 2],
        ["T4", 2],
        ["artifact", 0]
      ),
      fixInduced: 9,
      total: 10,
      expected: {
        units: ["§ Key Interfaces & Data", "T3", "T4"],
        fixInduced: [9, 10],
      },
    },
    {
      round: 4,
      units: unitsAt(
        ["§ Key Interfaces & Data", 3],
        ["T3", 3],
        ["T5", 0],
        ["§ Success Criteria", 0]
      ),
      fixInduced: 3,
      total: 9,
      expected: { units: ["§ Key Interfaces & Data", "T3"] },
    },
  ];

  for (const { round, units, fixInduced, total, expected } of rounds) {
    assert.deepEqual(
      marked(round, units, fixInduced, total),
      expected,
      `round ${round}`
    );
  }
});

// A code-integration review that converges without churn stays unmarked.
test("step-back marker: a converging code review is never marked", () => {
  const rounds = [
    { round: 1, units: unitsAt(["unresolved", 0]), fixInduced: 0, total: 3 },
    {
      round: 2,
      units: unitsAt(["skills/dispatch/scripts/toolkit/diagnostics.ts", 0]),
      fixInduced: 0,
      total: 1,
    },
    { round: 3, units: [], fixInduced: 0, total: 0 },
  ];

  for (const { round, units, fixInduced, total } of rounds) {
    assert.equal(marked(round, units, fixInduced, total), undefined);
  }
});

const codeRounds = (second: { locus: string; symbol?: string }) => [
  {
    findings: [
      { id: "a", locus: "src/x.ts:L10", symbol: "Cache.get", must: true },
    ],
    startSeq: 1,
  },
  {
    findings: [{ id: "b", must: true, ...second }],
    startSeq: 3,
  },
];

const codeUnits = (second: { locus: string; symbol?: string }) =>
  findingUnits({
    kind: "code",
    round: 2,
    rounds: codeRounds(second),
    ruling: (id, seq) => (id === "a" && seq >= 3 ? "accepted" : undefined),
  });

test("code findings key on file and enclosing symbol, so unrelated findings in one file never recur", () => {
  const same = codeUnits({ locus: "src/x.ts:L90", symbol: "Cache.get" });

  assert.deepEqual(
    same.map(({ unit, mustRecurrence }) => [unit, mustRecurrence]),
    [["src/x.ts::Cache.get", true]]
  );

  const unrelated = codeUnits({ locus: "src/x.ts:L90", symbol: "Cache.put" });

  assert.deepEqual(
    unrelated.map(({ unit, mustRecurrence }) => [unit, mustRecurrence]),
    [["src/x.ts::Cache.put", undefined]]
  );
});

test("code findings without a symbol keep the whole-file key", () => {
  const units = codeUnits({ locus: String.raw`src\x.ts:L90` });

  assert.deepEqual(
    units.map((unit) => unit.unit),
    ["src/x.ts"]
  );
});

test("a code finding without a line number is unresolved and never recurs", () => {
  for (const locus of ["src/x.ts", "(none)", "", "  "]) {
    const units = codeUnits({ locus, symbol: "Cache.get" });

    assert.deepEqual(
      units.map(({ unit, mustRecurrence }) => [unit, mustRecurrence]),
      [["unresolved", undefined]],
      locus
    );
  }
});
