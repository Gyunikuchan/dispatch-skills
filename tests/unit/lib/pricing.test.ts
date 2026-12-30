import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  parseJsonc,
  readConfig,
} from "../../../skills/dispatch/scripts/lib/config.ts";
import {
  formatCost,
  sumCost,
} from "../../../skills/dispatch/scripts/lib/cost.ts";
import type {
  Cost,
  PricedCost,
} from "../../../skills/dispatch/scripts/lib/cost.ts";
import type { JsonObject } from "../../../skills/dispatch/scripts/lib/json.ts";
import {
  loadPricing,
  priceBilling,
  priceBillingRebuilds,
  priceRebuilds,
  pricingProblems,
  resolvePricing,
} from "../../../skills/dispatch/scripts/lib/pricing.ts";
import { defined, pricedOf } from "../../helpers/guards.ts";

test("Copilot billing prices complete totals and optionally splits token charges", () => {
  const receipt = { coverage: "complete", totalNanoAiu: 1e9 } as const;
  assert.equal(defined(priceBilling(receipt)).low, 0.01);
  assert.equal(defined(priceBilling(receipt)).parts, undefined);
  assert.deepEqual(
    priceBilling({
      ...receipt,
      parts: { input: 1e8, cacheRead: 2e8, cacheWrite: 3e8, output: 4e8 },
    })?.parts,
    {
      input: { low: 0.001, high: 0.001 },
      cacheRead: { low: 0.002, high: 0.002 },
      cacheWrite: { low: 0.003, high: 0.003 },
      output: { low: 0.004, high: 0.004 },
    }
  );
  assert.equal(priceBilling({ ...receipt, coverage: "partial" }), undefined);
});

test("Copilot rebuilds require complete billing and two agreed cache rates", () => {
  const rebuilds = {
    count: 1,
    longestWaitMs: 0,
    bands: { le272k: { input: 0, output: 0, cacheWrite: 100_000 } },
  };

  const receipt = {
    coverage: "complete",
    rates: { cacheWrite: 2000, cacheRead: 1000 },
  } as const;

  assert.equal(priceBillingRebuilds(rebuilds, receipt)?.low, 0.001);
  assert.equal(
    priceBillingRebuilds(rebuilds, { ...receipt, coverage: "partial" }),
    undefined
  );
  assert.equal(
    priceBillingRebuilds(rebuilds, {
      ...receipt,
      rates: { ...receipt.rates, cacheRead: null },
    }),
    undefined
  );
  assert.equal(
    priceBillingRebuilds(rebuilds, { coverage: "complete" }),
    undefined
  );
});

const load = (read: (file: string) => string | null) =>
  loadPricing("/skill", readConfig("/skill", read), read);

const SKILL_ROOT = fileURLToPath(
  new URL("../../../skills/dispatch/", import.meta.url)
);

const TABLE_FILE = path.join(SKILL_ROOT, "references", "pricing.json");
const tableText = fs.readFileSync(TABLE_FILE, "utf-8");

// eslint-disable-next-line typescript/no-unsafe-assignment -- fixture JSON is validated by the pricing helper.
const table: { models: JsonObject } = JSON.parse(tableText);

const OPUS = {
  rates: {
    input: 4,
    output: 20,
    cacheRead: 0.2,
    cacheWrite5m: 5,
    cacheWrite1h: 8,
  },
};

// A fixed table, so that an update of the official rates fails no test of the price logic.
const FIXED_TABLE = JSON.stringify({
  asOf: "2026-01-01",
  source: ["test"],
  models: {
    "claude-opus-5-5": OPUS,
    "claude-opus-5-6": OPUS,
    "claude-sonnet-5-5": {
      rates: {
        input: 2,
        output: 10,
        cacheRead: 0.1,
        cacheWrite5m: 2.5,
        cacheWrite1h: 4,
      },
    },
    "claude-haiku-5-5": {
      rates: {
        input: 0.1,
        output: 0.5,
        cacheRead: 0.01,
        cacheWrite5m: 0.125,
        cacheWrite1h: 0.2,
      },
      tiers: [
        {
          abovePromptTokens: 100_000,
          rates: {
            input: 0.5,
            output: 2.5,
            cacheRead: 0.05,
            cacheWrite5m: 0.625,
            cacheWrite1h: 1,
          },
        },
      ],
    },
    "gpt-6.1-sol": { rates: { input: 2, output: 10, cacheRead: 0.1 } },
    "gpt-6.1-terra": { rates: { input: 1, output: 5, cacheRead: 0.05 } },
  },
});

// Serves only the given table so a maintainer's local config never leaks into a test.
const readTable = (text: string, config?: string) => (file: string) =>
  // eslint-disable-next-line eslint/no-nested-ternary -- compact fixture expectation table.
  file.endsWith("pricing.json")
    ? text
    : file.endsWith("config.jsonc") && config !== undefined
      ? config
      : null;

const shipped = (config?: string) => {
  const pricer = load(readTable(FIXED_TABLE, config));
  assert.ok(pricer, "table loads");

  return pricer;
};

const near = (actual: number, expected: number, message?: string) => {
  assert.ok(
    Math.abs(actual - expected) <= 1e-12,
    `${message ?? ""} ${actual} vs ${expected}`
  );
};

