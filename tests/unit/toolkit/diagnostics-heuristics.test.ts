import assert from "node:assert/strict";
import test from "node:test";

import { resolvePricing } from "../../../skills/dispatch/scripts/lib/pricing.ts";
import type { RunFacts } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-facts.ts";
import { heuristics } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-heuristics.ts";
import { renderDiagnostics } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-render.ts";
import type { Usage } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-usage.ts";
import { defined } from "../../helpers/guards.ts";
import { EMPTY_RUN } from "../../helpers/run-facts.ts";

const hostWithCacheWrite = (cacheWrite: number) =>
  heuristics({
    ...EMPTY_RUN,
    hostUsages: [
      {
        platform: "claude",
        rows: [
          {
            stage: "delegate",
            role: "host",
            model: "m",
            effort: null,
            input: 50_000,
            cacheRead: 10_000,
            cacheWrite,
            output: 100,
          },
        ],
      },
    ],
  });

test("H4 and H10 agree on the shared cache-read share of input and cache tokens with cacheWrite > 0 and respect floors", () => {
  const findings = heuristics({
    ...EMPTY_RUN,
    phases: [{ key: "delegate", name: "delegate" }],
    invocations: [
      {
        phase: "delegate",
        platform: "claude",
        model: "m",
        surface: "cli",
        launched: true,
        outcome: "ok",
        usage: {
          input: 60_000,
          cacheRead: 40_000,
          cacheWrite: 500_000,
          output: 100,
        },
      },
    ],
    hostUsages: [
      {
        platform: "claude",
        rows: [
          {
            stage: "delegate",
            role: "host",
            model: "m",
            effort: null,
            input: 60_000,
            cacheRead: 40_000,
            cacheWrite: 500_000,
            output: 100,
          },
        ],
      },
    ],
  });

  const h4 = findings.find((f) => f.source === "H4");
  const h10 = findings.find((f) => f.source === "H10");
  assert.ok(h4, "expected H4");
  assert.ok(h10, "expected H10");
  assert.equal(h4.category, "token-economy");
  assert.equal(h10.category, "token-economy");
  assert.match(
    h4.evidence,
    /cache read 7% of input and cache tokens \(40,000 of 600,000 tokens\)/u
  );
  assert.match(
    h10.evidence,
    /cache-read share of input and cache tokens 7% \(40,000 of 600,000 tokens\)/u
  );

  // The 100,000-token floor counts input, cache read and cache write together.
  assert.equal(
    hostWithCacheWrite(39_999).some((f) => f.source === "H10"),
    false
  );
  assert.equal(
    hostWithCacheWrite(40_000).some((f) => f.source === "H10"),
    true
  );
});

test("H4 skips a platform whose invocations are all priced at zero cost", () => {
  const pricer = resolvePricing(
    { asOf: "2026-11-24", source: [], models: {} },
    {
      free: { rates: { input: 0, output: 0, cacheRead: 0 } },
      "free-b": { rates: { input: 0, output: 0, cacheRead: 0 } },
      paid: { rates: { input: 1, output: 1, cacheRead: 1 } },
    }
  );

  assert.ok(pricer);

  const lowCache = { input: 60_000, cacheRead: 40_000, output: 100 };

  const h4Of = (
    usage: Usage,
    model: string,
    { priced = true, platform = "codex" } = {}
  ) => {
    const run: RunFacts = {
      ...EMPTY_RUN,
      phases: [{ key: "delegate", name: "delegate" }],
      invocations: [
        {
          phase: "delegate",
          platform,
          model,
          surface: "cli",
          launched: true,
          outcome: "ok",
          usage,
        },
      ],
    };

    return new RegExp(`${platform}: cache read [0-9]+% of input`, "u").test(
      renderDiagnostics([run], priced ? pricer : undefined).text
    );
  };

  assert.equal(h4Of(lowCache, "free"), false, "all-priced zero cost");
  assert.equal(h4Of(lowCache, "paid"), true, "priced non-zero cost");
  assert.equal(h4Of(lowCache, "unknown-model"), true, "unpriced model");
  assert.equal(h4Of(lowCache, "free", { priced: false }), true, "no pricer");

  const half = { input: 30_000, cacheRead: 20_000, output: 50 };

  assert.equal(
    h4Of(
      { ...lowCache, models: { "free#high": half, "free-b#high": half } },
      "free"
    ),
    false,
    "split across zero-cost models"
  );
  assert.equal(
    h4Of(
      { ...lowCache, models: { "free#high": half, "paid#high": half } },
      "free"
    ),
    true,
    "split with one non-zero model"
  );
  assert.equal(
    h4Of(
      { ...lowCache, models: { "free#high": half, "other#high": half } },
      "free"
    ),
    true,
    "split with one unpriced model"
  );

  const evidence = {
    tokens: "complete",
    lineage: "complete",
    actor: "complete",
    billing: { coverage: "complete", totalNanoAiu: 5 },
  } as const;

  const actor = (model: string) => ({
    ...half,
    role: "delegate" as const,
    model,
    effort: "high",
    evidence,
  });

  const actorsUsage = (second: string): Usage => ({
    ...lowCache,
    evidence,
    actors: [actor("free"), actor(second)],
  });

  assert.equal(
    h4Of(actorsUsage("free-b"), "free", { platform: "copilot" }),
    false,
    "split across zero-cost actors"
  );
  assert.equal(
    h4Of(actorsUsage("paid"), "free", { platform: "copilot" }),
    true,
    "split across actors with one non-zero model"
  );
});

const refusedCheck = (message?: string, count = 1) =>
  Array.from({ length: count }, () => {
    const row = { tool: "check", action: "run", cls: "invalid-input" };

    return message === undefined ? row : { ...row, message };
  });

test("H8 groups captured refusals by message prefix and quotes it in the class evidence", () => {
  const findings = heuristics({
    ...EMPTY_RUN,
    rejectedTools: [
      ...refusedCheck("accepts only one input form", 2),
      ...refusedCheck("Unknown value incrementFacts in <redacted>", 3),
      ...refusedCheck(undefined, 2),
      ...refusedCheck("Missing required key", 2),
      ...refusedCheck("Empty segment"),
    ],
  }).filter((f) => f.source === "H8");

  assert.deepEqual(findings.map((f) => f.evidence).toSorted(), [
    '2 toolkit operations rejected (check run: invalid-input, "Missing required key").',
    '2 toolkit operations rejected (check run: invalid-input, "accepts only one input form").',
    "2 toolkit operations rejected (check run: invalid-input, message not stored).",
    '3 toolkit operations rejected (check run: invalid-input, "Unknown value incrementFacts in").',
  ]);

  const fixOf = (evidence: string) =>
    defined(findings.find((item) => item.evidence.includes(evidence)))
      .proposedFix;

  const unstored = fixOf("message not stored");

  assert.match(unstored, /host transcript/u);
  assert.doesNotMatch(unstored, /State the allowed input/u);
  assert.match(
    fixOf('"Missing required key"'),
    /State the allowed input and next action/u
  );
});
