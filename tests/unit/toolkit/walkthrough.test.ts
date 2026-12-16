import assert from "node:assert/strict";
import { test } from "node:test";

import type { ClaimRow } from "../../../skills/dispatch/scripts/toolkit/claim-table.ts";
import type { CoverageState } from "../../../skills/dispatch/scripts/toolkit/coverage.ts";
import type { ProofView } from "../../../skills/dispatch/scripts/toolkit/proof-view.ts";
import {
  renderVerificationSummary,
  renderWalkthrough,
} from "../../../skills/dispatch/scripts/toolkit/walkthrough.ts";
import type { WalkthroughView } from "../../../skills/dispatch/scripts/toolkit/walkthrough.ts";
import { defined } from "../../helpers/guards.ts";

const view = (overrides: Partial<WalkthroughView> = {}) => ({
  title: "Report plan",
  specPath: "spec/report.spec.md",
  specHash: `sha256:${"a".repeat(64)}`,
  planPath: "plans/report.plan.md",
  planHash: `sha256:${"b".repeat(64)}`,
  delivered: {
    integrated: 2,
    total: 2,
    source: "123456abcdef7890",
    commit: "fedcba987654321000",
    noop: false,
    branch: "main",
    ref: "refs/dispatch/x/delivered-source",
  },
  glance: {
    what: "The plan behaviour is visible to readers.",
    how: "The renderer copies the plan details.",
    visuals: "",
  },
  risk: "med",
  focus: { bullets: [] },
  tasks: [
    {
      id: "T1",
      title: "Render reports",
      outcome: "The report stays readable.",
      behaviour: ["Readers see the outcome first."],
    },
  ],
  statuses: [],
  changes: [],
  edits: [],
  unplannedPaths: [],
  openEscalations: [],
  deferredRulings: [],
  deferredEscalations: [],
  userRecords: [],
  reviewRows: [],
  reviewRounds: [],
  reviewFixes: [],
  ...overrides,
});

const section = (rendered: string, heading: string, nextHeading?: string) => {
  const start = rendered.indexOf(heading);

  const end =
    (nextHeading ?? "").length > 0
      ? rendered.indexOf(defined(nextHeading), start + heading.length)
      : rendered.length;

  assert.notEqual(start, -1, `missing ${heading}`);
  assert.notEqual(end, -1, `missing ${nextHeading}`);

  return rendered.slice(start, end);
};

