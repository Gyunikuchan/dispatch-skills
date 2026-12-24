import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { REVIEW_PROMPT_INPUTS } from "../../../../scripts/fixtures/review-prompt-inputs.ts";
import { escapeRegExp } from "../../../../skills/dispatch/scripts/lib/escape-regexp.ts";
import {
  assembleTemplate,
  delegatePrompt,
  extractTemplate,
  fillTemplate,
  qualityCriteria,
  qualitySections,
  settledSection,
  slotText,
} from "../../../../skills/dispatch/scripts/toolkit/domain/prompt.ts";
import type { Settled } from "../../../../skills/dispatch/scripts/toolkit/domain/prompt.ts";
import type { QualityConsumer } from "../../../../skills/dispatch/scripts/toolkit/domain/quality-families.ts";
import {
  IMPACTS,
  TRIGGERS,
} from "../../../../skills/dispatch/scripts/toolkit/domain/severity.ts";
import {
  confirmationPrompt,
  designContextOf,
  reviewPrompt,
} from "../../../../skills/dispatch/scripts/toolkit/prompts.ts";
import type { RejectionRequest } from "../../../../skills/dispatch/scripts/toolkit/review-state.ts";
import { defined, narrow } from "../../../helpers/guards.ts";
import { designSource } from "../../../helpers/review-fixture.ts";

const SKILL_ROOT = path.resolve("skills/dispatch");

const occurrences = (haystack: string, part: string) =>
  haystack.split(part).length - 1;

const settledRows = (section: string) =>
  section.split("\n").filter((line) => line.startsWith("- "));

const rawConsumer = (value: string) =>
  narrow(
    value,
    (candidate): candidate is QualityConsumer => typeof candidate === "string"
  );

const SHARED_LINES = [
  "## shared",
  "<!-- for: all -->",
  "- Precedence: precedence.",
  "<!-- for: writer,verifier -->",
  "- Writer clause: writer-side text.",
  "<!-- for: code,plan,design -->",
  "- Reviewer clause: reviewer-side text.",
  "<!-- for: writer -->",
  "- Git rule: no writes.",
  "<!-- for: code,plan,design,writer -->",
  "- Altitude shared. Check <!-- slot:document-layers -->the layers link<!-- /slot:document-layers --> tail.",
  "<!-- for: author -->",
  "- Author-only: never rendered.",
];

const TESTING_LINES = [
  "## testing",
  "<!-- for: code,writer -->",
  "- **testing** — Testing gates.",
  "  1. Gate one.",
  "<!-- for: writer -->",
  "- Scoped marker.",
  "<!-- for: code,design -->",
  "- Prune: prune.",
];

const COMPLIANT_BAR = [
  ...SHARED_LINES,
  "## spec",
  "<!-- for: plan,design -->",
  "- **spec** — Spec rule.",
  "## code",
  "- **spec** — Code rule.",
  ...TESTING_LINES,
  "## plan",
  "- **architecture** — Plan rule.",
  "## design",
  "- **architecture** — Design rule.",
].join("\n");

const FENCED_BAR = [
  ...SHARED_LINES,
  "## code",
  "- **spec** — Code rule.",
  "```markdown",
  "## code",
  "fenced",
  "```",
  "real",
  ...TESTING_LINES,
].join("\n");

/** The bar with one `## <section>` replaced, heading included, by `by`. */
const replaceSection = (bar: string, section: string, by: string) =>
  bar.replace(new RegExp(`^## ${section}\\n(?:(?!## ).*\\n?)*`, "mu"), by);

