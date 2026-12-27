import assert from "node:assert/strict";
import { test } from "node:test";

import { resolvePricing } from "../../../../skills/dispatch/scripts/lib/pricing.ts";
import type { Pricer } from "../../../../skills/dispatch/scripts/lib/pricing.ts";
import { HOST_RESPONSE_BASES } from "../../../../skills/dispatch/scripts/lib/usage/store.ts";
import type {
  InvocationFacts,
  RunFacts,
} from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-facts.ts";
import { renderDiagnostics } from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-render.ts";
import { DIAGNOSTIC_LIMITS } from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-types.ts";
import type {
  CostValue,
  CountValue,
} from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-types.ts";
import type { DispatchRole } from "../../../../skills/dispatch/scripts/toolkit/domain/dispatch-role.ts";
import { formatDuration } from "../../../../skills/dispatch/scripts/toolkit/domain/format.ts";
import { defined } from "../../../helpers/guards.ts";
import { bare, facts, invocation } from "../../../helpers/run-facts.ts";
import { reportTable, reportRow } from "../helpers/report-table.ts";

const PRICES = {
  asOf: "2026-11-14",
  source: ["https://example.test/pricing"],
  models: {
    alpha: { rates: { input: 10, output: 20, cacheRead: 1 } },
    beta: { rates: { input: 2, output: 4 } },
    zero: { rates: { input: 0, output: 0 } },
    tiered: {
      rates: { input: 1, output: 2 },
      tiers: [{ abovePromptTokens: 100_000, rates: { input: 5, output: 10 } }],
    },
    ttl: {
      rates: { input: 1, output: 1, cacheWrite5m: 1.25, cacheWrite1h: 2 },
    },
  },
};

const pricer = defined(resolvePricing(PRICES, undefined));

const costRender = (runs: RunFacts[], priced: Pricer | null = pricer) =>
  renderDiagnostics(runs, priced ?? undefined).text;

const phaseCost = (text: string, phase: string) =>
  defined(
    reportTable(text, "### Phases").find(
      (row) =>
        row["Phase"] === phase ||
        defined(row["Phase"]).startsWith(`${phase} · `)
    )
  )["Cost"];

const driverRows = (text: string) => reportTable(text, "### Cost drivers");

const M = 1_000_000;

const mega = (
  model: string,
  effort: string,
  input: number,
  overrides: Partial<InvocationFacts> = {}
) =>
  invocation({
    platform: "codex",
    model,
    effort,
    usage: { input, output: 0 },
    ...overrides,
  });

// SECTION: Cost folding under the byte cap

const CAP = DIAGNOSTIC_LIMITS.reportBytes;

// Production assembles the whole report at each fold step, so the fold tests use few rows and a small limit.
const FOLD_CAP = CAP / 8;

const summaryCost = (text: string) =>
  /^- Cost: (?<g1>[^\s·]+)/mu.exec(text)?.[1];

type Row = Record<string, string>;

const host = (
  phase: string | undefined,
  role: "host" | "subagent",
  model: string,
  input: number
) => {
  const row = {
    stage: "plan" as const,
    role,
    model,
    effort: null,
    input,
    output: 0,
  };

  if (phase !== undefined && phase !== "") {
    return { ...row, phase };
  }

  return row;
};

test("cost cells show the estimated cost in the Summary, Phases, Tokens by platform and Tokens by stage", () => {
  const run = facts({ invocations: [mega("alpha", "high", M)] });
  const text = costRender([run]);
  assert.match(text, /^- Cost: ~\$10\.00 \(partial\)/mu);
  assert.equal(phaseCost(text, "code review"), "~$10.00");
  assert.deepEqual(reportTable(text, "### Tokens by platform"), [
    {
      Platform: "codex",
      "Uncached input": "1,000,000",
      "Cache read": "—",
      "Cache write": "—",
      Output: "0",
      Reasoning: "—",
      Coverage: "delegates 1/1 measured",
      "Cost notes": "—",
      Cost: "~$10.00",
    },
  ]);
  assert.deepEqual(reportTable(text, "### Tokens by stage"), [
    {
      Stage: "code review",
      Platform: "codex",
      Role: "delegate",
      Model: "alpha (configured)",
      Effort: "high",
      "Uncached input": "1,000,000",
      "Cache read": "—",
      "Cache write": "—",
      Output: "0",
      Reasoning: "—",
      Coverage: "1/1 measured",
      "Cost notes": "—",
      Cost: "~$10.00",
    },
  ]);

  const plain = costRender([run], null);
  assert.match(plain, /^- Cost: not estimated \(rate table unavailable\)/mu);
  assert.equal(phaseCost(plain, "code review"), "—");

  for (const heading of ["### Tokens by platform", "### Tokens by stage"]) {
    assert.deepEqual(
      reportTable(plain, heading).map((row) => [
        row["Cost notes"],
        row["Cost"],
      ]),
      [["—", "—"]],
      heading
    );
  }
});

test("cost cells keep unpriced units out of the sum", () => {
  const cost = (invocations: InvocationFacts[]) =>
    phaseCost(costRender([facts({ invocations })]), "code review");

  assert.equal(
    cost([mega("beta", "low", M), mega("mystery", "low", M)]),
    "~$2.00"
  );
  assert.equal(cost([mega("mystery", "low", M)]), "—");

  const text = costRender([
    facts({
      invocations: [
        mega("beta", "low", M),
        mega("mystery", "low", M),
        bare({ platform: "codex" }),
      ],
    }),
  ]);

  assert.match(text, /Priced units 1 · unpriced 2/mu);
});

test("phase cost sums Platform delegates by phase and leaves host and subagent cost out", () => {
  const run = facts({
    phases: [
      { key: "p1", name: "plan", outcome: "complete" },
      { key: "p2", name: "implementation", outcome: "complete" },
    ],
    hostUsages: [
      {
        platform: "claude",
        rows: [
          host("p1", "host", "alpha", M),
          host("p2", "subagent", "beta", M),
          host(undefined, "host", "alpha", M / 2),
          host("ghost", "host", "beta", M / 2),
        ],
      },
    ],
    invocations: [
      mega("alpha", "low", M / 10, { phase: "p2" }),
      mega("beta", "low", M, { phase: "orphan" }),
    ],
  });

  const text = costRender([run]);

  assert.equal(phaseCost(text, "plan · p1"), "—");
  assert.equal(phaseCost(text, "implementation · p2"), "~$1.00");
  assert.equal(phaseCost(text, "unattributed phase"), "~$2.00");
  assert.equal(phaseCost(text, "all phases"), "~$3.00");
  assert.match(text, /^- Cost: ~\$21\.00 \(partial\)/mu);
  assert.equal(
    reportRow(text, "### Phases", { Phase: "unattributed phase" })["Launches"],
    "1",
    "only the orphan CLI invocation fills the unattributed row"
  );

  const none = costRender([
    facts({
      hostUsages: [
        {
          platform: "claude",
          rows: [host("review", "host", "alpha", M)],
        },
      ],
      invocations: [],
    }),
  ]);

  assert.ok(
    !none.includes("unattributed phase"),
    "a phased host row leaves no unattributed phase row"
  );
});

test("phase cost adds reasoning at the output rate only when the platform counts it apart from output", () => {
  const usage = { input: 0, output: M, reasoning: M };

  const run = (platform: string) =>
    facts({ invocations: [mega("alpha", "low", 0, { platform, usage })] });

  const cost = (platform: string) =>
    phaseCost(costRender([run(platform)]), "code review");

  assert.equal(cost("opencode"), "~$40.00");
  assert.equal(cost("agy"), "~$20.00");
  assert.equal(cost("claude"), "~$20.00");
  assert.equal(cost("codex"), "~$20.00");
  assert.equal(cost("unlisted"), "~$20.00");

  const reasoningHost = (platform: string | null) =>
    facts({
      invocations: [],
      hostUsages: [
        {
          platform,
          rows: [
            {
              stage: "code review",
              role: "host",
              model: "alpha",
              effort: null,
              input: 0,
              output: M,
              reasoning: M,
            },
          ],
        },
      ],
    });

  assert.match(
    costRender([reasoningHost("opencode")]),
    /^- Cost: ~\$40\.00 /mu
  );
  assert.match(costRender([reasoningHost(null)]), /^- Cost: ~\$20\.00 /mu);
  assert.match(costRender([reasoningHost("claude")]), /^- Cost: ~\$20\.00 /mu);
});

const sharesOf = (invocations: InvocationFacts[]) =>
  driverRows(costRender([facts({ invocations })])).map(
    (row) =>
      `${row["Model and effort"]?.replace(" (configured)", "")} ${row["Share"]?.split(" ").at(-1)}`
  );