const perMillion = (tokens: number, rate: number) =>
  (tokens * rate) / 1_000_000;

const ZERO = {
  rates: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
  },
};

const custom = (models: unknown) => {
  const pricer = resolvePricing(
    { asOf: "2026-01-01", source: ["test"], models },
    undefined
  );

  assert.ok(pricer);

  return pricer;
};

const reasonsOf = (cost: Cost) => [...cost.reasons].toSorted();

// SECTION: Model id matching

test("model id matching strips provider prefixes and version suffixes and takes the longest boundary match", () => {
  const pricer = shipped();
  const usage = { input: 1000, output: 1000 };
  const opus = pricer.price("claude-opus-5-5", usage);
  assert.equal(opus.priced, true);

  for (const id of [
    "bedrock.claude-opus-5-5",
    "vertex.claude-opus-5-5",
    "us.anthropic.claude-opus-5-5-v1:0",
    "claude-opus-5-5@20261001",
    "claude-opus-5-5[1m]",
    "Claude-Opus-5-5",
    "claude-opus-5-5-20261001",
    "opencode-go/claude-opus-5-5",
    "claude-opus-5-5#high",
  ]) {
    assert.deepEqual(pricer.price(id, usage), opus, id);
  }

  assert.deepEqual(
    pricer.price("anthropic.claude-sonnet-5-5-20261001-v2:0", usage),
    pricer.price("claude-sonnet-5-5", usage)
  );
  assert.equal(pricer.price("gpt-6.1-terra", usage).priced, true);
  assert.notDeepEqual(
    pricer.price("gpt-6.1-terra", usage),
    pricer.price("gpt-6.1-sol", usage)
  );

  for (const id of [
    "opus",
    "gpt-6-terra",
    "gpt-6.1",
    "xclaude-opus-5-5",
    "claude-opus-5-5-fast",
    "other",
    "other#high",
    "",
    "unknown-model",
  ]) {
    const cost = pricer.price(id, usage);
    assert.equal(cost.priced, false, id);
    assert.deepEqual(reasonsOf(cost), ["unpriced model"], id);
  }
});

test("model id matching prices bare and stacked free suffixes at the list price", () => {
  const pricer = resolvePricing(
    {
      asOf: "2026-01-01",
      source: [],
      models: {
        "muse-ember-1.1": { rates: { input: 2, output: 8 } },
        "deepseek-v4.1-flash": { rates: { input: 1, output: 4 } },
      },
    },
    { "opencode-go/muse-ember-1.1-free": ZERO }
  );

  assert.ok(pricer);
  const usage = { input: 1_000_000, output: 0 };
  const low = (id: string) => pricedOf(pricer.price(id, usage)).low;

  for (const id of [
    "openrouter/muse-ember-1.1-free",
    "openrouter/muse-ember-1.1-20260101-free",
    "openrouter/muse-ember-1.1-free-20260101",
    "muse-ember-1.1:free",
  ]) {
    assert.equal(low(id), 2, id);
  }

  for (const id of [
    "openrouter/deepseek-v4.1-flash:free",
    "openrouter/deepseek-v4.1-flash@20260101:free",
    "OpenRouter/DeepSeek-V4.1-Flash:FREE",
  ]) {
    assert.equal(low(id), 1, id);
  }

  assert.equal(
    low("opencode-go/muse-ember-1.1-free"),
    0,
    "a qualified override beats suffix stripping"
  );
  assert.equal(pricer.price("openrouter/unlisted:free", usage).priced, false);
  assert.equal(pricer.price("free", usage).priced, false);
});

test("model id matching lets a provider wildcard override win and a longer override key beat a shorter one", () => {
  const pricer = resolvePricing(
    {
      asOf: "2026-01-01",
      source: [],
      models: { "claude-opus-5-5": { rates: { input: 4, output: 20 } } },
    },
    {
      "lmstudio/*": ZERO,
      "acme.claude-opus-5-5": { rates: { input: 1, output: 1 } },
    }
  );

  assert.ok(pricer);
  const usage = { input: 1_000_000, output: 0 };

  for (const id of [
    "lmstudio/qwen3.8-27b-ridge",
    "lmstudio/claude-opus-5-5",
    "LMStudio/Qwen",
  ]) {
    assert.deepEqual(
      [pricedOf(pricer.price(id, usage)).low, pricer.price(id, usage).priced],
      [0, true],
      id
    );
  }

  assert.equal(pricedOf(pricer.price("other/claude-opus-5-5", usage)).low, 4);
  assert.equal(pricedOf(pricer.price("acme.claude-opus-5-5", usage)).low, 1);
  assert.equal(pricedOf(pricer.price("bedrock.claude-opus-5-5", usage)).low, 4);
  assert.equal(pricer.price("other/qwen", usage).priced, false);
});

