import assert from "node:assert/strict";
import { test } from "node:test";

import { resolvePricing } from "../../../../skills/dispatch/scripts/lib/pricing.ts";
import type { Pricer } from "../../../../skills/dispatch/scripts/lib/pricing.ts";
import { HOST_RESPONSE_BASES } from "../../../../skills/dispatch/scripts/lib/usage/store.ts";
import type { CallEvidence } from "../../../../skills/dispatch/scripts/lib/usage/store.ts";
import type {
  InvocationFacts,
  RunFacts,
} from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-facts.ts";
import { reportData } from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-model.ts";
import { renderDiagnostics } from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-render.ts";
import { evidenceModelMap } from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-usage.ts";
import type { DispatchRole } from "../../../../skills/dispatch/scripts/toolkit/domain/dispatch-role.ts";
import { costValueText } from "../../../../skills/dispatch/scripts/toolkit/domain/report-values.ts";
import type {
  CostValue,
  CountValue,
} from "../../../../skills/dispatch/scripts/toolkit/domain/report-values.ts";
import { defined } from "../../../helpers/guards.ts";
import { readHostUsage } from "../../../helpers/host-usage.ts";
import {
  bare,
  facts,
  invocation,
  reviewRow,
} from "../../../helpers/run-facts.ts";
import { lines, query, usageFs } from "../../../helpers/usage-fs.ts";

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

const reportOf = (runs: RunFacts[], priced: Pricer | null = pricer) =>
  renderDiagnostics(runs, priced ?? undefined).model;

type Model = ReturnType<typeof reportOf>;

const summaryCost = (model: Model) => costValueText(model.summary.cost);

test("capping a billed model map preserves merged evidence on other", () => {
  const usage = {
    input: 1,
    output: 1,
    evidence: {
      tokens: "complete",
      lineage: "complete",
      actor: "complete",
      billing: {
        coverage: "complete",
        totalNanoAiu: 5,
        statuses: ["complete"],
        multipliers: [1],
      },
    },
  };

  const models = evidenceModelMap(
    Object.fromEntries(
      Array.from({ length: 34 }, (_, i) => [`model-${i}`, usage])
    )
  );

  assert.equal(defined(models)["other"]?.evidence?.billing.totalNanoAiu, 10);
});

test("Copilot launches with billing but no rate table supply dollar stakes to heuristics", () => {
  const failed = invocation({
    platform: "copilot",
    outcome: "timeout",
    usage: {
      input: 100,
      output: 1,
      evidence: {
        tokens: "complete",
        lineage: "complete",
        actor: "complete",
        billing: {
          coverage: "complete",
          totalNanoAiu: 1e11,
          statuses: ["complete"],
          multipliers: [1],
        },
      },
    },
  });

  const { findings } = reportData([facts({ invocations: [failed, failed] })]);

  const finding = findings
    .flatMap((f) => f.causes)
    .find((f) => f.source === "H1");

  assert.deepEqual(finding?.stake, { low: 2, high: 2 });
});

const copilotRebuildRun = (model: string, totalNanoAiu: number) => {
  const receipts = [1, 2].map((sequence) => ({
    type: "session.usage_record",
    timestamp: new Date(2000 + sequence).toISOString(),
    data: {
      usage: {
        accounting: {
          sourceSessionId: "host",
          sequence,
          usageId: `usage-${sequence}`,
        },
        model,
        inputTokens: 2_000_000,
        outputTokens: 0,
        cacheReadTokens: 1_000_000,
        cacheWriteTokens: 1_000_000,
        aiCreditsStatus: "complete",
        cost: 1,
        copilotUsage: {
          totalNanoAiu,
          tokenDetails: [
            {
              tokenType: "cache_read",
              tokenCount: 1_000_000,
              costPerBatch: 100_000,
              batchSize: 1,
            },
            {
              tokenType: "cache_write",
              tokenCount: 1_000_000,
              costPerBatch: 300_000,
              batchSize: 1,
            },
          ],
        },
      },
    },
  }));

  const usage = readHostUsage(
    "copilot",
    query,
    usageFs({
      "/home/.copilot/session-state/host/events.jsonl": lines(...receipts),
    })
  );

  return facts({
    invocations: [],
    hostUsages: [usage],
  });
};

test("reportData prices an unlisted Copilot rebuild from agreed receipts unless overridden", () => {
  const run = copilotRebuildRun("unlisted", 4e11);

  const table = defined(
    resolvePricing(PRICES, {
      unlisted: {
        rates: {
          input: 1,
          output: 1,
          cacheRead: 2,
          cacheWrite5m: 7,
          cacheWrite1h: 7,
        },
      },
    })
  );

  const rebuildCost = (pricing?: Pricer) =>
    costValueText(reportData([run], pricing).summaryValues.cacheRebuilds.cost);

  assert.equal(rebuildCost(), "~$2.00");
  assert.equal(rebuildCost(table), "~$5.00");
});

