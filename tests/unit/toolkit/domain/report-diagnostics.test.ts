import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import type { PricedCost } from "../../../../skills/dispatch/scripts/lib/cost.ts";
import { resolvePricing } from "../../../../skills/dispatch/scripts/lib/pricing.ts";
import type { Pricer } from "../../../../skills/dispatch/scripts/lib/pricing.ts";
import { COMPONENTS } from "../../../../skills/dispatch/scripts/toolkit/domain/components.ts";
import { sanitizeFacts } from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-facts.ts";
import type {
  InvocationFacts,
  RunFacts,
  YieldRowFacts,
} from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-facts.ts";
import { heuristics } from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-heuristics.ts";
import { serializeDiagnostics } from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-json.ts";
import { reconcileChecks } from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-model.ts";
import { renderDiagnostics } from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-render.ts";
import type {
  CostValue,
  ReportModel,
  RatioValue,
} from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-types.ts";
import { CATEGORIES } from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-types.ts";
import type { DelegateResponseFacts } from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-usage.ts";
import { formatDuration } from "../../../../skills/dispatch/scripts/toolkit/domain/format.ts";
import { clockFromRequests } from "../../../../skills/dispatch/scripts/toolkit/domain/host-calls.ts";
import type {
  HostResponseAggregate,
  HostUsageFacts,
} from "../../../../skills/dispatch/scripts/toolkit/domain/host-usage.ts";
import {
  retroObservations,
  ruleOfForm,
} from "../../../../skills/dispatch/scripts/toolkit/domain/retro-notes.ts";
import { userWaitsOf } from "../../../../skills/dispatch/scripts/toolkit/domain/stages.ts";
import { defined, jsonObject, narrow } from "../../../helpers/guards.ts";
import type { JsonObject } from "../../../helpers/guards.ts";
import { readHostUsage } from "../../../helpers/host-usage.ts";
import {
  assertStructure,
  bare,
  capTiming,
  EMPTY_RUN,
  facts,
  invocation,
  only,
  reviewRow,
  unpricedFindings,
} from "../../../helpers/run-facts.ts";
import { missingDb } from "../../../helpers/usage-fs.ts";

type ReportModelRows = ReportModel;

const reportOf = (runs: RunFacts[], pricer?: Pricer) =>
  renderDiagnostics(runs, pricer).model;

// Privacy checks scan both report forms.
const scanned = (runs: RunFacts[], pricer?: Pricer) => {
  const { text, model } = renderDiagnostics(runs, pricer);

  return {
    text,
    model,
    output: `${text}\n${JSON.stringify(serializeDiagnostics(model))}`,
  };
};

const exact = (value: number) => ({ state: "exact" as const, value });

const UNAVAILABLE = { state: "unavailable" as const };

const valueOf = (cell: ReportModelRows["summary"]["llmTurns"] | RatioValue) =>
  "value" in cell ? cell.value : undefined;

const textCell = (
  cell: ReportModelRows["invocations"][number]["configuredEffort"]
) => (cell.state === "value" ? cell.value : "—");

const roleOf = (
  report: ReportModelRows,
  role: "host" | "subagent" | "delegate"
) => defined(report.roles.find((row) => row.role === role));

const delegateRoleOf = (report: ReportModelRows) => roleOf(report, "delegate");

const stageOf = (report: ReportModelRows, stage: string) =>
  defined(report.stages.find((row) => row.stage === stage));

const listedOf = (report: ReportModelRows, source: string) => {
  const [finding] = only(report.findings, source);
  assert.ok(finding?.sources.state === "listed");

  return finding.sources;
};

const byText = (a: unknown, b: unknown) => String(a).localeCompare(String(b));

const lowerBound = (value: number, unmeasured = 1) => ({
  state: "lowerBound" as const,
  value,
  unmeasured,
});

const delegateTokenRow = (
  platform: string,
  model: string,
  input: number,
  output: number
) => [
  "code review",
  platform,
  "delegate",
  model,
  "medium",
  input,
  output,
  "1/1 measured",
];

const timingSlot = (
  rows: ReportModelRows["roundTiming"],
  slot: string,
  round = 1
) => defined(rows.find((r) => r.slot === slot && r.round === round));

const matchedCells = (row: ReportModelRows["contextEfficiency"][number]) => [
  row.basis,
  valueOf(row.observed),
  row.coverage,
  valueOf(row.matchedObserved),
  valueOf(row.matchedUncachedInput),
  row.newInputPerTurn.state === "exact" ? row.newInputPerTurn.value : undefined,
];

const toolRow = (role: "host" | "subagent", extra: Record<string, number>) => ({
  stage: "plan" as const,
  role,
  model: "m",
  effort: null,
  input: 1,
  output: 1,
  ...extra,
});

const stageOfRun = (run: RunFacts) =>
  defined(reportOf([run], testPricer()).stages[0]);

const SKILL_ROOT = fileURLToPath(
  new URL("../../../../skills/dispatch/", import.meta.url)
);

const YIELD_REVIEW = "review-1234567890abcdef";

interface YieldSeed {
  row: Pick<YieldRowFacts, "platform"> & Partial<YieldRowFacts>;
  /** Each issue only this row found, as severity and ruling. */
  issues?: [
    "MUST" | "SHOULD" | "CONSIDER",
    "accepted" | "rejected" | undefined,
  ][];
}

const yieldFacts = (
  seeds: readonly YieldSeed[]
): Pick<RunFacts, "reviewYield"> => {
  let ordinal = 0;

  return {
    reviewYield: {
      rows: seeds.map(({ row }) => ({
        kind: "platform",
        model: "—",
        effort: null,
        rounds: 0,
        raised: { MUST: 0, SHOULD: 0, CONSIDER: 0 },
        ...row,
      })),
      issues: seeds.flatMap(({ issues = [] }, index) =>
        issues.map(([severity, ruling]) => {
          ordinal += 1;
          const key = `${YIELD_REVIEW}/1/g1/R1-F${String(ordinal).padStart(3, "0")}`;

          return {
            key,
            canonical: key,
            severity,
            ...(ruling !== undefined && { ruling }),
            rows: [index],
          };
        })
      ),
    },
  };
};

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

const LEAKS = [
  "see /home/alice/repo/src/app.ts",
  "at ~/work/app",
  String.raw`path C:\Users\alice\repo`,
  "path d:/work/repo",
  String.raw`share \\server\team\x`,
  "docs at https://intranet.example/x",
  "host www.example.org",
  "host build.example.com",
  "mail alice@example.com",
  "session 123e4567-e89b-12d3-a456-426614174000",
  `hash ${"a1".repeat(20)}`,
];

const CLEAN =
  "The `/dispatch review` frame in scripts/toolkit/records.ts mixes input/output fields in config.local.jsonc.";

type Snapshot = NonNullable<RunFacts["provenance"]>[number];

const cleanConfig = (config: NonNullable<Snapshot["config"]>) =>
  sanitizeFacts({ ...facts(), provenance: [{ config }] }).provenance?.[0]
    ?.config;

test("diagnostics config renders the utility entry", () => {
  const config = {
    utility: {
      codex: { model: "gpt-6-luna", effort: "low", "context-limit": 300_000 },
    },
  };

  assert.deepEqual(cleanConfig(config)?.["utility"], config.utility);
  const { model } = renderDiagnostics([facts({ provenance: [{ config }] })]);
  assert.deepEqual(model.provenance.config, [config]);
});

test("pricing override snapshot keeps dotted ids and provider wildcards and drops unsafe keys and invalid entries", () => {
  const entry = {
    rates: { input: 1, output: 5, cacheRead: 0.05 },
    tiers: [
      {
        abovePromptTokens: 272_000,
        rates: { input: 2, output: 7.5, cacheRead: 0.1 },
      },
    ],
  };

  const zero = { rates: { input: 0, output: 0 } };

  const pricing = {
    "gpt-6.1-terra": entry,
    "lmstudio/*": zero,
    "bedrock.claude-opus-5-5": zero,
    "build.example.com": zero,
    "C:\\canary": zero,
    "bad-rate": { rates: { input: -1, output: 1 } },
    "bad-withFields": "x",
    "Upper/*": zero,
  };

  const clean = cleanConfig({ pricing })?.["pricing"];

  assert.deepEqual(clean, {
    "gpt-6.1-terra": entry,
    "lmstudio/*": zero,
    "bedrock.claude-opus-5-5": zero,
  });
  assert.deepEqual(cleanConfig({ pricing: "cheap" })?.["pricing"], {});

  const many = Object.fromEntries(
    Array.from({ length: 40 }, (_, i) => [`model-${i}`, zero])
  );

  assert.equal(
    Object.keys(narrow(cleanConfig({ pricing: many })?.["pricing"], jsonObject))
      .length,
    32
  );

  const { model, output } = scanned([
    facts({ provenance: [{ config: { pricing } }] }),
  ]);

  assert.deepEqual(model.provenance.config, [{ pricing: clean }]);
  assert.doesNotMatch(output, /build\.example\.com|canary/u);
});

test("each phase cell names one subject, and observed collection coverage is bounded", () => {
  const subject = "1234567890abcdef";
  const generations = ["1111222233334444", "aaaabbbbccccdddd"];

  const { model, output } = scanned([
    facts({
      phases: [{ key: `review-${subject}`, name: "code review" }],
      invocations: [
        invocation({
          phase: `review-${subject}`,
          subject: defined(generations[0]),
          attempt: 1,
          slot: "codex[0]",
        }),
        invocation({
          phase: `review-${subject}`,
          subject: defined(generations[0]),
          attempt: 2,
          slot: "codex[0]",
        }),
        invocation({
          phase: `review-${subject}`,
          subject: defined(generations[1]),
          attempt: 1,
          slot: "codex[0]",
        }),
      ],
    }),
  ]);

  assert.doesNotMatch(output, /review-[a-f0-9]{16}/u);
  assert.deepEqual(
    model.invocations.map((row) => row.phase),
    [
      `code review · launch ${generations[0]}/1 · slot codex[0]`,
      `code review · launch ${generations[0]}/2 · slot codex[0]`,
      `code review · launch ${generations[1]}/1 · slot codex[0]`,
    ]
  );

  const delegated = reportOf([
    facts({
      phases: [{ key: "delegate", name: "delegate" }],
      invocations: [
        invocation({
          phase: "delegate",
          subject: defined(generations[0]),
          attempt: 3,
          slot: "codex[0]",
        }),
      ],
    }),
  ]);

  assert.equal(
    delegated.invocations[0]?.phase,
    `delegate · subject ${generations[0]} · launch 3 · slot codex[0]`
  );
  assert.equal(
    sanitizeFacts(
      facts({ collection: { ...EMPTY_RUN.collection, completed: 9_000_000 } })
    ).collection?.completed,
    1_000_000
  );
});

test("diagnostics distinguish invalid retro native completion and unavailable coverage", () => {
  for (const observations of [{}, null, "bad"]) {
    assert.deepEqual(retroObservations(observations).values, []);
  }

  for (const retroState of [
    "missing",
    "malformed",
    "unreadable",
    "invalid",
    "empty",
  ] as const) {
    assert.deepEqual(reportOf([facts({ retroState })]).provenance.retroState, {
      state: "value",
      value: retroState,
    });
  }

  const native = reportOf([
    facts({
      invocations: [
        bare({
          surface: "native",
          launched: false,
          nativeState: "completed",
          outcome: "ok",
          subject: "a".repeat(16),
          attempt: 0,
        }),
        bare({
          surface: "native",
          launched: false,
          nativeState: "pending",
          outcome: "native-pending",
          attempt: 0,
        }),
      ],
    }),
  ]);

  assert.deepEqual(
    native.invocations.map((row) => row.outcome),
    ["native completed", "native pending"]
  );

  for (const { phase } of native.invocations) {
    assert.doesNotMatch(phase, /launch 0\b|\/0\b/u);
  }

  const unmeasured = delegateRoleOf(native);
  assert.deepEqual(unmeasured.cost, UNAVAILABLE);
  assert.deepEqual(unmeasured.tokens, UNAVAILABLE);

  const zero = delegateRoleOf(
    reportOf([
      facts({ invocations: [invocation({ usage: { input: 0, output: 0 } })] }),
    ])
  );

  assert.deepEqual(zero.cost, UNAVAILABLE);
  assert.deepEqual(zero.tokens, exact(0));

  const semantic = reportOf([
    facts({
      invocations: [
        invocation({ slot: "codex[0]", validationOutcome: "schema" }),
        invocation({ slot: "codex[0]", validationOutcome: "schema" }),
      ],
    }),
  ]);

  assert.ok(
    semantic.findings.some(({ evidence }) =>
      evidence.includes("`schema`: 2 of 2 CLI attempts failed")
    )
  );
  assert.equal(semantic.invocations[0]?.outcome, "ok · validation schema");
});

test("diagnostics hold collection health and provenance within privacy limits", () => {
  const { model, output } = scanned([
    facts({
      collection: {
        ...EMPTY_RUN.collection,
        partial: 4,
        corrupt: 2,
        incomplete: 1,
        storageFailed: 1,
      },
      provenance: [
        {
          version: "1.2.3",
          build: "ab".repeat(32),
          config: {
            diagnostics: true,
            "api-key": "secret-canary",
            reasoning: { codex: { model: "/home/canary/model" } },
          },
        },
      ],
    }),
  ]);

  const { collection, version, build } = model.provenance;
  assert.equal(collection.state, "partial");
  assert.deepEqual(
    [collection.corrupt, collection.incomplete, collection.storageFailed],
    [2, 1, 1]
  );
  assert.deepEqual(version, { state: "value", value: "1.2.3" });
  assert.ok(build.state === "value" && build.value.startsWith("abababababab"));
  assert.doesNotMatch(output, /canary|api-key|secret/u);
});

test("diagnostics report: holds the run identity, the build and the toolkit time", () => {
  const { summary, provenance } = reportOf([facts()]);

  assert.equal(summary.runs, 1);
  assert.deepEqual(summary.verb, { state: "value", value: "review" });
  assert.deepEqual(summary.level, { state: "value", value: "medium" });
  assert.deepEqual(summary.toolkitMs, exact(3_723_000));
  assert.deepEqual(provenance.hosts, ["claude"]);
  assert.deepEqual(provenance.os, ["windows"]);
  assert.deepEqual(provenance.version, { state: "value", value: "0.7.1" });
  assert.ok(
    provenance.build.state === "value" &&
      provenance.build.value.startsWith("abababababab")
  );

  const unstamped = reportOf([
    facts({ provenance: [{ build: "not-a-hash" }] }),
  ]).provenance;

  assert.notEqual(unstamped.build.state, "value");
  assert.notEqual(unstamped.version.state, "value");
  assert.equal(formatDuration(3_723_000), "1h 2m 3s");
  assert.equal(formatDuration(45_000), "45s");
  assert.equal(formatDuration(400), "<1s");
  assert.equal(formatDuration(undefined), "—");
});

test("diagnostics report: a launch without usage lowers the measured count and stays unavailable", () => {
  const full = reportOf([facts()]);
  const reviewPhase = defined(full.phases[0]);

  assert.equal(reviewPhase.phase, "code review · review");
  assert.deepEqual(reviewPhase.wallMs, exact(3_723_000));
  assert.equal(reviewPhase.invocations, 1);
  assert.equal(reviewPhase.coverage, "1/1 measured");

  const role = delegateRoleOf(full);
  assert.deepEqual(role.share, exact(100));
  assert.deepEqual(role.cost, UNAVAILABLE);
  assert.deepEqual(role.tokens, exact(3340));
  assert.ok(
    role.cacheHit.state === "exact" &&
      Math.round(role.cacheHit.value * 100) === 61
  );

  const partial = reportOf([
    facts({
      invocations: [
        invocation({ usage: { input: 500, output: 20 } }),
        bare({
          platform: "claude",
          model: "claude-opus-5-5",
          outcome: "timeout",
        }),
      ],
    }),
  ]);

  assert.equal(partial.phases[0]?.invocations, 2);
  assert.equal(partial.phases[0]?.coverage, "1/2 measured");

  const unmeasured = defined(
    partial.tokensByStage.find((row) => row.platform === "claude")
  );

  assert.equal(unmeasured.model, "claude-opus-5-5 (configured)");
  assert.deepEqual(unmeasured.input, UNAVAILABLE);
  assert.deepEqual(unmeasured.output, UNAVAILABLE);
  assert.equal(unmeasured.coverage, "0/1 measured");
});

test("per-model rows: each usage key holds its own model and effort, and keys of one pair merge", () => {
  const high = "opencode-go/deepseek-v4.1-flash";
  const low = "opencode-go/muse-spark-1.3-contributor";

  // Each case: the usage keys with their input tokens, then the reported model, effort and input.
  const cases: [Record<string, number>, (string | number)[][]][] = [
    [
      { [`${high}#high`]: 100, [`${high}#max`]: 120, [`${low}#low`]: 80 },
      [
        [high, "max", 120],
        [high, "high", 100],
        [low, "low", 80],
      ],
    ],
    // A key with no effort part takes the configured effort; an empty part reads as a dash.
    [
      { [high]: 10, [`${high}#`]: 8, "#Turbo_2": 5 },
      [
        [high, "medium", 10],
        [high, "—", 8],
        ["—", "—", 5],
      ],
    ],
    // Off-pattern models keep their counters and share one row.
    [
      { [high]: 40, "bad model#high": 10, "worse model#high": 20 },
      [
        [high, "medium", 40],
        ["—", "high", 30],
      ],
    ],
    [
      {
        "lmstudio/qwen3.8-27b@iq4_xs#high": 20,
        "claude-opus-5-5[1m]#high": 10,
      },
      [
        ["lmstudio/qwen3.8-27b@iq4_xs", "high", 20],
        ["claude-opus-5-5[1m]", "high", 10],
      ],
    ],
    [{ "user@example.com": 10 }, [["—", "medium", 10]]],
  ];

  for (const [inputs, expected] of cases) {
    const { model, output } = scanned([
      facts({
        invocations: [
          invocation({
            platform: "opencode",
            usage: {
              input: Object.values(inputs).reduce((n, input) => n + input, 0),
              output: 0,
              models: Object.fromEntries(
                Object.entries(inputs).map(([key, input]) => [
                  key,
                  { input, output: 0 },
                ])
              ),
            },
          }),
        ],
      }),
    ]);

    assert.deepEqual(
      model.tokensByStage
        .filter((row) => row.role === "delegate")
        .map((row) => [row.model, textCell(row.effort), valueOf(row.input)]),
      expected
    );
    assert.doesNotMatch(output, /user@example\.com|bad model|Turbo_2/u);
  }
});