test("Qualified pricing identifies the applied basis for exact routes and fallback", () => {
  const pricer = resolvePricing(
    {
      asOf: "2026-11-19",
      source: [],
      models: {
        model: { rates: { input: 4, output: 1 } },
        "shared/*": ZERO,
        "shared/model": { rates: { input: 1, output: 1 } },
        "paid/model": { rates: { input: 2, output: 1 } },
      },
    },
    {
      "PAID/MODEL": {
        rates: { input: 3, output: 1 },
        periods: [{ from: "2026-12-01", rates: { input: 6, output: 1 } }],
      },
    }
  );

  assert.ok(pricer);
  const usage = { input: 1_000_000, output: 0 };

  const cases = [
    ["SHARED/Model#high", undefined, 1, "shipped", "qualified", null, null],
    ["shared/model@20261201", undefined, 0, "shipped", "wildcard", null, null],
    ["other/region.model", undefined, 4, "shipped", "generic", null, null],
    ["other/paid/model", undefined, 4, "shipped", "generic", null, null],
    ["model", "2026-12-01", 4, "shipped", "generic", "2026-12-01", null],
    [
      "paid/model",
      "2026-11-30",
      3,
      "override",
      "qualified",
      "2026-11-30",
      null,
    ],
    [
      "paid/model",
      "2026-12-01",
      6,
      "override",
      "qualified",
      "2026-12-01",
      "2026-12-01",
    ],
    ["paid/model", "2026-13-01", 3, "override", "qualified", null, null],
  ] as const;

  for (const [id, day, usd, origin, match, effectiveDay, periodFrom] of cases) {
    const cost = pricedOf(pricer.price(id, usage, undefined, day));
    assert.deepEqual(
      [cost.priced, cost.low, cost.high, cost.rateBasis],
      [true, usd, usd, { origin, match, effectiveDay, periodFrom }],
      `${id} on ${day}`
    );
  }

  const missing = pricer.price("paid/model", { ...usage, cacheRead: 100 });
  assert.equal(missing.priced, false);

  const partial = pricedOf(
    sumCost([pricer.price("shared/model", usage), missing])
  );

  assert.deepEqual(
    [partial.priced, partial.low, partial.high, reasonsOf(partial)],
    [true, 1, 1, ["unpriced model"]]
  );
});

// SECTION: Cost pricing

const haiku = "claude-haiku-5-5";

const TIER_AT_150K = {
  rates: { input: 1, output: 2 },
  tiers: [{ abovePromptTokens: 150_000, rates: { input: 3, output: 6 } }],
};

const TIER_AT_200K = {
  rates: { input: 1, output: 2 },
  tiers: [{ abovePromptTokens: 200_000, rates: { input: 3, output: 6 } }],
};

test("cost pricing takes the tier of each prompt-size band and ranges a band that an off-edge threshold splits", () => {
  const pricer = shipped();

  const at90k = pricedOf(
    pricer.price(haiku, {
      input: 90_000,
      output: 1000,
      bands: { le100k: { input: 90_000, output: 1000 } },
    })
  );

  near(at90k.low, perMillion(90_000, 0.1) + perMillion(1000, 0.5), "base tier");
  assert.equal(at90k.high, at90k.low);
  assert.equal(at90k.reasons.size, 0);

  const at110k = pricedOf(
    pricer.price(haiku, {
      input: 110_000,
      output: 1000,
      bands: { le200k: { input: 110_000, output: 1000 } },
    })
  );

  near(
    at110k.low,
    perMillion(110_000, 0.5) + perMillion(1000, 2.5),
    "upper tier"
  );
  assert.equal(at110k.high, at110k.low);

  const both = pricedOf(
    pricer.price(haiku, {
      input: 200_000,
      output: 0,
      bands: {
        le100k: { input: 90_000, output: 0 },
        le200k: { input: 110_000, output: 0 },
      },
    })
  );

  near(both.low, at90k.low - perMillion(1000, 0.5) + perMillion(110_000, 0.5));
  // A request of exactly 100,000 prompt tokens is in the lowest band and takes the base tier.
  near(
    pricedOf(
      pricer.price(haiku, {
        input: 100_000,
        output: 0,
        bands: { le100k: { input: 100_000, output: 0 } },
      })
    ).low,
    perMillion(100_000, 0.1)
  );

  const split = custom({ x: TIER_AT_150K });

  const ranged = pricedOf(
    split.price("x", {
      input: 120_000,
      output: 0,
      bands: { le200k: { input: 120_000, output: 0 } },
    })
  );

  near(ranged.low, perMillion(120_000, 1));
  near(ranged.high, perMillion(120_000, 3));
  assert.deepEqual(reasonsOf(ranged), ["tier unknown"]);

  const exact = pricedOf(
    split.price("x", {
      input: 50_000,
      output: 0,
      bands: { le100k: { input: 50_000, output: 0 } },
    })
  );

  assert.equal(exact.low, exact.high);
  assert.equal(exact.reasons.size, 0);

  const top = pricedOf(
    split.price("x", {
      input: 300_000,
      output: 0,
      bands: { gt272k: { input: 300_000, output: 0 } },
    })
  );

  near(top.low, perMillion(300_000, 3));
  assert.equal(top.high, top.low);
});