test("cost driver shares split the cost midpoint, with exact strings for each edge", () => {
  // range-priced key: tiered spans $1-$5 (midpoint 3) against alpha $10
  assert.deepEqual(
    sharesOf([mega("alpha", "low", M), mega("tiered", "high", M)]),
    ["alpha low 77%", "tiered high 23%"]
  );
  assert.deepEqual(
    sharesOf([
      mega("alpha", "low", M),
      mega("tiered", "high", M),
      mega("mystery", "low", 5),
    ]),
    ["alpha low 77%", "tiered high 23%", "mystery low —"]
  );
  // shares total 100% by largest remainder
  assert.deepEqual(
    sharesOf([
      mega("alpha", "low", 0.605 * M),
      mega("alpha", "high", 0.395 * M),
    ]),
    ["alpha low 61%", "alpha high 39%"]
  );
  // no priced key: token shares
  assert.deepEqual(
    sharesOf([mega("mystery", "medium", 30), mega("lost", "medium", 10)]),
    ["mystery medium 75%", "lost medium 25%"]
  );
  // zero priced total: shares not applicable (both groups are priced)
  assert.deepEqual(
    sharesOf([mega("zero", "high", 300), mega("zero", "low", 100)]),
    ["zero high n/a", "zero low n/a"]
  );
});

test("cost coverage names each reason in Tokens by platform and in host and subagent stage rows", () => {
  const run = facts({
    invocations: [
      mega("mystery", "low", 10, { platform: "unpriced" }),
      mega("tiered", "low", 150_000, { platform: "tier" }),
      invocation({
        platform: "ttl",
        model: "ttl",
        usage: { input: 0, output: 0, cacheWrite: 1000 },
      }),
      bare({ platform: "copilot", coverage: ["no usage"] }),
      mega("beta", "low", 10, {
        platform: "transcript",
        coverage: ["transcript unavailable"],
      }),
    ],
  });

  const text = costRender([run]);
  assert.deepEqual(
    Object.fromEntries(
      reportTable(text, "### Tokens by platform").map((row) => [
        row["Platform"],
        [row["Coverage"], row["Cost notes"]],
      ])
    ),
    {
      unpriced: ["delegates 1/1 measured", "unpriced model"],
      tier: ["delegates 1/1 measured", "tier unknown"],
      ttl: ["delegates 1/1 measured", "cache TTL unknown"],
      copilot: ["delegates 0/1 measured (no usage)", "no usage"],
      transcript: ["delegates 1/1 measured (transcript unavailable)", "—"],
    }
  );
  assert.match(text, /Priced units 3 · unpriced 2/mu);

  const hosted = costRender([
    facts({
      invocations: [],
      hostUsages: [
        {
          platform: "claude",
          rows: [
            {
              stage: "plan",
              role: "host",
              model: "tiered",
              effort: null,
              input: 150_000,
              output: 0,
            },
            {
              stage: "plan",
              role: "subagent",
              model: "mystery",
              effort: null,
              input: 5,
              output: 0,
            },
            {
              stage: "plan",
              role: "subagent",
              model: "beta",
              effort: null,
              input: 5,
              output: 0,
            },
          ],
        },
      ],
    }),
  ]);

  for (const [role, model, notes, cost] of [
    ["host", "tiered", "tier unknown", "~$0.15–$0.75"],
    ["subagent", "mystery", "unpriced model", "—"],
    ["subagent", "beta", "—", "~$<0.01"],
  ] as const) {
    const row = reportRow(hosted, "### Tokens by stage", {
      Stage: "plan",
      Platform: "claude",
      Role: role,
      Model: model,
    });

    assert.deepEqual([row["Cost notes"], row["Cost"]], [notes, cost], model);
  }
});

test("the cost tables rank a costlier later row first and an unpriced row last", () => {
  const rows = [
    host(undefined, "host", "mystery", M),
    { ...host(undefined, "subagent", "alpha", 1), stage: "design" as const },
    {
      ...host(undefined, "subagent", "alpha", 1000),
      stage: "implementation" as const,
    },
  ];

  const text = costRender([
    facts({
      hostUsages: [{ platform: "claude", rows }],
      invocations: [
        mega("unlisted", "low", M, { platform: "agy" }),
        mega("alpha", "low", M, { platform: "codex", slot: "codex[0]" }),
      ],
    }),
  ]);

  assert.deepEqual(
    reportTable(text, "### Tokens by platform").map((row) => row["Platform"]),
    ["codex", "claude", "agy"]
  );

  const stages = reportTable(text, "### Tokens by stage").map(
    (row) => row["Stage"]
  );

  assert.ok(stages.indexOf("implementation") < stages.indexOf("design"), text);
  assert.ok(stages.indexOf("design") < stages.lastIndexOf("plan"), text);
});

const FOLD_ROWS = 200;

const UNPRICED_ROWS = 20;

// One row per rank in shuffled order. A priced row costs its rank in dollars; the lowest ranks are unpriced and hold the most tokens, so only cost can rank them last.
const foldSource = Array.from({ length: FOLD_ROWS }, (_, index) => {
  const rank = (index * 7) % FOLD_ROWS;

  return rank < UNPRICED_ROWS
    ? { rank, model: "mystery", input: 100 * M }
    : { rank, model: "alpha", input: rank * 100_000 };
});

const dollarSum = (ranks: readonly number[]) =>
  `~$${ranks
    .filter((rank) => rank >= UNPRICED_ROWS)
    .reduce((total, rank) => total + rank, 0)
    .toFixed(2)}`;

const FOLD_TOTAL = dollarSum(foldSource.map(({ rank }) => rank));

const inputSum = (rows: typeof foldSource) =>
  rows.reduce((total, { input }) => total + input, 0).toLocaleString("en-US");

const descending = (ranks: readonly number[]) =>
  ranks.toSorted((a, b) => b - a);

const rankIn = (cell: string | undefined) =>
  Number(defined(/\d+/u.exec(defined(cell)))[0]);

/** Renders a run past the byte cap and checks the table's split: the costliest rows stay, and one trailing row sums the others. */
const foldedTable = (
  run: RunFacts,
  heading: string,
  label: string,
  rankOf: (row: Row) => number
) => {
  const { text } = renderDiagnostics([run], pricer, FOLD_CAP);

  assert.ok(Buffer.byteLength(text) <= FOLD_CAP);
  assert.match(text, /Omitted at the report size limit\./u);
  assert.equal(summaryCost(text), FOLD_TOTAL, "the Summary keeps the total");

  const rows = reportTable(text, heading).filter(
    (row) => row[label] !== "all phases"
  );

  const folded = defined(rows.pop());
  const kept = rows.map(rankOf);
  const cut = FOLD_ROWS - kept.length;

  assert.ok(
    kept.length > 0 && cut > UNPRICED_ROWS,
    "the fold cuts priced rows"
  );
  assert.deepEqual(
    descending(kept),
    Array.from({ length: kept.length }, (_, index) => FOLD_ROWS - 1 - index),
    "the costliest rows stay"
  );
  assert.equal(folded[label], `${cut} smaller rows`);

  const rest = foldSource.filter(({ rank }) => rank < cut);

  assert.equal(folded["Cost"], dollarSum(rest.map(({ rank }) => rank)));

  return { text, kept, folded, rest };
};

test("cost folding: Tokens by stage keeps the costliest rows and sums the others in one trailing row", () => {
  const { text, kept, folded, rest } = foldedTable(
    facts({
      hostUsages: [
        {
          platform: "claude",
          rows: foldSource.map(({ rank, model, input }) => ({
            ...host(undefined, "host", model, input),
            effort: `e${rank}`,
          })),
        },
      ],
      invocations: [],
    }),
    "### Tokens by stage",
    "Stage",
    (row) => rankIn(row["Effort"])
  );

  assert.deepEqual(kept, descending(kept), "the costliest row prints first");
  assert.equal(folded["Uncached input"], inputSum(rest));
  assert.deepEqual(
    ["Platform", "Role", "Model", "Effort", "Cost notes"].map(
      (column) => folded[column]
    ),
    ["—", "—", "—", "—", "unpriced model"]
  );
  assert.deepEqual(
    reportTable(text, "### Tokens by platform").map((row) => [
      row["Platform"],
      row["Cost"],
    ]),
    [["claude", FOLD_TOTAL]],
    "a later table stays whole"
  );
});

const wallMsOf = (rank: number) => 1000 * (rank + 1);

const reviewKey = (rank: number) =>
  `review-${rank.toString(16).padStart(16, "0")}`;

