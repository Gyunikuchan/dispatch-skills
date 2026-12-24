import assert from "node:assert/strict";
import { test } from "node:test";

import {
  resolvePricing,
  sumCost,
  costRangeOf,
} from "../../../../skills/dispatch/scripts/lib/pricing.ts";
import type {
  Cost,
  Pricer,
} from "../../../../skills/dispatch/scripts/lib/pricing.ts";
import type { DispatchRole } from "../../../../skills/dispatch/scripts/lib/usage/dispatch-role.ts";
import type {
  InvocationFacts,
  RunFacts,
} from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-facts.ts";
import {
  renderDiagnostics,
  costValueText,
} from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-render.ts";
import { DIAGNOSTIC_LIMITS } from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-types.ts";
import type {
  CostValue,
  CountValue,
} from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-types.ts";
import type { Usage } from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostics-usage.ts";
import { formatDuration } from "../../../../skills/dispatch/scripts/toolkit/domain/format.ts";
import { costValueOf } from "../../../../skills/dispatch/scripts/toolkit/domain/report-values.ts";
import { defined } from "../../../helpers/guards.ts";
import { EMPTY_RUN } from "../../../helpers/run-facts.ts";

// SAFETY: fixture defaults and overrides describe a complete shape; undefined overrides are omitted at runtime.
const invocation = (overrides: Partial<InvocationFacts> = {}) =>
  ({
    phase: "review",
    platform: "codex",
    model: "gpt-6-sol",
    effort: "medium",
    mode: "cli",
    surface: "cli",
    launched: true,
    durationMs: 60_000,
    outcome: "ok",
    usage: { input: 1000, cacheRead: 2000, cacheWrite: 300, output: 40 },
    ...overrides,
  }) as InvocationFacts;

const bare = (overrides: Partial<InvocationFacts> = {}) => {
  const { usage: _usage, ...rest } = invocation(overrides);

  return rest;
};

// SAFETY: fixture defaults and overrides describe a complete shape; undefined overrides are omitted at runtime.
const facts = (overrides: Partial<RunFacts> = {}) =>
  ({
    ...EMPTY_RUN,
    provenance: [{ version: "0.7.1", build: "ab".repeat(32) }],
    os: "windows",
    hosts: ["claude"],
    retroState: overrides.observations === undefined ? "missing" : "collected",
    verb: "review",
    level: "medium",
    outcome: "complete",
    phases: [
      {
        key: "review",
        name: "code review",
        outcome: "complete",
        wallMs: 3_723_000,
      },
    ],
    invocations: [invocation()],
    ...overrides,
  }) as RunFacts;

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

