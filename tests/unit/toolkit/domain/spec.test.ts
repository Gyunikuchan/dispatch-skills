import assert from "node:assert/strict";
import { test } from "node:test";

import { parseSpec } from "../../../../skills/dispatch/scripts/toolkit/domain/spec.ts";
import { defined } from "../../../helpers/guards.ts";

const section = (heading: string, body: string) => `## ${heading}\n${body}\n`;

const REQS =
  "### REQ-1 — Lint specs\n- Acceptance: lint runs.\n\n### REQ-2 — Name IDs\nSee SC1 and T2 in the plan.\n- Acceptance: IDs parse.\n";

const DECS = "### DEC-1 — Format (user)\n- Choice: hybrid\n";

const folded = (body: string) =>
  `<details>\n<summary>Constraints</summary>\n\n${body}\n\n</details>`;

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
      Constraints: folded("- portable"),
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

/** Each finding as `<severity> <code>`, because a severity decides whether lint blocks. */
const findings = (source: string) => {
  const result = parseSpec(source);

  return [
    ...(result.ok ? [] : defined(result.defects)),
    ...result.warnings,
  ].map((d) => `${d.severity} ${d.code}`);
};

test("spec lint allows omitting empty optional sections", () => {
  assert.ok(parseSpec(spec()).ok);

  const lean = spec({
    Background: null,
    Decisions: null,
    "Discussion Record": null,
    "Open Questions": null,
  });

  const result = parseSpec(lean);

  assert.ok(result.ok);
  assert.deepEqual(result.warnings, []);
});

test("spec lint warns on a missing required section and blocks without Requirements", () => {
  for (const heading of [
    "At a Glance",
    "Intent & Problem",
    "Non-goals",
    "Constraints",
  ]) {
    const { ok, warnings } = parseSpec(spec({ [heading]: null }));

    assert.ok(ok, heading);
    assert.deepEqual(
      warnings.map((item) => item.code),
      ["missing-section"]
    );
    assert.ok(defined(warnings[0]).message.includes(`## ${heading}`));
  }

  assert.equal(parseSpec(spec({ Requirements: null })).ok, false);
  assert.deepEqual(findings(spec({ Requirements: null })), [
    "defect missing-section",
  ]);
});

test("spec lint requires a header Status line of any value", () => {
  const header = "> **Status:** draft\n\n";
  const source = spec();

  assert.ok(source.includes(header));
  assert.deepEqual(findings(source.replace(header, "")), [
    "defect missing-status",
  ]);

  // A Status line after the first `##` heading is not a header line.
  assert.deepEqual(
    findings(
      source
        .replace(header, "")
        .replace("## Background", `> **Status:** draft\n\n## Background`)
    ),
    ["defect missing-status"]
  );

  for (const status of [
    "approved",
    'approved by user — "go" (2026-12-18)',
    "",
  ]) {
    assert.deepEqual(
      findings(
        source.replace("> **Status:** draft", `> **Status:** ${status}`)
      ),
      [],
      status
    );
  }
});

test("spec lint requires Decisions once a DEC heading exists", () => {
  const bare = {
    Decisions: null,
    Constraints: folded(`- portable\n\n${DECS}`),
  };

  assert.deepEqual(findings(spec(bare)), ["warning missing-section"]);
  assert.deepEqual(findings(spec({ ...bare, Decisions: DECS })), []);
  assert.deepEqual(
    findings(
      spec({
        Decisions: null,
        Constraints: folded("- cites DEC-1 in prose"),
      })
    ),
    []
  );
});

test("spec lint names each section that is out of the template order", () => {
  const order = [
    "At a Glance",
    "Intent & Problem",
    "Requirements",
    "Non-goals",
    "Background",
    "Constraints",
    "Decisions",
    "Discussion Record",
    "Open Questions",
  ];

  assert.deepEqual(
    parseSpec(spec({}, order)).warnings.map(({ code, message }) => [
      code,
      /"(?<cap1>## [^"]+)"/u.exec(message)?.[1],
    ]),
    [
      ["section-order", "## Background"],
      ["section-order", "## Decisions"],
      ["section-order", "## Open Questions"],
    ]
  );
});

