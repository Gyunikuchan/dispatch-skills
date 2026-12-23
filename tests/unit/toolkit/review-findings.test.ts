import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { parseJson } from "../../../skills/dispatch/scripts/lib/json.ts";
import {
  createSessionDb,
  insertLedgerRows,
  writeDb,
} from "../../../skills/dispatch/scripts/lib/session-db.ts";
import type { Manifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { artifactHash } from "../../../skills/dispatch/scripts/toolkit/artifacts.ts";
import type { Finding } from "../../../skills/dispatch/scripts/toolkit/domain/types.ts";
import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import {
  renderFindingsFile,
  renderFindingsSection,
  reviewRows,
  refreshFindingsSection,
  rulingReview,
  rulingsTemplate,
} from "../../../skills/dispatch/scripts/toolkit/review-findings.ts";
import { appendOne } from "../../helpers/append-one.ts";
import { defined, narrow } from "../../helpers/guards.ts";
import type { JsonObject } from "../../helpers/guards.ts";
import { memoryFs } from "../../helpers/memory-fs.ts";
import { useMemorySessionDb } from "../../helpers/session-db.ts";
import { seedRows } from "./helpers/ledger-row.ts";

const fixture = () => {
  const root = path.join(os.tmpdir(), `review-findings-${randomUUID()}`);
  const restoreFs = memoryFs(root);
  const restoreDb = useMemorySessionDb(root);

  const session = path.join(
    root,
    ".scratch",
    "dispatch-skills",
    "20261028T0000Z-review-findings"
  );

  const docs = path.join(root, "docs");
  fs.mkdirSync(session, { recursive: true });
  fs.mkdirSync(docs, { recursive: true });

  const manifest: Manifest = {
    schemaVersion: 1,
    folderName: "20261028T0000Z-review-findings",
    sessionId: "findings",
    safeSessionId: "findings",
    repositoryRoot: root,
    sessionTitle: "Review findings",
    createdAt: "2026-10-28T00:00:00.000Z",
  };

  createSessionDb(session, { manifest: { ...manifest } });

  return {
    root,
    session,
    docs,
    manifest,
    cleanup: () => {
      restoreDb();
      restoreFs();
    },
  };
};

const addRound = (
  session: string,
  review: string,
  round: number,
  findings: readonly object[],
  roster: readonly object[] = [],
  generation = 1
) => {
  const directory = path.join(
    session,
    ".state",
    "reviews",
    review,
    `round-${round}`
  );

  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    path.join(directory, "round.json"),
    JSON.stringify({ round, generation, mode: "full", cap: 2, roster })
  );
  fs.writeFileSync(
    path.join(directory, "findings.json"),
    JSON.stringify({ review, round, findings })
  );
};

const addSlotOutcome = (
  session: string,
  review: string,
  round: number,
  generation: number,
  physicalSlot: string,
  outcome: JsonObject
) => {
  const directory = path.join(
    session,
    ".state",
    "reviews",
    review,
    `round-${round}`,
    `gen-${generation}`,
    "slots"
  );

  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    path.join(directory, `${physicalSlot}.json`),
    `${JSON.stringify(outcome)}\n`
  );
};

const render = (
  f: ReturnType<typeof fixture>,
  result: ReturnType<typeof reviewRows>,
  extra: { budget?: string; coverage?: readonly string[] } = {}
) =>
  renderFindingsSection(
    result.rows,
    result.rounds.map((round) => ({
      ...round,
      path: path.resolve(f.session, round.path),
    })),
    path.join(f.session, "docs"),
    extra.budget,
    extra.coverage
  );

/** Stores ledger rows as written, so a row may name artifacts that do not exist or hold data `validateRecord` refuses. */
const storeRows = (f: ReturnType<typeof fixture>, rows: readonly object[]) => {
  writeDb(f.session, (tx) => {
    insertLedgerRows(tx, seedRows(rows));
  });
};