test("cost pricing ranges an aggregate only when its prompt exceeds the lowest tier threshold", () => {
  const pricer = shipped();
  const small = pricedOf(pricer.price(haiku, { input: 80_000, output: 0 }));
  near(small.low, perMillion(80_000, 0.1));
  assert.equal(small.high, small.low);
  assert.equal(small.reasons.size, 0);
  const large = pricedOf(pricer.price(haiku, { input: 250_000, output: 0 }));
  near(large.low, perMillion(250_000, 0.1));
  near(large.high, perMillion(250_000, 0.5));
  assert.deepEqual(reasonsOf(large), ["tier unknown"]);
  // The prompt counts cache reads and writes.
  assert.deepEqual(
    reasonsOf(
      pricer.price(haiku, { input: 10, output: 0, cacheRead: 150_000 })
    ),
    ["tier unknown"]
  );

  const model = custom({ y: TIER_AT_200K });
  const exact = pricedOf(model.price("y", { input: 150_000, output: 0 }));
  assert.equal(exact.low, exact.high);
  const range = pricedOf(model.price("y", { input: 250_000, output: 0 }));
  near(range.low, perMillion(250_000, 1));
  near(range.high, perMillion(250_000, 3));

  const middle = custom({
    z: {
      rates: { input: 1, output: 1 },
      tiers: [
        { abovePromptTokens: 100_000, rates: { input: 2, output: 2 } },
        { abovePromptTokens: 200_000, rates: { input: 4, output: 4 } },
      ],
    },
  });

  near(
    pricedOf(middle.price("z", { input: 150_000, output: 0 })).high,
    perMillion(150_000, 2),
    "a prompt below the second threshold never reaches its tier"
  );
});

test("cost pricing splits cache writes by TTL and ranges an unsplit remainder", () => {
  const pricer = shipped();
  const opus = "claude-opus-5-5#high";
  near(
    pricedOf(
      pricer.price(opus, {
        input: 0,
        output: 0,
        cacheWrite: 1000,
        cacheWrite1h: 1000,
      })
    ).low,
    perMillion(1000, 8),
    "1h rate"
  );
  near(
    pricedOf(
      pricer.price(opus, {
        input: 0,
        output: 0,
        cacheWrite: 1000,
        cacheWrite5m: 1000,
      })
    ).low,
    perMillion(1000, 5),
    "5m rate"
  );
  near(
    pricedOf(pricer.price(opus, { input: 1000, output: 1000, cacheRead: 1000 }))
      .low,
    perMillion(1000, 4) + perMillion(1000, 20) + perMillion(1000, 0.2),
    "effort never changes the rate"
  );

  const mixed = pricedOf(
    pricer.price(opus, {
      input: 0,
      output: 0,
      cacheWrite: 3000,
      cacheWrite5m: 1000,
      cacheWrite1h: 1000,
    })
  );

  near(
    mixed.low,
    perMillion(2000, 5) + perMillion(1000, 8),
    "remainder at the 5m rate"
  );
  near(
    mixed.high,
    perMillion(1000, 5) + perMillion(2000, 8),
    "remainder at the 1h rate"
  );
  assert.deepEqual(reasonsOf(mixed), ["cache TTL unknown"]);

  const unsplit = pricedOf(
    pricer.price(opus, { input: 0, output: 0, cacheWrite: 1000 })
  );

  near(unsplit.low, perMillion(1000, 5));
  near(unsplit.high, perMillion(1000, 8));
  assert.deepEqual(reasonsOf(unsplit), ["cache TTL unknown"]);

  const equal = custom({
    eq: { rates: { input: 1, output: 1, cacheWrite5m: 2, cacheWrite1h: 2 } },
  });

  const exact = pricedOf(
    equal.price("eq", { input: 0, output: 0, cacheWrite: 1000 })
  );

  assert.equal(exact.low, exact.high);
  assert.equal(exact.reasons.size, 0);
});

test("cost pricing leaves a unit unpriced when a nonzero counter has no rate", () => {
  const only5m = custom({
    one: { rates: { input: 1, output: 1, cacheWrite5m: 2 } },
    none: { rates: { input: 1, output: 1 } },
    read: { rates: { input: 1, output: 1, cacheRead: 1 } },
  });

  const cases: [string, Cost][] = [
    [
      "unsplit write with one TTL rate",
      only5m.price("one", { input: 0, output: 0, cacheWrite: 1000 }),
    ],
    [
      "split 1h write without the 1h rate",
      only5m.price("one", {
        input: 0,
        output: 0,
        cacheWrite: 1000,
        cacheWrite1h: 1000,
      }),
    ],
    [
      "cache read without a rate",
      only5m.price("none", { input: 0, output: 0, cacheRead: 1000 }),
    ],
    [
      "cache write without a rate",
      only5m.price("read", { input: 0, output: 0, cacheWrite: 1000 }),
    ],
    [
      "cache write on an OpenAI entry",
      shipped().price("gpt-6.1-terra", {
        input: 0,
        output: 0,
        cacheWrite: 1000,
      }),
    ],
  ];

  for (const [name, cost] of cases) {
    assert.deepEqual(
      [cost.priced, reasonsOf(cost)],
      [false, ["unpriced model"]],
      name
    );
  }

  assert.equal(
    only5m.price("one", { input: 0, output: 0, cacheWrite: 0 }).priced,
    true,
    "a zero counter needs no rate"
  );
  assert.equal(
    only5m.price("none", { input: 5, output: 5, cacheRead: 0 }).priced,
    true
  );
});

