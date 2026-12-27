import assert from "node:assert/strict";
import { test } from "node:test";

import { TOOL_ACTIONS } from "../../../../skills/dispatch/scripts/toolkit/contracts.ts";
import { sanitizeFacts } from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-facts.ts";
import type {
  InvocationFacts,
  RunFacts,
} from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-facts.ts";
import { defined } from "../../../helpers/guards.ts";
import {
  assertStructure,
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

test("H1 names the model of a quota failure and counts the recoveries by fallback", () => {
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

test("H4 reports a low cache-read share", () => {
  const lowShare = assertStructure(
    only(
      unpricedFindings(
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
    lowShare.evidence,
    /codex: cache read 30% of input and cache tokens \(300 of 1,000 tokens\) across 1 invocation\./u
  );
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
    /`quota`: 2 of 2 CLI attempts failed \(codex\/gpt-6-sol ×2\), 0 recovered by fallback, 2m 0s of driver time\./u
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

test("H2 reports no continuation label for a past-cap round whose recurrences were all accepted", () => {
  const reviews = [1, 2, 3, 4].map((round) =>
    reviewRow({
      phase: "review",
      round,
      accepted: 1,
      rejected: 0,
      recurring: round === 4 ? 2 : 0,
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