const tableLines = (text: string, heading: string) =>
  defined(defined(text.split(heading)[1]).split(/\n###|\n<\/details>/u)[0])
    .split("\n")
    .filter((line) => line.startsWith("|"));

const overviewRows = (text: string) => tableLines(text, "### Phases").slice(2);

const lastCells = (line: string, n: number) =>
  line.replace(/ \|$/u, "").split(" | ").slice(-n);

const phaseCost = (text: string, phase: string) =>
  lastCells(
    defined(
      overviewRows(text).find(
        (line) =>
          line.includes(`| ${phase} |`) || line.includes(`| ${phase} · `)
      )
    ),
    1
  );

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

const FOLD_PRICES = {
  asOf: "2026-11-14",
  source: ["https://example.test/pricing"],
  models: {
    flat: { rates: { input: 4, output: 4 } },
    wide: {
      rates: { input: 1, output: 1 },
      tiers: [{ abovePromptTokens: 100_000, rates: { input: 4, output: 4 } }],
    },
    free: { rates: { input: 0, output: 0 } },
  },
};

const foldPricer = defined(resolvePricing(FOLD_PRICES, undefined));

const tableCells = (text: string, heading: string) =>
  tableLines(text, heading)
    .slice(2)
    .map((line) => line.slice(2, -2).split(" | "));

const overviewCells = (text: string) =>
  tableLines(text, "### Phases")
    .slice(2)
    .map((line) => line.slice(2, -2).split(" | "));

const byKey = (a: string, b: string) => {
  if (a < b) {
    return -1;
  }

  if (a > b) {
    return 1;
  }

  return 0;
};

const summaryCost = (text: string) =>
  /^- Estimated cost (?<g1>[^\s·]+)/mu.exec(text)?.[1];

// Generated rows cycle through exact, range, unpriced and zero-rate costs; quarter-million token counts keep every cost exact in binary.
interface Source {
  key: string;
  tokens: number;
  cost: Cost;
}

const exactCost = (usd: number): Cost => ({
  low: usd,
  high: usd,
  priced: true,
  reasons: new Set(),
});

const sourceRow = (index: number): Omit<Source, "key"> & { model: string } => {
  const m = (index % 7) + 1;
  const quarter = 250_000 * m;

  switch (index % 4) {
    case 0: {
      return { model: "flat", tokens: quarter, cost: exactCost(m) };
    }

    case 1: {
      return {
        model: "wide",
        tokens: quarter,
        cost: {
          low: m / 4,
          high: m,
          priced: true,
          reasons: new Set(["tier unknown"]),
        },
      };
    }

    case 2: {
      return {
        model: "mystery",
        tokens: 1000 * ((index % 11) + 1),
        cost: {
          priced: false,
          reasons: new Set(["unpriced model"]),
        },
      };
    }

    default: {
      return {
        model: "free",
        tokens: 1000 * ((index % 13) + 1),
        cost: exactCost(0),
      };
    }
  }
};

const rankOrder = (rows: readonly Source[]) =>
  [...rows].toSorted(
    (a, b) =>
      costRangeOf(b.cost).high - costRangeOf(a.cost).high ||
      costRangeOf(b.cost).low - costRangeOf(a.cost).low ||
      b.tokens - a.tokens ||
      byKey(a.key, b.key)
  );

const rangeSum = (r: Source) =>
  costRangeOf(r.cost).low + costRangeOf(r.cost).high;

/** The keys of the `count` best-ranked rows in print order: the cost midpoint, then tokens, then key. */
const printOrder = (rows: readonly Source[], count: number) =>
  rankOrder(rows)
    .slice(0, count)
    .toSorted(
      (a, b) =>
        rangeSum(b) - rangeSum(a) || b.tokens - a.tokens || byKey(a.key, b.key)
    )
    .map((r) => r.key);

const totalOf = (rows: readonly Source[]) =>
  costValueText(costValueOf(sumCost(rows.map((r) => r.cost))));

const reasonsOf = (rows: readonly Source[]) =>
  [...new Set(rows.flatMap((r) => [...r.cost.reasons]))].toSorted();

/** Asserts the kept rows are the best-ranked ones and the folded row sums, dimension-marks and unions the rest; returns the folded oracle rows. */
const assertFolded = (
  kept: readonly string[][],
  folded: readonly string[],
  keyOf: (cells: string[]) => string,
  all: readonly Source[],
  tokensColumn: number | undefined,
  costColumn: number
) => {
  const keptKeys = kept.map(keyOf);
  assert.equal(new Set(keptKeys).size, kept.length, "kept rows are distinct");
  assert.deepEqual(
    [...keptKeys].toSorted(),
    rankOrder(all)
      .slice(0, kept.length)
      .map((r) => r.key)
      .toSorted(),
    "kept rows follow the rank"
  );
  const rest = all.filter((r) => !keptKeys.includes(r.key));
  assert.equal(folded[0], `${rest.length} smaller rows`);

  if (tokensColumn !== undefined) {
    assert.equal(
      folded[tokensColumn],
      rest.reduce((n, r) => n + r.tokens, 0).toLocaleString("en-US")
    );
  }

  assert.equal(folded[costColumn], totalOf(rest));

  return rest;
};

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

test("cost cells price units, sum phases and attribute coverage across tables", () => {
  // cost cells show estimated cost in the Summary, Phases, Tokens by platform and Tokens by stage
  {
    const run = facts({ invocations: [mega("alpha", "high", M)] });
    const text = costRender([run]);
    assert.match(
      text,
      /^- Estimated cost ~\$10\.00 \(partial\) · priced 1 · unpriced 0/mu
    );
    assert.deepEqual(phaseCost(text, "code review"), ["~$10.00"]);
    assert.ok(
      tableLines(text, "### Tokens by platform").some((line) =>
        line.endsWith("| delegates 1/1 measured | — | ~$10.00 |")
      ),
      text
    );
    assert.ok(
      tableLines(text, "### Tokens by stage").some((line) =>
        line.endsWith(
          "| alpha (configured) | high | 1,000,000 | — | — | 0 | — | 1/1 measured | — | ~$10.00 |"
        )
      ),
      text
    );
    assert.match(text, /\| Phase \| .* \| Coverage \| Cost \|$/mu);
    assert.match(
      text,
      /\| Stage \| Platform \| Role \| Model \| Effort \| .* \| Coverage \| Cost notes \| Cost \|$/mu
    );
    assert.match(
      text,
      /^\| Platform \| .* \| Coverage \| Cost notes \| Cost \|$/mu
    );

    const plain = costRender([run], null);
    assert.match(
      plain,
      /^- Estimated cost not estimated \(rate table unavailable\)/mu
    );
    assert.deepEqual(phaseCost(plain, "code review"), ["—"]);
    assert.ok(
      tableLines(plain, "### Tokens by platform").some((line) =>
        line.endsWith("| delegates 1/1 measured | — | — |")
      ),
      plain
    );
    assert.ok(
      tableLines(plain, "### Tokens by stage").some((line) =>
        line.endsWith("| 1/1 measured | — | — |")
      ),
      plain
    );
  }

  // cost cells keep unpriced units out of the sum
  {
    const cost = (invocations: InvocationFacts[]) =>
      phaseCost(costRender([facts({ invocations })]), "code review")[0];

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

    assert.match(text, /priced 1 · unpriced 2/mu);
  }

  // phase cost sums Platform delegates by phase, with orphan delegates in unattributed phase; host and subagent cost stays out of Phases
  {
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
    const rows = overviewRows(text);

    const costOf = (phase: string) =>
      lastCells(
        defined(rows.find((line) => line.includes(`| ${phase} |`))),
        1
      )[0];

    assert.equal(costOf("plan · p1"), "—");
    assert.equal(costOf("implementation · p2"), "~$1.00");
    assert.equal(costOf("unattributed phase"), "~$2.00");
    assert.equal(costOf("all phases"), "~$3.00");
    assert.match(
      text,
      /^- Estimated cost ~\$21\.00 \(partial\) · priced 6 · unpriced 0/mu
    );
    assert.ok(
      defined(
        rows.find((line) => line.includes("| unattributed phase |"))
      ).includes("| — | 1 | 1/1 measured | ~$2.00 |"),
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
  }

  // phase cost adds reasoning at the output rate only when the usage records it apart from output; the platform name does not decide
  {
    const usage = { input: 0, output: M, reasoning: M };

    const run = (platform: string, extra: Partial<Usage> = {}) =>
      facts({
        invocations: [
          mega("alpha", "low", 0, { platform, usage: { ...usage, ...extra } }),
        ],
      });

    const cost = (platform: string, extra?: Partial<Usage>) =>
      phaseCost(costRender([run(platform, extra)]), "code review")[0];

    assert.equal(cost("opencode", { reasoningInOutput: false }), "~$40.00");
    assert.equal(cost("agy", { reasoningInOutput: false }), "~$40.00");
    assert.equal(cost("opencode"), "~$20.00");
    assert.equal(cost("claude"), "~$20.00");
    assert.equal(cost("codex"), "~$20.00");
    assert.equal(cost("opencode", { reasoningInOutput: true }), "~$20.00");
    assert.equal(cost("claude", { reasoningInOutput: false }), "~$40.00");

    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    const host = (reasoningInOutput?: boolean) =>
      facts({
        invocations: [],
        hostUsages: [
          {
            platform: "opencode",
            rows: [
              {
                stage: "code review",
                role: "host",
                model: "alpha",
                effort: null,
                input: 0,
                output: M,
                reasoning: M,
                ...(!(reasoningInOutput === undefined) && {
                  reasoningInOutput,
                }),
              },
            ],
          },
        ],
      });

    assert.match(costRender([host(false)]), /^- Estimated cost ~\$40\.00 /mu);
    assert.match(costRender([host()]), /^- Estimated cost ~\$20\.00 /mu);
    assert.match(costRender([host(true)]), /^- Estimated cost ~\$20\.00 /mu);
  }

  // cost drivers share bars rank keys by cost midpoint share, with exact strings for each edge
  {
    const sharesOf = (invocations: InvocationFacts[]) => {
      const text = costRender([facts({ invocations })]);

      return tableLines(text, "## Cost drivers")
        .slice(2)
        .map((l) => {
          const c = l.slice(2, -2).split(" | ");

          return `${c[4]?.replace(" (configured)", "")} ${defined(c[7]).split(" ").at(-1)}`;
        });
    };

    // range-priced key: tiered spans $1-$5 (midpoint 3) against alpha $10
    assert.deepEqual(
      sharesOf([mega("alpha", "low", M), mega("tiered", "high", M)]),
      ["alpha low 77%", "tiered high 23%"]
    );
    // an unpriced key takes no share and renders —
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
  }

  // cost coverage names each reason in Tokens by platform and in host and subagent stage rows
  {
    const platform = (text: string, name: string) =>
      defined(
        tableLines(text, "### Tokens by platform").find((line) =>
          line.startsWith(`| ${name} |`)
        )
      );

    const covAndNotes = (line: string) => lastCells(line, 3).slice(0, 2);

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
    assert.deepEqual(covAndNotes(platform(text, "unpriced")), [
      "delegates 1/1 measured",
      "unpriced model",
    ]);
    assert.deepEqual(covAndNotes(platform(text, "tier")), [
      "delegates 1/1 measured",
      "tier unknown",
    ]);
    assert.deepEqual(covAndNotes(platform(text, "ttl")), [
      "delegates 1/1 measured",
      "cache TTL unknown",
    ]);
    assert.deepEqual(covAndNotes(platform(text, "copilot")), [
      "delegates 0/1 measured (no usage)",
      "no usage",
    ]);
    assert.deepEqual(covAndNotes(platform(text, "transcript")), [
      "delegates 1/1 measured (transcript unavailable)",
      "—",
    ]);
    assert.match(text, /priced 3 · unpriced 2/mu);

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

    const stages = tableLines(hosted, "### Tokens by stage");
    assert.ok(
      stages.some(
        (line) =>
          line.startsWith("| plan | claude | host | tiered |") &&
          line.endsWith("| — | tier unknown | ~$0.15–$0.75 |")
      ),
      hosted
    );
    assert.ok(
      stages.some(
        (line) =>
          line.startsWith("| plan | claude | subagent | mystery |") &&
          line.endsWith("| — | unpriced model | — |")
      ),
      hosted
    );
    assert.ok(
      stages.some(
        (line) =>
          line.startsWith("| plan | claude | subagent | beta |") &&
          line.endsWith("| — | — | ~$<0.01 |")
      ),
      hosted
    );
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

  const firstCells = (heading: string) =>
    tableCells(text, heading).map((cells) => cells[0]);

  assert.deepEqual(firstCells("### Tokens by platform"), [
    "codex",
    "claude",
    "agy",
  ]);

  const stages = firstCells("### Tokens by stage");
  assert.ok(stages.indexOf("implementation") < stages.indexOf("design"), text);
  assert.ok(stages.indexOf("design") < stages.lastIndexOf("plan"), text);
});

test("cost folding folds the lowest-ranked Tokens by stage rows into one trailing row", () => {
  const rows = Array.from({ length: 3000 }, (_, index) => ({
    ...sourceRow(index),
    effort: `e${String(index).padStart(4, "0")}`,
  }));

  const all: Source[] = rows.map((r) => ({
    key: `${r.model}/${r.effort}`,
    tokens: r.tokens,
    cost: r.cost,
  }));

  const hostRows = rows.map((r) => ({
    stage: "plan" as const,
    phase: "p",
    role: "host" as const,
    model: r.model,
    effort: r.effort,
    input: r.tokens,
    output: 0,
  }));

  const run = facts({
    phases: [{ key: "p", name: "plan", outcome: "complete" }],
    hostUsages: [{ platform: "claude", rows: hostRows }],
    invocations: [],
  });

  const { text } = renderDiagnostics([run], foldPricer);

  assert.ok(Buffer.byteLength(text) <= CAP);
  assert.ok(
    Buffer.byteLength(text) > CAP - 400,
    "the largest row count that fits stays"
  );
  const stage = tableCells(text, "### Tokens by stage");

  const folded = defined(stage.at(-1));
  const kept = stage.slice(0, -1);

  assert.deepEqual(
    folded.slice(1, 5),
    ["—", "—", "—", "—"],
    "dimension cells other than the count"
  );

  const rest = assertFolded(
    kept,
    folded,
    (cells) => `${cells[3]}/${cells[4]}`,
    all,
    5,
    12
  );

  assert.deepEqual(
    defined(folded[11]).split(", ").toSorted(),
    reasonsOf(rest),
    "Cost notes unions the folded reasons"
  );
  assert.deepEqual(
    kept.map((cells) => `${cells[3]}/${cells[4]}`),
    printOrder(all, kept.length),
    "kept rows print the costliest first"
  );
  assert.ok(
    rest.some((r) => r.cost.priced && r.cost.low < r.cost.high),
    "the fold reaches range-priced rows"
  );
  assert.ok(
    rest.some((r) => !r.cost.priced) &&
      rest.some((r) => r.cost.priced && r.cost.high === 0),
    "the fold holds unpriced and zero-rate rows"
  );

  const expected = totalOf(all);
  assert.equal(
    summaryCost(text),
    expected,
    "the Summary total predates folding"
  );
  assert.equal(
    defined(overviewCells(text)[0]).at(-1),
    "—",
    "host rows price in the Role and Stage tables, not the Phases table"
  );
  assert.equal(
    defined(tableCells(text, "### Tokens by platform")[0])[8],
    expected
  );
  assert.ok(
    !tableCells(text, "### Tokens by platform")
      .flat()
      .some((cell) => cell.includes("smaller rows")),
    "later tables stay whole"
  );
});

test("cost folding folds Phases rows for many review subjects and keeps the run total", () => {
  const rows = Array.from({ length: 2000 }, (_, index) => ({
    ...sourceRow(index),
    key: `review-${index.toString(16).padStart(16, "0")}`,
    wallMs: 1000 * (index + 1),
  }));

  const all: Source[] = rows.map(({ key, tokens, cost }) => ({
    key,
    tokens,
    cost,
  }));

  const run = facts({
    phases: rows.map((r) => ({
      key: r.key,
      name: "code review",
      outcome: "complete",
      wallMs: r.wallMs,
    })),
    invocations: rows.map((r) =>
      mega(r.model, "low", r.tokens, { phase: r.key })
    ),
  });

  const { text } = renderDiagnostics([run], foldPricer);

  assert.ok(Buffer.byteLength(text) <= CAP);
  assert.match(text, /Omitted at the report size limit\./u);

  const overview = overviewCells(text);

  // Reviews of one kind are numbered in start order, so a printed name gives the row's subject.
  const keyOf = (cells: string[]) =>
    defined(
      rows[Number(defined(cells[0]).slice("code review ".length) || 1) - 1]
    ).key;

  const everything = defined(
    overview.find((cells) => cells[0] === "all phases")
  );

  const folded = defined(overview.at(-1));

  const kept = overview.filter((cells) =>
    defined(cells[0]).startsWith("code review")
  );

  assert.equal(folded[1], "—", "dimension cells other than the count");

  const rest = assertFolded(kept, folded, keyOf, all, undefined, 5);

  assert.equal(
    folded[2],
    formatDuration(
      rows
        .filter((r) => rest.some((x) => x.key === r.key))
        .reduce((n, r) => n + r.wallMs, 0)
    )
  );
  assert.equal(folded[3], String(rest.length), "Invocations sum");
  assert.equal(
    overview.filter((cells) => defined(cells[0]).endsWith("smaller rows"))
      .length,
    1
  );

  const expected = totalOf(all);
  assert.equal(
    everything[5],
    expected,
    "the all phases row never folds and holds the run total"
  );
  assert.equal(summaryCost(text), expected);
  assert.equal(
    defined(tableCells(text, "### Tokens by platform")[0])[8],
    expected
  );
});

test("cost folding folds Tokens by platform rows last, after earlier tables fold to one row each", () => {
  const rows = Array.from({ length: 3000 }, (_, index) => ({
    ...sourceRow(index),
    platform: `p${String(index).padStart(4, "0")}`,
  }));

  const all: Source[] = rows.map((r) => ({
    key: r.platform,
    tokens: r.tokens,
    cost: r.cost,
  }));

  const { text } = renderDiagnostics(
    [
      facts({
        invocations: rows.map((r) =>
          mega(r.model, "low", r.tokens, { platform: r.platform })
        ),
      }),
    ],
    foldPricer
  );

  assert.ok(Buffer.byteLength(text) <= CAP);
  const platform = tableCells(text, "### Tokens by platform");

  const folded = defined(platform.at(-1));
  const kept = platform.slice(0, -1);

  const rest = assertFolded(
    kept,
    folded,
    (cells) => defined(cells[0]),
    all,
    1,
    8
  );

  assert.equal(
    folded[6],
    "delegates 1/1 measured",
    "Coverage unions the folded segments"
  );
  assert.deepEqual(
    defined(folded[7]).split(", ").toSorted(),
    reasonsOf(rest),
    "Cost notes unions the folded reasons"
  );
  assert.deepEqual(
    kept.map((cells) => cells[0]),
    printOrder(all, kept.length),
    "kept rows print the costliest first"
  );

  const expected = totalOf(all);
  assert.equal(summaryCost(text), expected);

  const stage = tableCells(text, "### Tokens by stage");
  const overview = overviewCells(text);

  assert.deepEqual(
    [stage.length, defined(stage[0])[0], defined(stage[0])[12]],
    [1, "3000 smaller rows", expected]
  );
  assert.deepEqual(
    [overview.length, defined(overview[0])[0], defined(overview[0]).at(-1)],
    [1, "1 smaller rows", expected]
  );

  // Boundary: a small table never folds.
  const small = renderDiagnostics(
    [facts({ invocations: [mega("flat", "low", 1000)] })],
    foldPricer
  ).text;

  assert.ok(
    !tableCells(small, "### Tokens by platform")
      .flat()
      .some((cell) => cell.includes("smaller rows")),
    "small tables stay whole"
  );
});

const phase = (key: string, name: string) => ({
  key,
  name,
  outcome: "complete",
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

  const lmstudio = "lmstudio/qwen3.8-27b-ridge";

  const run = (extra: InvocationFacts[] = []) =>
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
            reasoningInOutput: false,
          },
        }),
        mega(lmstudio, "low", 1_000_000, {
          platform: "opencode",
          phase: "review",
          usageSource: "session",
          reportedModels: [lmstudio],
        }),
        ...extra,
      ],
    });

  const assertCosts = (text: string) => {
    assert.equal(summaryCost(text), "~$6.26");
    assert.deepEqual(
      overviewCells(text).map((cells) => [cells[0], cells.at(-1)]),
      [
        ["plan", "—"],
        ["code review · review", "~$3.20"],
        ["all phases", "~$3.20"],
      ]
    );
    assert.deepEqual(
      tableCells(text, "### Tokens by platform").map((cells) => [
        cells[0],
        cells[8],
      ]),
      [
        ["claude", "~$3.06"],
        ["codex", "~$1.70"],
        ["opencode", "~$1.50"],
      ]
    );
    const stages = tableLines(text, "### Tokens by stage");

    const cost = (prefix: string, expected: string) => {
      assert.ok(
        stages.some(
          (line) => line.startsWith(prefix) && line.endsWith(` | ${expected} |`)
        ),
        `${prefix} ${expected}\n${stages.join("\n")}`
      );
    };

    cost("| plan | claude | host | claude-haiku-5-5 | low |", "~$0.06");
    cost("| plan | claude | subagent | claude-sonnet-5-5 |", "~$3.00");
    cost("| code review | codex | delegate | gpt-6.1-terra | high |", "~$1.50");
    cost("| code review | codex | delegate | gpt-6-luna | low |", "~$0.20");
    cost(
      "| code review | opencode | delegate | gemini-4-hydrogen (configured) |",
      "~$1.50"
    );
    cost(`| code review | opencode | delegate | ${lmstudio} |`, "~$0");
  };

  const { text } = renderDiagnostics([run()], endPricer);
  assert.ok(!text.includes("Omitted at the report size limit"));
  assertCosts(text);

  const filler = Array.from({ length: 1500 }, () =>
    mega(lmstudio, "low", 1000, {
      platform: "opencode",
      phase: "review",
      usageSource: "session",
      reportedModels: [lmstudio],
    })
  );

  const large = renderDiagnostics([run(filler)], endPricer).text;
  assert.ok(Buffer.byteLength(large) <= CAP);
  assert.match(large, /Omitted at the report size limit\./u);
  assert.ok(!large.includes("smaller rows"));
  assert.match(large, /^\| Host \|[^|]+\| ~\$0\.06 \| 200,000 \|/mu);
  assert.match(large, /^\| Subagents \|[^|]+\| ~\$3\.00 \| 1,100,000 \|/mu);
  assert.match(
    large,
    /^\| Platform delegates \|[^|]+\| ~\$3\.20 \| 5,800,000 \|/mu
  );
  assertCosts(large);
});

