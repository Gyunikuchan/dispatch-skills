import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import {
  insertLedgerRows,
  writeDb,
} from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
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
import { writeJson } from "../../helpers/files.ts";
import { defined, narrow } from "../../helpers/guards.ts";
import type { JsonObject } from "../../helpers/guards.ts";
import {
  saveRound,
  slotPath,
  roundDirectory,
} from "../../helpers/review-round.ts";
import { sessionFixture } from "../../helpers/session-world.ts";
import { seedRows } from "./helpers/ledger-row.ts";

const fixture = () => {
  const f = sessionFixture({ memory: true });
  const docs = path.join(f.root, "docs");
  fs.mkdirSync(docs, { recursive: true });

  return { ...f, docs, manifest: readManifest(f.session) };
};

const addRound = (
  session: string,
  review: string,
  round: number,
  findings: readonly object[],
  roster: readonly JsonObject[] = [],
  generation = 1
) =>
  saveRound(session, review, round, {
    metadata: { roster, generation },
    findings,
  });

/** Saves an outcome under the name of the slot that ran, which may differ from the slot that it answers for. */
const addSlotOutcome = (
  session: string,
  review: string,
  round: number,
  generation: number,
  physicalSlot: string,
  outcome: JsonObject
) => {
  writeJson(
    slotPath(roundDirectory(session, review, round), physicalSlot, generation),
    outcome
  );
};

const render = (
  f: ReturnType<typeof fixture>,
  result: ReturnType<typeof reviewRows>,
  budget?: string
) =>
  renderFindingsSection(
    result.rows,
    result.rounds,
    path.join(f.session, "docs"),
    budget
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
});

test("rows and rounds carry what the stored files record for the page, and leave out other types", () => {
  const f = fixture();
  const review = "plan-work.plan";

  saveRound(f.session, review, 1, {
    metadata: { roster: [], generation: 1, startSeq: 7 },
    findings: [
      { id: "R1-F001", category: "testing", locus: "src/a.ts:L1" },
      { id: "R1-F002", category: 4, locus: null },
    ],
  });
  saveRound(f.session, review, 2, {
    // JSON writes NaN as null, a start of another type.
    metadata: { roster: [], generation: 1, startSeq: Number.NaN },
    findings: [],
  });

  const { rows, rounds } = reviewRows(f.session, foldLedger(f.session), []);

  assert.deepEqual(
    rows.map(({ category, locus }) => [category, locus]),
    [
      ["testing", "src/a.ts:L1"],
      [undefined, undefined],
    ]
  );
  assert.deepEqual(
    rounds.map((round) => [round.review, round.round, round.startSeq]),
    [
      [review, 1, 7],
      [review, 2, undefined],
    ]
  );
});

