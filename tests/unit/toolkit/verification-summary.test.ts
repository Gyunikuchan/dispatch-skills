import assert from "node:assert/strict";
import { test } from "node:test";

import type { ClaimRow } from "../../../skills/dispatch/scripts/toolkit/domain/types.ts";
import type { ProofView } from "../../../skills/dispatch/scripts/toolkit/proof-view.ts";
import { renderVerificationSummary } from "../../../skills/dispatch/scripts/toolkit/verification-summary.ts";
import { defined } from "../../helpers/guards.ts";

const HEAD = "0123abcd".repeat(5);

const proof = (overrides: Partial<ProofView> = {}): ProofView => ({
  outcome: "partial",
  cycle: 2,
  head: HEAD,
  reason: "exercised",
  reports: [],
  artifacts: [],
  rows: [],
  limits: [],
  concerns: [],
  laterNoOps: [],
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

const proofSection = (value: ProofView, warnings: readonly string[] = []) =>
  renderVerificationSummary(value, warnings);

const proofRows = (...rows: ClaimRow[]) =>
  proofSection(proof({ rows }))
    .split("\n")
    .filter((text) => text.startsWith("| "))
    .slice(2);

// A table row splits on pipes that no backslash escapes.
const cellCount = (text: string) => text.split(/(?<!\\)\|/u).length - 2;

test("proof section renders the header, claim table and limits in order", () => {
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
    })
  );

  assert.equal(
    rendered,
    [
      "# Verification summary",
      "",
      "- **Target:** other tree (working tree or named revision)",
      "- **Outcome:** partial (cycle 2)",
      `- **HEAD:** \`${HEAD}\` plus uncommitted changes`,
      "- **Reason:** exercised",
      `- **Spec:** \`docs/x.spec.md\` · sha256:${"c".repeat(12)}`,
      "- **Report:** [verification/report.txt](verification/report.txt)",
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
      "| A2.1 | REQ-4 | Paid call | not proved | declined by user | 2 |  |  |",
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
      "<summary>Artifacts (1)</summary>",
      "",
      "- [verification/2/a.json](verification/2/a.json)",
      "",
      "</details>",
      "",
    ].join("\n")
  );
});

test("cycle metrics: proof section renders one line per cycle after the header", () => {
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
        "  - cycle 1: 12m 4s · reports returned 1 · briefs rendered 2",
        "  - cycle 2: no verifier launched · reports returned 0 · briefs rendered 0",
        "  - cycle 3: start not recorded · reports returned 1 · briefs rendered 0",
        "  - cycle 4: pending · reports returned 0 · briefs rendered 1",
        "",
      ].join("\n")
    ),
    rendered
  );
});

test("proof section links every report besides the proof report", () => {
  const rendered = proofSection(
    proof({
      report: "verification/2/report.txt",
      reports: ["verification/1/report.txt", "verification/3/report.txt"],
    })
  );

  assert.ok(
    rendered.includes(
      [
        "- **Report:** [verification/2/report.txt](verification/2/report.txt)",
        "- **Reports:**",
        "  - [verification/1/report.txt](verification/1/report.txt)",
        "  - [verification/3/report.txt](verification/3/report.txt)",
      ].join("\n")
    ),
    rendered
  );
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
        bareRow({ id: "A1", grade: "failed", issue: "2:V1" }),
        bareRow({ id: "A2", grade: "tested" }),
        bareRow({ id: "A3", grade: "not proved", reason: "owed" }),
        bareRow({ id: "A4", grade: "observed" }),
        bareRow({ id: "A5", grade: "inspected" }),
        bareRow({ id: "A6", grade: "tested" }),
      ],
    })
  );

  assert.ok(
    rendered.includes(
      "  - Runtime claims (6): observed 1 · tested 2 · inspected 1 · not proved 1 · failed 1\n"
    ),
    rendered
  );
});

test("proof section opens the claim block only for a failed row", () => {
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
});

test("proof section states no claims or limits for an empty record", () => {
  assert.equal(
    proofSection(proof({ outcome: "no-op", cycle: 3 })),
    [
      "# Verification summary",
      "",
      "- **Target:** other tree (working tree or named revision)",
      "- **Outcome:** no-op (cycle 3)",
      `- **HEAD:** \`${HEAD}\``,
      "- **Reason:** exercised",
      "- **How it was tested:**",
      "  - Runtime claims: none recorded",
      "  - Coverage limits: none",
      "",
    ].join("\n")
  );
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
      spec: {
        path: "docs/\u001B[31mx.spec.md",
        hash: `sha256:${"a".repeat(64)}`,
      },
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
      laterNoOps: [{ cycle: 3, reason: "no verifier launched" }],
    }),
    ["REQ-6 has no row (gap)", "spec my_spec.md has no readable REQ list"]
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
        String.raw`- Warning: spec my\_spec.md has no readable REQ list`,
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
        "<summary>Later no-ops</summary>",
        "",
        "- No-op, cycle 3: no verifier launched",
      ].join("\n")
    ),
    rendered
  );
});