test("settled rows render accepted, duplicate, rejected and unconfirmed rulings", () => {
  const pending = {
    id: "R1-F001",
    locus: "§ Work",
    defect: "Unbounded writes",
    ruling: "rejected",
    reason: "Writes have a bound",
    severity: "MUST",
  };

  assert.equal(settledSection([pending]), "");
  assert.match(
    settledSection([{ ...pending, rejectionConfirmed: true }]),
    /Settled in earlier rounds/u
  );
  assert.match(
    settledSection([{ ...pending, severity: "SHOULD" }]),
    /R1-F001/u
  );

  // Accepted rows show the ruling rationale; rows accepted since the previous round are marked new.
  const accepted = {
    id: "R3-F001",
    locus: "§ Tasks",
    defect: "First line of the defect.\nSecond line elaborates.",
    ruling: "accepted",
    reason: "Applied the fix in the reworked section.",
  };

  assert.deepEqual(settledRows(settledSection([accepted])), [
    "- R3-F001 § Tasks: First line of the defect. — accepted: Applied the fix in the reworked section.",
  ]);

  const clipped = {
    ...accepted,
    id: "R3-F002",
    defect: `${"x".repeat(130)}\nmore`,
  };

  assert.deepEqual(settledRows(settledSection([clipped])), [
    `- R3-F002 § Tasks: ${"x".repeat(119)}… — accepted: Applied the fix in the reworked section.`,
  ]);
  assert.match(
    settledSection([{ ...accepted, reason: `${"r".repeat(130)}\nignored` }]),
    new RegExp(`accepted: ${"r".repeat(119)}…`, "u")
  );
  assert.deepEqual(
    settledRows(
      settledSection([{ ...accepted, reason: "" }], new Set([accepted.id]))
    ),
    ["- R3-F001 § Tasks: First line of the defect. — accepted (new)"]
  );

  const older: Settled = {
    id: "R1-F001",
    locus: "§ Scope",
    defect: "Older accepted defect.",
    ruling: "accepted",
    reason: "Fixed earlier",
  };

  const fresh: Settled = {
    id: "R2-F001",
    locus: "§ Tasks",
    defect: "Step order skips lint",
    ruling: "accepted",
    reason: "Fixed now",
  };

  const freshMust: Settled = {
    id: "R2-F002",
    locus: "§ Guard",
    severity: "MUST",
    defect: `${"m".repeat(130)}\nKeep full MUST detail.`,
    ruling: "accepted",
    reason: "Fixed guard",
  };

  const rendered = settledSection(
    [older, fresh, freshMust],
    new Set(["R2-F001", "R2-F002"])
  );

  assert.ok(
    rendered.includes(
      "- R1-F001 § Scope: Older accepted defect. — accepted: Fixed earlier\n"
    ),
    "older accepted row omits (new)"
  );
  assert.ok(
    rendered.includes(
      "- R2-F001 § Tasks: Step order skips lint — accepted (new): Fixed now\n"
    ),
    "accepted-since row marked (new)"
  );
  assert.ok(
    rendered.includes(
      `- R2-F002 § Guard: ${"m".repeat(130)}\nKeep full MUST detail. — accepted (new): Fixed guard\n`
    ),
    "accepted MUST keeps full defect and (new)"
  );

  const prompt = reviewPrompt("plan", {
    ...reviewContext("plan"),
    round: 2,
    settled: [older, fresh],
    interRound: {
      diff: "inter-round.diff",
      accepted: [{ id: "R2-F001", locus: "§ Tasks" }],
    },
  });

  assert.ok(
    prompt.includes(
      "- R1-F001 § Scope: Older accepted defect. — accepted: Fixed earlier\n"
    )
  );
  assert.ok(
    prompt.includes(
      "- R2-F001 § Tasks: Step order skips lint — accepted (new): Fixed now\n"
    )
  );
  assert.ok(
    prompt.includes(
      "### Since the previous round\nInter-round diff: inter-round.diff\n"
    )
  );
  assert.doesNotMatch(prompt, /Check these accepted-finding loci/u);

  // Duplicate rows resolve the original finding id or keep the reason.
  const duplicate = {
    id: "R4-F002",
    locus: "§ Tasks",
    defect: "A repeated defect.",
    ruling: "duplicate",
    reason: "Duplicate of R1-F004.",
  };

  assert.deepEqual(settledRows(settledSection([duplicate])), [
    "- R4-F002 § Tasks — duplicate of R1-F004",
  ]);

  for (const [id, reason, expected, absent] of [
    [
      "R4-F004",
      `R4-F004 repeats the point. ${"z".repeat(130)} R1-F004`,
      "- R4-F004 § Tasks — duplicate of R1-F004",
      undefined,
    ],
    [
      "R4-F005",
      `${"z".repeat(130)} Duplicate of R1-F006`,
      "- R4-F005 § Tasks — duplicate of R1-F006",
      undefined,
    ],
    [
      "R4-F007",
      `Duplicate of R1-F004. ${"z".repeat(130)} R2-F005`,
      "- R4-F007 § Tasks — duplicate of R1-F004",
      /R2-F005/u,
    ],
    [
      "R4-F008",
      `Duplicate of R4-F008. ${"z".repeat(130)} R1-F006`,
      "- R4-F008 § Tasks — duplicate of R1-F006",
      undefined,
    ],
    [
      "R4-F009",
      `Duplicate of R1-F001 ${"z".repeat(110)} R2-F009`,
      "- R4-F009 § Tasks — duplicate of R1-F001",
      /R2-F009/u,
    ],
  ] as const) {
    const row = defined(
      settledRows(
        settledSection([
          {
            id,
            locus: "§ Tasks",
            defect: "A repeated defect.",
            ruling: "duplicate",
            reason,
          },
        ])
      )[0]
    );

    assert.equal(row, expected, id);

    if (absent) {
      assert.doesNotMatch(row, absent, id);
    }
  }

  assert.deepEqual(
    settledRows(
      settledSection([
        {
          id: "R4-F006",
          locus: "§ Tasks",
          defect: "A repeated defect.",
          ruling: "duplicate",
          reason: "No original id.",
        },
      ])
    ),
    ["- R4-F006 § Tasks — duplicate: No original id."]
  );
  assert.deepEqual(
    settledRows(
      settledSection([
        {
          id: "R4-F003",
          locus: "§ Tasks",
          defect: "A repeated defect.",
          ruling: "duplicate",
          reason: "z".repeat(140),
        },
      ])
    ),
    [`- R4-F003 § Tasks — duplicate: ${"z".repeat(119)}…`]
  );
  assert.deepEqual(
    settledRows(
      settledSection([
        {
          id: "R4-F010",
          locus: "§ Tasks",
          defect: "A repeated defect.",
          ruling: "duplicate",
          reason: "Duplicate of R4-F010.",
        },
      ])
    ),
    ["- R4-F010 § Tasks — duplicate: Duplicate of R4-F010."]
  );

  // A duplicate MUST shows its whole defect, so a reviewer can see a wrong match.
  const defect = `${"d".repeat(130)}\nSecond line of the defect.`;

  assert.ok(
    settledSection([{ ...duplicate, severity: "MUST", defect }]).includes(
      `- R4-F002 § Tasks: ${defect} — duplicate of R1-F004\n`
    )
  );

  // Rejected and deferred rows keep the full rationale text.
  const rejected = {
    id: "R1-F003",
    locus: "§ T2",
    defect: "Full defect text\nwith a second line.",
    ruling: "rejected",
    reason: "Full rationale that explains the rejection.",
  };

  const deferred = {
    ...rejected,
    id: "R1-F004",
    defect: "Deferred defect.",
    ruling: "deferred",
    reason: "Deferred as a follow-up.",
  };

  const section = settledSection([rejected, deferred]);

  for (const entry of [rejected, deferred]) {
    assert.ok(
      section.includes(
        `- ${entry.id} ${entry.locus}: ${entry.defect} — ${entry.ruling}: ${entry.reason}`
      ),
      entry.id
    );
  }

  assert.ok(!section.includes("…"), "ruled rows keep the full text");
});

test("settled rows append the refuted rating on accepted, rejected and deferred rows only", () => {
  const plain = {
    id: "R1-F001",
    locus: "§ Work",
    defect: "Unbounded writes",
    ruling: "accepted",
    reason: "Bounded",
  };

  const rated = { ...plain, rating: "degrades/contrived (CONSIDER)" };

  const tag = " [rating: degrades/contrived (CONSIDER)]";

  assert.deepEqual(
    settledRows(
      settledSection([
        rated,
        { ...rated, id: "R1-F002", ruling: "rejected", severity: "SHOULD" },
        { ...rated, id: "R1-F003", ruling: "deferred" },
        { ...rated, id: "R1-F004", ruling: "duplicate" },
        { ...plain, id: "R1-F005" },
      ])
    ),
    [
      `- R1-F001 § Work: Unbounded writes — accepted: Bounded${tag}`,
      `- R1-F002 § Work: Unbounded writes — rejected: Bounded${tag}`,
      `- R1-F003 § Work: Unbounded writes — deferred: Bounded${tag}`,
      "- R1-F004 § Work — duplicate: Bounded",
      "- R1-F005 § Work: Unbounded writes — accepted: Bounded",
    ]
  );
});

const refutedRequest: RejectionRequest = {
  requestId: "a".repeat(64),
  review: "plan-work.plan",
  finding: "R1-F001",
  rulingSeq: 3,
  claim: {
    id: "R1-F001",
    severity: "MUST",
    impact: "blocks",
    trigger: "realistic",
    category: "correctness",
    locus: "§ Work",
    defect: "Writes are unbounded",
    proposedFix: "Bound each write",
    sources: ["agy[0]"],
    scope: "in",
    origin: "original",
  },
  rationale: "The captured implementation bounds each write",
  target: { base: "b".repeat(40), head: "c".repeat(40) },
  spec: { path: "mission.spec.md", hash: `sha256:${"a".repeat(64)}` },
  sourceSlots: ["agy[0]"],
};

