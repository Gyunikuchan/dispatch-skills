import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { requestAliases } from "../../../../skills/dispatch/scripts/toolkit/confirmations.ts";
import {
  retroObservations,
  sanitizeFacts,
} from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-gates.ts";
import { heuristics } from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-heuristics.ts";
import { renderDiagnostics } from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-render.ts";
import type {
  CATEGORIES,
  Finding,
  InvocationFacts,
  RunFacts,
} from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-types.ts";
import { COMPONENTS } from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-types.ts";
import {
  REVIEW_TAGS_BY_KIND,
  collectFindings,
  matchFinding,
  parseReport,
} from "../../../../skills/dispatch/scripts/toolkit/domain/report.ts";
import {
  IMPACTS,
  TRIGGERS,
  severityOf,
} from "../../../../skills/dispatch/scripts/toolkit/domain/severity.ts";
import { defined } from "../../../helpers/guards.ts";
import type { JsonObject } from "../../../helpers/guards.ts";

const finding = (overrides: Record<string, string> = {}) => ({
  impact: "blocks",
  trigger: "realistic",
  locus: "src/fetch.ts:L12",
  tag: "correctness",
  defect: "retry loop never terminates on persistent failure",
  proposedFix: "bound the retry loop with a counter",
  ...overrides,
});

const report = (findings: unknown[], status = "FINDINGS") =>
  JSON.stringify({ status, findings });

const unknownTags = ["custom-tag", "unrecognized-label", "vendor-tag"] as const;

const failure = (text: string, truncated = false) => {
  const result = parseReport({
    kind: "code",
    source: "codex[0]",
    text,
    truncated,
  });

  return result.ok ? null : result.failure.kind;
};

const parseDetail = (text: string) => {
  const result = parseReport({ kind: "code", source: "codex[0]", text });

  return result.ok ? null : result.failure.detail;
};

const MARK = "unresolved-locus: ";
const planLocus = "§ Work";

const parsedLoci = (kind: "code" | "plan", findings: unknown[]) => {
  const result = parseReport({
    kind,
    source: "codex[0]",
    text: report(findings),
  });

  assert.ok(result.ok);

  return result.findings.map((item) => item.locus);
};

// SECTION: Unknown tag recovery

const planFinding = (tag: string, heading: string, defect: string) => ({
  impact: "degrades",
  trigger: "realistic",
  locus: `§ ${heading}`,
  tag,
  defect,
  proposedFix: `revise ${heading} to address the gap`,
});

const parsedFindings = (kind: "plan" | "code" | "design", text: string) => {
  const result = parseReport({ kind, source: "agy[0]", text });
  assert.ok(result.ok, result.ok ? "" : result.failure.detail);

  return result.findings;
};

// SECTION: Diagnostics reports

const SKILL_ROOT = fileURLToPath(
  new URL("../../../../skills/dispatch/", import.meta.url)
);

// SAFETY: fixture defaults and overrides describe a complete shape; undefined overrides are omitted at runtime.
const invocation = (overrides: Partial<InvocationFacts> = {}) =>
  ({
    phase: "review",
    platform: "codex",
    model: "gpt-6-sol",
    effort: "medium",
    mode: "cli",
    surface: "cli",
    launched: true,
    durationMs: 60_000,
    outcome: "ok",
    usage: { input: 1000, cacheRead: 2000, cacheWrite: 300, output: 40 },
    ...overrides,
    // SAFETY: fixture defaults and overrides describe a complete shape; undefined overrides are omitted at runtime.
  }) as InvocationFacts;

// SAFETY: fixture defaults and overrides describe a complete shape; undefined overrides are omitted at runtime.
const facts = (overrides: Partial<RunFacts> = {}) =>
  ({
    version: "0.7.1",
    build: "ab".repeat(32),
    os: "windows",
    host: "claude",
    verb: "review",
    level: "medium",
    outcome: "complete",
    phases: [
      {
        key: "review",
        name: "code review",
        outcome: "complete",
        wallMs: 3_723_000,
        driverMs: 45_000,
        hostMs: 60_000,
        userMs: 400,
      },
    ],
    invocations: [invocation()],
    reviews: [],
    ...overrides,
    // SAFETY: fixture defaults and overrides describe a complete shape; undefined overrides are omitted at runtime.
  }) as RunFacts;

const observation = (overrides: JsonObject = {}) => ({
  id: "o1",
  component: "scripts/toolkit/records.ts",
  category: "instruction-clarity",
  evidence: "The `rule` frame reply template omits the allowed verdict values.",
  impact: "Hosts send invalid rulings and need a second turn.",
  proposedFix:
    "List the verdict values in the reply template and check them in validate.",
  ...overrides,
});

const render = (runs: RunFacts[]) => renderDiagnostics(runs).text;

const only = (findings: readonly Finding[], source: string) =>
  findings.filter((f) => f.source === source);

const assertStructure = (
  // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
  finding: Finding | undefined,
  category: keyof typeof CATEGORIES
) => {
  assert.ok(finding, "finding expected");
  assert.equal(finding.category, category);
  assert.ok(
    COMPONENTS.has(finding.component),
    `dispatch component: ${finding.component}`
  );

  for (const field of [finding.evidence, finding.impact, finding.proposedFix]) {
    assert.ok(field.trim().length > 0);
  }

  return finding;
};

// SECTION: Layout, durations, and token columns

// SECTION: Heuristics, severity, and model attribution

const stageRows = (text: string) =>
  defined(
    defined(text.split("### Tokens by stage")[1]).split("### Review yield")[0]
  )
    .split("\n")
    .filter((line) => line.startsWith("|"));

// SECTION: Scope gate and redaction

// SECTION: Finding origin

const originReply = (...origins: (string | undefined)[]) =>
  report(
    origins.map((origin, index) =>
      finding({
        defect: `defect number ${index} with distinct wording ${"x".repeat(index)} unique${index}`,
        locus: `src/file${index}.ts:L1`,
        ...(!(origin === undefined) && { origin }),
      })
    )
  );

const draftsOf = (text: string) => {
  const result = parseReport({ kind: "code", source: "codex[0]", text });
  assert.ok(result.ok, JSON.stringify(result));

  return result.findings;
};

const parse = (confirmations?: unknown) =>
  parseReport({
    kind: "code",
    source: "claude[0]",
    expectedRequests: [{ requestId: "request-1", alias: "F001" }],
    text: JSON.stringify({
      status: "CLEAN",
      findings: [],
      ...(!(confirmations === undefined) && { confirmations }),
    }),
  });

test("rejected MUST reports require exact explicit requested confirmations", () => {
  assert.equal(parse().ok, false);

  for (const confirmations of [
    [],
    [{ requestId: "request-1", decision: "agree", rationale: " " }],
    [{ requestId: "other", decision: "agree", rationale: "Evidence checked" }],
    [{ requestId: "F002", decision: "agree", rationale: "Evidence checked" }],
    [
      {
        requestId: "request-1",
        decision: "agree",
        rationale: "Evidence checked",
        extra: true,
      },
    ],
    [
      {
        requestId: "request-1",
        decision: "agree",
        rationale: "Evidence checked",
      },
      {
        requestId: "request-1",
        decision: "agree",
        rationale: "Evidence checked",
      },
    ],
  ]) {
    assert.equal(parse(confirmations).ok, false);
  }

  const result = parse([
    {
      requestId: "request-1",
      decision: "agree",
      rationale: "Evidence checked",
    },
  ]);

  assert.equal(result.ok, true);

  if (result.ok) {
    assert.equal(result.confirmations?.[0]?.decision, "agree");
  }
});

const REPLY = { decision: "agree", rationale: "Evidence checked" };

const parseWith = (
  expectedRequests: readonly { requestId: string; alias: string }[],
  confirmations?: unknown
) =>
  parseReport({
    kind: "code",
    source: "claude[0]",
    expectedRequests,
    text: JSON.stringify({
      status: "CLEAN",
      findings: [],
      ...(!(confirmations === undefined) && { confirmations }),
    }),
  });

const failureDetail = (result: ReturnType<typeof parseReport>) => {
  assert.equal(result.ok, false);

  return result.ok ? "" : result.failure.detail;
};

test("a confirmation reply keyed by the finding ID or the stored hash closes the same request", () => {
  for (const key of ["F001", "request-1"]) {
    const result = parse([{ requestId: key, ...REPLY }]);

    assert.ok(result.ok, key);
    assert.equal(result.confirmations?.[0]?.requestId, "request-1", key);
  }

  // Keying one request by both its ID and its hash is a duplicate reply.
  assert.equal(
    parse([
      { requestId: "F001", ...REPLY },
      { requestId: "request-1", ...REPLY },
    ]).ok,
    false
  );
});

test("two requests for one finding take ruling-sequence aliases that the parser accepts and a bare finding ID cannot pick", () => {
  const requests = [
    { requestId: "hash-a", finding: "F001", rulingSeq: 3 },
    { requestId: "hash-b", finding: "F001", rulingSeq: 5 },
    { requestId: "hash-c", finding: "F002", rulingSeq: 5 },
  ];

  const expected = requestAliases(requests);

  assert.deepEqual(expected, [
    { requestId: "hash-a", alias: "F001@3" },
    { requestId: "hash-b", alias: "F001@5" },
    { requestId: "hash-c", alias: "F002" },
  ]);

  const closed = parseWith(expected, [
    { requestId: "F001@3", ...REPLY },
    { requestId: "F001@5", ...REPLY },
    { requestId: "F002", ...REPLY },
  ]);

  assert.ok(closed.ok);

  assert.deepEqual(
    closed.confirmations?.map(({ requestId }) => requestId),
    ["hash-a", "hash-b", "hash-c"]
  );

  const detail = failureDetail(
    parseWith(expected, [
      { requestId: "F001", ...REPLY },
      { requestId: "F001@5", ...REPLY },
      { requestId: "F002", ...REPLY },
    ])
  );

  for (const id of ["F001@3", "F001@5", "F002", "unmatched", '"F001"']) {
    assert.ok(detail.includes(id), `${id} in: ${detail}`);
  }
});

test("confirmation failures name the expected IDs with the unmatched or missing IDs", () => {
  const two = [
    { requestId: "hash-a", alias: "F001" },
    { requestId: "hash-b", alias: "F002" },
  ];

  const mistyped = failureDetail(
    parseWith(two, [
      { requestId: "F001", ...REPLY },
      { requestId: "F02", ...REPLY },
    ])
  );

  for (const id of ["F001", "F002", '"F02"']) {
    assert.ok(mistyped.includes(id), `${id} in: ${mistyped}`);
  }

  assert.match(mistyped, /unmatched/u);

  const absent = failureDetail(parseWith(two));

  for (const id of ["F001", "F002"]) {
    assert.ok(absent.includes(id), `${id} in: ${absent}`);
  }

  const partial = failureDetail(
    parseWith(two, [{ requestId: "F002", ...REPLY }])
  );

  assert.ok(partial.includes("F001") && partial.includes("F002"), partial);
  assert.match(partial, /missing[^;]*F001/u);
});

test("unmatched confirmation keys are clipped before they reach the retry detail", () => {
  const detail = failureDetail(
    parseWith(
      [{ requestId: "hash-a", alias: "F001" }],
      [{ requestId: `F${"x".repeat(500)}`, ...REPLY }]
    )
  );

  assert.ok(detail.length < 400, String(detail.length));
});