test("cost pricing adds reasoning at the output rate only when the unit counts it apart from output", () => {
  const pricer = shipped();
  const usage = { input: 0, output: 1000, reasoning: 500 };
  const inside = pricedOf(pricer.price("claude-opus-5-5", usage));
  near(inside.low, perMillion(1000, 20));
  assert.deepEqual(pricer.price("claude-opus-5-5", usage, "claude"), inside);
  assert.deepEqual(
    pricer.price("claude-opus-5-5", { input: 0, output: 1000 }, "opencode"),
    inside,
    "no reasoning counter adds nothing"
  );
  near(
    pricedOf(pricer.price("claude-opus-5-5", usage, "opencode")).low,
    perMillion(1500, 20)
  );

  const banded = pricedOf(
    pricer.price(haiku, { ...usage, bands: { le100k: usage } }, "opencode")
  );

  near(banded.low, perMillion(1500, 0.5));

  const bare = custom({
    "gemini-4-hydrogen": { rates: { input: 3, output: 15, cacheRead: 0.15 } },
  });

  near(
    pricedOf(
      bare.price(
        "gemini-4-hydrogen",
        { input: 0, output: 100_000, reasoning: 100_000 },
        "opencode"
      )
    ).low,
    3
  );
});

test("cost pricing never throws and keeps finite non-negative ordered costs for hostile counters", () => {
  // eslint-disable-next-line typescript/method-signature-style -- method shorthand keeps bivariance so hostile counters reach the pricer without a cast.
  const untrusted: { price(model: string, usage: unknown): Cost } = shipped();

  const hostile = [
    { input: -5, output: Number.NaN },
    { input: Number.POSITIVE_INFINITY, output: 1 },
    { input: 1e308, output: 1e308, cacheRead: 1e308 },
    {
      input: "5",
      output: null,
      bands: { le100k: "x", gt272k: null, bogus: { input: 1, output: 1 } },
    },
    {},
    { input: 1, output: 1, bands: {} },
  ];

  for (const usage of hostile) {
    for (const model of ["claude-haiku-5-5", "gpt-6.1-sol", "nope"]) {
      const cost = untrusted.price(model, usage);
      assert.ok(
        !cost.priced ||
          (Number.isFinite(cost.low) &&
            Number.isFinite(cost.high) &&
            cost.low >= 0 &&
            cost.low <= cost.high),
        `${model} ${JSON.stringify(usage)}`
      );
    }
  }
});

test("cost pricing selects the active rate period by UTC date and falls back to base rates", () => {
  const pricer = custom({
    staged: {
      rates: { input: 1, output: 2 },
      tiers: [{ abovePromptTokens: 100_000, rates: { input: 2, output: 4 } }],
      periods: [
        {
          from: "2026-12-01",
          rates: { input: 3, output: 6 },
          tiers: [
            { abovePromptTokens: 100_000, rates: { input: 5, output: 10 } },
          ],
        },
        { from: "2027-01-01", rates: { input: 10, output: 20 } },
      ],
    },
    flat: { rates: { input: 4, output: 8 } },
  });

  const usage = { input: 1_000_000, output: 0 };

  const tiered = {
    input: 150_000,
    output: 0,
    bands: { le200k: { input: 150_000, output: 0 } },
  };

  near(pricedOf(pricer.price("staged", usage)).low, 1);
  near(pricedOf(pricer.price("staged", usage, undefined, "2026-11-30")).low, 1);
  near(
    pricedOf(pricer.price("staged", tiered, undefined, "2026-11-30")).low,
    perMillion(150_000, 2)
  );

  near(pricedOf(pricer.price("staged", usage, undefined, "2026-12-01")).low, 3);
  near(pricedOf(pricer.price("staged", usage, undefined, "2026-12-15")).low, 3);
  near(
    pricedOf(pricer.price("staged", tiered, undefined, "2026-12-01")).low,
    perMillion(150_000, 5)
  );

  // Period without tiers has no tiers even when base entry has tiers.
  near(
    pricedOf(pricer.price("staged", tiered, undefined, "2027-01-01")).low,
    perMillion(150_000, 10)
  );
  assert.equal(
    pricer.price("staged", tiered, undefined, "2027-06-01").reasons.size,
    0
  );

  near(pricedOf(pricer.price("flat", usage, undefined, "2026-11-30")).low, 4);
  near(pricedOf(pricer.price("flat", usage, undefined, "2027-01-01")).low, 4);
});

// SECTION: Shipped rate table