const RATING_LINES = [
  "Original rating: blocks/realistic (MUST)",
  "Host rating: blocks/contrived (SHOULD)",
];

test("confirmation and review prompts show the refuted rating before the host rejection only when refuted", () => {
  const refuted = {
    ...refutedRequest,
    rating: {
      impact: "blocks" as const,
      trigger: "contrived" as const,
      severity: "SHOULD" as const,
    },
  };

  const compact = confirmationPrompt("plan", {
    skillRoot: SKILL_ROOT,
    spec: refuted.spec,
    artifact: "work.plan.md",
    target: refuted.target,
    scope: "Re-review round 2 (confirmation-only)",
    requests: [refuted],
  });

  assert.ok(
    compact.includes(
      `- Proposed fix: Bound each write\n${RATING_LINES.map((line) => `- ${line}`).join("\n")}\n- Host rejection: The captured implementation bounds each write`
    )
  );

  const standard = reviewPrompt("plan", {
    ...reviewContext("plan"),
    round: 2,
    requests: [refuted],
  });

  assert.ok(
    standard.includes(
      `Proposed fix: Bound each write\n${RATING_LINES.join("\n")}\nHost rejection: The captured implementation bounds each write\n`
    )
  );

  for (const prompt of [
    confirmationPrompt("plan", {
      skillRoot: SKILL_ROOT,
      spec: refuted.spec,
      artifact: "work.plan.md",
      target: refuted.target,
      scope: "Re-review round 2 (confirmation-only)",
      requests: [refutedRequest],
    }),
    reviewPrompt("plan", {
      ...reviewContext("plan"),
      round: 2,
      requests: [refutedRequest],
    }),
  ]) {
    assert.doesNotMatch(prompt, /rating:/u);
    assert.match(prompt, /Host rejection: The captured/u);
  }
});

const full = (requests: RejectionRequest[]) =>
  reviewPrompt("plan", { ...reviewContext("plan"), round: 2, requests });

test("full and compact prompts show each rejection request by its finding ID and the ruling sequence only when a finding has two", () => {
  const first = { ...refutedRequest, requestId: "9".repeat(64) };

  const second = {
    ...first,
    requestId: "d".repeat(64),
    rulingSeq: 5,
  };

  const other = {
    ...first,
    requestId: "e".repeat(64),
    finding: "R1-F002",
  };

  const compact = (requests: RejectionRequest[]) =>
    confirmationPrompt("plan", {
      skillRoot: SKILL_ROOT,
      spec: refutedRequest.spec,
      artifact: "work.plan.md",
      target: refutedRequest.target,
      scope: "Re-review round 2 (confirmation-only)",
      requests,
    });

  for (const render of [compact, full]) {
    const one = render([first]);

    assert.ok(one.includes("Request ID: `R1-F001`"), one);
    assert.ok(!one.includes(first.requestId), "no hash shown");

    const several = render([first, second, other]);

    for (const alias of ["R1-F001@3", "R1-F001@5", "R1-F002"]) {
      assert.ok(several.includes(`Request ID: \`${alias}\``), alias);
    }

    assert.ok(!several.includes("Request ID: `R1-F001`"));
  }
});

const DECISION = {
  id: "ceiling:plan-x.plan:4",
  summary: "re-author: Keep the compact stdout line",
  quote: "approve",
};

const DECISION_ROW =
  '- ceiling:plan-x.plan:4 — user decision: re-author: Keep the compact stdout line — quote: "approve"';

// NOTE: parity: confirmationPrompt and the re-review prompt read this sentence from review-prompt.md.
const CLOSED =
  "Listed user decisions are closed; re-raise one only with evidence that was not available when the user decided.";

const READ_ONLY =
  // NOTE: parity: the full, confirmation and delegate prompts hold this exact sentence once.
  "Work read-only: output only your reply; launch no subagents.";

const confirmation = (settled?: readonly (typeof DECISION)[]) =>
  confirmationPrompt("plan", {
    skillRoot: SKILL_ROOT,
    spec: { path: "mission.spec.md", hash: `sha256:${"a".repeat(64)}` },
    artifact: "work.plan.md",
    target: { base: "b".repeat(40), head: "c".repeat(40) },
    scope: "Re-review round 2 (confirmation-only)",
    requests: [],
    ...(settled && { settled }),
  });

test("user decision: settled rows render the resolution summary and quote after ruling rows", () => {
  const ruling = {
    id: "R1-F001",
    locus: "§ Work",
    defect: "Unbounded writes",
    ruling: "accepted",
    reason: "Bounded",
  };

  assert.deepEqual(settledRows(settledSection([ruling, DECISION])), [
    "- R1-F001 § Work: Unbounded writes — accepted: Bounded",
    DECISION_ROW,
  ]);
});

test("user decision: summary and quote keep only their first line, clipped to 120 characters", () => {
  const decision = {
    id: "recurrence:plan-x.plan:R2-F001:g1",
    summary: "s".repeat(130),
    quote: `${"q".repeat(130)}\n- R9-F009 forged row`,
  };

  assert.deepEqual(settledRows(settledSection([decision])), [
    `- recurrence:plan-x.plan:R2-F001:g1 — user decision: ${"s".repeat(119)}… — quote: "${"q".repeat(119)}…"`,
  ]);
});

test("user decision: confirmation prompt lists decisions before the Context block and stays unchanged without them", () => {
  const plain = confirmation();
  assert.doesNotMatch(
    plain,
    /Settled in earlier rounds|Listed user decisions/u
  );
  assert.equal(confirmation([]), plain);
  assert.ok(
    confirmation([DECISION]).includes(
      `### Settled in earlier rounds\n${DECISION_ROW}\n${CLOSED}\n\n### Context`
    )
  );
});

const compactPrompt = (requests: RejectionRequest[]) =>
  confirmationPrompt("plan", {
    skillRoot: SKILL_ROOT,
    spec: refutedRequest.spec,
    artifact: "work.plan.md",
    target: refutedRequest.target,
    scope: "Re-review round 2 (confirmation-only)",
    requests,
  });

const REQUEST_RULES = defined(
  /^## Request rules template\n\n```markdown\n(?<rules>.*?)\n```$/msu.exec(
    readFileSync(
      path.join(SKILL_ROOT, "references/templates/review-prompt.md"),
      "utf-8"
    )
  )?.groups?.["rules"]
);