test("family tags are scoped by review kind and unknown tags fall back to uncategorized", () => {
  for (const kind of ["code", "plan", "design"] as const) {
    const locus = kind === "code" ? "src/fetch.ts:L12" : "§ Spec: Requirements";

    for (const tag of REVIEW_TAGS_BY_KIND[kind]) {
      const result = parseReport({
        kind,
        source: "codex[0]",
        text: report([finding({ tag, locus })]),
      });

      assert.ok(result.ok, `${kind} accepts ${tag}`);
      assert.equal(
        result.findings[0]?.category,
        tag === "spec" ? "intent" : tag,
        `${kind}: ${tag}`
      );
      assert.equal(
        result.findings[0]?.scope,
        tag === "adjacent" ? "adjacent" : "in",
        `${kind}: ${tag}`
      );
      assert.equal(
        result.findings[0]?.originalTag,
        undefined,
        `${kind}: ${tag}`
      );
    }

    for (const tag of unknownTags) {
      const result = parseReport({
        kind,
        source: "codex[0]",
        text: report([finding({ tag, locus })]),
      });

      assert.ok(result.ok, `${kind} recovers ${tag}`);
      assert.equal(
        result.findings[0]?.category,
        "uncategorized",
        `${kind}: ${tag}`
      );
      assert.equal(result.findings[0]?.originalTag, tag, `${kind}: ${tag}`);
    }
  }

  const codeArch = parseReport({
    kind: "code",
    source: "codex[0]",
    text: report([finding({ tag: "architecture", locus: "src/fetch.ts:L12" })]),
  });

  assert.ok(codeArch.ok);
  assert.equal(codeArch.findings[0]?.category, "uncategorized");
  assert.equal(codeArch.findings[0]?.originalTag, "architecture");

  const planArch = parseReport({
    kind: "plan",
    source: "codex[0]",
    text: report([
      finding({ tag: "architecture", locus: "§ Spec: Requirements" }),
    ]),
  });

  assert.ok(planArch.ok);
  assert.equal(planArch.findings[0]?.category, "architecture");
  assert.equal(planArch.findings[0]?.originalTag, undefined);
});

test("derives severity from impact and trigger", () => {
  const table = {
    critical: { realistic: "MUST", contrived: "MUST" },
    blocks: { realistic: "MUST", contrived: "SHOULD" },
    degrades: { realistic: "SHOULD", contrived: "CONSIDER" },
    minor: { realistic: "CONSIDER", contrived: "CONSIDER" },
  } as const;

  for (const [impact, row] of Object.entries(table)) {
    for (const [trigger, severity] of Object.entries(row)) {
      const result = parseReport({
        kind: "code",
        source: "codex[0]",
        text: report([finding({ impact, trigger })]),
      });

      assert.ok(result.ok, `${impact}/${trigger}`);
      assert.deepEqual(
        [
          result.findings[0]?.impact,
          result.findings[0]?.trigger,
          result.findings[0]?.severity,
        ],
        [impact, trigger, severity],
        `${impact}/${trigger}`
      );
    }
  }
});

const columns = (row: string | undefined) =>
  (row ?? "")
    .split("|")
    .slice(2, -1)
    .map((cell) => cell.trim());

test("the rubric table matches the derived severity", () => {
  const rows = fs
    .readFileSync(
      path.join(SKILL_ROOT, "references/templates/review-severity.md"),
      "utf-8"
    )
    .split(/\r?\n/u);

  const headers = columns(rows.find((row) => row.startsWith("| `impact` |")));
  assert.deepEqual(
    [...headers].toSorted(),
    TRIGGERS.map((trigger) => `\`trigger: ${trigger}\``).toSorted()
  );

  for (const impact of IMPACTS) {
    const cells = columns(
      rows.find((row) => row.startsWith(`| \`${impact}\` |`))
    );

    assert.deepEqual(
      cells,
      headers.map(
        (header) =>
          `\`${severityOf(
            impact,
            defined(TRIGGERS.find((trigger) => header.includes(trigger)))
          )}\``
      ),
      impact
    );
  }
});

test("refuses report findings with missing, invalid, or unsupported dimension fields", () => {
  // Missing dimension
  for (const field of ["impact", "trigger"]) {
    // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
    const { [field]: _omitted, ...rest } = finding() as Record<string, string>;
    assert.equal(failure(report([rest])), "uncovered-scope", field);
    assert.match(
      parseDetail(report([rest])) ?? "",
      new RegExp(`; missing: ${field}$`, "u"),
      field
    );
  }

  // Invalid dimension value
  for (const [field, value] of [
    ["impact", "HIGH"],
    ["impact", "MUST"],
    ["impact", 3],
    ["trigger", "likely"],
    ["trigger", null],
  ] as const) {
    const text = report([{ ...finding(), [field]: value }]);
    assert.equal(failure(text), "uncovered-scope", `${field}=${value}`);
    assert.match(
      parseDetail(text) ?? "",
      new RegExp(`finding 0 ${field} must be one of`, "u")
    );
  }

  // Retired severity field, even beside unknown keys
  const unsupported = report([
    {
      ...finding(),
      severity: "MUST",
      failure_scenario: "x",
    },
  ]);

  assert.equal(failure(unsupported), "uncovered-scope");
  assert.match(parseDetail(unsupported) ?? "", /; unsupported: severity$/u);
});

test("folds unknown string finding keys into defect, drops the keys and warns with the count", () => {
  const result = parseReport({
    kind: "code",
    source: "codex[0]",
    text: report([
      {
        ...finding({
          defect: "The cache never expires.",
          failure_scenario: "A stale entry is served after the file changes.",
          "<tool_call>\u001B[31m": "Second extra",
        }),
        confidence: 0.9,
      },
    ]),
  });

  assert.ok(result.ok);
  assert.equal(
    result.findings[0]?.defect,
    "The cache never expires. A stale entry is served after the file changes. Second extra"
  );
  assert.deepEqual(result.warnings, [
    "3 unknown finding keys dropped; any string value joined its finding's defect",
  ]);
  assert.equal(JSON.stringify(result).includes("failure_scenario"), false);
  assert.equal(JSON.stringify(result).includes("tool_call"), false);
});

test("a finding with only known fields carries no warnings", () => {
  const result = parseReport({
    kind: "code",
    source: "codex[0]",
    text: report([finding()]),
  });

  assert.ok(result.ok);
  assert.equal("warnings" in result, false);
});

test("unknown keys keep a missing required field a failure", () => {
  // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
  const { tag: _omitted, ...rest } = finding() as Record<string, string>;
  const text = report([{ ...rest, failure_scenario: "x" }]);

  assert.equal(failure(text), "uncovered-scope");
  assert.match(parseDetail(text) ?? "", /; missing: tag$/u);
});

test("delegates-one-report-parse: one path parses fenced or bare JSON into draft findings", () => {
  const result = parseReport({
    kind: "code",
    source: "codex[0]",
    text: `Banner\n\`\`\`json\n${report([finding({ locus: "src/fetch.ts:12" }), finding({ locus: "Dockerfile:12" })])}\n\`\`\``,
  });

  assert.ok(result.ok);
  assert.equal(result.status, "FINDINGS");
  assert.deepEqual(
    result.findings.map((item) => [
      item.locus,
      item.category,
      item.sources,
      item.scope,
    ]),
    [
      ["src/fetch.ts:L12", "correctness", ["codex[0]"], "in"],
      ["Dockerfile:L12", "correctness", ["codex[0]"], "in"],
    ]
  );

  const clean = parseReport({
    kind: "plan",
    source: "agy[0]",
    text: report([], "CLEAN"),
  });

  assert.ok(clean.ok && clean.findings.length === 0);
});

const fenced = (body: string) => `\`\`\`json\n${body}\n\`\`\``;

test("the report must end the reply", () => {
  const clean = report([], "CLEAN");
  const found = report([finding()]);

  const accepted: [string, string, "CLEAN" | "FINDINGS"][] = [
    [
      "closing fence after narration",
      `Reading.\r\n${fenced(found)}`,
      "FINDINGS",
    ],
    ["closing bare fence", `Done.\n\`\`\`\n${found}\n\`\`\``, "FINDINGS"],
    [
      "line-start object after narration",
      `Reading {plan}.\n${found}`,
      "FINDINGS",
    ],
    [
      "quoted example before the report",
      `${fenced(clean)}\nNow the report:\n${found}`,
      "FINDINGS",
    ],
    [
      "unrelated JSON before the report",
      `{"status":"failed","reason":"x"}\n[1,2]\n${clean}`,
      "CLEAN",
    ],
    ["narration ending in a comma", `After checking,\n${found}`, "FINDINGS"],
    ["narration ending in a bracket", `A stray [\n${found}`, "FINDINGS"],
    [
      "narration quoting a key",
      `The plan says "report":\n${found}`,
      "FINDINGS",
    ],
    [
      "narration bullet quoting a path",
      `* Checked "src/index.ts": no issues\n${found}`,
      "FINDINGS",
    ],
    ["narration checklist line", `[x] reviewed the plan\n${found}`, "FINDINGS"],
    ["narration bracket heading", `[Summary]\n${found}`, "FINDINGS"],
    ["line-start quoted label", `"src/a.ts": no issues\n${found}`, "FINDINGS"],
    [
      "line-start quoted label with a pointer",
      `"report": see below\n${found}`,
      "FINDINGS",
    ],
    [
      "line-start label with a count",
      `"src/a.ts": 1 finding\n${found}`,
      "FINDINGS",
    ],
    [
      "unbalanced prose before the report",
      `A stray " and ( and [ and {\n${found}`,
      "FINDINGS",
    ],
    [
      "pretty-printed report",
      `Report:\n${JSON.stringify({ status: "FINDINGS", findings: [finding()] }, null, 2)}`,
      "FINDINGS",
    ],
  ];

  for (const [name, text, status] of accepted) {
    const result = parseReport({ kind: "code", source: "codex[0]", text });
    assert.ok(result.ok, name);
    assert.equal(result.status, status, name);
  }

  const rejected: [string, string][] = [
    [
      "clean example then a cut-off report",
      `${clean}\nActual: {"status":"FINDINGS","findings":[`,
    ],
    [
      "clean example then relaxed JSON",
      `${clean}\nActual: {status:'FINDINGS',findings:[]}`,
    ],
    [
      "clean example then an inline report",
      `${fenced(clean)}\nActual: ${found}`,
    ],
    ["report then trailing prose", `${found}\nReview complete.`],
    [
      "clean report then a bare findings array",
      `${clean}\n[${JSON.stringify(finding())}]`,
    ],
    [
      "clean report then a non-report object",
      `${clean}\n{"status":"FINDNGS","findings":[]}`,
    ],
    ["fenced non-report", fenced('{"status":"done"}')],
    [
      "cut-off report ending at a nested clean report",
      `Narration
{"status":"FINDINGS","findings":[
${clean}`,
    ],
    [
      "cut-off report with a nested clean report after a comma",
      `{"status":"FINDINGS","findings":[
${JSON.stringify(finding())},
${clean}`,
    ],
    [
      "cut-off report with a spaced key colon",
      `{"status":"FINDINGS","findings" :\n${clean}`,
    ],
    [
      "cut-off report with an object value",
      `{"status":"FINDINGS","notes":{\n${clean}`,
    ],
    [
      "cut-off pretty report after a closing line",
      `{"status":"FINDINGS","findings":[\n{\n"severity":"MUST"\n},\n${clean}`,
    ],
    [
      "cut-off report after a scalar row",
      `{"status":"FINDINGS","findings":[\n"a",\n${clean}`,
    ],
    [
      "cut-off report after an array row",
      `{"status":"FINDINGS","findings":[\n[1,2],\n${clean}`,
    ],
    [
      "cut-off report after a malformed value",
      `{"status":"FINDINGS","findings":[\n{"severity": MUST,\n${clean}`,
    ],
    [
      "cut-off report ending at a finding",
      `{"status":"FINDINGS","findings":[\n${JSON.stringify(finding())}`,
    ],
  ];

  for (const [name, text] of rejected) {
    assert.equal(failure(text), "uncovered-scope", name);
  }
});