const headings = (text: string) =>
  [...text.matchAll(/^## .+$/gmu)].map((match) => match[0]);

test("walkthrough follows reviewer order and states counts once", () => {
  const rendered = renderWalkthrough(
    view({
      risk: "low",
      statuses: [
        {
          criterion: "SC1",
          state: "verified" as const,
          evidence: "evidence/sc1.json",
        },
      ],
      changes: [
        {
          action: "MODIFY" as const,
          path: "src/report.ts",
          owners: [{ id: "T1", title: "Render reports" }],
        },
      ],
    })
  );

  assert.deepEqual(headings(rendered), [
    "## At a Glance",
    "## Review Focus",
    "## Behaviour Changes",
    "## Verification & Runtime Proof",
    "## Deviations & Follow-ups",
    "## Review Findings & Resolutions",
    "## Appendix",
  ]);
  const glance = section(rendered, "## At a Glance", "## Review Focus");
  assert.match(
    glance,
    /- \*\*What:\*\* The plan behaviour is visible to readers\./u
  );
  assert.match(glance, /- \*\*Artifacts:\*\* \[spec\]/u);

  const counts = defined(
    glance.split("<details>\n<summary>Detailed counts</summary>\n\n")[1]
  );

  assert.equal((counts.match(/^- \*\*Counts:\*\*/gmu) ?? []).length, 1);

  for (const count of [
    "1/1 criteria",
    "1 file",
    "0 recorded edits",
    "0 unplanned paths",
    "0 findings",
  ]) {
    assert.equal(
      (counts.match(new RegExp(count, "gu")) ?? []).length,
      1,
      count
    );
  }

  assert.equal(
    section(rendered, "## Review Focus", "## Behaviour Changes"),
    // NOTE: parity: walkthrough.ts emits this low-risk focus line that the walkthrough template shows.
    "## Review Focus\n\n- **Merge risk:** low · Delivery matched the plan and all criteria are verified.\n\n"
  );

  const verification = section(
    rendered,
    "## Verification & Runtime Proof",
    "## Deviations & Follow-ups"
  );

  assert.match(verification, /- \*\*Status:\*\* complete/u);
  assert.doesNotMatch(verification, /\d+\/\d+|\d+ files|\d+ findings/u);
});

test("walkthrough surfaces delivery, orders review focus first, omits empty visuals, and labels folded metadata", () => {
  const noGlance = { what: "", how: "", visuals: "" };
  const landed = renderWalkthrough(view({ glance: noGlance }));

  // Delivery never repeats What: an empty What drops its line instead of echoing the delivery status.
  assert.doesNotMatch(landed, /- \*\*What:\*\*/u);
  assert.match(landed, /\n- \*\*Delivery:\*\* main · fedcba987654\n/u);
  assert.doesNotMatch(landed, /landed as caller commit|tasks integrated;/u);

  const withWhat = section(
    renderWalkthrough(view()),
    "## At a Glance",
    "## Review Focus"
  );

  assert.match(
    withWhat,
    /- \*\*What:\*\* The plan behaviour is visible to readers\.\n- \*\*Delivery:\*\* main · fedcba987654\n- \*\*Artifacts:\*\*/u
  );

  for (const [delivered, expected] of [
    [null, "not delivered"],
    [
      {
        integrated: 1,
        total: 2,
        source: null,
        commit: null,
        noop: false,
        branch: "main",
        ref: "refs/dispatch/x/delivered-source",
      },
      "not delivered (1/2 tasks integrated)",
    ],
  ] as const) {
    assert.ok(
      renderWalkthrough(view({ glance: noGlance, delivered })).includes(
        `\n- **Delivery:** ${expected}\n`
      ),
      expected
    );
  }

  // No planned or replacement visual: Review Focus leads and Visuals disappears.
  assert.deepEqual(headings(landed).slice(0, 3), [
    "## At a Glance",
    "## Review Focus",
    "## Behaviour Changes",
  ]);

  const withVisual = renderWalkthrough(
    view({ focus: { bullets: [], visual: "Replacement visual" } })
  );

  assert.deepEqual(headings(withVisual).slice(0, 4), [
    "## At a Glance",
    "## Review Focus",
    "## Visuals",
    "## Behaviour Changes",
  ]);

  // One task table counts each task's files; one grouped fold lists every changed file, unplanned ones apart.
  const changed = renderWalkthrough(
    view({
      changes: [
        {
          action: "NEW" as const,
          path: "src/a.ts",
          owners: [{ id: "T1", title: "Render reports" }],
        },
        {
          action: "MODIFY" as const,
          path: "src/b.ts",
          owners: [{ id: "T1", title: "Render reports" }],
        },
        { action: "DELETE" as const, path: "src/c.ts", owners: [] },
      ],
    })
  );

  assert.equal(
    section(changed, "## Behaviour Changes", "## Verification"),
    [
      "## Behaviour Changes",
      "",
      "| Task | Outcome | Files |",
      "| --- | --- | --- |",
      "| [T1 — Render reports](plans/report.plan.md#t1--render-reports) | The report stays readable. | 2 |",
      "",
      "<details>",
      "<summary>Changed files (3)</summary>",
      "",
      "- **T1 — Render reports**",
      "  - `src/a.ts` · created",
      "  - `src/b.ts` · modified",
      "- **Unplanned changes**",
      "  - `src/c.ts` · deleted",
      "",
      "</details>",
      "",
      "",
    ].join("\n")
  );

  // Run metadata folds raw record fields; outcome, reason and open re-checks stay visible.
  const folded = renderWalkthrough(
    view({
      runtimeProof: {
        outcome: "partial",
        cycle: 2,
        head: "0123abcd".repeat(5),
        reason: "exercised",
        report: "verification/report.txt",
        reports: [],
        rechecks: [{ cycle: 3, head: "feedbeef".repeat(5), reason: "repair" }],
        artifacts: [],
        rows: [],
        limits: [],
        concerns: [],
        warnings: [],
        laterNoOps: [],
        fixes: [],
        cycles: [{ cycle: 1, span: "pending", verifiers: 0, briefs: 1 }],
      },
    })
  );

  const proofBody = section(
    folded,
    "## Verification & Runtime Proof",
    "## Deviations"
  );

  const [visibleProof = "", rest = ""] = proofBody.split("<details>\n");
  const [metadata = "", afterMetadata = ""] = rest.split("</details>");

  assert.match(
    visibleProof,
    /- \*\*Outcome:\*\* partial \(cycle 2\)\n- \*\*Reason:\*\* exercised\n- \*\*How it was tested:\*\*\n {2}- Runtime claims: none recorded\n {2}- Coverage limits: none\n- \*\*Re-check open:\*\*\n/u
  );
  assert.doesNotMatch(visibleProof, /HEAD|Report|Cycles/u);
  assert.match(
    metadata,
    /^<summary>Run metadata<\/summary>\n\n- \*\*HEAD:\*\* `0123abcd.+`\n- \*\*Report:\*\* \[verification\/report\.txt\].+\n- \*\*Cycles:\*\*\n {2}- cycle 1: pending .+\n\n$/u
  );
  assert.match(afterMetadata, /^\n\n$/u);
});

test("renderWalkthrough keeps human summary and follow-ups visible while collapsing verbose audit details", () => {
  const deferredRulings = [{ review: "review-alpha", finding: "R1-F001" }];

  const deferredEscalations = [
    { id: "E-2", summary: "Confirm after release." },
  ];

  for (const [followUps, pointer] of [
    [{ deferredRulings }, "Deferred finding review-alpha:R1-F001"],
    [{ deferredEscalations }, "Deferred escalation E-2"],
  ] as const) {
    const focus = section(
      renderWalkthrough(view(followUps)),
      "## Review Focus",
      "## Behaviour Changes"
    );

    assert.doesNotMatch(focus, /Delivery matched the plan/u);
    assert.ok(focus.includes(`  - ${pointer} — see Deviations & Follow-ups`));
  }

  const rendered = renderWalkthrough(
    view({
      deferredRulings,
      deferredEscalations,
      statuses: [
        { criterion: "SC1", state: "verified", evidence: "evidence/sc1.json" },
      ],
      changes: [{ action: "MODIFY", path: "src/a.ts", owners: [] }],
      edits: [
        {
          seq: 1,
          artifact: "plan",
          class: "non-intent",
          rationale: "Clarified scope.",
          diffRef: "diff/plan.patch",
          affects: ["T1"],
        },
      ],
      reviewRows: [
        {
          review: "review-alpha",
          id: "R1-F001",
          round: 1,
          severity: "SHOULD",
          ruling: "deferred",
          rationale: "Confirm later.",
        },
      ],
      reviewRounds: [
        {
          review: "review-alpha",
          round: 1,
          findings: 1,
          path: "review/findings.json",
        },
      ],
      coverage: "unreadable",
    })
  );

  const glance = section(rendered, "## At a Glance", "## Review Focus");
  assert.match(
    glance,
    /- \*\*Summary:\*\* 1\/1 criteria satisfied · 1 file changed · 0 open findings · 2 deferred follow-ups\n\n<details>/u
  );

  const deviations = section(
    rendered,
    "## Deviations & Follow-ups",
    "## Review Findings & Resolutions"
  );

  assert.match(
    deviations,
    /- Follow-up: deferred review-alpha:R1-F001\n- Follow-up: deferred escalation E-2: Confirm after release\.\n\n<details>\n<summary>Deviations \(1\)<\/summary>\n\n- Deviation: .*diff\/plan\.patch.*\n\n<\/details>/u
  );

  const findings = section(
    rendered,
    "## Review Findings & Resolutions",
    "## Appendix"
  );

  assert.match(
    findings,
    /^1 finding across 1 round \(0 open\)\n\n- Coverage state unreadable\n\n- \*\*Round 1\*\*: 1 finding .*\[full findings\]\(review\/findings\.json\)\n {2}<details>\n {2}<summary>Round 1 details \(1\)<\/summary>\n\n {2}\| ID \| Severity \|/mu
  );
  assert.match(
    findings,
    /\| R1-F001 \| SHOULD \| — \| Deferred \| Confirm later\. \|\n\n {2}<\/details>/u
  );
  assert.doesNotMatch(findings, /Findings table/u);
});

test("walkthrough review focus points to attention details in their owning sections", () => {
  const rendered = renderWalkthrough(
    view({
      risk: "high",
      focus: {
        bullets: [
          {
            text: "Inspect this<!-- hidden --> path.",
            evidence: "notes/review-focus.md",
          },
        ],
      },
      statuses: [
        {
          criterion: "SC1",
          state: "verified" as const,
          evidence: "evidence/sc1.json",
        },
        {
          criterion: "SC2",
          state: "manual" as const,
          seq: 2,
          evidence: "manual/proof.md",
          quote: "manual approval",
        },
        {
          criterion: "SC3",
          state: "waived" as const,
          seq: 3,
          reason: "approved exception",
          quote: "waived by user",
        },
        { criterion: "SC4", state: "missing" as const },
      ],
      edits: [
        {
          seq: 1,
          artifact: "plan",
          class: "non-intent",
          rationale: "No user decision is needed.",
          diffRef: "diff/plan.patch",
          affects: ["T1"],
        },
        {
          seq: 2,
          artifact: "plan",
          class: "intent",
          rationale: "The user must approve this intent change.",
          diffRef: "diff/intent.patch",
          affects: ["T1"],
        },
        {
          seq: 3,
          artifact: "design",
          class: "dependency",
          rationale: "The user must approve this dependency.",
          diffRef: "diff/dependency.patch",
          affects: ["T1"],
        },
        {
          seq: 4,
          artifact: "plan",
          class: "discard",
          rationale: "The user must approve this discard.",
          diffRef: "diff/discard.patch",
          affects: ["T1"],
        },
      ],
      unplannedPaths: ["src/orphan.ts"],
      openEscalations: [{ id: "E-1", summary: "Confirm the remaining owner." }],
      deferredRulings: [{ review: "review-alpha", finding: "R1-F011" }],
      reviewRows: [
        {
          review: "review-alpha",
          id: "R1-F009",
          round: 1,
          severity: "MUST",
          ruling: null,
          rationale: "",
        },
        {
          review: "review-alpha",
          id: "R1-F010",
          round: 1,
          severity: "SHOULD",
          ruling: "rejected" as const,
          rationale: "The proposed change is not needed.",
        },
        {
          review: "review-alpha",
          id: "R1-F011",
          round: 1,
          severity: "SHOULD",
          ruling: "deferred" as const,
          rationale: "The evidence is incomplete.",
        },
        {
          review: "review-alpha",
          id: "R1-F012",
          round: 1,
          severity: "CONSIDER",
          ruling: "rejected" as const,
          rationale: "The rejected CONSIDER stays with findings.",
        },
      ],
      reviewRounds: [
        {
          review: "review-alpha",
          round: 1,
          findings: 4,
          path: "review/findings.json",
        },
      ],
      reviewFixes: [
        {
          commit: "d".repeat(40),
          reason: "repair accepted SHOULD",
          metadata: {
            review: "review-alpha",
            round: 2,
            generation: 1,
            findings: ["R2-F001"],
            from: "c".repeat(40),
          },
          status: "verified but not re-reviewed",
          paths: ["src/report.ts"],
        },
        {
          commit: "e".repeat(40),
          reason: "unverified correction",
          metadata: {
            review: "review-alpha",
            round: 2,
            generation: 1,
            findings: ["R2-F002"],
            from: "c".repeat(40),
          },
          status: "not verified",
          paths: [],
        },
      ],
    })
  );

  const focus = section(rendered, "## Review Focus", "## Behaviour Changes");
  assert.deepEqual(
    focus.split("\n").filter((line) => line.trimStart().startsWith("- ")),
    [
      "- **Merge risk:** high",
      "  - Open escalation E-1 — see Deviations & Follow-ups",
      "  - Deferred finding review-alpha:R1-F011 — see Deviations & Follow-ups",
      "  - Open finding review-alpha:R1-F009 (MUST) — see Review Findings & Resolutions",
      "  - Manual criterion SC2 — see Verification & Runtime Proof",
      "  - Waived criterion SC3 — see Verification & Runtime Proof",
      "  - Missing criterion SC4 — see Verification & Runtime Proof",
      "  - Review fix R2-F001: verified but not re-reviewed — see Deviations & Follow-ups",
      "  - Review fix R2-F002: not verified — see Deviations & Follow-ups",
      "  - Unplanned path src/orphan.ts — see Deviations & Follow-ups",
      "  - Rejected SHOULD finding review-alpha:R1-F010 — see Review Findings & Resolutions",
      "  - Plan edit (intent) seq 2 — see Deviations & Follow-ups",
      "  - Design edit (dependency) seq 3 — see Deviations & Follow-ups",
      "  - Plan edit (discard) seq 4 — see Deviations & Follow-ups",
      "- Inspect this&lt;!-- hidden --&gt; path. — Evidence: [notes/review-focus.md](notes/review-focus.md)",
    ]
  );

  const verification = section(
    rendered,
    "## Verification & Runtime Proof",
    "## Deviations & Follow-ups"
  );

  for (const detail of ["manual approval", "approved exception", "SC4"]) {
    assert.ok(verification.includes(detail), detail);
  }

  const deviations = section(
    rendered,
    "## Deviations & Follow-ups",
    "## Review Findings & Resolutions"
  );

  for (const detail of [
    "No user decision is needed.",
    "diff/plan.patch",
    "Confirm the remaining owner.",
    "review-alpha:R1-F011",
    "src/orphan.ts",
    "- Deviation: review fix R2-F001: verified but not re-reviewed; commit dddddddddddd; paths src/report.ts",
    "- Deviation: review fix R2-F002: not verified; commit eeeeeeeeeeee; paths none",
  ]) {
    assert.ok(deviations.includes(detail), detail);
  }

  const findings = section(
    rendered,
    "## Review Findings & Resolutions",
    "## Appendix"
  );

  for (const detail of [
    "R1-F011",
    "The evidence is incomplete.",
    "R1-F012",
    "The rejected CONSIDER stays with findings.",
  ]) {
    assert.ok(findings.includes(detail), detail);
  }
});

test("walkthrough links planned visuals or shows the recorded replacement", () => {
  const planVisuals = [
    "- Text summary: The map shows the request boundary.",
    "- Note: Ignore this <!-- hidden --> marker.",
    "",
    "| Component | Role |",
    "| --- | --- |",
    "| Gateway | Accepts requests |",
    "| Store | Persists responses |",
    "",
    "```mermaid",
    "flowchart LR",
    "  Gateway --> Store",
    "```",
  ].join("\n");

  const copied = renderWalkthrough(
    view({
      glance: {
        what: "The feature works.",
        how: "The map shows the request path.",
        visuals: planVisuals,
      },
    })
  );

  const copiedVisuals = section(copied, "## Visuals", "## Behaviour Changes");
  assert.ok(
    copiedVisuals.includes(
      "See [plan visuals](plans/report.plan.md#at-a-glance)."
    )
  );
  assert.ok(!copiedVisuals.includes("Gateway --> Store"));

  const replacement = [
    "- Text summary: The replacement shows the delivered retry path.",
    "",
    "```mermaid",
    "sequenceDiagram",
    "  Client->>Gateway: retry",
    "```",
  ].join("\n");

  const replaced = renderWalkthrough(
    view({
      glance: {
        what: "The feature works.",
        how: "The map shows the request path.",
        visuals: planVisuals,
      },
      focus: { bullets: [], visual: replacement },
    })
  );

  const visuals = section(replaced, "## Visuals", "## Behaviour Changes");
  assert.ok(visuals.includes(replacement));
  assert.ok(!visuals.includes("Gateway --> Store"));
});

test("walkthrough appendix keeps evidence, user records, deviations, findings, provenance and review fixes", () => {
  const rendered = renderWalkthrough(
    view({
      statuses: [
        {
          criterion: "SC1",
          state: "verified" as const,
          evidence: "evidence/first.json",
          reason: "verified at fedcba6543210987; tests removed in cleanup",
        },
        {
          criterion: "SC2",
          state: "manual" as const,
          seq: 3,
          quote: "manual | quote<!-- hidden -->",
          evidence: "manual/proof.md",
        },
        {
          criterion: "SC3",
          state: "waived" as const,
          seq: 4,
          quote: "waiver quote",
          reason: "accepted exception",
        },
        { criterion: "SC4", state: "missing" as const },
      ],
      changes: [
        {
          action: "MODIFY" as const,
          path: "src/report.ts",
          owners: [{ id: "T1", title: "Render reports" }],
        },
      ],
      edits: [
        {
          seq: 1,
          artifact: "plan",
          class: "clarification",
          rationale: "Added an evidence edge case.",
          diffRef: "diff/1.patch",
          affects: ["T1"],
        },
      ],
      unplannedPaths: ["src/orphan.ts"],
      openEscalations: [{ id: "E-1", summary: "Confirm the remaining owner." }],
      deferredRulings: [{ review: "review-alpha", finding: "R1-F010" }],
      deferredEscalations: [
        { id: "E-2", summary: "defer: confirm after release" },
      ],
      userRecords: [
        {
          seq: 7,
          kind: "manual-complete",
          summary: "manual-result evidence",
          quote: "the user approved this row | <!-- literal -->",
        },
      ],
      reviewRows: [
        {
          review: "review-alpha",
          id: "R1-F001",
          round: 1,
          severity: "SHOULD",
          ruling: "accepted" as const,
          recurrence: "R1-F001",
          rationale: "bounded fix accepted",
        },
        {
          review: "review-alpha",
          id: "R1-F002",
          round: 1,
          severity: "MUST",
          ruling: null,
          unresolved: "R1-F002",
          rationale: "Awaiting evidence.",
        },
      ],
      reviewRounds: [
        {
          review: "review-alpha",
          round: 1,
          findings: 2,
          path: ".state/reviews/review-alpha/round-1/findings.json",
        },
      ],
      reviewFixes: [
        {
          commit: "d".repeat(40),
          reason: "repair accepted SHOULD",
          metadata: {
            review: "review-alpha",
            round: 1,
            generation: 1,
            findings: ["R1-F001"],
            from: "c".repeat(40),
          },
          status: "verified but not re-reviewed",
          paths: ["src/report.ts"],
          verification: {
            tree: "e".repeat(40),
            criteria: ["SC1"],
            contract: ["contract"],
          },
        },
      ],
      testCleanup: {
        from: "123456abcdef7890",
        trees: { SC1: "fedcba6543210987" },
        removed: ["SC1"],
        deleted: 3,
        merged: 1,
      },
    })
  );

  const appendix = section(rendered, "## Appendix");

  for (const detail of [
    "<details>\n<summary>Audit records</summary>\n\n",
    "### Provenance",
    `Spec: [spec/report.spec.md](spec/report.spec.md) · sha256:${"a".repeat(12)}`,
    `Plan: [plans/report.plan.md](plans/report.plan.md) · sha256:${"b".repeat(12)}`,
    "Integration: source 123456abcdef7890 · commit fedcba987654321000 · branch main · ref refs/dispatch/x/delivered-source",
    "### Verified Evidence",
    "[source evidence](evidence/first.json)",
    "verified at fedcba6543210987; tests removed in cleanup",
    "### User-Attributed Records",
    String.raw`the user approved this row \| &lt;!-- literal --&gt;`,
    "</details>",
  ]) {
    assert.ok(appendix.includes(detail), detail);
  }

  assert.ok(
    section(
      rendered,
      "## Verification & Runtime Proof",
      "## Deviations & Follow-ups"
    ).includes(
      "- **Test cleanup:** deleted 3 · merged 1 tests; criteria with tests removed: SC1 at fedcba654321"
    )
  );
  const deviations = section(rendered, "## Deviations & Follow-ups");
  assert.match(
    deviations,
    /^- Follow-up: deferred escalation E-2: defer: confirm after release$/mu
  );
  assert.match(
    section(rendered, "## At a Glance"),
    /; 1 deferred ruling; 1 deferred escalation;/u
  );
  assert.match(
    section(rendered, "## Review Focus", "## Behaviour Changes"),
    / {2}- Review fix R1-F001: verified but not re-reviewed — see Deviations & Follow-ups/u
  );
  assert.match(
    deviations,
    /- Deviation: review fix R1-F001: verified but not re-reviewed; commit dddddddddddd; paths src\/report\.ts/u
  );

  for (const detail of [
    "diff/1.patch",
    "src/orphan.ts",
    "Confirm the remaining owner.",
    "review-alpha:R1-F010",
  ]) {
    assert.ok(deviations.includes(detail), detail);
  }

  const findings = section(rendered, "## Review Findings & Resolutions");

  for (const detail of [
    "| R1-F001 | SHOULD | — | Accepted (recurs R1-F001) |",
    "[full findings](.state/reviews/review-alpha/round-1/findings.json)",
  ]) {
    assert.ok(findings.includes(detail), detail);
  }

  assert.ok(
    !appendix.includes("Review Findings & Resolutions") &&
      !appendix.includes("Deviations & Follow-ups")
  );
  assert.ok(
    rendered.indexOf("## Verification") <
      rendered.indexOf("## Deviations & Follow-ups") &&
      rendered.indexOf("## Review Findings & Resolutions") <
        rendered.indexOf("## Appendix")
  );
});

test("walkthrough lists a re-reviewed fix only in deviations", () => {
  const rendered = renderWalkthrough(
    view({
      reviewFixes: [
        {
          commit: "d".repeat(40),
          reason: "repair",
          status: "re-reviewed",
          paths: ["src/report.ts"],
          metadata: {
            review: "code-integration",
            round: 1,
            generation: 1,
            findings: ["R1-F001"],
            from: "c".repeat(40),
          },
        },
      ],
    })
  );

  assert.doesNotMatch(
    section(rendered, "## Review Focus", "## Behaviour Changes"),
    /R1-F001/u
  );
  assert.match(
    section(rendered, "## Deviations & Follow-ups"),
    /- Deviation: review fix R1-F001: re-reviewed; commit dddddddddddd; paths src\/report\.ts/u
  );
});

test("walkthrough names the evidence tree of removed criteria", () => {
  const rendered = renderWalkthrough(
    view({
      testCleanup: {
        from: "1111111111111111",
        trees: { SC1: "aaaa111122223333", SC2: "bbbb444455556666" },
        removed: ["SC1", "SC2"],
        deleted: 2,
        merged: 1,
      },
    })
  );

  const verification = section(
    rendered,
    "## Verification & Runtime Proof",
    "## Deviations & Follow-ups"
  );

  assert.ok(
    verification.includes(
      "- **Test cleanup:** deleted 2 · merged 1 tests; criteria with tests removed: SC1 at aaaa11112222, SC2 at bbbb44445555"
    )
  );
  assert.ok(!verification.includes("111111111111"));
});

test("walkthrough encodes focus and cleanup evidence link destinations", () => {
  const rendered = renderWalkthrough(
    view({
      focus: {
        bullets: [
          { text: "Check the edge.", evidence: "notes/edge(1).md" },
          { text: "Check the line.", evidence: "src/edge(2).ts#L10-(x)" },
        ],
      },
      statuses: [
        {
          criterion: "SC1",
          state: "verified" as const,
          evidence: "evidence/first run).json",
          reason: "verified at fedcba6543210987; tests removed in cleanup",
        },
      ],
    })
  );

  assert.ok(
    rendered.includes("— Evidence: [notes/edge(1).md](notes/edge%281%29.md)")
  );
  assert.ok(
    rendered.includes(
      "— Evidence: [src/edge(2).ts#L10-(x)](src/edge%282%29.ts#L10-%28x%29)"
    )
  );
  assert.ok(
    rendered.includes("[source evidence](evidence/first%20run%29.json)")
  );
});

test("downgraded finding: a downgraded row appears in attention and in the findings table, whatever the ruling", () => {
  for (const ruling of ["accepted", "deferred"] as const) {
    const rendered = renderWalkthrough(
      view({
        reviewRows: [
          {
            review: "review-alpha",
            id: "R1-F001",
            round: 1,
            severity: "SHOULD",
            downgradedFrom: "MUST",
            ruling,
            rationale: "impact: the gate surfaces it",
          },
          {
            review: "review-alpha",
            id: "R1-F002",
            round: 1,
            severity: "SHOULD",
            ruling: "accepted" as const,
            rationale: "Fixed",
          },
        ],
        reviewRounds: [
          {
            review: "review-alpha",
            round: 1,
            findings: 2,
            path: "review/findings.json",
          },
        ],
      })
    );

    const focus = section(rendered, "## Review Focus", "## Behaviour Changes");
    assert.match(
      focus,
      /^ {2}- Downgraded finding review-alpha:R1-F001 \(MUST to SHOULD\) — see Review Findings & Resolutions$/mu
    );
    assert.doesNotMatch(focus, /R1-F002/u);

    const findings = section(
      rendered,
      "## Review Findings & Resolutions",
      "## Appendix"
    );

    const label = ruling === "accepted" ? "Accepted" : "Deferred";
    assert.ok(
      findings.includes(`| ${label} (downgraded from MUST) |`),
      findings
    );
    assert.ok(
      findings.includes("| R1-F002 | SHOULD | — | Accepted |"),
      findings
    );
  }
});

// SECTION: Coverage

const coverage = (overrides: Partial<CoverageState> = {}): CoverageState => ({
  targets: ["codex[0]", "opencode[1]", "claude[2]", "agy[3]"],
  completed: ["claude[2]", "agy[3]"],
  open: [],
  reran: [],
  overridden: [],
  coverageRounds: [],
  freeUsed: false,
  unusedGrant: false,
  incomplete: null,
  decision: "none",
  ...overrides,
});

const findings = (rendered: string) =>
  section(rendered, "## Review Findings & Resolutions", "## Appendix");

test("walkthrough reports coverage open slots, overrides, rounds, unreadable and clean states", () => {
  // walkthrough reports coverage open slots, majority reduction, overrides with quotes and coverage rounds
  {
    const majority = findings(
      renderWalkthrough(
        view({
          reviewRounds: [
            {
              review: "code-integration",
              round: 1,
              findings: 0,
              path: ".state/reviews/code-integration/round-1/findings.json",
            },
          ],
          coverage: coverage({
            targets: ["codex[0]", "opencode[1]", "claude[2]"],
            completed: ["opencode[1]", "claude[2]"],
            open: ["codex[0]"],
            coverageRounds: [2, 3],
            decision: "majority",
          }),
        })
      )
    );

    assert.match(
      majority,
      /^- Open coverage slots: codex\[0\]; reduced coverage accepted under the majority rule \(2 of 3 target slots completed\)$/mu
    );
    assert.match(
      majority,
      /^- \*\*Round 1\*\*: 0 findings — \[full findings\]\(.+\)$/mu
    );
    assert.doesNotMatch(majority, /<details>/u);
    assert.match(majority, /^- Coverage rounds: 2, 3$/mu);

    const overridden = findings(
      renderWalkthrough(
        view({
          coverage: coverage({
            open: ["agy[3]"],
            overridden: [
              { slot: "codex[0]", quote: "ship it | <!-- x -->", seq: 9 },
            ],
            coverageRounds: [2],
            decision: "user",
          }),
        })
      )
    );

    assert.match(overridden, /^- Open coverage slots: agy\[3\]$/mu);
    assert.doesNotMatch(overridden, /majority/u);
    assert.match(
      overridden,
      /^- Coverage override: codex\[0\] at seq 9; user quote: ship it \| &lt;!-- x --&gt;$/mu
    );
  }

  // walkthrough reports coverage unreadable state and nothing when no slot failed
  {
    assert.match(
      findings(renderWalkthrough(view({ coverage: "unreadable" }))),
      /^- Coverage state unreadable$/mu
    );
    const plain = renderWalkthrough(view());
    assert.equal(renderWalkthrough(view({ coverage: coverage() })), plain);
    assert.doesNotMatch(plain, /overage/u);
  }
});

const linkFixture = () =>
  view({
    repositoryRoot: "/repo",
    designPath: "designs/report.design.md",
    designHash: `sha256:${"c".repeat(64)}`,
    glance: {
      what: "Delivered.",
      how: "Copied explanation should disappear.",
      visuals: "Plan diagram content. ".repeat(30),
    },
    tasks: [1, 2, 3].map((n) => ({
      id: `T${n}`,
      title: "Path bytes",
      outcome: `Outcome ${n}`,
      behaviour: [
        `Copied behaviour ${n} with detailed explanation. `.repeat(8),
      ],
    })),
  });

test("walkthrough links governing artifacts instead of restating them", () => {
  const rendered = renderWalkthrough(linkFixture(), "/sessions/run");

  for (const expected of [
    "[spec](../../repo/spec/report.spec.md)",
    "[plan](../../repo/plans/report.plan.md)",
    "[design](../../repo/designs/report.design.md)",
    "[plan visuals](../../repo/plans/report.plan.md#at-a-glance)",
    "| [T1 — Path bytes](../../repo/plans/report.plan.md#t1--path-bytes) | Outcome 1 | 0 |",
    "[spec/report.spec.md](../../repo/spec/report.spec.md)",
    "[designs/report.design.md](../../repo/designs/report.design.md)",
  ]) {
    assert.ok(rendered.includes(expected), expected);
  }

  assert.doesNotMatch(
    rendered,
    /Copied explanation|Copied behaviour|Plan diagram content/u
  );

  const noDesign = renderWalkthrough(
    view({
      repositoryRoot: "/repo",
      glance: { what: "Done", how: "", visuals: "" },
      visuals: "Design visual",
    }),
    "/sessions/run"
  );

  assert.doesNotMatch(noDesign, /\[design\]\(/u);

  const replacement = renderWalkthrough(
    view({
      focus: { visual: "Replacement visual" },
      glance: { what: "Done", how: "", visuals: "Original visual" },
    })
  );

  assert.match(replacement, /Replacement visual/u);
  assert.doesNotMatch(replacement, /Original visual/u);

  const designVisual = renderWalkthrough(
    view({
      designPath: "designs/report.design.md",
      visuals: "Design visual",
      glance: { what: "Done", how: "", visuals: "" },
    })
  );

  assert.match(
    designVisual,
    /\[design visuals\]\(designs\/report.design.md#at-a-glance\)/u
  );
});

test("walkthrough fixture render stays below its pre-link byte size", () => {
  const bytes = Buffer.byteLength(
    renderWalkthrough(linkFixture(), "/sessions/run")
  );

  assert.ok(bytes < 2910, `render bytes: ${bytes}`);
});

// SECTION: proof section
const HEAD = "0123abcd".repeat(5);

const proof = (overrides: Partial<ProofView> = {}): ProofView => ({
  outcome: "partial",
  cycle: 2,
  head: HEAD,
  reason: "exercised",
  reports: [],
  rechecks: [],
  artifacts: [],
  rows: [],
  limits: [],
  concerns: [],
  warnings: [],
  laterNoOps: [],
  fixes: [],
  cycles: [],
  ...overrides,
});

const claimRow = (overrides: Partial<ClaimRow> = {}): ClaimRow => ({
  id: "A1",
  req: "REQ-1",
  claim: "Login reaches dashboard",
  grade: "observed",
  cycle: 2,
  evidence: [],
  source: [],
  action: "submit form",
  observed: "dashboard shown",
  ...overrides,
});

// A row without action and observed text, as a stored row that gives a reason or an issue holds it.
const bareRow = (overrides: Partial<ClaimRow>): ClaimRow => ({
  id: "A1",
  req: "REQ-1",
  claim: "Login reaches dashboard",
  grade: "observed",
  cycle: 2,
  evidence: [],
  source: [],
  ...overrides,
});

const proofSection = (value: ProofView | undefined) =>
  section(
    renderWalkthrough(view(value ? { runtimeProof: value } : {})),
    "## Verification & Runtime Proof",
    "## Deviations & Follow-ups"
  );

// The data rows of the claim table, in stored order.
const proofRows = (...rows: ClaimRow[]) =>
  proofSection(proof({ rows }))
    .split("\n")
    .filter((text) => text.startsWith("| "))
    .slice(2);

// A table row splits on pipes that no backslash escapes.
const cellCount = (text: string) => text.split(/(?<!\\)\|/u).length - 2;

test("proof section renders the header, claim table, limits and fix lines in order", () => {
  const rendered = proofSection(
    proof({
      dirty: true,
      spec: { path: "docs/x.spec.md", hash: `sha256:${"c".repeat(64)}` },
      report: "verification/report.txt",
      artifacts: ["verification/2/a.json"],
      rows: [
        claimRow({
          evidence: ["verification/2/login.png", "verification/2/dash.png"],
        }),
        bareRow({
          id: "A2",
          req: "REQ-3",
          claim: "Rule text present",
          grade: "inspected",
          cycle: 1,
          source: ["skills/x.md:41-41"],
        }),
        bareRow({
          id: "A2.1",
          added: true,
          req: "REQ-4",
          claim: "Paid call",
          grade: "not proved",
          reason: "declined by user",
        }),
        bareRow({
          id: "A3",
          req: "REQ-5",
          claim: "Export works",
          grade: "failed",
          issue: "2:V1",
        }),
      ],
      limits: [{ cycle: 1, text: "no browser tooling for REQ-5" }],
      fixes: [
        {
          commit: "f".repeat(40),
          reason: "repair",
          state: "re-checked",
          cycle: 2,
        },
        { commit: "e".repeat(40), reason: "late", state: "unaddressed" },
      ],
    })
  );

  assert.equal(
    rendered,
    [
      "## Verification & Runtime Proof",
      "",
      "- **Status:** exceptions recorded",
      "- **Outcome:** partial (cycle 2)",
      "- **Reason:** exercised",
      "- **How it was tested:**",
      "  - Runtime claims (4): observed 1 · inspected 1 · not proved 1 · failed 1",
      "  - Coverage limits: 1 recorded, see Limits & warnings",
      "- **Failed claims:**",
      "  - A3 (REQ-5): Export works — 2:V1",
      "",
      "<details open>",
      "<summary>Claims (4)</summary>",
      "",
      "| ID | REQ | Claim | Grade | Detail | Cycle | Evidence | Source |",
      "| --- | --- | --- | --- | --- | --- | --- | --- |",
      "| A1 | REQ-1 | Login reaches dashboard | observed | submit form → dashboard shown | 2 | [login.png](verification/2/login.png) [dash.png](verification/2/dash.png) |  |",
      "| A2 | REQ-3 | Rule text present | inspected |  | 1 |  | `skills/x.md:41-41` |",
      "| A2.1 (added) | REQ-4 | Paid call | not proved | declined by user | 2 |  |  |",
      "| A3 | REQ-5 | Export works | failed | 2:V1 | 2 |  |  |",
      "",
      "</details>",
      "",
      "<details>",
      "<summary>Evidence screenshots (2)</summary>",
      "",
      "- A1: ![login.png](verification/2/login.png)",
      "- A1: ![dash.png](verification/2/dash.png)",
      "",
      "</details>",
      "",
      "<details>",
      "<summary>Limits & warnings</summary>",
      "",
      "- Limit, cycle 1: no browser tooling for REQ-5",
      "",
      "</details>",
      "",
      "<details>",
      "<summary>Fixes & no-ops</summary>",
      "",
      `- Fix \`${"e".repeat(40)}\`: late — unaddressed`,
      `- Fix \`${"f".repeat(40)}\`: repair — re-checked in cycle 2`,
      "",
      "</details>",
      "",
      "<details>",
      "<summary>Run metadata</summary>",
      "",
      `- **HEAD:** \`${HEAD}\` plus uncommitted changes`,
      `- **Spec:** \`docs/x.spec.md\` · sha256:${"c".repeat(12)}`,
      "- **Report:** [verification/report.txt](verification/report.txt)",
      "",
      "</details>",
      "",
      "<details>",
      "<summary>Artifacts (1)</summary>",
      "",
      "- [verification/2/a.json](verification/2/a.json)",
      "",
      "</details>",
      "",
      "",
    ].join("\n")
  );
});

test("cycle metrics: proof section renders one line per cycle after the header and omits the block without cycles", () => {
  const rendered = proofSection(
    proof({
      report: "verification/report.txt",
      cycles: [
        { cycle: 1, span: { ms: 724_000 }, verifiers: 1, briefs: 2 },
        { cycle: 2, span: "no verifier launched", verifiers: 0, briefs: 0 },
        { cycle: 3, span: "start not recorded", verifiers: 1, briefs: 0 },
        { cycle: 4, span: "pending", verifiers: 0, briefs: 1 },
      ],
    })
  );

  assert.ok(
    rendered.includes(
      [
        "- **Report:** [verification/report.txt](verification/report.txt)",
        "- **Cycles:**",
        "  - cycle 1: 12m 4s · verifiers returned 1 · briefs rendered 2",
        "  - cycle 2: no verifier launched · verifiers returned 0 · briefs rendered 0",
        "  - cycle 3: start not recorded · verifiers returned 1 · briefs rendered 0",
        "  - cycle 4: pending · verifiers returned 0 · briefs rendered 1",
        "",
      ].join("\n")
    ),
    rendered
  );
  assert.ok(!proofSection(proof()).includes("- **Cycles:**"));
});

test("proof section links every cycle and lane report besides the proof report", () => {
  const rendered = proofSection(
    proof({
      report: "verification/2/report.txt",
      reports: [
        "verification/1/report.txt",
        "verification/2/lane-1/report.txt",
        "verification/2/lane-2/report.txt",
      ],
    })
  );

  assert.ok(
    rendered.includes(
      [
        "- **Report:** [verification/2/report.txt](verification/2/report.txt)",
        "- **Reports:**",
        "  - [verification/1/report.txt](verification/1/report.txt)",
        "  - [verification/2/lane-1/report.txt](verification/2/lane-1/report.txt)",
        "  - [verification/2/lane-2/report.txt](verification/2/lane-2/report.txt)",
      ].join("\n")
    ),
    rendered
  );
  assert.ok(!proofSection(proof()).includes("- **Reports:**"));
});

test("proof section lists each open re-check with its cycle, head and reason", () => {
  const rendered = proofSection(
    proof({
      rechecks: [
        { cycle: 3, head: HEAD, reason: "repair changed *behaviour*" },
      ],
    })
  );

  assert.ok(
    rendered.includes(
      [
        "- **Re-check open:**",
        `  - cycle 3 at \`${HEAD}\`: repair changed \\*behaviour\\*`,
      ].join("\n")
    ),
    rendered
  );
  assert.ok(!proofSection(proof()).includes("Re-check open"));
});

test("proof section details a tested row by its check output when it has no action or observation", () => {
  const rows = proofRows(
    bareRow({
      grade: "tested",
      evidence: [".state/evidence/unit.txt", ".state/evidence/e2e.txt"],
    }),
    claimRow({
      id: "A2",
      grade: "tested",
      evidence: [".state/evidence/unit.txt"],
    })
  );

  assert.match(rows[0] ?? "", /\| tested \| ran unit\.txt, e2e\.txt \| 2 \|/u);
  assert.match(
    rows[1] ?? "",
    /\| tested \| submit form → dashboard shown \| 2 \|/u
  );
});

test("proof section renders each late fix state and escapes its reason and rationale", () => {
  const rendered = proofSection(
    proof({
      fixes: [
        {
          commit: "a".repeat(40),
          reason: "see [x](https://example.com) | cell",
          state: "unaffected",
          rationale: "docs only [y](https://example.com) | cell",
        },
        { commit: "b".repeat(40), reason: "repair", state: "unaddressed" },
        {
          commit: "c".repeat(40),
          reason: "repair",
          state: "re-checked",
          cycle: 3,
        },
      ],
    })
  );

  const lines = rendered.split("\n").filter((text) => text.startsWith("- Fix"));

  // An unaddressed fix leads the fold ahead of the settled fixes, and none shows outside a fold.
  const outside = rendered.slice(0, rendered.indexOf("<details"));

  assert.doesNotMatch(outside, /Fix/u);
  assert.ok(
    rendered.indexOf(lines[0] ?? "") >
      rendered.indexOf("<summary>Fixes & no-ops</summary>")
  );
  assert.deepEqual(
    [lines[0], lines[2]],
    [
      `- Fix \`${"b".repeat(40)}\`: repair — unaddressed`,
      `- Fix \`${"c".repeat(40)}\`: repair — re-checked in cycle 3`,
    ]
  );
  assert.match(lines[1] ?? "", /^- Fix `a{40}`: .+ — unaffected: .+$/u);
  assert.ok(rendered.includes("<summary>Fixes & no-ops</summary>"));
  assert.doesNotMatch(rendered, /(?<!\\)\]\(https:/u);
});

// The opening tag of the claim block, or undefined without one.
const claimsTag = (rows: ClaimRow[]) => {
  const lines = proofSection(proof({ rows })).split("\n");

  return lines[
    lines.findIndex((text) => text.startsWith("<summary>Claims")) - 1
  ];
};

test("proof section counts every grade, whatever the stored order", () => {
  const rendered = proofSection(
    proof({
      rows: [
        bareRow({ id: "A0", grade: "observed" }),
        bareRow({ id: "A1", grade: "tested" }),
        bareRow({ id: "A6", grade: "inspected" }),
        bareRow({ id: "A7", grade: "failed", issue: "2:V1" }),
        bareRow({ id: "A2", grade: "not proved", reason: "owed" }),
        bareRow({ id: "A3", grade: "tested" }),
        bareRow({ id: "A4", grade: "not proved", reason: "owed" }),
        bareRow({ id: "A5", grade: "not proved", reason: "owed" }),
      ],
    })
  );

  assert.ok(
    rendered.includes(
      [
        "- **How it was tested:**",
        "  - Runtime claims (8): observed 1 · tested 2 · inspected 1 · not proved 3 · failed 1",
        "  - Coverage limits: none",
      ].join("\n")
    ),
    rendered
  );
  assert.ok(
    !rendered
      .slice(0, rendered.indexOf("<details"))
      .includes("Unproved claims"),
    "the unproved rows stay in the grade line and the Claims fold"
  );
});

test("proof section opens the claim block only for a failed row and folds screenshots apart", () => {
  assert.equal(
    claimsTag([
      claimRow({ evidence: ["verification/2/log.txt"] }),
      claimRow({ id: "A2", evidence: ["https://example.com/shot.png"] }),
    ]),
    "<details>"
  );
  assert.equal(
    claimsTag([bareRow({ grade: "failed", issue: "2:V1" })]),
    "<details open>"
  );

  const passing = proofSection(
    proof({ rows: [claimRow({ evidence: ["verification/2/shot.PNG"] })] })
  );

  assert.equal(
    claimsTag([claimRow({ evidence: ["verification/2/shot.PNG"] })]),
    "<details>"
  );
  assert.ok(passing.includes("<summary>Evidence screenshots (1)</summary>"));
  assert.ok(passing.includes("- A1: ![shot.PNG](verification/2/shot.PNG)"));
  assert.ok(passing.includes("| [shot.PNG](verification/2/shot.PNG) |"));
});

test("proof section states no claims or limits for an empty record and Not recorded without one", () => {
  assert.equal(
    proofSection(proof({ outcome: "no-op", cycle: 3 })),
    [
      "## Verification & Runtime Proof",
      "",
      "- **Status:** complete",
      "- **Outcome:** no-op (cycle 3)",
      "- **Reason:** exercised",
      "- **How it was tested:**",
      "  - Runtime claims: none recorded",
      "  - Coverage limits: none",
      "",
      "<details>",
      "<summary>Run metadata</summary>",
      "",
      `- **HEAD:** \`${HEAD}\``,
      "",
      "</details>",
      "",
      "",
    ].join("\n")
  );
  assert.equal(
    proofSection(undefined),
    "## Verification & Runtime Proof\n\n- **Status:** complete\n- **Runtime proof:** Not recorded.\n\n"
  );
});

test("proof section renders a summary file with the target line and the same body", () => {
  const rendered = renderVerificationSummary(proof({ rows: [claimRow()] }));

  assert.ok(
    rendered.startsWith(
      "# Verification summary\n\n- **Target:** other tree (working tree or named revision)\n- **Outcome:** partial (cycle 2)\n"
    )
  );
  assert.ok(rendered.includes("| A1 | REQ-1 | Login reaches dashboard |"));
  assert.ok(rendered.endsWith("\n"));
  assert.ok(!rendered.endsWith("\n\n"));
});

test("the verification summary file keeps raw run metadata inline instead of folding it", () => {
  const rendered = renderVerificationSummary(
    proof({
      spec: { path: "docs/x.spec.md", hash: `sha256:${"c".repeat(64)}` },
      report: "verification/report.txt",
      reports: ["verification/1/report.txt"],
      rechecks: [{ cycle: 3, head: HEAD, reason: "repair" }],
      cycles: [{ cycle: 1, span: "pending", verifiers: 0, briefs: 1 }],
    })
  );

  assert.ok(
    rendered.includes(
      [
        "- **Outcome:** partial (cycle 2)",
        `- **HEAD:** \`${HEAD}\``,
        "- **Reason:** exercised",
        `- **Spec:** \`docs/x.spec.md\` · sha256:${"c".repeat(12)}`,
        "- **Report:** [verification/report.txt](verification/report.txt)",
        "- **Reports:**",
        "  - [verification/1/report.txt](verification/1/report.txt)",
        "- **Cycles:**",
        "  - cycle 1: pending · verifiers returned 0 · briefs rendered 1",
        "- **How it was tested:**",
        "  - Runtime claims: none recorded",
        "  - Coverage limits: none",
        "- **Re-check open:**",
        `  - cycle 3 at \`${HEAD}\`: repair`,
      ].join("\n")
    ),
    rendered
  );
  // Another tree's record carries no plan checks, so the summary names no automated check.
  assert.doesNotMatch(rendered, /Checks run|Declared but not run/u);
  assert.doesNotMatch(rendered, /Run metadata/u);
});

// SECTION: proof images
test("proof images embed the image extensions in any case in the screenshots fold and link every other entry", () => {
  const rows = [
    claimRow({
      evidence: [
        "verification/2/a.png",
        "verification/2/B.JPEG",
        "verification/2/c.gif",
        "verification/2/d.webp",
        "verification/2/e.svg",
        "verification/2/f.jpg",
      ],
    }),
    claimRow({
      id: "A2",
      evidence: ["verification/2/log.txt", "https://example.com/shot.png"],
    }),
  ];

  const [images, links] = proofRows(...rows);

  // The claim table links every entry; only the screenshots fold embeds a session image.
  assert.ok(!defined(images).includes("!["));
  assert.ok(defined(images).includes("[B.JPEG](verification/2/B.JPEG)"));

  const fold = proofSection(proof({ rows }));

  assert.ok(fold.includes("<summary>Evidence screenshots (6)</summary>"));
  assert.equal(fold.match(/^- A1: !\[/gmu)?.length, 6);
  assert.ok(fold.includes("- A1: ![B.JPEG](verification/2/B.JPEG)"));
  assert.ok(!fold.includes("- A2:"));
  assert.ok(defined(links).includes("[log.txt](verification/2/log.txt)"));
  assert.ok(!defined(links).includes("!["));
  assert.ok(
    defined(links).includes(
      "[https://example.com/shot.png](https://example.com/shot.png)"
    )
  );
});

test("proof images encode session paths per segment and HTTPS entries in place", () => {
  const stored = "verification/2/a(1)#x[y].png";

  const [parens, closing, pipe, ampersand, entity] = proofRows(
    claimRow({ evidence: [stored] }),
    claimRow({ id: "A2", evidence: ["verification/2/a).png"] }),
    claimRow({ id: "A3", evidence: ["https://example.com/a|b.png"] }),
    claimRow({ id: "A4", evidence: ["https://example.com/?a=1&b=2"] }),
    claimRow({ id: "A5", evidence: ["https://example.com/?a=1&amp;b=2"] })
  );

  const destination = /\]\((?<path>verification[^)]*)\)/u.exec(defined(parens))
    ?.groups?.["path"];

  assert.equal(
    defined(destination).split("/").map(decodeURIComponent).join("/"),
    stored
  );
  assert.ok(defined(parens).includes(String.raw`[a(1)#x\[y\].png](`));
  assert.ok(
    proofSection(proof({ rows: [claimRow({ evidence: [stored] })] })).includes(
      String.raw`- A1: ![a(1)#x\[y\].png](`
    )
  );
  assert.ok(defined(closing).includes("(verification/2/a%29.png)"));
  assert.ok(defined(pipe).includes("(https://example.com/a%7Cb.png)"));
  assert.equal(cellCount(defined(pipe)), 8);
  assert.ok(defined(ampersand).includes("(https://example.com/?a=1&amp;b=2)"));
  assert.ok(defined(entity).includes("(https://example.com/?a=1&amp;amp;b=2)"));
});

test("proof images encode HTTPS control characters as UTF-8 escapes", () => {
  const [control, deleted, next] = proofRows(
    claimRow({ evidence: ["https://example.com/a\u0001b.png"] }),
    claimRow({ id: "A2", evidence: ["https://example.com/a\u007Fb.png"] }),
    claimRow({ id: "A3", evidence: ["https://example.com/a\u0085b.png"] })
  );

  assert.ok(defined(control).includes("(https://example.com/a%01b.png)"));
  assert.ok(defined(deleted).includes("(https://example.com/a%7Fb.png)"));
  assert.ok(defined(next).includes("(https://example.com/a%C2%85b.png)"));
});

test("proof images render a session path with a lone surrogate", () => {
  const [lone] = proofRows(
    claimRow({ evidence: ["verification/2/a\uD800.png"] })
  );

  assert.ok(defined(lone).includes("(verification/2/a%EF%BF%BD.png)"));
});

test("proof section strips terminal control sequences from record text and code text", () => {
  const text = proofSection(
    proof({
      spec: { path: "docs/\u001B[31mx.spec.md" },
      rows: [
        claimRow({
          claim:
            "a\u001B[31mred\u001B[0m \u001B]8;;https://example.com\u0007link\u001B]8;;\u0007\u0085z",
          source: ["src/\u001B]52;c;eA==\u0007a.ts:1"],
        }),
      ],
    })
  );

  assert.ok(text.includes("ared linkz"));
  assert.ok(text.includes("`docs/x.spec.md`"));
  assert.ok(text.includes("`src/a.ts:1`"));

  for (const control of ["\u001B", "\u0007", "\u0085"]) {
    assert.ok(!text.includes(control));
  }
});

test("proof images escape record text as plain text in every cell", () => {
  const [hostile] = proofRows(
    claimRow({
      id: "A1|B",
      req: "![x](https://example.com/p.png)",
      claim:
        "[x](https://example.com) <img src=x> a|b https://example.com/p.png",
      action: "![x](https://example.com/p.png)",
      observed: "<b>bold</b> | pipe",
      source: ["skills/a|b.md:1-2"],
    })
  );

  const text = defined(hostile);

  assert.ok(
    text.includes(String.raw`| A1\|B | \!\[x\](https://example.com/p.png) |`)
  );
  assert.ok(
    text.includes(
      String.raw`\[x\](https://example.com) \<img src=x\> a\|b https://example.com/p.png`
    )
  );
  assert.ok(
    text.includes(
      String.raw`\!\[x\](https://example.com/p.png) → \<b\>bold\</b\> \| pipe`
    )
  );
  assert.ok(text.includes("`skills/a\\|b.md:1-2`"));
  assert.equal(cellCount(text), 8);
  assert.ok(!/(?<!\\)!\[/u.test(text));
  assert.ok(!/(?<!\\)</u.test(text));
});

// SECTION: proof warnings
test("proof warnings list limits, concerns with dispositions, warnings and later no-op records", () => {
  const rendered = proofSection(
    proof({
      limits: [
        { cycle: 1, text: "no browser" },
        { cycle: 2, text: "![x](https://example.com/p.png) <img src=x> a|b" },
      ],
      concerns: [
        {
          id: "C1",
          cycle: 2,
          questions: "claim A2 cannot fail",
          evidence: "check.json.",
          alternative: "grade by exit code",
          disposition: { ruling: "accepted", rationale: "agreed" },
        },
        {
          id: "C2",
          cycle: 2,
          questions: "lane overlap?",
          evidence: "none",
          alternative: "one lane...",
        },
      ],
      warnings: ["REQ-6 has no row (gap)", "spec my_spec.md cannot be read"],
      laterNoOps: [{ cycle: 3, reason: "no verifier launched" }],
    })
  );

  assert.ok(
    rendered.includes(
      [
        "- **Unresolved concerns:**",
        "  - C2 (cycle 2): lane overlap? Evidence: none. Alternative: one lane... Disposition: none",
        "",
        "<details>",
        "<summary>Limits & warnings</summary>",
        "",
        "- Limit, cycle 1: no browser",
        String.raw`- Limit, cycle 2: \!\[x\](https://example.com/p.png) \<img src=x\> a|b`,
        "- Warning: REQ-6 has no row (gap)",
        String.raw`- Warning: spec my\_spec.md cannot be read`,
        "",
        "</details>",
        "",
        "<details>",
        "<summary>Concerns</summary>",
        "",
        "- C1 (cycle 2): claim A2 cannot fail. Evidence: check.json. Alternative: grade by exit code. Disposition: accepted — agreed",
        "",
        "</details>",
        "",
        "<details>",
        "<summary>Fixes & no-ops</summary>",
        "",
        "- No-op, cycle 3: no verifier launched",
      ].join("\n")
    ),
    rendered
  );
});

test("renderWalkthrough keeps source and no-op provenance in the appendix behind the short delivery line", () => {
  const noGlance = { what: "", how: "The renderer copies.", visuals: "" };
  const landed = renderWalkthrough(view({ glance: noGlance }));

  assert.ok(
    landed.includes(
      "- Integration: source 123456abcdef7890 · commit fedcba987654321000 · branch main"
    ),
    landed
  );

  const held = renderWalkthrough(
    view({
      glance: noGlance,
      delivered: {
        integrated: 2,
        total: 2,
        source: "123456abcdef7890",
        commit: "0123456789abcdef00",
        noop: true,
        branch: "main",
        ref: "refs/dispatch/x/delivered-source",
      },
    })
  );

  assert.ok(held.includes("\n- **Delivery:** main · 0123456789ab\n"), held);
  assert.ok(
    held.includes("source 123456abcdef7890 · held by 0123456789abcdef00"),
    held
  );
});

test("walkthrough shows each orchestrator inspection with its ruling evidence and counts it as satisfied", () => {
  const rendered = renderWalkthrough(
    view({
      statuses: [
        { criterion: "SC1", state: "verified", evidence: "evidence/sc1.json" },
        {
          criterion: "SC2",
          state: "inspected",
          seq: 4,
          evidence: "read evidence/sc2.md | cell",
        },
      ],
    })
  );

  assert.match(rendered, /2\/2 criteria satisfied/u);
  assert.match(
    rendered,
    /\(verified 1 · inspected 1 · manual 0 · waived 0 · missing 0\)/u
  );
  assert.match(rendered, /- \*\*Status:\*\* complete/u);

  assert.equal(
    section(rendered, "- **Inspected (1):**", "- **Runtime proof:**").trim(),
    String.raw`- **Inspected (1):**
  - SC2 · Orchestrator ruling: read evidence/sc2.md \| cell`
  );

  const focus = section(rendered, "## Review Focus", "## Behaviour Changes")
    .trim()
    .split("\n")
    .filter((row) => row.trimStart().startsWith("- "));

  assert.equal(focus.length, 2);
  assert.match(
    defined(focus[0]),
    /^- \*\*Merge risk:\*\* med · .*all criteria are satisfied\.$/u
  );
  assert.equal(
    focus[1],
    "  - Orchestrator inspection of criterion SC2 — see Verification & Runtime Proof"
  );
});

test("walkthrough opens review focus with the merge risk, its reason and the runtime signals", () => {
  const clean = section(
    renderWalkthrough(
      view({ risk: "high", riskReason: "touches the report writer" })
    ),
    "## Review Focus",
    "## Behaviour Changes"
  );

  assert.match(
    clean,
    /^- \*\*Merge risk:\*\* high — touches the report writer · Delivery matched the plan/mu
  );

  const focus = section(
    renderWalkthrough(
      view({
        risk: "med",
        riskReason: "new proof layout",
        focus: {
          bullets: [{ text: "Read the proof.", evidence: "notes/proof.md" }],
        },
        runtimeProof: proof({
          rows: [
            bareRow({ id: "A1", grade: "failed", issue: "2:V1" }),
            bareRow({ id: "A2", grade: "not proved", reason: "owed" }),
            claimRow({ id: "A3" }),
          ],
          limits: [{ cycle: 1, text: "no browser" }],
          rechecks: [{ cycle: 3, head: HEAD, reason: "repair" }],
          concerns: [
            {
              id: "C1",
              cycle: 2,
              questions: "q",
              evidence: "e",
              alternative: "a",
            },
            {
              id: "C2",
              cycle: 2,
              questions: "q",
              evidence: "e",
              alternative: "a",
              disposition: { ruling: "accepted", rationale: "ok" },
            },
          ],
          fixes: [
            { commit: "e".repeat(40), reason: "late", state: "unaddressed" },
            { commit: "f".repeat(40), reason: "done", state: "re-checked" },
          ],
        }),
      })
    ),
    "## Review Focus",
    "## Behaviour Changes"
  );

  const tail = " — see Verification & Runtime Proof";

  assert.deepEqual(
    focus.split("\n").filter((row) => row.trimStart().startsWith("- ")),
    [
      "- **Merge risk:** med — new proof layout",
      `  - Failed claim A1${tail}`,
      `  - Unproved claim A2${tail}`,
      `  - Unresolved concern C1${tail}`,
      `  - Open re-check of cycle 3${tail}`,
      `  - Unaddressed fix eeeeeeeeeeee${tail}`,
      `  - Runtime limits recorded (1)${tail}`,
      "- Read the proof. — Evidence: [notes/proof.md](notes/proof.md)",
    ]
  );
});

test("walkthrough states how it was tested from status-backed checks and keeps unrun checks out of the executed list", () => {
  const rendered = renderWalkthrough(
    view({
      statuses: [
        { criterion: "SC1", state: "verified", evidence: "e/sc1.json" },
        { criterion: "SC2", state: "inspected", seq: 3, evidence: "read it" },
        { criterion: "SC3", state: "waived", reason: "r", quote: "q" },
        { criterion: "SC4", state: "missing" },
      ],
      verificationContext: {
        seams: ["tests/unit/report.test.ts"],
        executedChecks: ["SC1: node check-1.js", "node contract.js"],
        inspectedChecks: ["SC2"],
        declaredUnrunChecks: ["SC3 (waived): node check-3.js", "SC4 (missing)"],
      },
      testCleanup: {
        from: "1111111111111111",
        trees: {},
        removed: [],
        deleted: 1,
        merged: 0,
      },
      runtimeProof: proof({ rows: [claimRow()] }),
    })
  );

  const verification = section(
    rendered,
    "## Verification & Runtime Proof",
    "## Deviations & Follow-ups"
  );

  const tested = section(
    verification,
    "- **How it was tested:**",
    "\n<details"
  );

  assert.equal(
    tested.trim(),
    [
      "- **How it was tested:**",
      "  - Checks run (2): `SC1: node check-1.js` · `node contract.js`",
      "  - Orchestrator inspection, no command run (1): `SC2`",
      "  - Declared but not run (2): `SC3 (waived): node check-3.js` · `SC4 (missing)`",
      "  - Test seams: tests/unit/report.test.ts",
      "  - Runtime claims (1): observed 1 · not proved 0 · failed 0",
      "  - Coverage limits: none",
    ].join("\n")
  );
});

test("walkthrough renders the findings summary and per-round folds at the section top level", () => {
  const rendered = renderWalkthrough(
    view({
      reviewRows: [
        {
          review: "review-alpha",
          id: "R1-F001",
          round: 1,
          severity: "SHOULD",
          ruling: "accepted" as const,
          rationale: "fixed",
        },
        {
          review: "review-alpha",
          id: "R2-F001",
          round: 2,
          severity: "MUST",
          ruling: null,
          rationale: "",
        },
      ],
      reviewRounds: [1, 2].map((round) => ({
        review: "review-alpha",
        round,
        findings: 1,
        path: `review/round-${round}/findings.json`,
      })),
      coverage: "unreadable",
    })
  );

  const body = findings(rendered);

  assert.match(
    body,
    /^## Review Findings & Resolutions\n\n2 findings across 2 rounds \(1 open\)\n\n- Coverage state unreadable\n\n- \*\*Round 1\*\*: /u
  );
  assert.ok(
    body.includes("  <details>\n  <summary>Round 1 details (1)</summary>")
  );
  assert.ok(
    body.includes("  <details open>\n  <summary>Round 2 details (1)</summary>")
  );
  assert.doesNotMatch(body, /Findings table|^<details>/mu);
});

test("walkthrough keeps an open exception ahead of an inspection and drops the delivery-matched statement", () => {
  const focus = section(
    renderWalkthrough(
      view({
        statuses: [
          { criterion: "SC1", state: "inspected", seq: 2, evidence: "read" },
          { criterion: "SC2", state: "missing" },
        ],
      })
    ),
    "## Review Focus",
    "## Behaviour Changes"
  );

  assert.doesNotMatch(focus, /Delivery matched/u);
  assert.ok(
    focus.indexOf("Missing criterion SC2") <
      focus.indexOf("Orchestrator inspection of criterion SC1")
  );
});

test("walkthrough without an inspection keeps the counts line and sections of earlier output", () => {
  const rendered = renderWalkthrough(
    view({
      statuses: [{ criterion: "SC1", state: "verified", evidence: "e.json" }],
    })
  );

  assert.match(rendered, /\(verified 1 · manual 0 · waived 0 · missing 0\)/u);
  assert.doesNotMatch(rendered, /nspect/u);
});