test("cost folding: Phases keeps the costliest phases and the all phases row, and sums wall time and launches of the others", () => {
  const { text, folded, rest } = foldedTable(
    facts({
      phases: foldSource.map(({ rank }) => ({
        key: reviewKey(rank),
        name: "code review",
        outcome: "complete",
        wallMs: wallMsOf(rank),
      })),
      invocations: foldSource.map(({ rank, model, input }) =>
        mega(model, "low", input, { phase: reviewKey(rank) })
      ),
    }),
    "### Phases",
    "Phase",
    // Reviews of one kind are numbered in start order.
    (row) =>
      defined(
        foldSource[
          Number(defined(row["Phase"]).slice("code review ".length) || 1) - 1
        ]
      ).rank
  );

  assert.deepEqual(
    [folded["Outcome"], folded["Launches"], folded["Wall"]],
    [
      "—",
      String(rest.length),
      formatDuration(
        rest.reduce((total, { rank }) => total + wallMsOf(rank), 0)
      ),
    ]
  );
  assert.equal(phaseCost(text, "all phases"), FOLD_TOTAL);
});

test("cost folding: Tokens by platform folds only after the earlier tables fold to one row each", () => {
  const { text, kept, folded, rest } = foldedTable(
    facts({
      invocations: foldSource.map(({ rank, model, input }) =>
        mega(model, "low", input, { platform: `p${rank}` })
      ),
    }),
    "### Tokens by platform",
    "Platform",
    (row) => rankIn(row["Platform"])
  );

  assert.deepEqual(kept, descending(kept), "the costliest row prints first");
  assert.equal(folded["Uncached input"], inputSum(rest));
  assert.deepEqual(
    [folded["Coverage"], folded["Cost notes"]],
    ["delegates 1/1 measured", "unpriced model"]
  );
  assert.deepEqual(
    reportTable(text, "### Tokens by stage").map((row) => [
      row["Stage"],
      row["Cost"],
    ]),
    [[`${FOLD_ROWS} smaller rows`, FOLD_TOTAL]]
  );
  assert.deepEqual(
    reportTable(text, "### Phases").map((row) => [row["Phase"], row["Cost"]]),
    [["1 smaller rows", FOLD_TOTAL]]
  );
});

const phase = (key: string, name: string) => ({
  key,
  name,
  outcome: "complete",
});

const LMSTUDIO = "lmstudio/qwen3.8-27b-ridge";

const assertEndToEndCosts = (text: string) => {
  assert.equal(summaryCost(text), "~$6.26");
  assert.deepEqual(
    reportTable(text, "### Phases").map((row) => [row["Phase"], row["Cost"]]),
    [
      ["plan", "—"],
      ["code review · review", "~$3.20"],
      ["all phases", "~$3.20"],
    ]
  );
  assert.deepEqual(
    reportTable(text, "### Tokens by platform").map((row) => [
      row["Platform"],
      row["Cost"],
    ]),
    [
      ["claude", "~$3.06"],
      ["codex", "~$1.70"],
      ["opencode", "~$1.50"],
    ]
  );
  assert.deepEqual(
    reportTable(text, "### Tokens by stage").map((row) =>
      ["Stage", "Platform", "Role", "Model", "Effort", "Cost"].map(
        (column) => row[column]
      )
    ),
    [
      ["plan", "claude", "subagent", "claude-sonnet-5-5", "—", "~$3.00"],
      ["code review", "codex", "delegate", "gpt-6.1-terra", "high", "~$1.50"],
      [
        "code review",
        "opencode",
        "delegate",
        "gemini-4-hydrogen (configured)",
        "low",
        "~$1.50",
      ],
      ["code review", "codex", "delegate", "gpt-6-luna", "low", "~$0.20"],
      ["plan", "claude", "host", "claude-haiku-5-5", "low", "~$0.06"],
      ["code review", "opencode", "delegate", LMSTUDIO, "low", "~$0"],
    ]
  );
};

const endToEndRun = (extra: InvocationFacts[] = []) =>
  facts({
    phases: [phase("plan", "plan"), phase("review", "code review")],
    hostUsages: [
      {
        platform: "claude",
        rows: [
          // two haiku requests of 90,000 and 110,000 prompt tokens, one on each side of the tier threshold
          {
            stage: "plan",
            phase: "plan",
            role: "host",
            model: "claude-haiku-5-5",
            effort: "low",
            input: 200_000,
            output: 0,
            bands: {
              le100k: { input: 90_000, output: 0 },
              le200k: { input: 110_000, output: 0 },
            },
          },
          {
            stage: "plan",
            phase: "plan",
            role: "subagent",
            model: "claude-sonnet-5-5",
            effort: null,
            input: 1_000_000,
            output: 100_000,
          },
        ],
      },
    ],
    invocations: [
      // the grandchild subagent counts under the Codex delegate invocation as its own model key; bands keep both below the 272K tier
      mega("gpt-6.1-terra", "high", 0, {
        phase: "review",
        usage: {
          input: 3_000_000,
          output: 100_000,
          models: {
            "gpt-6.1-terra#high": {
              input: 1_000_000,
              output: 100_000,
              bands: { le100k: { input: 1_000_000, output: 100_000 } },
            },
            "gpt-6-luna#low": {
              input: 2_000_000,
              output: 0,
              bands: { le100k: { input: 2_000_000, output: 0 } },
            },
          },
        },
      }),
      // OpenCode reports reasoning apart from output, so it adds at the output rate
      mega("gemini-4-hydrogen", "low", 0, {
        platform: "opencode",
        phase: "review",
        usage: {
          input: 0,
          output: 100_000,
          reasoning: 100_000,
        },
      }),
      mega(LMSTUDIO, "low", 1_000_000, {
        platform: "opencode",
        phase: "review",
        usageSource: "session",
        reportedModels: [LMSTUDIO],
      }),
      ...extra,
    ],
  });

test("cost end to end: mixed-platform facts price in all four locations and survive an oversized report", () => {
  const table = {
    asOf: "2026-12-16",
    source: ["https://example.test/pricing"],
    models: {
      "claude-haiku-5-5": {
        rates: { input: 0.1, output: 0.5 },
        tiers: [
          { abovePromptTokens: 100_000, rates: { input: 0.5, output: 2.5 } },
        ],
      },
      "claude-sonnet-5-5": { rates: { input: 2, output: 10 } },
      "gpt-6.1-terra": {
        rates: { input: 1, output: 5 },
        tiers: [
          { abovePromptTokens: 272_000, rates: { input: 2, output: 7.5 } },
        ],
      },
      "gpt-6-luna": {
        rates: { input: 0.1, output: 0.5 },
        tiers: [
          { abovePromptTokens: 272_000, rates: { input: 0.2, output: 0.75 } },
        ],
      },
      "gemini-4-hydrogen": { rates: { input: 1.5, output: 7.5 } },
    },
  };

  const endPricer = defined(
    resolvePricing(table, {
      "lmstudio/*": { rates: { input: 0, output: 0 } },
    })
  );

  const { text } = renderDiagnostics([endToEndRun()], endPricer);
  assert.ok(!text.includes("Omitted at the report size limit"));
  assertEndToEndCosts(text);

  const filler = Array.from({ length: 1500 }, () =>
    mega(LMSTUDIO, "low", 1000, {
      platform: "opencode",
      phase: "review",
      usageSource: "session",
      reportedModels: [LMSTUDIO],
    })
  );

  const large = renderDiagnostics([endToEndRun(filler)], endPricer).text;
  assert.ok(Buffer.byteLength(large) <= CAP);
  assert.match(large, /Omitted at the report size limit\./u);
  assert.ok(!large.includes("smaller rows"));
  assert.deepEqual(
    Object.fromEntries(
      reportTable(large, "### Spend & Turns by Role").map((row) => [
        row["Role"],
        [row["Cost"], row["Tokens (all classes)"]],
      ])
    ),
    {
      Host: ["~$0.06", "200,000"],
      Subagents: ["~$3.00", "1,100,000"],
      "Platform delegates": ["~$3.20", "5,800,000"],
    }
  );
  assertEndToEndCosts(large);
});