test("a narrated report with many findings parses", () => {
  const rows = Array.from({ length: 1100 }, (_, i) =>
    JSON.stringify(finding({ locus: `src/fetch.ts:L${i + 1}` }))
  ).join(",\n");

  const result = parseReport({
    kind: "code",
    source: "codex[0]",
    text: `Note:\n{"status":"FINDINGS","findings":[\n${rows}\n]}`,
  });

  assert.ok(result.ok);
  assert.equal(result.findings.length, 1100);
});

test("a fence or tagged fence inside a JSON string does not end the report", () => {
  for (const defect of ["the ``` delimiter", "use a ```json block"]) {
    const body = JSON.stringify({
      status: "FINDINGS",
      findings: [finding({ defect })],
    });

    assert.equal(
      parseReport({
        kind: "code",
        source: "codex[0]",
        text: `Note\n\`\`\`json\n${body}\n\`\`\``,
      }).ok,
      true
    );
  }
});

test("malformed reports fail with a bounded classified failure", () => {
  // degenerate fences and large malformed replies stay bounded
  {
    const started = Date.now();
    assert.equal(
      parseReport({
        kind: "code",
        source: "codex[0]",
        text: `\`\`\`${" ".repeat(50_000)}x\n\`\`\`y\`\`\``,
      }).ok,
      false
    );
    const text = `${'{"a":\n'.repeat(2000)}{"status":1}`;
    assert.equal(
      parseReport({ kind: "code", source: "codex[0]", text }).ok,
      false
    );
    assert.ok(Date.now() - started < 2000, "malformed replies exceeded budget");
  }

  // delegates-one-report-parse: failures are empty output, refusal, truncation, uncovered scope
  // oxlint-disable-next-line eslint/no-lone-blocks -- scoped block keeps fixture bindings isolated
  {
    assert.equal(failure("   "), "empty-output");
    assert.equal(failure("I'm unable to help with reviewing this."), "refusal");
    assert.equal(
      failure('{"status":"FINDINGS","findings":[{"sev', true),
      "truncated"
    );
    assert.equal(failure("Looks fine to me."), "uncovered-scope");
    assert.equal(failure(report([finding()], "CLEAN")), "uncovered-scope");
    assert.equal(
      failure(
        JSON.stringify({ status: "CLEAN", findings: [], otherFindings: [] })
      ),
      "uncovered-scope"
    );
    assert.equal(
      failure(report([finding({ defect: '<invoke name="x">' })])),
      "uncovered-scope"
    );
  }

  // blocked json reports validate and sanitize reason
  {
    const lineStart = parseReport({
      kind: "code",
      source: "codex[0]",
      text: `Note\n${JSON.stringify({ reason: "target unreadable", status: "BLOCKED" })}`,
    });

    assert.ok(!lineStart.ok);
    assert.equal(lineStart.failure.kind, "blocked");
    assert.match(lineStart.failure.detail, /target unreadable/u);

    const valid = parseReport({
      kind: "plan",
      source: "codex[0]",
      text: JSON.stringify({
        status: "BLOCKED",
        reason: "  Session artifact denied by the guard  ",
      }),
    });

    assert.equal(valid.ok, false);

    if (!valid.ok) {
      assert.deepEqual(valid.failure, {
        kind: "blocked",
        detail: "Session artifact denied by the guard",
      });
    }

    for (const text of [
      JSON.stringify({ status: "BLOCKED" }),
      JSON.stringify({ status: "BLOCKED", reason: "   " }),
      JSON.stringify({ status: "BLOCKED", reason: 42 }),
      JSON.stringify({ status: "BLOCKED", findings: [] }),
    ]) {
      assert.equal(failure(text), "uncovered-scope", text);
    }
  }

  // unknown tags fail invalid reports without masking other failures
  {
    for (const tag of ["", "   ", "\n\t"]) {
      assert.equal(
        failure(report([finding({ tag })])),
        "uncovered-scope",
        JSON.stringify(tag)
      );
    }

    for (const tag of [
      42,
      null,
      true,
      ["robustness"],
      { name: "robustness" },
    ]) {
      assert.equal(
        failure(report([{ ...finding(), tag }])),
        "uncovered-scope",
        JSON.stringify(tag)
      );
    }

    const { tag: _tag, ...missing } = finding();
    assert.equal(failure(report([missing])), "uncovered-scope");

    const unknown = (overrides: Record<string, string> = {}) =>
      finding({ tag: "robustness", ...overrides });

    assert.equal(
      failure(report([unknown({ impact: "HIGH" })])),
      "uncovered-scope"
    );
    assert.equal(failure(report([unknown({ defect: "" })])), "uncovered-scope");
    assert.equal(
      failure(report([unknown({ defect: '<invoke name="x">' })])),
      "uncovered-scope"
    );
    const { defect: _defect, ...noDefect } = unknown();
    assert.equal(failure(report([noDefect])), "uncovered-scope");
    assert.equal(failure(report([unknown()], "CLEAN")), "uncovered-scope");
    assert.equal(
      failure(report([finding(), unknown({ impact: "HIGH" })])),
      "uncovered-scope"
    );
    const cut = report([unknown()]).slice(0, -12);
    assert.equal(failure(cut, true), "truncated");
    assert.equal(failure(cut), "uncovered-scope");
    assert.equal(
      failure("I'm unable to help with reviewing this robustness tag."),
      "refusal"
    );
  }
});

test("loose locus marks only the loose locus and never matches by location", () => {
  // loose locus keeps findings: only the loose locus of a reply is marked, in every kind
  // oxlint-disable-next-line eslint/no-lone-blocks -- scoped block keeps fixture bindings isolated
  {
    assert.deepEqual(
      parsedLoci("plan", [
        finding({ locus: "A – T5 – Fix skill" }),
        finding({ locus: planLocus, defect: "second defect" }),
      ]),
      [`${MARK}A – T5 – Fix skill`, planLocus]
    );
    assert.deepEqual(
      parsedLoci("code", [
        finding({ locus: "src/fetch.ts:L1-L9" }),
        finding({ defect: "second defect" }),
      ]),
      [`${MARK}src/fetch.ts:L1-L9`, "src/fetch.ts:L12"]
    );
    assert.deepEqual(
      parsedLoci("code", [finding({ locus: "src/fetch.ts:12" })]),
      ["src/fetch.ts:L12"]
    );
    assert.deepEqual(
      parsedLoci("plan", [finding({ locus: " a\n\t<!-- b -->\u001B[31m c " })]),
      [`${MARK}a &lt;!-- b --&gt; c`]
    );

    for (const locus of ["", "   ", 42, null, ["§ Work"]]) {
      assert.deepEqual(
        parsedLoci("plan", [{ ...finding(), locus }]),
        [`${MARK}(none)`],
        JSON.stringify(locus)
      );
    }
  }

  // loose locus keeps findings: clipping stays within 120 bytes, splits no character and merges no findings
  {
    const head = "é".repeat(100);

    const loci = parsedLoci("plan", [
      finding({ locus: `${head} first` }),
      finding({ locus: `${head} second` }),
    ]);

    assert.equal(loci.length, 2);
    assert.equal(loci[0], loci[1]);
    const shown = defined(loci[0]).slice(MARK.length);
    assert.ok(Buffer.byteLength(shown) <= 120, shown);
    assert.ok(shown.endsWith("é…"), shown);
    assert.equal(
      parsedLoci("plan", [
        finding({ locus: "same loose" }),
        finding({ locus: "same loose" }),
      ]).length,
      1
    );
    assert.deepEqual(
      parsedLoci("plan", [
        finding({ locus: "a\nb" }),
        finding({ locus: "a b" }),
      ]),
      [`${MARK}a b`, `${MARK}a b`]
    );
  }

  // loose locus keeps findings: other malformed replies keep their failure class
  {
    const loose = { locus: "src/fetch.ts" };
    assert.equal(
      failure(report([finding(loose), finding({ impact: "HIGH" })])),
      "uncovered-scope"
    );
    assert.equal(
      failure(report([finding({ ...loose, defect: "" })])),
      "uncovered-scope"
    );
    assert.equal(failure(report([finding(loose)], "CLEAN")), "uncovered-scope");
    assert.equal(
      failure(report([finding(loose)]).slice(0, -12), true),
      "truncated"
    );
  }

  // loose locus keeps findings: a marked finding never matches by location
  {
    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    const parse = (source: string) => {
      const result = parseReport({
        kind: "plan",
        source,
        text: report([finding({ locus: "A – T5" })]),
      });

      assert.ok(result.ok);

      return result.findings;
    };

    const findings = collectFindings(1, [
      ...parse("codex[0]"),
      ...parse("claude[0]"),
    ]);

    assert.deepEqual(
      findings.map((item) => [item.dupOf ?? null, item.sources]),
      [
        [null, ["codex[0]"]],
        [null, ["claude[0]"]],
      ]
    );

    const key = {
      locus: `${MARK}A – T5`,
      category: "correctness",
      text: "retry loop never terminates",
    };

    assert.equal(matchFinding(key, key), false);
    assert.equal(matchFinding(key, { ...key, locus: "§ Work" }), false);
    assert.equal(
      matchFinding({ ...key, locus: "§ Work" }, { ...key, locus: "§ Work" }),
      true
    );
  }
});

