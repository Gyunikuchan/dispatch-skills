import assert from "node:assert/strict";
import { test } from "node:test";

import { parseSpec } from "../../../../skills/dispatch/scripts/toolkit/domain/spec.ts";
import { defined } from "../../../helpers/guards.ts";

const section = (heading: string, body: string) => `## ${heading}\n${body}\n`;

const REQS =
  "### REQ-1 — Lint specs\n- Acceptance: lint runs.\n\n### REQ-2 — Name IDs\nSee SC1 and T2 in the plan.\n- Acceptance: IDs parse.\n";

const DECS = "### DEC-1 — Format (user)\n- Choice: hybrid\n";

const spec = (
  parts: Partial<Record<string, string | null>> = {},
  order?: readonly string[]
) => {
  const bodies = new Map<string, string | null>(
    Object.entries({
      "At a Glance": "- Specs explain the work.",
      "Intent & Problem": "Why.",
      Background: "Facts.",
      Requirements: REQS,
      "Non-goals": "- none",
      "Open Questions": "- none",
      Decisions: DECS,
      Constraints: "- portable",
      "Discussion Record": "- agreed",
      ...parts,
    })
  );

  const headings = order ?? [...bodies.keys()];

  return `# Spec\n\n> **Status:** draft\n\n${headings
    .filter((h) => bodies.get(h) !== null && bodies.get(h) !== undefined)
    .map((h) => section(h, bodies.get(h) ?? ""))
    .join("\n")}`;
};

const codes = (source: string) => {
  const result = parseSpec(source);

  return [
    ...(result.ok ? [] : defined(result.defects)),
    ...result.warnings,
  ].map((d) => d.code);
};

test("spec lint requires every template section", () => {
  assert.ok(parseSpec(spec()).ok);

  const incomplete = spec({
    Background: null,
    Decisions: null,
    "Discussion Record": null,
    "Open Questions": null,
  });

  assert.deepEqual(codes(incomplete), [
    "missing-section",
    "missing-section",
    "missing-section",
    "missing-section",
  ]);

  assert.deepEqual(codes(spec({ Constraints: null })), ["missing-section"]);
});

test("spec lint: section order reports an out-of-order section", () => {
  const order = [
    "At a Glance",
    "Intent & Problem",
    "Requirements",
    "Background",
    "Non-goals",
    "Open Questions",
    "Decisions",
    "Constraints",
    "Discussion Record",
  ];

  assert.deepEqual(codes(spec({}, order)), ["section-order"]);
});

test("spec lint: ids are returned in order", () => {
  const result = parseSpec(spec());
  assert.ok(result.ok);
  assert.deepEqual(defined(result.spec).reqIds, ["REQ-1", "REQ-2"]);
  assert.deepEqual(defined(result.spec).decIds, ["DEC-1"]);
});

test("spec lint: validates id forms and ignores prose mentions", () => {
  assert.deepEqual(
    codes(
      spec({
        Requirements:
          "### REQ-1 — A\n- Acceptance: a\n### REQ-3 — B\n- Acceptance: b\n",
      })
    ),
    ["id-sequence"]
  );
  assert.deepEqual(
    codes(spec({ Decisions: "### DEC-1 — A\n### DEC-1 — B\n" })),
    ["id-sequence"]
  );
  assert.deepEqual(
    codes(
      spec({ Requirements: `${REQS}### Requirement three\n- Acceptance: c\n` })
    ),
    ["malformed-id"]
  );
  assert.deepEqual(
    codes(spec({ Decisions: `${DECS}### REQ-2 — misplaced\n` })),
    ["malformed-id"]
  );

  for (const id of ["T1", "SC2", "I01", "R1", "R1-F2"]) {
    assert.deepEqual(
      codes(
        spec({ Requirements: `${REQS}### ${id} — Collides\n- Acceptance: c\n` })
      ),
      ["colliding-id"],
      id
    );
  }

  assert.deepEqual(codes(spec({ Decisions: `${DECS}### T1 — Collides\n` })), [
    "colliding-id",
  ]);
  assert.ok(
    parseSpec(spec({ "Intent & Problem": "Cites SC1, T2, I01, and R1-F1." })).ok
  );
});