test("compact and full prompts share the request rules and the read-only sentence and limit Git to inspection", () => {
  // NOTE: gate: silence never closes a MUST finding.
  assert.match(REQUEST_RULES, /omission is not confirmation/u);

  for (const prompt of [
    compactPrompt([refutedRequest]),
    full([refutedRequest]),
  ]) {
    for (const part of [READ_ONLY, REQUEST_RULES]) {
      assert.equal(occurrences(prompt, part), 1, part);
    }

    assert.match(prompt, /Git for inspection only/u);
  }
});

test("a rejected claim that quotes a template variable or a slot marker stays literal in both prompts", () => {
  const quoting = {
    ...refutedRequest,
    claim: {
      ...refutedRequest.claim,
      defect: "Fills <Spec Path> and <<slot:quality>>",
    },
    rationale: "Quotes <Review Scope>, <Target> and <<slot:readonly>>",
  };

  for (const prompt of [compactPrompt([quoting]), full([quoting])]) {
    assert.ok(prompt.includes("Fills <Spec Path> and <<slot:quality>>"));
    assert.ok(
      prompt.includes("Quotes <Review Scope>, <Target> and <<slot:readonly>>")
    );
  }
});

const templates = new URL(
  "../../../../skills/dispatch/references/templates/",
  import.meta.url
);

const read = (base: URL, name: string) =>
  readFileSync(new URL(name, base), "utf-8");

const specStage = read(templates, "../spec-stage.md");

const reviewKinds = ["code", "plan", "design"] as const;

/** A bullet line that names every token: the shape of a rule that a rewrite may reword but keeps its commands and terms. */
const lineWithAll = (criteria: string, tokens: readonly string[]) =>
  criteria
    .split("\n")
    .some((line) =>
      tokens.every((token) =>
        new RegExp(`(?<![\\w-])${escapeRegExp(token)}(?![\\w-])`, "u").test(
          line
        )
      )
    );

const reviewContext = (kind: (typeof reviewKinds)[number], rotation = 0) => ({
  skillRoot: SKILL_ROOT,
  spec: {
    path: defined(REVIEW_PROMPT_INPUTS[kind]["Spec Path"]),
    hash: defined(REVIEW_PROMPT_INPUTS[kind]["Spec Hash"]),
  },
  artifact: defined(
    REVIEW_PROMPT_INPUTS[kind][kind === "design" ? "Design Path" : "Plan Path"]
  ),
  ...(kind === "code" && {
    planPath: defined(REVIEW_PROMPT_INPUTS.code["Plan Path"]),
    taskSummary: defined(REVIEW_PROMPT_INPUTS.code["Task Summary"]),
  }),
  scope: defined(REVIEW_PROMPT_INPUTS[kind]["Review Scope"]),
  rotation,
  round: 1,
});

// The production render of each review kind at round 1.
const assembled = (kind: (typeof reviewKinds)[number]) =>
  reviewPrompt(kind, reviewContext(kind));

test("prompt fill validates declared values single-pass", () => {
  assert.throws(
    () => fillTemplate("<A> <B>", ["A", "B"], { A: "1" }),
    /Missing value\(s\) for declared variable\(s\): B/u
  );
  assert.throws(
    () => fillTemplate("<A>", ["A"], { A: "1", C: "3" }),
    /Unknown variable\(s\).*C/u
  );
  assert.equal(
    fillTemplate("<A> at <file>:L<line> tag <tag>", ["A"], { A: "<A> <tag>" }),
    "<A> <tag> at <file>:L<line> tag <tag>"
  );
});

test("prompt: declared variables and body are extracted from the Markdown template", () => {
  const { variables, template } = extractTemplate(
    "# X\n\n## Prompt template\n- `<Name>` — who\n````markdown\nHi <Name>\n````\n"
  );

  assert.deepEqual(variables, ["Name"]);
  assert.equal(fillTemplate(template, variables, { Name: "Ada" }), "Hi Ada");
});

test("each review kind prompt fills the spec hash and states the reviewer bar once", () => {
  for (const kind of reviewKinds) {
    const prompt = assembled(kind);

    assert.ok(
      prompt.includes(defined(REVIEW_PROMPT_INPUTS[kind]["Spec Hash"]))
    );
    assert.equal(
      // NOTE: gate: reviewers work read-only and launch no subagents.
      occurrences(prompt, READ_ONLY),
      1,
      `${kind}: reviewer read-only and subagent bar`
    );
  }
});

const familyBullets = (prompt: string) =>
  [...prompt.matchAll(/^- \*\*(?<g1>[^*]+)\*\* —/gmu)].map((match) =>
    defined(match[1])
  );

// Every line outside the family bullets keeps its position under rotation.
const fixedSkeleton = (prompt: string) =>
  prompt
    .split("\n")
    .map((line) => (/^- \*\*[^*]+\*\* —/u.test(line) ? "<family>" : line));

test("review voices receive identical guidance with their families in rotated order", () => {
  for (const kind of reviewKinds) {
    const base = reviewPrompt(kind, reviewContext(kind));
    const families = familyBullets(base);

    for (const rotation of [1, 2]) {
      const prompt = reviewPrompt(kind, reviewContext(kind, rotation));

      assert.equal(
        familyBullets(prompt)[0],
        families[rotation],
        `${kind}: first family at rotation ${rotation}`
      );
      assert.deepEqual(
        prompt.split("\n").toSorted(),
        base.split("\n").toSorted(),
        `${kind}: line multiset at rotation ${rotation}`
      );
      assert.deepEqual(
        fixedSkeleton(prompt),
        fixedSkeleton(base),
        `${kind}: fixed lines at rotation ${rotation}`
      );
    }
  }
});

test("assembleTemplate binds slots and rejects mismatches", () => {
  const frame =
    "## Prompt template\n````markdown\n<<slot:a>> <<slot:b>>\n````\n";

  const single = "## Prompt template\n````markdown\n<<slot:a>>\n````\n";
  assert.throws(
    () => assembleTemplate(single, "## b\ntext\n"),
    /no section for slot/u
  );
  assert.throws(
    () => assembleTemplate(single, "## a\nx\n## b\ny\n"),
    /no frame slot/u
  );
  assert.throws(
    () =>
      assembleTemplate(frame, "## a\nx\n## b\ny\n", undefined, ["## b\nz\n"]),
    /declares section "b" twice/u
  );
  assert.throws(
    () =>
      assembleTemplate(frame, "## a\nx\n", undefined, [
        "## b\ny\n",
        "## b\nz\n",
      ]),
    /declares section "b" twice/u
  );

  const { variables, template } = assembleTemplate(
    "## Prompt template\n- `<A>` — frame\n````markdown\n<<slot:a>> <<slot:b>>\n````\n",
    "## a\nkind\n",
    undefined,
    ["- `<S>` — shared\n\n## b\nshared <S>\n"]
  );

  assert.equal(template, "kind shared <S>");
  assert.deepEqual(variables, ["A", "S"]);
});