test("usage-less launched unit shows no usage instead of unpriced model", () => {
  const lost = bare({
    platform: "codex",
    model: "alpha",
    coverage: ["no usage"],
  });

  const text = costRender([facts({ invocations: [lost] })]);
  const phaseRow = defined(tableLines(text, "### Phases").at(-1));

  assert.ok(phaseRow.includes("| 0/1 measured (no usage) |"), phaseRow);

  // A stage table cut by the byte cap keeps the same cell on its remainder row.
  const cut = costRender([
    facts({
      invocations: Array.from({ length: 2000 }, (_, index) => ({
        ...lost,
        effort: `e${index}`,
      })),
    }),
  ]);

  const remainder = defined(tableCells(cut, "### Tokens by stage").at(-1));

  assert.match(defined(remainder[10]), /^0\/\d{2,} measured \(no usage\)$/u);

  const stage = defined(
    tableLines(text, "### Tokens by stage").find((line) =>
      line.includes("| codex | delegate | alpha")
    )
  );

  assert.ok(
    stage.endsWith("| 0/1 measured (no usage) | no usage | — |"),
    stage
  );
  assert.ok(!stage.includes("unpriced model"), stage);

  const plat = defined(
    tableLines(text, "### Tokens by platform").find((line) =>
      line.startsWith("| codex |")
    )
  );

  assert.ok(
    plat.includes("| delegates 0/1 measured (no usage) | no usage | — |") &&
      !plat.includes("unpriced model"),
    plat
  );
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
          reasoningInOutput: false,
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

const run = (startedAt?: string) =>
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
    summaryCost(costRender([run("2026-11-30")], datedPricer)),
    "~$1.00"
  );
  assert.equal(
    summaryCost(costRender([run("2026-12-01")], datedPricer)),
    "~$4.00"
  );
  assert.equal(summaryCost(costRender([run()], datedPricer)), "~$1.00");
});