test("reportData falls back to shipped rebuild prices when Copilot detail charges do not reconcile", () => {
  const run = copilotRebuildRun("alpha", 5e11);

  const table = defined(
    resolvePricing(
      {
        ...PRICES,
        models: {
          alpha: {
            rates: {
              input: 1,
              output: 1,
              cacheRead: 1,
              cacheWrite5m: 5,
              cacheWrite1h: 5,
            },
          },
        },
      },
      undefined
    )
  );

  assert.deepEqual(reportData([run], table).summaryValues.cacheRebuilds.cost, {
    low: 4,
    high: 4,
  });
});

test("Copilot receipts price hosts, subagents and CLI delegates without a table", () => {
  const evidence: CallEvidence = {
    tokens: "complete",
    lineage: "complete",
    actor: "complete",
    billing: {
      coverage: "complete",
      totalNanoAiu: 1e11,
      statuses: ["complete"],
      multipliers: [1],
    },
  };

  const usage = { input: 100, output: 1, cacheWrite: 20, evidence };
  const review = "review-aaaaaaaaaaaaaaaa";

  const run = facts({
    hostUsages: [
      {
        platform: "copilot",
        rows: [
          { ...host(undefined, "host", "gpt-6.1-terra", 100), ...usage },
          { ...host(undefined, "subagent", "gpt-6.2-sol", 100), ...usage },
        ],
        responses: [
          {
            stage: "plan",
            role: "host",
            basis: "copilot-usage-record",
            agent: "host-1",
            coverage: "complete",
            observed: 1,
            uncachedInput: 100,
            models: { "gpt-6.1-terra": usage },
          },
        ],
      },
    ],
    invocations: [
      invocation({ platform: "copilot", model: "gpt-6.2-sol", usage }),
    ],
    reviews: [
      reviewRow({
        phase: review,
        round: 1,
        fixInduced: 1,
        accepted: 1,
        rejected: 0,
      }),
    ],
    roundWorkload: [
      {
        review,
        round: 1,
        hostPlatform: "copilot",
        hostModels: {
          "gpt-6.1-terra": usage,
          "missing-bill": { input: 100, output: 1 },
        },
      },
    ],
  });

  const model = reportOf([run], null);
  assert.deepEqual(model.summary.cost, { low: 3, high: 3 });
  assert.equal(model.provenance.rateBasis.originCounts.billing, 3);
  assert.notEqual(model.provenance.rateBasis.effectiveDay.state, "value");
  assert.deepEqual(
    model.agents.responseRows.find(
      (row) => row.basis === "copilot-usage-record"
    )?.cost,
    { low: 1, high: 1 }
  );
  assert.deepEqual(model.recovery.reviewChurn.cost, { low: 1, high: 1 });
  assert.equal(model.recovery.reviewChurn.partial, true);
});

test("a Copilot override missing cache-write rates does not block shipped fallback", () => {
  const table = defined(
    resolvePricing(
      {
        ...PRICES,
        models: {
          alpha: {
            rates: { input: 1, output: 1, cacheRead: 1, cacheWrite5m: 3 },
          },
        },
      },
      { alpha: { rates: { input: 9, output: 9 } } }
    )
  );

  const run = facts({
    invocations: [],
    hostUsages: [
      {
        platform: "copilot",
        rows: [
          {
            ...host(undefined, "host", "alpha", 1_000_000),
            cacheWrite: 1_000_000,
            cacheWrite5m: 1_000_000,
            rebuilds: {
              count: 1,
              longestWaitMs: 0,
              bands: {
                le272k: {
                  input: 0,
                  output: 0,
                  cacheWrite: 1_000_000,
                  cacheWrite5m: 1_000_000,
                },
              },
            },
          },
        ],
      },
    ],
  });

  const model = reportOf([run], table);
  assert.deepEqual(model.summary.cost, { low: 4, high: 4 });
  assert.deepEqual(model.summary.cacheRebuilds.cost, { low: 2, high: 2 });
  assert.equal(model.provenance.rateBasis.originCounts.shipped, 1);
});

const phaseCost = (model: Model, phase: string) =>
  costValueText(
    defined(
      model.phases.find(
        (row) => row.phase === phase || row.phase.startsWith(`${phase} · `)
      )
    ).cost
  );

const exact = (value: number) => ({ state: "exact" as const, value });

const lowerBound = (value: number, unmeasured: number) => ({
  state: "lowerBound" as const,
  value,
  unmeasured,
});

const unavailable = { state: "unavailable" as const };

const usdOf = (dollars: number) => ({ low: dollars, high: dollars });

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

test("the estimated cost shows in the summary, the phases and the token rows of each platform and stage", () => {
  const run = facts({ invocations: [mega("alpha", "high", M)] });
  const model = reportOf([run]);
  assert.equal(summaryCost(model), "~$10.00");
  assert.equal(model.summary.costPartial, true);
  assert.equal(phaseCost(model, "code review"), "~$10.00");

  const classes = {
    input: exact(M),
    cacheRead: unavailable,
    cacheWrite: unavailable,
    output: exact(0),
    reasoning: unavailable,
    costNotes: [],
    cost: usdOf(10),
  };

  assert.deepEqual(model.tokensByPlatform, [
    { platform: "codex", coverage: "delegates 1/1 measured", ...classes },
  ]);
  assert.deepEqual(model.tokensByStage, [
    {
      stage: "code review",
      platform: "codex",
      role: "delegate",
      model: "alpha (configured)",
      effort: { state: "value", value: "high" },
      coverage: "1/1 measured",
      ...classes,
    },
  ]);

  const plain = reportOf([run], null);
  assert.deepEqual(plain.summary.cost, unavailable);
  assert.equal(phaseCost(plain, "code review"), "—");

  for (const rows of [plain.tokensByPlatform, plain.tokensByStage]) {
    assert.deepEqual(
      rows.map((row) => [row.costNotes, row.cost]),
      [[[], unavailable]]
    );
  }
});