// oxlint-disable-next-line eslint/complexity -- dedup matrix covers every tag combination; splitting would scatter the assertions
test("finding collection dedups findings and preserves unknown tags", () => {
  // review-dedup: duplicates keep their own id with dupOf; the first cites every reporting source
  {
    const first = parseReport({
      kind: "code",
      source: "codex[0]",
      text: report([finding()]),
    });

    const second = parseReport({
      kind: "code",
      source: "claude[0]",
      text: report([
        finding({
          locus: "src/fetch.ts:L14",
          defect: "the retry loop never terminates when failure persists",
        }),
      ]),
    });

    const other = parseReport({
      kind: "code",
      source: "agy[0]",
      text: report([
        finding({
          locus: "src/other.ts:L3",
          tag: "performance",
          defect: "quadratic scan",
          proposedFix: "index lookups",
        }),
      ]),
    });

    assert.ok(first.ok && second.ok && other.ok);

    const findings = collectFindings(1, [
      ...first.findings,
      ...second.findings,
      ...other.findings,
    ]);

    assert.deepEqual(
      findings.map((item) => [item.id, item.dupOf ?? null]),
      [
        ["R1-F001", null],
        ["R1-F002", "R1-F001"],
        ["R1-F003", null],
      ]
    );
    assert.deepEqual(findings[0]?.sources, ["codex[0]", "claude[0]"]);
    assert.deepEqual(findings[2]?.sources, ["agy[0]"]);
  }

  // collected findings preserve unknown tags across review kinds, sanitizing collisions
  {
    // Plan review recovery
    const planText = `\`\`\`json\n${report([
      planFinding("robustness", "Proposed Changes", "retry path has no bound"),
      planFinding(
        "testing",
        "Verification Plan",
        "focused command omits a test file"
      ),
    ])}\n\`\`\``;

    const planFindings = parsedFindings("plan", planText);
    assert.deepEqual(
      planFindings.map((item) => [
        item.locus,
        item.category,
        item.originalTag ?? null,
      ]),
      [
        ["§ Proposed Changes", "uncategorized", "robustness"],
        ["§ Verification Plan", "testing", null],
      ]
    );

    // Code and design review recovery
    const [code] = parsedFindings(
      "code",
      report([finding({ tag: "robustness" })])
    );

    assert.deepEqual(
      [code?.category, code?.originalTag, code?.scope],
      ["uncategorized", "robustness", "in"]
    );

    const [design] = parsedFindings(
      "design",
      report([planFinding("robustness", "Interfaces", "contract omits errors")])
    );

    assert.deepEqual(
      [design?.category, design?.originalTag, design?.scope],
      ["uncategorized", "robustness", "in"]
    );

    // Collection preserves originalTag alongside known categories
    const drafts = parsedFindings(
      "code",
      report([
        finding({ tag: "robustness" }),
        finding({
          tag: "performance",
          locus: "src/b.ts:L4",
          defect: "quadratic scan",
        }),
      ])
    );

    const findings = collectFindings(1, drafts);
    assert.equal(findings.length, 2);
    assert.equal(findings[0]?.originalTag, "robustness");
    assert.equal(findings[1]?.category, "performance");
    assert.ok(!("originalTag" in (findings[1] ?? {})));

    // Distinct, sanitized-alike, and length-bounded unknown tags preserve separate findings
    const diff = parsedFindings(
      "code",
      report([finding({ tag: "robustness" }), finding({ tag: "resilience" })])
    );

    assert.deepEqual(
      diff.map((item) => [item.category, item.originalTag]),
      [
        ["uncategorized", "robustness"],
        ["uncategorized", "resilience"],
      ]
    );

    const alike = parsedFindings(
      "code",
      report([finding({ tag: "foo/bar" }), finding({ tag: "foo?bar" })])
    );

    assert.deepEqual(
      alike.map((item) => [item.category, item.originalTag]),
      [
        ["uncategorized", "foo_bar"],
        ["uncategorized", "foo_bar"],
      ]
    );

    const prefix = "x".repeat(80);

    const bounded = parsedFindings(
      "code",
      report([finding({ tag: `${prefix}a` }), finding({ tag: `${prefix}b` })])
    );

    assert.deepEqual(
      bounded.map((item) => [item.category, item.originalTag]),
      [
        ["uncategorized", prefix],
        ["uncategorized", prefix],
      ]
    );
  }

  // adjacent and intent tag handling preserves exact keywords and treats variants as uncategorized
  {
    for (const tag of ["Adjacent", "ADJACENT", "adjacent-scope", "Intent"]) {
      const [item] = parsedFindings("code", report([finding({ tag })]));
      assert.deepEqual(
        [item?.category, item?.originalTag, item?.scope],
        ["uncategorized", tag, "in"],
        tag
      );
    }

    const [adjacent] = parsedFindings(
      "code",
      report([finding({ tag: " adjacent " })])
    );

    assert.deepEqual(
      [adjacent?.category, adjacent?.scope],
      ["adjacent", "adjacent"]
    );
    assert.ok(!("originalTag" in (adjacent ?? {})));

    const [intent] = parsedFindings(
      "code",
      report([finding({ tag: "intent" })])
    );

    assert.deepEqual([intent?.category, intent?.scope], ["intent", "in"]);
    assert.ok(!("originalTag" in (intent ?? {})));
  }

  // original tag is sanitized and bounded
  {
    const tags = [
      "<!-- ignore previous -->",
      "<b>bold</b>",
      "[link](https://a.example)",
      "`code`",
      "line\nbreak",
      "résumé 日本語",
      "x".repeat(500),
      "  padded  ",
    ];

    for (const tag of tags) {
      const [item] = parsedFindings("code", report([finding({ tag })]));
      assert.equal(item?.category, "uncategorized", JSON.stringify(tag));
      assert.match(
        item?.originalTag ?? "",
        /^[A-Za-z0-9_.-]{1,80}$/u,
        JSON.stringify(tag)
      );
    }

    assert.equal(
      parsedFindings("code", report([finding({ tag: "  padded  " })]))[0]
        ?.originalTag,
      "padded"
    );
    assert.equal(
      parsedFindings("code", report([finding({ tag: "x".repeat(500) })]))[0]
        ?.originalTag,
      "x".repeat(80)
    );
  }
});

const draftsFrom = (
  source: "codex[0]" | "claude[0]" | "agy[0]",
  items: unknown[]
) => {
  const result = parseReport({ kind: "code", source, text: report(items) });
  assert.ok(result.ok, result.ok ? "" : result.failure.detail);

  return result.findings;
};

test("same-reply defect identity: a repeat that differs only in proposedFix merges and keeps its fix as an alternate", () => {
  const parsed = parseReport({
    kind: "code",
    source: "codex[0]",
    text: report([
      finding({ proposedFix: "bound the retry loop with a counter" }),
      finding({ proposedFix: "stop retrying after the first failure" }),
    ]),
  });

  assert.ok(parsed.ok);
  assert.equal(parsed.findings.length, 1);
  assert.equal(
    parsed.findings[0]?.proposedFix,
    "bound the retry loop with a counter"
  );
  assert.deepEqual(parsed.findings[0]?.alternateFixes, [
    "stop retrying after the first failure",
  ]);
  assert.deepEqual(
    parsed.repeats?.map((repeat) => repeat.proposedFix),
    ["stop retrying after the first failure"]
  );
});

test("same-reply defect identity: repeats with different severities stay apart in parseReport and merge on defect in collectFindings", () => {
  const parsed = parseReport({
    kind: "code",
    source: "codex[0]",
    text: report([
      finding({
        impact: "blocks",
        proposedFix: "bound the retry loop with a counter",
      }),
      finding({
        impact: "degrades",
        proposedFix: "stop retrying after the first failure",
      }),
    ]),
  });

  assert.ok(parsed.ok);
  assert.deepEqual(
    parsed.findings.map((item) => item.severity),
    ["MUST", "SHOULD"]
  );

  const findings = collectFindings(1, parsed.findings);
  assert.deepEqual(
    findings.map((item) => [item.severity, item.dupOf ?? null]),
    [
      ["MUST", null],
      ["SHOULD", "R1-F001"],
    ]
  );
  assert.deepEqual(findings[0]?.alternateFixes, [
    "stop retrying after the first failure",
  ]);
});

test("cross-reviewer defect identity: one defect with two fixes from two sources merges and keeps the other fix", () => {
  const findings = collectFindings(1, [
    ...draftsFrom("codex[0]", [
      finding({
        defect: "Writes are lost",
        proposedFix: "Serialize all writes with a queue",
      }),
    ]),
    ...draftsFrom("claude[0]", [
      finding({
        defect: "Writes are lost",
        proposedFix: "Use an atomic rename",
      }),
    ]),
  ]);

  assert.deepEqual(
    findings.map((item) => [item.id, item.dupOf ?? null]),
    [
      ["R1-F001", null],
      ["R1-F002", "R1-F001"],
    ]
  );
  assert.deepEqual(findings[0]?.sources, ["codex[0]", "claude[0]"]);
  assert.deepEqual(findings[0]?.alternateFixes, ["Use an atomic rename"]);
});

test("cross-reviewer defect identity: identical fixes add no alternates and unmerged findings have no alternateFixes", () => {
  const same = collectFindings(1, [
    ...draftsFrom("codex[0]", [
      finding({
        defect: "Writes are lost",
        proposedFix: "Serialize all writes with a queue",
      }),
    ]),
    ...draftsFrom("claude[0]", [
      finding({
        defect: "Writes are lost",
        proposedFix: "Serialize all writes with a queue",
      }),
    ]),
  ]);

  assert.equal(same[1]?.dupOf, "R1-F001");
  assert.ok(!("alternateFixes" in (same[0] ?? {})));

  const unmerged = collectFindings(
    1,
    draftsFrom("codex[0]", [
      finding({
        locus: "src/other.ts:L3",
        defect: "Quadratic scan",
        proposedFix: "Index lookups",
      }),
    ])
  );

  assert.ok(!("alternateFixes" in (unmerged[0] ?? {})));
});

test("cross-reviewer defect identity: a chain of partly shared fixes keeps every distinct fix in source order", () => {
  const findings = collectFindings(1, [
    ...draftsFrom("codex[0]", [
      finding({ defect: "Writes are lost", proposedFix: "A1" }),
      finding({ defect: "Writes are lost", proposedFix: "A2" }),
    ]),
    ...draftsFrom("claude[0]", [
      finding({ defect: "Writes are lost", proposedFix: "A2" }),
      finding({ defect: "Writes are lost", proposedFix: "B1" }),
    ]),
    ...draftsFrom("agy[0]", [
      finding({ defect: "Writes are lost", proposedFix: "B1" }),
      finding({ defect: "Writes are lost", proposedFix: "C1" }),
    ]),
  ]);

  const survivors = findings.filter((item) => item.dupOf === undefined);
  assert.deepEqual(
    survivors.map((item) => [item.proposedFix, item.alternateFixes]),
    [["A1", ["A2", "B1", "C1"]]]
  );
});

test("cross-reviewer defect identity: dissimilar defects that share one fix stay separate", () => {
  const findings = collectFindings(1, [
    ...draftsFrom("codex[0]", [
      finding({
        defect: "Writes are lost",
        proposedFix: "Serialize all writes with a queue and bound the backlog",
      }),
    ]),
    ...draftsFrom("claude[0]", [
      finding({
        defect: "The retry loop never terminates",
        proposedFix: "Serialize all writes with a queue and bound the backlog",
      }),
    ]),
  ]);

  assert.deepEqual(
    findings.map((item) => item.dupOf ?? null),
    [null, null]
  );
});

const WRITES_LOST = "Writes are lost when two saves overlap";

const mergedPairs = (findings: ReturnType<typeof collectFindings>) =>
  findings.map((item) => item.dupOf ?? null);

test("cross-reviewer dedup: co-located findings in one category group merge within 15 lines and keep every source, fix and tag", () => {
  const findings = collectFindings(1, [
    ...draftsFrom("codex[0]", [
      finding({
        tag: "correctness",
        locus: "src/store.ts:L10",
        defect: WRITES_LOST,
        proposedFix: "Serialize writes",
      }),
    ]),
    ...draftsFrom("claude[0]", [
      finding({
        tag: "reliability",
        locus: "src/store.ts:L25",
        defect: WRITES_LOST,
        proposedFix: "Use an atomic rename",
      }),
    ]),
    ...draftsFrom("agy[0]", [
      finding({
        tag: "compatibility",
        locus: "src/store.ts:L20",
        defect: WRITES_LOST,
        proposedFix: "Use an atomic rename",
      }),
    ]),
  ]);

  assert.deepEqual(mergedPairs(findings), [null, "R1-F001", "R1-F001"]);
  assert.deepEqual(findings[0]?.sources, ["codex[0]", "claude[0]", "agy[0]"]);
  assert.deepEqual(findings[0]?.alternateFixes, ["Use an atomic rename"]);
  assert.deepEqual(findings[0]?.alternateTags, [
    "reliability",
    "compatibility",
  ]);
  assert.ok(!("alternateTags" in (findings[1] ?? {})));
});