test("multi-host Summary lists every host", () => {
  const known = costRender([
    facts({
      hosts: ["claude", "agy"],
      hostUsages: [
        {
          platform: "agy",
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
      invocations: [],
    }),
  ]);

  assert.match(known, /^- Host: claude, agy · OS: windows$/mu);

  const nullHost = costRender([
    facts({
      hosts: ["claude", "agy"],
      hostUsages: [{ platform: null, rows: [] }],
      invocations: [],
    }),
  ]);

  assert.match(nullHost, /^- Host: claude, agy · OS: windows$/mu);

  const noHostUsage = costRender([
    facts({ hosts: ["claude", "agy"], invocations: [] }),
  ]);

  assert.match(noHostUsage, /^- Host: claude, agy · OS: windows$/mu);
});

const drivers = (text: string) =>
  defined(
    defined(text.split("## Cost drivers")[1]).split(/\n## |\n<details>/u)[0]
  );

const shareNum = (cell: string) =>
  Number(defined(cell.split(" ").at(-1)).replace("%", ""));

// The Cost drivers columns: Agent, Dispatch role, Tier, Platform, Model and effort, Stages, Cost, Share, Cumulative, the four cost parts, Cache rebuilds, notes.
const DRIVER = {
  agent: 0,
  dispatchRole: 1,
  tier: 2,
  platform: 3,
  model: 4,
  stages: 5,
  cost: 6,
  share: 7,
  cumulative: 8,
  input: 9,
  cacheWrite: 10,
  cacheRead: 11,
  output: 12,
  rebuilds: 13,
  notes: 14,
} as const;

const driverRows = (text: string) =>
  drivers(text)
    .split("\n")
    .filter((l) => l.startsWith("|"))
    .slice(2)
    .map((l) => l.slice(2, -2).split(" | "));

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
  // 8 priced groups print as 8 rows with no remainder row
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
  assert.ok(pricedRows.every((r) => !/ more/u.test(defined(r[0]))));
  assert.equal(
    pricedRows.reduce((n, r) => n + shareNum(defined(r[DRIVER.share])), 0),
    100
  );
  assert.equal(defined(pricedRows.at(-1))[DRIVER.cumulative], "100%");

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
    mixedRows.slice(2).map((r) => [r[DRIVER.share], r[DRIVER.cumulative]]),
    Array.from({ length: 5 }, () => ["—", "—"])
  );
  assert.deepEqual(
    mixedRows.slice(2).map((r) => r[DRIVER.platform]),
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
    unpricedRows.map((r) => defined(r[DRIVER.share]).split(" ").at(-1)),
    ["75%", "25%"]
  );

  assert.deepEqual(
    unpricedRows.map((r) => r[DRIVER.cumulative]),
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
    zeroPricedRows.map((r) => [
      r[DRIVER.model],
      r[DRIVER.cost],
      r[DRIVER.share],
    ]),
    [
      ["zero (configured) low", "~$0", "n/a"],
      ["mystery (configured) low", "—", "—"],
    ]
  );

  // Only usage-less launched units -> No priced cost or tokens, zero cache-hit denominator -> —
  const bareText = costRender([
    facts({ invocations: [bare({ platform: "codex" })] }),
  ]);

  assert.match(drivers(bareText), /No priced cost or tokens\./u);
  assert.equal(driverRows(bareText).length, 0);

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
  assert.equal(remainder[DRIVER.agent], "18 more");

  assert.equal(
    rows.reduce((n, r) => n + dollars(defined(r[DRIVER.cost])), 0) +
      dollars(defined(remainder[DRIVER.cost])),
    total
  );

  // Even-indexed groups are writers (coding), odd ones explorers (utility); the remainder holds groups 12 to 29: writers $18 down to $2, explorers $17 down to $1.
  assert.equal(remainder[DRIVER.notes], "utility ~$81.00, coding ~$90.00");
  assert.deepEqual(rows.map((r) => r[DRIVER.tier]).slice(0, 2), [
    "coding",
    "utility",
  ]);

  // One group holds over 90% of the cost, so its row crosses 80% and the 5-row floor holds.
  const heavy = rankedGroups(30);
  heavy[0] = mega("alpha", "e00", 500 * M, { dispatchRole: "writer" });

  const heavyRows = driverRows(costRender([facts({ invocations: heavy })]));
  assert.equal(heavyRows.length, 6);
  assert.equal(defined(heavyRows.at(-1))[DRIVER.agent], "25 more");
  assert.ok(shareNum(defined(defined(heavyRows[0])[DRIVER.cumulative])) >= 80);
});