const bind = (f: ReturnType<typeof fixture>) => {
  const plan = path.join(f.docs, "work.plan.md");
  const design = path.join(f.docs, "strategy.design.md");

  storeRows(f, [
    {
      kind: "bind",
      by: "orchestrator",
      key: "bind",
      seq: 1,
      at: "2026-10-28T00:00:00.000Z",
      data: {
        spec: "mission.spec.md",
        plan: path.relative(f.root, plan),
        design: path.relative(f.root, design),
      },
    },
  ]);
};

test("completed CLEAN rounds render a summary line per round with per-round relative links and no fold for 0 findings", () => {
  const f = fixture();

  try {
    const review = "plan-work.plan";
    addRound(f.session, review, 1, [{ id: "R1-F001", severity: "SHOULD" }]);
    addRound(f.session, review, 2, []);
    const result = reviewRows(f.session, foldLedger(f.session), [], [review]);
    const rendered = render(f, result);

    assert.equal(result.rounds.length, 2);
    assert.equal(
      rendered,
      [
        "1 finding across 2 rounds (1 open)",
        "",
        "- **Round 1**: 1 finding (1 SHOULD · 1 open) — [full findings](../.state/reviews/plan-work.plan/round-1/findings.json)",
        "  <details open>",
        "  <summary>Round 1 details (1)</summary>",
        "",
        "  | ID | Severity | Source | Status | Ruling |",
        "  | --- | --- | --- | --- | --- |",
        "  | R1-F001 | SHOULD | — | Open |  |",
        "",
        "  </details>",
        "- **Round 2**: 0 findings — [full findings](../.state/reviews/plan-work.plan/round-2/findings.json)",
      ].join("\n")
    );
  } finally {
    f.cleanup();
  }
});