test("usage-less launched unit shows no usage instead of unpriced model", () => {
  const lost = bare({
    platform: "codex",
    model: "alpha",
    coverage: ["no usage"],
  });

  const text = costRender([facts({ invocations: [lost] })]);

  assert.equal(
    reportRow(text, "### Phases", { Phase: "code review · review" })[
      "Coverage"
    ],
    "0/1 measured (no usage)"
  );

  // A stage table cut by the byte cap keeps the same cell on its remainder row.
  const cut = renderDiagnostics(
    [
      facts({
        invocations: Array.from({ length: 200 }, (_, index) => ({
          ...lost,
          effort: `e${index}`,
        })),
      }),
    ],
    pricer,
    FOLD_CAP
  ).text;

  const remainder = defined(reportTable(cut, "### Tokens by stage").at(-1));

  assert.match(
    defined(remainder["Coverage"]),
    /^0\/\d{2,} measured \(no usage\)$/u
  );

  for (const [heading, coverage] of [
    ["### Tokens by stage", "0/1 measured (no usage)"],
    ["### Tokens by platform", "delegates 0/1 measured (no usage)"],
  ] as const) {
    const row = reportRow(text, heading, { Platform: "codex" });

    assert.deepEqual(
      [row["Coverage"], row["Cost notes"], row["Cost"]],
      [coverage, "no usage", "—"],
      heading
    );
  }
});

test("apart reasoning counts once in every token total and token share", () => {
  const run = facts({
    invocations: [
      mega("mystery", "low", 100, {
        platform: "opencode",
        usage: {
          input: 100,
          output: 20,
          reasoning: 30,
        },
      }),
      mega("lost", "low", 100, {
        platform: "claude",
        usage: { input: 100, output: 20, reasoning: 30 },
      }),
    ],
  });

  const text = costRender([run]);
  // opencode adds reasoning (150), claude does not (120) -> total 270
  assert.match(text, /^\| Platform delegates \|[^|]+\| — \| 270 \|/mu);
  // token shares: 150/270 = 56%, 120/270 = 44%
  assert.match(text, /mystery \(configured\).*56% \| 56% \|/u);
  assert.match(text, /lost \(configured\).*44% \| 100% \|/u);
  // appendix Reasoning and Total columns: opencode 30/150, claude 30 (in output)/120
  assert.ok(text.includes("| 30 | 150 | ok |"), text);
  assert.ok(text.includes("| 30 (in output) | 120 | ok |"), text);
});

const datedRun = (startedAt?: string) =>
  facts({
    ...(startedAt !== undefined && { startedAt }),
    invocations: [mega("alpha", "low", M)],
  });

test("run start date selects rate period and falls back to base rates when absent", () => {
  const datedPricer = defined(
    resolvePricing(
      {
        asOf: "2026-11-16",
        source: ["https://example.test/pricing"],
        models: {
          alpha: {
            rates: { input: 1, output: 2 },
            periods: [{ from: "2026-12-01", rates: { input: 4, output: 8 } }],
          },
        },
      },
      undefined
    )
  );

  assert.equal(
    summaryCost(costRender([datedRun("2026-11-30")], datedPricer)),
    "~$1.00"
  );
  assert.equal(
    summaryCost(costRender([datedRun("2026-12-01")], datedPricer)),
    "~$4.00"
  );
  assert.equal(summaryCost(costRender([datedRun()], datedPricer)), "~$1.00");
});

const shareNum = (cell: string) =>
  Number(defined(cell.split(" ").at(-1)).replace("%", ""));

/** A priced group per index; group `i` costs `$(count - i)`, written in whole dollars by the 100k-token step of the 10-per-million input rate. */
const rankedGroups = (count: number, role: DispatchRole = "writer") =>
  Array.from({ length: count }, (_, i) =>
    mega("alpha", `e${String(i).padStart(2, "0")}`, (count - i) * 100_000, {
      dispatchRole: i % 2 === 0 ? role : "explorer",
    })
  );

const dollars = (cell: string) =>
  Number(/\$(?<amount>[\d.]+)/u.exec(cell)?.groups?.["amount"]);