test("Cost drivers cut an 11-group run at the head that holds 80%, and rank an all-unpriced run by tokens", () => {
  const head = [
    mega("alpha", "e00", 10 * M),
    ...Array.from({ length: 10 }, (_, k) => mega("alpha", `f${k}`, 10)),
  ];

  const rows = driverRows(costRender([facts({ invocations: head })]));
  assert.equal(rows.length, 6);
  assert.equal(defined(rows.at(-1))[DRIVER.agent], "6 more");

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
  assert.equal(defined(unpriced.at(-1))[DRIVER.agent], "18 more (18 unpriced)");
  assert.deepEqual(
    unpriced.slice(0, 3).map((r) => r[DRIVER.cumulative]),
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
  tableLines(text, "### Tokens by stage").length - 2;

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
    driverRows(text).map((r) => r[DRIVER.agent]),
    ["run 1 subagent-1", "run 2 subagent-1"]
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
      r[DRIVER.agent],
      r[DRIVER.dispatchRole],
      r[DRIVER.tier],
      r[DRIVER.model],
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
    driverRows(agents).map((r) => r[DRIVER.agent]),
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
    driverRows(text).map((r) => [r[DRIVER.agent], r[DRIVER.model]]),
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
    rows.map((r) => [r[DRIVER.agent], r[DRIVER.dispatchRole]]),
    [["delegate ×2", "reviewer"]]
  );
});

