import assert from "node:assert/strict";
import { test } from "node:test";

import type { PricedCost } from "../../../../skills/dispatch/scripts/lib/cost.ts";
import { TOOL_ACTIONS } from "../../../../skills/dispatch/scripts/toolkit/contracts.ts";
import { sanitizeFacts } from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-facts.ts";
import type {
  InvocationFacts,
  RunFacts,
} from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-facts.ts";
import { heuristics } from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-heuristics.ts";
import { defined } from "../../../helpers/guards.ts";
import {
  assertStructure,
  bare,
  capTiming,
  facts,
  invocation,
  only,
  reviewRow,
  unpricedFindings,
} from "../../../helpers/run-facts.ts";

const rejections = (tool: string, action: string, cls: string, count = 2) =>
  Array.from({ length: count }, () => ({ tool, action, cls }));

const h8 = (rejectedTools: NonNullable<RunFacts["rejectedTools"]>) =>
  only(unpricedFindings(facts({ rejectedTools })), "H8");

const quotaFailure = (
  subject: string,
  slot: string,
  overrides: Partial<InvocationFacts> = {}
) =>
  bare({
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
    only(unpricedFindings(facts({ invocations })), "H1").find((item) =>
      item.evidence.startsWith("`quota`")
    ),
    "correctness"
  );

const h1 = (rows: InvocationFacts[]) =>
  assertStructure(
    only(unpricedFindings(facts({ invocations: rows })), "H1")[0],
    "correctness"
  );

const repeated = (row: Partial<InvocationFacts>) => [
  invocation({ ...row, slot: "codex[0]" }),
  invocation({ ...row, slot: "codex[0]" }),
];

const answer = (
  subject: string,
  slot: string,
  overrides: Partial<InvocationFacts> = {}
) =>
  invocation({
    platform: "claude",
    model: "sonnet",
    subject,
    slot,
    attempt: 2,
    ...overrides,
  });

const nativeAnswer = (
  subject: string,
  slot: string,
  overrides: Partial<InvocationFacts>
) =>
  answer(subject, slot, {
    surface: "native",
    mode: "native",
    launched: false,
    ...overrides,
  });

const h1Of = (invocations: InvocationFacts[]) =>
  only(unpricedFindings(facts({ invocations })), "H1");

for (const outcome of ["quota", "capacity"]) {
  const refusal = (subject: string, slot: string) =>
    quotaFailure(subject, slot, { outcome });

  test(`H1 leaves out a free ${outcome} refusal that a later valid answer recovered`, () => {
    assert.deepEqual(
      h1Of([
        // A later attempt of the slot.
        refusal("aaaaaaaaaaaaaaaa", "agy[0]"),
        answer("aaaaaaaaaaaaaaaa", "agy[0]"),
        // A CLI reserve.
        refusal("bbbbbbbbbbbbbbbb", "agy[1]"),
        answer("bbbbbbbbbbbbbbbb", "claude[0]", { targetSlot: "agy[1]" }),
        // A completed native reserve.
        refusal("cccccccccccccccc", "agy[2]"),
        nativeAnswer("cccccccccccccccc", "claude[1]", {
          nativeState: "completed",
          targetSlot: "agy[2]",
        }),
      ]),
      []
    );
  });
}

test("H1 keeps a quota refusal that no later valid answer recovered", () => {
  const finding = quotaFinding([
    quotaFailure("dddddddddddddddd", "agy[3]"),
    quotaFailure("gggggggggggggggg", "agy[6]"),
    answer("gggggggggggggggg", "agy[6]", { outcome: "timeout" }),
    quotaFailure("hhhhhhhhhhhhhhhh", "agy[7]"),
    nativeAnswer("hhhhhhhhhhhhhhhh", "claude[1]", {
      outcome: "native-pending",
      nativeState: "pending",
      targetSlot: "agy[7]",
    }),
    quotaFailure("iiiiiiiiiiiiiiii", "agy[8]"),
    answer("iiiiiiiiiiiiiiii", "agy[8]", { validationOutcome: "invalid" }),
    // Another subject's answer proves nothing.
    quotaFailure("jjjjjjjjjjjjjjjj", "agy[9]"),
    answer("kkkkkkkkkkkkkkkk", "agy[9]"),
  ]);

  assert.match(finding.evidence, /agy\/gemini-4-argon ×5/u);
  assert.doesNotMatch(finding.evidence, /recovered/u);
});

test("H1 reports only the quota failures that spent or were not recovered", () => {
  const recovered = [
    quotaFailure("aaaaaaaaaaaaaaaa", "agy[0]"),
    answer("aaaaaaaaaaaaaaaa", "agy[0]"),
  ];

  const unrecovered = quotaFinding([
    ...recovered,
    quotaFailure("bbbbbbbbbbbbbbbb", "agy[1]"),
  ]);

  assert.match(unrecovered.evidence, /1 of 3 CLI attempts failed/u);

  const paid = quotaFinding([
    ...recovered,
    {
      ...quotaFailure("bbbbbbbbbbbbbbbb", "agy[1]"),
      usage: { input: 10, output: 1 },
    },
    answer("bbbbbbbbbbbbbbbb", "agy[1]"),
  ]);

  assert.match(paid.evidence, /1 of 4 CLI attempts failed/u);
});

test("H1 fires on repeated failures of one slot and suppresses isolated ones", () => {
  const cliFinding = assertStructure(
    only(
      unpricedFindings(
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

  assert.deepEqual(only(unpricedFindings(reserve), "H1"), []);

  const unrelated = facts({
    invocations: [
      invocation({ outcome: "timeout", slot: "codex" }),
      invocation({ platform: "gemini", outcome: "quota", slot: "gemini" }),
      invocation(),
    ],
  });

  assert.deepEqual(only(unpricedFindings(unrelated), "H1"), []);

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
  assert.equal(only(unpricedFindings(run), "H1").length > 0, true);

  const findings = only(
    unpricedFindings(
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
});

test("H1 gives quota, capacity and no-report their own fix text", () => {
  const quota = h1(repeated({ outcome: "quota" }));
  const capacity = h1(repeated({ outcome: "capacity" }));

  const noReport = h1(
    repeated({ outcome: "ok", validationOutcome: "no-report" })
  );

  const unclassified = h1(repeated({ outcome: "unclassified" }));
  assert.match(capacity.evidence, /`capacity`/u);
  assert.match(noReport.evidence, /`no-report`/u);

  const fixes = [quota, capacity, noReport, unclassified].map(
    (item) => item.proposedFix
  );

  assert.equal(new Set(fixes).size, fixes.length, fixes.join("\n"));
});

test("even cache shares and settled reviews raise no finding", () => {
  const even = invocation({
    usage: { input: 1000, cacheRead: 1000, output: 0 },
  });

  const run = facts({
    invocations: [even, { ...even, platform: "claude" }],
    reviews: [
      reviewRow({ phase: "review", round: 1, accepted: 1, rejected: 1 }),
      reviewRow({ phase: "review", round: 2, accepted: 1, rejected: 1 }),
    ],
    rejectedTools: [],
    relaunches: 0,
  });

  assert.deepEqual(unpricedFindings(run), []);
  assert.deepEqual(unpricedFindings(facts()), []);
});

const acceptedRounds = (count: number) =>
  Array.from({ length: count }, (_, i) =>
    reviewRow({
      phase: "review",
      round: i + 1,
      accepted: 1,
      rejected: 0,
    })
  );

test("H2 reports a review with reraised findings, not plain rounds past its cap", () => {
  assert.deepEqual(
    only(
      unpricedFindings(
        facts({
          reviews: acceptedRounds(3),
          roundTiming: capTiming("review", 3),
        })
      ),
      "H2"
    ),
    [],
    "three rounds within cap 3 is normal convergence"
  );
  assert.deepEqual(
    only(
      unpricedFindings(
        facts({
          reviews: acceptedRounds(4),
          roundTiming: capTiming("review", 3),
        })
      ),
      "H2"
    ),
    [],
    "plain continuation beyond cap 3 is designed"
  );

  const reraisedFinding = assertStructure(
    only(
      unpricedFindings(
        facts({
          reviews: [
            reviewRow({
              phase: "review",
              round: 4,
              accepted: 1,
              rejected: 0,
              reraised: ["R1-F001"],
            }),
          ],
          roundTiming: capTiming("review", 3),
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

  const twoRoundReraised = assertStructure(
    only(
      unpricedFindings(
        facts({
          reviews: [
            reviewRow({
              phase: "review",
              round: 1,
              accepted: 1,
              rejected: 1,
            }),
            reviewRow({
              phase: "review",
              round: 2,
              accepted: 1,
              rejected: 0,
              reraised: ["R1-F001"],
            }),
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
});

test("heuristic precision: sample thresholds for H1, H3, H5 and H9", () => {
  // H3 needs three findings
  assert.deepEqual(
    only(
      unpricedFindings(
        facts({
          reviews: [
            reviewRow({ phase: "review", round: 1, accepted: 0, rejected: 2 }),
          ],
        })
      ),
      "H3"
    ),
    [],
    "two findings are too few to judge a rejection share"
  );

  const h3Findings = only(
    unpricedFindings(
      facts({
        reviews: [
          reviewRow({ phase: "review", round: 1, accepted: 1, rejected: 2 }),
        ],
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
    only(unpricedFindings(facts({ invocations: [big, invocation()] })), "H5"),
    [],
    "with two invocations one always holds at least half"
  );

  const even = invocation({
    usage: { input: 5000, cacheRead: 9000, cacheWrite: 300, output: 60 },
  });

  assert.deepEqual(
    only(
      unpricedFindings(
        facts({ invocations: [even, invocation(), invocation()] })
      ),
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
      unpricedFindings(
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
    only(
      unpricedFindings(facts({ invocations: [big, invocation(), zero] })),
      "H5"
    ),
    [],
    "zero-usage failures are not samples"
  );

  const h5Findings = only(
    unpricedFindings(facts({ invocations: [big, invocation(), invocation()] })),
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
      unpricedFindings(
        facts({
          invocations: [invocation({ outcome: "quota", slot: "codex" }), skip],
        })
      ),
      "H1"
    ),
    []
  );

  const [h1Finding] = only(
    unpricedFindings(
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
    /`quota`: 2 of 2 CLI attempts failed \(codex\/gpt-6-sol ×2\), 2m 0s of driver time\./u
  );

  // H9 needs two relaunches
  assert.deepEqual(
    only(unpricedFindings(facts({ relaunches: 1 })), "H9"),
    [],
    "one relaunch without a cause is not a pattern"
  );

  const h9Finding = assertStructure(
    only(unpricedFindings(facts({ relaunches: 2 })), "H9")[0],
    "correctness"
  );

  assert.match(h9Finding.evidence, /2 writer relaunches/u);
  assert.equal(h9Finding.component, "scripts/toolkit/brief.ts");
});

test("H8 names the handling module of repeated rejections and ignores one-offs", () => {
  const verify = assertStructure(
    h8(rejections("check", "run", "invalid-input"))[0],
    "instruction-clarity"
  );

  assert.equal(verify.component, "scripts/toolkit/check.ts");
  assert.equal(verify.impact, "Each repeated refusal costs another host turn.");
  assert.match(
    verify.evidence,
    /2 toolkit operations rejected \(check run: invalid-input, message not stored\)/u
  );

  const unknown = assertStructure(
    h8(rejections("record", "append", "invalid-record"))[0],
    "instruction-clarity"
  );

  assert.equal(unknown.component, "scripts/toolkit/cli.ts");
  assert.match(unknown.evidence, /record append: invalid-record/u);

  for (const name of TOOL_ACTIONS) {
    const [tool = "", action = ""] = name.split(" ");

    const finding = assertStructure(
      h8(rejections(tool, action, "invalid-input"))[0],
      "instruction-clarity"
    );

    assert.notEqual(
      finding.component,
      "scripts/toolkit/cli.ts",
      `${name} has a module`
    );
  }

  assert.deepEqual(h8(rejections("check", "run", "invalid-input", 1)), []);
  assert.deepEqual(
    h8([
      ...rejections("check", "run", "invalid-input", 1),
      ...rejections("check", "run", "user-only", 1),
    ]),
    []
  );

  const [mixed] = h8([
    ...rejections("check", "run", "invalid-input"),
    ...rejections("check", "run", "user-only", 1),
  ]);

  assert.match(
    defined(mixed).evidence,
    /2 toolkit operations rejected \(check run: invalid-input, message not stored\)/u
  );
});

test("H8 emits one finding per refusal class and names its refusal as the fix location", () => {
  const stated = (message: string, count = 2) =>
    rejections("check", "run", "invalid-input", count).map((row) => ({
      ...row,
      message,
    }));

  const found = h8([
    ...rejections("ledger", "append", "approval-stale"),
    ...rejections("ledger", "query", "invalid-input"),
    ...rejections("worktree", "create", "invalid-input"),
  ]);

  assert.equal(found.length, 3, "two absent-message classes stay separate");

  const ledger = found.filter(
    (item) => item.component === "scripts/toolkit/ledger-command.ts"
  );

  assert.deepEqual(ledger.map((item) => item.evidence).toSorted(), [
    "2 toolkit operations rejected (ledger append: approval-stale, message not stored).",
    "2 toolkit operations rejected (ledger query: invalid-input, message not stored).",
  ]);

  for (const item of found) {
    assert.match(item.proposedFix, /ask the user for/u);
  }

  assert.match(
    defined(found.find((item) => item.evidence.includes("approval-stale")))
      .proposedFix,
    /`ledger append` refusal `approval-stale`; its message was not stored, so ask the user for that refusal text/u
  );

  // Messages split a tool, action and reason code into classes by their stable prefix.
  const classes = h8([
    ...stated("Unknown value incrementFacts <redacted>"),
    ...stated("Missing required key"),
    ...stated("<redacted>"),
    ...stated("Unknown value incrementFacts", 1),
    ...stated("Empty segment", 1),
  ]);

  assert.deepEqual(classes.map((item) => item.evidence).toSorted(), [
    '2 toolkit operations rejected (check run: invalid-input, "Missing required key").',
    "2 toolkit operations rejected (check run: invalid-input, message not stored).",
    '3 toolkit operations rejected (check run: invalid-input, "Unknown value incrementFacts").',
  ]);
  assert.match(
    defined(classes.find((item) => item.evidence.includes('"Missing')))
      .proposedFix,
    /`check run` refusal `invalid-input` \("Missing required key"\)/u
  );
});

test("no finding tells the reader to read a local log, transcript, brief or ledger without asking the user for it", () => {
  const outcomes: InvocationFacts["outcome"][] = [
    "quota",
    "capacity",
    "timeout",
    "blocked",
    "model-not-found",
    "model-not-loaded",
    "context-overflow",
    "auth",
    "buffer",
    "empty-output",
    "refusal",
    "launch-error",
  ];

  const found = unpricedFindings(
    facts({
      invocations: [
        ...outcomes.flatMap((outcome) => repeated({ outcome })),
        ...repeated({ outcome: "ok", validationOutcome: "no-report" }),
      ],
      reviews: [
        reviewRow({ phase: "review", round: 1, accepted: 1, rejected: 3 }),
      ],
      rejectedTools: [
        ...rejections("check", "run", "invalid-input"),
        ...rejections("ledger", "append", "approval-stale"),
      ],
      relaunches: 2,
    })
  );

  for (const source of ["H1", "H3", "H8", "H9"]) {
    assert.notEqual(only(found, source).length, 0, `${source} fires`);
  }

  const readsLocalEvidence =
    /\b(?:read|inspect|open)\b.*\b(?:logs?|transcripts?|briefs?|ledgers?)\b/iu;

  for (const item of found) {
    if (readsLocalEvidence.test(item.proposedFix)) {
      assert.match(item.proposedFix, /ask the user for/u, item.source);
    }
  }
});

test("auth advice asks the user for access and names no preflight check", () => {
  const { component, proposedFix } = h1(repeated({ outcome: "auth" }));

  assert.equal(component, "references/platforms.md");
  assert.match(proposedFix, /ask the user/iu);
  assert.doesNotMatch(proposedFix, /preflight/iu);
});

const usd = (value: number): PricedCost => ({
  low: value,
  high: value,
  priced: true,
  reasons: new Set(),
});

test("every failure or cost finding that advises a model, effort or config change names the user", () => {
  const outcomes: InvocationFacts["outcome"][] = [
    "quota",
    "model-not-loaded",
    "blocked",
    "auth",
    "buffer",
    "empty-output",
    "refusal",
    "launch-error",
  ];

  const group = (agent: string | undefined) => ({
    stage: "code review",
    platform: "claude",
    role: "subagent",
    model: "sonnet",
    effort: "high",
    dispatchRole: "writer" as const,
    agent,
    cost: usd(40),
  });

  const agentRow = (id: string) => ({
    run: 1,
    id,
    dispatchRole: "writer" as const,
    cost: usd(40),
    costPartial: false,
  });

  // A group inside an agent, a group alone and an agent alone give the three hotspot findings.
  const hotspots = only(
    heuristics(facts(), 1, undefined, {
      total: usd(100),
      groups: [group("subagent-1"), group(undefined)],
      agents: [agentRow("subagent-1"), agentRow("subagent-2")],
      nameOf: (id) => id,
    }),
    "H11"
  );

  const failures = only(
    unpricedFindings(
      facts({
        invocations: outcomes.flatMap((outcome) => repeated({ outcome })),
      })
    ),
    "H1"
  );

  const dominant = only(
    unpricedFindings(
      facts({
        invocations: [
          invocation({ usage: { input: 9000, output: 100 } }),
          invocation(),
          invocation(),
        ],
      })
    ),
    "H5"
  );

  assert.equal(hotspots.length, 3);
  assert.equal(failures.length, outcomes.length);
  assert.equal(dominant.length, 1);

  const advisesChange =
    /\b(?:replac|reorder|remov|assign|rout)\w*\b[^.;]*\b(?:model|alias|it in config)\b|\blower\b[^.;]*\beffort\b/iu;

  const advised = [...hotspots, ...failures, ...dominant].filter((item) =>
    advisesChange.test(item.proposedFix)
  );

  assert.notEqual(advised.length, 0);

  for (const item of advised) {
    assert.match(item.proposedFix, /ask(?:ing)? the user/iu, item.proposedFix);
  }
});

test("H2 reports no continuation label for a past-cap round whose recurrences were all accepted", () => {
  const reviews = [1, 2, 3, 4].map((round) =>
    reviewRow({
      phase: "review",
      round,
      accepted: 1,
      rejected: 0,
    })
  );

  const roundTiming = capTiming("review", 3);

  assert.deepEqual(
    only(unpricedFindings(facts({ reviews, roundTiming })), "H2"),
    []
  );

  const [flagged] = only(
    unpricedFindings(
      facts({
        reviews: reviews.map((row) =>
          row.round === 4 ? { ...row, reraised: ["R1-F001"] } : row
        ),
        roundTiming,
      })
    ),
    "H2"
  );

  assert.match(defined(flagged).evidence, /continued past the cap \(3\)/u);
});

test("H2 flags a review that answers step-back with patch in three rounds in a row", () => {
  type Outcome = "patch" | "rewrite";

  const h2 = (...stepBacks: [round: number, outcome: Outcome][]) =>
    only(
      unpricedFindings(
        facts({
          reviews: [2, 3, 4, 5].map((round) =>
            reviewRow({
              phase: "review",
              round,
              accepted: 1,
              rejected: 0,
            })
          ),
          reviewChoices: [
            {
              phase: "review",
              proposed: 0,
              alternative: 0,
              stepBacks: stepBacks.map(([round, outcome]) => ({
                round,
                outcome,
              })),
            },
          ],
        })
      ),
      "H2"
    );

  const [flagged] = h2([2, "patch"], [3, "patch"], [4, "patch"]);

  assert.match(defined(flagged).evidence, /`patch` in 3 rounds in a row/u);
  assert.match(defined(flagged).proposedFix, /`rewrite`/u);
  assert.doesNotMatch(defined(flagged).proposedFix, /re-raised/u);

  assert.deepEqual(h2([2, "patch"], [3, "patch"]), []);
  assert.deepEqual(h2([2, "patch"], [3, "patch"], [5, "patch"]), []);
  assert.deepEqual(
    h2([2, "patch"], [3, "patch"], [4, "patch"], [3, "rewrite"]),
    [],
    "the latest outcome of a round counts"
  );
});