test("spec lint: ids are returned in order", () => {
  const result = parseSpec(spec());
  assert.ok(result.ok);
  assert.deepEqual(defined(result.spec).reqIds, ["REQ-1", "REQ-2"]);
});

test("a removed requirement leaves a gap that lint accepts", () => {
  assert.deepEqual(
    findings(
      spec({
        Requirements:
          "### REQ-1 — A\n- Acceptance: a\n### REQ-3 — B\n- Acceptance: b\n",
      })
    ),
    []
  );
});

test("spec ID faults block in Requirements, warn in Decisions and pass in prose", () => {
  assert.deepEqual(
    findings(
      spec({
        Requirements:
          "### REQ-1 — A\n- Acceptance: a\n### REQ-1 — B\n- Acceptance: b\n",
      })
    ),
    ["defect duplicate-id"]
  );
  assert.deepEqual(
    findings(spec({ Decisions: "### DEC-1 — A\n### DEC-1 — B\n" })),
    ["warning duplicate-id"]
  );
  assert.deepEqual(
    findings(
      spec({ Requirements: `${REQS}### Requirement three\n- Acceptance: c\n` })
    ),
    ["defect malformed-id"]
  );
  assert.deepEqual(findings(spec({ Requirements: `${REQS}### \n` })), [
    "defect malformed-id",
  ]);
  assert.deepEqual(
    findings(spec({ Decisions: `${DECS}### REQ-2 — misplaced\n` })),
    ["warning malformed-id"]
  );

  for (const id of ["T1", "SC2", "I01", "R1", "R1-F2"]) {
    assert.deepEqual(
      findings(
        spec({ Requirements: `${REQS}### ${id} — Collides\n- Acceptance: c\n` })
      ),
      ["defect colliding-id"],
      id
    );
  }

  assert.deepEqual(
    findings(spec({ Decisions: `${DECS}### T1 — Collides\n` })),
    ["warning colliding-id"]
  );
  assert.ok(
    parseSpec(spec({ "Intent & Problem": "Cites SC1, T2, I01, and R1-F1." })).ok
  );
});

test("spec lint: requirements require ID and acceptance bullet", () => {
  assert.deepEqual(findings(spec({ Requirements: "Nothing yet." })), [
    "defect missing-requirement",
  ]);
  assert.deepEqual(
    findings(spec({ Requirements: "### REQ-1 — A\nNo check.\n" })),
    ["warning missing-acceptance"]
  );
});

test("spec lint checks the IDs and acceptance of a duplicated section", () => {
  assert.deepEqual(
    findings(
      `${spec()}\n## Requirements\n### T9 — Shadow\n- Acceptance: hidden.\n\n### REQ-3 — Unchecked\nNo check.\n`
    ),
    [
      "defect colliding-id",
      "warning duplicate-section",
      "warning missing-acceptance",
      "warning section-order",
    ]
  );
  assert.deepEqual(
    findings(`${spec()}\n## Decisions\n### Decision two\n- Choice: x\n`),
    [
      "warning duplicate-section",
      "warning malformed-id",
      "warning section-order",
    ]
  );
});

test("spec Constraints warn unfolded without blocking and stay clean folded, open or empty", () => {
  const unfolded = parseSpec(spec({ Constraints: "- portable" }));
  assert.ok(unfolded.ok);
  assert.deepEqual(
    unfolded.warnings.map((item) => item.code),
    ["unfolded-section"]
  );

  for (const constraints of [
    folded("- portable"),
    folded("- portable").replace("<details>", "<details open>"),
    "",
  ]) {
    assert.deepEqual(
      findings(spec({ Constraints: constraints })),
      [],
      constraints
    );
  }
});