test("Cost drivers lists every group with priced shares totalling 100%, unpriced groups last, and a cache-hit ratio", () => {
  const pricedRun = facts({
    invocations: [
      mega("alpha", "high", 500_000, {
        usage: { input: 500_000, cacheRead: 500_000, output: 0 },
      }),
      ...[400, 300, 200, 100, 90, 80, 70].map((k) =>
        mega("beta", `e${k}`, k * 1000)
      ),
    ],
  });

  const priced = renderDiagnostics([pricedRun], pricer);
  const pricedRows = driverRows(priced.text);
  assert.ok(!priced.model.truncated);
  assert.equal(pricedRows.length, 8);
  assert.deepEqual(
    priced.model.costDrivers.slice(0, 2).map((d) => d.cacheHit),
    [{ state: "exact", value: 0.5, partial: false }, { state: "unavailable" }]
  );
  assert.ok(pricedRows.every((r) => !/ more/u.test(defined(r["Agent"]))));
  assert.equal(
    pricedRows.reduce((n, r) => n + shareNum(defined(r["Share"])), 0),
    100
  );
  assert.equal(defined(pricedRows.at(-1))["Cumulative"], "100%");

  // 2 priced and 5 unpriced groups all print: the unpriced follow, ranked by tokens, with no share
  const mixedRun = facts({
    invocations: [
      mega("alpha", "high", M),
      mega("beta", "low", M),
      ...[500, 400, 300, 200, 100].map((k, i) =>
        mega("mystery", "low", k, { platform: `p${i}` })
      ),
    ],
  });

  const mixedRows = driverRows(costRender([mixedRun]));
  assert.equal(mixedRows.length, 7);
  assert.deepEqual(
    mixedRows.slice(2).map((r) => [r["Share"], r["Cumulative"]]),
    Array.from({ length: 5 }, () => ["—", "—"])
  );
  assert.deepEqual(
    mixedRows.slice(2).map((r) => r["Platform"]),
    ["p0", "p1", "p2", "p3", "p4"]
  );

  // Zero priced total with billed tokens -> distinguishes no priced unit vs $0 priced cost
  const unpricedRows = driverRows(
    costRender([
      facts({
        invocations: [
          mega("mystery", "low", 300, { platform: "claude" }),
          mega("mystery", "high", 100, { platform: "codex" }),
        ],
      }),
    ])
  );

  assert.deepEqual(
    unpricedRows.map((r) => defined(r["Share"]).split(" ").at(-1)),
    ["75%", "25%"]
  );

  assert.deepEqual(
    unpricedRows.map((r) => r["Cumulative"]),
    ["75%", "100%"]
  );

  const zeroPricedRows = driverRows(
    costRender([
      facts({
        invocations: [
          mega("zero", "low", 100, { platform: "claude" }),
          mega("mystery", "low", 500, { platform: "codex" }),
        ],
      }),
    ])
  );

  assert.deepEqual(
    zeroPricedRows.map((r) => [r["Model and effort"], r["Cost"], r["Share"]]),
    [
      ["zero (configured) low", "~$0", "n/a"],
      ["mystery (configured) low", "—", "—"],
    ]
  );

  // Only usage-less launched units -> No priced cost or tokens, zero cache-hit denominator -> —
  const bareText = costRender([
    facts({ invocations: [bare({ platform: "codex" })] }),
  ]);

  assert.match(bareText, /^### Cost drivers\n+No priced cost or tokens\./mu);

  const outputOnly = renderDiagnostics(
    [
      facts({
        invocations: [
          mega("alpha", "low", 0, { usage: { input: 0, output: 100 } }),
        ],
      }),
    ],
    pricer
  ).model;

  assert.ok(!outputOnly.truncated);
  assert.deepEqual(outputOnly.costDrivers[0]?.cacheHit, {
    state: "unavailable",
  });
});

test("Cost drivers of 30 groups print rows to 80% cumulative share within 5 to 12, then one remainder that names each tier", () => {
  const total = (30 * 31) / 2;

  const text = costRender([facts({ invocations: rankedGroups(30) })]);
  const rows = driverRows(text);
  const remainder = defined(rows.pop());

  // Group costs descend from $30, so 80% would need 17 rows and the 12-row bound holds.
  assert.equal(rows.length, 12);
  assert.equal(remainder["Agent"], "18 more");

  assert.equal(
    rows.reduce((n, r) => n + dollars(defined(r["Cost"])), 0) +
      dollars(defined(remainder["Cost"])),
    total
  );

  // Even-indexed groups are writers (coding), odd ones explorers (utility); the remainder holds groups 12 to 29: writers $18 down to $2, explorers $17 down to $1.
  assert.equal(
    remainder["Source and rate notes"],
    "utility ~$81.00, coding ~$90.00"
  );
  assert.deepEqual(rows.map((r) => r["Tier"]).slice(0, 2), [
    "coding",
    "utility",
  ]);

  // One group holds over 90% of the cost, so its row crosses 80% and the 5-row floor holds.
  const heavy = rankedGroups(30);
  heavy[0] = mega("alpha", "e00", 500 * M, { dispatchRole: "writer" });

  const heavyRows = driverRows(costRender([facts({ invocations: heavy })]));
  assert.equal(heavyRows.length, 6);
  assert.equal(defined(heavyRows.at(-1))["Agent"], "25 more");
  assert.ok(shareNum(defined(defined(heavyRows[0])["Cumulative"])) >= 80);
});

test("Cost drivers cut an 11-group run at the head that holds 80%, and rank an all-unpriced run by tokens", () => {
  const head = [
    mega("alpha", "e00", 10 * M),
    ...Array.from({ length: 10 }, (_, k) => mega("alpha", `f${k}`, 10)),
  ];

  const rows = driverRows(costRender([facts({ invocations: head })]));
  assert.equal(rows.length, 6);
  assert.equal(defined(rows.at(-1))["Agent"], "6 more");

  // No priced group: groups rank by tokens, the cumulative share is a token share, and the remainder counts its unpriced groups.
  const unpriced = driverRows(
    costRender([
      facts({
        invocations: Array.from({ length: 30 }, (_, i) =>
          mega("mystery", `e${String(i).padStart(2, "0")}`, (30 - i) * 10)
        ),
      }),
    ])
  );

  assert.equal(unpriced.length, 13);
  assert.equal(defined(unpriced.at(-1))["Agent"], "18 more (18 unpriced)");
  assert.deepEqual(
    unpriced.slice(0, 3).map((r) => r["Cumulative"]),
    ["6%", "12%", "18%"]
  );
});

// SECTION: Cost drivers by agent

type HostRow = NonNullable<RunFacts["hostUsages"]>[number]["rows"][number];

const agentHost = (
  agent: string,
  overrides: Partial<HostRow> = {}
): HostRow => ({
  stage: "plan" as const,
  role: "subagent" as const,
  model: "alpha",
  effort: null,
  input: M,
  output: 0,
  dispatchRole: "writer" as const,
  agent,
  ...overrides,
});

const agentRun = (...rows: HostRow[]) =>
  facts({ invocations: [], hostUsages: [{ platform: "claude", rows }] });

const stageRowCount = (text: string) =>
  reportTable(text, "### Tokens by stage").length;

test("Cost drivers keep same-ordinal agents of two runs in separate rows", () => {
  const { text, model } = renderDiagnostics(
    [agentRun(agentHost("subagent-1")), agentRun(agentHost("subagent-1"))],
    pricer
  );

  assert.ok(!model.truncated);
  assert.deepEqual(
    model.costDrivers.map((d) => d.agent),
    ["run 1 subagent-1", "run 2 subagent-1"]
  );
  assert.deepEqual(
    driverRows(text).map((r) => r["Agent"]),
    ["run 1 subagent-1", "run 2 subagent-1"]
  );
});

test("agents without a label share one spend row, whose turns are a lower bound when some turns are unmeasured", () => {
  const { agent: _agent, ...unlabelled } = agentHost("");

  const text = costRender([
    agentRun(
      { ...unlabelled, turns: 2 },
      { ...unlabelled, stage: "implementation" },
      { ...unlabelled, dispatchRole: "explorer", turns: 3 }
    ),
  ]);

  assert.deepEqual(
    reportTable(text, "## Most expensive agents").map((r) => [
      r["Agent"],
      r["Turns"],
    ]),
    [["Other agents", "≥5 (1 unmeasured)"]]
  );
});

test("a host agent keeps the label of its host read in the cost and response tables", () => {
  const text = costRender([
    facts({
      invocations: [],
      hostUsages: [
        {
          platform: "claude",
          rows: [agentHost("subagent-2")],
          responses: [
            {
              stage: "plan",
              role: "subagent",
              agent: "subagent-2",
              basis: "claude-assistant-message",
              coverage: "complete",
              observed: 1,
            },
          ],
        },
      ],
    }),
  ]);

  assert.equal(driverRows(text)[0]?.["Agent"], "subagent-2");
  assert.equal(
    reportTable(text, "### Turns & context efficiency by agent")[0]?.["Agent"],
    "subagent-2"
  );
});

test("Cost drivers keep an advisor call in its agent's row, while Tokens by stage splits by advisor", () => {
  const plain = costRender([agentRun(agentHost("host-1", { role: "host" }))]);

  const withAdvisor = renderDiagnostics(
    [
      agentRun(
        agentHost("host-1", { role: "host" }),
        agentHost("host-1", {
          role: "host",
          advisor: true,
        })
      ),
    ],
    pricer
  );

  assert.ok(!withAdvisor.model.truncated);
  assert.equal(stageRowCount(plain), 1);
  assert.equal(stageRowCount(withAdvisor.text), 2);
  assert.deepEqual(
    driverRows(withAdvisor.text).map((r) => [
      r["Agent"],
      r["Dispatch role"],
      r["Tier"],
      r["Model and effort"],
    ]),
    [["host-1", "host", "host", "alpha — 50%, alpha (advisor) — 50%"]]
  );
  assert.deepEqual(
    withAdvisor.model.costDrivers[0]?.groups.map((g) => g.advisor),
    [false, true]
  );

  // Two agents of one stage, model and role: two driver rows, one Tokens by stage row.
  const agents = costRender([
    agentRun(agentHost("subagent-1"), agentHost("subagent-2")),
  ]);

  assert.equal(stageRowCount(agents), 1);
  assert.deepEqual(
    driverRows(agents).map((r) => r["Agent"]),
    ["subagent-1", "subagent-2"]
  );
});

test("Cost drivers print one delegate row per model for the actors of a Copilot invocation", () => {
  const evidence = {
    tokens: "complete",
    lineage: "complete",
    actor: "complete",
    billing: { coverage: "complete", totalNanoAiu: 5 },
  } as const;

  const actor = (
    role: "delegate" | "subagent",
    model: string,
    agent: string
  ) => ({
    role,
    agent,
    model,
    effort: null,
    depth: role === "delegate" ? 1 : 2,
    evidence,
    input: M,
    output: 0,
  });

  const { text } = renderDiagnostics(
    [
      facts({
        invocations: [
          invocation({
            platform: "copilot",
            model: "alpha",
            dispatchRole: "reviewer",
            usage: {
              input: 2 * M,
              output: 0,
              evidence,
              actors: [
                actor("delegate", "alpha", "actor-1"),
                actor("subagent", "beta", "actor-2"),
              ],
            },
            responses: [
              {
                stage: "code review",
                role: "delegate",
                agent: `delegate-${"a".repeat(16)}`,
                basis: "copilot-usage-record",
                coverage: "complete",
                observed: 2,
              },
            ],
          }),
        ],
      }),
    ],
    pricer
  );

  assert.deepEqual(
    driverRows(text).map((r) => [r["Agent"], r["Model and effort"]]),
    [
      ["delegate ×1", "alpha —"],
      ["delegate ×1", "beta —"],
    ]
  );
});

const reviewer = (hash: string) =>
  mega("alpha", "low", M, {
    dispatchRole: "reviewer",
    responses: [
      {
        stage: "code review",
        role: "delegate",
        agent: `delegate-${hash.repeat(16)}`,
        basis: "codex-token-count",
        coverage: "complete",
        observed: 2,
      },
    ],
  });

test("Cost drivers print two reviewer launches on one model and effort as one row", () => {
  const rows = driverRows(
    costRender([facts({ invocations: [reviewer("a"), reviewer("b")] })])
  );

  assert.deepEqual(
    rows.map((r) => [r["Agent"], r["Dispatch role"]]),
    [["delegate ×2", "reviewer"]]
  );
});

test("Role cost and usage coverage reconcile", () => {
  const run = facts({
    hosts: ["claude", "codex"],
    hostUsages: [
      {
        platform: "claude",
        rows: [
          {
            stage: "code review",
            role: "host",
            model: "zero",
            effort: null,
            input: 0,
            output: 0,
          },
        ],
      },
    ],
    invocations: [
      mega("alpha", "low", M, {
        usageSource: "session",
        reportedModels: ["beta"],
      }),
      mega("alpha", "low", 5, {
        usageSource: "stdout",
        coverage: ["transcript unavailable"],
        reportedModels: ["beta", "invalid model"],
      }),
      bare({ coverage: ["no usage"] }),
    ],
  });

  const text = costRender([run]);
  assert.match(
    text,
    /^\| Host \| ░░░░░░░░░░ 0% \| ~\$0 \| 0 \| .*1 usage groups/mu
  );
  assert.match(
    text,
    /^\| Subagents \| — \| — \| — \| .*no recorded launches/mu
  );
  assert.match(
    text,
    /^\| Platform delegates \| ██████████ 100% \| ~\$2\.00 \| 1,000,005 \| .*1 session.*1 stdout fallback.*1 unmeasured/mu
  );
  assert.match(text, /cost-midpoint share/u);
  assert.match(text, /1 observed unit unpriced/u);
});

// SECTION: Phases scope and the Tier table

test("phases: a Copilot launch with delegate and subagent actors shows delegate tokens and cost only", () => {
  const evidence = {
    tokens: "complete",
    lineage: "complete",
    actor: "complete",
    billing: { coverage: "complete", totalNanoAiu: 5 },
  } as const;

  const scenario = facts({
    phases: [
      { key: "review", name: "code review", outcome: "complete" },
      { key: "impl", name: "implementation", outcome: "complete" },
    ],
    invocations: [
      invocation({
        platform: "copilot",
        phase: "review",
        model: "alpha",
        effort: "high",
        usage: {
          input: 2_000_000,
          output: 0,
          evidence,
          actors: [
            {
              role: "delegate",
              agent: "actor-1",
              model: "alpha",
              effort: "high",
              depth: 1,
              evidence,
              input: 1_000_000,
              output: 0,
            },
            {
              role: "subagent",
              agent: "actor-2",
              parent: "actor-1",
              model: "beta",
              effort: null,
              depth: 2,
              evidence,
              input: 1_000_000,
              output: 0,
            },
          ],
        },
      }),
      mega("beta", "low", 500_000, { phase: "impl" }),
    ],
  });

  const { text, model } = renderDiagnostics([scenario], pricer);

  assert.equal(model.truncated, false);

  const { phases } = model;

  for (const [name, input, usd, cost] of [
    ["code review", 1_000_000, 10, "~$10.00"],
    ["all phases", 1_500_000, 11, "~$11.00"],
  ] as const) {
    const json = defined(phases.find((r) => r.phase.startsWith(name)));

    assert.deepEqual(json.input, { state: "exact", value: input }, name);
    assert.equal(phaseCost(text, name), cost, name);
    assert.deepEqual(json.cost, { low: usd, high: usd }, name);
  }
});

const sumCounts = (counts: readonly CountValue[]) => ({
  value: counts.reduce((n, c) => n + ("value" in c ? c.value : 0), 0),
  // An unavailable row is an unmeasured one: the sum is a lower bound either way.
  bounded: counts.some((c) => c.state !== "exact"),
});

const sumCosts = (costs: readonly CostValue[]) => ({
  low: costs.reduce((n, c) => n + ("low" in c ? c.low : 0), 0),
  high: costs.reduce((n, c) => n + ("high" in c ? c.high : 0), 0),
});

const delegateChild = `delegate-child-${"c".repeat(16)}`;

const tierRun = (overrides: Partial<RunFacts> = {}) =>
  facts({
    phases: [
      { key: "plan", name: "plan", outcome: "complete" },
      { key: "review", name: "code review", outcome: "complete" },
    ],
    hostUsages: [
      {
        platform: "claude",
        rows: [
          {
            ...host("plan", "host", "alpha", M),
            turns: 4,
            toolCalls: 6,
            toolTurns: 3,
          },
          {
            ...host("plan", "subagent", "beta", M),
            turns: 2,
            dispatchRole: "explorer" as const,
          },
        ],
      },
    ],
    invocations: [
      mega("beta", "low", M, {
        phase: "review",
        dispatchRole: "reviewer",
        usageSource: "session",
        reportedModels: ["beta"],
        usage: { input: M, output: 0, turns: 3, toolCalls: 4, toolTurns: 2 },
        responses: [
          {
            stage: "code review",
            role: "delegate",
            agent: `delegate-${"a".repeat(16)}`,
            basis: "codex-token-count",
            coverage: "complete",
            observed: 3,
            dispatchRole: "reviewer",
          },
          {
            stage: "code review",
            role: "subagent",
            agent: delegateChild,
            basis: "codex-token-count",
            coverage: "complete",
            observed: 2,
            toolCalls: 3,
            toolTurns: 1,
          },
        ],
      }),
      bare({ phase: "review", dispatchRole: "writer" }),
    ],
    ...overrides,
  });

const assertTiersReconcile = (runs: RunFacts[]) => {
  const { model } = renderDiagnostics(runs, pricer);

  assert.ok(!model.truncated, "the report must not be cut");
  assert.ok(model.tiers.length > 0, "the run holds more than host rows");
  assert.deepEqual(
    sumCosts(model.tiers.map((row) => row.cost)),
    sumCosts(model.roles.map((row) => row.cost))
  );

  // A tier of only unmeasured units reads unavailable where its Role row reads exact, so tokens reconcile by value and the turn columns also by bound.
  assert.equal(
    sumCounts(model.tiers.map((row) => row.tokens)).value,
    sumCounts(model.roles.map((row) => row.tokens)).value
  );

  for (const column of ["llmTurns", "toolCalls", "toolTurns"] as const) {
    assert.deepEqual(
      sumCounts(model.tiers.map((row) => row[column])),
      sumCounts(model.roles.map((row) => row[column])),
      column
    );
  }
};

test("tier table: every column sums to the Role table over delegate subagents and a unmeasured host gap", () => {
  assertTiersReconcile([tierRun()]);

  // A second run without a host read leaves a host and a subagent gap; the gap rows join the host and unknown tiers.
  assertTiersReconcile([tierRun(), tierRun({ hostUsages: [] })]);
});

test("tier table: each Dispatch role reaches its documented tier, and an unmatched or missing role stays unknown", () => {
  // Distinct input counts per role, so a row routed to a wrong tier moves that tier's token total.
  const cases: [DispatchRole | undefined, number][] = [
    ["explorer", 1],
    ["utility", 20],
    ["writer", 300],
    ["reviewer", 4000],
    ["voice", 6000],
    ["child-orchestrator", 50_000],
    ["unknown", 600_000],
    [undefined, 7_000_000],
  ];

  const subagentRun = facts({
    hostUsages: [
      {
        platform: "claude",
        rows: cases.map(([dispatchRole, input], index) => {
          const row = host("plan", "subagent", `model-${index}`, input);

          return dispatchRole === undefined ? row : { ...row, dispatchRole };
        }),
      },
    ],
    invocations: [],
  });

  const { model } = renderDiagnostics([subagentRun], pricer);

  assert.equal(model.truncated, false);
  // The run has no host read, so its host gap row reads unavailable and holds no measured tokens.
  assert.deepEqual(
    Object.fromEntries(
      model.tiers.flatMap((row) =>
        "value" in row.tokens ? [[row.tier, row.tokens.value]] : []
      )
    ),
    {
      utility: 21,
      coding: 300,
      reasoning: 10_000,
      orchestrator: 50_000,
      unknown: 7_600_000,
    }
  );
});

test("tier table: the table prints beside the Role table and is left out when only host rows exist", () => {
  const withDelegates = costRender([tierRun()]);

  assert.match(withDelegates, /^### Spend & Turns by Tier$/mu);
  assert.ok(
    withDelegates.indexOf("### Spend & Turns by Role") <
      withDelegates.indexOf("### Spend & Turns by Tier") &&
      withDelegates.indexOf("### Spend & Turns by Tier") <
        withDelegates.indexOf("### Spend & Turns by Stage"),
    "the Tier table sits between the Role and Stage tables"
  );
  assert.doesNotMatch(
    costRender([
      tierRun({
        invocations: [],
        hostUsages: [
          {
            platform: "claude",
            rows: [host("plan", "host", "alpha", M)],
          },
        ],
      }),
    ]),
    /### Spend & Turns by Tier/u
  );
});

const HOST_TALLY = {
  count: 2,
  longestWaitMs: 1_366_000,
  bands: { le200k: { input: 0, output: 0, cacheWrite: M, cacheWrite5m: M } },
};

test("Cost drivers hold one row per agent across stages with its share of each stage", () => {
  const { model, text } = renderDiagnostics(
    [
      agentRun(
        agentHost("subagent-1", { input: 3 * M }),
        agentHost("subagent-1", { stage: "code review", input: M })
      ),
    ],
    pricer
  );

  assert.ok(!model.truncated);

  const [row] = driverRows(text);
  assert.equal(defined(row)["Stages"], "plan 75%, code review 25%");
  assert.equal(defined(row)["Uncached input"], "~$40.00");
  assert.equal(defined(row)["Output"], "~$0");
  assert.equal(driverRows(text).length, 1);

  const [driver] = model.costDrivers;
  assert.deepEqual(driver?.parts.input, { low: 40, high: 40 });
  assert.deepEqual(
    driver?.groups.map((g) => [g.stage, g.share]),
    [
      ["plan", { state: "exact", value: 75 }],
      ["code review", { state: "exact", value: 25 }],
    ]
  );

  const [unpriced] = driverRows(
    costRender([agentRun(agentHost("subagent-1", { model: "mystery" }))])
  );

  assert.deepEqual(
    ["Cost", "Uncached input", "Cache write", "Output"].map(
      (column) => defined(unpriced)[column]
    ),
    ["—", "—", "—", "—"]
  );
});

// $12.50 written minus $1 read per million rebuilt tokens.
const cachedPricer = defined(
  resolvePricing(
    {
      ...PRICES,
      models: {
        cached: {
          rates: {
            input: 10,
            output: 20,
            cacheRead: 1,
            cacheWrite5m: 12.5,
            cacheWrite1h: 20,
          },
        },
        alpha: PRICES.models.alpha,
      },
    },
    undefined
  )
);

const rebuildCellOf = (text: string, agent: string) =>
  defined(driverRows(text).find((r) => r["Agent"] === agent))["Cache rebuilds"];

test("cache rebuilds print their cost, count and longest wait, and an agent that is not measurable prints a dash", () => {
  const rebuilding = agentHost("subagent-1", {
    model: "cached",
    input: 0,
    cacheWrite: M,
    cacheWrite5m: M,
    rebuilds: HOST_TALLY,
  });

  const quiet = agentHost("subagent-2", {
    rebuilds: { count: 0, longestWaitMs: 0, bands: {} },
  });

  // A measured host row without usage, so that the run has no host gap.
  const quietHost = agentHost("host-1", {
    role: "host",
    input: 0,
    rebuilds: { count: 0, longestWaitMs: 0, bands: {} },
  });

  const measured = renderDiagnostics(
    [agentRun(quietHost, rebuilding, quiet)],
    cachedPricer
  );

  assert.ok(!measured.model.truncated);

  assert.equal(
    rebuildCellOf(measured.text, "subagent-1"),
    `~$11.50 · 2 · ${formatDuration(1_366_000)}`
  );
  assert.equal(rebuildCellOf(measured.text, "subagent-2"), "0");
  assert.match(
    measured.text,
    /^- Cache rebuilds \(host and subagents\): ~\$11\.50 \(51% of cost\) · 2 rebuilds · longest wait 22m 46s$/mu
  );

  const mixed = costRender(
    [agentRun(quietHost, rebuilding, agentHost("subagent-2"))],
    cachedPricer
  );

  assert.equal(rebuildCellOf(mixed, "subagent-2"), "—");
  assert.match(mixed, /^- Cache rebuilds [^\n]* \(partial\)$/mu);

  assert.match(
    costRender([agentRun(quietHost, quiet)]),
    /^- Cache rebuilds \(host and subagents\): none$/mu
  );
  assert.match(
    costRender([agentRun(agentHost("subagent-1"))]),
    /^- Cache rebuilds \(host and subagents\): —$/mu
  );
});

test("a lite review row shows in every table that groups by stage", () => {
  const run = agentRun(
    agentHost("subagent-1", { input: 3 * M }),
    agentHost("subagent-1", { stage: "lite review", input: M })
  );

  defined(run.hostUsages?.[0]).responses = [
    {
      stage: "lite review",
      agent: "subagent-1",
      role: "subagent",
      basis: "claude-assistant-message",
      coverage: "complete",
      observed: 1,
      uncachedInput: 1,
    },
  ];

  const text = costRender([run]);

  for (const heading of [
    "### Spend & Turns by Stage",
    "### Tokens by stage",
    "### Context efficiency by stage and role",
  ]) {
    assert.ok(
      reportTable(text, heading).some((row) => row["Stage"] === "lite review"),
      heading
    );
  }

  assert.equal(
    defined(driverRows(text)[0])["Stages"],
    "plan 75%, lite review 25%"
  );
});

/** One landed, one dropped and one open follow-up, with host, subagent and delegate spend. */
const followUpRun = () =>
  facts({
    followUps: [
      { startMs: 1000, state: "landed", landedMs: 61_000 },
      { startMs: 100_000, state: "dropped" },
      { startMs: 200_000, state: "open" },
    ],
    phases: [
      { key: "p1", name: "code review" },
      { key: "dropped-follow-ups", name: "dropped follow-ups" },
    ],
    hostUsages: [
      {
        platform: "claude",
        userTurns: 6,
        userTurnsByFollowUp: [2, 1, 0],
        rows: [
          { ...host(undefined, "host", "alpha", M), turns: 9 },
          {
            ...host(undefined, "host", "alpha", M / 10),
            stage: "implementation",
            followUp: 1,
            turns: 2,
          },
          {
            ...host(undefined, "subagent", "beta", M),
            stage: "lite review",
            followUp: 1,
            turns: 1,
          },
          {
            ...host(undefined, "host", "mystery", 500),
            stage: "walkthrough",
            followUp: 3,
            turns: 1,
          },
        ],
      },
    ],
    invocations: [
      mega("beta", "low", M, { phase: "p1", startMs: 2000 }),
      mega("beta", "low", M, {
        phase: "dropped-follow-ups",
        startMs: 100_000,
      }),
    ],
  });

test("each follow-up shows one row whose cost and tokens are the sum of its stages", () => {
  const { text, model } = renderDiagnostics([followUpRun()], pricer);

  assert.deepEqual(
    reportTable(text, "### Follow-ups").map((row) => [
      row["Follow-up"],
      row["State"],
      row["Cost"],
      row["Share"]?.split(" ").at(-1),
      row["Tokens (all classes)"],
      row["User turns"],
      row["Request to commit"],
      row["Cost by stage"],
    ]),
    [
      [
        "1",
        "landed",
        "~$5.00",
        "29%",
        "2,100,000",
        "2",
        "1m 0s",
        "lite review ~$2.00 · code review ~$2.00 · implementation ~$1.00",
      ],
      [
        "2",
        "dropped",
        "~$2.00",
        "12%",
        "1,000,000",
        "1",
        "n/a",
        "unattributed ~$2.00",
      ],
      ["3", "open", "—", "—", "500", "0", "n/a", "walkthrough 500 tokens"],
    ]
  );

  assert.ok(!model.truncated);
  assert.deepEqual(
    model.followUps.map(({ llmTurns }) => llmTurns),
    [
      { state: "lowerBound", value: 3, unmeasured: 1 },
      { state: "unavailable" },
      { state: "exact", value: 1 },
    ]
  );

  for (const { cost, tokens, stages } of model.followUps) {
    assert.deepEqual(sumCosts(stages.map((s) => s.cost)), sumCosts([cost]));
    assert.deepEqual(
      sumCounts(stages.map((s) => s.tokens)),
      sumCounts([tokens])
    );
  }
});

test("follow-up rows name their run, stop at the cap and show nothing without one", () => {
  const two = renderDiagnostics([followUpRun(), followUpRun()], pricer);

  assert.deepEqual(
    reportTable(two.text, "### Follow-ups").map(
      (row) => `${row["Run"]}.${row["Follow-up"]}`
    ),
    ["1.1", "1.2", "1.3", "2.1", "2.2", "2.3"]
  );

  const many = renderDiagnostics([
    facts({
      followUps: Array.from({ length: 22 }, (_, index) => ({
        startMs: index,
        state: "open" as const,
      })),
    }),
  ]);

  assert.ok(!many.model.truncated);
  assert.equal(many.model.followUps.length, 20);
  assert.equal(many.model.omitted.followUpRows, 2);
  assert.match(many.text, /^\+2 omitted at the list cap$/mu);

  const none = renderDiagnostics([agentRun(agentHost("subagent-1"))], pricer);

  assert.ok(!none.model.truncated);
  assert.deepEqual(none.model.followUps, []);
  assert.doesNotMatch(none.text, /^### Follow-ups$/mu);
});

// SECTION: reviewer rows

const nativeRun = (slot: string, extra: Partial<InvocationFacts>) =>
  bare({
    surface: "native",
    launched: false,
    nativeState: "completed",
    platform: "claude",
    model: "alpha",
    effort: "high",
    subject: "0123456789abcdef",
    reviewRound: 1,
    slot,
    ...extra,
  });

const subagentRow = (agent: string) => ({
  stage: "code review" as const,
  role: "subagent" as const,
  model: "alpha",
  effort: "high",
  agent,
  input: M,
  output: 0,
  turns: 3,
  toolCalls: 0,
  toolTurns: 0,
});

const reviewerFacts = (
  invocations: InvocationFacts[],
  efforts: readonly string[] = ["high"]
) =>
  facts({
    invocations,
    hostUsages: [
      {
        platform: "claude",
        rows: [subagentRow("subagent-1"), subagentRow("subagent-2")],
      },
    ],
    reviewYield: {
      rows: efforts.map((effort) => ({
        kind: "native" as const,
        platform: "claude",
        model: "alpha",
        effort,
        rounds: 1,
        raised: { MUST: 0, SHOULD: 0, CONSIDER: 0 },
      })),
      issues: [
        {
          key: "review-0123456789abcdef/1/g1/R1-F001",
          canonical: "review-0123456789abcdef/1/g1/R1-F001",
          severity: "MUST",
          ruling: "accepted",
          rows: [0],
        },
      ],
    },
  });

const reviewerCells = (run: RunFacts) =>
  reportTable(costRender([run]), "### Responder yield").map((row) => [
    row["Turns"],
    row["Runtime"],
    row["Cost"],
    row["Cost / accepted"],
    row["Notes"],
  ]);

const matched = { hostAgent: "subagent-1", startMs: 1000, endMs: 3000 };

test("a native reviewer row reads the units of its subagent once, and the Total row sums cost and time", () => {
  const run = reviewerFacts([
    nativeRun("native[0]", matched),
    nativeRun("native[1]", matched),
  ]);

  assert.deepEqual(reviewerCells(run), [
    ["3", "2s", "~$10.00", "~$10.00", "none"],
    ["—", "2s", "~$10.00", "—", "none"],
  ]);

  // The row only reads the units, so the run total is the same without the join.
  const unjoined = reviewerFacts([nativeRun("native[0]", {})]);

  assert.equal(
    summaryCost(costRender([run])),
    summaryCost(costRender([unjoined]))
  );
});

test("a reviewer slot run without a subagent leaves its row a lower bound, or unavailable without any", () => {
  const partly = reviewerFacts([
    nativeRun("native[0]", matched),
    nativeRun("native[1]", { hostAgentGap: "several matches" }),
  ]);

  const [row] = reviewerCells(partly);

  assert.deepEqual(row, [
    "≥3 (1 unmeasured)",
    "≥2s",
    "~$10.00 partial",
    "~$10.00 partial",
    "subagent unavailable: several matches",
  ]);

  for (const gap of ["no match", "several matches", "no label"] as const) {
    assert.deepEqual(
      reviewerCells(
        reviewerFacts([nativeRun("native[0]", { hostAgentGap: gap })])
      )[0],
      ["—", "—", "—", "—", `subagent unavailable: ${gap}`]
    );
  }
});

test("two reviewer rows that name one subagent both stay unavailable", () => {
  const run = reviewerFacts(
    [
      nativeRun("native[0]", matched),
      nativeRun("native[1]", { ...matched, effort: "low" }),
    ],
    ["high", "low"]
  );

  assert.deepEqual(reviewerCells(run).slice(0, 2), [
    ["—", "—", "—", "—", "subagent unavailable: shared subagent"],
    ["—", "—", "—", "0 accepted", "subagent unavailable: shared subagent"],
  ]);
});

// SECTION: quota refusals

const refused = (extra: Partial<InvocationFacts> = {}) =>
  bare({
    platform: "opencode",
    model: "beta",
    outcome: "quota",
    coverage: ["no usage"],
    ...extra,
  });

/** Host and subagent usage is complete, so only a launch can leave a total partial. */
const measuredRun = (...second: InvocationFacts[]) =>
  facts({
    invocations: [
      { ...mega("alpha", "high", M), usageSource: "session" },
      ...second,
    ],
    hostUsages: [
      {
        platform: "claude",
        rows: [
          { ...subagentRow("subagent-1"), role: "host" as const },
          subagentRow("subagent-2"),
        ],
      },
    ],
  });

const quotaRender = (...second: InvocationFacts[]) =>
  costRender([measuredRun(...second)]);

const partialTotal = /^- (?:Cost: .*\(partial\)|Coverage warning)/mu;

const responseRowsOf = (text: string) =>
  reportTable(text, "### Turns & context efficiency by agent");

test("a quota refusal without a response costs zero, is counted and marks no total partial", () => {
  const without = quotaRender();

  const text = quotaRender(
    refused({
      responses: [
        {
          stage: "code review",
          role: "delegate",
          basis: "unavailable",
          coverage: "unknown",
        },
        {
          stage: "code review",
          role: "subagent",
          basis: defined(HOST_RESPONSE_BASES[0]),
          coverage: "unknown",
        },
      ],
    })
  );

  for (const heading of [
    "### Spend & Turns by Role",
    "### Spend & Turns by Stage",
    "### Tokens by platform",
    "### Turns & context efficiency by agent",
  ]) {
    assert.deepEqual(reportTable(text, heading), reportTable(without, heading));
  }

  assert.match(
    text,
    /^- Quota refusals before any response: 1 \(counted as \$0\)$/mu
  );
  assert.doesNotMatch(text, partialTotal);
  assert.equal(summaryCost(text), summaryCost(without));
  assert.match(text, /^- Waste \/ recovery: ~\$0 · share 0% · /mu);
});

test("a launch that failed otherwise, or a refused one with a response, still marks the total partial", () => {
  for (const second of [
    refused({ outcome: "timeout" }),
    refused({
      responses: [
        {
          stage: "code review",
          role: "delegate",
          basis: defined(HOST_RESPONSE_BASES[0]),
          coverage: "partial",
          observed: 1,
        },
      ],
    }),
  ]) {
    const text = quotaRender(second);

    assert.match(text, partialTotal);
    assert.doesNotMatch(text, /Quota refusals/u);
  }

  const withResponse = quotaRender(
    refused({
      responses: [
        {
          stage: "code review",
          role: "delegate",
          basis: defined(HOST_RESPONSE_BASES[0]),
          coverage: "partial",
          observed: 1,
        },
      ],
    })
  );

  assert.ok(
    responseRowsOf(withResponse).length > responseRowsOf(quotaRender()).length
  );
});

/** An unmeasured launch of which only the turns of a subagent are known. */
const turnsOnlyLaunch = (overrides: Partial<InvocationFacts> = {}) =>
  bare({
    platform: "codex",
    model: "alpha",
    effort: "high",
    responses: [
      {
        stage: "code review",
        role: "subagent",
        agent: "delegate-child-0000000000000001",
        basis: defined(HOST_RESPONSE_BASES[0]),
        coverage: "complete",
        observed: 3,
      },
    ],
    ...overrides,
  });

test("a stage with only an unmeasured delegate launch and a synthetic zero-token subagent turn row reports unavailable tokens while keeping observed LLM turns", () => {
  const run = facts({ invocations: [turnsOnlyLaunch()] });

  const rendered = renderDiagnostics([run], pricer);
  assert.equal(rendered.model.truncated, false);

  const stageRow = defined(
    rendered.model.stages.find((row) => row.stage === "code review")
  );

  assert.deepEqual(stageRow.tokens, { state: "unavailable" });
  assert.deepEqual(stageRow.llmTurns, {
    state: "lowerBound",
    value: 3,
    unmeasured: 2,
  });

  const tableRow = defined(
    reportTable(rendered.text, "### Spend & Turns by Stage").find(
      (row) => row["Stage"] === "code review"
    )
  );

  assert.equal(tableRow["Tokens (all classes)"], "—");
  assert.equal(tableRow["LLM turns"], "≥3 (2 unmeasured, limited)");
});

test("a follow-up with only an unmeasured delegate launch and a synthetic zero-token subagent turn row reports unavailable tokens while keeping observed LLM turns", () => {
  const run = facts({
    followUps: [{ startMs: 1000, state: "open" }],
    phases: [{ key: "p1", name: "code review" }],
    invocations: [turnsOnlyLaunch({ phase: "p1", startMs: 2000 })],
  });

  const rendered = renderDiagnostics([run], pricer);
  assert.equal(rendered.model.truncated, false);

  const followUpRow = defined(rendered.model.followUps[0]);

  assert.deepEqual(followUpRow.tokens, { state: "unavailable" });
  assert.deepEqual(followUpRow.share, { state: "unavailable" });
  assert.deepEqual(followUpRow.llmTurns, {
    state: "lowerBound",
    value: 3,
    unmeasured: 2,
  });
  assert.deepEqual(followUpRow.stages, [
    {
      stage: "code review",
      cost: { state: "unavailable" },
      tokens: { state: "unavailable" },
    },
  ]);

  const tableRow = defined(
    reportTable(rendered.text, "### Follow-ups").find(
      (row) => row["Follow-up"] === "1"
    )
  );

  assert.equal(tableRow["Tokens (all classes)"], "—");
  assert.equal(tableRow["Share"], "—");
});