test("the reply line of every review prompt offers the impact and trigger values that the parser accepts, and no severity", () => {
  for (const kind of reviewKinds) {
    const reply = defined(
      assembled(kind)
        .split("\n")
        .find((line) => line.startsWith('{"status":"FINDINGS"'))
    );

    assert.ok(
      reply.includes(
        `"findings":[{"impact":"${IMPACTS.join("|")}","trigger":"${TRIGGERS.join("|")}","locus"`
      ),
      kind
    );
    assert.doesNotMatch(reply, /"severity"/u, kind);
  }
});

// SECTION: Quality bar

const qualityConsumers = Object.keys(qualitySections).map(rawConsumer);

/** The Git write commands that a writing consumer must never run; one bullet of the bar names them all. */
const GIT_WRITE = [
  "Run no",
  "Git",
  "add",
  "stash",
  "commit",
  "checkout",
  "reset",
  "restore",
];

test("the shipped bar gives each gate rule to exactly the consumers that act on it", () => {
  const bar = read(templates, "quality-bar.md");
  const fixBar = slotText(bar, "fix-bar");

  for (const consumer of qualityConsumers) {
    const criteria = qualityCriteria(bar, consumer, 0, specStage);

    assert.equal(
      lineWithAll(criteria, GIT_WRITE),
      consumer === "writer",
      `${consumer}: Git write ban`
    );
    assert.equal(
      occurrences(criteria, fixBar),
      ["code", "plan", "design", "writer"].includes(consumer) ? 1 : 0,
      `${consumer}: fix bar`
    );
    assert.equal(
      criteria
        .split("\n")
        .filter((line) =>
          /^\s+[1-4]\. (?:Contract|Defect|Oracle|Unique kill):/u.test(line)
        ).length,
      consumer === "code" ? 4 : 0,
      `${consumer}: test retention gates`
    );
  }
});

test("a quality slice holds exactly the tagged bullets of the sections its consumer reads, without tags", () => {
  const readers = {
    "- Precedence: precedence.": qualityConsumers,
    "- Reviewer clause:": ["code", "plan", "design"],
    "- Writer clause:": ["writer", "verifier"],
    "- Git rule:": ["writer"],
    "- Author-only:": [],
    "- **spec** — Spec rule.": ["plan", "design"],
    "- **spec** — Code rule.": ["code", "writer"],
    "- **testing** — Testing gates.": ["code", "writer"],
    "- Scoped marker.": ["writer"],
    // The design consumer is tagged, but it reads no testing section.
    "- Prune: prune.": ["code"],
    "- **architecture** — Plan rule.": ["plan"],
    "- **architecture** — Design rule.": ["design"],
  } as const satisfies Record<string, readonly QualityConsumer[]>;

  for (const consumer of qualityConsumers) {
    const criteria = render(COMPLIANT_BAR, consumer);

    assert.doesNotMatch(criteria, /<!--|for:/u, consumer);

    for (const [bullet, audience] of Object.entries(readers)) {
      assert.equal(
        occurrences(criteria, bullet),
        audience.some((reader) => reader === consumer) ? 1 : 0,
        `${consumer}: ${bullet}`
      );
    }
  }
});

const render = (markdown: string, consumer: QualityConsumer = "code") =>
  qualityCriteria(markdown, consumer, 0, specStage);

test("quality selection fails closed on a missing, empty or repeated section, an unknown consumer and a bad audience tag", () => {
  const bar = COMPLIANT_BAR;

  for (const [consumer, section] of [
    ["code", "testing"],
    ["plan", "spec"],
    ["explorer", "shared"],
  ] as const) {
    assert.throws(() => render(replaceSection(bar, section, ""), consumer), {
      message: `Missing quality section: ${section}`,
    });
    assert.throws(
      () => render(replaceSection(bar, section, `## ${section}\n`), consumer),
      {
        message: `Empty quality section: ${section}`,
      }
    );
  }

  assert.throws(
    () => render(`${bar}\n## shared\nagain`),
    /declares section "shared" twice/u
  );

  for (const consumer of ["bogus-consumer", "__proto__", "toString"]) {
    assert.throws(() => render(bar, rawConsumer(consumer)), {
      message: `Unknown quality consumer: ${consumer}`,
    });
  }

  assert.throws(
    () => render(bar.replace("<!-- for: all -->", "<!-- for: bogus -->")),
    /Unknown audience tag/u
  );
  assert.throws(
    () => render(bar.replace("- Writer clause: writer-side text.\n", "")),
    /Audience tag without target/u
  );
  assert.throws(
    () =>
      render(
        "## shared\n<!-- for: writer -->\n- Only writer.\n## code\n- Code.\n## testing\n- Testing."
      ),
    /Empty quality section/u
  );
  assert.ok(render(FENCED_BAR).includes("real"), "a fenced heading is text");

  const noLayers = bar.replace(
    "<!-- slot:document-layers -->the layers link<!-- /slot:document-layers -->",
    "document layers missing."
  );

  assert.throws(
    () => render(noLayers),
    /Missing slot anchor: document-layers/u
  );
  // This slice holds no layers bullet, so the anchor guard exempts it.
  assert.doesNotThrow(() => render(noLayers, "verifier"));
});

test("an untagged bullet in shared, spec or testing throws", () => {
  for (const [tagged, section, consumer] of [
    ["<!-- for: all -->\n- Precedence: precedence.", "shared", "explorer"],
    ["<!-- for: plan,design -->\n- **spec** — Spec rule.", "spec", "plan"],
    ["<!-- for: code,design -->\n- Prune: prune.", "testing", "code"],
  ] as const) {
    const untagged = COMPLIANT_BAR.replace(tagged, tagged.split("\n")[1] ?? "");

    assert.throws(
      () => qualityCriteria(untagged, consumer, 0, specStage),
      new RegExp(`Untagged bullet in quality section "${section}"`, "u"),
      tagged
    );
  }
});

test("quality bar: a bullet's wrapped continuation lines are hidden with the bullet", () => {
  const bar = COMPLIANT_BAR.replace(
    "- Writer clause: writer-side text.",
    "- Writer clause: writer-side text.\n  wrapped writer tail."
  );

  assert.match(
    qualityCriteria(bar, "writer", 0, specStage),
    /writer-side text\.\n {2}wrapped writer tail\./u
  );
  assert.doesNotMatch(
    qualityCriteria(bar, "code", 0, specStage),
    /wrapped writer tail/u
  );
});