test("shipped rate table prices every model in the sample config", () => {
  const pricer = defined(load(readTable(tableText)));

  const sample = parseJsonc(
    fs.readFileSync(path.join(SKILL_ROOT, "config.sample.jsonc"), "utf-8")
  );

  assert.ok(
    typeof sample === "object" && sample !== null && !Array.isArray(sample)
  );
  const override = sample["pricing"];
  assert.deepEqual(pricingProblems(override), []);
  assert.equal(
    resolvePricing(JSON.parse(tableText), override)?.price(
      "lmstudio/qwen3.8-27b-ridge",
      { input: 1000, output: 1000 }
    ).priced,
    true
  );
  const models = new Set<string>();

  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      // eslint-disable-next-line unicorn/no-array-for-each -- intentional test pattern.
      value.forEach(walk);
      // eslint-disable-next-line typescript/strict-boolean-expressions -- test predicate intentionally checks fixture value truthiness.
    } else if (value && typeof value === "object") {
      for (const [key, item] of Object.entries(value)) {
        if (key === "model") {
          // eslint-disable-next-line unicorn/no-array-for-each -- intentional test pattern.
          [item].flat().forEach((model) => {
            if (typeof model === "string") {
              models.add(model);
            }
          });
        } else {
          walk(item);
        }
      }
    }
  };

  walk(sample);
  assert.ok(models.size >= 8, [...models].join(","));

  for (const model of models) {
    assert.equal(
      pricer.price(model, { input: 1000, output: 1000 }).priced,
      true,
      model
    );
  }
});

test("shipped rate table prices Gemini 4 short aliases identically to gemini-4-* entries", () => {
  const table: unknown = JSON.parse(tableText);
  assert.ok(typeof table === "object" && table !== null && "models" in table);
  assert.ok(typeof table.models === "object" && table.models !== null);
  const keys = Object.keys(table.models);
  assert.deepEqual(keys, keys.toSorted());

  const pricer = defined(load(readTable(tableText)));
  const usage = { input: 100_000, output: 20_000, cacheRead: 50_000 };

  const pairs = [
    ["gemini-carbon", "gemini-4-carbon", "2026-11-30"],
    ["gemini-carbon", "gemini-4-carbon", "2026-12-01"],
    ["gemini-hydrogen", "gemini-4-hydrogen", "2026-11-30"],
    ["gemini-neon", "gemini-4-neon", "2026-11-30"],
  ] as const;

  for (const [alias, canonical, date] of pairs) {
    const aliasPrice = pricedOf(pricer.price(alias, usage, undefined, date));

    const canonicalPrice = pricedOf(
      pricer.price(canonical, usage, undefined, date)
    );

    near(aliasPrice.low, canonicalPrice.low);
    near(aliasPrice.high, canonicalPrice.high);
  }
});

const only =
  (text: string | null | Error) =>
  (file: string): string | null => {
    if (!file.endsWith("pricing.json")) {
      return null;
    }

    if (text instanceof Error) {
      throw text;
    }

    return text;
  };

test("shipped rate table yields no pricer when it is unreadable, unparsable or invalid", () => {
  assert.equal(load(only(null)), undefined);
  assert.equal(load(only(new Error("EACCES"))), undefined);
  assert.equal(load(only("{ not json")), undefined);
  // eslint-disable-next-line typescript/no-unsafe-assignment -- fixture/mock boundary: values are validated by helpers before use.
  const valid: JsonObject = JSON.parse(tableText);

  const invalid: unknown[] = [
    null,
    [],
    { ...valid, asOf: "yesterday" },
    { ...valid, asOf: "2026-02-30" },
    { ...valid, asOf: undefined },
    { ...valid, source: "https://x.test" },
    { ...valid, source: [1] },
    { ...valid, models: [] },
    { ...valid, models: { bad: { rates: { input: 1 } } } },
    { ...valid, models: { ...table.models, bad: 5 } },
  ];

  for (const candidate of invalid) {
    assert.equal(
      resolvePricing(candidate, undefined),
      undefined,
      JSON.stringify(candidate)
    );
    assert.equal(load(only(JSON.stringify(candidate))), undefined);
  }
});

// SECTION: Pricing override

test("pricing override replaces a shipped rate, adds ids and keeps absent ids on shipped rates", () => {
  const pricer = shipped(
    JSON.stringify({
      pricing: {
        "claude-opus-5-5": { rates: { input: 1, output: 1 } },
        "house-model": { rates: { input: 3, output: 3 } },
        "lmstudio/*": ZERO,
      },
    })
  );

  const usage = { input: 1_000_000, output: 0 };
  assert.equal(pricedOf(pricer.price("claude-opus-5-5", usage)).low, 1);
  assert.equal(pricedOf(pricer.price("bedrock.claude-opus-5-5", usage)).low, 1);
  assert.equal(pricedOf(pricer.price("house-model", usage)).low, 3);
  near(pricedOf(pricer.price("claude-sonnet-5-5", usage)).low, 2);

  const local = pricedOf(
    pricer.price("lmstudio/qwen3.8-27b-ridge", {
      input: 1000,
      output: 1000,
      cacheRead: 5000,
      cacheWrite: 3000,
    })
  );

  assert.equal(formatCost(local), "~$0");

  const commented = shipped(
    '{ // local\n "pricing": { "house-model": { "rates": { "input": 3, "output": 3, }, }, }, }'
  );

  assert.equal(pricedOf(commented.price("house-model", usage)).low, 3);
});

