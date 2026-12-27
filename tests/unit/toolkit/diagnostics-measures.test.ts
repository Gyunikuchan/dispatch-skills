import assert from "node:assert/strict";
import { test } from "node:test";

import { resolvePricing } from "../../../skills/dispatch/scripts/lib/pricing.ts";
import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { sessionFacts } from "../../../skills/dispatch/scripts/toolkit/diagnostics.ts";
import type {
  RunFacts,
  YieldIssueFacts,
} from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-facts.ts";
import { reportData } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-model.ts";
import { renderDiagnostics } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-render.ts";
import { renderHtml } from "../../../skills/dispatch/scripts/toolkit/domain/html.ts";
import { workingTimeOf } from "../../../skills/dispatch/scripts/toolkit/domain/stages.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { reviewsSection } from "../../../skills/dispatch/scripts/toolkit/walkthrough-reviews.ts";
import { defined } from "../../helpers/guards.ts";
import { recordLevel } from "../../helpers/ledger-setup.ts";
import { facts, invocation } from "../../helpers/run-facts.ts";
import { sessionFixture } from "../../helpers/session-world.ts";
import { saveReviewedRound } from "./helpers/diagnosed-round.ts";
import { captureBody, writeCapture } from "./helpers/session.ts";

const pricer = defined(
  resolvePricing(
    {
      asOf: "2026-11-16",
      source: ["https://example.test/pricing"],
      models: { "gpt-6-sol": { rates: { input: 2, output: 10 } } },
    },
    undefined
  )
);

const modelOf = (...runs: RunFacts[]) => {
  const { model } = renderDiagnostics(runs, pricer);

  assert.ok(!model.truncated);

  return model;
};

const interval = (start: number, end: number) => ({ start, end });

test("working time counts overlapping work once, delegates before toolkit calls, and adds up", () => {
  const parts = workingTimeOf(
    interval(0, 100),
    [interval(80, 90)],
    // Two delegates overlap inside a `review run` call, and one starts before the span.
    [interval(10, 30), interval(20, 40), interval(-10, 5)],
    [interval(0, 50), interval(85, 95), interval(120, 130)]
  );

  assert.deepEqual(parts, { agentsMs: 35, toolkitMs: 20, mainMs: 35 });
});

test("the printed parts of the working time add up to the printed whole", () => {
  const { text } = renderDiagnostics([
    facts({
      captureSpan: { start: 0, end: 10_000 },
      workingTime: { agentsMs: 2900, toolkitMs: 3800, mainMs: 3300 },
    }),
  ]);

  assert.match(
    text,
    /Working time: 2s with a subagent or delegate running · 3s in toolkit calls only · 5s main agent alone/u
  );
});

test("the split and the size are unmeasured over several runs, and a partial span gives lower bounds", () => {
  const run = facts({
    captureSpan: { start: 0, end: 10 },
    workingTime: { agentsMs: 1, toolkitMs: 2, mainMs: 7 },
    delivered: { files: 1, added: 3, removed: 1 },
  });

  const unavailable = { state: "unavailable" };
  const several = modelOf(run, run).summary;

  assert.deepEqual(
    [several.workingTime.mainMs, several.delivered.files],
    [unavailable, unavailable]
  );
  assert.deepEqual(modelOf(facts()).summary.workingTime.agentsMs, unavailable);
  assert.deepEqual(
    modelOf({ ...run, captureSpan: { start: 0, end: 10, lowerBound: true } })
      .summary.workingTime.mainMs,
    { state: "lowerBound", value: 7, unmeasured: 1 }
  );
});

const sized = (added: number, removed: number) =>
  modelOf(
    facts({
      invocations: [invocation({ usage: { input: 1_000_000, output: 0 } })],
      delivered: { files: 1, added, removed },
    })
  ).summary;

test("the cost per 100 changed lines divides by added plus removed lines", () => {
  const { cost, delivered } = sized(30, 20);

  assert.ok("low" in cost && "low" in delivered.costPer100Lines);
  assert.equal(delivered.costPer100Lines.low, cost.low * 2);
  assert.deepEqual(sized(0, 0).delivered.costPer100Lines, {
    state: "notApplicable",
  });
});

const issue = (n: number, over: Partial<YieldIssueFacts>): YieldIssueFacts => {
  const key = `review-0123456789abcdef/1/g1/R1-F${n}`;

  return { key, canonical: key, severity: "MUST", rows: [0], ...over };
};