test("spec lint: requirements require ID and acceptance bullet", () => {
  assert.deepEqual(codes(spec({ Requirements: "Nothing yet." })), [
    "missing-requirement",
  ]);
  assert.deepEqual(
    codes(spec({ Requirements: "### REQ-1 — A\nNo check.\n" })),
    ["missing-acceptance"]
  );
});

test("spec lint reports invalid IDs, missing acceptance, and malformed headings in duplicated sections", () => {
  const source = `${spec()}\n## Requirements\n### T9 — Shadow\n- Acceptance: hidden.\n\n### REQ-3 — Unchecked\nNo check.\n`;
  const result = parseSpec(source);
  assert.ok(!result.ok);

  const found: string[] = [...defined(result.defects), ...result.warnings].map(
    (d) => d.code
  );

  for (const code of [
    "duplicate-section",
    "colliding-id",
    "missing-acceptance",
  ]) {
    assert.ok(found.includes(code), `${code} in ${found.join(",")}`);
  }

  assert.ok(
    result.warnings.some(
      (d) => d.code === "missing-acceptance" && d.message.startsWith("REQ-3 ")
    )
  );

  const decSource = `${spec()}\n## Decisions\n### Decision two\n- Choice: x\n`;
  const foundDec = codes(decSource);
  assert.ok(foundDec.includes("duplicate-section"), foundDec.join(","));
  assert.ok(foundDec.includes("malformed-id"), foundDec.join(","));
});

test("spec human layout: At a Glance is required first and long paragraphs warn", () => {
  const missing = parseSpec(spec({ "At a Glance": null }));
  assert.ok(missing.ok);
  assert.ok(
    missing.warnings.some(
      (item) =>
        item.code === "missing-section" &&
        item.message.includes("## At a Glance") &&
        item.severity === "warning"
    )
  );

  const moved = spec()
    .replace("## At a Glance\n- Specs explain the work.\n", "")
    .replace(
      "## Background",
      "## At a Glance\n- Specs explain the work.\n\n## Background"
    );

  const reordered = parseSpec(moved);
  assert.ok(reordered.ok);
  assert.ok(
    reordered.warnings.some(
      (item) => item.code === "section-order" && item.severity === "warning"
    )
  );
  const source = spec({ Background: new Array(61).fill("word").join(" ") });
  const long = parseSpec(source);
  assert.ok(long.ok);
  assert.deepEqual(
    long.warnings
      .filter((item) => item.code === "long-paragraph")
      .map((item) => [item.line, item.severity]),
    [
      [
        source.split("\n").findIndex((line) => line.startsWith("word ")) + 1,
        "warning",
      ],
    ]
  );
  assert.deepEqual(defined(long.spec).reqIds, ["REQ-1", "REQ-2"]);
});

const warningLines = (source: string, code: string) =>
  parseSpec(source)
    .warnings.filter((item) => item.code === code)
    .map((item) => [item.line, item.severity]);

test("spec parser enforces fresh-reader order, labeled details, and diagram summaries", () => {
  assert.deepEqual(codes(spec()), []);

  const legacy = [
    "At a Glance",
    "Intent & Problem",
    "Background",
    "Requirements",
    "Non-goals",
    "Constraints",
    "Decisions",
    "Discussion Record",
    "Open Questions",
  ];

  const moved = parseSpec(spec({}, legacy)).warnings.filter(
    (item) => item.code === "section-order"
  );

  assert.deepEqual(
    moved.map((item) => /"(?<cap1>## [^"]+)"/u.exec(item.message)?.[1]),
    ["## Decisions", "## Open Questions"]
  );

  const decisions = [
    "### DEC-1 — Format (user)",
    "- Choice: hybrid",
    "- Rationale: simple.",
    "",
    "<details>",
    "<summary>Options & audit</summary>",
    "",
    "- Context: why.",
    "- Options:",
    "  - A — rejected: too heavy.",
    '- User quote: "ok"',
    "",
    "</details>",
    "",
  ].join("\n");

  const discussion = [
    "<details>",
    "<summary>Discussion log</summary>",
    "",
    "- 2026-12-08: agreed.",
    "",
    "</details>",
  ].join("\n");

  const folded = parseSpec(
    spec({ Decisions: decisions, "Discussion Record": discussion })
  );

  assert.ok(folded.ok);
  assert.deepEqual(folded.warnings, []);
  assert.deepEqual(defined(folded.spec).decIds, ["DEC-1"]);

  const glance =
    "- **Outcome:** Specs explain the work.\n\n```mermaid\nflowchart LR\n  A --> B\n```";

  const source = spec({ "At a Glance": glance });
  const result = parseSpec(source);
  const opener = source.split("\n").indexOf("```mermaid") + 1;

  assert.ok(result.ok);

  assert.deepEqual(
    result.warnings.map(({ code, severity, line }) => [code, severity, line]),
    [["diagram-missing-summary", "warning", opener]]
  );

  assert.deepEqual(
    codes(
      spec({
        "At a Glance": `${glance}\n\nText summary: A leads to B.`,
      })
    ),
    []
  );
});