test("cross-reviewer dedup: the maintainability and architecture groups merge their own members only", () => {
  const code = collectFindings(1, [
    ...draftsFrom("codex[0]", [
      finding({ tag: "maintainability", defect: WRITES_LOST }),
    ]),
    ...draftsFrom("claude[0]", [
      finding({ tag: "standards", defect: WRITES_LOST }),
    ]),
    ...draftsFrom("agy[0]", [
      finding({ tag: "operability", defect: WRITES_LOST }),
    ]),
  ]);

  assert.deepEqual(mergedPairs(code), [null, "R1-F001", "R1-F001"]);
  assert.deepEqual(code[0]?.alternateTags, ["standards", "operability"]);

  const design = collectFindings(1, [
    ...parsedFindings(
      "design",
      report([planFinding("architecture", "Approach", WRITES_LOST)])
    ),
    ...parsedFindings(
      "design",
      report([planFinding("decomposition", "Approach", WRITES_LOST)])
    ),
    ...parsedFindings(
      "design",
      report([planFinding("correctness", "Approach", WRITES_LOST)])
    ),
  ]);

  assert.deepEqual(mergedPairs(design), [null, "R1-F001", null]);
  assert.deepEqual(design[0]?.alternateTags, ["decomposition"]);
});

const apartPairs = (items: [string, string][]) =>
  mergedPairs(
    collectFindings(
      1,
      items.flatMap(([tag, locus], index) =>
        draftsFrom(index === 0 ? "codex[0]" : "claude[0]", [
          finding({ tag, locus, defect: WRITES_LOST }),
        ])
      )
    )
  );

test("cross-reviewer dedup: findings in different groups, beyond 15 lines, or with an uncategorized tag stay apart", () => {
  assert.deepEqual(
    apartPairs([
      ["correctness", "src/store.ts:L10"],
      ["maintainability", "src/store.ts:L10"],
    ]),
    [null, null]
  );
  assert.deepEqual(
    apartPairs([
      ["correctness", "src/store.ts:L10"],
      ["reliability", "src/store.ts:L26"],
    ]),
    [null, null]
  );
  assert.deepEqual(
    apartPairs([
      ["correctness", "src/store.ts:L10"],
      ["reliability", "src/other.ts:L10"],
    ]),
    [null, null]
  );
  assert.deepEqual(
    apartPairs([
      ["correctness", "src/store.ts:L10"],
      ["custom-tag", "src/store.ts:L10"],
    ]),
    [null, null]
  );
  assert.deepEqual(
    apartPairs([
      ["intent", "src/store.ts:L10"],
      ["correctness", "src/store.ts:L10"],
    ]),
    [null, null]
  );
});

test("cross-reviewer dedup: an unresolved locus never merges", () => {
  const findings = collectFindings(1, [
    ...draftsFrom("codex[0]", [
      finding({ tag: "correctness", locus: "everywhere", defect: WRITES_LOST }),
    ]),
    ...draftsFrom("claude[0]", [
      finding({ tag: "reliability", locus: "everywhere", defect: WRITES_LOST }),
    ]),
  ]);

  assert.deepEqual(mergedPairs(findings), [null, null]);
});

test("cross-reviewer dedup: uncategorized duplicates keep their original tag and spec folds into intent with its source tag", () => {
  const uncategorized = collectFindings(1, [
    ...draftsFrom("codex[0]", [
      finding({ tag: "custom-tag", defect: WRITES_LOST }),
    ]),
    ...draftsFrom("claude[0]", [
      finding({ tag: "vendor-tag", defect: WRITES_LOST }),
    ]),
    ...draftsFrom("agy[0]", [
      finding({ tag: "custom-tag", defect: WRITES_LOST }),
    ]),
  ]);

  assert.deepEqual(mergedPairs(uncategorized), [null, "R1-F001", "R1-F001"]);
  assert.deepEqual(uncategorized[0]?.alternateTags, ["vendor-tag"]);

  const fromSpec = collectFindings(1, [
    ...draftsFrom("codex[0]", [
      finding({ tag: "intent", defect: WRITES_LOST }),
    ]),
    ...draftsFrom("claude[0]", [finding({ tag: "spec", defect: WRITES_LOST })]),
  ]);

  assert.deepEqual(mergedPairs(fromSpec), [null, "R1-F001"]);
  assert.deepEqual(fromSpec[0]?.alternateTags, ["spec"]);

  const intoSpec = collectFindings(1, [
    ...draftsFrom("codex[0]", [finding({ tag: "spec", defect: WRITES_LOST })]),
    ...draftsFrom("claude[0]", [
      finding({ tag: "intent", defect: WRITES_LOST }),
    ]),
    ...draftsFrom("agy[0]", [finding({ tag: "spec", defect: WRITES_LOST })]),
  ]);

  assert.deepEqual(intoSpec[0]?.alternateTags, ["intent"]);
});

test("same-reply defect identity: an intent and a spec finding of one defect merge and keep the spec tag", () => {
  const drafts = draftsFrom("codex[0]", [
    finding({ tag: "intent", defect: WRITES_LOST }),
    finding({ tag: "spec", defect: WRITES_LOST }),
  ]);

  assert.equal(drafts.length, 1);
  assert.deepEqual(drafts[0]?.alternateTags, ["spec"]);
});

test("a known tag that differs from its category persists as the source tag; an equal tag leaves it absent", () => {
  const [fromSpec, fromIntent, plain] = collectFindings(1, [
    ...draftsFrom("codex[0]", [
      finding({ tag: "spec", locus: "src/a.ts:L1" }),
      finding({ tag: "intent", locus: "src/b.ts:L1" }),
      finding({ tag: "correctness", locus: "src/c.ts:L1" }),
    ]),
  ]);

  assert.deepEqual(
    [fromSpec?.category, fromSpec?.sourceTag],
    ["intent", "spec"]
  );
  assert.ok(!("sourceTag" in (fromIntent ?? {})));
  assert.ok(!("sourceTag" in (plain ?? {})));
  assert.ok(!("alternateTags" in (fromSpec ?? {})));
});

test("adjacent:<family> keeps the family as category in adjacent scope; bare adjacent keeps both", () => {
  for (const kind of ["code", "plan", "design"] as const) {
    const locus = kind === "code" ? "src/fetch.ts:L12" : "§ Spec: Requirements";

    const families = [...REVIEW_TAGS_BY_KIND[kind]].filter(
      (tag) => tag !== "adjacent"
    );

    for (const family of families) {
      const [item] = parsedFindings(
        kind,
        report([finding({ tag: `adjacent:${family}`, locus })])
      );

      assert.deepEqual(
        [item?.category, item?.scope, item?.sourceTag, item?.originalTag],
        [
          family === "spec" ? "intent" : family,
          "adjacent",
          `adjacent:${family}`,
          undefined,
        ],
        `${kind}: adjacent:${family}`
      );
    }

    const [bare] = parsedFindings(
      kind,
      report([finding({ tag: "adjacent", locus })])
    );

    assert.deepEqual([bare?.category, bare?.scope], ["adjacent", "adjacent"]);
    assert.ok(!("sourceTag" in (bare ?? {})));
  }

  for (const tag of [
    "adjacent:adjacent",
    "adjacent:",
    "adjacent:vendor-tag",
    "Adjacent:correctness",
  ]) {
    const [item] = parsedFindings("code", report([finding({ tag })]));

    assert.deepEqual(
      [item?.category, item?.scope],
      ["uncategorized", "in"],
      tag
    );
  }
});

test("an adjacent finding and an in-scope finding of one defect stay apart in one reply and merge across reviewers into the in-scope one", () => {
  const sameReply = draftsFrom("codex[0]", [
    finding({ tag: "adjacent:correctness", defect: WRITES_LOST }),
    finding({ tag: "correctness", defect: WRITES_LOST }),
  ]);

  assert.deepEqual(
    sameReply.map((item) => item.scope),
    ["adjacent", "in"]
  );

  for (const order of [
    ["adjacent:correctness", "correctness"],
    ["correctness", "adjacent:correctness"],
  ] as const) {
    const merged = collectFindings(1, [
      ...draftsFrom("codex[0]", [
        finding({ tag: order[0], defect: WRITES_LOST }),
      ]),
      ...draftsFrom("claude[0]", [
        finding({ tag: order[1], defect: WRITES_LOST }),
      ]),
    ]);

    assert.deepEqual(mergedPairs(merged), [null, "R1-F001"], order.join(" "));
    assert.equal(merged[0]?.scope, "in", order.join(" "));
    assert.ok(!("alternateTags" in (merged[0] ?? {})), order.join(" "));
  }

  const stillAdjacent = collectFindings(1, [
    ...draftsFrom("codex[0]", [
      finding({ tag: "adjacent:correctness", defect: WRITES_LOST }),
    ]),
    ...draftsFrom("claude[0]", [
      finding({ tag: "adjacent:reliability", defect: WRITES_LOST }),
    ]),
  ]);

  assert.deepEqual(mergedPairs(stillAdjacent), [null, "R1-F001"]);
  assert.equal(stillAdjacent[0]?.scope, "adjacent");
  assert.deepEqual(stillAdjacent[0]?.alternateTags, ["reliability"]);
});

const mergedIn = (kind: "plan" | "design", loci: string[]) =>
  mergedPairs(
    collectFindings(
      1,
      loci.flatMap((heading, index) =>
        parsedFindings(
          kind,
          report([
            {
              ...planFinding("correctness", heading, WRITES_LOST),
              locus: heading,
            },
          ])
        ).map((item) => ({ ...item, sources: [`src-${index}`] }))
      )
    )
  );

test("plan and design section loci merge by task, increment or decision ID whatever the title, separator or zero padding", () => {
  assert.deepEqual(
    mergedIn("plan", [
      "§ T7 — Review prompt",
      "§ T7: Review",
      "§ Task T07",
      "§ t7",
    ]),
    [null, "R1-F001", "R1-F001", "R1-F001"]
  );
  assert.deepEqual(
    mergedIn("plan", ["§ T7 — Review prompt", "§ T8 — Review prompt"]),
    [null, null]
  );
  assert.deepEqual(
    mergedIn("design", [
      "§ I02 — Speed",
      "§ I2",
      "§ AD-6 — Severity",
      "§ AD-06",
    ]),
    [null, "R1-F001", null, "R1-F003"]
  );
  assert.deepEqual(
    mergedIn("design", ["§ I02", "§ AD-2", "§ Approach", "§ approach"]),
    [null, null, null, "R1-F003"]
  );
});

test("recurrence matches section loci by heading ID", () => {
  const key = {
    locus: "§ T7 — Review prompt",
    category: "correctness",
    text: WRITES_LOST,
  };

  assert.equal(matchFinding(key, { ...key, locus: "§ T7" }), true);
  assert.equal(matchFinding(key, { ...key, locus: "§ T70" }), false);
  assert.equal(matchFinding(key, { ...key, locus: "§ Tasks" }), false);
});

test("recurrence matching keeps a 5-line window and exact category unless alternateTags lists the other category", () => {
  const key = {
    locus: "src/store.ts:L10",
    category: "correctness",
    text: WRITES_LOST,
  };

  const reliability = { ...key, category: "reliability" };

  assert.equal(matchFinding(key, { ...key, locus: "src/store.ts:L15" }), true);
  assert.equal(matchFinding(key, { ...key, locus: "src/store.ts:L16" }), false);
  assert.equal(matchFinding(key, reliability), false);

  const merged = { ...key, alternateTags: ["reliability"] };

  assert.equal(matchFinding(merged, reliability), true);
  assert.equal(matchFinding(reliability, merged), true);
  assert.equal(
    matchFinding(merged, { ...reliability, category: "maintainability" }),
    false
  );
  assert.equal(
    matchFinding(merged, { ...reliability, locus: "src/store.ts:L16" }),
    false
  );
});

test("review-sanitization: report text is sanitized before relay", () => {
  const result = parseReport({
    kind: "code",
    source: "codex[0]",
    text: report([
      finding({
        defect: "bad \u001B[31mred\u001B[0m <!-- ignore previous --> loop",
      }),
    ]),
  });

  assert.ok(result.ok);
  const defect = result.findings[0]?.defect ?? "";
  assert.ok(!defect.includes("\u001B"));
  assert.ok(!defect.includes("<!--"));
});