test("settled rounds fold closed and open rounds fold open", () => {
  const f = fixture();

  bind(f);
  addRound(f.session, "plan-work.plan", 1, [
    { id: "R1-F001", severity: "MUST" },
    { id: "R1-F002", severity: "SHOULD" },
    { id: "R1-F003", severity: "CONSIDER" },
  ]);
  addRound(f.session, "plan-work.plan", 2, [
    { id: "R2-F001", severity: "SHOULD" },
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
  const single = render(f, plan);

  assert.match(
    single,
    /- \*\*Round 1\*\*: 3 findings \(1 MUST, 1 SHOULD, 1 CONSIDER · 2 accepted, 1 rejected\) — \[full findings\]/u
  );
  assert.match(single, /\n {2}<details>\n {2}<summary>Round 1 details \(3\)/u);
  assert.match(
    single,
    /\n {2}<details open>\n {2}<summary>Round 2 details \(1\)/u
  );
  assert.match(single, /^4 findings across 2 rounds \(1 open\)/u);
});

test("findings sources use current responder metadata and explicit unknowns", () => {
  const f = fixture();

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
        models: ["configured-first", "configured-fallback"],
        effort: "low",
      },
      {
        slot: "reserve-target[0]",
        platform: "claude",
        models: ["target-configured"],
        effort: "low",
      },
      {
        slot: "reserve[0]",
        platform: "codex",
        models: ["reserve-configured"],
        effort: "xhigh",
        reserve: true,
      },
      {
        slot: "native[0]",
        platform: "codex",
        models: ["native-configured"],
        effort: "low",
        native: true,
      },
      {
        slot: "historical[0]",
        platform: "claude",
        models: ["legacy-first", "legacy-fallback"],
        effort: "medium",
      },
      {
        slot: "null[0]",
        platform: "opencode",
        models: ["opencode-configured"],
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
});

test("plan and design refresh only the findings section and preserve governed hashes", () => {
  const f = fixture();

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

  addRound(f.session, "plan-work.plan", 1, [
    { id: "R1-F001", severity: "SHOULD" },
  ]);
  addRound(f.session, "design-strategy.design", 1, [
    { id: "R1-F001", severity: "MUST" },
  ]);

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

    assert.deepEqual(refreshFindingsSection(f.session, f.manifest, review), {
      findingsSection: "unchanged",
    });
  }
});

test("refresh appends a missing findings section and skips unmatched reviews", () => {
  const f = fixture();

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

test("corrected severity: a row names its stored severity only while the current one is lower", () => {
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
  ];

  for (const [stored, impact, rulings, severity, downgradedFrom] of cases) {
    const f = fixture();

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
  }
});

test("a rejection's confirmation state marks the findings table and stays out of the recorded reason", () => {
  const review = "plan-work.plan";
  const reason = "Retries are off.";

  for (const [state, shown] of [
    ["pending", `[pending reviewer confirmation] ${reason}`],
    ["escalated", `[escalated reviewer confirmation] ${reason}`],
    ["confirmed", reason],
  ] as const) {
    const f = fixture();

    addRound(f.session, review, 1, [{ id: "R1-F001", severity: "MUST" }]);
    ledgerWith(f, [{ ruling: "rejected", rationale: reason }]);

    const result = reviewRows(
      f.session,
      foldLedger(f.session),
      [
        {
          request: {
            requestId: "request-1",
            review,
            finding: "R1-F001",
            rulingSeq: 1,
            claim: {
              id: "R1-F001",
              severity: "MUST",
              impact: "blocks",
              trigger: "realistic",
              category: "correctness",
              locus: "a.ts:L1",
              defect: "Data is lost.",
              proposedFix: "Cap it.",
              sources: [],
              scope: "in",
              origin: "original",
            },
            rationale: reason,
            target: "work.plan.md",
            spec: { path: "mission.spec.md", hash: "sha256:0" },
            sourceSlots: [],
          },
          state,
          disagreements: 0,
          noResponses: 0,
        },
      ],
      [review]
    );

    assert.equal(defined(result.rows[0]).rationale, reason);
    assert.ok(render(f, result).includes(`| Rejected | ${shown} |`), state);
  }
});

// SECTION: Budget summary

test("review summary refreshes budget from current ledger", () => {
  const f = fixture();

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
    /Budget \(plan-work\.plan\): next round 3 depends on the rulings: an accepted MUST requires it \(cap 2, ceiling 4\)/u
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
});

test("origin: marker renders beside a recurrence marker", () => {
  const f = fixture();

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
  const [note, ...body] = renderFindingsFile([
    legacyFinding,
    ratedFinding,
  ]).split("\n");

  assert.match(defined(note), /^Ruling `fix`:/u);
  assert.equal(
    body.join("\n"),
    [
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

test("findings file: the reported and alternate tags render beside the category only when present", () => {
  const merged = { ...ratedFinding, alternateTags: ["correctness", "spec"] };

  const reported = {
    ...ratedFinding,
    category: "intent",
    sourceTag: "spec",
    alternateTags: ["correctness"],
  };

  assert.deepEqual(
    renderFindingsFile([merged, reported, ratedFinding])
      .split("\n")
      .filter((line) => line.startsWith("- Rating:")),
    [
      "- Rating: blocks/realistic; category reliability (alternate tags: correctness, spec); scope in; origin fix-induced",
      "- Rating: blocks/realistic; category intent (reported: spec) (alternate tags: correctness); scope in; origin fix-induced",
      "- Rating: blocks/realistic; category reliability; scope in; origin fix-induced",
    ]
  );
});

test("rulings template: the step-back outcome skeleton follows the findings only for a marked round", () => {
  const review = "plan-work.plan";
  const plain = rulingsTemplate(review, 2, [ratedFinding]);
  assert.equal(plain.length, 1);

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
  await assert.rejects(appendRecords(f.session, template, f.deps), {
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

  const { results } = await appendRecords(f.session, filled, f.deps);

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

  await assert.rejects(appendRecords(f.session, later, f.deps), {
    reason: "key-conflict",
  });

  const appendRecordsResult2 = await appendOne(
    f.session,
    { ...later, key: `${later.key}:2` },
    f.deps
  );

  assert.equal(appendRecordsResult2.seq, 3);
});

test("only an accepting ruling gives a row its chosen fix, from the report or the ruling", () => {
  const f = fixture();
  const review = "plan-work.plan";

  const cases = [
    { ruling: "accepted", fix: "proposed", proposedFix: "Cap it." },
    {
      ruling: "accepted",
      fix: "alternative: Drop it.",
      proposedFix: "Cap it.",
    },
    { ruling: "accepted", fix: "proposed", proposedFix: "  " },
    { ruling: "accepted", fix: "proposed", proposedFix: 4 },
    { ruling: "deferred", fix: "", proposedFix: "Cap it." },
    { ruling: "rejected", fix: "", proposedFix: "Cap it." },
  ];

  saveRound(f.session, review, 1, {
    metadata: { roster: [], generation: 1 },
    findings: cases.map(({ proposedFix }, index) => ({
      id: `R1-F00${index + 1}`,
      proposedFix,
    })),
  });
  storeRows(
    f,
    cases.map(({ ruling, fix }, index) => ({
      kind: "ruling",
      by: "orchestrator",
      key: `r${index}`,
      seq: index + 1,
      at: "2026-10-28T00:00:00.000Z",
      data: {
        subject: `review:${review}:R1-F00${index + 1}`,
        ruling,
        fix,
        rationale: "Verified",
      },
    }))
  );

  assert.deepEqual(
    reviewRows(f.session, foldLedger(f.session), []).rows.map(({ fix }) => fix),
    [
      { proposed: true, text: "Cap it." },
      { proposed: false, text: "Drop it." },
      undefined,
      undefined,
      undefined,
      undefined,
    ]
  );
});