test("reviewPrompt renders MUST rejection confirmation instructions only when requests are assigned", () => {
  for (const kind of reviewKinds) {
    for (const requests of [undefined, []]) {
      assert.doesNotMatch(
        reviewPrompt(kind, {
          ...reviewContext(kind),
          ...(requests && { requests }),
        }),
        /Pending MUST rejection confirmation|confirmations/u
      );
    }

    const prompt = reviewPrompt(kind, {
      ...reviewContext(kind),
      requests: [refutedRequest],
    });

    for (const part of [
      "Pending MUST rejection confirmation",
      "confirmations",
      "requestId",
      "decision",
      "agree|disagree",
      "rationale",
      `Request ID: \`${refutedRequest.finding}\``,
      refutedRequest.claim.defect,
      `Proposed fix: ${refutedRequest.claim.proposedFix}`,
      refutedRequest.rationale,
    ]) {
      assert.ok(prompt.includes(part), `${kind}: ${part}`);
    }
  }
});

test("qualityCriteria inlines the document layers of the spec stage verbatim", () => {
  const bar = read(templates, "quality-bar.md");
  const layers = "Lead ($&, $', $$).";

  for (const consumer of ["code", "plan", "design", "writer"] as const) {
    assert.ok(
      qualityCriteria(bar, consumer, 0, stageWith(layers)).includes(
        `document layers (${layers})`
      ),
      consumer
    );
  }

  assert.throws(
    () => qualityCriteria(bar, "code", 0, "no heading here"),
    /Missing slot anchor: document-layers/u
  );
  assert.match(
    qualityCriteria(bar, "code", 0, specStage),
    /document layers \(\S/u,
    "the shipped spec stage carries a layers paragraph"
  );
});

test("slot text is the trimmed body of one anchor pair, and a missing, unclosed or repeated anchor throws its name", () => {
  assert.equal(
    slotText("a <!-- slot:x --> \n body \n <!-- /slot:x --> b", "x"),
    "body"
  );

  for (const broken of [
    "no markers",
    "<!-- slot:x -->unclosed",
    "<!-- /slot:x --><!-- slot:x -->reversed",
    "<!-- slot:x -->a<!-- /slot:x --><!-- slot:x -->b<!-- /slot:x -->",
    "<!-- slot:x -->a<!-- /slot:x -->b<!-- /slot:x -->",
  ]) {
    assert.throws(
      () => slotText(broken, "x"),
      /Missing slot anchor: x$/u,
      broken
    );
  }
});

const frameMarkdown = read(templates, "review-prompt.md");

const reReview = extractTemplate(frameMarkdown, "Re-review template");

const REREVIEW_BLOCK = fillTemplate(reReview.template, reReview.variables, {
  "Closed Decisions": CLOSED,
});

const stageWith = (body: string) =>
  `## Readers and document layers

<!-- slot:document-layers -->
${body}
<!-- /slot:document-layers -->

## Next
`;

test("reviewPrompt renders round-conditional blocks once", () => {
  const settled = [
    {
      id: "R1-F001",
      locus: "§ Work",
      defect: "Defect text",
      ruling: "accepted",
      reason: "Fixed",
    },
  ];

  const narrowedScope =
    "Re-review round 2 (narrowed) — changed: New work; comparison: a..b";

  for (const kind of reviewKinds) {
    const first = reviewPrompt(kind, {
      ...reviewContext(kind),
      round: 1,
      scope: "Full review",
    });

    assert.equal(occurrences(first, REREVIEW_BLOCK), 0, `${kind} round 1`);
    assert.doesNotMatch(
      first,
      /Settled in earlier rounds/u,
      `${kind} round 1: no settled section`
    );

    const narrowed = reviewPrompt(kind, {
      ...reviewContext(kind),
      round: 2,
      scope: narrowedScope,
    });

    assert.equal(
      occurrences(narrowed, REREVIEW_BLOCK),
      1,
      `${kind} round 2 narrowed: single re-review block`
    );
    assert.ok(
      narrowed.includes("Settled in earlier rounds"),
      `${kind} round 2 narrowed settles earlier rounds`
    );

    const rerun = reviewPrompt(kind, {
      ...reviewContext(kind),
      round: 2,
      scope: "Full review — changed paths: src/a.ts; comparison: a..b",
      settled: [],
    });

    assert.equal(
      occurrences(rerun, REREVIEW_BLOCK),
      1,
      `${kind} round 2 rerun: single re-review block`
    );

    const withSettled = reviewPrompt(kind, {
      ...reviewContext(kind),
      round: 1,
      scope: "Full review",
      settled,
    });

    assert.equal(
      occurrences(withSettled, REREVIEW_BLOCK),
      1,
      `${kind} round 1 with settled: single re-review block`
    );
  }
});

test("user decision: re-review prompt lists decisions and closes them unless new evidence exists", () => {
  for (const kind of reviewKinds) {
    const prompt = reviewPrompt(kind, {
      ...reviewContext(kind),
      round: 2,
      scope:
        "Re-review round 2 (narrowed) — changed: New work; comparison: a..b",
      settled: [DECISION],
    });

    assert.ok(
      prompt.split("\n").includes(DECISION_ROW),
      `${kind}: decision row`
    );
    assert.ok(prompt.includes(CLOSED), `${kind}: closed sentence`);
  }
});

// SECTION: Static-first layout

const SECOND_ROUND_SCOPE =
  "Re-review round 2 (narrowed) — changed: New work; comparison: a..b";

const ACCEPTED_ROW = {
  id: "R1-F001",
  locus: "§ Work",
  defect: "Defect text",
  ruling: "accepted",
  reason: "Fixed",
} as const;

/** Text through the kind block's `## closing` section: the last static section of a rendered review prompt. */
const staticBlockOf = (prompt: string, kind: (typeof reviewKinds)[number]) => {
  const closing = defined(
    defined(
      read(templates, `review-prompt-${kind}.md`).split(/^## closing$/mu)[1]
    ).trim()
  );

  assert.equal(occurrences(prompt, closing), 1, `${kind}: one closing`);

  return prompt.slice(0, prompt.indexOf(closing) + closing.length);
};

test("review prompts: static before volatile — every static line precedes the first per-round field and repeats across rounds", () => {
  for (const kind of reviewKinds) {
    const first = reviewPrompt(kind, reviewContext(kind));

    const second = reviewPrompt(kind, {
      ...reviewContext(kind),
      round: 2,
      scope: SECOND_ROUND_SCOPE,
      requests: [refutedRequest],
      settled: [ACCEPTED_ROW],
      interRound: { diff: "a..b", accepted: [{ id: "R1-F001", locus: "§ W" }] },
      designContext: "\n\n### Approved technical-design context\nBody.\n",
    });

    const staticFirst = staticBlockOf(first, kind);

    assert.equal(
      staticBlockOf(second, kind),
      staticFirst,
      `${kind}: static block`
    );

    for (const field of ["Spec Path:", "Spec Hash:", "- Focus:", "- Scope:"]) {
      assert.ok(!staticFirst.includes(field), `${kind}: ${field} is volatile`);
      assert.ok(first.includes(field), `${kind}: ${field} renders`);
    }

    assert.ok(second.indexOf(REREVIEW_BLOCK) >= staticFirst.length, kind);

    const order = [
      "\n### Approved technical-design context\n",
      "\n### Settled in earlier rounds\n",
      "\n### Since the previous round\n",
      "\n### Pending MUST rejection confirmation\n",
      "\n### Context\n",
    ].map((heading) => second.indexOf(heading));

    assert.ok(
      defined(order[0]) >= staticFirst.length,
      `${kind}: per-round sections follow the static block`
    );
    assert.deepEqual(
      order,
      order.toSorted((left, right) => left - right),
      `${kind}: section order`
    );
  }
});

const beforeSince = (prompt: string) =>
  prompt.slice(0, prompt.indexOf("### Since the previous round"));

const LOOKUPS = {
  citations: [
    "Changed citations (readable and listed):",
    "- `src/a.ts:1-2`",
    "Citation check: 1 resolved, 0 unresolved, 0 withheld.",
  ],
  fixes: [
    { id: "R1-F001", choice: "alternative: queue", alternates: ["Lock"] },
  ],
};

const ROUND_TWO = { diff: "a..b", accepted: [{ id: "R1-F001", locus: "§ W" }] };

test("packet: a review prompt differs from one without it only by the lines after the inter-round diff line", () => {
  for (const kind of reviewKinds) {
    const context = {
      ...reviewContext(kind),
      round: 2,
      scope: SECOND_ROUND_SCOPE,
      settled: [ACCEPTED_ROW],
    };

    const plain = reviewPrompt(kind, { ...context, interRound: ROUND_TWO });

    const packed = reviewPrompt(kind, {
      ...context,
      interRound: { ...ROUND_TWO, ...LOOKUPS },
    });

    const lines = [
      ...LOOKUPS.citations,
      "Fixes that differ from the proposal, accepted since the previous review:",
      "- R1-F001",
      "  - Fix choice: alternative: queue",
      "  - Alternate fix: Lock",
    ].join("\n");

    assert.equal(beforeSince(packed), beforeSince(plain), kind);
    assert.ok(
      packed.includes(
        `### Since the previous round\nInter-round diff: a..b\n${lines}\n`
      ),
      kind
    );
    assert.equal(packed.replace(`${lines}\n`, ""), plain, kind);
    assert.doesNotMatch(packed, /Check these accepted-finding loci/u);
  }
});

const settledRow = (
  id: string,
  severity: string,
  rejectionConfirmed?: boolean
) => ({
  ...ACCEPTED_ROW,
  id,
  severity,
  ...(rejectionConfirmed !== undefined && { rejectionConfirmed }),
});

const alternativeFix = (id: string, defect: string) => ({
  id,
  choice: "alternative: queue",
  defect,
  alternates: [],
});

const defectRow = (
  id: string,
  severity: string,
  defect: string,
  confirmed?: boolean
) => ({
  ...settledRow(id, severity, confirmed),
  defect,
});

test("packet: a Defect line repeats only when Settled cuts that defect or hides its row", () => {
  const long = `${"Long defect ".repeat(12)}ends here`;
  const multiline = "Defect first line\nsecond line";

  const fixes = [
    alternativeFix("R1-F001", "Shown in full"),
    alternativeFix("R1-F002", "Short SHOULD shown in full"),
    alternativeFix("R1-F003", long),
    alternativeFix("R1-F004", "Hidden in Settled"),
    alternativeFix("R1-F005", multiline),
  ];

  for (const kind of reviewKinds) {
    const prompt = reviewPrompt(kind, {
      ...reviewContext(kind),
      round: 2,
      scope: SECOND_ROUND_SCOPE,
      settled: [
        defectRow("R1-F001", "MUST", "Shown in full"),
        defectRow("R1-F002", "SHOULD", "Short SHOULD shown in full"),
        defectRow("R1-F003", "SHOULD", long),
        defectRow("R1-F004", "MUST", "Hidden in Settled", false),
        defectRow("R1-F005", "SHOULD", multiline),
      ],
      interRound: { ...ROUND_TWO, fixes },
    });

    assert.ok(
      prompt.includes(
        "- R1-F001\n  - Fix choice: alternative: queue\n- R1-F002\n"
      ),
      `${kind}: a MUST row shown whole and a short SHOULD row drop their Defect lines`
    );
    assert.equal(occurrences(prompt, "Shown in full"), 1, kind);
    assert.equal(occurrences(prompt, "Short SHOULD shown in full"), 1, kind);

    for (const kept of [
      `Defect: ${long}`,
      "Defect: Hidden in Settled",
      "Defect: Defect first line second line",
    ]) {
      assert.ok(prompt.includes(kept), `${kind}: ${kept.slice(0, 30)}`);
    }
  }
});

test("packet: a confirmation prompt is byte-identical with and without it", () => {
  const context = {
    skillRoot: SKILL_ROOT,
    spec: { path: "mission.spec.md", hash: `sha256:${"a".repeat(64)}` },
    artifact: "work.plan.md",
    target: { base: "b".repeat(40), head: "c".repeat(40) },
    scope: "Re-review round 2 (confirmation-only)",
    requests: [],
  };

  const plain = confirmationPrompt("plan", {
    ...context,
    interRound: ROUND_TWO,
  });

  const packed = confirmationPrompt("plan", {
    ...context,
    interRound: { ...ROUND_TWO, ...LOOKUPS },
  });

  assert.equal(packed, plain);
  assert.ok(
    plain.includes(
      "Check these accepted-finding loci and their interactions first:\n- R1-F001 § W"
    )
  );
});

test("plan and design review prompts list the context map path", () => {
  for (const kind of ["plan", "design"] as const) {
    const prompt = reviewPrompt(kind, {
      ...reviewContext(kind),
      round: 1,
      contextMapPath: ".scratch/session/context-map.md",
    });

    assert.ok(
      prompt.includes("- Context Map: .scratch/session/context-map.md"),
      kind
    );
  }
});

test("reviewPrompt reads every template through the supplied reader and renders the same prompt", () => {
  for (const kind of reviewKinds) {
    const reads: string[] = [];

    const through = reviewPrompt(kind, {
      ...reviewContext(kind),
      readTemplate: (file) => {
        reads.push(path.basename(file));

        return readFileSync(file, "utf-8");
      },
    });

    assert.equal(through, reviewPrompt(kind, reviewContext(kind)), kind);
    assert.deepEqual(
      reads.toSorted(),
      [
        `review-prompt-${kind}.md`,
        "review-prompt.md",
        "quality-bar.md",
        "review-severity.md",
        "spec-stage.md",
      ].toSorted(),
      kind
    );
  }
});

test("reviewPrompt throws when rendered families diverge from REVIEW_TAGS_BY_KIND", () => {
  assert.throws(
    () =>
      reviewPrompt("code", {
        ...reviewContext("code"),
        readTemplate: (file) =>
          readFileSync(file, "utf-8").replace(
            "## closing\n",
            "## closing\n- **extra** — unexpected family\n"
          ),
      }),
    /Review tags for code differ from rendered families:/u
  );
});

// SECTION: Design context and reply wording

const PINNED_PLAN = [
  "# Increment plan",
  "",
  "> **Parent:** `strategy.design.md` · I01",
  "> **Decide:** none",
  "> **Risk:** low — isolated",
  "",
  "## Task Map",
  "",
].join("\n");

const readDesign =
  (name: string) =>
  (relativePath: string): string | null =>
    relativePath === name ? designSource() : null;

test("design context lists the pinned increment's contract and warns when the pin has no readable increment", () => {
  const { section } = designContextOf(
    PINNED_PLAN,
    readDesign("strategy.design.md"),
    undefined
  );

  assert.match(section, /### Approved technical-design context/u);
  assert.match(section, /Increment I01 of `strategy\.design\.md`/u);
  assert.match(section, /- Behaviour: I01 behaviour is implemented\.\n/u);
  assert.match(section, /- Validation: node --test I01\n/u);
  assert.match(section, /- Affected contracts: `I01 contract`\n/u);
  assert.match(section, /- Rollback boundary: revert `I01 contract`/u);

  // Contract fields clip at 2,400 bytes; the other rows clip at 600.
  const row = (field: string, value: string) =>
    defined(
      designContextOf(
        PINNED_PLAN,
        (relativePath) =>
          relativePath === "strategy.design.md"
            ? designSource()
                .replace(
                  "- Affected contracts: `I01 contract`",
                  `- Affected contracts: \`${value}\``
                )
                .replace(
                  "- Rollback boundary: revert `I01 contract`",
                  `- Rollback boundary: \`${value}\``
                )
                .replace(
                  "- Validation: node --test I01",
                  `- Validation: ${value}`
                )
            : null,
        undefined
      )
        .section.split("\n")
        .find((line) => line.startsWith(`- ${field}: `))
    );

  const fits = "x".repeat(2398);

  for (const field of ["Affected contracts", "Rollback boundary"]) {
    assert.equal(row(field, fits), `- ${field}: \`${fits}\``, field);

    const clipped = row(field, `${fits}yy`).slice(`- ${field}: `.length);

    assert.equal(Buffer.byteLength(clipped), 2400, field);
    assert.ok(clipped.endsWith("…"), field);
  }

  assert.equal(
    Buffer.byteLength(row("Validation", fits).slice("- Validation: ".length)),
    600
  );

  // Several visible bullets join into one Behaviour row.
  const { section: several } = designContextOf(
    PINNED_PLAN,
    (relativePath) =>
      relativePath === "strategy.design.md"
        ? designSource().replace(
            "- I01 behaviour is implemented.\n",
            "- I01 behaviour is implemented.\n- Restarts resume it.\n"
          )
        : null,
    undefined
  );

  assert.match(
    several,
    /- Behaviour: I01 behaviour is implemented\. Restarts resume it\.\n/u
  );

  // The ledger-bound design wins over the path the plan pins.
  const { section: bound } = designContextOf(
    PINNED_PLAN,
    readDesign("bound.design.md"),
    "bound.design.md"
  );

  assert.match(bound, /of `bound\.design\.md`/u);

  for (const [label, source, reader] of [
    ["no plan source", null, readDesign("strategy.design.md")],
    ["no Parent pin", "# Plan\n", readDesign("strategy.design.md")],
    [
      "a spec pin",
      PINNED_PLAN.replace(
        "`strategy.design.md` · I01",
        `\`mission.spec.md\` · sha256:${"a".repeat(64)}`
      ),
      readDesign("strategy.design.md"),
    ],
  ] as const) {
    assert.deepEqual(
      designContextOf(source, reader, undefined),
      { section: "" },
      label
    );
  }

  for (const [plan, design, id, problem] of [
    [PINNED_PLAN, "other.design.md", "I01", "cannot be read"],
    [
      PINNED_PLAN.replace("I01", "I02"),
      "strategy.design.md",
      "I02",
      "has no increment I02",
    ],
  ] as const) {
    assert.deepEqual(designContextOf(plan, readDesign(design), undefined), {
      section: "",
      warning: `pinned design strategy.design.md ${problem}; the reviewers get no design context for ${id}`,
    });
  }
});

// NOTE: parity: the deadline sentences of the review frame and the delegate stop condition.
const DEADLINE_SENTENCE =
  /Platform delegates (?:get|receive) a `\[DEADLINE\]`/u;

test("reviewPrompt and delegatePrompt drop the deadline sentence only for a native slot", () => {
  for (const kind of reviewKinds) {
    const cli = reviewPrompt(kind, reviewContext(kind));

    const absent = reviewPrompt(kind, {
      ...reviewContext(kind),
      native: false,
    });

    const native = reviewPrompt(kind, { ...reviewContext(kind), native: true });

    assert.match(cli, DEADLINE_SENTENCE, kind);
    assert.equal(absent, cli, kind);
    assert.doesNotMatch(native, DEADLINE_SENTENCE, kind);

    const lines = cli.split("\n");
    const at = lines.findIndex((line) => DEADLINE_SENTENCE.test(line));

    assert.equal(native, lines.toSpliced(at, 1).join("\n"), kind);
  }

  const cli = delegatePrompt("Why?", false);

  assert.match(cli, DEADLINE_SENTENCE);

  const native = delegatePrompt("Why?", true);

  assert.doesNotMatch(native, DEADLINE_SENTENCE);
  assert.match(native, /say what remains unknown\.\n\n### Output/u);
});

test("diff packet: every review kind ends its Context block with it, and an empty one changes nothing", () => {
  const diffPacket =
    "- Diff packet:\n  src/a.ts +1 -1\n+<Review Scope> {{kept}}";

  for (const kind of reviewKinds) {
    const plain = assembled(kind);

    assert.equal(
      reviewPrompt(kind, { ...reviewContext(kind), diffPacket: "" }),
      plain,
      kind
    );
    assert.equal(
      reviewPrompt(kind, { ...reviewContext(kind), diffPacket }),
      `${plain}\n${diffPacket}`,
      kind
    );
  }
});