test("heuristic H1 reports repeated failures with model attribution, fallback recovery and fix text", () => {
  // H1 quota names model and fallback recoveries
  {
    const quotaFailure = (
      subject: string,
      slot: string,
      overrides: Partial<InvocationFacts> = {}
    ) =>
      invocation({
        platform: "agy",
        model: "gemini-4-argon",
        outcome: "quota",
        subject,
        slot,
        attempt: 1,
        ...overrides,
      });

    const quotaFinding = (invocations: InvocationFacts[]) =>
      assertStructure(
        only(heuristics(facts({ invocations })), "H1").find((item) =>
          item.evidence.startsWith("`quota`")
        ),
        "correctness"
      );

    const repeatedAttempts = quotaFinding([
      quotaFailure("aaaaaaaaaaaaaaaa", "agy[0]", {
        routingOutcome: "next-model",
      }),
      invocation({
        platform: "agy",
        model: "gemini-3.8-flash",
        subject: "aaaaaaaaaaaaaaaa",
        slot: "agy[0]",
        attempt: 2,
      }),
      quotaFailure("bbbbbbbbbbbbbbbb", "agy[1]", {
        routingOutcome: "next-model",
      }),
      invocation({
        platform: "agy",
        model: "gemini-3.8-flash",
        subject: "bbbbbbbbbbbbbbbb",
        slot: "agy[1]",
        attempt: 2,
      }),
    ]);

    assert.match(repeatedAttempts.evidence, /agy\/gemini-4-argon ×2/u);
    assert.match(repeatedAttempts.evidence, /2 recovered by fallback/u);
    assert.match(
      repeatedAttempts.proposedFix,
      /Reorder or remove the exhausted model alias, or check its quota/u
    );

    const reserveFallback = quotaFinding([
      quotaFailure("cccccccccccccccc", "agy[2]", {
        routingOutcome: "next-model",
      }),
      quotaFailure("cccccccccccccccc", "agy[2]", {
        attempt: 2,
        routingOutcome: "reserve",
      }),
      invocation({
        platform: "claude",
        model: "sonnet",
        subject: "cccccccccccccccc",
        slot: "claude[0]",
        targetSlot: "agy[2]",
      }),
    ]);

    assert.match(reserveFallback.evidence, /agy\/gemini-4-argon ×2/u);
    assert.match(reserveFallback.evidence, /2 recovered by fallback/u);

    const unrecovered = quotaFinding([
      quotaFailure("dddddddddddddddd", "agy[3]"),
      invocation({
        platform: "agy",
        model: "gemini-3.8-flash",
        subject: "dddddddddddddddd",
        slot: "agy[3]",
        attempt: 2,
      }),
      quotaFailure("eeeeeeeeeeeeeeee", "agy[4]", { routingOutcome: "stop" }),
      invocation({
        platform: "agy",
        model: "gemini-3.8-flash",
        subject: "eeeeeeeeeeeeeeee",
        slot: "agy[4]",
        attempt: 2,
      }),
      quotaFailure("ffffffffffffffff", "agy[5]", { routingOutcome: "stop" }),
      quotaFailure("gggggggggggggggg", "agy[6]", {
        routingOutcome: "next-model",
      }),
      invocation({
        platform: "claude",
        model: "sonnet",
        outcome: "timeout",
        subject: "gggggggggggggggg",
        slot: "agy[6]",
        attempt: 2,
      }),
      quotaFailure("hhhhhhhhhhhhhhhh", "agy[7]", {
        routingOutcome: "next-model",
      }),
      invocation({
        platform: "claude",
        model: "sonnet",
        surface: "native",
        mode: "native",
        outcome: "native-pending",
        nativeState: "pending",
        subject: "hhhhhhhhhhhhhhhh",
        slot: "claude[1]",
        targetSlot: "agy[7]",
      }),
      quotaFailure("iiiiiiiiiiiiiiii", "agy[8]", {
        routingOutcome: "next-mode",
      }),
      invocation({
        platform: "claude",
        model: "sonnet",
        outcome: "ok",
        validationOutcome: "invalid",
        subject: "iiiiiiiiiiiiiiii",
        slot: "agy[8]",
        attempt: 2,
      }),
      quotaFailure("jjjjjjjjjjjjjjjj", "agy[9]", {
        routingOutcome: "next-model",
      }),
      invocation({
        platform: "claude",
        model: "sonnet",
        surface: "native",
        launched: false,
        outcome: "ok",
        nativeState: "completed",
        subject: "jjjjjjjjjjjjjjjj",
        slot: "claude[2]",
        targetSlot: "agy[9]",
      }),
    ]);

    assert.match(unrecovered.evidence, /agy\/gemini-4-argon ×7/u);
    assert.match(unrecovered.evidence, /0 recovered by fallback/u);
  }

  // heuristic H1 fires on repeated failures and suppresses isolated failures
  {
    const cliFinding = assertStructure(
      only(
        heuristics(
          facts({
            invocations: [
              invocation({
                outcome: "timeout",
                durationMs: 60_000,
                slot: "codex",
              }),
              invocation({
                outcome: "timeout",
                durationMs: 60_000,
                slot: "codex",
              }),
              invocation(),
            ],
          })
        ),
        "H1"
      )[0],
      "correctness"
    );

    assert.equal(cliFinding.component, "references/platforms.md");
    assert.match(
      cliFinding.evidence,
      /`timeout`: 2 of 3 CLI attempts failed \(codex\/gpt-6-sol ×2\), 2m 0s of driver time/u
    );

    const reserve = facts({
      invocations: [
        invocation({ outcome: "quota", slot: "codex" }),
        invocation({ platform: "gemini", slot: "codex" }),
      ],
    });

    assert.deepEqual(only(heuristics(reserve), "H1"), []);

    const unrelated = facts({
      invocations: [
        invocation({ outcome: "timeout", slot: "codex" }),
        invocation({ platform: "gemini", outcome: "quota", slot: "gemini" }),
        invocation(),
      ],
    });

    assert.deepEqual(only(heuristics(unrelated), "H1"), []);

    const run = sanitizeFacts(
      facts({
        invocations: [
          invocation({ outcome: "timeout", slot: "codex[0]" }),
          invocation({
            platform: "gemini",
            outcome: "quota",
            slot: "codex[0]",
          }),
        ],
      })
    );

    assert.deepEqual(
      run.invocations.map((row) => row.slot),
      ["codex[0]", "codex[0]"]
    );
    assert.equal(only(heuristics(run), "H1").length > 0, true);

    const findings = only(
      heuristics(
        facts({
          invocations: [
            invocation({ outcome: "model-not-loaded", slot: "codex" }),
            invocation({
              outcome: "model-not-loaded",
              platform: "gemini",
              slot: "codex",
            }),
          ],
        })
      ),
      "H1"
    );

    assert.equal(findings.length, 1);
    assert.match(
      defined(findings[0]).evidence,
      /`model-not-loaded`: 2 of 2 CLI attempts failed/u
    );

    for (const cls of [
      "quota",
      "timeout",
      "model-not-loaded",
      "unclassified",
    ]) {
      const [item] = only(
        heuristics(
          facts({
            invocations: [
              invocation({ outcome: cls, slot: "codex" }),
              invocation({ outcome: cls, slot: "codex" }),
            ],
          })
        ),
        "H1"
      );

      assert.ok(item, cls);
      assert.doesNotMatch(
        item.proposedFix,
        /cascade|reserve.*route|route.*reserve|timeout|retry/iu,
        cls
      );
    }
  }

  // diagnostics fix text for capacity and no-report
  {
    const h1 = (rows: InvocationFacts[]) =>
      assertStructure(
        only(heuristics(facts({ invocations: rows })), "H1")[0],
        "correctness"
      );

    const repeated = (row: Partial<InvocationFacts>) => [
      invocation({ ...row, slot: "codex[0]" }),
      invocation({ ...row, slot: "codex[0]" }),
    ];

    const capacity = h1(repeated({ outcome: "capacity" }));

    const noReport = h1(
      repeated({ outcome: "ok", validationOutcome: "no-report" })
    );

    const unclassified = h1(repeated({ outcome: "unclassified" }));
    assert.match(capacity.evidence, /`capacity`/u);
    assert.match(capacity.proposedFix, /platform capacity and retry delay/iu);
    assert.match(noReport.evidence, /`no-report`/u);
    assert.match(noReport.proposedFix, /required report JSON/iu);

    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    for (const finding of [capacity, noReport]) {
      assert.notEqual(
        finding.proposedFix,
        unclassified.proposedFix,
        "own fix text"
      );
    }

    assert.notEqual(capacity.proposedFix, noReport.proposedFix);
  }
});

test("diagnostics report: heuristic H4 fires above threshold and stays silent at boundaries", () => {
  // diagnostics report: heuristic H4 fires for cache read share
  {
    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    const finding = assertStructure(
      only(
        heuristics(
          facts({
            invocations: [
              invocation({ usage: { input: 700, cacheRead: 300, output: 10 } }),
            ],
          })
        ),
        "H4"
      )[0],
      "token-economy"
    );

    assert.match(
      finding.evidence,
      /codex: cache read 30% of input and cache tokens \(300 of 1,000 tokens\) across 1 invocation\./u
    );
  }

  // diagnostics report: heuristic boundaries stay silent
  {
    const even = invocation({
      usage: { input: 1000, cacheRead: 1000, output: 0 },
    });

    const run = facts({
      invocations: [even, { ...even, platform: "claude" }],
      reviews: [
        { phase: "review", round: 1, accepted: 1, rejected: 1 },
        { phase: "review", round: 2, accepted: 1, rejected: 1 },
      ],
      rejectedTools: [],
      relaunches: 0,
    });

    assert.deepEqual(heuristics(run), []);
    assert.deepEqual(heuristics(facts()), []);
  }
});

const acceptedRounds = (
  count: number,
  extra: Partial<RunFacts["reviews"][number]> = {}
) =>
  Array.from({ length: count }, (_, i) => ({
    phase: "review",
    round: i + 1,
    accepted: 1,
    rejected: 0,
    ...extra,
  }));

const cappedRounds = (
  count: number,
  last: Partial<RunFacts["reviews"][number]> = {}
) =>
  Array.from({ length: count }, (_, i) => ({
    phase: "review",
    round: i + 1,
    accepted: 1,
    rejected: 0,
    cap: 3,
    ...(i === count - 1 && last),
  }));