test("pricing override entries that are malformed are skipped and named by key and reason", () => {
  const OK = { rates: { input: 1, output: 1 } };

  const bad = {
    notEntry: [5, /^pricing\.notEntry: not an object$/u],
    unknownKey: [
      { ...OK, extra: 1 },
      /^pricing\.unknownKey: unknown key extra$/u,
    ],
    noInput: [
      { rates: { output: 1 } },
      /^pricing\.noInput: rates\.input missing$/u,
    ],
    noRates: [{}, /^pricing\.noRates: rates not an object$/u],
    unknownRate: [
      { rates: { input: 1, output: 1, thinking: 1 } },
      /^pricing\.unknownRate: rates\.thinking unknown key$/u,
    ],
    negative: [
      { rates: { input: -1, output: 1 } },
      /^pricing\.negative: rates\.input must be a finite number >= 0$/u,
    ],
    infinite: [
      { rates: { input: Number.POSITIVE_INFINITY, output: 1 } },
      /^pricing\.infinite: rates\.input must be a finite number >= 0$/u,
    ],
    stringRate: [
      { rates: { input: "1", output: 1 } },
      /^pricing\.stringRate: rates\.input must be/u,
    ],
    reasoning: [
      { ...OK, reasoning: "output" },
      /^pricing\.reasoning: unknown key reasoning$/u,
    ],
    unordered: [
      {
        ...OK,
        tiers: [
          { abovePromptTokens: 200_000, rates: OK.rates },
          { abovePromptTokens: 100_000, rates: OK.rates },
        ],
      },
      /^pricing\.unordered: tiers\[1\]\.abovePromptTokens must be/u,
    ],
    zeroThreshold: [
      { ...OK, tiers: [{ abovePromptTokens: 0, rates: OK.rates }] },
      /^pricing\.zeroThreshold: tiers\[0\]\.abovePromptTokens must be/u,
    ],
    fractional: [
      { ...OK, tiers: [{ abovePromptTokens: 1.5, rates: OK.rates }] },
      /^pricing\.fractional: tiers\[0\]\.abovePromptTokens must be/u,
    ],
    tierKeys: [
      {
        ...OK,
        tiers: [
          {
            abovePromptTokens: 100_000,
            rates: { input: 2, output: 2, cacheRead: 1 },
          },
        ],
      },
      /^pricing\.tierKeys: tiers\[0\]\.rates keys differ from rates$/u,
    ],
    tierExtra: [
      {
        ...OK,
        tiers: [{ abovePromptTokens: 100_000, rates: OK.rates, note: 1 }],
      },
      /^pricing\.tierExtra: tiers\[0\] must hold only/u,
    ],
    tiersShape: [
      { ...OK, tiers: {} },
      /^pricing\.tiersShape: tiers not an array$/u,
    ],
    periodsShape: [
      { ...OK, periods: {} },
      /^pricing\.periodsShape: periods not an array$/u,
    ],
    periodNotObj: [
      { ...OK, periods: [1] },
      /^pricing\.periodNotObj: periods\[0\] must hold only/u,
    ],
    periodExtra: [
      { ...OK, periods: [{ from: "2026-12-01", rates: OK.rates, note: 1 }] },
      /^pricing\.periodExtra: periods\[0\] must hold only/u,
    ],
    periodBadDate: [
      { ...OK, periods: [{ from: "2026-02-30", rates: OK.rates }] },
      /^pricing\.periodBadDate: periods\[0\]\.from must be a valid YYYY-MM-DD date$/u,
    ],
    periodUnordered: [
      {
        ...OK,
        periods: [
          { from: "2026-12-01", rates: OK.rates },
          { from: "2026-12-01", rates: OK.rates },
        ],
      },
      /^pricing\.periodUnordered: periods\[1\]\.from must be after the previous period$/u,
    ],
    periodNoRates: [
      { ...OK, periods: [{ from: "2026-12-01" }] },
      /^pricing\.periodNoRates: periods\[0\]\.rates not an object$/u,
    ],
    periodTierKeys: [
      {
        ...OK,
        periods: [
          {
            from: "2026-12-01",
            rates: OK.rates,
            tiers: [
              {
                abovePromptTokens: 100_000,
                rates: { input: 2, output: 2, cacheRead: 1 },
              },
            ],
          },
        ],
      },
      /^pricing\.periodTierKeys: periods\[0\]\.tiers\[0\]\.rates keys differ from rates$/u,
    ],
  } satisfies Record<string, [unknown, RegExp]>;

  const good = {
    "house-model": {
      ...OK,
      tiers: [{ abovePromptTokens: 100_000, rates: { input: 2, output: 2 } }],
      periods: [{ from: "2026-12-01", rates: { input: 3, output: 3 } }],
    },
  };

  assert.deepEqual(pricingProblems(good), []);
  assert.deepEqual(pricingProblems(undefined), []);

  for (const [key, [entry, message]] of Object.entries(bad)) {
    const problems = pricingProblems({ ...good, [key]: entry });
    assert.equal(problems.length, 1, key);
    assert.match(defined(problems[0]), message, key);

    const pricer = resolvePricing(JSON.parse(FIXED_TABLE), {
      ...good,
      [key]: entry,
    });

    assert.ok(pricer, key);
    assert.equal(
      pricer.price(key, { input: 1, output: 1 }).priced,
      false,
      `${key} is skipped`
    );
    assert.equal(
      pricer.price("house-model", { input: 1, output: 1 }).priced,
      true,
      `${key} leaves valid entries`
    );
    assert.equal(
      pricer.price("claude-opus-5-5", { input: 1, output: 1 }).priced,
      true,
      `${key} keeps shipped rates`
    );
  }

  assert.equal(
    pricingProblems(
      Object.fromEntries(
        Object.entries(bad).map(([key, [entry]]) => [key, entry])
      )
    ).length,
    Object.keys(bad).length
  );

  for (const whole of ["x", 5, null, [], true]) {
    assert.deepEqual(pricingProblems(whole), ["pricing: not an object"]);
    assert.equal(
      resolvePricing(JSON.parse(FIXED_TABLE), whole)?.price("claude-opus-5-5", {
        input: 1,
        output: 1,
      }).priced,
      true
    );
  }
});

