import assert from "node:assert/strict";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { REVIEW_PROMPT_INPUTS } from "../../../../scripts/fixtures/review-prompt-inputs.ts";
import {
  assembleTemplate,
  delegatePrompt,
  extractTemplate,
  fillTemplate,
  qualityBar,
  qualityCriteria,
  qualitySections,
  settledSection,
  slotText,
} from "../../../../skills/dispatch/scripts/toolkit/domain/prompt.ts";
import type {
  QualityConsumer,
  Settled,
} from "../../../../skills/dispatch/scripts/toolkit/domain/prompt.ts";
import { REVIEW_TAGS_BY_KIND } from "../../../../skills/dispatch/scripts/toolkit/domain/report.ts";
import {
  IMPACTS,
  TRIGGERS,
} from "../../../../skills/dispatch/scripts/toolkit/domain/severity.ts";
import {
  confirmationPrompt,
  designContextSection,
  reviewPrompt,
} from "../../../../skills/dispatch/scripts/toolkit/prompts.ts";
import type { RejectionRequest } from "../../../../skills/dispatch/scripts/toolkit/review-state.ts";
import {
  defined,
  flag,
  listOf,
  narrow,
  optional,
  readJson,
  text,
  withFields,
} from "../../../helpers/guards.ts";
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

function gcd(left: number, right: number) {
  let a = left;
  let b = right;

  while (b) {
    [a, b] = [b, a % b];
  }

  return a;
}

const SHARED_FAMILY_AUDIENCE = [
  ["intent", "code,plan,design,writer"],
  ["maintainability", "code,plan,design,writer"],
  ["correctness", "code,plan,design,writer,verifier"],
  ["reliability", "code,plan,design,writer,verifier"],
  ["security", "design,plan"],
  ["security", "code,writer,verifier"],
  ["performance", "code,plan,design,writer"],
  ["compatibility", "code,plan,design,writer,verifier"],
  ["operability", "code,plan,design"],
  ["usability", "code,plan,design,writer,verifier"],
] as const;

function sharedBarLines() {
  return [
    "## shared",
    "<!-- for: all -->",
    "- Host rule files: host rules.",
    "<!-- for: all -->",
    "- Precedence: precedence.",
    "<!-- for: all -->",
    "- Evidence: evidence.",
    "<!-- for: code,plan,design -->",
    "- Fix bar: fix bar.",
    "<!-- for: code,plan,design -->",
    "- New-mechanism bar: mechanism bar.",
    "<!-- for: writer,cleanup,verifier -->",
    "- Writer clause: writer-side text.",
    "<!-- for: code,plan,design -->",
    "- Reviewer clause: reviewer-side text.",
    "<!-- for: code,plan,design,writer,cleanup -->",
    "- Maintainability: maintainability.",
    "<!-- for: writer,cleanup -->",
    "- Git rule: no writes.",
    "<!-- for: code,plan,design,writer -->",
    "- Reviewer and writer shared.",
    "<!-- for: code,plan,design,writer -->",
    "- Altitude shared. Check <!-- slot:document-layers -->the layers link<!-- /slot:document-layers --> tail.",
    "<!-- for: author -->",
    "- Author-only: never rendered.",
    ...SHARED_FAMILY_AUDIENCE.flatMap(([family, audience]) => [
      `<!-- for: ${audience} -->`,
      `- **${family}** — ${family} rule.`,
    ]),
  ];
}

function testingBarLines() {
  return [
    "## testing",
    "<!-- for: code,writer,cleanup -->",
    "- **testing** — Testing gates.",
    "  1. Gate one.",
    "<!-- for: code,writer,cleanup -->",
    "- Shape: shape.",
    "<!-- for: writer -->",
    "- Scoped marker.",
    "<!-- for: code,design,cleanup -->",
    "- Prune: prune.",
  ];
}

function compliantBar() {
  return [
    ...sharedBarLines(),
    "## spec",
    "<!-- for: plan,design -->",
    "- **spec** — Spec rule.",
    "## code",
    "- **spec** — Code rule.",
    ...testingBarLines(),
    "## plan",
    "- **architecture** — Plan rule.",
    "- **decomposition** — Plan decomposition.",
    "- **testing** — Plan testing.",
    "## design",
    "- **architecture** — Design rule.",
    "- **testing** — Design testing.",
    "- **decomposition** — Design decomposition.",
  ].join("\n");
}

function removeSection(bar: string, section: string) {
  const lines = bar.split("\n");
  const out: string[] = [];
  let skipping = false;

  for (const line of lines) {
    const heading = /^##\s+(?<g2>\S.*?)\s*$/u.exec(line)?.[1];

    if ((heading ?? "").length > 0) {
      skipping = heading === section;
    }

    if (!skipping) {
      out.push(line);
    }
  }

  return out.join("\n");
}

function emptySection(bar: string, section: string) {
  const lines = bar.split("\n");
  const out: string[] = [];
  let inside = false;

  for (const line of lines) {
    const heading = /^##\s+(?<g3>\S.*?)\s*$/u.exec(line)?.[1];

    if ((heading ?? "").length > 0) {
      inside = heading === section;
      out.push(line);
      continue;
    }

    if (inside) {
      continue;
    }

    out.push(line);
  }

  return out.join("\n");
}