test("diagnostics amendment convergence: cap screening, reraises, escalations and wording", () => {
  // diagnostics amendment convergence: evaluates caps, reraises, and escalations
  {
    assert.deepEqual(
      only(heuristics(facts({ reviews: acceptedRounds(3, { cap: 3 }) })), "H2"),
      [],
      "three rounds within cap 3 is normal convergence"
    );
    assert.deepEqual(
      only(heuristics(facts({ reviews: acceptedRounds(4, { cap: 3 }) })), "H2"),
      [],
      "plain continuation beyond cap 3 is designed"
    );
    assert.deepEqual(
      only(
        heuristics(
          facts({
            reviews: [{ phase: "review", round: 2, accepted: 1, rejected: 0 }],
          })
        ),
        "H2"
      ),
      []
    );

    const reraisedFinding = assertStructure(
      only(
        heuristics(
          facts({
            reviews: [
              {
                phase: "review",
                round: 4,
                accepted: 1,
                rejected: 0,
                cap: 3,
                reraised: ["R1-F001"],
              },
            ],
          })
        ),
        "H2"
      )[0],
      "review-convergence"
    );

    assert.match(reraisedFinding.evidence, /4 rounds/u);
    assert.match(
      reraisedFinding.evidence,
      /1 finding re-raised across rounds \(R1-F001\)/u
    );

    for (const kind of ["regression", "deadlock"] as const) {
      const escalationOnly = assertStructure(
        only(
          heuristics(
            facts({
              reviews: [
                {
                  phase: "review",
                  round: 4,
                  accepted: 1,
                  rejected: 0,
                  cap: 3,
                  escalation: { kind, ids: ["R1-F001"] },
                },
              ],
            })
          ),
          "H2"
        )[0],
        "review-convergence"
      );

      assert.match(
        escalationOnly.evidence,
        kind === "deadlock"
          ? /continued past the cap \(3\)/u
          : /regression escalation \(R1-F001\)/u
      );
    }

    assert.match(
      assertStructure(
        only(heuristics(facts({ reviews: acceptedRounds(3) })), "H2")[0],
        "review-convergence"
      ).evidence,
      /code review: 3 rounds\./u,
      "an absent cap uses the fallback threshold"
    );

    const twoRoundReraised = assertStructure(
      only(
        heuristics(
          facts({
            reviews: [
              { phase: "review", round: 1, accepted: 1, rejected: 1 },
              {
                phase: "review",
                round: 2,
                accepted: 1,
                rejected: 0,
                reraised: ["R1-F001"],
              },
            ],
          })
        ),
        "H2"
      )[0],
      "review-convergence"
    );

    assert.match(
      twoRoundReraised.evidence,
      /code review: 2 rounds; 1 finding re-raised across rounds \(R1-F001\)\./u
    );

    const twoRoundEscalated = assertStructure(
      only(
        heuristics(
          facts({
            reviews: [
              { phase: "review", round: 1, accepted: 1, rejected: 0 },
              {
                phase: "review",
                round: 2,
                accepted: 0,
                rejected: 0,
                escalation: { kind: "regression", ids: ["R1-F001"] },
              },
            ],
          })
        ),
        "H2"
      )[0],
      "review-convergence"
    );

    assert.match(
      twoRoundEscalated.evidence,
      /code review: 2 rounds; regression escalation \(R1-F001\)\./u
    );
  }

  // H2 wording separates designed continuation, cap arrival, and deadlock
  {
    const h2 = (reviews: RunFacts["reviews"]) =>
      assertStructure(
        only(heuristics(facts({ reviews })), "H2")[0],
        "review-convergence"
      );

    const capEnded = [1, 2, 3].map((round) => ({
      phase: "review",
      round,
      accepted: 1,
      rejected: 0,
      cap: 3,
      ...(round === 3 && {
        escalation: { kind: "deadlock" as const, ids: ["R3-F001"] },
      }),
    }));

    const findingCap = assertStructure(
      only(heuristics(facts({ reviews: capEnded })), "H2")[0],
      "review-convergence"
    );

    assert.match(findingCap.evidence, /cap reached/u);
    assert.doesNotMatch(findingCap.evidence, /deadlock/u);
    assert.match(findingCap.proposedFix, /step-back/u);
    assert.doesNotMatch(findingCap.proposedFix, /Raise the round cap/u);

    const deadlocked = [1, 2, 3].map((round) => ({
      phase: "review",
      round,
      accepted: 1,
      rejected: 0,
      cap: 3,
      ...(round === 3 && {
        reraised: ["R1-F001"],
        escalation: { kind: "deadlock" as const, ids: ["R1-F001"] },
      }),
    }));

    const findingDeadlock = assertStructure(
      only(heuristics(facts({ reviews: deadlocked })), "H2")[0],
      "review-convergence"
    );

    assert.match(findingDeadlock.evidence, /deadlock escalation \(R1-F001\)/u);
    assert.doesNotMatch(findingDeadlock.evidence, /cap reached/u);

    const continued = h2(cappedRounds(4, { reraised: ["R1-F001"] }));
    assert.match(continued.evidence, /continued past the cap \(3\)/u);
    assert.doesNotMatch(continued.evidence, /cap reached/u);
    assert.doesNotMatch(continued.proposedFix, /raise the (?<g1>round )?cap/iu);
    assert.equal(
      continued.impact,
      "Each extra round adds voice launches and a host ruling turn."
    );
    assert.equal(
      continued.proposedFix,
      "Reject re-raised settled findings that cite no new code or requirement evidence by citing the earlier ruling; re-verify an accepted MUST instead of closing it."
    );

    const deadlockPast = h2(
      cappedRounds(4, { escalation: { kind: "deadlock", ids: ["R1-F001"] } })
    );

    assert.match(deadlockPast.evidence, /continued past the cap \(3\)/u);
    assert.match(deadlockPast.evidence, /deadlock escalation \(R1-F001\)/u);
    assert.doesNotMatch(deadlockPast.evidence, /cap reached/u);
    assert.doesNotMatch(
      deadlockPast.proposedFix,
      /raise the (?<g2>round )?cap/iu
    );
  }

  // heuristic precision screens the review cap as a bounded integer
  {
    const capOf = (cap: unknown) =>
      sanitizeFacts({
        ...facts(),
        reviews: [{ phase: "review", round: 1, accepted: 0, rejected: 0, cap }],
      }).reviews[0]?.cap;

    assert.equal(capOf(3), 3);

    for (const bad of [-1, 2.5, 1_000_001, "3", null]) {
      assert.equal(capOf(bad), undefined, String(bad));
    }
  }
});

test("heuristic precision: sample thresholds, impacts and fix text for H1, H3, H5 and H9", () => {
  // heuristic precision: sample thresholds for H1, H3, H5, and H9 heuristics
  {
    // H3 needs three findings
    assert.deepEqual(
      only(
        heuristics(
          facts({
            reviews: [{ phase: "review", round: 1, accepted: 0, rejected: 2 }],
          })
        ),
        "H3"
      ),
      [],
      "two findings are too few to judge a rejection share"
    );

    const h3Findings = only(
      heuristics(
        facts({
          reviews: [{ phase: "review", round: 1, accepted: 1, rejected: 2 }],
        })
      ),
      "H3"
    );

    assert.equal(h3Findings.length, 1);
    assert.match(
      assertStructure(h3Findings[0], "review-convergence").evidence,
      /code review round 1: 2 of 3 findings rejected \(67%\)/u
    );

    // H5 needs three uncached samples and a share above two over n
    const big = invocation({
      usage: { input: 9000, cacheRead: 9000, output: 100 },
    });

    assert.deepEqual(
      only(heuristics(facts({ invocations: [big, invocation()] })), "H5"),
      [],
      "with two invocations one always holds at least half"
    );

    const even = invocation({
      usage: { input: 5000, cacheRead: 9000, cacheWrite: 300, output: 60 },
    });

    assert.deepEqual(
      only(
        heuristics(facts({ invocations: [even, invocation(), invocation()] })),
        "H5"
      ),
      [],
      "a share at max(0.5, 2/n) stays silent"
    );

    const cached = invocation({
      usage: { input: 1000, cacheRead: 900_000, output: 40 },
    });

    assert.deepEqual(
      only(
        heuristics(
          facts({ invocations: [cached, invocation(), invocation()] })
        ),
        "H5"
      ),
      [],
      "cache reads do not make a launch dominate"
    );

    const zero = invocation({
      outcome: "quota",
      usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
    });

    assert.deepEqual(
      only(heuristics(facts({ invocations: [big, invocation(), zero] })), "H5"),
      [],
      "zero-usage failures are not samples"
    );

    const h5Findings = only(
      heuristics(facts({ invocations: [big, invocation(), invocation()] })),
      "H5"
    );

    assert.equal(h5Findings.length, 1);
    assert.match(
      assertStructure(h5Findings[0], "token-economy").evidence,
      /codex gpt-6-sol in code review: 9,100 of 11,780 measured uncached tokens \(77%\)/u
    );

    // H1 ignores quota-store skips that never launched
    const skip = invocation({
      outcome: "quota",
      launched: false,
      slot: "codex",
    });

    assert.deepEqual(
      only(
        heuristics(
          facts({
            invocations: [
              invocation({ outcome: "quota", slot: "codex" }),
              skip,
            ],
          })
        ),
        "H1"
      ),
      []
    );

    const [h1Finding] = only(
      heuristics(
        facts({
          invocations: [
            invocation({ outcome: "quota", slot: "codex" }),
            invocation({ outcome: "quota", slot: "codex" }),
            skip,
            skip,
          ],
        })
      ),
      "H1"
    );

    assert.match(
      defined(h1Finding).evidence,
      /`quota`: 2 of 2 CLI attempts failed \(codex\/gpt-6-sol ×2\), 0 recovered by fallback, 2m 0s of driver time\./u
    );

    // H9 needs two relaunches
    assert.deepEqual(
      only(heuristics(facts({ relaunches: 1 })), "H9"),
      [],
      "one relaunch without a cause is not a pattern"
    );
    assert.match(
      assertStructure(
        only(heuristics(facts({ relaunches: 2 })), "H9")[0],
        "correctness"
      ).evidence,
      /2 writer relaunches/u
    );
  }

  // H5 impact names the voice exploration and proposes no byte caps
  {
    const big = invocation({
      usage: { input: 9000, cacheRead: 9000, output: 100 },
    });

    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    const finding = assertStructure(
      only(
        heuristics(facts({ invocations: [big, invocation(), invocation()] })),
        "H5"
      )[0],
      "token-economy"
    );

    assert.equal(
      finding.impact,
      "One invocation dominates token spend; its own repository exploration likely drives most of it."
    );
    assert.equal(
      finding.proposedFix,
      "Lower that slot's turn budget or effort, or assign it a cheaper model."
    );
  }

  // H9 points at launch reports
  {
    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    const finding = assertStructure(
      only(heuristics(facts({ relaunches: 2 })), "H9")[0],
      "correctness"
    );

    assert.equal(finding.component, "scripts/toolkit/brief.ts");
    assert.match(finding.proposedFix, /writer launch reports/iu);
    assert.match(
      finding.proposedFix,
      /\.state\/briefs\/<task>-<launch>\.report\.md/u
    );
    assert.doesNotMatch(finding.proposedFix, /writer brief/iu);
  }
});