test("pricing override falls back to the shipped table when the config is missing, unparsable or unreadable", () => {
  const usage = { input: 1_000_000, output: 0 };
  assert.equal(pricedOf(shipped().price("claude-opus-5-5", usage)).low, 4);
  assert.equal(
    pricedOf(shipped("{ broken").price("claude-opus-5-5", usage)).low,
    4
  );
  assert.equal(
    pricedOf(shipped("[1, 2]").price("claude-opus-5-5", usage)).low,
    4
  );
  assert.equal(
    pricedOf(
      shipped(JSON.stringify({ pricing: "cheap" })).price(
        "claude-opus-5-5",
        usage
      )
    ).low,
    4
  );

  const unreadable = load((file) => {
    if (file.endsWith("pricing.json")) {
      return FIXED_TABLE;
    }

    throw Object.assign(new Error("EACCES"), { code: "EACCES" });
  });

  assert.equal(pricedOf(unreadable?.price("claude-opus-5-5", usage)).low, 4);

  const mixed = shipped(
    JSON.stringify({
      pricing: {
        "claude-opus-5-5": { rates: { input: -1, output: 1 } },
        "house-model": { rates: { input: 3, output: 3 } },
      },
    })
  );

  assert.equal(
    pricedOf(mixed.price("claude-opus-5-5", usage)).low,
    4,
    "a malformed entry keeps the shipped rate"
  );
  assert.equal(pricedOf(mixed.price("house-model", usage)).low, 3);
});

// SECTION: Cost parts and cache rebuilds

const partTotals = (cost: PricedCost) => {
  const parts = Object.values(defined(cost.parts));

  return {
    low: parts.reduce((sum, p) => sum + p.low, 0),
    high: parts.reduce((sum, p) => sum + p.high, 0),
  };
};

const scaledRates = (factor: number) => ({
  input: factor,
  output: 5 * factor,
  cacheRead: 0.1 * factor,
  cacheWrite5m: 1.25 * factor,
  cacheWrite1h: 2 * factor,
});

test("cost parts sum to the total for a flat rate, a tier range and an unsplit cache write", () => {
  const pricer = custom({
    flat: { rates: scaledRates(1) },
    tiered: {
      rates: scaledRates(1),
      tiers: [{ abovePromptTokens: 150_000, rates: scaledRates(2) }],
    },
  });

  const usage = {
    input: 1000,
    output: 2000,
    cacheRead: 3000,
    cacheWrite: 4000,
    cacheWrite5m: 1000,
    cacheWrite1h: 3000,
  };

  const flat = pricedOf(pricer.price("flat", usage));
  // The le200k band spans both tiers.

  const range = pricedOf(
    pricer.price("tiered", { ...usage, bands: { le200k: usage } })
  );

  const unsplit = pricedOf(
    pricer.price("flat", {
      input: 1000,
      output: 2000,
      cacheWrite: 4000,
    })
  );

  assert.ok(range.low < range.high);
  assert.ok(unsplit.low < unsplit.high);

  for (const cost of [
    flat,
    range,
    unsplit,
    pricedOf(sumCost([flat, range, unsplit])),
  ]) {
    near(partTotals(cost).low, cost.low);
    near(partTotals(cost).high, cost.high);
  }

  near(defined(flat.parts).output.low, perMillion(2000, 5));
  const { parts: _parts, ...bare } = flat;
  assert.equal(pricedOf(sumCost([flat, bare])).parts, undefined);
});

const opusRebuild = (split: { cacheWrite5m: number; cacheWrite1h: number }) =>
  priceRebuilds(shipped(), "claude-opus-5-6", {
    count: 1,
    longestWaitMs: 0,
    bands: {
      le272k: { input: 0, output: 0, cacheWrite: 200_000, ...split },
    },
  });

test("a rebuild costs its write price minus its read price", () => {
  near(
    pricedOf(opusRebuild({ cacheWrite5m: 200_000, cacheWrite1h: 0 })).low,
    0.96
  );
  near(
    pricedOf(opusRebuild({ cacheWrite5m: 200_000, cacheWrite1h: 0 })).high,
    0.96
  );
  near(
    pricedOf(opusRebuild({ cacheWrite5m: 0, cacheWrite1h: 200_000 })).low,
    1.56
  );
});