test("Role cost and usage coverage reconcile", () => {
  // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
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

test("phases: a toolkit-only phase shows no cost, and all phases equals the delegate cost", () => {
  const scenario = facts({
    phases: [
      { key: "worktree", name: "worktree create", outcome: "complete" },
      { key: "review", name: "code review", outcome: "complete" },
    ],
    hostUsages: [
      {
        platform: "claude",
        rows: [{ ...host("worktree", "host", "alpha", M) }],
      },
    ],
    invocations: [mega("beta", "low", M, { phase: "review" })],
  });

  const text = costRender([scenario]);
  const rows = overviewCells(text);

  const rowOf = (name: string) =>
    defined(rows.find((cells) => defined(cells[0]).startsWith(name)));

  assert.equal(defined(rowOf("— · worktree").at(-1)), "—");
  assert.equal(defined(rowOf("code review").at(-1)), "~$2.00");
  assert.equal(
    defined(rowOf("all phases").at(-1)),
    "~$2.00",
    "the host row of the toolkit phase stays out of the Phases total"
  );
  assert.match(text, /^- Estimated cost ~\$12\.00/mu);
});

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
  const cells = overviewCells(text);

  assert.equal(model.truncated, false);

  const { phases } = model;

  for (const [name, input, usd, cost] of [
    ["code review", 1_000_000, 10, "~$10.00"],
    ["all phases", 1_500_000, 11, "~$11.00"],
  ] as const) {
    const row = defined(cells.find((c) => defined(c[0]).startsWith(name)));
    const json = defined(phases.find((r) => r.phase.startsWith(name)));

    assert.deepEqual(json.input, { state: "exact", value: input }, name);
    assert.equal(row.at(-1), cost, name);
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
      reasoning: 4000,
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

test("Cost drivers hold one row per agent across stages, and rows plus remainder equal the priced total", () => {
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
  assert.equal(defined(row)[DRIVER.stages], "plan 75%, code review 25%");
  assert.equal(defined(row)[DRIVER.input], "~$40.00");
  assert.equal(defined(row)[DRIVER.output], "~$0");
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
    [DRIVER.cost, DRIVER.input, DRIVER.cacheWrite, DRIVER.output].map(
      (i) => defined(unpriced)[i]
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
  defined(driverRows(text).find((r) => r[DRIVER.agent] === agent))[
    DRIVER.rebuilds
  ];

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