test("cost cells keep unpriced units out of the sum", () => {
  const cost = (invocations: InvocationFacts[]) =>
    phaseCost(reportOf([facts({ invocations })]), "code review");

  assert.equal(
    cost([mega("beta", "low", M), mega("mystery", "low", M)]),
    "~$2.00"
  );
  assert.equal(cost([mega("mystery", "low", M)]), "—");

  const { summary } = reportOf([
    facts({
      invocations: [
        mega("beta", "low", M),
        mega("mystery", "low", M),
        bare({ platform: "codex" }),
      ],
    }),
  ]);

  assert.deepEqual([summary.priced, summary.unpriced], [1, 2]);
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

  const model = reportOf([run]);

  assert.equal(phaseCost(model, "plan · p1"), "—");
  assert.equal(phaseCost(model, "implementation · p2"), "~$1.00");
  assert.equal(phaseCost(model, "unattributed phase"), "~$2.00");
  assert.equal(phaseCost(model, "all phases"), "~$3.00");
  assert.equal(summaryCost(model), "~$21.00");
  assert.equal(model.summary.costPartial, true);
  assert.equal(
    model.phases.find((row) => row.phase === "unattributed phase")?.invocations,
    1,
    "only the orphan CLI invocation fills the unattributed row"
  );

  const none = reportOf([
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
    !none.phases.some((row) => row.phase === "unattributed phase"),
    "a phased host row leaves no unattributed phase row"
  );
});

test("phase cost adds reasoning at the output rate only when the platform counts it apart from output", () => {
  const usage = { input: 0, output: M, reasoning: M };

  const run = (platform: string) =>
    facts({ invocations: [mega("alpha", "low", 0, { platform, usage })] });

  const cost = (platform: string) =>
    phaseCost(reportOf([run(platform)]), "code review");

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

  assert.equal(summaryCost(reportOf([reasoningHost("opencode")])), "~$40.00");
  assert.equal(summaryCost(reportOf([reasoningHost(null)])), "~$20.00");
  assert.equal(summaryCost(reportOf([reasoningHost("claude")])), "~$20.00");
});

const percentOf = (share: CountValue) => {
  if (share.state === "exact") {
    return `${share.value}%`;
  }

  return share.state === "notApplicable" ? "n/a" : "—";
};

const sharesOf = (invocations: InvocationFacts[]) =>
  reportOf([facts({ invocations })]).costDrivers.map(
    ({ models: [used], share }) =>
      `${used?.model} ${used?.effort} ${percentOf(share)}`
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

  const model = reportOf([run]);
  assert.deepEqual(
    Object.fromEntries(
      model.tokensByPlatform.map((row) => [
        row.platform,
        [row.coverage, row.costNotes],
      ])
    ),
    {
      unpriced: ["delegates 1/1 measured", ["unpriced model"]],
      tier: ["delegates 1/1 measured", ["tier unknown"]],
      ttl: ["delegates 1/1 measured", ["cache TTL unknown"]],
      copilot: ["delegates 0/1 measured (no usage)", ["no usage"]],
      transcript: ["delegates 1/1 measured (transcript unavailable)", []],
    }
  );
  assert.deepEqual([model.summary.priced, model.summary.unpriced], [3, 2]);

  const hosted = reportOf([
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
    ["host", "tiered", ["tier unknown"], "~$0.15–$0.75"],
    ["subagent", "mystery", ["unpriced model"], "—"],
    ["subagent", "beta", [], "~$<0.01"],
  ] as const) {
    const row = defined(
      hosted.tokensByStage.find(
        (r) => r.role === role && r.model === model && r.stage === "plan"
      )
    );

    assert.deepEqual(
      [row.platform, row.costNotes, costValueText(row.cost)],
      ["claude", notes, cost],
      model
    );
  }
});

test("the cost rows rank a costlier later row first and an unpriced row last", () => {
  const rows = [
    host(undefined, "host", "mystery", M),
    { ...host(undefined, "subagent", "alpha", 1), stage: "design" as const },
    {
      ...host(undefined, "subagent", "alpha", 1000),
      stage: "implementation" as const,
    },
  ];

  const model = reportOf([
    facts({
      hostUsages: [{ platform: "claude", rows }],
      invocations: [
        mega("unlisted", "low", M, { platform: "agy" }),
        mega("alpha", "low", M, { platform: "codex", slot: "codex[0]" }),
      ],
    }),
  ]);

  assert.deepEqual(
    model.tokensByPlatform.map((row) => row.platform),
    ["codex", "claude", "agy"]
  );

  const stages = model.tokensByStage.map((row) => row.stage);

  assert.ok(stages.indexOf("implementation") < stages.indexOf("design"));
  assert.ok(stages.indexOf("design") < stages.lastIndexOf("plan"));
});