test("per-model rows: host and subagent rows split per model and effort pair", () => {
  const { tokensByStage } = reportOf([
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

  assert.deepEqual(
    tokensByStage.map((row) => [
      row.role,
      row.model,
      textCell(row.effort),
      valueOf(row.input),
      valueOf(row.output),
    ]),
    [
      ["subagent", "opencode-go/muse-spark-1.3-contributor", "low", 40, 4],
      ["subagent", "opencode-go/muse-spark-1.3-contributor", "high", 30, 3],
      ["host", "opencode-go/deepseek-v4.1-flash", "max", 20, 2],
      ["host", "opencode-go/deepseek-v4.1-flash", "high", 10, 1],
    ]
  );
});

test("grounding retro observations are grounding rows, not findings", () => {
  const grounding = observation({
    id: "grounding-plan",
    component: "references/grounding.md",
    category: "information-access",
    evidence:
      "map 1, nested 0, research 0, not-covered 0, yield 0/0, tokens unavailable",
    impact: "Keep the token limit at 150000.",
    proposedFix: "Keep the current discovery bounds.",
  });

  const report = reportOf([
    facts({ observations: [grounding, observation()] }),
  ]);

  assert.deepEqual(report.grounding, [
    {
      run: 1,
      phase: "plan",
      evidence:
        "map 1, nested 0, research 0, not-covered 0, yield 0/0, tokens unavailable",
      assessment: "Keep the token limit at 150000.",
      proposedChange: "Keep the current discovery bounds.",
    },
  ]);
  assert.deepEqual(
    report.findings.map(({ code }) => code),
    ["o1"],
    "other retro items stay findings"
  );
  assert.equal(report.provenance.retro.accepted, 2);
  assert.equal(report.provenance.retro.rejected, 0);
  assert.deepEqual(reportOf([facts()]).grounding, []);
});

test("elapsed waits and partial usage remain explicit", () => {
  const usage = {
    input: 1000,
    cacheRead: 2000,
    output: 40,
    reasoning: 20,
  };

  const report = reportOf([
    facts({
      invocations: [
        invocation({ usage }),
        bare({ platform: "claude", outcome: "timeout" }),
        bare({ surface: "native", mode: "native", nativeState: "completed" }),
      ],
    }),
  ]);

  const codex = defined(
    report.tokensByPlatform.find((row) => row.platform === "codex")
  );

  assert.deepEqual(
    [codex.input, codex.cacheRead, codex.output, codex.reasoning],
    [exact(1000), exact(2000), exact(40), exact(20)]
  );
  assert.deepEqual(codex.cacheWrite, UNAVAILABLE);
  assert.equal(codex.coverage, "delegates 1/1 measured");

  const native = defined(
    report.invocations.find((row) => row.outcome === "native completed")
  );

  assert.deepEqual(
    native.total,
    UNAVAILABLE,
    "unattested native usage stays unavailable"
  );
});

test("diagnostics report: holds retro notes first, then findings by severity", () => {
  const run = facts({
    invocations: [
      invocation({ outcome: "quota" }),
      invocation({ outcome: "quota" }),
      invocation({ usage: { input: 9000, cacheRead: 100, output: 0 } }),
    ],
    reviews: [1, 2, 3].map((round) =>
      reviewRow({
        phase: "review",
        round,
        accepted: 1,
        rejected: 0,
        ...(round === 3 && { reraised: ["R1-F001"] }),
      })
    ),
    observations: [observation()],
  });

  assert.deepEqual(
    [
      ...new Set(
        reportOf([run]).findings.map(({ category }) => CATEGORIES[category])
      ),
    ],
    [
      "Instruction clarity",
      "Correctness / protocol",
      "Token economy",
      "Review convergence",
    ]
  );
});

test("diagnostics report: holds per-model token rows across launch states", () => {
  const rowsOf = (runs: RunFacts[]) =>
    reportOf(runs).tokensByStage.map((row) => [
      row.stage,
      row.platform,
      row.role,
      row.model,
      textCell(row.effort),
      valueOf(row.input),
      valueOf(row.output),
      row.coverage,
    ]);

  const split = rowsOf([
    facts({
      invocations: [
        invocation({
          platform: "claude",
          model: "claude-opus-5-5",
          reportedModels: ["claude-opus-5-5", "claude-haiku-5"],
          usage: {
            input: 150,
            output: 15,
            models: {
              "claude-opus-5-5": { input: 100, output: 10 },
              "claude-haiku-5": { input: 50, output: 5 },
            },
          },
        }),
      ],
    }),
  ]);

  assert.deepEqual(split.toSorted(byText), [
    delegateTokenRow("claude", "claude-haiku-5", 50, 5),
    delegateTokenRow("claude", "claude-opus-5-5", 100, 10),
  ]);

  const mixed = rowsOf([
    facts({
      invocations: [
        invocation({
          platform: "claude",
          model: "claude-opus-5-5",
          usage: {
            input: 100,
            output: 10,
            models: { "claude-opus-5-5": { input: 100, output: 10 } },
          },
        }),
        bare({
          platform: "claude",
          model: "claude-opus-5-5",
          outcome: "timeout",
        }),
      ],
    }),
  ]);

  assert.equal(mixed.length, 2);
  assert.ok(
    mixed.some(
      (cells) =>
        JSON.stringify(cells) ===
        JSON.stringify(delegateTokenRow("claude", "claude-opus-5-5", 100, 10))
    )
  );

  const reported = reportOf([
    facts({
      invocations: [
        invocation({
          reportedModels: ["gpt-6-sol-2026"],
          usage: { input: 100, output: 10 },
        }),
      ],
    }),
  ]);

  assert.equal(reported.tokensByStage[0]?.model, "gpt-6-sol-2026");
  assert.equal(
    reported.invocations[0]?.model,
    "gpt-6-sol (reported: gpt-6-sol-2026)"
  );

  assert.deepEqual(
    rowsOf([
      facts({
        invocations: [
          invocation({
            platform: "claude",
            model: "claude-opus-5-5",
            reportedModels: ["claude-opus-5-5", "claude-haiku-5"],
            usage: { input: 100, output: 10 },
          }),
        ],
      }),
    ]),
    [delegateTokenRow("claude", "—", 100, 10)]
  );
});

test("retro rejection reasons name each rejected item", () => {
  const attributed = retroObservations([
    observation({ id: "ok" }),
    observation({ id: "ok" }),
    observation({ id: "bad id" }),
    observation({ id: "readme", component: "README.md" }),
    observation({ id: "vibes", category: "vibes" }),
    observation({ id: "empty-text", evidence: "" }),
    // A duplicate id is attributed before its unknown component.
    observation({ id: "ok", component: "README.md" }),
    // An unknown category is attributed before its empty text.
    observation({ id: "fine", category: "vibes", evidence: "" }),
  ]);

  assert.deepEqual(attributed.rejectedBy, {
    "invalid id": 1,
    "duplicate id": 2,
    "unknown component": 1,
    "unknown category": 2,
    "invalid text": 1,
  });
  assert.equal(
    Object.values(attributed.rejectedBy).reduce((sum, n) => sum + n, 0),
    attributed.rejected
  );
  assert.deepEqual(attributed.rejections, [
    { position: 2, id: "ok", reason: "duplicate id" },
    { position: 3, reason: "invalid id" },
    { position: 4, id: "readme", reason: "unknown component" },
    { position: 5, id: "vibes", reason: "unknown category" },
    { position: 6, id: "empty-text", reason: "invalid text" },
    { position: 7, id: "ok", reason: "duplicate id" },
    { position: 8, id: "fine", reason: "unknown category" },
  ]);

  const overCap = retroObservations(
    Array.from({ length: 21 }, (_, i) => observation({ id: `o${i + 1}` }))
  );

  assert.deepEqual(overCap.rejectedBy, { "over cap": 1 });
  assert.deepEqual(overCap.rejections, [
    { position: 21, id: "o21", reason: "over cap" },
  ]);
  assert.equal(overCap.rejected, 1);

  assert.deepEqual(retroObservations("bad").rejectedBy, {});
  assert.deepEqual(retroObservations([observation({})]).rejectedBy, {});

  assert.deepEqual(
    reportOf([
      facts({
        observations: [observation({ id: "a" }), observation({ id: "a" })],
      }),
      facts({
        observations: [observation({ id: "b", component: "README.md" })],
      }),
    ]).provenance.retro,
    {
      accepted: 1,
      rejected: 2,
      rejectedBy: { "duplicate id": 1, "unknown component": 1 },
    }
  );
});

test("grounding notes in the old and the counted form, with a slashed model ID, pass the gate and reach the report", () => {
  const notes = [
    "changed 2, missed 0, host vendor/host-model, explorer route/vendor/explorer-model; one consumer changed the scope",
    "map 1, nested 0, research 0, not-covered 0, yield 0/0, tokens unavailable",
  ].map((evidence, i) =>
    observation({
      id: `grounding-${i === 0 ? "plan" : "spec"}`,
      component: "references/grounding.md",
      category: "information-access",
      evidence,
    })
  );

  assert.equal(retroObservations(notes).rejected, 0);
  assert.deepEqual(
    reportOf([facts({ observations: notes })]).grounding.map(
      (row) => row.evidence
    ),
    notes.map(({ evidence }) => evidence)
  );
});

test("retro observations: validates ids, components, categories, content, and size", () => {
  const ids = Array.from({ length: 21 }, (_, i) => `o${i + 1}`);
  const result = retroObservations(ids.map((id) => observation({ id })));
  assert.deepEqual(
    result.values.map((v) => v.id),
    ids.slice(0, 20)
  );
  assert.equal(result.rejected, 1);
  assert.deepEqual(retroObservations([]), {
    values: [],
    rejected: 0,
    rejectedBy: {},
    rejections: [],
  });

  for (const component of [
    "src/app.ts",
    "core/frame.ts",
    "../dispatch/scripts/toolkit/records.ts",
    "skills/dispatch-plan/SKILL.md",
    "README.md",
  ]) {
    assert.deepEqual(
      retroObservations([observation({ component })]),
      {
        values: [],
        rejected: 1,
        rejectedBy: { "unknown component": 1 },
        rejections: [{ position: 1, id: "o1", reason: "unknown component" }],
      },
      component
    );
  }

  assert.equal(
    retroObservations([
      observation({ component: "skills/dispatch/scripts/toolkit/records.ts" }),
    ]).values[0]?.component,
    "scripts/toolkit/records.ts"
  );

  const shipped = [
    "SKILL.md",
    ...["scripts", "references"].flatMap((dir) =>
      fs
        .readdirSync(path.join(SKILL_ROOT, dir), { recursive: true })
        .map((entry) => path.join(dir, String(entry)))
        .filter((file) => fs.statSync(path.join(SKILL_ROOT, file)).isFile())
        .map((file) => file.split(path.sep).join("/"))
    ),
  ];

  assert.deepEqual([...COMPONENTS].toSorted(), shipped.toSorted());

  for (const component of shipped) {
    assert.equal(
      retroObservations([observation({ component })]).values.length,
      1,
      component
    );
  }

  for (const category of ["vibes", "driver protocol", "", undefined]) {
    assert.equal(
      retroObservations([observation({ category })]).rejected,
      1,
      String(category)
    );
  }

  for (const category of [...Object.keys(CATEGORIES), "Token economy"]) {
    assert.equal(
      retroObservations([observation({ category })]).values.length,
      1,
      category
    );
  }

  for (const id of ["", "bad id", "x".repeat(49), "a/b", 7]) {
    assert.equal(
      retroObservations([observation({ id })]).rejected,
      1,
      String(id)
    );
  }

  for (const field of ["evidence", "impact", "proposedFix"] as const) {
    for (const leak of LEAKS) {
      assert.equal(
        retroObservations([observation({ [field]: leak })]).rejected,
        1,
        `${field}: ${leak}`
      );
    }

    assert.equal(
      retroObservations([observation({ [field]: CLEAN })]).values[0]?.[field],
      CLEAN
    );
  }

  assert.equal(
    retroObservations([observation({ evidence: "z".repeat(512) })]).values
      .length,
    1
  );

  for (const evidence of ["z".repeat(513), "é".repeat(257), "   ", 42]) {
    assert.equal(
      retroObservations([observation({ evidence })]).rejected,
      1,
      String(evidence).slice(0, 8)
    );
  }
});

test("retro observations: sanitizes model and config facts", () => {
  const config = {
    diagnostics: true,
    "write-concurrency": 2,
    "api-key": "secret-canary",
    reasoning: {
      codex: {
        sandbox: true,
        targets: [{ low: { model: "gpt-6-sol", effort: "medium" } }],
      },
    },
    coding: { claude: { low: { model: "/opt/models/private" } } },
  };

  const raw = facts({
    provenance: [{ config }],
    invocations: [
      invocation({
        model: String.raw`C:\models\private`,
        platform: "Codex Cloud",
        effort: "h i g h",
        reportedModels: [
          "gpt-6-sol-2026",
          "https://host/model",
          "user@example.com",
        ],
      }),
      invocation({
        model: "opencode-go/glm-5.3-flash",
        platform: "opencode",
        effort: "max",
      }),
    ],
  });

  const clean = sanitizeFacts({
    ...raw,
    invocations: [
      // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
      {
        ...defined(raw.invocations[0]),
        resume: "resume-canary",
      } as InvocationFacts,
      defined(raw.invocations[1]),
    ],
  });

  assert.deepEqual(clean.provenance?.[0]?.config, {
    diagnostics: true,
    "write-concurrency": 2,
    reasoning: {
      codex: {
        sandbox: true,
        targets: [{ low: { model: "gpt-6-sol", effort: "medium" } }],
      },
    },
    coding: { claude: { low: { model: "—" } } },
  });
  const [bad, good] = clean.invocations;
  assert.deepEqual(
    [bad?.model, bad?.platform, bad?.effort, bad?.reportedModels],
    ["—", "—", "—", ["gpt-6-sol-2026"]]
  );
  assert.deepEqual(
    [good?.model, good?.platform, good?.effort],
    ["opencode-go/glm-5.3-flash", "opencode", "max"]
  );
  assert.ok(!("resume" in defined(bad)));
});

test("retro observations: rejects locators in ids models and config", () => {
  for (const locator of [
    "123e4567-e89b-12d3-a456-426614174000",
    "build.example.com",
  ]) {
    const { model, output } = scanned([
      facts({
        provenance: [
          {
            config: {
              reasoning: {
                codex: { targets: [{ low: { model: locator } }] },
                [locator]: { model: "gpt-6-sol" },
              },
            },
          },
        ],
        invocations: [
          invocation({
            model: locator,
            reportedModels: [locator, "gpt-6-sol"],
            usage: {
              input: 10,
              output: 1,
              models: { [locator]: { input: 10, output: 1 } },
            },
          }),
        ],
        reviews: [
          reviewRow({
            phase: "review",
            round: 1,
            accepted: 1,
            rejected: 0,
            reraised: [locator, "R1-F001"],
          }),
        ],
        observations: [observation({ id: locator })],
      }),
    ]);

    assert.ok(!output.includes(locator), `${locator} withheld:\n${output}`);
    assert.deepEqual(
      [model.provenance.retro.accepted, model.provenance.retro.rejected],
      [0, 1],
      "observation id"
    );
    assert.ok(
      model.findings.some(({ evidence }) =>
        evidence.includes(
          "code review: 1 round; 1 finding re-raised across rounds (R1-F001)."
        )
      ),
      "review ids"
    );
    assert.equal(
      model.invocations[0]?.model,
      "— (reported: gpt-6-sol)",
      "model and reported-model keys"
    );
    assert.deepEqual(
      model.tokensByStage.map((row) => [row.model, valueOf(row.input)]),
      [["—", 10]],
      "usage.models keys drop the per-model split"
    );
    assert.ok(
      JSON.stringify(model.provenance.config).includes('"model":"—"'),
      "config strings"
    );
  }

  const names = [
    "gemini-3.8-flash",
    "gpt-6.1-sol",
    "opencode-go/muse-spark-1.3-contributor",
    "claude-opus-5-5",
  ];

  const { model } = renderDiagnostics([
    facts({
      provenance: [
        {
          config: {
            reasoning: {
              codex: {
                targets: names.map((name) => ({ low: { model: name } })),
              },
            },
          },
        },
      ],
      invocations: names.map((name) =>
        invocation({
          model: name,
          reportedModels: [name],
          usage: {
            input: 10,
            output: 1,
            models: { [name]: { input: 10, output: 1 } },
          },
        })
      ),
    }),
  ]);

  const report = model;
  assert.deepEqual(
    report.invocations.map((row) => row.model),
    names
  );
  assert.deepEqual(
    report.tokensByStage.map((row) => row.model).toSorted(),
    names.toSorted()
  );

  for (const name of names) {
    assert.ok(
      JSON.stringify(model.provenance.config).includes(`"model":"${name}"`),
      `config ${name}`
    );
  }
});

test("diagnostics report: never holds resume objective or absolute paths", () => {
  const run = sanitizeFacts({
    ...facts(),
    retroState: "collected",
    objective: "objective-canary",
    argument: "argument-canary",
    sessionPath: "C:/sessions/canary",
    provenance: [
      {
        version: "/opt/canary",
        config: {
          diagnostics: true,
          "canary-key": "value",
          phases: { "plan-review": { only: [String.raw`C:\canary`] } },
        },
      },
    ],
    phases: [
      {
        key: "review",
        name: "canary phase",
        outcome: "complete",
        wallMs: 1000,
      },
    ],
    hostGaps: [{ await: "/canary", ms: 1000 }],
    invocations: [
      {
        ...invocation({
          model: "/Users/canary/model",
          reportedModels: ["C:/canary"],
        }),
        resume: "resume-canary",
        sessionId: "canary-session",
        stdoutPath: "C:/canary/out",
      },
    ],
    reviews: [
      reviewRow({
        phase: "review",
        round: 1,
        reraised: ["C:/canary", "F1"],
        accepted: 0,
        rejected: 1,
      }),
    ],
    rejectedEvents: [
      { eventType: "RULINGS", reason: "bad path /Users/canary/repo/file.ts" },
      { eventType: "canary", reason: "ok" },
    ],
    observations: [
      observation({ evidence: "canary at /home/canary/x" }),
      observation({ id: "o2", component: "canary.ts" }),
      { ...observation({ id: "o3" }), extra: "canary-extra" },
    ],
  });

  const { model, output } = scanned([run]);
  assert.doesNotMatch(output, /canary/iu);
  assert.doesNotMatch(output, /host event/u);
  assert.deepEqual(
    [model.provenance.retro.accepted, model.provenance.retro.rejected],
    [1, 2]
  );
});

test("the gate drops a malformed rebuild tally and keeps its row", () => {
  const row = {
    stage: "plan",
    role: "host",
    model: "m",
    effort: null,
    input: 10,
    output: 2,
  };

  const rows = sanitizeFacts({
    ...EMPTY_RUN,
    hostUsages: [
      {
        platform: "claude",
        rows: [
          {
            ...row,
            rebuilds: { count: 1, longestWaitMs: 5, bands: { le9k: {} } },
          },
          { ...row, rebuilds: { count: -1, longestWaitMs: 5, bands: {} } },
          row,
        ],
      },
    ],
  }).hostUsages?.[0]?.rows;

  assert.equal(rows?.length, 3);
  assert.ok(rows.every((r) => !("rebuilds" in r)));
});

test("host rows preserve totals and notes, scrub labels, and surface unavailability", () => {
  const run = facts({
    hostUsages: [
      {
        platform: "claude",
        rows: [
          {
            stage: "plan",
            role: "host",
            model: "m",
            effort: null,
            input: 10,
            output: 2,
            cacheRead: 5,
            cacheWrite: 2,
            reasoning: 4,
          },
          {
            stage: "plan",
            role: "subagent",
            model: "m",
            effort: null,
            input: 20,
            output: 3,
          },
        ],
        notes: {
          host: { "unparsed lines": 2 },
          subagent: { "read budget reached": 1 },
        },
      },
    ],
    invocations: [
      invocation({ platform: "claude", usage: { input: 7, output: 1 } }),
    ],
  });

  Reflect.set(
    defined(defined(run.hostUsages?.[0]).rows[0]),
    "text",
    "secret transcript"
  );
  const { model, output } = scanned([run]);
  const [claude] = model.tokensByPlatform;

  assert.deepEqual(
    [
      claude?.platform,
      claude?.input,
      claude?.cacheRead,
      claude?.cacheWrite,
      claude?.output,
      claude?.reasoning,
      claude?.coverage,
    ],
    [
      "claude",
      exact(37),
      exact(5),
      exact(2),
      exact(6),
      exact(4),
      "host measured (unparsed lines 2) · subagents measured (read budget reached 1) · delegates 1/1 measured",
    ]
  );

  const rowOf = (role: string) =>
    defined(model.tokensByStage.find((row) => row.role === role));

  const host = rowOf("host");
  assert.deepEqual(
    [host.stage, host.model, host.input, host.cacheRead, host.cacheWrite],
    ["plan", "m", exact(10), exact(5), exact(2)]
  );
  assert.deepEqual([host.output, host.reasoning], [exact(2), exact(4)]);

  const subagent = rowOf("subagent");
  assert.deepEqual(
    [subagent.input, subagent.output, subagent.cacheRead],
    [exact(20), exact(3), UNAVAILABLE]
  );

  const delegate = rowOf("delegate");
  assert.deepEqual(
    [delegate.model, delegate.input, delegate.output, delegate.coverage],
    ["gpt-6-sol (configured)", exact(7), exact(1), "1/1 measured"]
  );
  assert.doesNotMatch(output, /secret transcript/u);

  // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
  const invalidUsage = {
    platform: "claude",
    rows: [
      {
        stage: "plan",
        role: "host",
        model: "C:/private/path",
        effort: "C:/private",
        input: 4,
        output: 1,
      },
    ],
    unavailable: "read-error:EACCES",
    notes: { subagent: { "unreadable files": 2 } },
  } as HostUsageFacts;

  const sanitized = scanned([
    facts({ hostUsages: [invalidUsage], invocations: [] }),
  ]);

  const [scrubbed] = sanitized.model.tokensByStage;
  assert.deepEqual(
    [
      scrubbed?.model,
      scrubbed && textCell(scrubbed.effort),
      scrubbed?.input,
      scrubbed?.output,
    ],
    ["—", "—", exact(4), exact(1)]
  );

  const { coverage } = defined(sanitized.model.tokensByPlatform[0]);
  assert.match(coverage, /host unavailable: read-error:EACCES/u);
  assert.match(coverage, /subagents not measured \(unreadable files 2\)/u);
  assert.doesNotMatch(sanitized.output, /C:\/private/u);
});

test("Codex delegates keep their own platform under a Claude host", () => {
  const report = reportOf([
    facts({
      hostUsages: [
        {
          platform: "claude",
          rows: [
            {
              stage: "plan",
              role: "host",
              model: "claude-model",
              effort: null,
              input: 10,
              output: 2,
            },
          ],
        },
      ],
      invocations: [
        invocation({ platform: "claude", usage: { input: 3, output: 1 } }),
        invocation({ platform: "codex", usage: { input: 7, output: 4 } }),
      ],
    }),
  ]);

  assert.deepEqual(
    report.tokensByPlatform
      .map((row) => [
        row.platform,
        valueOf(row.input),
        valueOf(row.output),
        row.coverage,
      ])
      .toSorted(byText),
    [
      ["claude", 13, 3, "host measured · delegates 1/1 measured"],
      ["codex", 7, 4, "delegates 1/1 measured"],
    ]
  );

  const codex = defined(
    report.tokensByStage.find((row) => row.platform === "codex")
  );

  assert.deepEqual(
    [codex.role, codex.model, codex.input, codex.output],
    ["delegate", "gpt-6-sol (configured)", exact(7), exact(4)]
  );
});

test("host platform edges hold adapter coverage or explicit unavailability", () => {
  const [missing] = reportOf([
    facts({
      hostUsages: [{ platform: null, rows: [], unavailable: "no adapter" }],
      invocations: [],
    }),
  ]).tokensByPlatform;

  assert.equal(missing?.platform, "—");
  assert.equal(missing?.coverage, "host unavailable: no adapter");
  assert.deepEqual(missing?.input, UNAVAILABLE);

  const onlyFs = {
    list: () => [],
    stat: () => null,
    read: () => Buffer.alloc(0),
    decompress: null,
    readDb: missingDb,
  };

  const hostUsage = readHostUsage(
    "agy",
    {
      startMs: 0,
      endMs: 10,
      home: "unused",
      env: () => "thread",
      stages: [{ stage: "plan", atMs: 0 }],
    },
    onlyFs,
    {
      agy: {
        read: () => ({
          calls: [
            {
              role: "host",
              model: "stub-model",
              effort: null,
              depth: 0,
              atMs: 0,
              input: 17,
              output: 4,
              cacheRead: 2,
            },
          ],
        }),
      },
    }
  );

  const covered = reportOf([
    facts({ hostUsages: [hostUsage], invocations: [] }),
  ]);

  const [platform] = covered.tokensByPlatform;
  assert.deepEqual(
    [
      platform?.platform,
      platform?.input,
      platform?.cacheRead,
      platform?.output,
    ],
    ["agy", exact(17), exact(2), exact(4)]
  );
  assert.equal(platform?.coverage, "host measured");

  const [row] = covered.tokensByStage;
  assert.deepEqual(
    [row?.stage, row?.role, row?.model, row?.input],
    ["plan", "host", "stub-model", exact(17)]
  );
});

const step = (name: string, outcome: string, extra: JsonObject = {}) => ({
  step: name,
  elapsedMs: 120,
  budgetMs: 5000,
  outcome,
  ...extra,
});

test("diagnostics report names each lifecycle step outcome and keeps raw details out", () => {
  const hostile = {
    ...bare({ outcome: "timeout" }),
    lifecycleSteps: [
      step("debug-config", "timeout"),
      step("prepare", "failed", { detail: "/home/me/.config/opencode" }),
      step("teardown", "unconfirmed"),
    ],
  };

  const { model, output } = scanned([
    sanitizeFacts({ ...facts(), invocations: [hostile] }),
  ]);

  assert.match(
    defined(model.invocations[0]).outcome,
    /lifecycle debug-config timeout 120\/5000 ms, teardown unconfirmed 120\/5000 ms/u
  );
  assert.doesNotMatch(output, /prepare failed|home\/me|opencode/u);
});

const cli = (startMs: number, endMs?: number) => ({
  surface: "cli" as const,
  startMs,
  ...(!(endMs === undefined) && { endMs }),
});

const timedSlot = (slot: string, ...attempts: unknown[]) => ({
  slot,
  attempts,
});

test("a host response model with a locator never reaches the report", () => {
  const { model, output } = scanned([
    facts({
      hostUsages: [
        {
          platform: "claude",
          rows: [],
          responses: [
            {
              stage: "plan",
              role: "host",
              agent: "host-1",
              basis: "claude-assistant-message",
              coverage: "complete",
              observed: 1,
              models: {
                "https://example.com/m#high": { input: 100, output: 5 },
              },
            },
          ],
        },
      ],
    }),
  ]);

  const row = defined(
    model.agents.responseRows.find(({ agent }) => textCell(agent) === "host-1")
  );

  assert.deepEqual([row.stage, row.role], ["plan", "host"]);
  assert.equal(textCell(row.model), "—", "the locator model is withheld");
  assert.doesNotMatch(output, /example\.com/u);
});

test("review timing keeps unknown slots and limits CLI spans to launched attempts", () => {
  const timing = [
    {
      review: "review-1234567890abcdef",
      round: 1,
      slots: [
        { slot: "codex[0]", attempts: [{ startMs: 0, endMs: 100 }] },
        { slot: "claude[0]", attempts: [{ startMs: 90, endMs: 110 }] },
      ],
    },
  ];

  const measured = scanned([facts({ roundTiming: timing })]);
  assert.equal(
    timingSlot(measured.model.roundTiming, "codex[0]").review,
    "review"
  );
  assert.equal(
    timingSlot(measured.model.roundTiming, "claude[0]").critical,
    true
  );
  assert.doesNotMatch(measured.output, /review-1234567890abcdef/u);

  const unknown = reportOf([
    sanitizeFacts({
      ...facts(),
      roundTiming: [
        {
          ...timing[0],
          slots: [
            ...defined(timing[0]).slots,
            { slot: "native[0]", attempts: [] },
          ],
        },
      ],
    }),
  ]).roundTiming;

  const critical = timingSlot(unknown, "claude[0]");
  assert.deepEqual([critical.critical, critical.lowerBound], [true, true]);
  assert.equal(
    textCell(timingSlot(unknown, "native[0]").unmeasured),
    "not launched"
  );

  const review = "review-1234567890abcdef";

  const native = { surface: "native" as const };
  const empty = { slot: "empty[0]", attempts: [] };
  const nativeOnly = { slot: "native[0]", attempts: [native] };
  const prior = { slot: "codex[0]", attempts: [cli(1000, 2500), native] };
  const last = { slot: "native[1]", attempts: [cli(6000, 8000)] };

  const report = reportOf([
    facts({
      roundTiming: [
        { review, round: 1, slots: [prior, empty, nativeOnly, last] },
        {
          review,
          round: 2,
          slots: [prior, { ...last, attempts: [cli(6000)] }],
        },
        { review, round: 3, slots: [empty, nativeOnly] },
        {
          review,
          round: 4,
          slots: [
            prior,
            { ...last, attempts: [{ startMs: 6000, endMs: 8000 }] },
          ],
        },
      ],
    }),
  ]);

  const [first] = report.reviewHealth.roundRows;
  assert.deepEqual([first?.wallMs, first?.lowerBound], [exact(7000), true]);
  assert.equal(
    textCell(timingSlot(report.roundTiming, "empty[0]").unmeasured),
    "not launched"
  );
  assert.equal(
    textCell(timingSlot(report.roundTiming, "native[0]").unmeasured),
    "native without timing"
  );
});

test("review timing includes retry gaps, ties and invalid endpoints", () => {
  const rounds = [
    {
      review: "review-1234567890abcdef",
      round: 1,
      slots: [
        timedSlot(
          "a[0]",
          { startMs: 0, endMs: 1000 },
          { startMs: 3000, endMs: 5000 }
        ),
        timedSlot("b[0]", { startMs: 4000, endMs: 5000 }),
      ],
    },
    {
      review: "review-1234567890abcdef",
      round: 2,
      slots: [
        timedSlot(
          "a[0]",
          { startMs: 0, endMs: 1000 },
          { startMs: 3000, endMs: 2000 }
        ),
        timedSlot("b[0]", { startMs: 0, endMs: 5000 }),
      ],
    },
    {
      review: "review-1234567890abcdef",
      round: 3,
      slots: [timedSlot("native[0]"), timedSlot("a[0]", { startMs: 1 })],
    },
  ];

  const { roundTiming } = reportOf([
    sanitizeFacts({ ...facts(), roundTiming: rounds }),
  ]);

  const cellsOf = (round: number, slot: string) => {
    const row = defined(
      roundTiming.find((r) => r.round === round && r.slot === slot)
    );

    return [
      valueOf(row.startOffsetMs),
      valueOf(row.wallMs),
      valueOf(row.slackMs),
      row.critical,
    ];
  };

  assert.deepEqual(cellsOf(1, "a[0]"), [0, 5000, 0, true]);
  assert.deepEqual(cellsOf(1, "b[0]"), [4000, 1000, 0, false]);
  // An invalid retry endpoint leaves the slot to its valid attempt.
  assert.deepEqual(cellsOf(2, "a[0]"), [0, 1000, 4000, false]);
  assert.deepEqual(cellsOf(3, "native[0]").slice(0, 2), [undefined, undefined]);
  assert.equal(roundTiming.filter((row) => row.critical).length, 2);
});

test("review timing rejects nonopaque identities and invalid endpoints", () => {
  const { model, output } = scanned([
    facts({
      roundTiming: [
        {
          review: "private/path",
          round: 1,
          slots: [{ slot: "a[0]", attempts: [{ startMs: 0, endMs: 1 }] }],
        },
        {
          review: "review-1234567890abcdef",
          round: 2,
          slots: [{ slot: "a[0]", attempts: [{ startMs: -1, endMs: 5 }] }],
        },
      ],
    }),
  ]);

  assert.doesNotMatch(output, /private\/path/u);
  assert.deepEqual(
    model.roundTiming.map((row) => [
      row.review,
      row.round,
      row.slot,
      row.startOffsetMs,
      row.wallMs,
    ]),
    [["review", 2, "a[0]", UNAVAILABLE, UNAVAILABLE]]
  );
});

test("review timing keeps malformed slots and attempts unknown without leaking names", () => {
  const { model, output } = scanned([
    sanitizeFacts({
      ...facts(),
      roundTiming: [
        {
          review: "review-1234567890abcdef",
          round: 1,
          slots: [
            { slot: "private/path", attempts: [{ startMs: 0, endMs: 3 }] },
            { slot: "a[0]", attempts: [{ startMs: 0, endMs: 4 }, null] },
            null,
            { slot: "b[0]", attempts: [{ startMs: 0, endMs: 5 }] },
          ],
        },
      ],
    }),
  ]);

  assert.doesNotMatch(output, /private\/path/u);
  assert.equal(
    model.roundTiming.filter(
      (row) => textCell(row.unmeasured) === "not launched"
    ).length,
    2
  );

  const slotOf = (slot: string) =>
    defined(model.roundTiming.find((row) => row.slot === slot));

  assert.deepEqual(
    [slotOf("a[0]").wallMs, slotOf("a[0]").critical],
    [exact(4), false]
  );
  assert.deepEqual(
    [slotOf("b[0]").critical, slotOf("b[0]").lowerBound],
    [true, true]
  );
});

test("round workload holds observed calls and keeps unavailable cells unavailable", () => {
  const review = "review-1234567890abcdef";

  const { model } = renderDiagnostics([
    facts({
      roundWorkload: [
        {
          review,
          round: 1,
          calls: {
            total: 9,
            phases: [
              { key: "ledger-append", count: 4 },
              { key: "lint-run", count: 3 },
              { key: "brief-explorer", count: 1 },
              { key: "review-run-plan", count: 1 },
            ],
          },
          hostTokens: 8_214_330,
        },
        {
          review,
          kind: "plan",
          round: 2,
          calls: { total: 1, phases: [{ key: "review-run-plan", count: 1 }] },
          hostTokens: 2_901_550,
        },
        { review, round: 3 },
        {
          review,
          round: 4,
          calls: { total: 1, phases: [{ key: "review-run-plan", count: 1 }] },
        },
      ],
    }),
  ]);

  const report = model;

  assert.deepEqual(
    report.roundWorkload.map((row) => [
      row.round,
      valueOf(row.callsTotal),
      valueOf(row.hostTokens),
    ]),
    [
      [1, 9, 8_214_330],
      [2, 1, 2_901_550],
      [3, undefined, undefined],
      [4, 1, undefined],
    ]
  );
  assert.equal(report.provenance.collection.storageFailed, 0);
});

test("round workload counts storage failures and holds no rows without review rounds", () => {
  const review = "review-1234567890abcdef";

  const failed = reportOf([
    facts({
      roundWorkload: [
        {
          review,
          round: 1,
          calls: { total: 1, phases: [{ key: "lint-run", count: 1 }] },
        },
      ],
      collection: { ...EMPTY_RUN.collection, partial: 2, storageFailed: 2 },
    }),
  ]);

  assert.equal(failed.provenance.collection.storageFailed, 2);
  assert.deepEqual(reportOf([facts({})]).roundWorkload, []);
  assert.deepEqual(reportOf([facts({ roundWorkload: [] })]).roundWorkload, []);
});

test("round workload survives sanitizing and drops malformed rows, keys, and fields", () => {
  const review = "review-1234567890abcdef";

  const clean = sanitizeFacts({
    ...facts(),
    roundWorkload: [
      {
        review,
        round: 1,
        calls: {
          total: 2,
          phases: [
            { key: "lint-run", count: 2 },
            { key: "Bad Key", count: 1 },
          ],
        },
        hostTokens: 40,
        secret: "/private/path",
      },
      { review: "plan-x", round: 1, calls: { total: 1, phases: [] } },
      { review, round: 2 },
    ],
  });

  assert.deepEqual(clean.roundWorkload, [
    {
      review,
      round: 1,
      calls: { total: 2, phases: [{ key: "lint-run", count: 2 }] },
      hostTokens: 40,
    },
    { review, round: 2 },
  ]);
});

test("the render path keeps allowlisted host response facts and removes raw identities", () => {
  const response = {
    stage: "plan",
    role: "host",
    agent: "host-1",
    basis: "claude-assistant-message",
    coverage: "complete",
    observed: 2,
    uncachedInput: 18,
  } as const;

  const hostUsage = {
    platform: "claude",
    rows: [
      {
        stage: "plan",
        role: "host",
        model: "fixture-model",
        effort: null,
        input: 18,
        output: 2,
      },
    ],
    responses: [
      { ...response, actor: "private-thread", raw: "secret transcript" },
      { ...response, agent: "private-thread" },
      { ...response, coverage: "partial", observed: -1 },
      { ...response, basis: "unverified-withFields" },
      {
        ...response,
        stage: "unattributed",
        role: "subagent",
        agent: undefined,
        coverage: "unknown",
        observed: undefined,
        uncachedInput: undefined,
      },
    ],
  };

  const run = sanitizeFacts({
    ...facts(),
    hostUsages: [hostUsage],
    invocations: [],
  });

  const clean = sanitizeFacts(run);
  assert.deepEqual(clean.hostUsages?.[0]?.responses, [
    response,
    {
      stage: "unattributed",
      role: "subagent",
      basis: "claude-assistant-message",
      coverage: "unknown",
    },
  ]);
  assert.deepEqual(
    sanitizeFacts(clean).hostUsages?.[0]?.responses,
    clean.hostUsages?.[0]?.responses
  );
  const { model, output } = scanned([run]);
  assert.equal(model.tokensByStage[0]?.model, "fixture-model");
  assert.doesNotMatch(
    output,
    /private-thread|secret transcript|unverified-withFields/u
  );
  assert.equal(
    sanitizeFacts(facts({ hostUsages: [{ platform: "claude", rows: [] }] }))
      .hostUsages?.[0]?.responses,
    undefined
  );
});

test("response rows reconcile matched input while retaining partial and zero evidence", () => {
  const basis = "claude-assistant-message" as const;

  const { model, output } = scanned([
    facts({
      hostUsages: [
        {
          platform: "claude",
          rows: [],
          responses: [
            {
              stage: "plan",
              role: "host",
              agent: "host-1",
              basis,
              coverage: "partial",
              observed: 2,
              uncachedInput: 21,
            },
            {
              stage: "plan",
              role: "host",
              basis,
              coverage: "partial",
              observed: 1,
            },
            {
              stage: "plan review",
              role: "host",
              agent: "host-1",
              basis,
              coverage: "complete",
              observed: 1,
              uncachedInput: 80,
            },
          ],
        },
      ],
      invocations: [
        invocation({
          responses: [
            {
              stage: "code review",
              role: "delegate",
              agent: "delegate-0123456789abcdef",
              basis,
              coverage: "complete",
              observed: 0,
              uncachedInput: 0,
            },
          ],
        }),
        invocation({
          responses: [
            {
              stage: "code review",
              role: "delegate",
              agent: "delegate-fedcba9876543210",
              basis,
              coverage: "complete",
              observed: 2,
              uncachedInput: 10,
            },
          ],
        }),
        invocation(),
      ],
    }),
  ]);

  const totalOf = (stage: string, role: string) =>
    defined(
      model.contextEfficiency.find(
        (row) => row.stage === stage && row.role === role
      )
    );

  assert.deepEqual(matchedCells(totalOf("plan", "host")), [
    basis,
    3,
    "partial",
    2,
    21,
    10.5,
  ]);

  const agentOf = (stage: string, agent: string) =>
    defined(
      model.agents.responseRows.find(
        (row) => row.stage === stage && textCell(row.agent) === agent
      )
    );

  assert.deepEqual(matchedCells(agentOf("plan review", "host-1")), [
    basis,
    1,
    "complete",
    1,
    80,
    80,
  ]);

  const zero = agentOf("code review", "delegate-1");
  assert.deepEqual(matchedCells(zero), [basis, 0, "complete", 0, 0, undefined]);
  assert.deepEqual([zero.role, zero.dispatchRole], ["delegate", "unknown"]);
  assert.notEqual(zero.model.state, "value");

  assert.ok(
    model.contextEfficiency.some(
      (row) => row.role === "delegate" && row.basis === "unavailable"
    ),
    "a launch without response evidence keeps its row"
  );
  assert.doesNotMatch(
    output,
    /delegate-0123456789abcdef|delegate-fedcba9876543210/u
  );
});

test("each run retains its own bounded response aliases", () => {
  const invocations = Array.from({ length: 33 }, (_, index) =>
    invocation({
      responses: [
        {
          stage: "code review",
          role: "delegate",
          agent: `delegate-${index.toString(16).padStart(16, "0")}`,
          basis: "claude-assistant-message",
          coverage: "complete",
          observed: 1,
          uncachedInput: 2,
        },
      ],
    })
  );

  const returning = invocation({
    responses: [
      {
        ...defined(defined(defined(invocations[0]).responses)[0]),
        stage: "plan review",
      },
    ],
  });

  const run = facts({ invocations: [...invocations, returning] });
  const { agents, contextEfficiency } = reportOf([run, run]);

  const names = (stage: string) =>
    agents.responseRows.flatMap((row) =>
      row.stage === stage && row.agent.state === "value"
        ? [row.agent.value]
        : []
    );

  for (const ordinal of [1, 2]) {
    assert.equal(
      names("code review").filter((name) =>
        name.startsWith(`run ${ordinal} delegate-`)
      ).length,
      32
    );
    assert.ok(names("plan review").includes(`run ${ordinal} delegate-1`));
  }

  const folded = agents.responseRows.find((row) => row.agent.state !== "value");

  assert.deepEqual(
    [
      folded?.dispatchRole,
      folded?.observed,
      folded?.coverage,
      folded?.matchedObserved,
      folded?.matchedUncachedInput,
    ],
    ["unknown", exact(2), "partial", exact(2), exact(4)]
  );

  const total = defined(
    contextEfficiency.find(
      (row) => row.stage === "code review" && row.role === "delegate"
    )
  );

  assert.deepEqual(
    [total.observed, total.matchedObserved, total.matchedUncachedInput],
    [exact(66), exact(66), exact(132)]
  );
});

// SECTION: 3-tier executive layout, unified turns, Unicode bars, and compaction

const testPricer = () =>
  resolvePricing(
    {
      asOf: "2026-11-23",
      source: ["test"],
      models: {
        "gpt-6-sol": {
          rates: { input: 2, output: 10, cacheRead: 0.2, cacheWrite5m: 2.5 },
        },
        "claude-opus-5-5": {
          rates: { input: 15, output: 75, cacheRead: 1.5, cacheWrite5m: 18.75 },
        },
        "claude-haiku-5": {
          rates: {
            input: 0.25,
            output: 1.25,
            cacheRead: 0.025,
            cacheWrite5m: 0.3,
          },
        },
        "bounded-model": {
          rates: { input: 1, output: 5, cacheRead: 0.1 },
          tiers: [
            {
              abovePromptTokens: 1000,
              rates: { input: 3, output: 15, cacheRead: 0.3 },
            },
          ],
        },
      },
    },
    undefined
  );

const multiRoundFixture = () => {
  const review = "review-1234567890abcdef";

  return facts({
    startedAt: "2026-11-23T12:00:00Z",
    hosts: ["claude"],
    relaunches: 1,
    phases: [
      {
        key: "plan",
        name: "plan",
        outcome: "complete",
        wallMs: 120_000,
      },
      {
        key: "plan-review",
        name: "plan review",
        outcome: "complete",
        wallMs: 180_000,
      },
      {
        key: "implementation",
        name: "implementation",
        outcome: "complete",
        wallMs: 300_000,
      },
      {
        key: review,
        name: "code review",
        outcome: "complete",
        wallMs: 240_000,
      },
      { key: "delegate", name: "delegate", outcome: "complete", wallMs: 400 },
    ],
    hostUsages: [
      {
        platform: "claude",
        userTurns: 6,
        userTurnsByStage: {
          plan: 2,
          "plan review": 1,
          implementation: 2,
          "code review": 1,
        },
        subagentCount: 2,
        maxSubagentDepth: 2,
        rows: [
          {
            stage: "plan",
            phase: "plan",
            role: "host",
            model: "claude-opus-5-5",
            effort: "high",
            input: 50_000,
            cacheRead: 200_000,
            output: 4000,
            turns: 5,
            toolCalls: 8,
            toolTurns: 4,
          },
          {
            stage: "implementation",
            phase: "implementation",
            role: "host",
            model: "claude-opus-5-5",
            effort: "high",
            input: 80_000,
            cacheRead: 400_000,
            output: 10_000,
            turns: 10,
            toolCalls: 20,
            toolTurns: 8,
          },
          {
            stage: "implementation",
            phase: "implementation",
            role: "subagent",
            model: "claude-haiku-5",
            effort: null,
            input: 40_000,
            cacheRead: 100_000,
            output: 3000,
            turns: 8,
            toolCalls: 12,
            toolTurns: 6,
            maxDepth: 2,
          },
        ],
        responses: [
          {
            stage: "plan",
            role: "host",
            agent: "host-1",
            basis: "claude-assistant-message",
            coverage: "complete",
            observed: 5,
            uncachedInput: 50_000,
            toolCalls: 8,
            toolTurns: 4,
          },
          {
            stage: "implementation",
            role: "host",
            agent: "host-1",
            basis: "claude-assistant-message",
            coverage: "complete",
            observed: 10,
            uncachedInput: 80_000,
            toolCalls: 20,
            toolTurns: 8,
          },
          {
            stage: "implementation",
            role: "subagent",
            agent: "subagent-1",
            basis: "claude-assistant-message",
            coverage: "complete",
            observed: 8,
            uncachedInput: 40_000,
            toolCalls: 12,
            toolTurns: 6,
          },
        ],
      },
    ],
    invocations: [
      invocation({
        reviewRound: 1,
        phase: "plan-review",
        platform: "codex",
        model: "gpt-6-sol",
        reportedModels: ["gpt-6-sol"],
        effort: "medium",
        usageSource: "session",
        usage: {
          input: 20_000,
          cacheRead: 60_000,
          output: 2000,
          turns: 4,
          toolCalls: 6,
          toolTurns: 3,
          models: {
            "gpt-6-sol": {
              input: 20_000,
              cacheRead: 60_000,
              output: 2000,
              turns: 4,
              toolCalls: 6,
              toolTurns: 3,
            },
          },
        },
        responses: [
          {
            stage: "plan review",
            role: "delegate",
            agent: "delegate-1111222233334444",
            basis: "codex-token-count",
            coverage: "complete",
            observed: 4,
            uncachedInput: 20_000,
            toolCalls: 6,
            toolTurns: 3,
          },
        ],
        subject: "1111222233334444",
        attempt: 1,
        slot: "codex[0]",
      }),
      invocation({
        reviewRound: 1,
        phase: review,
        platform: "codex",
        model: "gpt-6-sol",
        reportedModels: ["gpt-6-sol"],
        effort: "medium",
        usageSource: "session",
        wrapUp: true,
        usage: {
          input: 30_000,
          cacheRead: 90_000,
          output: 3000,
          turns: 5,
          toolCalls: 7,
          toolTurns: 4,
          models: {
            "gpt-6-sol": {
              input: 30_000,
              cacheRead: 90_000,
              output: 3000,
              turns: 5,
              toolCalls: 7,
              toolTurns: 4,
            },
          },
        },
        responses: [
          {
            stage: "code review",
            role: "delegate",
            agent: "delegate-2222333344445555",
            basis: "codex-token-count",
            coverage: "complete",
            observed: 5,
            uncachedInput: 30_000,
            toolCalls: 7,
            toolTurns: 4,
          },
        ],
        subject: "2222333344445555",
        attempt: 1,
        slot: "codex[0]",
      }),
    ],
    reviews: [
      reviewRow({
        phase: "plan-review",
        round: 1,
        accepted: 2,
        rejected: 1,
        recurring: 0,
      }),
      reviewRow({
        phase: review,
        round: 1,
        accepted: 3,
        rejected: 0,
        recurring: 0,
      }),
    ],
    roundTiming: [
      {
        review: "review-aaaa111122223333",
        round: 1,
        slots: [
          {
            slot: "codex[0]",
            attempts: [{ surface: "cli", startMs: 1000, endMs: 41_000 }],
          },
        ],
      },
      {
        review,
        round: 1,
        slots: [
          {
            slot: "codex[0]",
            attempts: [{ surface: "cli", startMs: 50_000, endMs: 110_000 }],
          },
        ],
      },
    ],
    roundWorkload: [
      {
        review: "review-aaaa111122223333",
        kind: "plan",
        round: 1,
        calls: { total: 3, phases: [{ key: "review-run-plan", count: 1 }] },
        hostTokens: 120_000,
        hostTurns: 4,
        reviewerTurns: 4,
      },
      {
        review,
        kind: "code",
        round: 1,
        calls: { total: 4, phases: [{ key: "review-run-code", count: 1 }] },
        hostTokens: 180_000,
        hostTurns: 5,
        reviewerTurns: 5,
      },
    ],
    ...yieldFacts([
      {
        row: {
          platform: "codex",
          model: "gpt-6-sol",
          effort: "medium",
        },
        issues: [
          ["MUST", "accepted"],
          ["MUST", "accepted"],
          ["SHOULD", "accepted"],
          ["SHOULD", "accepted"],
          ["SHOULD", "accepted"],
          ["CONSIDER", "rejected"],
        ],
      },
    ]),
    yieldIssues: { distinct: 6, unresolved: 0 },
  });
};

test("each delegate model has its own cost driver, with its own launches, cost and turns", () => {
  const { costDrivers, summary } = reportOf(
    [
      facts({
        invocations: ["claude-opus-5-5", "claude-haiku-5-5"].flatMap((model) =>
          [1, 2].map(() =>
            invocation({
              model,
              usageSource: "session",
              usage: { input: 1_000_000, output: 0, turns: 3 },
            })
          )
        ),
      }),
    ],
    testPricer()
  );

  assert.deepEqual(
    costDrivers.map((driver) => [
      driver.models.map(({ model }) => model),
      valueOf(driver.launches),
      valueOf(driver.llmTurns),
    ]),
    [
      [["claude-opus-5-5"], 2, 6],
      [["claude-haiku-5-5"], 2, 6],
    ]
  );
  assert.deepEqual(summary.largestCost.cost, costDrivers[0]?.cost);
});

test("a stage costs zero for a kind of agent that did not run and is unavailable where usage is missing", () => {
  const delegateOnly = facts({
    invocations: [
      invocation({
        usageSource: "session",
        usage: { input: 1_000_000, output: 0, turns: 1 },
      }),
    ],
  });

  assert.deepEqual(stageOfRun(writerRun(["subagent-1"])).delegateCost, {
    low: 0,
    high: 0,
  });

  const { hostCost, subagentCost } = stageOfRun(delegateOnly);
  assert.deepEqual([hostCost, subagentCost], [UNAVAILABLE, UNAVAILABLE]);
});

test("cache hit is partial for a delegate role with an unmeasured launch and for a subagent role gap", () => {
  const delegate = delegateRoleOf(
    reportOf([
      facts({
        invocations: [
          invocation({
            usageSource: "session",
            usage: { input: 1000, cacheRead: 1000, output: 100, turns: 2 },
          }),
          bare(),
        ],
      }),
    ])
  );

  assert.deepEqual(delegate.tokens, exact(2100));
  assert.deepEqual(delegate.cacheHit, {
    state: "exact",
    value: 0.5,
    partial: true,
  });

  const subagent = roleOf(
    reportOf([
      facts({
        hostUsages: [
          {
            platform: "claude",
            userTurns: 1,
            userTurnsByStage: { "code review": 1 },
            notes: { subagent: { "unparsed lines": 1 } },
            rows: [
              {
                stage: "code review",
                role: "subagent",
                model: "claude-opus-5-5",
                effort: null,
                input: 1000,
                cacheRead: 500,
                output: 100,
                turns: 2,
              },
            ],
          },
        ],
      }),
    ]),
    "subagent"
  );

  assert.deepEqual(subagent.tokens, exact(1600));
  assert.deepEqual(subagent.cacheHit, {
    state: "exact",
    value: 1 / 3,
    partial: true,
  });
});

test("cost drivers rank by priced cost over token count, and an unpriced model has no cost", () => {
  const { costDrivers } = reportOf(
    [
      facts({
        invocations: [
          invocation({
            platform: "claude",
            model: "claude-opus-5-5",
            usage: { input: 10_000, output: 2000, turns: 3 },
          }),
          invocation({
            platform: "claude",
            model: "claude-haiku-5",
            usage: { input: 200_000, output: 20_000, turns: 5 },
          }),
          invocation({
            platform: "codex",
            model: "gpt-6-sol",
            usage: { input: 1500, output: 100, turns: 1 },
          }),
          invocation({
            platform: "codex",
            model: "gpt-6-sol",
            effort: "low",
            usage: { input: 10, output: 1, turns: 1 },
          }),
          invocation({
            platform: "codex",
            model: "unpriced-model",
            usage: { input: 50_000, output: 1000, turns: 2 },
          }),
        ],
      }),
    ],
    testPricer()
  );

  const indexOf = (model: string) =>
    costDrivers.findIndex((driver) =>
      driver.models.some((used) => used.model === model)
    );

  const opus = indexOf("claude-opus-5-5");
  const haiku = indexOf("claude-haiku-5");
  assert.ok(
    opus !== -1 && opus < haiku,
    "priced cost midpoint ranks opus ahead of higher-token haiku"
  );
  assert.deepEqual(
    defined(costDrivers[indexOf("unpriced-model")]).cost,
    UNAVAILABLE
  );
});

test("review health holds round timing and responder yield, and is empty without a review", () => {
  const pricer = testPricer();

  const empty = reportOf(
    [facts({ reviews: [], roundTiming: [], roundWorkload: [] })],
    pricer
  ).reviewHealth;

  assert.deepEqual(
    [empty.reviews, empty.rounds, empty.roundRows, empty.yields],
    [0, 0, [], []]
  );
  const review = "review-1234567890abcdef";

  const health = reportOf(
    [
      facts({
        invocations: [
          invocation({
            reviewRound: 1,
            usageSource: "session",
            usage: { input: 900, output: 100, turns: 3 },
          }),
        ],
        reviews: [
          reviewRow({ phase: review, round: 1, accepted: 2, rejected: 1 }),
        ],
        roundTiming: [
          {
            review,
            round: 1,
            slots: [
              {
                slot: "codex[0]",
                attempts: [{ surface: "cli", startMs: 0, endMs: 12_000 }],
              },
            ],
          },
        ],
        roundWorkload: [
          {
            review,
            round: 1,
            calls: { total: 3, phases: [] },
            hostTokens: 1000,
            hostTurns: 4,
            reviewerTurns: 3,
            reviewerTurnsUnmeasured: 1,
          },
        ],
        ...yieldFacts([
          {
            row: {
              platform: "codex",
              model: "gpt-6-sol",
              effort: "medium",
            },
            issues: [
              ["MUST", "accepted"],
              ["SHOULD", "accepted"],
              ["CONSIDER", "rejected"],
            ],
          },
        ]),
      }),
    ],
    pricer
  ).reviewHealth;

  assert.deepEqual(health.reviewerTurns, {
    state: "lowerBound",
    value: 3,
    unmeasured: 1,
  });
  assert.equal(health.yields.length, 1);
  assert.deepEqual(
    [health.yieldTotal.unique, health.yieldTotal.raised],
    [3, { MUST: 0, SHOULD: 0, CONSIDER: 0 }]
  );
});

test("delegate-and-child turns reconcile the summary and roles without cost duplication across shared, split, and Codex limited fixtures", () => {
  const pricer = testPricer();

  // Shared model: root delegate + child subagent on gpt-6-sol
  const sharedRender = renderDiagnostics(
    [
      facts({
        invocations: [
          invocation({
            platform: "claude",
            usageSource: "session",
            usage: {
              input: 1000,
              output: 100,
              turns: 3,
              toolCalls: 2,
              toolTurns: 2,
              models: {
                "gpt-6-sol": {
                  input: 1000,
                  output: 100,
                  turns: 3,
                  toolCalls: 2,
                  toolTurns: 2,
                },
              },
            },
            responses: [
              {
                stage: "code review",
                role: "delegate",
                agent: "delegate-1111222233334444",
                basis: "claude-assistant-message",
                coverage: "complete",
                observed: 3,
                uncachedInput: 1000,
                toolCalls: 2,
                toolTurns: 2,
              },
              {
                stage: "code review",
                role: "subagent",
                agent: "delegate-child-1111222233334444",
                basis: "claude-assistant-message",
                coverage: "complete",
                observed: 5,
                uncachedInput: 400,
                toolCalls: 4,
                toolTurns: 3,
              },
            ],
          }),
        ],
      }),
    ],
    pricer
  );

  const shared = sharedRender.model;

  assert.deepEqual(shared.summary.llmTurns, lowerBound(8, 2));
  const child = roleOf(shared, "subagent");
  assert.deepEqual(
    [child.cost, child.tokens, child.cacheHit],
    [UNAVAILABLE, UNAVAILABLE, UNAVAILABLE]
  );
  assert.equal(child.userTurns.state, "notApplicable");
  assert.deepEqual(
    [child.llmTurns, child.toolCalls, child.toolTurns],
    [lowerBound(5, 1), lowerBound(4, 1), lowerBound(3, 1)]
  );
  const delegate = delegateRoleOf(shared);
  assert.equal(delegate.userTurns.state, "notApplicable");
  assert.deepEqual(
    [delegate.llmTurns, delegate.toolCalls, delegate.toolTurns],
    [exact(3), exact(2), exact(2)]
  );

  const [driver] = shared.costDrivers;
  assert.deepEqual(
    [
      driver?.agent,
      driver?.dispatchRoles,
      driver?.tiers,
      driver?.platform,
      driver?.models.map(({ model, effort }) => `${model} ${effort}`),
      driver?.stages,
    ],
    [
      "delegate ×1",
      ["unknown"],
      ["reasoning"],
      "claude",
      ["gpt-6-sol medium"],
      [{ stage: "code review", share: exact(100) }],
    ]
  );
  // The model holds no readable name for a delegate driver.
  assert.match(
    sharedRender.text,
    /Unidentified helper on claude, gpt-6-sol medium, 1 delegate launch/u
  );

  // Root-A / Child-B different models: root gpt-6-sol, child-only claude-haiku-5 with known-zero root turns
  const split = reportOf(
    [
      facts({
        invocations: [
          invocation({
            platform: "claude",
            usageSource: "session",
            usage: {
              input: 1500,
              output: 150,
              turns: 3,
              toolCalls: 2,
              toolTurns: 2,
              models: {
                "gpt-6-sol": {
                  input: 1000,
                  output: 100,
                  turns: 3,
                  toolCalls: 2,
                  toolTurns: 2,
                },
                "claude-haiku-5": {
                  input: 500,
                  output: 50,
                  turns: 0,
                  toolCalls: 0,
                  toolTurns: 0,
                },
              },
            },
            responses: [
              {
                stage: "code review",
                role: "delegate",
                agent: "delegate-1111222233334444",
                basis: "claude-assistant-message",
                coverage: "complete",
                observed: 3,
                uncachedInput: 1000,
                toolCalls: 2,
                toolTurns: 2,
              },
              {
                stage: "code review",
                role: "subagent",
                agent: "delegate-child-2222333344445555",
                basis: "claude-assistant-message",
                coverage: "complete",
                observed: 4,
                uncachedInput: 500,
                toolCalls: 1,
                toolTurns: 1,
              },
            ],
          }),
        ],
      }),
    ],
    pricer
  );

  assert.deepEqual(split.summary.llmTurns, lowerBound(7, 2));
  const root = delegateRoleOf(split);
  assert.deepEqual(
    [root.llmTurns, root.toolCalls, root.toolTurns],
    [exact(3), exact(2), exact(2)]
  );

  // Codex session delegate+child with limited codex-token-count coverage
  const codexLimited = reportOf(
    [
      facts({
        invocations: [
          invocation({
            usageSource: "session",
            usage: {
              input: 1000,
              output: 100,
              turns: 2,
              toolCalls: 1,
              toolTurns: 1,
              models: {
                "gpt-6-sol": {
                  input: 1000,
                  output: 100,
                  turns: 2,
                  toolCalls: 1,
                  toolTurns: 1,
                },
              },
            },
            responses: [
              {
                stage: "code review",
                role: "delegate",
                agent: "delegate-1111222233334444",
                basis: "codex-token-count",
                coverage: "complete",
                observed: 2,
                uncachedInput: 1000,
                toolCalls: 1,
                toolTurns: 1,
              },
              {
                stage: "code review",
                role: "subagent",
                agent: "delegate-child-3333444455556666",
                basis: "codex-token-count",
                coverage: "partial",
                observed: 6,
                uncachedInput: 300,
              },
            ],
          }),
        ],
      }),
    ],
    pricer
  );

  assert.deepEqual(codexLimited.summary.llmTurns, lowerBound(8, 2));
  assert.equal(codexLimited.summary.limited, true);
  assert.equal(roleOf(codexLimited, "subagent").limited, true);
});

test("bounded-range waste cost, midpoint share, wrapUp, and writerRelaunches reach the report", () => {
  const { summary, recovery, invocations } = reportOf(
    [
      facts({
        relaunches: 2,
        invocations: [
          invocation({
            model: "bounded-model",
            usageSource: "session",
            usage: { input: 10_000, output: 1000, turns: 2 },
            slot: "codex[0]",
            subject: "1111222233334444",
            attempt: 1,
          }),
          invocation({
            model: "bounded-model",
            usageSource: "session",
            usage: { input: 10_000, output: 1000, turns: 2 },
            slot: "codex[0]",
            subject: "1111222233334444",
            attempt: 2,
            nudge: true,
          }),
          invocation({
            model: "bounded-model",
            usageSource: "session",
            usage: { input: 10_000, output: 1000, turns: 2 },
            slot: "codex[0]",
            subject: "2222333344445555",
            attempt: 1,
            wrapUp: true,
            superseded: true,
          }),
        ],
      }),
    ],
    testPricer()
  );

  const { cost, share, sharePartial } = summary.waste;
  assert.ok("low" in cost && cost.low < cost.high);
  assert.ok(share.state === "exact" && Math.round(share.value * 100) === 67);
  assert.equal(sharePartial, true);
  assert.deepEqual(
    [
      recovery.extraLaunches,
      recovery.reworkLaunches,
      recovery.nudges,
      recovery.wrapUps,
      recovery.writerRelaunches,
    ],
    [exact(1), exact(1), exact(1), exact(1), exact(2)]
  );
  assert.ok(invocations.some((row) => row.outcome.includes("wrapUp")));
});

test("a single run holds its subagent depth and no repeated reported model", () => {
  const { summary, invocations } = reportOf(
    [multiRoundFixture()],
    testPricer()
  );

  assert.deepEqual(summary.subagents, exact(2));
  assert.deepEqual(summary.maxSubagentDepth, exact(2));
  assert.deepEqual(
    invocations.map((row) => row.model),
    ["gpt-6-sol", "gpt-6-sol"]
  );
});

test("context efficiency keeps observed turns apart from matched turns", () => {
  const fixture = multiRoundFixture();
  defined(defined(fixture.hostUsages?.[0]).responses).push({
    stage: "plan",
    role: "host",
    basis: "claude-assistant-message",
    coverage: "partial",
    observed: 2,
  });

  const row = defined(
    reportOf([fixture], testPricer()).contextEfficiency.find(
      (r) => r.stage === "plan" && r.role === "host"
    )
  );

  assert.deepEqual(
    [row.observed, row.coverage, row.matchedObserved],
    [exact(7), "partial", exact(5)]
  );
});

test("the summary qualifies missing host turns without degrading platform delegates and keeps sparse zero user turns", () => {
  const pricer = testPricer();

  // Missing host usage + session delegate -> Summary partial, Platform delegates and Stage unqualified
  const delegateOnly = reportOf(
    [
      facts({
        collection: {
          ...EMPTY_RUN.collection,
          completed: 5,
          partial: 1,
          incomplete: 1,
        },
        invocations: [
          invocation({
            usageSource: "session",
            usage: {
              input: 1000,
              output: 100,
              turns: 4,
              toolCalls: 2,
              toolTurns: 1,
              models: {
                "gpt-6-sol": {
                  input: 1000,
                  output: 100,
                  turns: 4,
                  toolCalls: 2,
                  toolTurns: 1,
                },
              },
            },
          }),
        ],
      }),
    ],
    pricer
  );

  const { summary } = delegateOnly;
  assert.deepEqual(
    [summary.llmTurns, summary.toolCalls, summary.toolTurns],
    [lowerBound(4, 2), lowerBound(2, 2), lowerBound(1, 2)]
  );
  assert.deepEqual(summary.toolkitCalls, exact(6));
  assert.equal(delegateOnly.provenance.collection.state, "partial");

  const delegate = delegateRoleOf(delegateOnly);
  assert.equal(delegate.userTurns.state, "notApplicable");
  assert.deepEqual(
    [delegate.llmTurns, delegate.toolCalls, delegate.toolTurns],
    [exact(4), exact(2), exact(1)]
  );

  const review = stageOf(delegateOnly, "code review");
  assert.deepEqual(
    [review.userTurns, review.llmTurns, review.toolCalls, review.toolTurns],
    [UNAVAILABLE, exact(4), exact(2), exact(1)]
  );

  // Incomplete host notes.host degrades the summary and host user turns, and marks host and plan cache hit partial
  const incompleteHost = reportOf(
    [
      facts({
        hostUsages: [
          {
            platform: "claude",
            userTurns: 2,
            userTurnsByStage: { plan: 2 },
            notes: { host: { "unparsed lines": 1 } },
            rows: [
              {
                stage: "plan",
                role: "host",
                model: "claude-opus-5-5",
                effort: null,
                input: 100,
                cacheRead: 50,
                output: 10,
                turns: 2,
              },
            ],
          },
        ],
        invocations: [],
      }),
    ],
    pricer
  );

  assert.deepEqual(incompleteHost.summary.userTurns, UNAVAILABLE);
  assert.deepEqual(incompleteHost.summary.llmTurns, lowerBound(2, 1));

  for (const row of [
    roleOf(incompleteHost, "host"),
    stageOf(incompleteHost, "plan"),
  ]) {
    assert.deepEqual(row.cacheHit, {
      state: "exact",
      value: 1 / 3,
      partial: true,
    });
    assert.deepEqual(
      [row.userTurns, row.llmTurns],
      [UNAVAILABLE, lowerBound(2, 1)]
    );
  }

  // Sparse userTurnsByStage on complete host -> zero-turn stage counts 0; multi-run sums 2 + 0 = 2
  const runA = facts({
    hostUsages: [
      {
        platform: "claude",
        userTurns: 2,
        userTurnsByStage: { plan: 2 },
        rows: [
          {
            stage: "plan",
            role: "host",
            model: "claude-opus-5-5",
            effort: null,
            input: 100,
            output: 10,
            turns: 2,
          },
        ],
      },
    ],
    invocations: [],
  });

  const runB = facts({
    hostUsages: [
      {
        platform: "claude",
        userTurns: 1,
        userTurnsByStage: { implementation: 1 },
        rows: [
          {
            stage: "implementation",
            role: "host",
            model: "claude-opus-5-5",
            effort: null,
            input: 100,
            output: 10,
            turns: 1,
          },
        ],
      },
    ],
    invocations: [],
  });

  const multiStage = reportOf([runA, runB], pricer);
  assert.deepEqual(stageOf(multiStage, "plan").userTurns, exact(2));
  assert.deepEqual(stageOf(multiStage, "implementation").userTurns, exact(1));
});

test("cache hit marks missing host usage partial in the summary only and tells zero-token from unmeasured units", () => {
  const pricer = testPricer();

  // Delegate cache counters with missing host -> summary partial, stage code review unqualified
  const delegateCacheOnly = reportOf(
    [
      facts({
        invocations: [
          invocation({
            usageSource: "session",
            usage: {
              input: 1000,
              cacheRead: 500,
              output: 100,
              turns: 2,
              models: {
                "gpt-6-sol": {
                  input: 1000,
                  cacheRead: 500,
                  output: 100,
                  turns: 2,
                },
              },
            },
          }),
        ],
      }),
    ],
    pricer
  );

  const third = { state: "exact", value: 1 / 3 };
  assert.deepEqual(delegateCacheOnly.summary.cacheHit, {
    ...third,
    partial: true,
  });
  assert.deepEqual(stageOf(delegateCacheOnly, "code review").cacheHit, {
    ...third,
    partial: false,
  });

  // Measured zero-token unit does not mark cache hit partial; wholly unmeasured unit does
  const completeHost: HostUsageFacts = {
    platform: "claude",
    userTurns: 1,
    userTurnsByStage: { "code review": 1 },
    rows: [
      {
        stage: "code review",
        role: "host" as const,
        model: "claude-opus-5-5",
        effort: null,
        input: 0,
        output: 0,
        turns: 1,
      },
    ],
  };

  const session = invocation({
    usageSource: "session",
    usage: {
      input: 1000,
      cacheRead: 1000,
      output: 100,
      turns: 2,
      models: {
        "gpt-6-sol": {
          input: 1000,
          cacheRead: 1000,
          output: 100,
          turns: 2,
        },
      },
    },
  });

  const cacheHitWith = (other: InvocationFacts) =>
    reportOf(
      [
        facts({
          hostUsages: [completeHost],
          invocations: [session, other],
        }),
      ],
      pricer
    ).summary.cacheHit;

  const half = { state: "exact", value: 0.5 };
  assert.deepEqual(
    cacheHitWith(
      invocation({ usageSource: "session", usage: { input: 0, output: 0 } })
    ),
    { ...half, partial: false }
  );
  // SAFETY: bare omits usage on purpose; the report reads it as absent.
  assert.deepEqual(cacheHitWith(bare() as InvocationFacts), {
    ...half,
    partial: true,
  });
});

test("cache hit distinguishes missing from zero, waste qualifies an incomplete denominator, and override rates warn", () => {
  const overridePricer = resolvePricing(
    {
      asOf: "2026-11-23",
      source: ["test"],
      models: {
        "gpt-6-sol": { rates: { input: 2, output: 10 } },
        "claude-opus-5-5": { rates: { input: 15, output: 75 } },
      },
    },
    { "tiny-override": { rates: { input: 0.01, output: 0.01 } } }
  );

  const { warnings, summary } = reportOf(
    [
      facts({
        invocations: [
          invocation({
            model: "gpt-6-sol",
            usage: { input: 1000, output: 100 },
          }),
          invocation({
            model: "gpt-6-sol",
            effort: "low",
            usage: { input: 1000, cacheRead: 0, output: 100 },
          }),
          invocation({
            model: "claude-opus-5-5",
            usage: { input: 10_000, output: 1000 },
          }),
          invocation({
            model: "claude-opus-5-5",
            effort: "low",
            usage: { input: 9000, output: 1000 },
          }),
          invocation({
            model: "claude-opus-5-5",
            effort: "high",
            usage: { input: 8000, output: 1000 },
          }),
          invocation({
            model: "claude-opus-5-5",
            effort: "xhigh",
            usage: { input: 7000, output: 1000 },
          }),
          invocation({
            model: "tiny-override",
            effort: "low",
            usage: { input: 100, output: 10 },
            nudge: true,
          }),
          invocation({
            model: "unpriced-model",
            usage: { input: 100, output: 10 },
          }),
        ],
      }),
    ],
    overridePricer
  );

  assert.ok(warnings.includes("- Rate warning: 1 override rate applied"));
  assert.deepEqual(summary.cacheHit, {
    state: "exact",
    value: 0,
    partial: true,
  });
  assert.equal(summary.waste.sharePartial, true);
});

test("review health holds per-round rows, a measured native-then-CLI span, unmeasured host turns, and phases without launches", () => {
  const review = "review-1234567890abcdef";

  const report = reportOf(
    [
      facts({
        phases: [
          { key: "plan", name: "plan", outcome: "ok", wallMs: 400 },
          { key: "delegate", name: "delegate", outcome: "ok", wallMs: 300 },
        ],
        reviews: [
          reviewRow({ phase: review, round: 1, accepted: 1, rejected: 0 }),
          reviewRow({ phase: review, round: 2, accepted: 0, rejected: 1 }),
        ],
        roundTiming: [
          {
            review,
            round: 1,
            slots: [
              {
                slot: "codex[0]",
                attempts: [{ surface: "cli", startMs: 0, endMs: 5000 }],
              },
            ],
          },
          {
            review,
            round: 2,
            slots: [
              {
                slot: "codex[0]",
                attempts: [
                  { surface: "cli", startMs: 0, endMs: 3000 },
                  { surface: "native" },
                ],
              },
            ],
          },
        ],
        roundWorkload: [
          {
            review,
            round: 1,
            calls: { total: 1, phases: [] },
            hostTokens: 100,
            hostTurns: 4,
            reviewerTurns: 2,
          },
          {
            review,
            round: 2,
            calls: { total: 1, phases: [] },
            reviewerTurns: 1,
          },
        ],
        invocations: [],
      }),
    ],
    testPricer()
  );

  assert.deepEqual(report.reviewHealth.hostTurns, {
    state: "lowerBound",
    value: 4,
    unmeasured: 1,
  });
  assert.deepEqual(
    report.reviewHealth.roundRows.map((row) => [
      row.round,
      valueOf(row.wallMs),
      row.raised,
      valueOf(row.fromFixes),
      valueOf(row.accepted),
      valueOf(row.rejected),
    ]),
    [
      [1, 5000, { MUST: 0, SHOULD: 1, CONSIDER: 0 }, undefined, 1, 0],
      [2, 3000, { MUST: 0, SHOULD: 1, CONSIDER: 0 }, 0, 0, 1],
    ]
  );

  const [first] = report.roundWorkload;
  assert.deepEqual(
    [first?.hostTokens, first?.hostTurns, first?.reviewerTurns],
    [exact(100), exact(4), exact(2)]
  );
  assert.deepEqual(
    report.phases
      .slice(0, 2)
      .map((row) => [row.phase, textCell(row.outcome), valueOf(row.wallMs)]),
    [
      ["plan", "ok", 400],
      ["delegate", "ok", 300],
    ]
  );

  // Identical review and round ids of several runs keep separate round rows.
  const reviewRun = (n: number) =>
    facts({
      collection: {
        ...EMPTY_RUN.collection,
        completed: 1,
        partial: 1,
        incomplete: 1,
      },
      reviews: [
        reviewRow({ phase: review, round: 1, accepted: n, rejected: 0 }),
        reviewRow({ phase: review, round: 3, accepted: 0, rejected: 1 }),
      ],
      roundWorkload: [
        {
          review,
          round: 1,
          calls: { total: 1, phases: [] },
          hostTurns: n,
          reviewerTurns: 1,
        },
        {
          review,
          round: 3,
          calls: { total: 1, phases: [] },
          hostTurns: 1,
          reviewerTurns: 1,
        },
      ],
    });

  const multiRun = reportOf([reviewRun(2), reviewRun(3)], testPricer());

  assert.deepEqual(multiRun.summary.toolkitCalls, exact(4));
  assert.equal(multiRun.provenance.collection.state, "partial");

  const { reviews, rounds, hostTurns, reviewerTurns, roundRows } =
    multiRun.reviewHealth;

  assert.deepEqual(
    [reviews, rounds, hostTurns, reviewerTurns],
    [2, 4, exact(7), exact(4)]
  );
  assert.deepEqual(
    roundRows.map((row) => [
      row.run,
      row.round,
      valueOf(row.accepted),
      valueOf(row.rejected),
    ]),
    [
      [1, 1, 2, 0],
      [1, 3, 0, 1],
      [2, 1, 3, 0],
      [2, 3, 0, 1],
    ]
  );
});

// SECTION: Count values, markers, and response gap rows

test("count value: exact totals hold the plain sum when every unit is measured", () => {
  const report = reportOf([
    facts({
      hostUsages: [
        {
          platform: "claude",
          rows: [
            {
              stage: "plan",
              role: "host",
              model: "m",
              effort: null,
              input: 10,
              output: 2,
              turns: 3,
              toolCalls: 2,
              toolTurns: 1,
            },
            {
              stage: "plan",
              role: "subagent",
              model: "m",
              effort: null,
              input: 20,
              output: 3,
              turns: 4,
              toolCalls: 1,
              toolTurns: 1,
            },
          ],
          userTurns: 5,
          subagentCount: 1,
        },
      ],
      invocations: [],
    }),
  ]);

  const { userTurns, llmTurns, toolCalls, toolTurns, toolkitCalls } =
    report.summary;

  assert.deepEqual(
    [userTurns, llmTurns, toolCalls, toolTurns, toolkitCalls],
    [exact(5), exact(7), exact(3), exact(2), exact(0)]
  );

  const host = roleOf(report, "host");
  assert.deepEqual([host.userTurns, host.llmTurns], [exact(5), exact(3)]);
});

test("count value: a unit without the value gives a lower bound with its unmeasured count", () => {
  const { summary } = reportOf([
    facts({
      hostUsages: [
        {
          platform: "claude",
          rows: [
            {
              stage: "plan",
              role: "host",
              model: "m",
              effort: null,
              input: 10,
              output: 2,
              turns: 3,
              toolCalls: 2,
              toolTurns: 1,
            },
            {
              stage: "plan",
              role: "subagent",
              model: "m",
              effort: null,
              input: 20,
              output: 3,
            },
          ],
          userTurns: 5,
        },
      ],
      invocations: [],
    }),
  ]);

  assert.deepEqual(
    [summary.userTurns, summary.llmTurns, summary.toolCalls, summary.toolTurns],
    [exact(5), lowerBound(3), lowerBound(2), lowerBound(1)]
  );
});

test("count value: a host reader note counts the host role as one unmeasured unit", () => {
  const report = reportOf([
    facts({
      hostUsages: [
        {
          platform: "claude",
          rows: [
            {
              stage: "plan",
              role: "host",
              model: "m",
              effort: null,
              input: 10,
              output: 2,
              turns: 3,
            },
            {
              stage: "plan",
              role: "subagent",
              model: "m",
              effort: null,
              input: 20,
              output: 3,
              turns: 4,
            },
          ],
          notes: { host: { "unparsed lines": 2 } },
        },
      ],
      invocations: [],
    }),
  ]);

  assert.deepEqual(report.summary.userTurns, UNAVAILABLE);
  assert.deepEqual(report.summary.llmTurns, lowerBound(7));
  assert.deepEqual(roleOf(report, "host").llmTurns, lowerBound(3));
  assert.deepEqual(roleOf(report, "subagent").llmTurns, exact(4));
});

test("count value: a failed host read adds two unmeasured units to each total and one to its rows", () => {
  const report = reportOf([
    facts({
      hostUsages: [
        {
          platform: "claude",
          rows: [
            {
              stage: "plan",
              role: "host",
              model: "m",
              effort: null,
              input: 10,
              output: 2,
              turns: 3,
            },
          ],
          unavailable: "read-error:EACCES",
        },
      ],
      invocations: [
        invocation({ usage: { input: 1000, output: 40, turns: 4 } }),
      ],
    }),
  ]);

  assert.deepEqual(report.summary.userTurns, UNAVAILABLE);
  assert.deepEqual(report.summary.llmTurns, lowerBound(7, 2));
  assert.deepEqual(roleOf(report, "host").llmTurns, lowerBound(3, 1));
  assert.deepEqual(delegateRoleOf(report).llmTurns, exact(4));
  assert.deepEqual(stageOf(report, "plan").llmTurns, lowerBound(3, 1));
  assert.deepEqual(stageOf(report, "code review").llmTurns, exact(4));
});

test("count value: a total with no unit of the value is unavailable", () => {
  const { summary } = reportOf([
    facts({
      invocations: [invocation({ usage: { input: 1000, output: 40 } })],
    }),
  ]);

  assert.deepEqual(
    [summary.userTurns, summary.llmTurns, summary.toolCalls],
    [UNAVAILABLE, UNAVAILABLE, UNAVAILABLE]
  );
});

test("count value: tool calls and tool turns each state the unmeasured count of their lower bound", () => {
  const summaryOf = (rows: ReturnType<typeof toolRow>[]) =>
    reportOf([
      facts({
        hostUsages: [{ platform: "claude", rows }],
        invocations: [],
      }),
    ]).summary;

  const partialTools = summaryOf([
    toolRow("host", { turns: 3, toolCalls: 2, toolTurns: 1 }),
    toolRow("subagent", { turns: 4, toolTurns: 1 }),
    toolRow("subagent", { turns: 5 }),
  ]);

  assert.deepEqual(
    [partialTools.llmTurns, partialTools.toolCalls, partialTools.toolTurns],
    [
      exact(12),
      { state: "lowerBound", value: 2, unmeasured: 2 },
      { state: "lowerBound", value: 2, unmeasured: 1 },
    ]
  );

  const callsOnly = summaryOf([toolRow("host", { toolCalls: 12 })]);
  assert.deepEqual(
    [callsOnly.llmTurns, callsOnly.toolCalls, callsOnly.toolTurns],
    [UNAVAILABLE, exact(12), UNAVAILABLE]
  );
});

test("count value: a value with no meaning is not applicable and a missing value is unavailable", () => {
  const report = reportOf([
    facts({
      hostUsages: [
        {
          platform: "claude",
          rows: [
            {
              stage: "plan",
              role: "host",
              model: "m",
              effort: null,
              input: 0,
              output: 0,
              cacheRead: 0,
            },
          ],
        },
      ],
      invocations: [],
    }),
  ]);

  const notApplicable = { state: "notApplicable" };
  const host = roleOf(report, "host");
  const subagents = roleOf(report, "subagent");

  assert.deepEqual(host.share, notApplicable, "zero-token share with usage");
  assert.deepEqual(
    host.cacheHit,
    notApplicable,
    "cache hit over a measured zero denominator"
  );
  assert.deepEqual(host.userTurns, UNAVAILABLE);
  assert.deepEqual(subagents.share, UNAVAILABLE, "no usage");
  assert.deepEqual(subagents.cacheHit, UNAVAILABLE, "no reporting unit");
  assert.deepEqual(subagents.userTurns, notApplicable);
  assert.deepEqual(delegateRoleOf(report).userTurns, notApplicable);
});

test("count value: two runs without a host read share one unavailable response row", () => {
  const rows = reportOf([
    facts({ invocations: [] }),
    facts({ invocations: [] }),
  ]).contextEfficiency.filter((row) => row.role === "host");

  // A gap-only group has no measured unit, so its count is unavailable.
  assert.deepEqual(
    rows.map((row) => [row.stage, row.basis, row.observed]),
    [["unattributed", "unavailable", UNAVAILABLE]]
  );
});

test("count value: a response group with an unmeasured row holds lower bounds for observed turns and tool counts", () => {
  const row = defined(
    reportOf([
      facts({
        hostUsages: [
          {
            platform: "claude",
            rows: [
              {
                stage: "plan",
                role: "host",
                model: "m",
                effort: null,
                input: 10,
                output: 2,
                turns: 3,
              },
            ],
            responses: [
              {
                stage: "plan",
                role: "host",
                basis: "claude-assistant-message",
                coverage: "complete",
                agent: "host-1",
                observed: 3,
                uncachedInput: 10,
                toolCalls: 2,
                toolTurns: 1,
              },
              {
                stage: "plan",
                role: "host",
                basis: "claude-assistant-message",
                coverage: "unknown",
              },
            ],
          },
        ],
        invocations: [],
      }),
    ]).contextEfficiency.find((r) => r.stage === "plan" && r.role === "host")
  );

  assert.equal(row.coverage, "partial");
  assert.deepEqual(
    [row.observed, row.toolCalls, row.toolTurns],
    [lowerBound(3), lowerBound(2), lowerBound(1)]
  );
});

test("count value: a host read without a subagent has no subagent gap row, and a subagent usage row keeps it", () => {
  const hostRow = {
    stage: "plan" as const,
    role: "host" as const,
    model: "m",
    effort: null,
    input: 10,
    output: 2,
    turns: 3,
  };

  const hostResponse = {
    stage: "plan" as const,
    role: "host" as const,
    basis: "claude-assistant-message" as const,
    coverage: "complete" as const,
    agent: "host-1",
    observed: 3,
    uncachedInput: 10,
  };

  const reportWith = (rows: HostUsageFacts["rows"]) =>
    reportOf([
      facts({
        hostUsages: [
          {
            platform: "claude",
            rows,
            responses: [hostResponse],
            userTurns: 5,
          },
        ],
        invocations: [],
      }),
    ]);

  const gapRows = (report: ReturnType<typeof reportWith>) =>
    report.contextEfficiency.filter(
      (row) => row.role === "subagent" && row.basis === "unavailable"
    ).length;

  const measured = reportWith([hostRow]);
  assert.deepEqual(measured.summary.userTurns, exact(5));
  assert.deepEqual(measured.summary.llmTurns, exact(3));
  assert.equal(gapRows(measured), 0);

  const [host] = measured.contextEfficiency;
  assert.deepEqual(
    [host?.stage, host?.observed, host?.coverage],
    ["plan", exact(3), "complete"]
  );

  const withSubagent = reportWith([
    hostRow,
    { ...hostRow, role: "subagent", input: 20, output: 3, turns: 4 },
  ]);

  assert.equal(gapRows(withSubagent), 1);
});

test("count value: a lower bound keeps the limited mark", () => {
  const { summary } = reportOf([
    facts({
      hostUsages: [
        {
          platform: "claude",
          rows: [
            {
              stage: "plan",
              role: "host",
              model: "m",
              effort: null,
              input: 10,
              output: 2,
              turns: 3,
            },
          ],
        },
      ],
      invocations: [
        invocation({
          usageSource: "session",
          usage: { input: 1000, output: 40 },
          responses: [
            {
              stage: "code review",
              role: "subagent",
              basis: "codex-token-count",
              coverage: "complete",
              agent: "delegate-child-0123456789abcdef",
              observed: 4,
            },
          ],
        }),
      ],
    }),
  ]);

  assert.equal(summary.llmTurns.state, "lowerBound");
  assert.equal(
    summary.llmTurns.state === "lowerBound" && summary.llmTurns.unmeasured,
    1
  );
  assert.equal(summary.limited, true);
});

test("count value: review health and workload state reviewer launches that were not measured", () => {
  const review = "review-1234567890abcdef";

  const report = reportOf([
    facts({
      roundWorkload: [
        {
          review,
          round: 1,
          hostTurns: 3,
          reviewerTurns: 4,
          reviewerTurnsUnmeasured: 2,
        },
      ],
    }),
  ]);

  const bound = lowerBound(4, 2);
  const { reviews, rounds, hostTurns, reviewerTurns } = report.reviewHealth;

  assert.deepEqual(
    [reviews, rounds, hostTurns, reviewerTurns],
    [1, 1, exact(3), bound]
  );
  assert.deepEqual(report.roundWorkload[0]?.reviewerTurns, bound);
});

// SECTION: Capture span and coverage gaps

const SPAN_START = 1_700_000_000_000;
const SPAN_3H58M = 14_280_000;

test("capture span: a lower-bound span stays a lower bound", () => {
  assert.deepEqual(
    spanOf([
      facts({
        captureSpan: {
          start: SPAN_START,
          end: SPAN_START + SPAN_3H58M,
          lowerBound: true,
        },
      }),
    ]),
    { state: "lowerBound", value: SPAN_3H58M, unmeasured: 1 }
  );
});

test("capture span: two runs span the earliest start to the latest end, not the sum of their spans", () => {
  for (const spans of [
    [
      { start: 1000, end: 2000 },
      { start: 5000, end: 9000 },
    ],
    [
      { start: 1000, end: 6000 },
      { start: 4000, end: 9000 },
    ],
  ]) {
    const { summary } = reportOf(
      spans.map((captureSpan) => facts({ captureSpan }))
    );

    assert.equal(summary.runs, 2);
    assert.deepEqual(summary.captureSpanMs, exact(8000));
    assert.deepEqual(summary.userWaitMs, UNAVAILABLE);
  }
});

const spanOf = (runs: RunFacts[]) =>
  renderDiagnostics(runs, testPricer()).model.summary.captureSpanMs;

test("capture span: the JSON holds the span in milliseconds as an exact value, a lower bound or an unavailable state", () => {
  assert.deepEqual(
    spanOf([facts({ captureSpan: { start: 1000, end: 6000 } })]),
    { state: "exact", value: 5000 }
  );
  assert.deepEqual(
    spanOf([facts({ captureSpan: { start: 1000, end: 2000 } }), facts()]),
    { state: "lowerBound", value: 1000, unmeasured: 1 }
  );
  assert.deepEqual(spanOf([facts()]), { state: "unavailable" });
});

test("capture span: sanitizeFacts drops a span that ends before it starts and keeps the lower-bound flag", () => {
  assert.equal(
    sanitizeFacts({
      ...facts(),
      captureSpan: { start: 9000, end: 1000 },
    }).captureSpan,
    undefined
  );
  assert.deepEqual(
    sanitizeFacts({
      ...facts(),
      captureSpan: { start: 1000, end: 5000, lowerBound: true },
    }).captureSpan,
    { start: 1000, end: 5000, lowerBound: true }
  );
});

// SECTION: Coverage gap fixtures

const measuredHostUsage = (): HostUsageFacts => ({
  platform: "claude",
  rows: [
    {
      stage: "plan",
      role: "host",
      model: "claude-opus-5-5",
      effort: null,
      input: 10,
      output: 2,
    },
    {
      stage: "plan",
      role: "subagent",
      model: "claude-haiku-5",
      effort: null,
      input: 20,
      output: 3,
    },
  ],
  userTurns: 2,
  subagentCount: 1,
  maxSubagentDepth: 1,
});

const measuredDelegate = (overrides: Partial<InvocationFacts> = {}) =>
  invocation({
    usageSource: "session",
    usage: { input: 1000, cacheRead: 2000, output: 40 },
    ...overrides,
  });

const measuredRun = (overrides: Partial<RunFacts> = {}) =>
  facts({
    hostUsages: [measuredHostUsage()],
    invocations: [measuredDelegate()],
    ...overrides,
  });

const coverageWarnings = (subject: RunFacts) =>
  reportOf([subject], testPricer()).warnings.filter((line) =>
    line.startsWith("- Coverage warning:")
  );

test("coverage gap: a measured run shows no warning, also without a subagent row or with a second host name", () => {
  const hostRow = defined(measuredHostUsage().rows[0]);

  for (const subject of [
    measuredRun(),
    measuredRun({ hostUsages: [{ ...measuredHostUsage(), rows: [hostRow] }] }),
    measuredRun({ hosts: ["claude", "codex"] }),
  ]) {
    assert.deepEqual(coverageWarnings(subject), []);
  }
});

test("coverage gap: a subagent reader note is the only reason and sets partial", () => {
  const subject = measuredRun({
    hostUsages: [
      {
        ...measuredHostUsage(),
        notes: { subagent: { "read budget reached": 1 } },
      },
    ],
  });

  assert.deepEqual(coverageWarnings(subject), [
    "- Coverage warning: partial (read budget reached)",
  ]);
});

// SECTION: Host usage records of several host sessions

const opencodeUsage = (): HostUsageFacts => ({
  platform: "opencode",
  rows: [
    {
      stage: "implementation",
      role: "host",
      model: "claude-haiku-5",
      effort: null,
      input: 400,
      output: 50,
    },
  ],
  userTurns: 1,
  subagentCount: 0,
  maxSubagentDepth: 0,
});

const twoHostRun = (overrides: Partial<RunFacts> = {}) =>
  measuredRun({
    hosts: ["claude", "opencode"],
    hostUsages: [measuredHostUsage(), opencodeUsage()],
    ...overrides,
  });

test("host usage records aggregate like runs: two platforms keep their own platform rows, cost drivers and hosts", () => {
  const report = reportOf([twoHostRun()], testPricer());

  for (const platform of ["claude", "opencode"]) {
    assert.match(
      defined(report.tokensByPlatform.find((row) => row.platform === platform))
        .coverage,
      /host measured/u
    );
    assert.ok(
      report.costDrivers.some((driver) => driver.platform === platform)
    );
  }

  assert.deepEqual(report.provenance.hosts, ["claude", "opencode"]);
  assert.deepEqual(report.summary.userTurns, exact(3));
  assert.deepEqual(report.summary.subagents, exact(1));
  assert.deepEqual(report.summary.maxSubagentDepth, exact(1));
});

const lowCacheUsage = (platform: string): HostUsageFacts => ({
  platform,
  rows: [
    {
      stage: "implementation",
      role: "host",
      model: "m",
      effort: null,
      input: 200_000,
      cacheRead: 0,
      output: 10,
      turns: 1,
    },
  ],
});

test("host usage records aggregate like runs: an H10 finding names the platform of the record it comes from", () => {
  const evidence = findingsOf(
    [
      facts({
        hostUsages: [lowCacheUsage("claude"), lowCacheUsage("opencode")],
      }),
    ],
    "H10"
  )
    .map((finding) => finding.evidence)
    .join("\n");

  assert.match(evidence, /claude host: cache-read share/u);
  assert.match(evidence, /opencode host: cache-read share/u);
});

test("host usage records aggregate like runs: each agent prices with its own record's platform", () => {
  const reasoned = { input: 1000, output: 100, reasoning: 100 };

  const record = (platform: string, agent: string): HostUsageFacts => ({
    platform,
    rows: [
      {
        stage: "implementation",
        role: "host",
        model: "claude-haiku-5",
        effort: null,
        input: 1,
        output: 1,
      },
    ],
    agentsDropped: false,
    responses: [hostAgent({ agent, models: { "claude-haiku-5": reasoned } })],
  });

  const subject = facts({
    hostUsages: [
      record("claude", "subagent-1"),
      record("opencode", "subagent-2"),
    ],
  });

  const costOf = (id: string) => {
    const { cost } = agentRowOf(id, subject, testPricer());

    return defined(cost);
  };

  // Rates are per million tokens: 1000 input at 0.25 and 100 output at 1.25; the separate reasoning adds 100 at 1.25.
  const inOutput = costOf("subagent-1");
  const apart = costOf("subagent-2");

  assert.ok("low" in inOutput && "low" in apart);
  assert.ok(Math.abs(inOutput.low - 375e-6) < 1e-9);
  assert.ok(Math.abs(apart.low - 500e-6) < 1e-9);
});

test("host usage records aggregate like runs: a record lacking user turns, subagent count and depth makes the totals lower bounds", () => {
  const partial: HostUsageFacts = {
    platform: "opencode",
    rows: opencodeUsage().rows,
  };

  const { model } = renderDiagnostics(
    [twoHostRun({ hostUsages: [measuredHostUsage(), partial] })],
    testPricer()
  );

  const { summary } = model;

  assert.deepEqual(summary.userTurns, {
    state: "lowerBound",
    value: 2,
    unmeasured: 1,
  });
  assert.deepEqual(summary.subagents, {
    state: "lowerBound",
    value: 1,
    unmeasured: 1,
  });
  assert.deepEqual(summary.maxSubagentDepth, { state: "unavailable" });
});

test("host usage records aggregate like runs: an unread record and the unread count give the coverage reason beside the unavailable gap", () => {
  const subject = twoHostRun({
    hostUsages: [
      measuredHostUsage(),
      { platform: "opencode", rows: [], unavailable: "host id not captured" },
    ],
    unreadHostSessions: 1,
  });

  const [warning] = coverageWarnings(subject);

  assert.match(defined(warning), /host sessions unread 1/u);
  assert.match(defined(warning), /host usage unavailable/u);
  assert.deepEqual(coverageWarnings(twoHostRun()), []);
});

test("host usage records aggregate like runs: sanitizeFacts keeps every record and the unread count, and drops the read's alias chain and round rows", () => {
  const clean = sanitizeFacts(
    // SAFETY: the extra keys model a raw read result that a caller stored by mistake.
    facts({
      hostUsages: [
        {
          ...measuredHostUsage(),
          aliasNext: { host: 1, subagent: 1 },
          roundRows: [],
        } as HostUsageFacts,
        opencodeUsage(),
      ],
      unreadHostSessions: 2.5,
    })
  );

  assert.deepEqual(
    clean.hostUsages?.map((record) => record.platform),
    ["claude", "opencode"]
  );
  assert.equal(
    clean.hostUsages?.some((record) => "aliasNext" in record),
    false
  );
  assert.equal(
    clean.hostUsages?.some((record) => "roundRows" in record),
    false
  );
  assert.equal(clean.unreadHostSessions, undefined);
  assert.equal(
    sanitizeFacts(facts({ unreadHostSessions: 2 })).unreadHostSessions,
    2
  );
});

test("coverage gap: a failed host read reports both role reasons", () => {
  const subject = measuredRun({
    hostUsages: [{ platform: "claude", rows: [], unavailable: "no adapter" }],
  });

  assert.deepEqual(coverageWarnings(subject), [
    "- Coverage warning: partial (host usage unavailable, subagent usage unavailable)",
  ]);
});

test("coverage gap: a host model without a rate reports partial with the pricing reason", () => {
  const [hostRow, subagentRow] = measuredHostUsage().rows;

  const subject = measuredRun({
    hostUsages: [
      {
        ...measuredHostUsage(),
        rows: [
          { ...defined(hostRow), model: "unrated-model" },
          defined(subagentRow),
        ],
      },
    ],
  });

  assert.deepEqual(coverageWarnings(subject), [
    "- Coverage warning: partial (unpriced model)",
  ]);
});

test("coverage gap: a session-measured delegate with an incomplete transcript reports partial with its reason", () => {
  const subject = measuredRun({
    invocations: [measuredDelegate({ coverage: ["transcript unavailable"] })],
  });

  assert.deepEqual(coverageWarnings(subject), [
    "- Coverage warning: partial (delegate coverage: transcript unavailable)",
  ]);
});

// SECTION: Agent identity, role column and list caps

const agentPhases = [
  {
    key: "build",
    name: "implementation",
    outcome: "complete",
    wallMs: 60_000,
  },
  {
    key: "check",
    name: "code review",
    outcome: "complete",
    wallMs: 60_000,
  },
];

const hostAgent = (
  overrides: Partial<HostResponseAggregate> = {}
): HostResponseAggregate => ({
  stage: "implementation",
  role: "subagent",
  basis: "claude-assistant-message",
  coverage: "complete",
  observed: 2,
  uncachedInput: 3,
  ...overrides,
});

const delegateAgent = (
  overrides: Partial<DelegateResponseFacts> = {}
): DelegateResponseFacts => ({
  stage: "implementation",
  role: "delegate",
  basis: "claude-assistant-message",
  coverage: "complete",
  observed: 2,
  ...overrides,
});

const hostUsageWith = (
  responses: HostResponseAggregate[],
  overrides: JsonObject = {}
) => ({
  platform: "claude",
  rows: [],
  agentsDropped: false,
  responses,
  ...overrides,
});

const hostIdentities = (count: number, overrides: JsonObject = {}) =>
  hostUsageWith(
    Array.from({ length: count }, (_, index) =>
      hostAgent({ agent: `subagent-${index + 1}` })
    ),
    overrides
  );

// NOTE: A delegate identity is `delegate-` and a 16-hex digest; a subagent of a delegate uses `delegate-child-`.
const delegateIdOf = (ordinal: number, child = false) =>
  `delegate-${child ? "child-" : ""}${ordinal.toString(16).padStart(16, "0")}`;

test("dispatch role: host and delegate rows hold their launch role, and a record with no role reads unknown", () => {
  const { agents } = reportOf(
    [
      facts({
        phases: agentPhases,
        hostUsages: [
          hostUsageWith([
            hostAgent({ agent: "subagent-1", dispatchRole: "explorer" }),
            hostAgent({ agent: "subagent-2" }),
          ]),
        ],
        invocations: [
          invocation({
            phase: "build",
            responses: [
              delegateAgent({
                agent: delegateIdOf(1),
                dispatchRole: "reviewer",
              }),
              delegateAgent({ agent: delegateIdOf(2) }),
              delegateAgent({
                role: "subagent",
                agent: delegateIdOf(3, true),
              }),
            ],
          }),
        ],
      }),
    ],
    testPricer()
  );

  assert.deepEqual(
    agents.responseRows
      .filter((row) => row.agent.state === "value")
      .map((row) => [
        row.stage,
        row.role,
        textCell(row.agent),
        row.dispatchRole,
      ])
      .toSorted(byText),
    [
      ["implementation", "delegate", "delegate-1", "reviewer"],
      ["implementation", "delegate", "delegate-2", "unknown"],
      ["implementation", "subagent", "delegate-child-1", "unknown"],
      ["implementation", "subagent", "subagent-1", "explorer"],
      ["implementation", "subagent", "subagent-2", "unknown"],
    ]
  );
});

test("no-label count: native and delegate identities above the label cap count together, and one identity in two invocations counts once", () => {
  const { model } = renderDiagnostics(
    [
      facts({
        phases: agentPhases,
        hostUsages: [hostIdentities(32, { agentsDropped: false })],
        invocations: [
          invocation({
            phase: "build",
            agentsDropped: false,
            responses: [
              delegateAgent({ agent: delegateIdOf(1) }),
              delegateAgent({ agent: delegateIdOf(2) }),
              delegateAgent({ agent: delegateIdOf(3) }),
            ],
          }),
          invocation({
            phase: "build",
            agentsDropped: false,
            responses: [
              delegateAgent({ agent: delegateIdOf(3) }),
              delegateAgent({ agent: delegateIdOf(4) }),
            ],
          }),
        ],
      }),
    ],
    testPricer()
  );

  assert.deepEqual(model.agents.noLabel, { state: "exact", value: 4 });
  // A cost driver never names a label that the agent table does not have.
  assert.deepEqual(
    model.costDrivers.flatMap((driver) =>
      driver.groups.flatMap((g) => (g.role === "delegate" ? [g.agent] : []))
    ),
    ["—"]
  );
});

test("no-label count: a host read that dropped agents makes the count a lower bound of its unmeasured record", () => {
  const { model } = renderDiagnostics(
    [
      facts({
        phases: agentPhases,
        hostUsages: [hostIdentities(32, { agentsDropped: true })],
        invocations: [
          invocation({
            phase: "build",
            agentsDropped: false,
            responses: [delegateAgent({ agent: delegateIdOf(1) })],
          }),
        ],
      }),
    ],
    testPricer()
  );

  assert.deepEqual(model.agents.noLabel, {
    state: "lowerBound",
    value: 1,
    unmeasured: 1,
  });
});

test("no-label count: a capture that names no dropped agents keeps the count exact", () => {
  const { model } = renderDiagnostics(
    [
      facts({
        phases: agentPhases,
        hostUsages: [hostIdentities(32, { agentsDropped: false })],
        invocations: [
          invocation({
            phase: "build",
            responses: [delegateAgent({ agent: delegateIdOf(1) })],
          }),
        ],
      }),
    ],
    testPricer()
  );

  assert.deepEqual(model.agents.noLabel, { state: "exact", value: 1 });
});

const priceableCounters = { input: 1000, output: 100 };

const agentRowOf = (
  id: string,
  subject: RunFacts,
  pricer: Pricer | undefined
) =>
  defined(
    renderDiagnostics([subject], pricer).model.agents.rows.find(
      (row) => row.id === id
    )
  );

const labelledAgent = (id: string, subject: RunFacts) =>
  agentRowOf(id, subject, testPricer());

test("agent cost: a record with no counters, partial coverage, an unpriced model or no pricer makes the cost unavailable", () => {
  const withModels = (overrides: JsonObject) =>
    facts({
      hostUsages: [
        hostUsageWith([
          hostAgent({
            agent: "subagent-1",
            models: { "claude-haiku-5": priceableCounters },
            ...overrides,
          }),
        ]),
      ],
    });

  assert.equal(
    labelledAgent(
      "subagent-1",
      facts({
        hostUsages: [hostUsageWith([hostAgent({ agent: "subagent-1" })])],
      })
    ).cost,
    undefined
  );
  assert.equal(
    labelledAgent("subagent-1", withModels({ coverage: "partial" })).cost,
    undefined
  );
  assert.equal(
    labelledAgent(
      "subagent-1",
      withModels({ models: { "unpriced-model": priceableCounters } })
    ).cost,
    undefined
  );
  assert.equal(
    agentRowOf("subagent-1", withModels({}), undefined).cost,
    undefined
  );
});

test("agent cost: a delegate subagent has no counters and its cost is unavailable", () => {
  const subject = facts({
    phases: agentPhases,
    invocations: [
      invocation({
        phase: "build",
        responses: [
          delegateAgent({ role: "subagent", agent: delegateIdOf(3, true) }),
        ],
      }),
    ],
  });

  assert.equal(labelledAgent("delegate-child-1", subject).cost, undefined);
});

test("agent cost: review-stage records join the identity cost, and an unmeasured one makes it unavailable and partial", () => {
  const priced = (stage: HostResponseAggregate["stage"]) =>
    hostAgent({
      agent: "subagent-1",
      stage,
      models: { "claude-haiku-5": priceableCounters },
    });

  const lowOf = (subject: RunFacts) => {
    const { cost } = labelledAgent("subagent-1", subject);

    assert.ok(cost !== undefined && "low" in cost && cost.low > 0);

    return cost.low;
  };

  const one = lowOf(
    facts({ hostUsages: [hostUsageWith([priced("implementation")])] })
  );

  const both = lowOf(
    facts({
      hostUsages: [
        hostUsageWith([priced("implementation"), priced("code review")]),
      ],
    })
  );

  assert.equal(both, one * 2);

  const unmeasured = labelledAgent(
    "subagent-1",
    facts({
      hostUsages: [
        hostUsageWith([
          priced("implementation"),
          hostAgent({ agent: "subagent-1", stage: "code review" }),
        ]),
      ],
    })
  );

  assert.deepEqual(
    [unmeasured.cost, unmeasured.costPartial],
    [undefined, true]
  );
});

const listCapFacts = (overrides: Partial<RunFacts> = {}) =>
  facts({
    phases: agentPhases,
    ...overrides,
  });

const groundingOf = (ordinal: number) =>
  Array.from({ length: 20 }, (_, index) =>
    observation({
      id: `grounding-r${ordinal}-${index}`,
      evidence: `Grounding evidence ${ordinal}-${index}.`,
    })
  );

test("the model holds every row of every list", () => {
  const phaseIds = Array.from(
    { length: 9 },
    (_, index) => `review-${String(index).padStart(16, "a")}`
  );

  const reviews = phaseIds.flatMap((phase) =>
    [1, 2].map((round) => reviewRow({ phase, round, accepted: 1, rejected: 0 }))
  );

  const stepBacks = Array.from({ length: 17 }, (_, index) => ({
    round: index + 1,
    outcome: "patch" as const,
  }));

  const runs = Array.from({ length: 17 }, (_, index) =>
    listCapFacts({
      hosts: [`host-${String(index).padStart(2, "0")}`],
      os: `os-${String(index).padStart(2, "0")}`,
      ...(index < 2 && { observations: groundingOf(index) }),
      ...(index === 0 && {
        reviews,
        roundTiming: phaseIds.flatMap((phase) => capTiming(phase, 1)),
        reviewChoices: phaseIds.map((phase) => ({
          phase,
          proposed: 1,
          alternative: 0,
          stepBacks,
        })),
      }),
    })
  );

  const { grounding, reviewHealth, provenance, omitted } = reportOf(
    runs,
    testPricer()
  );

  const choicesOf = (kind: string) =>
    reviewHealth.choices.filter((choice) => choice.kind === kind);

  const [stepBack] = choicesOf("step-backs");
  assert.ok(stepBack?.kind === "step-backs");
  assert.deepEqual(
    [
      grounding.length,
      reviewHealth.pastCap.length,
      choicesOf("fix").length,
      choicesOf("step-backs").length,
      stepBack.steps.length,
      provenance.hosts.length,
      provenance.os.length,
    ],
    [40, 9, 9, 9, 17, 17, 17]
  );
  assert.deepEqual(omitted, {
    costDrivers: 0,
    costDriversUnpriced: 0,
    remainderByTier: [],
  });
});

// SAFETY: bare omits usage on purpose; a failed launch reports none, and the report reads it as absent.
const failedInvocation = () => bare({ outcome: "timeout" }) as InvocationFacts;

test("diagnostics json: a finding's sources and the rows they cite hold run and id with no run prefix", () => {
  const key = "review-0123456789abcdef";

  const { model } = renderDiagnostics(
    [
      facts({
        reviews: [
          reviewRow({ phase: key, round: 1, accepted: 1, rejected: 3 }),
        ],
        invocations: [invocation(), failedInvocation(), failedInvocation()],
      }),
    ],
    testPricer()
  );

  const json = serializeJson(model);

  const listed = json.findings.flatMap((finding) =>
    finding.sources.state === "listed" ? [finding.sources] : []
  );

  assert.ok(
    listed.some((sources) => sources.reviews.length > 0),
    "a finding cites review rows"
  );
  assert.ok(
    listed.some((sources) => sources.attempts.length > 0),
    "a finding cites attempt rows"
  );

  for (const sources of listed) {
    for (const source of sources.reviews) {
      assert.ok(
        json.reviewHealth.roundRows.some(
          (row) => row.run === source.run && row.review === source.id
        ),
        `${source.id} resolves to a round row`
      );
    }

    for (const source of sources.attempts) {
      assert.ok(
        json.invocations.some(
          (row) => row.run === source.run && row.id === source.id
        ),
        `${source.id} resolves to an invocation row`
      );
    }
  }
});

test("finding sources: an attempt source lists the ordinal of an invocation row in print order", () => {
  const report = reportOf(
    [
      facts({
        invocations: [invocation(), failedInvocation(), failedInvocation()],
      }),
    ],
    testPricer()
  );

  assert.deepEqual(listedOf(report, "H1").attempts, [
    { run: 1, id: "2" },
    { run: 1, id: "3" },
  ]);

  const second = defined(report.invocations.find((row) => row.id === "2"));
  assert.deepEqual(
    [second.platform, second.model, second.outcome],
    ["codex", "gpt-6-sol", "timeout"]
  );
});

test("finding sources: a heuristic with no agent, review or attempt cites no row", () => {
  const report = reportOf(
    [
      facts({
        hostUsages: [
          {
            platform: "claude",
            rows: [
              {
                stage: "implementation",
                role: "host",
                model: "m",
                effort: null,
                input: 200_000,
                cacheRead: 0,
                output: 10,
                turns: 1,
              },
            ],
          },
        ],
      }),
    ],
    testPricer()
  );

  const { reviews, attempts, agents, recordKind } = listedOf(report, "H10");
  assert.deepEqual(
    [reviews, attempts, agents ?? [], recordKind],
    [[], [], [], undefined]
  );
});

test("finding sources: H8 and H9 name their record kind and list no row id", () => {
  const refusal = { tool: "review", action: "run", cls: "invalid-input" };

  const report = reportOf(
    [facts({ rejectedTools: [refusal, refusal], relaunches: 2 })],
    testPricer()
  );

  for (const [source, kind] of [
    ["H8", "toolkit refusals"],
    ["H9", "writer launches"],
  ] as const) {
    const { reviews, attempts, recordKind } = listedOf(report, source);
    assert.deepEqual([reviews, attempts, recordKind], [[], [], kind]);
  }
});

test("finding sources: a retro finding records no sources", () => {
  const { findings } = reportOf(
    [facts({ observations: [observation({ id: "o1" })] })],
    testPricer()
  );

  assert.deepEqual(
    findings.map(({ source, code, run, sources }) => [
      source,
      code,
      run,
      sources,
    ]),
    [["retro", "o1", 1, { state: "notRecorded" }]]
  );
});

test("finding sources: a two-run review source resolves to the round row of its own run", () => {
  const key = "review-0123456789abcdef";

  const reviewFacts = () =>
    facts({
      reviews: [reviewRow({ phase: key, round: 1, accepted: 1, rejected: 3 })],
    });

  const report = reportOf([reviewFacts(), reviewFacts()], testPricer());

  assert.deepEqual(
    only(report.findings, "H3").map(
      ({ sources }) => sources.state === "listed" && sources.reviews
    ),
    [[{ run: 1, id: "review" }], [{ run: 2, id: "review" }]]
  );
  assert.equal(
    report.reviewHealth.roundRows.filter(
      (row) => row.run === 2 && row.review === "review" && row.round === 1
    ).length,
    1
  );
});

test("finding sources: invocation rows hold an attempt id in print order and the stored launch ordinal as launch", () => {
  // A review invocation's phase key is `review-<subject>`, so the subject is the key's 16-hex suffix.
  const { invocations } = reportOf(
    [
      facts({
        phases: [
          { key: "review", name: "code review", outcome: "complete" },
          {
            key: "review-1234567890abcdef",
            name: "code review",
            outcome: "complete",
          },
        ],
        invocations: [
          invocation({ attempt: 2 }),
          invocation({
            phase: "review-1234567890abcdef",
            subject: "1234567890abcdef",
            attempt: 1,
          }),
        ],
      }),
    ],
    testPricer()
  );

  assert.deepEqual(
    invocations.map((row) => [row.phase, row.id]),
    [
      ["code review · launch 2", "1"],
      ["code review · launch 1234567890abcdef/1", "2"],
    ]
  );
});

// SECTION: Diagnostics JSON

type SerializedDiagnostics = ReturnType<typeof serializeDiagnostics>;

type JsonTree = Extract<SerializedDiagnostics, { summary: unknown }>;

const isWhole = (json: SerializedDiagnostics): json is JsonTree =>
  !json.truncated;

const serializeJson = (model: Parameters<typeof serializeDiagnostics>[0]) => {
  const json = serializeDiagnostics(model);

  if (!isWhole(json)) {
    throw new Error("the report was cut at the byte limit");
  }

  return json;
};

const JSON_SECTIONS = [
  "provenance",
  "warnings",
  "reconcile",
  "summary",
  "reviewHealth",
  "roles",
  "tiers",
  "stages",
  "followUps",
  "costDrivers",
  "grounding",
  "verification",
  "contextSources",
  "contextEfficiency",
  "accounting",
  "reviewRecovery",
  "tokensByPlatform",
  "tokensByStage",
  "phases",
  "recovery",
  "roundTiming",
  "roundWorkload",
  "agents",
  "findings",
  "invocations",
  "omitted",
];

test("diagnostics json: a full report serialises schema version 7 with the listed sections only", () => {
  const { model } = renderDiagnostics([multiRoundFixture()], testPricer());
  const json = serializeJson(model);

  assert.equal(json.schemaVersion, 7);
  // The serializer spreads the model, so the model's key order is the JSON byte order.
  assert.deepEqual(Object.keys(json), [
    "schemaVersion",
    "truncated",
    ...JSON_SECTIONS,
  ]);
});

// A small fixture with one row per state the yield and role JSON holds; the multi-round fixture keeps its defaults.
const stateFixture = () =>
  facts({
    hosts: ["claude"],
    hostUsages: [
      {
        platform: "claude",
        userTurns: 2,
        userTurnsByStage: { "code review": 2 },
        subagentCount: 1,
        maxSubagentDepth: 0,
        rows: [
          {
            stage: "code review",
            phase: "review",
            role: "host",
            model: "claude-opus-5-5",
            effort: "high",
            input: 50_000,
            cacheRead: 100_000,
            output: 4000,
            turns: 3,
            toolCalls: 4,
            toolTurns: 2,
          },
          {
            stage: "code review",
            phase: "review",
            role: "subagent",
            model: "unpriced-model",
            effort: null,
            input: 4000,
            output: 300,
            turns: 2,
            toolCalls: 1,
            toolTurns: 1,
          },
        ],
        responses: [],
      },
    ],
    invocations: [
      invocation({
        phase: "review",
        platform: "codex",
        model: "gpt-6-sol",
        reportedModels: ["gpt-6-sol"],
        effort: "medium",
        usageSource: "session",
        usage: {
          input: 1000,
          output: 100,
          turns: 2,
          toolCalls: 1,
          toolTurns: 1,
          models: {
            "gpt-6-sol": {
              input: 1000,
              output: 100,
              turns: 2,
              toolCalls: 1,
              toolTurns: 1,
            },
          },
        },
        responses: [
          {
            stage: "code review",
            role: "delegate",
            agent: "delegate-1111222233334444",
            basis: "codex-token-count",
            coverage: "complete",
            observed: 2,
            uncachedInput: 1000,
            toolCalls: 1,
            toolTurns: 1,
          },
          {
            stage: "code review",
            role: "subagent",
            agent: "delegate-child-3333444455556666",
            basis: "codex-token-count",
            coverage: "partial",
            observed: 6,
            uncachedInput: 300,
          },
        ],
        subject: "1111222233334444",
        attempt: 1,
        slot: "codex[0]",
        reviewRound: 1,
      }),
      invocation({
        phase: "review",
        platform: "codex",
        model: "gpt-6-sol",
        reportedModels: ["gpt-6-sol"],
        effort: "medium",
        usageSource: "stdout",
        usage: {
          input: 2000,
          output: 200,
          turns: 1,
          models: {
            "gpt-6-sol": { input: 2000, output: 200, turns: 1 },
          },
        },
        subject: "5555666677778888",
        attempt: 1,
        slot: "codex[1]",
      }),
      bare({ reviewRound: 1 }),
      invocation({
        platform: "claude",
        model: "unpriced-model",
        reviewRound: 1,
        usageSource: "session",
        usage: { input: 5000, output: 500, turns: 2 },
      }),
    ],
    reviews: [],
    ...yieldFacts([
      {
        row: {
          platform: "codex",
          model: "gpt-6-sol",
          effort: "medium",
        },
        issues: [
          ["MUST", "accepted"],
          ["MUST", "accepted"],
          ["SHOULD", "accepted"],
          ["SHOULD", "accepted"],
          ["SHOULD", "accepted"],
          ["CONSIDER", "rejected"],
        ],
      },
      {
        row: {
          platform: "claude",
          model: "unpriced-model",
          effort: "medium",
        },
        issues: [
          ["SHOULD", "accepted"],
          ["SHOULD", "accepted"],
        ],
      },
      {
        row: { kind: "native", platform: "host", model: "native-model" },
        issues: [["CONSIDER", "rejected"]],
      },
    ]),
  });

test("diagnostics json: each yield and role state holds an explicit value", () => {
  const { model } = renderDiagnostics([stateFixture()], testPricer());
  const json = serializeJson(model);
  const { yields } = json.reviewHealth;

  assert.equal(yields.length, 3);

  const yieldOf = (platform: string, modelText: string) =>
    defined(
      yields.find(
        (row) => row.platform === platform && row.model === modelText
      ),
      `yield row ${platform} ${modelText}`
    );

  const priced = yieldOf("codex", "gpt-6-sol");

  assert.ok("low" in priced.cost);
  assert.ok("low" in priced.costPerAccepted);
  assert.equal(priced.costPerAccepted.low, priced.cost.low / 5);
  assert.equal(priced.accepted, 5);
  assert.equal(priced.costPartial, true);

  const unpriced = yieldOf("claude", "unpriced-model");

  assert.deepEqual(unpriced.cost, UNAVAILABLE);
  assert.deepEqual(unpriced.costPerAccepted, UNAVAILABLE);
  assert.equal(unpriced.costPartial, false);

  // A native row with no accepted finding has no cost per accepted one; its launch has no span.
  const native = yieldOf("host (native)", "native-model");

  assert.equal(native.accepted, 0);
  assert.deepEqual(native.costPerAccepted, { state: "notApplicable" });

  const host = defined(json.roles.find((row) => row.role === "host"));
  const subagent = defined(json.roles.find((row) => row.role === "subagent"));
  const delegate = defined(json.roles.find((row) => row.role === "delegate"));

  assert.equal(host.limited, false);
  assert.equal(host.coverage.unpricedUnits, 0);
  assert.deepEqual(host.coverage.usageGroups, exact(1));
  assert.equal(subagent.limited, true);
  assert.equal(subagent.coverage.unpricedUnits, 1);
  assert.equal(delegate.limited, false);
  assert.equal(delegate.coverage.unpricedUnits, 1);
  assert.equal(delegate.coverage.usageGroups.state, "notApplicable");
  assert.deepEqual(delegate.coverage.sources, {
    session: 2,
    stdout: 1,
    "stdout fallback": 0,
    unmeasured: 1,
  });
});

test("a launch that used two models counts once in the usage sources of every spend table", () => {
  const { model } = renderDiagnostics([
    facts({
      invocations: [
        invocation({
          dispatchRole: "writer",
          usageSource: "session",
          usage: {
            input: 30,
            output: 3,
            models: {
              alpha: { input: 10, output: 1 },
              beta: { input: 20, output: 2 },
            },
          },
        }),
      ],
    }),
  ]);

  const { roles, stages, tiers } = serializeJson(model);

  for (const rows of [roles, stages, tiers]) {
    assert.deepEqual(
      defined(rows).flatMap(({ coverage: { sources } }) =>
        "session" in sources ? [sources["session"]] : []
      ),
      [1]
    );
  }
});

test("diagnostics json: 30 cost-driver groups list all 30 ranked, with the remainder's cost per tier", () => {
  // Group i takes 500k input tokens at $2 per million: $(30 - i), written to the cent.
  const { model } = renderDiagnostics(
    [
      facts({
        invocations: Array.from({ length: 30 }, (_, i) =>
          invocation({
            effort: `e${String(i).padStart(2, "0")}`,
            dispatchRole: i % 2 === 0 ? "writer" : "explorer",
            usage: { input: (30 - i) * 500_000, output: 0 },
          })
        ),
      }),
    ],
    testPricer()
  );

  const json = serializeJson(model);

  assert.equal(json.costDrivers.length, 30);
  assert.equal(json.omitted.costDrivers, 18);
  assert.deepEqual(
    json.costDrivers.map((d) => d.models[0]?.effort).slice(0, 3),
    ["e00", "e01", "e02"]
  );

  const share = (index: number) =>
    defined(json.costDrivers[index]).cumulativeShare;

  assert.deepEqual(share(29), { state: "exact", value: 100 });

  // The remainder holds groups 12 to 29: writers $18 down to $2 and explorers $17 down to $1.
  assert.deepEqual(json.omitted.remainderByTier, [
    { tier: "utility", cost: { low: 81, high: 81 } },
    { tier: "coding", cost: { low: 90, high: 90 } },
  ]);
});

// SECTION: Recovery, review churn and cost heuristics

const churnKey = "review-aaaaaaaaaaaaaaaa";

const churnHostUsage = (input = 300_000) => ({
  platform: "claude",
  rows: [
    {
      stage: "implementation" as const,
      role: "host" as const,
      model: "claude-opus-5-5",
      effort: "high",
      input,
      output: 0,
    },
  ],
});

// One round whose host counters cost $1.50 at the test rates.
const churnRound = (round: number, input = 100_000) => ({
  review: churnKey,
  round,
  hostTokens: input,
  hostModels: { "claude-opus-5-5#high": { input, output: 0 } },
});

const churnFacts = (overrides: Partial<RunFacts> = {}) =>
  facts({
    startedAt: "2026-11-23T12:00:00Z",
    phases: [{ key: churnKey, name: "code review", outcome: "complete" }],
    hostUsages: [churnHostUsage()],
    invocations: [],
    reviews: [1, 2, 3].map((round) =>
      reviewRow({
        phase: churnKey,
        round,
        accepted: 1,
        rejected: 0,
      })
    ),
    roundTiming: capTiming(churnKey, 2),
    roundWorkload: [1, 2, 3].map((round) => churnRound(round)),
    ...overrides,
  });

const recoveryOfRun = (runs: RunFacts[], pricer = testPricer()) =>
  renderDiagnostics(runs, pricer).model.recovery;

const slottedLaunch = (overrides: Partial<InvocationFacts>) =>
  invocation({
    slot: "codex[0]",
    subject: "1111222233334444",
    durationMs: 10_000,
    ...overrides,
  });

test("recovery: failed attempts and driver time count every failed launch, apart from the cause groups", () => {
  const { failedAttempts, failedDriverMs, byCause } = recoveryOfRun([
    facts({
      invocations: [
        slottedLaunch({ attempt: 1, outcome: "timeout", durationMs: 7000 }),
        slottedLaunch({ attempt: 2, outcome: "ok" }),
        slottedLaunch({
          attempt: 3,
          outcome: "ok",
          slot: "codex[1]",
          superseded: true,
        }),
        slottedLaunch({
          attempt: 4,
          outcome: "ok",
          slot: "codex[2]",
          nudge: true,
        }),
      ],
    }),
  ]);

  // Only the timed-out first attempt failed; its cause group holds the retry that followed, so the two sets and their driver times differ.
  assert.deepEqual(failedAttempts, { state: "exact", value: 1 });
  assert.deepEqual(failedDriverMs, { state: "exact", value: 7000 });
  assert.deepEqual(Object.keys(byCause).toSorted(), [
    "nudge",
    "superseded generation",
    "timeout",
  ]);
  assert.deepEqual(defined(byCause["timeout"]).driverMs, {
    state: "exact",
    value: 10_000,
  });
});

test("recovery: a cause with a retry that has no usage marks its cost partial", () => {
  const reportedModels = ["gpt-6-sol"];
  const usage = { input: 1000, cacheRead: 2000, output: 40 };

  const runs = [
    facts({
      startedAt: "2026-11-23T12:00:00Z",
      invocations: [
        slottedLaunch({
          attempt: 1,
          outcome: "timeout",
          reportedModels,
          usage,
        }),
        slottedLaunch({
          attempt: 2,
          outcome: "timeout",
          reportedModels,
          usage,
        }),
        bare({
          slot: "codex[0]",
          subject: "1111222233334444",
          durationMs: 10_000,
          attempt: 3,
          outcome: "ok",
          reportedModels,
        }),
        slottedLaunch({
          attempt: 3,
          outcome: "ok",
          slot: "codex[1]",
          nudge: true,
          reportedModels,
          usage,
        }),
      ],
    }),
  ];

  const { byCause } = recoveryOfRun(runs);
  const timeout = defined(byCause["timeout"]);
  const nudge = defined(byCause["nudge"]);

  assert.deepEqual([timeout.count, timeout.partial], [2, true]);
  assert.equal("low" in timeout.cost, true);
  assert.deepEqual([nudge.count, nudge.partial], [1, false]);
});

test("recovery: a run without a failed attempt keeps an exact zero", () => {
  const { failedAttempts, failedDriverMs } = recoveryOfRun([
    facts({
      invocations: [
        invocation({
          slot: "codex[0]",
          subject: "1111222233334444",
          attempt: 1,
          outcome: "ok",
        }),
        invocation({
          slot: "codex[0]",
          subject: "1111222233334444",
          attempt: 2,
          outcome: "ok",
        }),
      ],
    }),
  ]);

  assert.deepEqual(failedAttempts, { state: "exact", value: 0 });
  assert.deepEqual(failedDriverMs, { state: "exact", value: 0 });
});

test("review churn: a round past the cap is churn, priced from the round's host counters", () => {
  const churn = recoveryOfRun([churnFacts()]).reviewChurn;

  assert.equal(churn.rounds, 1);
  assert.deepEqual(churn.cost, { low: 1.5, high: 1.5 });
  assert.equal(churn.partial, false);
  assert.deepEqual(defined(churn.byRun[0]).pastCapReviews.length, 1);
  assert.equal(defined(churn.byRun[0]).pastCapRounds, 1);

  assert.equal(churn.share.state, "exact");
});

test("review churn: an under-cap fix-induced round is churn but not past the cap", () => {
  const scenario = churnFacts({
    reviews: [1, 2].map((round) =>
      reviewRow({
        phase: churnKey,
        round,
        accepted: 1,
        rejected: 0,
        ...(round === 2 && { fixInduced: 1 }),
      })
    ),
    roundTiming: capTiming(churnKey, 5),
    roundWorkload: [churnRound(1), churnRound(2)],
  });

  const [first] = recoveryOfRun([scenario]).reviewChurn.byRun;

  assert.equal(defined(first).rounds, 1);
  assert.equal(defined(first).pastCapRounds, 0);
  assert.deepEqual(defined(first).pastCapCost, { low: 0, high: 0 });
  assert.deepEqual(defined(first).cost, { low: 1.5, high: 1.5 });
});

test("review churn: a run with zero priced cost has no share", () => {
  const free = resolvePricing(
    { asOf: "2026-11-23", source: [], models: {} },
    { "claude-opus-5-5": { rates: { input: 0, output: 0 } } }
  );

  const { share, cost } = recoveryOfRun([churnFacts()], free).reviewChurn;

  assert.deepEqual(cost, { low: 0, high: 0 });
  assert.deepEqual(share, { state: "unavailable" });
});

test("review churn: a band-straddling host round keeps the low-high range", () => {
  const scenario = churnFacts({
    roundWorkload: [1, 2, 3].map((round) => ({
      ...churnRound(round),
      hostModels: {
        "bounded-model": { input: 10_000, output: 1000, turns: 2 },
      },
    })),
  });

  const { cost } = recoveryOfRun([scenario]).reviewChurn;

  assert.ok(
    "low" in cost && cost.low < cost.high,
    "the tier bound stays a range"
  );
});

test("review churn: an unmeasured slot in a round that is not churn leaves the churn complete", () => {
  const scenario = churnFacts({
    invocations: [
      bare({
        phase: churnKey,
        reviewRound: 1,
        slot: "codex[0]",
      }),
    ],
  });

  const { reviewChurn } = recoveryOfRun([scenario]);

  assert.equal(reviewChurn.rounds, 1);
  assert.equal(reviewChurn.partial, false);
});

test("review churn: an unattributed review launch on a churned review marks the churn partial and is counted", () => {
  const scenario = churnFacts({
    invocations: [
      invocation({
        phase: churnKey,
        slot: "codex[0]",
        subject: "1111222233334444",
      }),
    ],
  });

  const { reviewChurn } = recoveryOfRun([scenario]);

  assert.equal(reviewChurn.rounds, 1);
  assert.equal(reviewChurn.partial, true);
  assert.equal(reviewChurn.unattributedReviewLaunches, 1);
});

const hotFacts = (overrides: Partial<RunFacts> = {}) =>
  facts({
    startedAt: "2026-11-23T12:00:00Z",
    invocations: [],
    hostUsages: [churnHostUsage(200_000)],
    ...overrides,
  });

const findingsOf = (runs: RunFacts[], source: string) =>
  only(renderDiagnostics(runs, testPricer()).model.findings, source);

const subagentUsage = (input: number) => {
  const usage = churnHostUsage(input);

  return {
    ...usage,
    rows: usage.rows.map((row) => ({ ...row, role: "subagent" as const })),
  };
};

test("H11: a subagent driver group above 35% of the run cost and $1 fires with a host usage source, and a dominant host does not", () => {
  assert.deepEqual(findingsOf([hotFacts()], "H11"), []);

  const host = churnHostUsage(600_000);

  const found = findingsOf(
    [
      hotFacts({
        hostUsages: [
          { ...host, rows: [...host.rows, ...subagentUsage(400_000).rows] },
        ],
      }),
    ],
    "H11"
  );

  assert.equal(found.length, 1);
  assertStructure(found[0], "token-economy");
  assert.equal(defined(found[0]).component, "SKILL.md");
  assert.deepEqual(defined(found[0]).sources, {
    state: "listed",
    attempts: [],
    reviews: [],
    omitted: { state: "exact", value: 0 },
    recordKind: "host usage",
  });
});

test("H11: a native voice subagent group names SKILL.md", () => {
  const usage = subagentUsage(400_000);

  const found = findingsOf(
    [
      hotFacts({
        hostUsages: [
          {
            ...usage,
            rows: usage.rows.map((row) => ({
              ...row,
              dispatchRole: "voice" as const,
            })),
          },
        ],
      }),
    ],
    "H11"
  );

  assert.equal(found.length, 1);
  assert.equal(defined(found[0]).component, "SKILL.md");
});

test("H11: a group at or below $1 stays silent however large its share", () => {
  assert.deepEqual(
    findingsOf([hotFacts({ hostUsages: [subagentUsage(60_000)] })], "H11"),
    []
  );
});

const writerEntry = (name: "implementation" | "code review") =>
  hostAgent({
    agent: "subagent-1",
    stage: name,
    dispatchRole: "writer",
    models: { "claude-opus-5-5": { input: 60_000, output: 0 } },
  });

test("H11: one agent holding most of the run cost across two stages fires with an agent source", () => {
  const scenario = facts({
    startedAt: "2026-11-23T12:00:00Z",
    invocations: [],
    hostUsages: [
      hostUsageWith(
        [writerEntry("implementation"), writerEntry("code review")],
        {
          rows: [
            {
              stage: "plan",
              role: "host",
              model: "claude-haiku-5",
              effort: null,
              input: 1000,
              output: 0,
            },
          ],
        }
      ),
    ],
  });

  const agentLeg = findingsOf([scenario], "H11").filter(
    (finding) => "agents" in finding.sources
  );

  assert.equal(agentLeg.length, 1);
  assert.equal(defined(agentLeg[0]).component, "references/verbs/implement.md");
});

// SECTION: Reconciliation checks

const reconcileOf = (runs: RunFacts[]) => {
  const { reconcile, warnings } = reportOf(runs, testPricer());

  return {
    warnings: warnings.filter((w) => w.includes("reconcile ")),
    failed: reconcile.filter((c) => !c.passed),
    all: reconcile,
  };
};

const rerunKey = (generation: number) =>
  `${YIELD_REVIEW}/2/g${generation}/R2-F001`;

/** The multi-group fixture plus a round that ran twice: an earlier-generation issue folds into the current one and the slot retried. */
const rerunFixture = () => {
  const base = multiRoundFixture();
  const { rows, issues } = defined(base.reviewYield);

  return {
    ...base,
    reviewYield: {
      rows,
      issues: [
        ...issues,
        ...[1, 2].map((generation) => ({
          key: rerunKey(generation),
          canonical: rerunKey(2),
          severity: "MUST" as const,
          ruling: "accepted" as const,
          rows: [0],
        })),
      ],
    },
    yieldIssues: { distinct: 7, unresolved: 0 },
    roundTiming: defined(base.roundTiming).map((round) => ({
      ...round,
      slots: round.slots.map((timed) => ({
        ...timed,
        attempts: [
          ...timed.attempts,
          { surface: "cli" as const, startMs: 120_000, endMs: 130_000 },
        ],
      })),
    })),
  };
};

test("reconcile: a consistent multi-group fixture with a re-run round records every check passed and no warning", () => {
  const { all, failed, warnings } = reconcileOf([rerunFixture()]);

  assert.deepEqual(
    all.map(({ check, passed }) => [check, passed]),
    [
      ["usage-counted-once", true],
      ["drivers-sum", true],
      ["yield-total", true],
      ["yield-unresolved", true],
      ["round-critical", true],
      ["stage-split", true],
      ["stage-times", true],
    ]
  );
  assert.deepEqual([failed, warnings], [[], []]);
});

test("reconcile: a usage row found in two runs warns usage-counted-once with both values", () => {
  const { failed, warnings } = reconcileOf([facts({ usageCountedOnce: 2 })]);

  assert.deepEqual(failed, [
    { check: "usage-counted-once", passed: false, values: [2, 0] },
  ]);
  assert.deepEqual(warnings, [
    "- Coverage warning: reconcile usage-counted-once: 2 != 0",
  ]);
});

test("reconcile: a yield fold that drops a finding warns yield-total with both values", () => {
  const base = rerunFixture();

  const { failed, warnings } = reconcileOf([
    { ...base, yieldIssues: { distinct: 8, unresolved: 0 } },
  ]);

  assert.deepEqual(failed, [
    { check: "yield-total", passed: false, values: [8, 7] },
  ]);
  assert.deepEqual(warnings, [
    "- Coverage warning: reconcile yield-total: 8 != 7",
  ]);
});

test("reconcile: a duplicate with no finding id warns only yield-unresolved", () => {
  const base = rerunFixture();

  const { failed } = reconcileOf([
    { ...base, yieldIssues: { distinct: 7, unresolved: 2 } },
  ]);

  assert.deepEqual(
    failed.map(({ check, values }) => [check, values]),
    [["yield-unresolved", [2, 0]]]
  );
});

test("reconcile: a round with no critical slot and no reason warns round-critical", () => {
  const { failed } = reconcileOf([
    facts({ roundTiming: [{ review: YIELD_REVIEW, round: 1, slots: [] }] }),
  ]);

  assert.deepEqual(failed, [
    { check: "round-critical", passed: false, values: [1, 0] },
  ]);
});

test("reconcile: the check function fails drivers that miss the priced total by a cent and a stage that its parts miss", () => {
  const clean = {
    usageCountedOnce: 0,
    driverCents: [100, 100],
    yieldIssues: [3, 3],
    yieldUnresolved: 0,
    roundsWithoutCritical: 0,
    stagesSplitWrong: 0,
    runsTimedWrong: 0,
  } as const;

  assert.deepEqual(
    reconcileChecks(clean).filter((c) => !c.passed),
    []
  );
  assert.deepEqual(
    reconcileChecks({ ...clean, driverCents: [99, 100] }).filter(
      (c) => !c.passed
    ),
    [{ check: "drivers-sum", passed: false, values: [99, 100] }]
  );
  assert.deepEqual(
    reconcileChecks({ ...clean, stagesSplitWrong: 1 }).filter((c) => !c.passed),
    [{ check: "stage-split", passed: false, values: [1, 0] }]
  );
});

// One run whose writer agents each hold `input` tokens of the run's only spend, as host rows and as response entries.
const writerRun = (agents: readonly string[], input = 100_000) =>
  facts({
    startedAt: "2026-11-23T12:00:00Z",
    invocations: [],
    hostUsages: [
      hostUsageWith(
        agents.map((agent) =>
          hostAgent({
            agent,
            dispatchRole: "writer",
            models: { "claude-opus-5-5": { input, output: 0 } },
          })
        ),
        {
          rows: agents.map((agent) => ({
            stage: "implementation",
            role: "subagent",
            agent,
            dispatchRole: "writer",
            model: "claude-opus-5-5",
            effort: null,
            input,
            output: 0,
          })),
        }
      ),
    ],
  });

test("H11: one agent that dominates both its group and the agent total yields one finding citing both", () => {
  const found = findingsOf([writerRun(["subagent-1"], 200_000)], "H11");

  assert.equal(found.length, 1);
  assert.deepEqual(defined(found[0]).sources, {
    state: "listed",
    attempts: [],
    reviews: [],
    agents: [{ run: 1, id: "subagent-1" }],
    omitted: { state: "exact", value: 0 },
    recordKind: "host usage",
  });
  assert.match(defined(found[0]).evidence, /claude subagent[^\n]*Writer 1/u);
});

test("H11: a two-run report merges a group with the agent row of its own run only", () => {
  const found = findingsOf(
    [writerRun(["subagent-1"], 1000), writerRun(["subagent-1"], 200_000)],
    "H11"
  );

  assert.equal(found.length, 1);
  assert.equal(defined(found[0]).run, 2);
  const { sources } = defined(found[0]);

  assert.deepEqual("agents" in sources && sources.agents, [
    { run: 2, id: "subagent-1" },
  ]);
});

test("H11: a group of several agents keeps its own finding beside each agent finding", () => {
  const found = findingsOf([writerRun(["subagent-1", "subagent-2"])], "H11");

  const groupOnly = found.filter((f) => !("agents" in f.sources));
  const agentOnly = found.filter((f) => !("recordKind" in f.sources));

  assert.equal(found.length, 3);
  assert.equal(groupOnly.length, 1);
  assert.equal(agentOnly.length, 2);
});

test("H12: review churn past the cap fires per run and cites the reviews; the other run stays silent", () => {
  const quiet = churnFacts({
    reviews: [1, 2].map((round) =>
      reviewRow({
        phase: churnKey,
        round,
        accepted: 1,
        rejected: 0,
      })
    ),
    roundTiming: capTiming(churnKey, 3),
    roundWorkload: [churnRound(1), churnRound(2)],
  });

  const found = findingsOf(
    [churnFacts({ roundTiming: capTiming(churnKey, 1) }), quiet],
    "H12"
  );

  assert.equal(found.length, 1);
  assert.equal(defined(found[0]).run, 1);
  assert.equal(defined(found[0]).component, "references/review-rules.md");
});

test("H12: under-cap fix-induced churn above the thresholds does not fire", () => {
  const scenario = churnFacts({
    reviews: [1, 2].map((round) =>
      reviewRow({
        phase: churnKey,
        round,
        accepted: 1,
        rejected: 0,
        fixInduced: 1,
      })
    ),
    roundTiming: capTiming(churnKey, 5),
    roundWorkload: [1, 2].map((round) => churnRound(round)),
  });

  assert.equal(findingsOf([scenario], "H12").length, 0);
  assert.ok(
    defined(recoveryOfRun([scenario]).reviewChurn.byRun[0]).rounds > 0,
    "the churn is measured and only H12 stays silent"
  );
});

// SECTION: Provenance, Summary and agent efficiency values

// A session-sourced launch whose reported model has a test rate, so the report prices it.
const pricedInvocation = () =>
  invocation({
    usageSource: "session",
    reportedModels: ["gpt-6-sol"],
    usage: {
      input: 1_000_000,
      output: 100_000,
      models: { "gpt-6-sol": { input: 1_000_000, output: 100_000 } },
    },
  });

test("summary and provenance: Verb and Level come from the first run with a value; startedAt is the earliest valid instant", () => {
  const json = reportOf(
    [
      // An empty verb and level do not pass the gate, so the run holds neither.
      sanitizeFacts({
        ...facts({ startedAtInstant: "2026-11-23T12:00:00.000Z" }),
        verb: "",
        level: "",
      }),
      facts({
        verb: "design",
        level: "high",
        startedAtInstant: "2026-11-22T09:00:00.000Z",
      }),
      facts({ verb: "review", level: "low", startedAtInstant: "not a date" }),
    ],
    testPricer()
  );

  assert.equal(json.summary.runs, 3);
  assert.deepEqual(json.summary.verb, { state: "value", value: "design" });
  assert.deepEqual(json.summary.level, { state: "value", value: "high" });
  assert.deepEqual(json.provenance.startedAt, {
    state: "value",
    value: "2026-11-22T09:00:00.000Z",
  });
});

const rateDayRuns = (count: number) =>
  Array.from({ length: count }, (_, index) =>
    facts({
      startedAt: `2026-11-${String(10 + index).padStart(2, "0")}`,
      invocations: [pricedInvocation()],
    })
  );

test("provenance: the rate basis day joins up to eight days and counts more", () => {
  for (const [count, expected] of [
    [2, "2026-11-10, 2026-11-11"],
    [9, "9 rate days or base-rate fallbacks"],
  ] as const) {
    assert.deepEqual(
      reportOf(rateDayRuns(count), testPricer()).provenance.rateBasis
        .effectiveDay,
      { state: "value", value: expected }
    );
  }
});

const provenanceOf = (collection?: RunFacts["collection"]) =>
  serializeJson(
    renderDiagnostics(
      [facts({ ...(collection && { collection }) })],
      testPricer()
    ).model
  ).provenance;

test("provenance: collection and retro state hold explicit states", () => {
  assert.equal(provenanceOf().collection.state, "unknown");
  assert.equal(
    provenanceOf({ ...EMPTY_RUN.collection, completed: 2 }).collection.state,
    "complete for observed captures"
  );
  assert.equal(
    provenanceOf({ ...EMPTY_RUN.collection, completed: 2, partial: 1 })
      .collection.state,
    "partial"
  );
  assert.equal(provenanceOf().retroState.state, "value");
});

const lifecycleOutcome = (outcome: string) =>
  defined(
    reportOf(
      [
        sanitizeFacts({
          ...facts(),
          invocations: [
            {
              ...bare({ outcome }),
              lifecycleSteps: [step("debug-config", "ok")],
            },
          ],
        }),
      ],
      testPricer()
    ).invocations[0]
  ).outcome;

test("invocations: a healthy attempt holds no lifecycle steps; a failed one holds each step", () => {
  assert.doesNotMatch(lifecycleOutcome("ok"), /lifecycle debug-config/u);
  assert.match(
    lifecycleOutcome("timeout"),
    /lifecycle debug-config ok 120\/5000 ms/u
  );
});

const subagentResponse = (overrides: Partial<HostResponseAggregate>) =>
  hostAgent({
    agent: "subagent-1",
    observed: 4,
    uncachedInput: 40,
    cacheWrite: 20,
    ...overrides,
  });

const responseRowOf = (coverage: "complete" | "partial") =>
  defined(
    renderDiagnostics(
      [
        facts({
          hostUsages: [hostUsageWith([subagentResponse({ coverage })])],
        }),
      ],
      testPricer()
    ).model.agents.responseRows.find(
      (row) => row.agent.state === "value" && row.agent.value === "subagent-1"
    )
  );

test("response tables: New input / turn adds cache writes to uncached input, and a partial group marks it partial", () => {
  const exact = responseRowOf("complete");
  const partial = responseRowOf("partial");

  assert.deepEqual(exact.newInputPerTurn, {
    state: "exact",
    value: 15,
    partial: false,
  });
  assert.equal(
    partial.newInputPerTurn.state === "exact" &&
      partial.newInputPerTurn.partial,
    true
  );
});

const agentEntry = (
  stage: HostResponseAggregate["stage"],
  model: string,
  input: number
) =>
  hostAgent({
    agent: "subagent-1",
    stage,
    dispatchRole: "writer",
    models: { [model]: { input, output: 0 } },
  });

test("agent rows: one agent over two stages prices each row from its own entries and sorts by cost", () => {
  const { agents } = reportOf(
    [
      facts({
        hostUsages: [
          hostUsageWith([
            agentEntry("implementation", "claude-haiku-5", 1_000_000),
            agentEntry("code review", "claude-opus-5-5", 100_000),
          ]),
        ],
      }),
    ],
    testPricer()
  );

  const rows = agents.responseRows.filter(
    (row) => row.agent.state === "value" && row.agent.value === "subagent-1"
  );

  assert.deepEqual(
    rows.map((row) => [row.stage, row.model]),
    [
      ["code review", { state: "value", value: "claude-opus-5-5" }],
      ["implementation", { state: "value", value: "claude-haiku-5" }],
    ]
  );
  // Opus costs $1.50 and Haiku $0.25: each row prices its own entries and the dearer row sorts first.
  assert.deepEqual(
    rows.map((row) => row.cost),
    [
      { low: 1.5, high: 1.5 },
      { low: 0.25, high: 0.25 },
    ]
  );

  const [agent] = agents.rows;

  assert.deepEqual(defined(agent).cost, { low: 1.75, high: 1.75 });
  assert.equal(defined(agent).costPartial, false);
});

const smallInvocation = (id: string) =>
  invocation({ slot: id, usage: { input: 2000, output: 0 } });

test("H5: reasoning tokens outside the output count toward the dominant invocation", () => {
  const reasoning = invocation({
    slot: "opencode[0]",
    platform: "opencode",
    usage: {
      input: 1000,
      output: 0,
      reasoning: 9000,
    },
  });

  const found = only(
    unpricedFindings(
      facts({
        invocations: [
          reasoning,
          smallInvocation("codex[1]"),
          smallInvocation("codex[2]"),
        ],
      })
    ),
    "H5"
  );

  assert.equal(found.length, 1);
  assert.match(
    defined(found[0]).evidence,
    /10,000 of 14,000 measured uncached/u
  );
});

// SECTION: JSON completeness and the Tier table fold

const nullPaths = (value: unknown, at = "$"): string[] => {
  if (value === null) {
    return [at];
  }

  if (Array.isArray(value)) {
    return value.flatMap((item, index) => nullPaths(item, `${at}[${index}]`));
  }

  return typeof value === "object"
    ? Object.entries(value).flatMap(([key, item]) =>
        nullPaths(item, `${at}.${key}`)
      )
    : [];
};

test("diagnostics json: a full, a sparse and a two-run report hold no bare null", () => {
  const pricer = testPricer();

  for (const runs of [
    [multiRoundFixture()],
    [multiRoundFixture(), facts({ invocations: [], phases: [] })],
    [facts({ invocations: [bare()], phases: [] })],
  ]) {
    const json = serializeJson(renderDiagnostics(runs, pricer).model);

    assert.deepEqual(nullPaths(json), []);
  }
});

/** Host, subagent and delegate usage that is all priced, plus `launches` more delegate launches. */
const spendRun = (launches: InvocationFacts[] = []) =>
  facts({
    hostUsages: [
      {
        platform: "claude",
        userTurns: 3,
        userTurnsByStage: { plan: 3 },
        rows: (["host", "subagent"] as const).map((role) => ({
          stage: "plan" as const,
          role,
          model: "claude-opus-5-5",
          effort: null,
          input: 1000,
          output: 100,
          cacheRead: 0,
          turns: 2,
        })),
      },
    ],
    invocations: [
      invocation({
        usageSource: "session",
        usage: { input: 500, output: 50, turns: 1 },
      }),
      ...launches,
    ],
  });

test("roles, tiers and stages hold equal cost and token totals, and user turns on the host alone", () => {
  const json = reportOf([spendRun()], testPricer());

  const totals = [json.roles, json.tiers, json.stages].map((rows) => [
    rows.reduce((n, r) => n + ("low" in r.cost ? r.cost.low : 0), 0),
    rows.reduce((n, r) => n + ("value" in r.tokens ? r.tokens.value : 0), 0),
  ]);

  assert.ok((defined(totals[0])[0] ?? 0) > 0);
  assert.deepEqual(totals[1], totals[0]);
  assert.deepEqual(totals[2], totals[0]);

  assert.deepEqual(
    json.tiers.map((row) => [
      row.tier,
      row.userTurns,
      row.coverage.usageGroups,
      row.coverage.sources,
    ]),
    [
      ["host", exact(3), exact(1), { state: "notApplicable" }],
      [
        "unknown",
        { state: "notApplicable" },
        exact(1),
        { state: "notApplicable" },
      ],
      [
        "reasoning",
        { state: "notApplicable" },
        { state: "notApplicable" },
        { session: 1, stdout: 0, "stdout fallback": 0, unmeasured: 0 },
      ],
    ]
  );
});

test("a usage gap reaches the reader once, in the measurement gaps line", () => {
  const { text } = renderDiagnostics([
    facts({
      hostUsages: [],
      invocations: [
        invocation({
          usageSource: "session",
          usage: { input: 500, output: 50, turns: 1 },
        }),
      ],
    }),
  ]);

  assert.equal(text.match(/the host's usage was not read/gu)?.length, 1);
  assert.match(text, /^- Measurement gaps: .*the host's usage was not read/mu);
});

test("a stage counts its unpriced and unmeasured usage", () => {
  const { stages } = reportOf(
    [
      spendRun([
        invocation({
          phase: "implement",
          model: "unlisted-model",
          usageSource: "session",
          usage: { input: 10, output: 1 },
        }),
        bare({ phase: "implement" }),
      ]),
    ],
    testPricer()
  );

  const unpriced = defined(
    stages.find((row) => row.coverage.unpricedUnits > 0)
  );

  assert.equal(unpriced.coverage.unpricedUnits, 1);
  assert.deepEqual(unpriced.coverage.sources, {
    session: 1,
    stdout: 0,
    "stdout fallback": 0,
    unmeasured: 1,
  });
});

const runWithDelegateCoverage = (coverage: InvocationFacts["coverage"]) =>
  facts({
    hostUsages: [
      {
        platform: "claude",
        rows: [
          {
            stage: "implementation",
            role: "host",
            model: "claude-haiku-5",
            effort: null,
            input: 10,
            cacheRead: 10,
            output: 1,
            turns: 1,
            toolCalls: 1,
            toolTurns: 1,
          },
        ],
      },
    ],
    invocations: [
      invocation({
        platform: "opencode",
        usageSource: "session",
        ...(coverage && { coverage }),
        usage: {
          input: 100,
          cacheRead: 100,
          output: 10,
          turns: 3,
          toolCalls: 2,
          toolTurns: 2,
          models: {
            "a#high": {
              input: 60,
              cacheRead: 60,
              output: 6,
              turns: 2,
              toolCalls: 1,
              toolTurns: 1,
            },
            "b#high": {
              input: 40,
              cacheRead: 40,
              output: 4,
              turns: 1,
              toolCalls: 1,
              toolTurns: 1,
            },
          },
        },
      }),
    ],
  });

test("a delegate with an unrecorded step makes each turn and tool count that includes it a lower bound", () => {
  const report = reportOf(
    [runWithDelegateCoverage(["unrecorded steps"])],
    testPricer()
  );

  assert.deepEqual(report.summary.llmTurns, lowerBound(4));
  assert.deepEqual(report.summary.toolCalls, lowerBound(3));
  assert.deepEqual(report.summary.toolTurns, lowerBound(3));
  assert.ok(report.summary.cacheHit.state === "exact");
  assert.equal(report.summary.cacheHit.partial, true);
  assert.ok(
    report.summary.gaps.some((gap) =>
      gap.includes("delegate's usage is incomplete: unrecorded steps")
    )
  );

  const role = delegateRoleOf(report);
  assert.deepEqual(role.llmTurns, lowerBound(3));
  assert.deepEqual(role.toolCalls, lowerBound(2));

  const review = report.stages.flatMap((s) =>
    s.llmTurns.state === "lowerBound" ? [s.llmTurns] : []
  );

  assert.deepEqual(review, [lowerBound(3)]);

  const tiers = report.tiers.flatMap((t) =>
    t.llmTurns.state === "lowerBound" ? [t.llmTurns] : []
  );

  assert.deepEqual(tiers, [lowerBound(3)]);

  const drivers = report.costDrivers.flatMap((r) =>
    r.llmTurns.state === "lowerBound" ? [r.llmTurns.value] : []
  );

  assert.deepEqual(
    drivers.toSorted((a, b) => a - b),
    [1, 2]
  );

  const plain = reportOf([runWithDelegateCoverage(undefined)], testPricer());

  assert.deepEqual(plain.summary.llmTurns, exact(4));
});

test("stdout usage beside an unrecorded step is a stdout fallback and one unmeasured unit", () => {
  const report = reportOf([
    facts({
      hostUsages: [
        {
          platform: "claude",
          rows: [
            {
              stage: "implementation",
              role: "host",
              model: "claude-haiku-5",
              effort: null,
              input: 10,
              output: 1,
              turns: 1,
            },
          ],
        },
      ],
      invocations: [
        invocation({
          platform: "opencode",
          usageSource: "stdout",
          coverage: ["unrecorded steps"],
          usage: { input: 100, output: 10 },
        }),
      ],
    }),
  ]);

  assert.deepEqual(report.summary.llmTurns, lowerBound(1));
  assert.deepEqual(delegateRoleOf(report).coverage.sources, {
    session: 0,
    stdout: 0,
    "stdout fallback": 1,
    unmeasured: 0,
  });
});

test("the agent table shows tokens, cache hit and LLM turns, and a delegate row its launch cost", () => {
  const { model } = renderDiagnostics(
    [
      facts({
        hostUsages: [
          hostUsageWith([
            hostAgent({
              agent: "subagent-1",
              models: {
                "claude-haiku-5": { input: 100, cacheRead: 300, output: 50 },
              },
            }),
          ]),
        ],
        invocations: [
          invocation({
            usage: { input: 1000, cacheRead: 1000, output: 100, turns: 3 },
            responses: [
              delegateAgent({ stage: "code review", agent: delegateIdOf(1) }),
            ],
          }),
        ],
      }),
    ],
    testPricer()
  );

  const rows = model.agents.responseRows;
  const host = defined(rows.find((r) => r.role === "subagent"));
  const delegate = defined(rows.find((r) => r.role === "delegate"));

  assert.deepEqual(host.tokens, { state: "exact", value: 450 });
  assert.deepEqual(host.cacheHit, {
    state: "exact",
    value: 0.75,
    partial: false,
  });
  assert.deepEqual(host.llmTurns, { state: "exact", value: 2 });
  assert.deepEqual(delegate.tokens, { state: "exact", value: 2100 });
  assert.deepEqual(delegate.llmTurns, { state: "exact", value: 3 });
  assert.deepEqual(delegate.cost, { low: 0.0032, high: 0.0032 });
});

// SECTION: Ranked findings, cache rebuild finding, and short phases

const usd = (value: number): PricedCost => ({
  low: value,
  high: value,
  priced: true,
  reasons: new Set(),
});

const rebuildFindings = (total: number, cost: number) =>
  only(
    heuristics(facts(), 1, undefined, {
      total: usd(total),
      groups: [],
      agents: [],
      nameOf: () => "Writer 1",
      rebuild: {
        cost: usd(cost),
        agent: {
          id: "subagent-1",
          dispatchRole: "writer",
          cost: usd(cost),
          count: 3,
          longestWaitMs: 400_000,
        },
      },
    }),
    "H13"
  );

test("H13 fires only above both the rebuild share and the dollar limit", () => {
  const finding = assertStructure(
    rebuildFindings(10, 1.01)[0],
    "token-economy"
  );

  assert.equal(finding.component, "references/templates/dispatch-rules.md");
  assert.deepEqual(finding.stake, { low: 1.01, high: 1.01 });
  assert.match(finding.evidence, /most in Writer 1/u);
  assert.match(finding.evidence, /3 rebuilds, longest wait 6m 40s/u);
  assert.match(finding.proposedFix, /waits inside the cache lifetime/u);

  assert.deepEqual(rebuildFindings(20, 2), [], "at the share limit");
  assert.deepEqual(rebuildFindings(5, 1), [], "at the dollar limit");
  assert.deepEqual(rebuildFindings(30, 2), [], "below the share limit");
  assert.deepEqual(rebuildFindings(2, 0.9), [], "below the dollar limit");
});

test("H13 names the agent that paid most of the run's cache rebuilds", () => {
  const { model } = renderDiagnostics(
    [
      facts({
        invocations: [],
        hostUsages: [
          {
            platform: "claude",
            rows: [
              {
                stage: "plan",
                role: "subagent",
                model: "claude-opus-5-5",
                effort: null,
                input: 0,
                output: 0,
                cacheWrite: 1_000_000,
                cacheWrite5m: 1_000_000,
                dispatchRole: "writer",
                agent: "subagent-1",
                rebuilds: {
                  count: 2,
                  longestWaitMs: 1_366_000,
                  bands: {
                    le200k: {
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
      }),
    ],
    testPricer()
  );

  const found = only(model.findings, "H13");

  assert.equal(found.length, 1);
  assert.match(
    defined(found[0]).evidence,
    /most in Writer 1: ~\$[\d.]+, 2 rebuilds, longest wait 22m 46s/u
  );
});

const failedTwice = (outcome: string, model: string, count = 2) =>
  Array.from({ length: count }, () =>
    invocation({
      // SAFETY: the failure classes under test are recorded outcome strings.
      outcome,
      model,
      usage: { input: 1000, output: 40 },
    })
  );

test("findings rank retro notes first, then by cost, then time", () => {
  const { findings } = reportOf(
    [
      facts({
        invocations: [
          ...failedTwice("no-report", "mystery"),
          ...failedTwice("quota", "gpt-6-sol"),
        ],
        observations: [observation()],
      }),
    ],
    testPricer()
  );

  assert.equal(findings.length, 3);
  const [note, costed, timed] = findings;
  assert.equal(note?.source, "retro", "the note leads a costed finding");
  assert.ok(costed && "low" in costed.stake);
  assert.ok(timed && "ms" in timed.stake);
});

test("findings of one heuristic and component keep every cause with its stake, the costliest first", () => {
  const causes = only(
    reportOf(
      [
        facts({ invocations: failedTwice("quota", "gpt-6-sol") }),
        facts({ invocations: failedTwice("quota", "gpt-6-sol", 3) }),
      ],
      testPricer()
    ).findings,
    "H1"
  );

  const lows = causes.map(({ stake }) => ("low" in stake ? stake.low : -1));
  assert.equal(causes.length, 2);
  assert.ok(defined(lows[1]) >= 0 && defined(lows[0]) > defined(lows[1]));
});

// SECTION: Report signals

test("a retro rule is kept only as none or a shipped-style heading reference", () => {
  assert.deepEqual(
    [
      "none",
      "SKILL.md#route",
      "skills/dispatch/references/review-rules.md#adjudicate",
      "references/review-rules.md",
      "references/review-rules.md#Adjudicate it",
      "private rule",
      7,
      undefined,
    ].map((rule) => ruleOfForm(rule)),
    [
      "none",
      "SKILL.md#route",
      "references/review-rules.md#adjudicate",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]
  );
});

test("a checked rule stays on its finding", () => {
  const rule = "references/review-rules.md#adjudicate";

  const { findings } = reportOf(
    [facts({ observations: [observation({ rule })] })],
    testPricer()
  );

  assert.equal(only(findings, "retro")[0]?.rule, rule);
});

test("round rows hold past-cap, fix-induced and each ruling, per review of one kind in start order", () => {
  // The review that started first has the key that sorts last.
  const first = "review-bbbbbbbbbbbbbbbb";
  const second = "review-aaaaaaaaaaaaaaaa";
  const none = { MUST: 0, SHOULD: 0, CONSIDER: 0 };

  const ruled = {
    recurring: 0,
    accepted: 0,
    rejected: 0,
    duplicate: 0,
    deferred: 0,
    open: 0,
  };

  const slots = [{ slot: "codex[0]", attempts: [{ startMs: 0, endMs: 1000 }] }];

  const { model, output } = scanned(
    [
      facts({
        phases: [first, second].map((key) => ({ key, name: "code review" })),
        invocations: [],
        reviews: [
          {
            ...ruled,
            phase: second,
            round: 3,
            raised: none,
          },
          {
            ...ruled,
            phase: first,
            round: 1,
            accepted: 9,
            duplicate: 8,
            raised: { MUST: 8, SHOULD: 9, CONSIDER: 0 },
          },
          {
            ...ruled,
            phase: first,
            round: 2,
            rejected: 1,
            deferred: 1,
            open: 1,
            fixInduced: 1,
            raised: { MUST: 0, SHOULD: 2, CONSIDER: 1 },
          },
        ],
        // Round 1 of the second review has no saved findings.
        roundTiming: [
          { review: second, round: 1, cap: 2, slots },
          { review: first, round: 1, slots },
        ],
        roundWorkload: [
          { review: second, round: 1 },
          { review: first, round: 1 },
        ],
      }),
    ],
    testPricer()
  );

  assert.deepEqual(
    model.reviewHealth.roundRows.map((row) => [
      row.review,
      row.round,
      row.cap,
      valueOf(row.wallMs),
      row.raised,
      valueOf(row.fromFixes),
      [
        valueOf(row.accepted),
        valueOf(row.rejected),
        valueOf(row.duplicate),
        valueOf(row.deferred),
        valueOf(row.open),
      ],
    ]),
    [
      [
        "code review",
        1,
        undefined,
        1000,
        { MUST: 8, SHOULD: 9, CONSIDER: 0 },
        undefined,
        [9, 0, 8, 0, 0],
      ],
      [
        "code review",
        2,
        undefined,
        undefined,
        { MUST: 0, SHOULD: 2, CONSIDER: 1 },
        1,
        [0, 1, 0, 1, 1],
      ],
      [
        "code review 2",
        1,
        undefined,
        1000,
        UNAVAILABLE,
        undefined,
        [undefined, undefined, undefined, undefined, undefined],
      ],
      ["code review 2", 3, 2, undefined, none, 0, [0, 0, 0, 0, 0]],
    ]
  );

  for (const rows of [model.roundTiming, model.roundWorkload]) {
    assert.deepEqual(
      rows.map((row) => row.review),
      ["code review", "code review 2"]
    );
  }

  assert.doesNotMatch(output, /review-[a-f0-9]{16}/u);
  assert.deepEqual(
    model.phases.map((phase) => phase.phase),
    ["code review", "code review 2", "all phases"]
  );
});

const stageResponse = (
  stage: "plan" | "implementation" | "unattributed",
  observed: number
) => ({
  stage,
  agent: `subagent-${observed}`,
  role: "subagent" as const,
  basis: "claude-assistant-message" as const,
  coverage: "complete" as const,
  observed,
  uncachedInput: 1,
});

test("stage and role context rows list the most observed turns first and unattributed last", () => {
  const { contextEfficiency } = reportOf([
    facts({
      hostUsages: [
        {
          platform: "claude",
          rows: [],
          responses: [
            stageResponse("unattributed", 20),
            stageResponse("plan", 1),
            stageResponse("implementation", 9),
          ],
        },
      ],
    }),
  ]);

  assert.deepEqual(
    contextEfficiency.map((row) => row.stage),
    [
      // An unmeasured row follows the measured ones; the unattributed rows stay last.
      "implementation",
      "plan",
      "code review",
      "unattributed",
      "unattributed",
    ]
  );
});

const codexUsage = (): HostUsageFacts => ({
  ...measuredHostUsage(),
  platform: "codex",
});

const sourcedRun = (overrides: Partial<RunFacts> = {}) => {
  const [first, second] = measuredHostUsage().rows;

  return measuredRun({
    hostUsages: [
      {
        ...measuredHostUsage(),
        rows: [{ ...defined(first), surchargedCalls: 2 }, defined(second)],
        contextSources: {
          rows: [
            {
              group: "toolkit-results",
              name: "review run",
              tokens: 300,
              calls: 2,
              rereadTokens: 900,
            },
            { group: "own-output", tokens: 100, calls: 1, rereadTokens: 0 },
          ],
          rewritten: 50,
          turns: 4,
          averageContext: 500,
          largestContext: 700,
          compactions: 1,
          toolTurns: 3,
          singleCallTurns: 2,
        },
      },
    ],
    ...overrides,
  });
};

test("diagnostics report: names the calls priced too low without partial, the largest new context and the comparison", () => {
  const { text, model } = renderDiagnostics([sourcedRun()], testPricer(), {
    state: "compared",
    count: 3,
    partial: 1,
    cost: { low: 1, high: 1 },
    spanMs: 60_000,
    stages: [],
  });

  const { summary, contextSources } = model;

  assert.match(
    text,
    /- Cost warning: the cost is too low, (?:at least )?2 calls priced at the standard rate/u
  );
  assert.deepEqual(
    [summary.surchargedCalls, summary.costPartial, summary.gaps],
    [{ state: "lowerBound", value: 2, unmeasured: 2 }, false, []]
  );
  assert.equal(contextSources.state, "measured");
  assert.match(
    text,
    /- Cost .+, median of 3 earlier \S+ runs \$1\.00, 1 partial/u
  );
});

test("diagnostics report: another host reads context not measured", () => {
  const { text, model } = renderDiagnostics(
    [measuredRun({ hostUsages: [codexUsage()] })],
    testPricer()
  );

  assert.deepEqual(model.contextSources, { state: "notMeasured" });
  assert.doesNotMatch(text, /## Main agent context|median of/u);
});

const stageTimesCheck = (planMs: number) => {
  const { model } = renderDiagnostics(
    [
      measuredRun({
        stageTimes: { plan: planMs },
        captureSpan: { start: 0, end: 60_000 },
      }),
    ],
    testPricer()
  );

  return model.reconcile.find(({ check }) => check === "stage-times")?.passed;
};

test("reconcile: stage times that miss the capture span warn stage-times", () => {
  assert.equal(stageTimesCheck(60_000), true);
  assert.equal(stageTimesCheck(1000), false);
});

const MINUTE = 60_000;

const minuteSpan = (start: number, end: number) => ({
  start: start * MINUTE,
  end: end * MINUTE,
});

const waitedMinutes = (
  clock: Parameters<typeof userWaitsOf>[0],
  work: [number, number][],
  messages: number[],
  [start, end]: [number, number] = [0, 2000]
) =>
  Object.fromEntries(
    Object.entries(
      userWaitsOf(
        clock,
        minuteSpan(start, end),
        messages.map((at) => at * MINUTE),
        work.map(([from, to]) => minuteSpan(from, to))
      )
    ).map(([stage, ms]) => [stage, ms / MINUTE])
  );

test("a wait runs from the end of the last running work to the next message, and splits by stage", () => {
  const clock = [
    { stage: "spec" as const, atMs: 0 },
    { stage: "implementation" as const, atMs: 17 * MINUTE },
    { stage: "code review" as const, atMs: 189 * MINUTE },
  ];

  assert.deepEqual(
    waitedMinutes(
      clock,
      [
        [0, 13],
        [17, 198],
      ],
      [17, 207]
    ),
    { spec: 4, "code review": 9 }
  );
  // A gap that ends because work resumed is no wait.
  assert.deepEqual(
    waitedMinutes(
      clock,
      [
        [0, 10],
        [60, 70],
      ],
      [80]
    ),
    { implementation: 10 }
  );
  // A message while work runs ends no wait, and a second message adds nothing.
  assert.deepEqual(waitedMinutes(clock, [[0, 10]], [5, 12, 15]), { spec: 2 });
  // Only the part inside the capture span counts.
  assert.deepEqual(waitedMinutes(clock, [[0, 1]], [3, 12], [5, 8]), {});
  assert.deepEqual(waitedMinutes(clock, [[0, 1]], [12], [5, 8]), { spec: 3 });
});

test("an idle day before a follow-up request waits in the stage of the delivery", () => {
  const day = 24 * 60;

  const clock = clockFromRequests(
    [{ stage: "delivery", atMs: 0 }],
    [{ startMs: day * MINUTE, reopenedMs: (day + 5) * MINUTE }]
  );

  assert.deepEqual(waitedMinutes(clock, [[0, 10]], [day], [0, 2000]), {
    delivery: day - 10,
  });
});

test("the report holds the waiting time in total and for each stage, also for a stage without usage", () => {
  const timed = measuredRun({
    captureSpan: { start: 0, end: 20 * MINUTE },
    stageTimes: { spec: 15 * MINUTE, plan: 5 * MINUTE },
    userWaits: { spec: 4 * MINUTE },
  });

  const report = reportOf([timed], testPricer());
  const waitOf = (name: string) => stageOf(report, name).userWaitMs;

  assert.deepEqual(report.summary.userWaitMs, exact(4 * MINUTE));
  assert.deepEqual(waitOf("spec"), exact(4 * MINUTE));
  assert.deepEqual(waitOf("plan"), exact(0));
  assert.deepEqual(stageOf(report, "plan").timeMs, exact(5 * MINUTE));

  const mixed = reportOf([timed, measuredRun()], testPricer());
  assert.equal(mixed.summary.userWaitMs.state, "lowerBound");

  const unmeasured = reportOf(
    [measuredRun({ stageTimes: { plan: MINUTE } })],
    testPricer()
  );

  assert.deepEqual(unmeasured.summary.userWaitMs, UNAVAILABLE);
  assert.deepEqual(stageOf(unmeasured, "plan").userWaitMs, UNAVAILABLE);
  assert.deepEqual(stageOf(unmeasured, "plan").timeMs, exact(MINUTE));
});

/** A main agent on two models whose transcript reads more context than its usage states. */
const contextRun = (models: readonly string[]) =>
  measuredRun({
    hostUsages: [
      {
        ...measuredHostUsage(),
        rows: models.map((model) => ({
          stage: "plan",
          role: "host",
          model,
          effort: null,
          input: 1000,
          output: 1000,
          cacheRead: 100_000,
          cacheWrite: 10_000,
          cacheWrite5m: 10_000,
        })),
        contextSources: {
          rows: [
            {
              group: "own-output",
              tokens: 15_000,
              calls: 1,
              rereadTokens: 300_000,
            },
            {
              group: "user-messages",
              tokens: 15_000,
              calls: 1,
              rereadTokens: 100_000,
            },
          ],
          rewritten: 0,
          turns: 2,
          averageContext: 800,
          largestContext: 900,
          compactions: 0,
          toolTurns: 0,
          singleCallTurns: 0,
        },
      },
    ],
  });

const contextOf = (run: RunFacts) => {
  const { contextSources, roles } = renderDiagnostics(
    [run],
    testPricer()
  ).model;

  if (contextSources.state !== "measured") {
    throw new Error("context was not measured");
  }

  return { contextSources, roles };
};

const lowOf = (cost: CostValue | undefined) => {
  if (cost === undefined || !("low" in cost)) {
    throw new Error("no cost");
  }

  return cost.low;
};

test("diagnostics report: the source costs stay within the main agent's cost, which its token classes add up to", () => {
  const { contextSources, roles } = contextOf(
    contextRun(["claude-opus-5-5", "claude-haiku-5"])
  );

  const main = lowOf(defined(roles.find((r) => r.role === "host")).cost);

  const classes = Object.values(contextSources.costByClass).reduce(
    (n, cost) => n + lowOf(cost),
    0
  );

  const rows = contextSources.rows.reduce((n, row) => n + lowOf(row.cost), 0);

  assert.ok(Math.abs(classes - main) < 1e-9);

  // Sources hold more than the usage states, so they take all of the cache cost and no more.
  const cache =
    lowOf(contextSources.costByClass.cacheWrite) +
    lowOf(contextSources.costByClass.cacheRead);

  assert.ok(Math.abs(rows - cache) < 1e-9);
  assert.ok(rows < main);
  assert.deepEqual(
    [contextSources.averageContext, contextSources.largestContext],
    [800, 900]
  );
});

test("diagnostics report: an unpriced main agent leaves the context costs unavailable and keeps the tokens", () => {
  const { contextSources } = contextOf(contextRun(["unknown-model"]));
  const unavailable = { state: "unavailable" };

  assert.deepEqual(
    contextSources.rows.map(({ tokens, cost }) => [tokens, cost]),
    [
      [15_000, unavailable],
      [15_000, unavailable],
    ]
  );
  assert.deepEqual(Object.values(contextSources.costByClass), [
    unavailable,
    unavailable,
    unavailable,
    unavailable,
  ]);
});