function fencedBar() {
  return [
    ...sharedBarLines(),
    "## code",
    "- **spec** — Code rule.",
    "```markdown",
    "## code",
    "fenced",
    "```",
    "real",
    ...testingBarLines(),
  ].join("\n");
}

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
    settledSection([{ ...accepted, revision: "abc1234" }], true),
    /— accepted: Applied the fix in the reworked section\. \(reviewed revision abc1234\)$/mu
  );
  assert.match(
    settledSection([{ ...accepted, reason: `${"r".repeat(130)}\nignored` }]),
    new RegExp(`accepted: ${"r".repeat(119)}…`, "u")
  );
  assert.deepEqual(
    settledRows(
      settledSection(
        [{ ...accepted, reason: "" }],
        false,
        new Set([accepted.id])
      )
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
    false,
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

test("settled section stays within its round-7 budget", () => {
  const settled: Settled[] = readJson(
    fileURLToPath(new URL("fixtures/settled-round-7.json", import.meta.url)),
    listOf(
      withFields({
        id: text,
        locus: text,
        defect: text,
        ruling: text,
        reason: text,
        revision: optional(text),
        severity: optional(text),
        rejectionConfirmed: optional(flag),
      })
    )
  ).map((row) => {
    const entry: Settled = {
      id: row.id,
      locus: row.locus,
      defect: row.defect,
      ruling: row.ruling,
      reason: row.reason,
    };

    if (row.revision !== undefined) {
      entry.revision = row.revision;
    }

    if (row.severity !== undefined) {
      entry.severity = row.severity;
    }

    if (row.rejectionConfirmed !== undefined) {
      entry.rejectionConfirmed = row.rejectionConfirmed;
    }

    return entry;
  });

  assert.equal(settled.length, 49, "fixture keeps the recorded settled set");
  const bytes = Buffer.byteLength(settledSection(settled), "utf-8");
  // Accepted ruling rationales add bytes to the compact settled rows.
  assert.ok(bytes <= 16_500, `${bytes} B exceeds the round-7 budget`);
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

const REQUEST_RULES = [
  "Review each original claim and the host evidence.",
  "Answer every assigned request exactly once.",
  "Keep the `status` and `findings` fields.",
  "A pending MUST rejection is open until explicit agreement; omission is not confirmation.",
];

test("compact and full prompts share the request rules and the read-only sentence, list no forbidden writes and limit Git to inspection", () => {
  for (const prompt of [
    compactPrompt([refutedRequest]),
    full([refutedRequest]),
  ]) {
    for (const part of [READ_ONLY, ...REQUEST_RULES]) {
      assert.equal(occurrences(prompt, part), 1, part);
    }

    assert.match(
      prompt,
      /run read-only commands in the foreground, Git for inspection only\./u
    );
    assert.doesNotMatch(
      prompt,
      /Edit no files|Do not edit|write the ledger|the session/u
    );
  }

  assert.match(
    compactPrompt([]),
    /Answer only the assigned requests below; the reply holds no new findings\./u
  );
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

const golden = new URL("../../../fixtures/brief-golden/", import.meta.url);

const read = (base: URL, name: string) =>
  readFileSync(new URL(name, base), "utf-8");

const specStage = read(templates, "../spec-stage.md");

const reviewKinds = ["code", "plan", "design"] as const;

/** Bullet lines of one `## <name>` section of the bar: tags, blank lines and wrapped continuations left out. */
const sectionBullets = (bar: string, name: string) =>
  defined(
    defined(bar.split(new RegExp(`^## ${name}$`, "mu"))[1]).split(/^## /mu)[0]
  )
    // The prompts render a slot anchor as its text alone.
    .replaceAll(/<!-- \/?slot:[a-z-]+ -->/gu, "")
    .split("\n")
    .filter((line) => line.startsWith("- "));

/** Bullet lines that the bar tags for authors only: they never reach a review or writer slice. */
const authorBullets = (bar: string) =>
  [...bar.matchAll(/<!-- for: author -->\n\n(?<bullet>- [^\n]+)/gu)].map(
    (match) => defined(match.groups?.["bullet"])
  );

/** A bullet line that names every token: the shape of a rule that a rewrite may reword but keeps its commands and terms. */
const lineWithAll = (criteria: string, tokens: readonly string[]) =>
  criteria
    .split("\n")
    .some((line) =>
      tokens.every((token) =>
        new RegExp(
          `(?<![\\w-])${token.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`)}(?![\\w-])`,
          "u"
        ).test(line)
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

test("fix bar: code, plan, design and writer quality text carries it once, and cleanup, verifier and explorer text carries none", () => {
  const bar = read(templates, "quality-bar.md");
  const fixBar = slotText(bar, "fix-bar");

  for (const consumer of ["code", "plan", "design", "writer"] as const) {
    const criteria = qualityCriteria(bar, consumer, 0, specStage);

    assert.equal(criteria.split(fixBar).length, 2, `${consumer} carries it`);
  }

  for (const consumer of ["cleanup", "verifier", "explorer"] as const) {
    const criteria = qualityCriteria(bar, consumer, 0, specStage);

    assert.ok(!criteria.includes(fixBar), `${consumer} omits it`);
  }
});

test("each review kind prompt fills the spec hash and states the reviewer bar once", () => {
  for (const kind of reviewKinds) {
    const prompt = assembled(kind);

    assert.doesNotMatch(prompt, /\]\(quality-bar\.md/u, kind);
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

const familyOrder = {
  shared: [
    "intent",
    "maintainability",
    "correctness",
    "reliability",
    "security",
    "performance",
    "compatibility",
    "operability",
    "usability",
  ],
  spec: ["spec"],
  code: ["spec"],
  testing: ["testing"],
  plan: ["architecture", "decomposition", "testing"],
  design: ["architecture", "testing", "decomposition"],
} as const;

const rotateExpected = <T>(items: readonly T[], by: number) => {
  const shift = items.length
    ? ((by % items.length) + items.length) % items.length
    : 0;

  return [...items.slice(shift), ...items.slice(0, shift)];
};

const familyBullets = (prompt: string) =>
  [...prompt.matchAll(/^- \*\*(?<g1>[^*]+)\*\* —/gmu)].map((match) =>
    defined(match[1])
  );

// Every line outside the family bullets keeps its position under rotation.
const fixedSkeleton = (prompt: string) =>
  prompt
    .split("\n")
    .map((line) => (/^- \*\*[^*]+\*\* —/u.test(line) ? "<family>" : line));

test("review voices receive identical guidance in rotated axis order", () => {
  for (const kind of reviewKinds) {
    const base = reviewPrompt(kind, reviewContext(kind));

    const tagsSection = defined(
      defined(base.split("### Tags\n")[1]).split("\n### ")[0]
    )
      .trim()
      .split("\n");

    assert.equal(tagsSection.length, 1, `${kind}: one Tags line`);

    // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
    const familySections = qualitySections[
      kind
    ] as readonly (keyof typeof familyOrder)[];

    const familyCounts = familySections.map(
      (section) => familyOrder[section].length
    );

    const cycle = familyCounts.reduce<number>(
      (left, right) => (left / gcd(left, right)) * right,
      1
    );

    for (const rotation of [0, 1, 2, cycle]) {
      const prompt = reviewPrompt(kind, reviewContext(kind, rotation));
      const actualFamilies = familyBullets(prompt);
      let offset = 0;

      for (let index = 0; index < familySections.length; index += 1) {
        const section = defined(familySections[index]);
        const count = defined(familyCounts[index]);
        assert.deepEqual(
          actualFamilies.slice(offset, offset + count),
          rotateExpected(familyOrder[section], rotation),
          `${kind}: ${section} at rotation ${rotation}`
        );
        offset += count;
      }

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

      if (rotation === cycle) {
        assert.equal(prompt, base, `${kind}: wraparound`);
      }
    }
  }
});

test("design prompt calibrates altitude, severity, and advisory Grounding leads", () => {
  const prompt = reviewPrompt("design", reviewContext("design"));

  // The design reviewer reads the design section of the bar whole, in the order of the file.
  const designBullets = sectionBullets(
    read(templates, "quality-bar.md"),
    "design"
  );

  assert.ok(
    designBullets.some((line) => line.startsWith("- Shared criteria:")),
    "design section keeps its shared-criteria label"
  );

  // The design reviewer verifies feasibility at design altitude and does not ask for file-by-file plans.
  assert.ok(
    lineWithAll(prompt, [
      "Shared criteria",
      "design altitude",
      "feasibility",
      "file-by-file plans",
    ]),
    "design shared criteria"
  );

  // The design acceptance strategy stays testable.
  assert.match(prompt, /verifiable acceptance strategy/u);

  for (const line of designBullets) {
    assert.ok(prompt.includes(line), line);
  }

  assert.match(
    prompt,
    /Grounding leads:.*advisory.*binding .*REQ.*DEC.*invariant.*known dead ends/u
  );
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

// SECTION: Severity rubric

const severitySection = (name: string) =>
  defined(
    read(templates, "review-severity.md")
      .split(new RegExp(`^## ${name}$`, "mu"))[1]
      ?.split(/^## /mu)[0]
  ).trim();

const rubricBody = () => severitySection("rubric");

test("all kinds share an identical severity rubric", () => {
  const rubric = rubricBody();

  for (const kind of ["code", "design", "plan"] as const) {
    const prompt = readFileSync(new URL(`review-${kind}.md`, golden), "utf-8");
    assert.ok(prompt.includes(rubric), `${kind}: rubric text`);

    const reply = defined(
      prompt.split("\n").find((line) => line.startsWith('{"status":"FINDINGS"'))
    );

    assert.ok(
      reply.includes(
        `"findings":[{"impact":"${IMPACTS.join("|")}","trigger":"${TRIGGERS.join("|")}","locus"`
      ),
      kind
    );
    assert.doesNotMatch(reply, /"severity"/u, kind);
  }

  for (const kind of ["code", "design"] as const) {
    const template = assembled(kind);
    assert.ok(!template.includes("<<slot:"), kind);
  }
});

test("every review prompt renders the grounding block once and the frame keeps no copy", () => {
  const grounding = severitySection("grounding");
  const frame = read(templates, "review-prompt.md");

  assert.ok(frame.includes("<<slot:grounding>>"));

  for (const firstLine of grounding.split(/\r?\n/u).filter(Boolean)) {
    assert.ok(!frame.includes(firstLine), `frame restates: ${firstLine}`);
  }

  for (const kind of ["code", "design", "plan"] as const) {
    const prompt = readFileSync(new URL(`review-${kind}.md`, golden), "utf-8");
    assert.equal(prompt.split(grounding).length, 2, kind);
  }
});

// SECTION: Grounding, tooling, and reuse rules

const flat = (kind: (typeof reviewKinds)[number]) =>
  assembled(kind).replaceAll(/\s+/gu, " ");

test("quality selection covers every consumer and includes each selected rule once", () => {
  for (const kind of ["code", "plan"] as const) {
    // Each bullet is named by its domain terms; the surrounding wording is free.
    const rules = qualityBar(
      read(templates, "quality-bar.md"),
      kind,
      0,
      specStage
    );

    assert.ok(
      lineWithAll(rules, [
        "security",
        "object ownership",
        "sensitive data in logs",
        "STRIDE",
        "OWASP/CWE",
      ]),
      `${kind}: security bullet`
    );
    assert.ok(
      lineWithAll(rules, [
        "performance",
        "N+1",
        "unpaginated reads",
        "index",
        "sort columns",
      ]),
      `${kind}: performance bullet`
    );
  }

  const bar = read(templates, "quality-bar.md");

  for (const kind of ["code", "plan", "design"] as const) {
    const prompt = assembled(kind);

    const quality = defined(
      qualityBar(bar, kind, 0, specStage).split("## quality\n\n")[1]
    );

    assert.equal(prompt.split(quality).length, 2, kind);

    // Each section holds a term of art that no other section holds: a selected section shows it once, any other not at all.
    for (const [section, term] of [
      ["shared", "gold-plating"],
      ["spec", "IEEE 29148"],
      ["code", "Safe DRY"],
      ["testing", "Unique kill"],
      ["plan", "INVEST task sizing"],
      ["design", "Weigh alternatives"],
    ] as const) {
      assert.equal(
        prompt.split(term).length - 1,
        // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
        (qualitySections[kind] as readonly string[]).includes(section) ? 1 : 0,
        `${kind}: ${section}`
      );
    }

    // A section the kind does not select leaves no bullet in the prompt; a selected one is the single `quality` copy above.
    for (const section of [
      "shared",
      "spec",
      "code",
      "testing",
      "plan",
      "design",
    ]) {
      // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
      if ((qualitySections[kind] as readonly string[]).includes(section)) {
        continue;
      }

      for (const line of sectionBullets(bar, section)) {
        assert.ok(!prompt.includes(line), `${kind}: ${section} leaks ${line}`);
      }
    }
  }
});

// SECTION: Quality bar and host-rule precedence

test("quality selection and audience filtering fail closed and hide tags", () => {
  const expected = {
    code: ["shared", "code", "testing"],
    writer: ["shared", "code", "testing"],
    plan: ["shared", "spec", "plan"],
    design: ["shared", "spec", "design"],
    cleanup: ["shared", "testing"],
    verifier: ["shared"],
    explorer: ["shared"],
  };

  const bar = compliantBar();

  const consumers: readonly QualityConsumer[] = [
    "code",
    "writer",
    "plan",
    "design",
    "cleanup",
    "verifier",
    "explorer",
  ];

  for (const consumer of consumers) {
    const rendered = qualityBar(bar, consumer, 0, specStage);
    assert.doesNotMatch(
      rendered,
      /for:/u,
      `${consumer}: no audience tag leaks`
    );
    assert.doesNotMatch(rendered, /<!--/u, `${consumer}: no comment leaks`);
  }

  for (const consumer of consumers) {
    for (const section of expected[consumer]) {
      const missingBar = removeSection(bar, section);
      assert.throws(() => qualityBar(missingBar, consumer, 0, specStage), {
        message: `Missing quality section: ${section}`,
      });
      const emptyBar = emptySection(bar, section);
      assert.throws(
        () => qualityBar(emptyBar, consumer, 0, specStage),
        /Empty quality section/u
      );
    }
  }

  assert.throws(
    () => qualityBar(`${bar}\n## shared\nagain`, "code", 0, specStage),
    /declares section "shared" twice/u
  );

  for (const consumer of ["bogus-consumer", "__proto__", "toString"]) {
    assert.throws(() => qualityBar(bar, rawConsumer(consumer), 0, specStage), {
      message: `Unknown quality consumer: ${consumer}`,
    });
  }

  assert.ok(
    qualityBar(fencedBar(), "code", 0, specStage).includes("real"),
    "fenced heading does not split sections"
  );

  const criteriaBar = compliantBar();

  for (const consumer of ["bogus-consumer", "bogus", "__proto__"] as const) {
    assert.throws(
      () => qualityCriteria(criteriaBar, rawConsumer(consumer), 0, specStage),
      /Unknown quality consumer/u
    );
  }

  assert.throws(
    () =>
      qualityCriteria(
        criteriaBar.replace("<!-- for: all -->", "<!-- for: bogus -->"),
        "code",
        0,
        specStage
      ),
    /Unknown audience tag/u
  );
  assert.throws(
    () =>
      qualityCriteria(
        "## shared\n<!-- for: writer -->\n- Only writer.\n## code\n- Code.\n## testing\n- Testing.",
        "code",
        0,
        specStage
      ),
    /Empty quality section/u
  );
  assert.throws(
    () =>
      qualityCriteria(
        "## shared\n- shared without layers link\n## code\n- Code.\n## testing\n- Testing.",
        "code",
        0,
        specStage
      ),
    /Untagged bullet in quality section "shared"/u
  );

  const noLayers = criteriaBar.replace(
    "<!-- slot:document-layers -->the layers link<!-- /slot:document-layers -->",
    "document layers missing."
  );

  assert.throws(
    () => qualityCriteria(noLayers, "code", 0, specStage),
    /Missing slot anchor: document-layers/u
  );

  // The cleanup, verifier and explorer slices hold no layers bullet, so the link guard exempts them.
  for (const consumer of ["cleanup", "verifier", "explorer"] as const) {
    assert.doesNotThrow(
      () => qualityCriteria(noLayers, consumer, 0, specStage),
      consumer
    );
  }

  const dangling = criteriaBar.replace(
    "<!-- for: writer,cleanup,verifier -->\n- Writer clause: writer-side text.",
    "<!-- for: writer,cleanup,verifier -->"
  );

  assert.throws(
    () => qualityCriteria(dangling, "writer", 0, specStage),
    /Audience tag|Empty quality section/u
  );
  assert.throws(
    () =>
      qualityCriteria(
        criteriaBar.replace(
          "<!-- for: code,design,cleanup -->\n- Prune: prune.",
          "- Prune: prune."
        ),
        "code",
        0,
        specStage
      ),
    /Untagged bullet in quality section "testing"/u
  );
  assert.throws(
    () =>
      qualityCriteria(
        criteriaBar.replace(
          "<!-- for: all -->\n- Evidence: evidence.",
          "- Evidence: evidence."
        ),
        "explorer",
        0,
        specStage
      ),
    /Untagged bullet in quality section "shared"/u
  );

  // Audience tags select bullets per consumer and hide tags and author text.
  for (const consumer of [
    "code",
    "writer",
    "plan",
    "design",
    "cleanup",
    "verifier",
    "explorer",
  ] as const) {
    const criteria = qualityCriteria(bar, consumer, 0, specStage);
    assert.doesNotMatch(criteria, /<!--/u, `${consumer}: no tag comment leaks`);
    assert.doesNotMatch(criteria, /for:/u, `${consumer}: no tag text leaks`);
    assert.doesNotMatch(
      criteria,
      /Author-only/u,
      `${consumer}: author text never renders`
    );
  }

  const writer = qualityCriteria(bar, "writer", 0, specStage);
  assert.ok(writer.includes("Writer clause"), "writer clause");
  assert.ok(writer.includes("Git rule"), "writer git rule");
  assert.ok(writer.includes("Scoped marker"), "writer scoped marker");
  assert.doesNotMatch(writer, /Reviewer clause/u, "writer no reviewer clause");
  assert.doesNotMatch(writer, /^- Prune:/mu, "writer no prune");

  for (const consumer of ["code", "plan", "design"] as const) {
    const criteria = qualityCriteria(bar, consumer, 0, specStage);
    assert.ok(
      criteria.includes("Reviewer clause"),
      `${consumer} reviewer clause`
    );
    assert.doesNotMatch(
      criteria,
      /Writer clause/u,
      `${consumer} no writer clause`
    );
  }

  assert.ok(
    qualityCriteria(bar, "code", 0, specStage).includes("Prune:"),
    "code prune"
  );
  const cleanup = qualityCriteria(bar, "cleanup", 0, specStage);
  assert.ok(cleanup.includes("Git rule"), "cleanup git rule");
  assert.ok(cleanup.includes("Prune:"), "cleanup prune");
  assert.ok(cleanup.includes("Writer clause"), "cleanup writer clause");
  const verifier = qualityCriteria(bar, "verifier", 0, specStage);
  assert.ok(verifier.includes("Writer clause"), "verifier writer clause");
  assert.doesNotMatch(verifier, /Git rule/u, "verifier no git rule");
  assert.doesNotMatch(verifier, /Scoped marker/u, "verifier no scoped marker");
  assert.doesNotMatch(verifier, /^- Prune:/mu, "verifier no prune");
  assert.doesNotMatch(verifier, /testing/u, "verifier no testing");
  const explorer = qualityCriteria(bar, "explorer", 0, specStage);
  assert.ok(explorer.includes("- Precedence:"), "explorer precedence");
  assert.ok(explorer.includes("Evidence"), "explorer evidence");
  assert.doesNotMatch(
    explorer,
    /Reviewer and writer shared/u,
    "explorer drops reviewer and writer text"
  );
  assert.doesNotMatch(
    explorer,
    /Writer clause/u,
    "explorer drops writer clause"
  );
  assert.doesNotMatch(
    explorer,
    /Reviewer clause/u,
    "explorer drops reviewer clause"
  );
  const realBar = read(templates, "quality-bar.md");

  for (const consumer of [
    "code",
    "writer",
    "plan",
    "design",
    "cleanup",
    "verifier",
    "explorer",
  ] as const) {
    assert.doesNotMatch(
      qualityCriteria(realBar, consumer, 0, specStage),
      /<!--/u,
      `${consumer}: real bar hides tags`
    );
  }

  for (const consumer of ["code", "writer", "plan", "design"] as const) {
    assert.match(
      qualityCriteria(realBar, consumer, 0, specStage),
      /\*\*maintainability\*\*/u,
      `${consumer}: real bar keeps maintainability`
    );
  }

  for (const consumer of ["cleanup", "verifier", "explorer"] as const) {
    assert.doesNotMatch(
      qualityCriteria(realBar, consumer, 0, specStage),
      /\*\*maintainability\*\*/u,
      `${consumer}: real bar drops maintainability`
    );
  }

  for (const consumer of ["writer", "cleanup"] as const) {
    assert.ok(
      lineWithAll(qualityCriteria(realBar, consumer, 0, specStage), GIT_WRITE),
      `real ${consumer} git`
    );
  }
});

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

const bareFamilies = (criteria: string) =>
  [...criteria.matchAll(/^- \*\*(?<g4>[^*]+)\*\* —/gmu)].map((match) =>
    defined(match[1])
  );

// A moved rule renders only for the readers that act on it, so each row names its domain term and its readers.
const RULE_READERS: readonly (readonly [
  string,
  RegExp,
  readonly QualityConsumer[],
])[] = [
  [
    "retention gates",
    /1\. Contract:[\s\S]*4\. Unique kill:/u,
    ["code", "cleanup"],
  ],
  ["shape", /^- Shape:/mu, ["code", "writer", "cleanup"]],
  ["writer exploratory tests", /exploratory tests freely/u, ["writer"]],
  ["writer leaves pruning", /\bpruning\b[^.]*\btest cleanup\b/u, ["writer"]],
  [
    "coupling rule",
    /^- Structure findings:[^\n]*\bnever\b/mu,
    ["code", "plan", "design"],
  ],
  [
    "tool-check rule",
    /\bSkip\b[^.;]*\btool already checks\b/u,
    ["code", "plan", "design", "verifier"],
  ],
  ["writer focus label", /Writer focus/u, []],
  [
    "code-section spec bullet",
    /\bcontradictory\b[^.;]*\bspec defect\b/u,
    ["code", "writer"],
  ],
];

test("each moved quality rule renders for exactly the readers that act on it", () => {
  const bar = read(templates, "quality-bar.md");

  for (const [rule, pattern, readers] of RULE_READERS) {
    for (const consumer of qualityConsumers) {
      assert.equal(
        pattern.test(qualityCriteria(bar, consumer, 0, specStage)),
        readers.includes(consumer),
        `${rule} for ${consumer}`
      );
    }
  }
});

test("the plan slice holds one testing family bullet and no test-pruning rule", () => {
  const plan = qualityCriteria(
    read(templates, "quality-bar.md"),
    "plan",
    0,
    specStage
  );

  assert.equal(
    bareFamilies(plan).filter((name) => name === "testing").length,
    1
  );
  assert.doesNotMatch(plan, /^\s+[1-4]\. |^- (?:Prune|Shape):|\bprun/mu);
});

test("verifier quality renders the shared slice only and requires the five shared families", () => {
  const bar = read(templates, "quality-bar.md");
  const verifier = qualityCriteria(bar, "verifier", 0, specStage);

  assert.deepEqual(bareFamilies(verifier), [
    "correctness",
    "reliability",
    "security",
    "compatibility",
    "usability",
  ]);
  assert.ok(verifier.includes("- Precedence:"));

  // NOTE: gate: a verifier writes no test, so the test-authoring rules never reach it.
  for (const rule of [
    "**testing**",
    "1. Contract:",
    "2. Defect:",
    "3. Oracle:",
    "4. Unique kill:",
  ]) {
    assert.ok(!verifier.includes(rule), `verifier has no ${rule}`);
  }
});

test("untagged bullets in shared, spec and testing throw for every reading consumer, while other sections stay open to all readers", () => {
  const bar = compliantBar();

  for (const [tagged, section] of [
    ["<!-- for: all -->\n- Host rule files: host rules.", "shared"],
    ["<!-- for: plan,design -->\n- **spec** — Spec rule.", "spec"],
    ["<!-- for: code,design,cleanup -->\n- Prune: prune.", "testing"],
    [
      "<!-- for: code,writer,cleanup -->\n- **testing** — Testing gates.",
      "testing",
    ],
  ] as const) {
    const untagged = bar.replace(tagged, tagged.split("\n")[1] ?? "");

    assert.notEqual(untagged, bar, tagged);

    for (const consumer of qualityConsumers) {
      const readSections: readonly string[] = qualitySections[consumer];

      if (!readSections.includes(section)) {
        continue;
      }

      assert.throws(
        () => qualityCriteria(untagged, consumer, 0, specStage),
        new RegExp(`Untagged bullet in quality section "${section}"`, "u"),
        `${consumer}: ${tagged}`
      );
    }
  }

  // Bullets in the other sections stay untagged and reach every reader.
  for (const consumer of ["code", "writer"] as const) {
    assert.ok(
      qualityCriteria(bar, consumer, 0, specStage).includes(
        "- **spec** — Code rule."
      ),
      consumer
    );
  }
});

test("spec bullets reach only their tagged readers: an author-only bullet stays hidden while plan and design bullets reach both reviewers", () => {
  const bar = compliantBar().replace(
    "## spec\n",
    "## spec\n<!-- for: author -->\n- Authoring layout rule.\n"
  );

  for (const consumer of ["plan", "design"] as const) {
    const rendered = qualityCriteria(bar, consumer, 0, specStage);

    assert.ok(rendered.includes("- **spec** — Spec rule."), consumer);
    assert.doesNotMatch(rendered, /Authoring layout rule/u, consumer);
  }
});

test("quality bar: a bullet's wrapped continuation lines are hidden with the bullet", () => {
  const bar = compliantBar().replace(
    "<!-- for: code,writer,cleanup -->\n- Shape: shape.",
    "<!-- for: code,writer,cleanup -->\n- Shape: shape.\n  wrapped shape tail."
  );

  for (const consumer of ["code", "writer", "cleanup"] as const) {
    assert.ok(
      qualityCriteria(bar, consumer, 0, specStage).includes(
        "- Shape: shape.\n  wrapped shape tail."
      ),
      consumer
    );
  }

  const verifier = qualityCriteria(bar, "verifier", 0, specStage);
  assert.doesNotMatch(verifier, /wrapped shape tail|Shape:|Gate one/u);
});

test("security rule: every author, reviewer and verifier slice holds one bullet naming STRIDE and OWASP/CWE, and the cleanup worker and explorers hold none", () => {
  const bar = read(templates, "quality-bar.md");

  const securityBullets = (consumer: QualityConsumer) =>
    qualityCriteria(bar, consumer, 0, specStage)
      .split("\n")
      .filter((line) => line.startsWith("- **security** —"));

  for (const consumer of ["code", "writer", "plan", "design"] as const) {
    const bullets = securityBullets(consumer);
    assert.equal(bullets.length, 1, consumer);
    assert.match(defined(bullets[0]), /STRIDE/u, consumer);
    assert.match(defined(bullets[0]), /OWASP\/CWE/u, consumer);
  }

  const verifier = securityBullets("verifier");
  assert.equal(verifier.length, 1);
  assert.match(defined(verifier[0]), /STRIDE/u);

  for (const consumer of ["cleanup", "explorer"] as const) {
    assert.deepEqual(securityBullets(consumer), [], consumer);
  }
});

test("proportionality and conflicts rules: author, reviewer and verifier slices hold proportionality once and the cleanup worker and explorers none, while only the writer and utility actors hold the conflicts rule", () => {
  const bar = read(templates, "quality-bar.md");

  const count = (consumer: QualityConsumer, label: string) =>
    qualityCriteria(bar, consumer, 0, specStage)
      .split("\n")
      .filter((line) => line.startsWith(label)).length;

  for (const consumer of qualityConsumers) {
    const reaches = ["code", "plan", "design", "writer", "verifier"].includes(
      consumer
    );

    assert.equal(
      count(consumer, "- Proportionality:"),
      reaches ? 1 : 0,
      consumer
    );

    assert.equal(
      count(consumer, "- Conflicts:"),
      ["writer", "cleanup", "verifier"].includes(consumer) ? 1 : 0,
      consumer
    );
  }
});

test("utility quality slices keep exactly their audience keep-lists", () => {
  const bar = read(templates, "quality-bar.md");

  const slice = (consumer: QualityConsumer) =>
    qualityCriteria(bar, consumer, 0, specStage);

  const keptByBoth = ["- Precedence:", "- Conflicts:", "- Evidence:"];

  const keptByVerifierOnly = [
    "- **reliability** —",
    "- **security** —",
    "- **compatibility** —",
    "- **usability** —",
    "- Proportionality:",
    "- Skip what a tool already checks:",
  ];

  const keptByCleanupOnly = [
    "- Shape:",
    "- Prune:",
    "- Naming:",
    "- **testing** —",
  ];

  const keptByNeither = [
    "- Altitude:",
    "- **intent** —",
    "- **maintainability** —",
    "- **performance** —",
    "- **operability** —",
    "- Fix bar:",
  ];

  for (const consumer of ["cleanup", "verifier"] as const) {
    const rendered = slice(consumer);

    // The four retention gates stay numbered under the testing bullet, for the cleanup worker only.
    assert.equal(
      rendered.split("\n").filter((line) => /^\s+[1-4]\. /u.test(line)).length,
      consumer === "cleanup" ? 4 : 0,
      `${consumer} numbered gates`
    );
    assert.equal(
      lineWithAll(rendered, GIT_WRITE),
      consumer === "cleanup",
      `${consumer}: git rule`
    );

    for (const rule of keptByBoth) {
      assert.ok(rendered.includes(rule), `${consumer} keeps ${rule}`);
    }

    for (const rule of keptByNeither) {
      assert.ok(!rendered.includes(rule), `${consumer} drops ${rule}`);
    }

    for (const rule of keptByVerifierOnly) {
      assert.equal(
        rendered.includes(rule),
        consumer === "verifier",
        `${consumer}: ${rule}`
      );
    }

    for (const rule of keptByCleanupOnly) {
      assert.equal(
        rendered.includes(rule),
        consumer === "cleanup",
        `${consumer}: ${rule}`
      );
    }
  }
});

// SECTION: Durable test bar and plan-free naming

test("quality selection keeps artifact finding loci in review kind blocks", () => {
  const barText = read(templates, "quality-bar.md");

  for (const consumer of ["code", "writer", "plan", "design"] as const) {
    assert.doesNotMatch(
      qualityBar(barText, consumer, 0, specStage),
      /Adjacent findings|nearest plan|nearest design/u
    );
  }

  for (const consumer of ["plan", "design"] as const) {
    const kindBlock = read(templates, `review-prompt-${consumer}.md`);
    assert.match(
      kindBlock,
      new RegExp(`nearest ${consumer} heading as locus`, "u")
    );
    assert.doesNotMatch(
      kindBlock,
      new RegExp(
        `nearest ${consumer === "plan" ? "design" : "plan"} heading`,
        "u"
      )
    );
  }
});

test("plan authors and reviewers share the binding decision standard", () => {
  const bar = read(templates, "quality-bar.md");

  const standards = sectionBullets(bar, "plan").filter((line) =>
    line.startsWith("- Plan standard:")
  );

  assert.equal(standards.length, 1, "one canonical plan standard");
  const standard = defined(standards[0]).replaceAll(/\s+/gu, " ");

  // The standard lists what a plan states and names the one case that needs an exact algorithm.
  for (const term of [
    "observable outcomes",
    "binding interfaces and invariants",
    "ownership",
    "dependencies",
    "failure behavior",
    "verification",
    "exact algorithm",
  ]) {
    assert.ok(standard.includes(term), term);
  }

  // Reviewers receive the standard once; other kinds do not.
  assert.equal(
    flat("plan").split(standard).length - 1,
    1,
    "plan review prompt"
  );

  for (const kind of ["code", "design"] as const) {
    assert.ok(!flat(kind).includes(standard), kind);
  }

  // Authors read it through pointers, without a second copy.
  const standardWords = standard.split(" ");

  for (const name of ["plan.md", "../verbs/plan.md"]) {
    const author = read(templates, name).replaceAll(/\s+/gu, " ");

    assert.ok(
      author.includes("quality-bar.md#plan"),
      `${name}: points to the canonical plan standard`
    );

    assert.ok(
      !author.includes("exact algorithm"),
      `${name}: no restated standard`
    );

    // No run of eight words of the standard appears in an author guide.
    for (let at = 0; at + 8 <= standardWords.length; at += 1) {
      assert.ok(
        !author.includes(standardWords.slice(at, at + 8).join(" ")),
        `${name}: no restated standard at word ${String(at)}`
      );
    }
  }

  // Reviewers separate a decision that blocks safe implementation from a routine writer choice.
  const reviewer = flat("plan");
  assert.match(reviewer, /missing decision that prevents safe implementation/u);
  assert.match(
    reviewer,
    /routine writer choice[^.]*only with a concrete consequence/u
  );
});

test("quality bullets reach only their audience: labels sliced per consumer on the real bar", () => {
  const bar = read(templates, "quality-bar.md");

  const audience = {
    "- Prune:": ["code", "cleanup"],
    "- Shape:": ["code", "writer", "cleanup"],
    "- Naming & comments:": ["code", "writer"],
    "- Safe DRY:": ["code", "writer"],
    "- Altitude:": ["code", "plan", "design", "writer"],
    "- Precedence:": [...qualityConsumers],
    "- Form": ["code", "plan", "design", "writer"],
    "- Conflicts:": ["writer", "cleanup", "verifier"],
    "- Fix bar:": ["code", "plan", "design", "writer"],
    // NOTE: removed labels stay unread, which pins their absence.
    "- Host rule files:": [],
    "- Report host-rule/brief conflicts": [],
    "- Exclude host-rule/brief conflicts": [],
    "- Durable text:": [],
    "- New-mechanism bar:": [],
    "- Coupling:": [],
  } as const;

  for (const consumer of qualityConsumers) {
    const lines = qualityCriteria(bar, consumer, 0, specStage).split("\n");

    for (const [label, readers] of Object.entries(audience)) {
      const expected: readonly string[] = readers;

      assert.equal(
        lines.some((line) => line.startsWith(label)),
        expected.includes(consumer),
        `${consumer}: ${label}`
      );
    }
  }
});

test("reviewPrompt renders MUST rejection confirmation instructions only when requests are assigned", () => {
  for (const kind of reviewKinds) {
    for (const context of [
      reviewContext(kind),
      { ...reviewContext(kind), requests: [] },
    ]) {
      assert.doesNotMatch(
        reviewPrompt(kind, context),
        /Pending MUST rejection confirmation|confirmations/u
      );
    }

    const request: NonNullable<
      Parameters<typeof reviewPrompt>[1]["requests"]
    >[number] = {
      requestId: "R1-F001",
      review: kind === "code" ? "code-integration" : `${kind}-work.${kind}`,
      finding: "F001",
      rulingSeq: 1,
      claim: {
        id: "F001",
        severity: "MUST",
        impact: "blocks",
        trigger: "realistic",
        category: "correctness",
        locus: "src/api.ts:L1",
        defect: "Unbounded writes",
        proposedFix: "Bound writes",
        sources: ["reviewer"],
        scope: "in",
      },
      rationale: "The caller supplies the bound",
      target: { base: "a".repeat(40), head: "b".repeat(40) },
      spec: { path: "mission.spec.md", hash: `sha256:${"a".repeat(64)}` },
      sourceSlots: ["reviewer"],
    };

    const prompt = reviewPrompt(kind, {
      ...reviewContext(kind),
      requests: [request],
    });

    for (const rule of [
      "Pending MUST rejection confirmation",
      "confirmations",
      "requestId",
      "decision",
      "agree|disagree",
      "rationale",
      "nonblank evidence-backed",
      "Answer every assigned request exactly once",
      "Keep the `status` and `findings` fields",
      "A pending MUST rejection is open until explicit agreement",
      "omission is not confirmation",
      `Request ID: \`${request.finding}\``,
      request.claim.defect,
      `Proposed fix: ${request.claim.proposedFix}`,
      request.rationale,
    ]) {
      assert.ok(prompt.includes(rule), `${kind}: ${rule}`);
    }

    // Every per-round section precedes the Context block that ends the prompt.
    const crowded = reviewPrompt(kind, {
      ...reviewContext(kind),
      round: 2,
      requests: [request],
      settled: [
        {
          id: "R1-F001",
          locus: "§ Work",
          defect: "Defect text",
          ruling: "accepted",
          reason: "Fixed",
        },
      ],
      interRound: { diff: "a..b", accepted: [] },
      designContext: "\n\n### Approved technical-design context\nBody.\n",
    });

    const order = [
      "\n### Approved technical-design context\n",
      "\n### Settled in earlier rounds\n",
      "\n### Since the previous round\n",
      "\n### Pending MUST rejection confirmation\n",
      "\n### Context\n",
    ].map((heading) => crowded.indexOf(heading));

    assert.ok(!order.includes(-1), `${kind}: every section renders`);
    assert.deepEqual(
      order,
      order.toSorted((left, right) => left - right),
      `${kind}: section order`
    );
    assert.ok(
      crowded.endsWith(prompt.slice(prompt.indexOf("### Context"))),
      `${kind}: Context block is last`
    );
  }
});

test("qualityCriteria inlines spec-stage layers and filters reviewer rules", () => {
  const bar = read(templates, "quality-bar.md");
  // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
  const specStage = read(templates, "../spec-stage.md");
  const layers = "Alpha purpose.";
  const stage = stageWith(layers);

  const dollar = "Lead ($&, $', $$).";
  assert.ok(
    qualityCriteria(bar, "code", 0, stageWith(dollar)).includes(
      `document layers (${dollar})`
    ),
    "code: $ tokens preserved verbatim"
  );
  assert.throws(
    () => qualityCriteria(bar, "code", 0, "no heading here"),
    /Missing slot anchor: document-layers/u
  );
  assert.match(
    qualityCriteria(bar, "code", 0, specStage),
    /document layers \(\S/u,
    "the shipped spec stage carries a layers paragraph"
  );

  for (const kind of ["code", "plan", "design"] as const) {
    const criteria = qualityCriteria(bar, kind, 0, specStage);
    assert.ok(
      qualityCriteria(bar, kind, 0, stage).includes(
        `document layers (${layers})`
      ),
      `${kind}: inlined layers`
    );
    assert.doesNotMatch(criteria, /\.\.\//u, `${kind}: no relative link`);
    assert.doesNotMatch(
      criteria,
      /\(templates\//u,
      `${kind}: no templates link`
    );

    // A tag form the helper cannot read would leave the loops below empty.
    assert.ok(
      authorBullets(bar).length > 0,
      "the bar tags author-only bullets"
    );
    assert.ok(
      authorBullets(bar).some((line) => line.includes("Settled DECs")),
      "the settled-decision rule stays author-only"
    );

    for (const line of authorBullets(bar)) {
      assert.ok(!criteria.includes(line), `${kind}: no author-only bullet`);
    }
  }

  {
    const writer = qualityCriteria(bar, "writer", 0, specStage);
    assert.ok(
      qualityCriteria(bar, "writer", 0, stage).includes(
        `document layers (${layers})`
      ),
      "writer inlined layers"
    );

    for (const line of authorBullets(bar)) {
      assert.ok(!writer.includes(line), "writer: no author-only bullet");
    }
  }

  for (const kind of ["plan", "design"] as const) {
    const criteria = qualityCriteria(bar, kind, 0, specStage);
    // The reviewer visual check is the one bullet that names the callout markers and the collapsed-details tag.
    assert.ok(
      lineWithAll(criteria, [
        "[!NOTE]",
        "[!IMPORTANT]",
        "details",
        "stale",
        "contradicts",
        "decorative",
        "duplicates",
        "misused",
      ]),
      `${kind}: reviewer visual check`
    );
    assert.doesNotMatch(
      criteria,
      /- Artifact layout:/u,
      `${kind}: no authoring layout`
    );
    assert.doesNotMatch(
      criteria,
      /### Visual-aid bar/u,
      `${kind}: no visual-aid bar`
    );
  }

  for (const kind of reviewKinds) {
    const prompt = reviewPrompt(kind, { ...reviewContext(kind), round: 1 });
    assert.doesNotMatch(
      prompt,
      /\(\.\.\//u,
      `${kind}: compiled prompt has no relative link`
    );
    assert.doesNotMatch(
      prompt,
      /\(templates\//u,
      `${kind}: compiled prompt has no templates link`
    );
    assert.ok(
      prompt.includes(
        "When all requirements, invariants, and boundaries hold, return `CLEAN`"
      ),
      `${kind}: CLEAN calibration`
    );
  }
});

test("slot anchors: reworded anchored text renders with no code change, and a missing, unclosed or repeated anchor throws its name", () => {
  const bar = read(templates, "quality-bar.md");
  const fixBar = slotText(bar, "fix-bar");

  const reworded = bar.replace(
    fixBar,
    "Repair rule: fix the cause, not the symptom."
  );

  assert.notEqual(reworded, bar);

  for (const consumer of ["code", "plan", "design", "writer"] as const) {
    assert.ok(
      qualityCriteria(reworded, consumer, 0, specStage).includes(
        "- Repair rule: fix the cause, not the symptom."
      ),
      consumer
    );
  }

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

  const stage = read(templates, "../spec-stage.md");

  assert.throws(
    () =>
      qualityCriteria(
        bar,
        "code",
        0,
        stage.replaceAll("slot:document-layers", "slot:other")
      ),
    /Missing slot anchor: document-layers/u
  );
});

test("slot anchors: no consumer's quality render holds a slot marker", () => {
  const bar = read(templates, "quality-bar.md");

  for (const consumer of qualityConsumers) {
    assert.doesNotMatch(
      qualityCriteria(bar, consumer, 0, specStage),
      /slot:/u,
      consumer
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

test("every review kind states the inspection principle in its static block and prints no turn target or list outside the reply", () => {
  for (const kind of reviewKinds) {
    const prompt = reviewPrompt(kind, { ...reviewContext(kind), round: 1 });
    const fixed = staticBlockOf(prompt, kind);

    for (const part of [
      "judge from it and the code before reading how the artifact explains itself",
      "verify touched callers, interfaces and requirement surfaces at source",
    ]) {
      assert.equal(occurrences(fixed, part), 1, `${kind}: ${part}`);
    }

    assert.doesNotMatch(
      prompt,
      /turn target|Tool Turn|### Budget|outside the JSON|list 3-5|<<slot:/iu,
      kind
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

const FIRST_ROUND_SCOPE = "Full review";

const SECOND_ROUND_SCOPE =
  "Re-review round 2 (narrowed) — changed: New work; comparison: a..b";

const ACCEPTED_ROW = {
  id: "R1-F001",
  locus: "§ Work",
  defect: "Defect text",
  ruling: "accepted",
  reason: "Fixed",
} as const;

const slotNames = (markdown: string) =>
  [...markdown.matchAll(/\{\{(?<g1>\w+)\}\}/gu)]
    .map((match) => defined(match[1]))
    .toSorted((left, right) => left.localeCompare(right));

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
    const first = reviewPrompt(kind, {
      ...reviewContext(kind),
      round: 1,
      scope: FIRST_ROUND_SCOPE,
    });

    const second = reviewPrompt(kind, {
      ...reviewContext(kind),
      round: 2,
      scope: SECOND_ROUND_SCOPE,
      settled: [ACCEPTED_ROW],
      interRound: { diff: "a..b", accepted: [{ id: "R1-F001", locus: "§ W" }] },
    });

    const staticFirst = staticBlockOf(first, kind);
    assert.equal(
      staticBlockOf(second, kind),
      staticFirst,
      `${kind}: static block`
    );

    for (const heading of [
      "### Review against",
      "### Inspection",
      "### Tags",
      "### Stop",
      "### Severity",
      "### Reply",
    ]) {
      assert.ok(staticFirst.includes(heading), `${kind}: ${heading} is static`);
    }

    for (const field of ["Spec Path:", "Spec Hash:", "- Focus:", "- Scope:"]) {
      assert.ok(!staticFirst.includes(field), `${kind}: ${field} is volatile`);
      assert.ok(first.includes(field), `${kind}: ${field} renders`);
    }

    const order = [
      REREVIEW_BLOCK,
      "\n### Settled in earlier rounds\n",
      "\n### Since the previous round\n",
      "### Context",
    ].map((marker) => second.indexOf(marker));

    assert.ok(order[0] !== undefined && order[0] >= staticFirst.length);
    assert.deepEqual(
      order,
      order.toSorted((left, right) => left - right),
      `${kind}: volatile order`
    );
    assert.ok(!order.includes(-1), `${kind}: every volatile block renders`);
    assert.ok(
      staticFirst.length < first.indexOf("### Context"),
      `${kind}: Context follows the static block`
    );
  }
});

const beforeSince = (prompt: string) =>
  prompt.slice(0, prompt.indexOf("### Since the previous round"));

const PACKET = [
  "Changed citations (readable and listed):",
  "- `src/a.ts:1-2`",
  "Citation check: 1 resolved, 0 unresolved, 0 withheld.",
  "Fixes that differ from the proposal, accepted since the previous review:",
  "- R1-F001\n  - Fix choice: proposed",
];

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
      interRound: { ...ROUND_TWO, packet: PACKET },
    });

    const lines = PACKET.join("\n");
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

const packetEntry = (id: string, defect: string) =>
  `- ${id}\n  - Fix choice: alternative\n  - Defect: ${defect}`;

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

  const packet = [
    packetEntry("R1-F001", "Shown in full"),
    packetEntry("R1-F002", "Short SHOULD shown in full"),
    packetEntry("R1-F003", long),
    packetEntry("R1-F004", "Hidden in Settled"),
    packetEntry("R1-F005", "Defect first line second line"),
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
      interRound: { ...ROUND_TWO, packet },
    });

    assert.ok(
      prompt.includes("- R1-F001\n  - Fix choice: alternative\n- R1-F002\n"),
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
    interRound: { ...ROUND_TWO, packet: PACKET },
  });

  assert.equal(packed, plain);
  assert.ok(
    plain.includes(
      "Check these accepted-finding loci and their interactions first:\n- R1-F001 § W"
    )
  );
});

test("review prompts: static before volatile — quality rotation differs across voices while tag parity holds", () => {
  for (const kind of reviewKinds) {
    const base = staticBlockOf(
      reviewPrompt(kind, reviewContext(kind, 0)),
      kind
    );

    const next = staticBlockOf(
      reviewPrompt(kind, reviewContext(kind, 1)),
      kind
    );

    assert.notEqual(next, base, `${kind}: rotation changes the static block`);
    assert.equal(
      staticBlockOf(reviewPrompt(kind, reviewContext(kind, 1)), kind),
      next,
      `${kind}: a fixed voice repeats its static block`
    );
    assert.deepEqual(
      new Set([...familyBullets(base), "standards", "adjacent"]),
      REVIEW_TAGS_BY_KIND[kind],
      `${kind}: tag parity`
    );
  }
});

test("fix-review-lite static: the brief template puts static sections before per-round sections", () => {
  const template = read(templates, "fix-review-lite-brief.md");

  assert.deepEqual(
    [...template.matchAll(/^## (?<g1>.+)$/gmu)].map((match) => match[1]),
    [
      "Objective",
      "Reading bound",
      "Reply",
      "Evidence",
      "Accepted findings",
      "Inputs",
    ]
  );

  const [staticPart = "", volatilePart = ""] = template.split(
    "\n## Accepted findings\n"
  );

  assert.deepEqual(slotNames(staticPart), [
    "altitude",
    "consumerSearch",
    "evidence",
    "fixBar",
    "grounding",
    "proportionality",
    "replyLimit",
    "subject",
  ]);
  assert.deepEqual(slotNames(volatilePart), [
    "inputs",
    "questions",
    "repositoryRoot",
    "withheld",
  ]);
  assert.match(
    defined(staticPart.split("## Objective")[1]).split("## Reading bound")[0] ??
      "",
    /\{\{fixBar\}\}\n\{\{proportionality\}\}\{\{altitude\}\}\n\{\{grounding\}\}/u
  );
  assert.match(
    defined(staticPart.split("## Reading bound")[1]).split("## Reply")[0] ?? "",
    /citations and matches,/u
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
  const dir = mkdtempSync(path.join(os.tmpdir(), "prompt-tags-"));

  try {
    cpSync(
      path.resolve("skills/dispatch/references"),
      path.join(dir, "references"),
      { recursive: true }
    );

    const codeBlockPath = path.join(
      dir,
      "references/templates/review-prompt-code.md"
    );

    writeFileSync(
      codeBlockPath,
      readFileSync(codeBlockPath, "utf-8").replace(
        "## closing\n",
        "## closing\n- **extra** — unexpected family\n"
      )
    );
    assert.throws(
      () => reviewPrompt("code", { ...reviewContext("code"), skillRoot: dir }),
      /Review tags for code differ from rendered families:/u
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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

test("design context lists the pinned increment's contract and is empty without a readable pinned increment", () => {
  const section = designContextSection(
    PINNED_PLAN,
    readDesign("strategy.design.md"),
    undefined
  );

  assert.match(section, /### Approved technical-design context/u);
  assert.match(section, /Increment I01 of `strategy\.design\.md`/u);
  assert.match(section, /- Behaviour: I01 keeps work recoverable\.\n/u);
  assert.match(section, /- Validation: node --test\n/u);
  assert.match(section, /- Affected contracts: none\n/u);
  assert.match(section, /- Rollback boundary: Revert the `commit`/u);
  assert.doesNotMatch(section, /- Outcome:|Observable behavior/u);

  // Contract fields clip at 2,400 bytes; the other rows clip at 600.
  const row = (field: string, value: string) =>
    defined(
      designContextSection(
        PINNED_PLAN,
        (relativePath) =>
          relativePath === "strategy.design.md"
            ? designSource()
                .replace(
                  "- Affected contracts: none",
                  `- Affected contracts: \`${value}\``
                )
                .replace(
                  "- Rollback boundary: Revert the `commit`",
                  `- Rollback boundary: \`${value}\``
                )
                .replace("- Validation: node --test", `- Validation: ${value}`)
            : null,
        undefined
      )
        .split("\n")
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
  const several = designContextSection(
    PINNED_PLAN,
    (relativePath) =>
      relativePath === "strategy.design.md"
        ? designSource().replace(
            "- I01 keeps work recoverable.\n",
            "- I01 keeps work recoverable.\n- Restarts resume it.\n"
          )
        : null,
    undefined
  );

  assert.match(
    several,
    /- Behaviour: I01 keeps work recoverable\. Restarts resume it\.\n/u
  );

  // The ledger-bound design wins over the path the plan pins.
  const bound = designContextSection(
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
    ["an unreadable design", PINNED_PLAN, readDesign("other.design.md")],
    [
      "an increment the design lacks",
      PINNED_PLAN.replace("I01", "I02"),
      readDesign("strategy.design.md"),
    ],
  ] as const) {
    assert.equal(designContextSection(source, reader, undefined), "", label);
  }
});

test("review prompts put the design context before the Context block and drop the JSON fallback sentence for every kind", () => {
  for (const kind of reviewKinds) {
    const context = { ...reviewContext(kind), round: 1 };
    const plain = reviewPrompt(kind, context);

    const attached = reviewPrompt(kind, {
      ...context,
      designContext: "\n\n### Approved technical-design context\nBody.\n",
    });

    const contextBlock = plain.slice(plain.indexOf("### Context"));

    assert.ok(
      attached.includes("Body.\n\n### Context"),
      `${kind}: design context precedes the Context block`
    );
    assert.ok(
      attached.endsWith(contextBlock),
      `${kind}: Context block is last`
    );
    assert.doesNotMatch(plain, /Approved technical-design context/u, kind);
    assert.doesNotMatch(plain, /If JSON cannot carry a finding/u, kind);
    assert.match(
      plain,
      /When all requirements, invariants, and boundaries hold, return `CLEAN`/u,
      kind
    );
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

  const cli = delegatePrompt("Why?", "");

  assert.match(cli, DEADLINE_SENTENCE);
  assert.equal(delegatePrompt("Why?", "", false), cli);

  const native = delegatePrompt("Why?", "", true);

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