test("the problem kinds are those of the walkthrough's chart", () => {
  const run = facts({
    reviewYield: {
      rows: [
        {
          kind: "platform",
          platform: "codex",
          model: "gpt-6-sol",
          effort: "medium",
          rounds: 1,
          raised: { MUST: 5, SHOULD: 0, CONSIDER: 0 },
        },
      ],
      issues: [
        issue(1, { category: "correctness", ruling: "accepted" }),
        issue(2, { category: "correctness", ruling: "rejected" }),
        // A replaced issue has no ruling.
        issue(3, { category: "testing", replaced: true }),
        issue(4, { ruling: "accepted" }),
        // A repeat of the first issue counts under it.
        issue(5, {
          canonical: "review-0123456789abcdef/1/g1/R1-F1",
          category: "correctness",
          ruling: "accepted",
        }),
      ],
    },
  });

  assert.deepEqual(modelOf(run).reviewHealth.kinds, [
    { kind: "correctness", raised: 2, accepted: 1 },
    { kind: "testing", raised: 1, accepted: 0 },
    { kind: "uncategorized", raised: 1, accepted: 1 },
  ]);

  const page = renderHtml(reviewsSection(reportData([run])).section);
  const chart = /What was raised.*?<\/ul>/su.exec(page)?.[0] ?? "";

  assert.deepEqual(
    [...chart.matchAll(/<em>(?<n>\d+)<\/em>/gu)].map((m) => m.groups?.["n"]),
    ["2", "1", "1"]
  );
});

const snapshot = (effort: string) => ({
  reasoning: {
    codex: {
      nativeSubagentsOnly: false,
      targets: [
        { low: { model: "gpt-low", effort }, max: { model: "gpt-max" } },
      ],
    },
    claude: {
      nativeSubagentsOnly: true,
      targets: [{ low: { model: "C:/private/model", effort: "low" } }],
    },
    // A native-only platform of another host does not review.
    copilot: {
      nativeSubagentsOnly: true,
      targets: [{ low: { model: "gpt-other", effort: "low" } }],
    },
  },
  coding: { claude: { medium: { model: ["opus", "sonnet"], effort } } },
  utility: { claude: { model: "haiku", "context-limit": 1000 } },
  phases: {
    "plan-review": { targets: { high: 0 }, rounds: { low: 3 } },
    "code-review": { targets: { low: "all" }, rounds: { low: 2 } },
  },
});

test("the configuration holds each snapshot, and the settings are the last one's at the run's level", async () => {
  const f = sessionFixture({ memory: true });

  for (const [start, effort] of [
    [200, "low"],
    [300, "high"],
    [400, "high"],
  ] as const) {
    writeCapture(
      f.session,
      `${start}.json`,
      captureBody("lint-run", { start, end: start, config: snapshot(effort) })
    );
  }

  const factsOf = () =>
    sessionFacts(f.session, foldLedger(f.session), "complete", {
      manifest: {
        ...readManifest(f.session),
        createdAt: new Date(100).toISOString(),
      },
      host: "claude",
      deps: { ...f.deps, env: {} },
    });

  // A session that records no level ran at medium, where the plan review has one reviewer.
  assert.partialDeepStrictEqual(modelOf(factsOf()).provenance.settings, {
    state: "value",
    phases: [{ phase: "plan-review", reviewers: 1 }, { phase: "code-review" }],
  });

  // Only the round records the level flag of a standalone review: high here.
  saveReviewedRound({
    session: f.session,
    review: "code-worktree",
    round: 1,
    roster: [],
    outcomes: [],
  });

  const { config, settings } = modelOf(factsOf()).provenance;

  assert.equal(config.length, 2);
  assert.deepEqual(settings, {
    state: "value",
    writer: { models: ["opus", "sonnet"], effort: "high" },
    utility: { models: ["haiku"] },
    reviewers: [
      { platform: "codex", models: ["gpt-low"], effort: "high" },
      // The gate refuses a path for a model name.
      { platform: "claude", models: [], effort: "low" },
    ],
    phases: [
      { phase: "plan-review", reviewers: 0, rounds: 3 },
      { phase: "code-review", reviewers: "all", rounds: 2 },
    ],
  });
  assert.ok(!JSON.stringify(config).includes("private"));

  await recordLevel(f, "low");

  assert.equal(factsOf().level, "low");
});