const phase = (key: string, name: string) => ({
  key,
  name,
  outcome: "complete",
});

const LMSTUDIO = "lmstudio/qwen3.8-27b-ridge";

const assertEndToEndCosts = (model: Model) => {
  assert.equal(summaryCost(model), "~$6.26");
  assert.deepEqual(
    model.phases.map((row) => [row.phase, costValueText(row.cost)]),
    [
      ["plan", "—"],
      ["code review · review", "~$3.20"],
      ["all phases", "~$3.20"],
    ]
  );
  assert.deepEqual(
    model.tokensByPlatform.map((row) => [
      row.platform,
      costValueText(row.cost),
    ]),
    [
      ["claude", "~$3.06"],
      ["codex", "~$1.70"],
      ["opencode", "~$1.50"],
    ]
  );
  assert.deepEqual(
    model.tokensByStage.map((row) => [
      row.stage,
      row.platform,
      row.role,
      row.model,
      "value" in row.effort ? row.effort.value : "—",
      costValueText(row.cost),
    ]),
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

const endToEndRun = () =>
  facts({
    phases: [phase("plan", "plan"), phase("review", "code review")],
    hostUsages: [
      {
        platform: "claude",
        rows: [
          // two haiku requests of 90,000 and 110,000 prompt tokens, one on each side of the tier threshold
          {
            stage: "plan",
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
    ],
  });

test("cost end to end: mixed-platform facts price in all four locations", () => {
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

  const model = reportOf([endToEndRun()], endPricer);
  assertEndToEndCosts(model);
  assert.deepEqual(
    Object.fromEntries(
      model.roles.map((row) => [
        row.role,
        [costValueText(row.cost), row.tokens],
      ])
    ),
    {
      host: ["~$0.06", exact(200_000)],
      subagent: ["~$3.00", exact(1_100_000)],
      delegate: ["~$3.20", exact(4_300_000)],
    }
  );
});

test("a launch without a reported model prices its configured model by the override of its route", () => {
  const override = { "relay/*": { rates: { input: 7, output: 7 } } };

  const model = reportOf(
    [
      facts({
        invocations: [
          mega("relay/alpha", "high", M),
          mega("other/alpha", "high", M),
        ],
      }),
    ],
    defined(resolvePricing(PRICES, override))
  );

  assert.equal(summaryCost(model), "~$17.00");
});

test("usage-less launched unit shows no usage instead of unpriced model", () => {
  const lost = bare({
    platform: "codex",
    model: "alpha",
    coverage: ["no usage"],
  });

  const model = reportOf([facts({ invocations: [lost] })]);

  assert.equal(
    model.phases.find((row) => row.phase === "code review · review")?.coverage,
    "0/1 measured (no usage)"
  );

  for (const [rows, coverage] of [
    [model.tokensByStage, "0/1 measured (no usage)"],
    [model.tokensByPlatform, "delegates 0/1 measured (no usage)"],
  ] as const) {
    const row = defined(rows.find((r) => r.platform === "codex"));

    assert.deepEqual(
      [row.coverage, row.costNotes, row.cost],
      [coverage, ["no usage"], unavailable]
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

  const model = reportOf([run]);
  // opencode adds reasoning (150), claude does not (120) -> total 270
  assert.deepEqual(
    model.roles.find((row) => row.role === "delegate")?.tokens,
    exact(270)
  );
  // token shares: 150/270 = 56%, 120/270 = 44%
  assert.deepEqual(
    model.costDrivers.map((driver) => [
      driver.models[0]?.model,
      driver.share,
      driver.cumulativeShare,
    ]),
    [
      ["mystery", exact(56), exact(56)],
      ["lost", exact(44), exact(100)],
    ]
  );
  assert.deepEqual(
    model.invocations.map((row) => [row.reasoning, row.total]),
    [
      [exact(30), exact(150)],
      [exact(30), exact(120)],
    ]
  );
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
    summaryCost(reportOf([datedRun("2026-11-30")], datedPricer)),
    "~$1.00"
  );
  assert.equal(
    summaryCost(reportOf([datedRun("2026-12-01")], datedPricer)),
    "~$4.00"
  );
  assert.equal(summaryCost(reportOf([datedRun()], datedPricer)), "~$1.00");
});

/** A priced group per index; group `i` costs `$(count - i)`, written in whole dollars by the 100k-token step of the 10-per-million input rate. */
const rankedGroups = (count: number, role: DispatchRole = "writer") =>
  Array.from({ length: count }, (_, i) =>
    mega("alpha", `e${String(i).padStart(2, "0")}`, (count - i) * 100_000, {
      dispatchRole: i % 2 === 0 ? role : "explorer",
    })
  );

const percentSum = (values: readonly { share: CountValue }[]) =>
  values.reduce((n, v) => n + ("value" in v.share ? v.share.value : 0), 0);

const lows = (rows: readonly { cost: CostValue }[]) =>
  rows.reduce((n, r) => n + ("low" in r.cost ? r.cost.low : 0), 0);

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

  const priced = reportOf([pricedRun]);
  assert.equal(priced.costDrivers.length, 8);
  assert.deepEqual(
    priced.costDrivers.slice(0, 2).map((d) => d.cacheHit),
    [{ state: "exact", value: 0.5, partial: false }, unavailable]
  );
  assert.equal(percentSum(priced.costDrivers), 100);
  assert.deepEqual(priced.costDrivers.at(-1)?.cumulativeShare, exact(100));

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

  const mixedRows = reportOf([mixedRun]).costDrivers;
  assert.equal(mixedRows.length, 7);
  assert.deepEqual(
    mixedRows.slice(2).map((r) => [r.share, r.cumulativeShare]),
    Array.from({ length: 5 }, () => [unavailable, unavailable])
  );
  assert.deepEqual(
    mixedRows.slice(2).map((r) => r.platform),
    ["p0", "p1", "p2", "p3", "p4"]
  );

  // Zero priced total with billed tokens -> distinguishes no priced unit vs $0 priced cost
  const unpricedRows = reportOf([
    facts({
      invocations: [
        mega("mystery", "low", 300, { platform: "claude" }),
        mega("mystery", "high", 100, { platform: "codex" }),
      ],
    }),
  ]).costDrivers;

  assert.deepEqual(
    unpricedRows.map((r) => [r.share, r.cumulativeShare]),
    [
      [exact(75), exact(75)],
      [exact(25), exact(100)],
    ]
  );

  const zeroPricedRows = reportOf([
    facts({
      invocations: [
        mega("zero", "low", 100, { platform: "claude" }),
        mega("mystery", "low", 500, { platform: "codex" }),
      ],
    }),
  ]).costDrivers;

  assert.deepEqual(
    zeroPricedRows.map(({ models: [used], cost, share }) => [
      used?.model,
      used?.configured,
      costValueText(cost),
      percentOf(share),
    ]),
    [
      ["zero", true, "~$0", "n/a"],
      ["mystery", true, "—", "—"],
    ]
  );

  // Only usage-less launched units -> no priced cost or tokens, zero cache-hit denominator
  assert.deepEqual(
    reportOf([facts({ invocations: [bare({ platform: "codex" })] })])
      .costDrivers,
    []
  );

  const outputOnly = reportOf([
    facts({
      invocations: [
        mega("alpha", "low", 0, { usage: { input: 0, output: 100 } }),
      ],
    }),
  ]);

  assert.deepEqual(outputOnly.costDrivers[0]?.cacheHit, unavailable);
});

test("Cost drivers rank by cost, and an all-unpriced run ranks by tokens with token shares", () => {
  const model = reportOf([facts({ invocations: rankedGroups(30) })]);

  assert.equal(model.costDrivers.length, 30);
  assert.equal(lows(model.costDrivers), (30 * 31) / 2);

  // Even-indexed groups are writers (coding), odd ones explorers (utility).
  assert.deepEqual(
    model.costDrivers.slice(0, 2).map((r) => [r.tiers, costValueText(r.cost)]),
    [
      [["coding"], "~$30.00"],
      [["utility"], "~$29.00"],
    ]
  );

  const unpriced = reportOf([
    facts({
      invocations: Array.from({ length: 30 }, (_, i) =>
        mega("mystery", `e${String(i).padStart(2, "0")}`, (30 - i) * 10)
      ),
    }),
  ]);

  assert.deepEqual(
    unpriced.costDrivers.slice(0, 3).map((r) => r.cumulativeShare),
    [exact(6), exact(12), exact(18)]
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

test("Cost drivers keep same-ordinal agents of two runs in separate rows", () => {
  const model = reportOf([
    agentRun(agentHost("subagent-1")),
    agentRun(agentHost("subagent-1")),
  ]);

  assert.deepEqual(
    model.costDrivers.map((d) => d.agent),
    ["run 1 subagent-1", "run 2 subagent-1"]
  );
});

test("agents without a label share one driver name, whose turns are a lower bound when some turns are unmeasured", () => {
  const { agent: _agent, ...unlabelled } = agentHost("");

  const { costDrivers } = reportOf([
    agentRun(
      { ...unlabelled, turns: 2 },
      { ...unlabelled, stage: "implementation" },
      { ...unlabelled, dispatchRole: "explorer", turns: 3 }
    ),
  ]);

  assert.deepEqual(
    costDrivers.map((driver) => [driver.agent, driver.llmTurns]),
    [
      ["subagent (no label)", lowerBound(2, 1)],
      ["subagent (no label)", exact(3)],
    ]
  );
});

test("a host agent keeps the label of its host read in the cost and response rows", () => {
  const model = reportOf([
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

  assert.equal(model.costDrivers[0]?.agent, "subagent-2");
  assert.deepEqual(model.agents.responseRows[0]?.agent, {
    state: "value",
    value: "subagent-2",
  });
});

test("Cost drivers keep an advisor call in its agent's row, while the stage token rows split by advisor", () => {
  const plain = reportOf([agentRun(agentHost("host-1", { role: "host" }))]);

  const withAdvisor = reportOf([
    agentRun(
      agentHost("host-1", { role: "host" }),
      agentHost("host-1", { role: "host", advisor: true })
    ),
  ]);

  assert.equal(plain.tokensByStage.length, 1);
  assert.equal(withAdvisor.tokensByStage.length, 2);
  assert.deepEqual(
    withAdvisor.costDrivers.map((r) => [
      r.agent,
      r.dispatchRoles,
      r.tiers,
      r.models.map((m) => [m.model, m.advisor, m.share]),
    ]),
    [
      [
        "host-1",
        ["host"],
        ["host"],
        [
          ["alpha", false, exact(50)],
          ["alpha", true, exact(50)],
        ],
      ],
    ]
  );
  assert.deepEqual(
    withAdvisor.costDrivers[0]?.groups.map((g) => g.advisor),
    [false, true]
  );

  // Two agents of one stage, model and role: two drivers, one stage token row.
  const agents = reportOf([
    agentRun(agentHost("subagent-1"), agentHost("subagent-2")),
  ]);

  assert.equal(agents.tokensByStage.length, 1);
  assert.deepEqual(
    agents.costDrivers.map((r) => r.agent),
    ["subagent-1", "subagent-2"]
  );
});

test("Cost drivers hold one delegate row per model for the actors of a Copilot invocation", () => {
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

  const { costDrivers } = reportOf([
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
  ]);

  assert.deepEqual(
    costDrivers.map(({ agent, models: [used] }) => [
      agent,
      used?.model,
      used?.effort,
    ]),
    [
      ["delegate ×1", "alpha", "—"],
      ["delegate ×1", "beta", "—"],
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

test("Cost drivers hold two reviewer launches on one model and effort as one row", () => {
  const { costDrivers } = reportOf([
    facts({ invocations: [reviewer("a"), reviewer("b")] }),
  ]);

  assert.deepEqual(
    costDrivers.map((r) => [r.agent, r.dispatchRoles]),
    [["delegate ×2", ["reviewer"]]]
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

  const { roles } = reportOf([run]);

  const [delegate, subagent, hostRole] = ["delegate", "subagent", "host"].map(
    (role) => defined(roles.find((row) => row.role === role))
  );

  assert.deepEqual(
    [
      hostRole?.share,
      hostRole?.cost,
      hostRole?.tokens,
      hostRole?.coverage.usageGroups,
    ],
    [exact(0), usdOf(0), exact(0), exact(1)]
  );
  assert.deepEqual(
    [subagent?.cost, subagent?.tokens],
    [unavailable, unavailable]
  );
  assert.deepEqual(
    [delegate?.share, delegate?.cost, delegate?.tokens],
    [exact(100), usdOf(2), exact(1_000_005)]
  );
  assert.partialDeepStrictEqual(delegate?.coverage.sources, {
    session: 1,
    "stdout fallback": 1,
    unmeasured: 1,
  });
  assert.equal(
    roles.reduce((n, row) => n + row.coverage.unpricedUnits, 0),
    1
  );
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

  const { phases } = reportOf([scenario]);

  for (const [name, input, usd, cost] of [
    ["code review", 1_000_000, 10, "~$10.00"],
    ["all phases", 1_500_000, 11, "~$11.00"],
  ] as const) {
    const json = defined(phases.find((r) => r.phase.startsWith(name)));

    assert.deepEqual(json.input, { state: "exact", value: input }, name);
    assert.equal(costValueText(json.cost), cost, name);
    assert.deepEqual(json.cost, usdOf(usd), name);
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
  const model = reportOf(runs);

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

  const model = reportOf([subagentRun]);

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

test("tier table: tiers are left out when only host rows exist", () => {
  assert.ok(reportOf([tierRun()]).tiers.length > 0);
  assert.deepEqual(
    reportOf([
      tierRun({
        invocations: [],
        hostUsages: [
          {
            platform: "claude",
            rows: [host("plan", "host", "alpha", M)],
          },
        ],
      }),
    ]).tiers,
    []
  );
});

const HOST_TALLY = {
  count: 2,
  longestWaitMs: 1_366_000,
  bands: { le200k: { input: 0, output: 0, cacheWrite: M, cacheWrite5m: M } },
};

test("Cost drivers hold one row per agent across stages with its share of each stage", () => {
  const model = reportOf([
    agentRun(
      agentHost("subagent-1", { input: 3 * M }),
      agentHost("subagent-1", { stage: "code review", input: M })
    ),
  ]);

  assert.equal(model.costDrivers.length, 1);

  const [driver] = model.costDrivers;
  assert.deepEqual(driver?.stages, [
    { stage: "plan", share: exact(75) },
    { stage: "code review", share: exact(25) },
  ]);
  assert.deepEqual(driver?.parts.input, usdOf(40));
  assert.deepEqual(driver?.parts.output, usdOf(0));
  assert.deepEqual(
    driver?.groups.map((g) => [g.stage, g.share]),
    [
      ["plan", exact(75)],
      ["code review", exact(25)],
    ]
  );

  const [unpriced] = reportOf([
    agentRun(agentHost("subagent-1", { model: "mystery" })),
  ]).costDrivers;

  assert.deepEqual(
    [
      unpriced?.cost,
      unpriced?.parts.input,
      unpriced?.parts.cacheWrite,
      unpriced?.parts.output,
    ],
    [unavailable, unavailable, unavailable, unavailable]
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

const rebuildsOf = (model: Model, agent: string) =>
  defined(model.costDrivers.find((r) => r.agent === agent)).rebuilds;

test("cache rebuilds report their cost, count and longest wait, and an agent that is not measurable reads unavailable", () => {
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

  const measured = reportOf(
    [agentRun(quietHost, rebuilding, quiet)],
    cachedPricer
  );

  const tally = {
    cost: usdOf(11.5),
    count: exact(2),
    longestWaitMs: exact(1_366_000),
  };

  assert.deepEqual(rebuildsOf(measured, "subagent-1"), tally);
  assert.deepEqual(rebuildsOf(measured, "subagent-2").count, exact(0));

  const { share, ...summed } = measured.summary.cacheRebuilds;
  assert.deepEqual(summed, { ...tally, partial: false });
  assert.equal(share.state === "exact" && Math.round(100 * share.value), 51);

  const mixed = reportOf(
    [agentRun(quietHost, rebuilding, agentHost("subagent-2"))],
    cachedPricer
  );

  assert.deepEqual(rebuildsOf(mixed, "subagent-2").count, unavailable);
  assert.equal(mixed.summary.cacheRebuilds.partial, true);

  assert.deepEqual(
    reportOf([agentRun(quietHost, quiet)]).summary.cacheRebuilds.count,
    exact(0)
  );
  assert.deepEqual(
    reportOf([agentRun(agentHost("subagent-1"))]).summary.cacheRebuilds.count,
    unavailable
  );
});

test("a lite review row shows in every row set that groups by stage", () => {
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

  const model = reportOf([run]);

  for (const rows of [
    model.stages,
    model.tokensByStage,
    model.contextEfficiency,
  ]) {
    assert.ok(rows.some((row) => row.stage === "lite review"));
  }

  assert.deepEqual(
    model.costDrivers[0]?.stages.map((s) => [s.stage, s.share]),
    [
      ["plan", exact(75)],
      ["lite review", exact(25)],
    ]
  );
});

/** One landed, one dropped and one open follow-up, with host, subagent and delegate spend. */
const followUpRun = () =>
  facts({
    followUps: [
      { startMs: 1000, state: "landed", landedMs: 61_000, waitedMs: 15_000 },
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
  const model = reportOf([followUpRun()]);

  assert.deepEqual(
    model.followUps.map((row) => [
      row.followUp,
      row.state,
      costValueText(row.cost),
      percentOf(row.share),
      row.tokens,
      row.userTurns,
      row.workedMs,
      row.stages.map((s) => [s.stage, costValueText(s.cost), s.tokens]),
    ]),
    [
      [
        1,
        "landed",
        "~$5.00",
        "29%",
        exact(2_100_000),
        exact(2),
        exact(45_000),
        [
          ["lite review", "~$2.00", exact(M)],
          ["code review", "~$2.00", exact(M)],
          ["implementation", "~$1.00", exact(M / 10)],
        ],
      ],
      [
        2,
        "dropped",
        "~$2.00",
        "12%",
        exact(M),
        exact(1),
        { state: "notApplicable" },
        [["unattributed", "~$2.00", exact(M)]],
      ],
      [
        3,
        "open",
        "—",
        "—",
        exact(500),
        exact(0),
        { state: "notApplicable" },
        [["walkthrough", "—", exact(500)]],
      ],
    ]
  );

  assert.deepEqual(
    model.followUps.map(({ llmTurns }) => llmTurns),
    [lowerBound(3, 1), unavailable, exact(1)]
  );

  for (const { cost, tokens, stages } of model.followUps) {
    assert.deepEqual(sumCosts(stages.map((s) => s.cost)), sumCosts([cost]));
    assert.deepEqual(
      sumCounts(stages.map((s) => s.tokens)),
      sumCounts([tokens])
    );
  }
});

test("follow-up rows name their run, all reach the model and are empty without one", () => {
  const two = reportOf([followUpRun(), followUpRun()]);

  assert.deepEqual(
    two.followUps.map((row) => `${row.run}.${row.followUp}`),
    ["1.1", "1.2", "1.3", "2.1", "2.2", "2.3"]
  );

  assert.deepEqual(reportOf([agentRun(agentHost("subagent-1"))]).followUps, []);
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
  reportOf([run]).reviewHealth.yields.map((row) => [
    row.turns,
    row.runtimeMs,
    costValueText(row.cost),
    row.costPartial,
    "low" in row.costPerAccepted
      ? costValueText(row.costPerAccepted)
      : row.costPerAccepted.state,
    row.subagentGap,
  ]);

const matched = { hostAgent: "subagent-1", startMs: 1000, endMs: 3000 };

test("a native reviewer row reads the units of its subagent once, and the total sums cost and time", () => {
  const run = reviewerFacts([
    nativeRun("native[0]", matched),
    nativeRun("native[1]", matched),
  ]);

  assert.deepEqual(reviewerCells(run), [
    [exact(3), exact(2000), "~$10.00", false, "~$10.00", undefined],
  ]);

  const { yieldTotal } = reportOf([run]).reviewHealth;
  assert.deepEqual(
    [yieldTotal.runtimeMs, yieldTotal.cost, yieldTotal.costPartial],
    [exact(2000), usdOf(10), false]
  );

  // The row only reads the units, so the run total is the same without the join.
  const unjoined = reviewerFacts([nativeRun("native[0]", {})]);

  assert.equal(summaryCost(reportOf([run])), summaryCost(reportOf([unjoined])));
});

test("a reviewer slot run without a subagent leaves its row a lower bound, or unavailable without any", () => {
  const partly = reviewerFacts([
    nativeRun("native[0]", matched),
    nativeRun("native[1]", { hostAgentGap: "several matches" }),
  ]);

  assert.deepEqual(reviewerCells(partly), [
    [
      lowerBound(3, 1),
      lowerBound(2000, 1),
      "~$10.00",
      true,
      "~$10.00",
      "several matches",
    ],
  ]);

  for (const gap of ["no match", "several matches", "no label"] as const) {
    assert.deepEqual(
      reviewerCells(
        reviewerFacts([nativeRun("native[0]", { hostAgentGap: gap })])
      ),
      [[unavailable, unavailable, "—", false, "unavailable", gap]]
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

  assert.deepEqual(reviewerCells(run), [
    [unavailable, unavailable, "—", false, "unavailable", "shared subagent"],
    [unavailable, unavailable, "—", false, "notApplicable", "shared subagent"],
  ]);
});

// SECTION: free refusals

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

const quotaReport = (...second: InvocationFacts[]) =>
  reportOf([measuredRun(...second)]);

const partialTotal = ({ summary, warnings }: Model) =>
  summary.costPartial ||
  warnings.some((line) => line.includes("Coverage warning"));

for (const outcome of ["quota", "capacity"]) {
  test(`a ${outcome} refusal without a response costs zero, is counted and marks no total partial`, () => {
    const without = quotaReport();

    const model = quotaReport(
      refused({
        outcome,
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

    assert.deepEqual(model.roles, without.roles);
    assert.deepEqual(model.stages, without.stages);
    assert.deepEqual(model.tokensByPlatform, without.tokensByPlatform);
    assert.deepEqual(model.agents.responseRows, without.agents.responseRows);
    assert.equal(model.reviewHealth.yieldTotal.quotaRefusals, 1);
    assert.equal(partialTotal(model), false);
    assert.deepEqual(model.summary.cost, without.summary.cost);
    assert.deepEqual(model.summary.waste.cost, usdOf(0));
    assert.partialDeepStrictEqual(model.recovery.wasteShare, exact(0));
  });
}

test("a launch that failed otherwise, or a refused one with a response, still marks the total partial", () => {
  for (const second of [
    refused({ outcome: "timeout" }),
    refused({ outcome: "capacity", coverage: ["transcript unavailable"] }),
    refused({
      outcome: "capacity",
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
    const model = quotaReport(second);

    assert.equal(partialTotal(model), true);
    assert.equal(model.reviewHealth.yieldTotal.quotaRefusals, 0);
  }

  // Its usage is a cost, so the refusal is not free.
  const spent = quotaReport({
    ...refused({ outcome: "capacity" }),
    usage: { input: 10, output: 1 },
  });

  assert.equal(spent.reviewHealth.yieldTotal.quotaRefusals, 0);

  const withResponse = quotaReport(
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
    withResponse.agents.responseRows.length >
      quotaReport().agents.responseRows.length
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

  const model = reportOf([run]);

  const stageRow = defined(
    model.stages.find((row) => row.stage === "code review")
  );

  assert.deepEqual(stageRow.tokens, { state: "unavailable" });
  assert.deepEqual(stageRow.llmTurns, {
    state: "lowerBound",
    value: 3,
    unmeasured: 2,
  });
});

test("a follow-up with only an unmeasured delegate launch and a synthetic zero-token subagent turn row reports unavailable tokens while keeping observed LLM turns", () => {
  const run = facts({
    followUps: [{ startMs: 1000, state: "open" }],
    phases: [{ key: "p1", name: "code review" }],
    invocations: [turnsOnlyLaunch({ phase: "p1", startMs: 2000 })],
  });

  const model = reportOf([run]);

  const followUpRow = defined(model.followUps[0]);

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
});

test("an unmeasured compaction marks the cost partial and names the gap, while turns stay measured", () => {
  const row = agentHost("host-1", { role: "host", turns: 2 });

  const { text, model } = renderDiagnostics(
    [
      facts({
        invocations: [],
        hostUsages: [
          {
            platform: "claude",
            rows: [row],
            userTurns: 3,
            responses: [
              {
                stage: "plan",
                role: "host",
                basis: "claude-assistant-message",
                coverage: "complete",
                agent: "host-1",
                observed: 2,
                uncachedInput: 3,
              },
            ],
            notes: { host: { "unmeasured compactions": 1 } },
          },
        ],
      }),
    ],
    pricer
  );

  assert.equal(model.summary.costPartial, true);
  assert.match(text, /host records are incomplete: unmeasured compactions/u);
  assert.deepEqual(model.summary.userTurns, exact(3));
  assert.deepEqual(model.summary.llmTurns, exact(2));
  assert.deepEqual(
    model.agents.responseRows.map((r) => r.coverage),
    ["complete"]
  );
});