test("diagram-missing-summary warns per unsummarized mermaid block and skips non-mermaid fences", () => {
  const first = spec({ "At a Glance": "MARK" }).split("\n").indexOf("MARK") + 1;

  const missing = (...body: string[]) =>
    warningLines(
      spec({ "At a Glance": body.join("\n") }),
      "diagram-missing-summary"
    );

  const at = (index: number) => [first + index, "warning"];

  // Pair each never-happens case below with this one that happens.
  assert.deepEqual(
    missing("```mermaid", "flowchart LR", "  A --> B", "```", "", "Next."),
    [at(0)]
  );

  assert.deepEqual(
    missing(
      "```mermaid",
      "graph",
      "```",
      "Text summary: ok.",
      "",
      "```mermaid",
      "graph",
      "```",
      "",
      "Plain text.",
      "```mermaid",
      "graph",
      "```",
      "Text summary:"
    ),
    [at(5), at(10)]
  );

  assert.deepEqual(
    missing("```mermaid", "graph", "```", "", "", "text summary: later."),
    []
  );

  assert.deepEqual(missing("```Mermaid title", "graph", "```", "x"), [at(0)]);
  assert.deepEqual(missing("~~~mermaid", "graph", "~~~", "x"), [at(0)]);
  assert.deepEqual(
    missing("~~~mermaid", "graph", "~~~", "Text summary: ok."),
    []
  );

  assert.deepEqual(
    missing("```mermaid", "graph", "<details>", "```", "<details>"),
    [at(0)]
  );

  assert.deepEqual(
    missing("```mermaid", "graph", "```", "```json", "{}", "```"),
    [at(0)]
  );

  // A tilde line does not close a backtick fence, and a shorter backtick run does not close a longer one.
  assert.deepEqual(
    missing(
      "```mermaid",
      "graph",
      "~~~",
      "Text summary: swallowed.",
      "```",
      "Text summary: real."
    ),
    []
  );

  assert.deepEqual(
    missing(
      "````mermaid",
      "graph",
      "```",
      "Text summary: swallowed.",
      "````",
      "Text summary: real."
    ),
    []
  );

  assert.deepEqual(
    missing("```mermaid", "graph", "~~~", "Text summary: swallowed."),
    [at(0)]
  );

  assert.deepEqual(
    missing("````mermaid", "graph", "```", "Text summary: swallowed."),
    [at(0)]
  );

  // Outer fences of other languages swallow nested mermaid examples whole.
  assert.deepEqual(
    missing("````markdown", "```mermaid", "graph", "```", "````"),
    []
  );

  assert.deepEqual(missing("~~~text", "```mermaid", "graph", "```", "~~~"), []);
  assert.deepEqual(missing("```mermaid", "graph", "```"), [at(0)]);

  // Commented-out fences and non-mermaid blocks never warn.
  assert.deepEqual(missing("<!--", "```mermaid", "graph", "```", "-->"), []);

  assert.deepEqual(
    missing(
      "```json",
      "{}",
      "```",
      "```diff",
      "+x",
      "```",
      "```",
      "plain",
      "```",
      "```mermaidx",
      "a",
      "```"
    ),
    []
  );
});
