import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  collectFindings,
  matchFinding,
} from "../../../../skills/dispatch/scripts/toolkit/domain/finding-identity.ts";
import {
  REVIEW_TAGS_BY_KIND,
  parseReport,
  requestAliases,
} from "../../../../skills/dispatch/scripts/toolkit/domain/review-reply.ts";
import {
  IMPACTS,
  TRIGGERS,
  severityOf,
} from "../../../../skills/dispatch/scripts/toolkit/domain/severity.ts";
import { defined } from "../../../helpers/guards.ts";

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

const failure = (text: string) => {
  const result = parseReport({ kind: "code", source: "codex[0]", text });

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

const SKILL_ROOT = fileURLToPath(
  new URL("../../../../skills/dispatch/", import.meta.url)
);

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
    // NOTE: CPU time, because wall time grows with the load of other test processes
    const started = process.cpuUsage();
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
    assert.ok(
      process.cpuUsage(started).user < 2_000_000,
      "malformed replies exceeded budget"
    );
  }

  // delegates-one-report-parse: failures are empty output, refusal, uncovered scope
  // oxlint-disable-next-line eslint/no-lone-blocks -- scoped block keeps fixture bindings isolated
  {
    assert.equal(failure("   "), "empty-output");
    assert.equal(failure("I'm unable to help with reviewing this."), "refusal");
    assert.equal(
      failure('{"status":"FINDINGS","findings":[{"sev'),
      "uncovered-scope"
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
      failure(report([finding(loose)]).slice(0, -12)),
      "uncovered-scope"
    );
  }

  // loose locus keeps findings: a marked finding never matches by location
  {
    const parseLoose = (source: string) => {
      const result = parseReport({
        kind: "plan",
        source,
        text: report([finding({ locus: "A – T5" })]),
      });

      assert.ok(result.ok);

      return result.findings;
    };

    const findings = collectFindings(1, [
      ...parseLoose("codex[0]"),
      ...parseLoose("claude[0]"),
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

    const parseOrigin = (source: string, origin?: string) => {
      const result = parseReport({
        kind: "code",
        source,
        text: report([finding(origin === undefined ? {} : { origin })]),
      });

      assert.ok(result.ok);

      return result.findings;
    };

    const merged = collectFindings(2, [
      ...parseOrigin("codex[0]", "original"),
      ...parseOrigin("claude[0]", "fix-induced"),
    ]);

    assert.equal(merged[0]?.origin, "fix-induced");
    assert.equal(merged[1]?.dupOf, merged[0]?.id);
    assert.equal(
      collectFindings(2, [
        ...parseOrigin("codex[0]"),
        ...parseOrigin("claude[0]", "original"),
      ])[0]?.origin,
      "original"
    );
  }
});