test("settled rounds fold closed, open rounds fold open, and the review name shows only across several reviews", () => {
  const f = fixture();

  try {
    bind(f);
    addRound(f.session, "plan-work.plan", 1, [
      { id: "R1-F001", severity: "MUST" },
      { id: "R1-F002", severity: "SHOULD" },
      { id: "R1-F003", severity: "CONSIDER" },
    ]);
    addRound(f.session, "plan-work.plan", 2, [
      { id: "R2-F001", severity: "SHOULD" },
    ]);
    addRound(f.session, "design-strategy.design", 1, [
      { id: "R1-F001", severity: "MUST" },
    ]);
    storeRows(f, [
      ...["R1-F001", "R1-F003"].map((id, index) => ({
        kind: "ruling",
        by: "orchestrator",
        key: `ruling-${id}`,
        seq: index + 2,
        at: "2026-10-28T00:00:00.000Z",
        data: {
          subject: `review:plan-work.plan:${id}`,
          ruling: "accepted",
          fix: "proposed",
          rationale: "Verified",
        },
      })),
      {
        kind: "ruling",
        by: "orchestrator",
        key: "ruling-R1-F002",
        seq: 4,
        at: "2026-10-28T00:00:00.000Z",
        data: {
          subject: "review:plan-work.plan:R1-F002",
          ruling: "rejected",
          rationale: "Code prevents it",
        },
      },
    ]);

    const fold = foldLedger(f.session);
    const plan = reviewRows(f.session, fold, [], ["plan-work.plan"]);
    const both = reviewRows(f.session, fold, [], undefined);
    const single = render(f, plan);
    const multi = render(f, both);

    assert.match(
      single,
      /- \*\*Round 1\*\*: 3 findings \(1 MUST, 1 SHOULD, 1 CONSIDER · 2 accepted, 1 rejected\) — \[full findings\]/u
    );
    assert.match(
      single,
      /\n {2}<details>\n {2}<summary>Round 1 details \(3\)/u
    );
    assert.match(
      single,
      /\n {2}<details open>\n {2}<summary>Round 2 details \(1\)/u
    );
    assert.doesNotMatch(single, /Round \d\*\* \(`/u);
    assert.doesNotMatch(single, /\| Review \| ID \| Round/u);
    assert.match(
      multi,
      /- \*\*Round 1\*\* \(`design-strategy\.design`\): 1 finding/u
    );
    assert.match(multi, /- \*\*Round 1\*\* \(`plan-work\.plan`\): 3 findings/u);
    assert.match(multi, /^5 findings across 3 rounds \(2 open\)/u);
  } finally {
    f.cleanup();
  }
});

test("budget and coverage lines join the top summary", () => {
  const f = fixture();

  try {
    const review = "plan-work.plan";
    addRound(f.session, review, 1, []);
    const result = reviewRows(f.session, foldLedger(f.session), [], [review]);

    const rendered = render(f, result, {
      budget: "Budget (plan-work.plan): next round 2 allowed",
      coverage: ["- Coverage state unreadable"],
    });

    assert.equal(
      rendered.split("\n").slice(0, 3).join("\n"),
      "0 findings across 1 round (0 open) · Budget (plan-work.plan): next round 2 allowed\n\n- Coverage state unreadable"
    );
  } finally {
    f.cleanup();
  }
});

test("no rounds render the empty-state line", () => {
  assert.equal(
    renderFindingsSection([], [], "docs"),
    "*No reviews conducted yet.*"
  );
});

test("findings sources use current responder metadata and explicit unknowns", () => {
  const f = fixture();

  try {
    const review = "plan-work.plan";

    const sources = [
      "reviewer[0]",
      "reserve-target[0]",
      "native[0]",
      "historical[0]",
      "null[0]",
    ];

    addRound(
      f.session,
      review,
      1,
      [{ id: "R1-F001", severity: "MUST", sources }],
      [
        {
          slot: "reviewer[0]",
          platform: "claude",
          model: ["configured-first", "configured-fallback"],
          effort: "low",
        },
        {
          slot: "reserve-target[0]",
          platform: "claude",
          model: ["target-configured"],
          effort: "low",
        },
        {
          slot: "reserve[0]",
          platform: "codex",
          model: ["reserve-configured"],
          effort: "xhigh",
          reserve: true,
        },
        {
          slot: "native[0]",
          platform: "codex",
          model: ["native-configured"],
          effort: "low",
          native: true,
        },
        {
          slot: "historical[0]",
          platform: "claude",
          model: ["legacy-first", "legacy-fallback"],
          effort: "medium",
        },
        {
          slot: "null[0]",
          platform: "opencode",
          model: ["opencode-configured"],
          effort: "medium",
        },
      ],
      2
    );
    addSlotOutcome(f.session, review, 1, 1, "reviewer[0]", {
      slot: "reviewer[0]",
      state: "done",
      text: "stale",
      responder: {
        slot: "reviewer[0]",
        platform: "claude",
        model: "stale-generation-model",
        native: false,
      },
    });
    addSlotOutcome(f.session, review, 1, 2, "reviewer[0]", {
      slot: "reviewer[0]",
      state: "done",
      text: "fallback response",
      responder: {
        slot: "reviewer[0]",
        platform: "claude",
        model: "actual-fallback",
        native: false,
      },
    });
    addSlotOutcome(f.session, review, 1, 2, "reserve[0]", {
      slot: "reserve-target[0]",
      state: "done",
      text: "reserve response",
      responder: {
        slot: "reserve[0]",
        platform: "codex",
        model: "reserve-actual",
        native: false,
      },
    });
    addSlotOutcome(f.session, review, 1, 2, "native[0]", {
      slot: "native[0]",
      state: "done",
      text: "native response",
      responder: {
        slot: "native[0]",
        platform: "codex",
        model: "native-model",
        native: true,
        effort: "high",
      },
    });
    addSlotOutcome(f.session, review, 1, 2, "historical[0]", {
      slot: "historical[0]",
      state: "done",
      text: "historical response",
    });
    addSlotOutcome(f.session, review, 1, 2, "null[0]", {
      slot: "null[0]",
      state: "done",
      text: "null-model response",
      responder: {
        slot: "null[0]",
        platform: "opencode",
        model: null,
        native: false,
      },
    });
    const result = reviewRows(f.session, foldLedger(f.session), [], [review]);

    const expected = [
      "actual-fallback/low",
      "reserve-actual/xhigh",
      "native-model/high",
      "unknown (claude/historical[0])",
      "unknown (opencode/null[0])/medium",
    ];

    assert.deepEqual(defined(result.rows[0]).sources, expected);
    const rendered = render(f, result);
    assert.ok(rendered.includes(`| MUST | ${expected.join(", ")} | Open |`));
  } finally {
    f.cleanup();
  }
});

test("plan and design refresh only the findings section and preserve governed hashes", () => {
  const f = fixture();

  try {
    bind(f);
    const plan = path.join(f.docs, "work.plan.md");
    const design = path.join(f.docs, "strategy.design.md");

    const before = new Map([
      [
        plan,
        "# Work\r\n\r\n## Review Findings & Resolutions\r\nDriver notes\r\n\r\n## Next\r\nKeep this plan.\r\n",
      ],
      [
        design,
        "# Strategy\r\n\r\n## Review Findings & Resolutions\r\nOld findings\r\n\r\n## Next\r\nKeep this design.\r\n",
      ],
    ]);

    for (const [file, source] of before) {
      fs.writeFileSync(file, source);
    }

    addRound(
      f.session,
      "plan-work.plan",
      1,
      [{ id: "R1-F001", severity: "SHOULD", sources: ["plan-reviewer[0]"] }],
      [
        {
          slot: "plan-reviewer[0]",
          platform: "claude",
          model: ["configured-plan-reviewer"],
          effort: "medium",
        },
      ]
    );
    addRound(f.session, "design-strategy.design", 1, [
      { id: "R1-F001", severity: "MUST" },
    ]);
    addSlotOutcome(f.session, "plan-work.plan", 1, 1, "plan-reviewer[0]", {
      slot: "plan-reviewer[0]",
      state: "done",
      text: "plan finding",
      responder: {
        slot: "plan-reviewer[0]",
        platform: "claude",
        model: "actual-plan-reviewer",
        native: false,
      },
    });

    for (const [kind, file, review] of [
      ["plan", plan, "plan-work.plan"],
      ["design", design, "design-strategy.design"],
    ] as const) {
      const original = defined(before.get(file));
      const hash = artifactHash(kind, original);
      const suffix = original.slice(original.indexOf("## Next"));
      const first = refreshFindingsSection(f.session, f.manifest, review);
      assert.deepEqual(first, { findingsSection: "updated" });
      const updated = fs.readFileSync(file, "utf-8");
      assert.equal(
        updated.slice(0, updated.indexOf("## Review Findings & Resolutions")),
        original.slice(0, original.indexOf("## Review Findings & Resolutions"))
      );
      assert.ok(updated.endsWith(suffix));
      assert.equal(artifactHash(kind, updated), hash);
      assert.match(updated, /Round 1/u);

      if (kind === "plan") {
        assert.match(
          updated,
          /\| SHOULD \| actual-plan-reviewer\/medium \| Open \|/u
        );
      }

      assert.deepEqual(refreshFindingsSection(f.session, f.manifest, review), {
        findingsSection: "unchanged",
      });
    }
  } finally {
    f.cleanup();
  }
});

test("refresh appends a missing findings section and skips unmatched reviews", () => {
  const f = fixture();

  try {
    bind(f);
    const plan = path.join(f.docs, "work.plan.md");
    fs.writeFileSync(plan, "# Work\n\n## Next\nKeep this plan.\n");
    addRound(f.session, "plan-work.plan", 1, [
      { id: "R1-F001", severity: "SHOULD" },
    ]);

    const unmatched = refreshFindingsSection(
      f.session,
      f.manifest,
      "plan-other.plan"
    );

    assert.deepEqual(unmatched, {
      findingsSection: "skipped",
      findingsSectionReason:
        "No bound plan or design matches review plan-other.plan.",
    });
    assert.equal(
      fs.readFileSync(plan, "utf-8"),
      "# Work\n\n## Next\nKeep this plan.\n"
    );

    const appended = refreshFindingsSection(
      f.session,
      f.manifest,
      "plan-work.plan"
    );

    assert.deepEqual(appended, { findingsSection: "updated" });
    const source = fs.readFileSync(plan, "utf-8");
    assert.match(source, /## Review Findings & Resolutions/u);
    assert.match(source, /\*\*Round 1\*\*: 1 finding/u);
    assert.match(source, /## Next\nKeep this plan\./u);
  } finally {
    f.cleanup();
  }
});

test("rulingReview accepts only plan and design review finding subjects", () => {
  assert.equal(rulingReview("review:plan-work.plan:R1-F001"), "plan-work.plan");
  assert.equal(
    rulingReview("review:design-strategy.design:R12-F009"),
    "design-strategy.design"
  );
  assert.equal(rulingReview("review:code-src-file:R1-F001"), null);
  assert.equal(rulingReview("review:plan-work.plan:not-a-finding"), null);
});

// SECTION: Corrected severity in rendered rows

const ledgerWith = (
  f: ReturnType<typeof fixture>,
  rulings: readonly object[]
) => {
  const rows = rulings.map((data, index) => ({
    kind: "ruling",
    by: "orchestrator",
    key: `r${index}`,
    seq: index + 1,
    at: "2026-10-28T00:00:00.000Z",
    data: { subject: "review:plan-work.plan:R1-F001", ...data },
  }));

  storeRows(f, rows);
};

const DEGRADES = {
  ruling: "accepted",
  impact: "degrades",
  trigger: "realistic",
  fix: "proposed",
  rationale: "impact: the Verify gate surfaces this gap",
};

const BLOCKS = {
  ruling: "accepted",
  impact: "blocks",
  trigger: "realistic",
  fix: "proposed",
  rationale: "impact: the promised outcome fails",
};

test("corrected severity: rows reflect latest corrected severity rules across accepted, deferred, and rejected rulings", () => {
  const cases: [
    string,
    string,
    readonly object[],
    string,
    string | undefined,
  ][] = [
    ["MUST", "blocks", [DEGRADES], "SHOULD", "MUST"],
    [
      "MUST",
      "blocks",
      [DEGRADES, { ruling: "deferred", rationale: "Later" }],
      "MUST",
      undefined,
    ],
    [
      "MUST",
      "blocks",
      [
        DEGRADES,
        { ruling: "accepted", fix: "proposed", rationale: "Applied the fix" },
      ],
      "SHOULD",
      "MUST",
    ],
    ["SHOULD", "degrades", [BLOCKS], "MUST", undefined],
    ["SHOULD", "degrades", [BLOCKS, DEGRADES], "SHOULD", undefined],
    ["MUST", "blocks", [], "MUST", undefined],
    [
      "MUST",
      "blocks",
      [DEGRADES, { ruling: "rejected", rationale: "The code prevents it" }],
      "MUST",
      undefined,
    ],
    [
      "SHOULD",
      "degrades",
      [BLOCKS, { ruling: "rejected", rationale: "The code prevents it" }],
      "MUST",
      undefined,
    ],
    [
      "SHOULD",
      "degrades",
      [DEGRADES, { ruling: "rejected", rationale: "The code prevents it" }],
      "SHOULD",
      undefined,
    ],
  ];

  for (const [stored, impact, rulings, severity, downgradedFrom] of cases) {
    const f = fixture();

    try {
      addRound(f.session, "plan-work.plan", 1, [
        { id: "R1-F001", severity: stored, impact, trigger: "realistic" },
      ]);
      ledgerWith(f, rulings);

      const [row] = reviewRows(
        f.session,
        foldLedger(f.session),
        [],
        ["plan-work.plan"]
      ).rows;

      assert.equal(defined(row).severity, severity, JSON.stringify(rulings));
      assert.equal(
        defined(row).downgradedFrom,
        downgradedFrom,
        JSON.stringify(rulings)
      );
    } finally {
      f.cleanup();
    }
  }
});

test("corrected severity: single-dimension impact or trigger rulings fold against the stored other dimension", () => {
  const cases: [
    string,
    string,
    string,
    readonly object[],
    string,
    string | undefined,
  ][] = [
    [
      "MUST",
      "blocks",
      "realistic",
      [
        {
          ruling: "accepted",
          trigger: "contrived",
          fix: "proposed",
          rationale: "x",
        },
      ],
      "SHOULD",
      "MUST",
    ],
    [
      "MUST",
      "blocks",
      "realistic",
      [
        {
          ruling: "accepted",
          impact: "degrades",
          fix: "proposed",
          rationale: "x",
        },
      ],
      "SHOULD",
      "MUST",
    ],
    [
      "SHOULD",
      "degrades",
      "realistic",
      [
        {
          ruling: "accepted",
          impact: "critical",
          fix: "proposed",
          rationale: "x",
        },
      ],
      "MUST",
      undefined,
    ],
    [
      "MUST",
      "critical",
      "realistic",
      [
        {
          ruling: "accepted",
          impact: "minor",
          fix: "proposed",
          rationale: "x",
        },
      ],
      "CONSIDER",
      "MUST",
    ],
    [
      "MUST",
      "blocks",
      "realistic",
      [{ ruling: "deferred", trigger: "contrived", rationale: "x" }],
      "MUST",
      undefined,
    ],
  ];

  for (const [stored, impact, trigger, rulings, severity, from] of cases) {
    const f = fixture();

    try {
      addRound(f.session, "plan-work.plan", 1, [
        { id: "R1-F001", severity: stored, impact, trigger },
      ]);
      ledgerWith(f, rulings);

      const [row] = reviewRows(
        f.session,
        foldLedger(f.session),
        [],
        ["plan-work.plan"]
      ).rows;

      assert.equal(defined(row).severity, severity, JSON.stringify(rulings));
      assert.equal(defined(row).downgradedFrom, from, JSON.stringify(rulings));
    } finally {
      f.cleanup();
    }
  }
});

// SECTION: Budget summary

test("review summary refreshes budget from current ledger", () => {
  const f = fixture();

  try {
    bind(f);
    const plan = path.join(f.docs, "work.plan.md");
    fs.writeFileSync(
      plan,
      "# Work\n\n## Review Findings & Resolutions\nDriver notes\n"
    );
    addRound(f.session, "plan-work.plan", 1, []);
    addRound(f.session, "plan-work.plan", 2, [
      { id: "R2-F001", severity: "MUST" },
    ]);
    assert.deepEqual(
      refreshFindingsSection(f.session, f.manifest, "plan-work.plan"),
      { findingsSection: "updated" }
    );
    assert.match(
      fs.readFileSync(plan, "utf-8"),
      /Budget \(plan-work\.plan\): next round 3 requires-continuation \(cap 2, ceiling 4\)/u
    );

    storeRows(f, [
      {
        kind: "ruling",
        by: "orchestrator",
        key: "accepted",
        seq: 2,
        at: "2026-10-28T00:00:00.000Z",
        data: {
          subject: "review:plan-work.plan:R2-F001",
          ruling: "accepted",
          fix: "proposed",
          rationale: "Fixed",
        },
      },
    ]);
    assert.deepEqual(
      refreshFindingsSection(f.session, f.manifest, "plan-work.plan"),
      { findingsSection: "updated" }
    );
    assert.match(
      fs.readFileSync(plan, "utf-8"),
      /Budget \(plan-work\.plan\): next round 3 allowed \(cap 2, ceiling 4\)/u
    );
  } finally {
    f.cleanup();
  }
});

test("origin: marker renders beside a recurrence marker", () => {
  const f = fixture();

  try {
    const review = "plan-work.plan";
    addRound(f.session, review, 1, [
      { id: "R1-F001", severity: "SHOULD", origin: "original" },
      {
        id: "R1-F002",
        severity: "SHOULD",
        recurrence: { of: "R0-F001" },
        origin: "fix-induced",
      },
      { id: "R1-F003", severity: "SHOULD", origin: "invented" },
    ]);
    const result = reviewRows(f.session, foldLedger(f.session), [], [review]);
    assert.deepEqual(
      result.rows.map((row) => row.origin),
      ["original", "fix-induced", undefined]
    );
    const rendered = render(f, result);
    assert.match(rendered, /\| Open \(origin original\) \|/u);
    assert.match(
      rendered,
      /\| Open \(recurs R0-F001\) \(origin fix-induced\) \|/u
    );
    assert.match(rendered, /R1-F003 \| SHOULD \| — \| Open \|/u);
  } finally {
    f.cleanup();
  }
});

const ratedFinding: Finding = {
  id: "R1-F002",
  severity: "MUST",
  impact: "blocks",
  trigger: "realistic",
  category: "reliability",
  locus: "§ Work",
  defect: "Lost write\n## heading",
  proposedFix: "Apply under lock",
  sources: ["agy[0]", "claude[0]"],
  scope: "in",
  origin: "fix-induced",
};

const legacyFinding = narrow(
  { id: "R1-F001", severity: "SHOULD" },
  (value): value is Finding =>
    typeof value === "object" &&
    value !== null &&
    "id" in value &&
    "severity" in value
);

test("findings file: renders Markdown in severity order with neutralized text and missing ratings", () => {
  assert.equal(
    renderFindingsFile([legacyFinding, ratedFinding]),
    [
      "Ruling `fix`: an accepted finding takes `proposed` or `alternative: <reason>`; other rulings leave it empty. You may refute any finding detail: upgrade or downgrade `impact` or `trigger` (likelihood) individually or together, or dispute defect, locus, category, origin, or proposed fix with source evidence in `rationale`.",
      "",
      "### R1-F002 MUST",
      "- Rating: blocks/realistic; category reliability; scope in; origin fix-induced",
      "- Locus: § Work",
      "- Defect: Lost write ## heading",
      "- Proposed fix: Apply under lock",
      "- Sources: agy[0], claude[0]",
      "",
      "### R1-F001 SHOULD",
      "- Rating: —/—; category —; scope —; origin —",
      "- Locus: —",
      "- Defect: —",
      "- Proposed fix: —",
      "- Sources: —",
      "",
    ].join("\n")
  );
  assert.equal(renderFindingsFile([]), "No findings.\n");
  assert.deepEqual(rulingsTemplate("plan-work.plan", 1, []), []);
});

test("findings file: alternate fixes render after the proposed fix only when present", () => {
  const rendered = renderFindingsFile([
    {
      ...ratedFinding,
      alternateFixes: ["Use an atomic rename", "Journal each update"],
    },
    ratedFinding,
  ]).split("\n");

  assert.deepEqual(
    rendered.filter((item) => item.startsWith("- Proposed fix:")).length,
    2
  );
  assert.deepEqual(
    rendered.slice(
      rendered.indexOf("- Proposed fix: Apply under lock"),
      rendered.indexOf("- Proposed fix: Apply under lock") + 3
    ),
    [
      "- Proposed fix: Apply under lock",
      "- Alternate fixes: Use an atomic rename; Journal each update",
      "- Sources: agy[0], claude[0]",
    ]
  );
  assert.equal(
    rendered.filter((item) => item.startsWith("- Alternate fixes:")).length,
    1
  );
});

test("findings file: alternate tags survive findings.json and render beside the category only when present", () => {
  const merged = {
    ...ratedFinding,
    alternateTags: ["correctness", "spec"],
  };

  const saved = narrow(
    parseJson(JSON.stringify([merged, ratedFinding])),
    (value): value is Finding[] => Array.isArray(value)
  );

  assert.deepEqual(saved[0]?.alternateTags, ["correctness", "spec"]);
  assert.ok(!("alternateTags" in (saved[1] ?? {})));

  const rendered = renderFindingsFile(saved).split("\n");

  assert.equal(
    rendered.filter((item) => item.includes("alternate tags")).length,
    1
  );
  assert.ok(
    rendered.includes(
      "- Rating: blocks/realistic; category reliability (alternate tags: correctness, spec); scope in; origin fix-induced"
    )
  );
  assert.ok(
    rendered.includes(
      "- Rating: blocks/realistic; category reliability; scope in; origin fix-induced"
    )
  );
});

test("findings file: a persisted source tag renders after the category and before alternate tags, and only when present", () => {
  const reported = {
    ...ratedFinding,
    category: "intent",
    sourceTag: "spec",
    alternateTags: ["correctness"],
  };

  const saved = narrow(
    parseJson(JSON.stringify([reported, ratedFinding])),
    (value): value is Finding[] => Array.isArray(value)
  );

  assert.equal(saved[0]?.sourceTag, "spec");

  const rendered = renderFindingsFile(saved).split("\n");

  assert.ok(
    rendered.includes(
      "- Rating: blocks/realistic; category intent (reported: spec) (alternate tags: correctness); scope in; origin fix-induced"
    )
  );
  assert.equal(rendered.filter((item) => item.includes("reported:")).length, 1);
});

test("rulings template: the step-back outcome skeleton follows the findings only for a marked round", () => {
  const review = "plan-work.plan";
  const plain = rulingsTemplate(review, 2, [ratedFinding]);
  assert.equal(plain.length, 1);
  assert.deepEqual(
    rulingsTemplate(review, 2, [ratedFinding], undefined),
    plain
  );

  const marked = rulingsTemplate(review, 2, [ratedFinding], { units: [] });

  assert.deepEqual(marked, [
    ...plain,
    {
      kind: "ruling",
      by: "orchestrator",
      key: "step-back:plan-work.plan:2",
      data: {
        subject: "step-back:plan-work.plan:2",
        ruling: "",
        rationale: "",
      },
    },
  ]);
  assert.deepEqual(
    rulingsTemplate(review, 2, [], { units: ["T1"], fixInduced: [2, 3] }),
    marked.slice(1)
  );
});

test("findings file: a filled batch appends and a later ruling needs a new key", async () => {
  const f = fixture();

  const deps = {
    pid: 42,
    host: "test",
    clock: () => 0,
    sleep: async () => {},
    isAlive: () => false,
  };

  try {
    const review = "plan-work.plan";
    const template = rulingsTemplate(review, 1, [ratedFinding, legacyFinding]);
    assert.deepEqual(
      template,
      ["R1-F002", "R1-F001"].map((id) => ({
        kind: "ruling",
        by: "orchestrator",
        key: `ruling:plan-work.plan:1:${id}`,
        data: {
          subject: `review:plan-work.plan:${id}`,
          ruling: "",
          rationale: "",
          fix: "",
        },
      }))
    );
    await assert.rejects(appendRecords(f.session, template, deps), {
      reason: "invalid-record",
    });

    const filled = template.map((entry) => ({
      ...entry,
      data: {
        ...entry.data,
        ruling: "accepted",
        rationale: "Verified the defect",
        fix: "proposed",
      },
    }));

    const { results } = await appendRecords(f.session, filled, deps);

    assert.equal(results.at(-1)?.seq, 2);
    const initial = defined(filled[0]);

    const later = {
      ...initial,
      data: {
        ...initial.data,
        ruling: "deferred",
        rationale: "Schedule separately",
        fix: "",
      },
    };

    await assert.rejects(appendRecords(f.session, later, deps), {
      reason: "key-conflict",
    });

    const appendRecordsResult2 = await appendOne(
      f.session,
      { ...later, key: `${later.key}:2` },
      deps
    );

    assert.equal(appendRecordsResult2.seq, 3);
  } finally {
    f.cleanup();
  }
});