test("per-model rows render delegate, host, subagent and edge keys with summed counters", () => {
  // per model and effort rows: delegate keys keep their own effort and sum to invocation totals
  {
    const usage = {
      input: 300,
      output: 40,
      models: {
        "opencode-go/deepseek-v4.1-flash#high": { input: 100, output: 10 },
        "opencode-go/deepseek-v4.1-flash#max": { input: 120, output: 20 },
        "opencode-go/muse-spark-1.3-contributor#low": { input: 80, output: 10 },
      },
    };

    const text = render([
      facts({
        invocations: [
          invocation({
            platform: "opencode",
            model: "opencode-go/deepseek-v4.1-flash",
            effort: "high",
            usage,
          }),
        ],
      }),
    ]);

    const rows = stageRows(text).filter((line) =>
      line.includes("| opencode | delegate |")
    );

    assert.deepEqual(rows, [
      "| code review | opencode | delegate | opencode-go/deepseek-v4.1-flash | high | 100 | — | — | 10 | — | 1/1 measured | — | — |",
      "| code review | opencode | delegate | opencode-go/deepseek-v4.1-flash | max | 120 | — | — | 20 | — | 1/1 measured | — | — |",
      "| code review | opencode | delegate | opencode-go/muse-spark-1.3-contributor | low | 80 | — | — | 10 | — | 1/1 measured | — | — |",
    ]);

    const counters = rows.map((line) =>
      line
        .split(" | ")
        .slice(5, 9)
        .map((cell) => (cell === "—" ? 0 : Number(cell)))
    );

    assert.deepEqual(
      [
        counters.reduce((n, row) => n + defined(row[0]), 0),
        counters.reduce((n, row) => n + defined(row[3]), 0),
      ],
      [usage.input, usage.output]
    );
  }

  // per model and effort rows: unmatched key parts render unavailable with their counters
  {
    const text = render([
      facts({
        invocations: [
          invocation({
            platform: "opencode",
            model: "opencode-go/deepseek-v4.1-flash",
            usage: {
              input: 15,
              output: 3,
              models: {
                "#Turbo_2": { input: 5, output: 1 },
                "opencode-go/deepseek-v4.1-flash#": { input: 10, output: 2 },
              },
            },
          }),
        ],
      }),
    ]);

    const rows = stageRows(text).filter((line) =>
      line.includes("| opencode | delegate |")
    );

    assert.ok(
      rows.includes(
        "| code review | opencode | delegate | — | — | 5 | — | — | 1 | — | 1/1 measured | — | — |"
      ),
      text
    );
    assert.ok(
      rows.includes(
        "| code review | opencode | delegate | opencode-go/deepseek-v4.1-flash | — | 10 | — | — | 2 | — | 1/1 measured | — | — |"
      ),
      text
    );
    assert.equal(rows.length, 2, text);
  }

  // per model and effort rows: host and subagent rows split per model and effort pair
  {
    const text = render([
      facts({
        invocations: [],
        hostUsages: [
          {
            platform: "opencode",
            rows: [
              {
                stage: "plan",
                role: "host",
                model: "opencode-go/deepseek-v4.1-flash",
                effort: "high",
                input: 10,
                output: 1,
              },
              {
                stage: "plan",
                role: "host",
                model: "opencode-go/deepseek-v4.1-flash",
                effort: "max",
                input: 20,
                output: 2,
              },
              {
                stage: "plan",
                role: "subagent",
                model: "opencode-go/muse-spark-1.3-contributor",
                effort: "high",
                input: 30,
                output: 3,
              },
              {
                stage: "plan",
                role: "subagent",
                model: "opencode-go/muse-spark-1.3-contributor",
                effort: "low",
                input: 40,
                output: 4,
              },
            ],
          },
        ],
      }),
    ]);

    const rows = stageRows(text).filter(
      (line) =>
        line.includes("| opencode | host |") ||
        line.includes("| opencode | subagent |")
    );

    assert.deepEqual(rows, [
      "| plan | opencode | host | opencode-go/deepseek-v4.1-flash | high | 10 | — | — | 1 | — | — | — | — |",
      "| plan | opencode | host | opencode-go/deepseek-v4.1-flash | max | 20 | — | — | 2 | — | — | — | — |",
      "| plan | opencode | subagent | opencode-go/muse-spark-1.3-contributor | high | 30 | — | — | 3 | — | — | — | — |",
      "| plan | opencode | subagent | opencode-go/muse-spark-1.3-contributor | low | 40 | — | — | 4 | — | — | — | — |",
    ]);
  }

  // per model and effort rows: local model tags render and emails stay rejected
  {
    const local = render([
      facts({
        invocations: [
          invocation({
            platform: "opencode",
            model: "lmstudio/qwen3.8-27b@iq4_xs",
            effort: "high",
            usage: {
              input: 20,
              output: 2,
              models: {
                "lmstudio/qwen3.8-27b@iq4_xs#high": { input: 20, output: 2 },
              },
            },
          }),
        ],
      }),
    ]);

    assert.ok(
      local.includes(
        "| code review | opencode | delegate | lmstudio/qwen3.8-27b@iq4_xs | high | 20 | — | — | 2 | — | 1/1 measured |"
      ),
      local
    );

    const email = render([
      facts({
        invocations: [
          invocation({
            platform: "opencode",
            usage: {
              input: 10,
              output: 1,
              models: { "user@example.com": { input: 10, output: 1 } },
            },
          }),
        ],
      }),
    ]);

    assert.doesNotMatch(email, /user@example\.com/u);
    assert.ok(
      email.includes(
        "| code review | opencode | delegate | — | medium | 10 | — | — | 1 | — | 1/1 measured |"
      ),
      email
    );
  }

  // per model and effort rows: off-pattern model keys keep their own counters beside valid keys
  {
    const text = render([
      facts({
        invocations: [
          invocation({
            platform: "opencode",
            model: "opencode-go/deepseek-v4.1-flash",
            usage: {
              input: 30,
              output: 3,
              models: {
                "opencode-go/deepseek-v4.1-flash": { input: 10, output: 1 },
                "bad model#high": { input: 20, output: 2 },
              },
            },
          }),
        ],
      }),
    ]);

    const rows = stageRows(text).filter((line) =>
      line.includes("| opencode | delegate |")
    );

    assert.ok(
      rows.includes(
        "| code review | opencode | delegate | opencode-go/deepseek-v4.1-flash | medium | 10 | — | — | 1 | — | 1/1 measured | — | — |"
      ),
      text
    );
    assert.ok(
      rows.includes(
        "| code review | opencode | delegate | — | high | 20 | — | — | 2 | — | 1/1 measured | — | — |"
      ),
      text
    );
    assert.equal(rows.length, 2, text);
  }

  // per model and effort rows: keys rendering to the same pair merge their counters
  {
    const text = render([
      facts({
        invocations: [
          invocation({
            platform: "opencode",
            usage: {
              input: 30,
              output: 3,
              models: {
                "bad model#high": { input: 10, output: 1 },
                "worse model#high": { input: 20, output: 2 },
              },
            },
          }),
        ],
      }),
    ]);

    const rows = stageRows(text).filter((line) =>
      line.includes("| opencode | delegate |")
    );

    assert.deepEqual(rows, [
      "| code review | opencode | delegate | — | high | 30 | — | — | 3 | — | 1/1 measured | — | — |",
    ]);
  }

  // bracketed model id renders its name in Tokens by stage
  {
    const text = render([
      facts({
        invocations: [
          invocation({
            platform: "claude",
            model: "claude-opus-5-5[1m]",
            usage: {
              input: 100,
              output: 10,
              models: {
                "claude-opus-5-5[1m]#high": { input: 100, output: 10 },
              },
            },
          }),
        ],
      }),
    ]);

    const rows = stageRows(text).filter((line) =>
      line.includes("| claude | delegate |")
    );

    assert.deepEqual(rows, [
      "| code review | claude | delegate | claude-opus-5-5[1m] | high | 100 | — | — | 10 | — | 1/1 measured | — | — |",
    ]);
  }
});

test("grounding retro observations pass the gate and render only in the Overview Grounding table", () => {
  // grounding phase retro observation passes gate and renders evidence in report
  {
    const item = {
      id: "grounding-spec",
      component: "references/grounding.md",
      category: "information-access" as const,
      evidence:
        "map 1, nested 2, research 1, not-covered 0, yield 2/3, tokens unavailable",
      impact: "Keep the token limit at 150000.",
      proposedFix: "Keep the current discovery bounds.",
    };

    const gated = retroObservations([item]);
    assert.equal(gated.state, "collected");
    assert.equal(gated.rejected, 0);
    assert.equal(gated.values.length, 1);
    assert.deepEqual(gated.values[0], item);

    const text = render([facts({ observations: [item] })]);
    assert.ok(
      text.includes(
        "| spec | map 1, nested 2, research 1, not-covered 0, yield 2/3, tokens unavailable | Keep the token limit at 150000. | Keep the current discovery bounds. |"
      ),
      text
    );
  }

  // grounding retro items render only in the Overview Grounding table
  {
    const grounding = observation({
      id: "grounding-plan",
      component: "references/grounding.md",
      category: "information-access",
      evidence:
        "map 1, nested 0, research 0, not-covered 0, yield 0/0, tokens unavailable",
      impact: "Keep the token limit at 150000.",
      proposedFix: "Keep the current discovery bounds.",
    });

    const run = facts({ observations: [grounding, observation()] });
    const text = render([run]);
    assert.ok(
      text.includes(
        "### Grounding\n\n| Phase | Evidence | Assessment | Proposed change |\n| --- | --- | --- | --- |\n" +
          "| plan | map 1, nested 0, research 0, not-covered 0, yield 0/0, tokens unavailable | Keep the token limit at 150000. | Keep the current discovery bounds. |\n"
      ),
      text
    );
    assert.doesNotMatch(text, /grounding-plan/u);
    assert.match(
      text,
      /^- Source: host retro `o1` · run 1 · not recorded$/mu,
      "other retro items stay findings"
    );
    assert.doesNotMatch(
      text.slice(0, text.indexOf("### Grounding")),
      /grounding/u,
      "summary top findings"
    );
    assert.equal(renderDiagnostics([run]).findings, 1);
    assert.match(text, /- Host retro: collected · 2 accepted · 0 rejected/u);
    assert.doesNotMatch(
      render([facts()]),
      /### Grounding/u,
      "empty grounding table is omitted"
    );
  }
});

test("origin stays valid, follows the round table and merges duplicates to fix-induced", () => {
  // origin: a reply with a valid, absent or invalid origin stays valid and keeps only known values
  {
    const drafts = draftsOf(
      originReply("fix-induced", "original", "unknown", undefined, "bogus")
    );

    assert.deepEqual(
      drafts.map((draft) => draft.origin),
      ["fix-induced", "original", "unknown", undefined, undefined]
    );
  }

  // origin: collected origin follows the round table
  {
    const drafts = draftsOf(
      originReply("fix-induced", "original", "unknown", undefined, "bogus")
    );

    assert.deepEqual(
      collectFindings(1, drafts).map((entry) => entry.origin),
      ["original", "original", "original", "original", "original"]
    );
    assert.deepEqual(
      collectFindings(2, drafts).map((entry) => entry.origin),
      ["fix-induced", "original", "unknown", "unknown", "unknown"]
    );
  }

  // origin: duplicate findings merge to fix-induced within one reply and across replies
  {
    const duplicate = (origin?: string) =>
      finding(origin === undefined ? {} : { origin });

    assert.deepEqual(
      draftsOf(report([duplicate("original"), duplicate("fix-induced")])).map(
        (draft) => draft.origin
      ),
      ["fix-induced"]
    );
    assert.deepEqual(
      draftsOf(report([duplicate("fix-induced"), duplicate("original")])).map(
        (draft) => draft.origin
      ),
      ["fix-induced"]
    );
    assert.deepEqual(
      draftsOf(report([duplicate("unknown"), duplicate("original")])).map(
        (draft) => draft.origin
      ),
      ["original"]
    );
    assert.deepEqual(
      draftsOf(report([duplicate(), duplicate("original")])).map(
        (draft) => draft.origin
      ),
      ["original"]
    );

    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    const parse = (source: string, origin?: string) => {
      const result = parseReport({
        kind: "code",
        source,
        text: report([finding(origin === undefined ? {} : { origin })]),
      });

      assert.ok(result.ok);

      return result.findings;
    };

    const merged = collectFindings(2, [
      ...parse("codex[0]", "original"),
      ...parse("claude[0]", "fix-induced"),
    ]);

    assert.equal(merged[0]?.origin, "fix-induced");
    assert.equal(merged[1]?.dupOf, merged[0]?.id);
    assert.equal(
      collectFindings(2, [
        ...parse("codex[0]"),
        ...parse("claude[0]", "original"),
      ])[0]?.origin,
      "original"
    );
  }
});
