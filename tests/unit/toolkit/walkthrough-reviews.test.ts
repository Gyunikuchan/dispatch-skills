import assert from "node:assert/strict";
import { test } from "node:test";

import { resolvePricing } from "../../../skills/dispatch/scripts/lib/pricing.ts";
import type {
  InvocationFacts,
  RunFacts,
  YieldIssueFacts,
  YieldRowFacts,
} from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-facts.ts";
import { reportData } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-model.ts";
import { renderDiagnostics } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-render.ts";
import {
  renderHtml,
  visibleText,
} from "../../../skills/dispatch/scripts/toolkit/domain/html.ts";
import { yieldRowOf } from "../../../skills/dispatch/scripts/toolkit/domain/launch-facts.ts";
import { costValueText } from "../../../skills/dispatch/scripts/toolkit/domain/report-values.ts";
import {
  reviewsSection,
  unmeasuredReviews,
} from "../../../skills/dispatch/scripts/toolkit/walkthrough-reviews.ts";
import { defined } from "../../helpers/guards.ts";
import { EMPTY_RUN, invocation } from "../../helpers/run-facts.ts";

const pricing = (override?: unknown) =>
  defined(
    resolvePricing(
      {
        asOf: "2026-11-16",
        source: ["https://example.test/pricing"],
        models: {
          alpha: { rates: { input: 20, output: 100 } },
          beta: { rates: { input: 2, output: 10 } },
          gamma: { rates: { input: 4, output: 20 } },
        },
      },
      override
    )
  );

const pricer = pricing();

const reply = (
  model: string,
  over: Partial<InvocationFacts> = {}
): InvocationFacts =>
  invocation({
    platform: "claude",
    model,
    reviewRound: 1,
    usage: { input: 1_000_000, output: 0 },
    ...over,
  });

const row = (
  model: string,
  over: Partial<YieldRowFacts> = {}
): YieldRowFacts => ({
  kind: "platform",
  platform: "claude",
  model,
  effort: "medium",
  rounds: 1,
  raised: { MUST: 0, SHOULD: 0, CONSIDER: 0 },
  ...over,
});

/** A launch that was refused records no usage, and one that never ran no effort. */
const refused = (model: string, over: Partial<InvocationFacts> = {}) => {
  const { usage: _usage, ...rest } = reply(model, {
    outcome: "quota",
    ...over,
  });

  return rest;
};

const unlaunched = (model: string, over: Partial<InvocationFacts> = {}) => {
  const { effort: _effort, ...rest } = refused(model, {
    launched: false,
    outcome: "skipped",
    ...over,
  });

  return rest;
};

const keyOf = (n: number) => `review-0123456789abcdef/1/g1/R1-F${n}`;

interface Seed {
  rows: number[];
  severity?: YieldIssueFacts["severity"];
  ruling?: YieldIssueFacts["ruling"];
  category?: YieldIssueFacts["category"];
  replaced?: true;
  /** The number of the issue that this finding repeats. */
  of?: number;
}

const issues = (seeds: Seed[]): YieldIssueFacts[] =>
  seeds.map((seed, n) => {
    const canonical = seeds[seed.of ?? n] ?? seed;

    return {
      key: keyOf(n),
      canonical: keyOf(seed.of ?? n),
      severity: canonical.severity ?? "SHOULD",
      ...(canonical.ruling && { ruling: canonical.ruling }),
      ...(canonical.category && { category: canonical.category }),
      ...(canonical.replaced && { replaced: canonical.replaced }),
      rows: seed.rows,
    };
  });

const run = (
  rows: YieldRowFacts[],
  seeds: Seed[],
  over: Partial<RunFacts> = {}
): RunFacts => ({
  ...EMPTY_RUN,
  invocations: rows.map(({ model, effort, platform }) => {
    const { effort: _default, ...launch } = reply(model, { platform });

    return effort === null ? launch : { ...launch, effort };
  }),
  reviewYield: { rows, issues: issues(seeds) },
  ...over,
});

const reviewsOf = (facts: RunFacts) =>
  reviewsSection(reportData([facts], pricer));

const sectionOf = (facts?: RunFacts) =>
  (facts === undefined
    ? unmeasuredReviews("the calculation failed")
    : reviewsOf(facts)
  ).section;

const textOf = (facts?: RunFacts) => visibleText(sectionOf(facts));

const htmlOf = (facts: RunFacts) => renderHtml(sectionOf(facts));

const paragraphs = (facts: RunFacts) => htmlOf(facts).match(/<p/gu)?.length;

const ok = { ruling: "accepted" } as const;

const reviewerItems = (facts: RunFacts) =>
  htmlOf(facts)
    .split("Who found it</h3>")[1]
    ?.match(/<li class="br">.*?<\/li>/gu) ?? [];

/** The plain text of the parts of each reviewer row above its counts line, in page order. */
const reviewerRows = (facts: RunFacts) =>
  reviewerItems(facts).map((li) =>
    li
      .replace(/<span class="sv">.*(?=<\/li>)/u, "")
      .replaceAll(/<[^>]+>/gu, "|")
      .split("|")
      .filter(Boolean)
  );

/** The visible words of the counts line of each reviewer row, by reviewer name. */
const countsOfRows = (facts: RunFacts) =>
  Object.fromEntries(
    reviewerItems(facts).map((li) => [
      String(/<b>(?<name>[^<]+)/u.exec(li)?.groups?.["name"]),
      li
        .split('<span class="sv">')[1]
        ?.replaceAll(/<\/span><span[^>]*>/gu, ", ")
        .replaceAll(/<[^>]+>/gu, ""),
    ])
  );

const namesOfRows = (facts: RunFacts) => reviewerRows(facts).map(([n]) => n);

const mixed = () =>
  run(
    [row("vendor/alpha"), row("beta"), row("gamma")],
    [
      { rows: [0], ...ok, severity: "MUST", category: "intent" },
      { rows: [0], ...ok, category: "intent" },
      { rows: [1], ...ok, category: "correctness" },
      // A duplicate that another reviewer raised.
      { rows: [2], of: 2 },
      // An earlier generation's repeat of the first issue by another reviewer.
      { rows: [1], of: 0 },
      { rows: [1], ruling: "rejected", category: "testing" },
      { rows: [2], category: "standards", severity: "CONSIDER" },
      { rows: [2], replaced: true },
    ]
  );

test("the figures and costs are those of the report model, each issue counted once", () => {
  const facts = mixed();
  const { model } = renderDiagnostics([facts], pricer);

  const { yields, yieldTotal } = model.reviewHealth;
  const { unique, accepted, cost } = yieldTotal;
  const page = textOf(facts);

  assert.equal(unique, 6);
  assert.match(page, new RegExp(`Issues raised\\s*${unique}`, "u"));
  assert.match(page, new RegExp(`Accepted\\s*${accepted}`, "u"));
  assert.match(page, /1 rejected, 1 open or deferred, 1 replaced/u);
  assert.match(page, /Found by only one\s*1/u);
  assert.ok(page.includes(costValueText(cost)), page);

  for (const name of ["alpha", "beta", "gamma"]) {
    const { costPerAccepted } = defined(
      yields.find((y) => y.model.endsWith(name))
    );

    const card = defined(reviewerRows(facts).find(([n]) => n === name));

    assert.ok("low" in costPerAccepted);
    assert.equal(card.at(-1), `${costValueText(costPerAccepted)} each`);
  }
});

test("each reviewer row counts its distinct issues by severity, and apart the rejected ones", () => {
  // Alpha and gamma hold an open or replaced issue at most, and beta one rejected.
  assert.deepEqual(countsOfRows(mixed()), {
    alpha: "1 serious, 1 moderate",
    beta: "1 serious, 2 moderate, 1 rejected",
    gamma: "2 moderate, 1 minor",
  });
});

test("bars count each issue once by kind and severity, and the kinds beyond five are summed", () => {
  const kindsRaised = [
    ["intent", "MUST"],
    ["intent", "SHOULD"],
    ["correctness", "CONSIDER"],
    ["testing", "MUST"],
    ["reliability", "SHOULD"],
    ["architecture", "SHOULD"],
    ["security", "MUST"],
    [undefined, "SHOULD"],
    ["uncategorized", "SHOULD"],
  ] as const;

  const page = htmlOf(
    run(
      [row("beta")],
      kindsRaised.map(([category, severity]) => ({
        rows: [0],
        ...ok,
        severity,
        ...(category && { category }),
      }))
    )
  );

  const kinds = [
    ...page.matchAll(
      /<b>(?<name>[^<]+)<\/b>(?<bar>.*?)<span class="vh">(?<words>[^<]*)<\/span><em>(?<count>\d+)<\/em>/gu
    ),
  ].map(({ groups }) => [
    groups?.["name"],
    Number(groups?.["count"]),
    groups?.["words"],
    [...(groups?.["bar"] ?? "").matchAll(/<i class="(?<css>[^"]+)"/gu)]
      .map((segment) => segment.groups?.["css"])
      .join(" "),
  ]);

  assert.deepEqual(kinds, [
    ["Spec mismatch", 2, "1 serious, 1 moderate", "must should"],
    ["Architecture", 1, "1 moderate", "should"],
    ["Correctness", 1, "1 minor", "consider"],
    ["Reliability", 1, "1 moderate", "should"],
    ["Security", 1, "1 serious", "must"],
    ["Other kinds", 3, "1 serious, 2 moderate", "must should"],
  ]);
});

test("reviewers rank by accepted issues, then by those only they reported, then by name", () => {
  const facts = run(
    [row("zed"), row("mid"), row("bee"), row("aye")],
    [
      { rows: [1], ...ok },
      { rows: [1, 2, 3], ...ok },
      { rows: [0, 2, 3], ...ok },
      { rows: [0], ...ok },
      { rows: [0], ...ok },
    ]
  );

  // zed accepts 3 and the others 2 each, of which only mid has one of its own.
  assert.deepEqual(namesOfRows(facts), ["zed", "mid", "aye", "bee"]);
});

test("a split bar tells the three parts apart, also as text", () => {
  const page = htmlOf(
    run(
      [row("beta"), row("gamma")],
      [{ rows: [0], ...ok }, { rows: [0, 1], ...ok }, { rows: [1] }]
    )
  );

  assert.match(
    page,
    /class="vh">1 only this reviewer, 1 others found it too</u
  );
  assert.match(page, /class="vh">1 others found it too, 1 not accepted</u);
});

test("the sentence claims no winner on a tie or, for several issues, with one replying reviewer", () => {
  const tied = textOf(
    run(
      [row("beta"), row("beta", { platform: "codex" })],
      [
        { rows: [0], ...ok },
        { rows: [1], ...ok },
      ]
    )
  );

  assert.ok(!tied.includes("found the most"));
  assert.ok(!tied.includes("cost the least"));

  const alone = textOf(
    run(
      [row("beta")],
      [
        { rows: [0], ...ok },
        { rows: [0], ...ok },
      ]
    )
  );

  assert.ok(!alone.includes("found the most"));
  assert.ok(!alone.includes("found the only"));
  assert.ok(!alone.includes("Found by only one"));
  assert.ok(!alone.includes("Only this reviewer"));
});

test("one accepted issue names its only finder, without counts", () => {
  const amongSeveral = run(
    [row("beta"), row("gamma")],
    [{ rows: [1], ...ok }, { rows: [0] }]
  );

  assert.match(textOf(amongSeveral), /gamma found the only accepted issue\./u);
  assert.ok(!textOf(amongSeveral).includes("found the most"));
  assert.match(
    textOf(run([row("beta")], [{ rows: [0], ...ok }])),
    /beta found the only accepted issue\./u
  );
  assert.ok(
    !textOf(
      run([row("beta"), row("gamma")], [{ rows: [0, 1], ...ok }])
    ).includes("found the")
  );
});

const three = (over: Partial<RunFacts> = {}) =>
  run(
    [row("alpha"), row("beta"), row("gamma")],
    [
      { rows: [0], ...ok },
      { rows: [0], ...ok },
      { rows: [1], ...ok },
      { rows: [2], ...ok },
    ],
    over
  );

test("Copilot host billing does not change the note for list-price reviewers", () => {
  const facts = three({
    hostUsages: [
      {
        platform: "copilot",
        agentsDropped: false,
        rows: [
          {
            stage: "plan",
            role: "host",
            model: "alpha",
            effort: null,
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
        ],
      },
    ],
  });

  const data = reportData([facts], pricer);
  assert.ok(data.provenance.rateBasis.originCounts.billing > 0);
  const page = visibleText(reviewsSection(data).section);
  assert.match(page, /Cost is an estimate at list price\./u);
  assert.doesNotMatch(page, /Copilot billing telemetry/u);
});

const copilotReviewer = reply("alpha", {
  platform: "copilot",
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

test("the Reviews caption identifies Copilot billing telemetry", () => {
  const facts = run([row("alpha", { platform: "copilot" })], [], {
    invocations: [copilotReviewer],
  });

  assert.match(
    textOf(facts),
    /Costs use Copilot billing telemetry \(\$0\.01\/AIU\)\./u
  );
});

test("the Reviews caption includes costs from a Copilot reviewer that did not reply", () => {
  const facts = run(
    [row("alpha", { platform: "copilot", rounds: 0 }), row("beta")],
    [],
    { invocations: [copilotReviewer, reply("beta")] }
  );

  assert.match(
    textOf(facts),
    /Costs use Copilot billing telemetry \(\$0\.01\/AIU\) or list-price estimates\./u
  );
});

test("the Reviews caption identifies configured pricing overrides", () => {
  const data = reportData(
    [run([row("beta")], [])],
    pricing({ beta: { rates: { input: 3, output: 10 } } })
  );

  assert.match(
    visibleText(reviewsSection(data).section),
    /Costs use configured pricing overrides\./u
  );
});

test("the sentence names the cheapest only among reviewers with a complete cost", () => {
  assert.match(textOf(three()), /alpha found the most: 2 of the 4/u);
  assert.match(textOf(three()), /beta cost the least/u);

  const facts = three();

  const unmeasured = {
    ...facts,
    invocations: facts.invocations.map(({ usage, ...i }) =>
      i.model === "beta" ? i : { ...i, ...(usage && { usage }) }
    ),
  };

  const page = textOf(unmeasured);

  assert.match(page, /Of the reviewers with a complete cost, gamma cost/u);
  assert.match(page, /not measured/u);
  assert.ok(!/~?\$0(?:\.00)?\b/u.test(page), page);
  assert.match(page, /Cost is an estimate at list price\./u);
  assert.match(page, /incomplete/u);

  const lost = textOf(
    three({ collection: { ...EMPTY_RUN.collection, partial: 1 } })
  );

  assert.ok(!lost.includes("cost the least"));
  assert.match(lost, /incomplete/u);
});

test("rounds join the effort only when the reviewers differ in them", () => {
  const same = run([row("beta"), row("gamma")], [{ rows: [0, 1], ...ok }]);

  assert.ok(!textOf(same).includes("1 round"));

  const differ = run(
    [row("beta", { rounds: 3 }), row("gamma", { effort: null })],
    [{ rows: [0, 1], ...ok }]
  );

  assert.deepEqual(
    reviewerRows(differ).map(([name, details]) => [name, details]),
    [
      ["beta", "medium effort · 3 rounds"],
      ["gamma", "1 round"],
    ]
  );
});

const labelsOf = (facts: RunFacts) =>
  reviewerItems(facts)
    .map((li) => /<b>(?<label>.*?)<\/b>/u.exec(li)?.groups?.["label"])
    .toSorted((a, b) => String(a).localeCompare(String(b)));

test("a row names its model, then its effort, and the platform only on a tie of both", () => {
  const facts = run(
    [
      row("org/beta", { effort: "low" }),
      row("beta", { effort: "high" }),
      row("gamma"),
      row("gamma", { platform: "codex" }),
      row("alpha", { effort: null }),
      row("delta", { effort: null }),
      row("delta", { effort: null, platform: "codex" }),
    ],
    [{ rows: [0, 1, 2, 3, 4, 5, 6], ...ok }]
  );

  assert.deepEqual(labelsOf(facts), [
    "alpha",
    "beta<small>high effort</small>",
    "beta<small>low effort</small>",
    "delta<small>claude</small>",
    "delta<small>codex</small>",
    "gamma<small>medium effort · claude</small>",
    "gamma<small>medium effort · codex</small>",
  ]);
});

test("reviewers that raised nothing have no row and are named in one sentence with effort and cost", () => {
  const facts = run(
    [row("beta"), row("gamma"), row("alpha", { effort: null })],
    [{ rows: [0], ...ok }]
  );

  const unpriced = {
    ...facts,
    invocations: [
      ...facts.invocations.map(({ usage, ...i }) =>
        i.model === "alpha" ? i : { ...i, ...(usage && { usage }) }
      ),
      refused("delta"),
    ],
  };

  assert.deepEqual(namesOfRows(unpriced), ["beta"]);

  const page = textOf(unpriced);

  assert.match(
    page,
    /Found nothing: alpha \(not measured\), gamma \(medium effort, ~?\$[\d.]+\)\./u
  );
  assert.match(page, /No reply from: delta\./u);
});

test("a reviewer that never replied is named apart, also after a quota or capacity refusal", () => {
  const facts = run([row("beta")], [{ rows: [0], ...ok }]);

  const asked = [
    refused("gamma"),
    refused("gamma", { reviewRound: 2, outcome: "capacity" }),
    // Replied in round 1; skipped without a launch in round 2, which records no effort.
    unlaunched("beta", { reviewRound: 2 }),
    unlaunched("unavailable"),
    reply("delta", {
      surface: "native",
      launched: false,
      nativeState: "failed",
    }),
  ];

  const page = textOf({
    ...facts,
    invocations: [...facts.invocations, ...asked],
  });

  assert.match(page, /No reply from: delta, gamma\./u);
  assert.equal(yieldRowOf(defined(asked[0])), undefined);
  assert.equal(yieldRowOf(defined(asked[1])), undefined);
});

test("other lists add effort then platform to a shared name, and keep unnamed models apart", () => {
  const facts = run(
    [
      row("org/beta", { effort: "low" }),
      row("beta", { effort: "high" }),
      row("gamma"),
      row("gamma", { platform: "codex" }),
      row("unavailable", { platform: "codex" }),
    ],
    [{ rows: [0, 1, 2, 3, 4], ...ok }]
  );

  assert.deepEqual(reviewsOf(facts).reviewers.get(keyOf(0))?.toSorted(), [
    "beta high",
    "beta low",
    "gamma medium, claude",
    "gamma medium, codex",
    "unnamed model, codex",
  ]);
});

test("replaced and unruled issues are not called rejected or open", () => {
  const page = textOf(run([row("beta")], [{ rows: [0], replaced: true }]));

  assert.match(page, /1 replaced by a new review/u);
  assert.doesNotMatch(page, /[1-9] rejected/u);
  assert.ok(!page.includes("open or deferred"));

  const open = textOf(run([row("beta")], [{ rows: [0] }]));

  assert.match(open, /1 open or deferred/u);
  assert.doesNotMatch(open, /[1-9] rejected/u);
});

test("without a review, with unreadable records and after a failure the section is one line", () => {
  assert.match(textOf(), /calculation failed/u);
  assert.match(textOf(EMPTY_RUN), /No review ran/u);
  assert.equal(paragraphs(EMPTY_RUN), 1);

  const unreadable = { ...EMPTY_RUN, reviewRecordFaults: 1 };

  assert.match(textOf(unreadable), /review records cannot be read/u);
  assert.equal(paragraphs(unreadable), 1);

  // A corrupt call record is no fault of a review.
  assert.match(
    textOf({
      ...EMPTY_RUN,
      collection: { ...EMPTY_RUN.collection, corrupt: 1, partial: 1 },
    }),
    /No review ran/u
  );

  const some = run([row("beta")], [{ rows: [0], ...ok }], {
    reviewRecordFaults: 1,
  });

  assert.match(textOf(some), /figures may be incomplete/u);
});

test("replies without an issue name the reviewers without a chart; no reply at all names them", () => {
  const quiet = textOf(run([row("beta")], []));

  assert.match(quiet, /raised no issue/u);
  assert.ok(!quiet.includes("What was raised"));
  assert.ok(!quiet.includes("Who found it"));
  assert.match(quiet, /Found nothing: beta \(medium effort, /u);

  const silent = textOf({ ...EMPTY_RUN, invocations: [reply("beta")] });

  assert.match(silent, /No reviewer replied/u);
  assert.match(silent, /No reply from: beta\./u);
});

test("the section holds no script, outside link, key or id, and links to the findings", () => {
  const page = htmlOf(mixed());

  assert.ok(!page.includes("<script"));
  assert.ok(!page.includes("review-0123456789abcdef"));
  assert.ok(!page.includes("R1-F"));
  assert.deepEqual(
    [...page.matchAll(/ href="(?<href>[^"]*)"/gu)].map(
      ({ groups }) => groups?.["href"]
    ),
    ["#all-findings"]
  );
});

/** The widths of the bar segments of a section where one reviewer raised `count` issues of one severity. */
const widths = (count: number) => {
  const seeds = Array.from({ length: count }, () => ({ rows: [0], ...ok }));

  return [
    ...htmlOf(run([row("beta")], seeds)).matchAll(
      /style="width:(?<w>[^"]+)"/gu
    ),
  ].map(({ groups }) => groups?.["w"]);
};

test("a bar of one issue fills a fifth in both charts, and a longer row sets the scale", () => {
  assert.deepEqual(widths(1), ["20.00%", "20.00%"]);
  assert.deepEqual(widths(8), ["100.00%", "100.00%"]);
});

test("the note on shared issues shows only when an issue has several reviewers", () => {
  const note = /An issue that several reviewers reported counts once\./u;
  const rows = [row("beta"), row("gamma")];

  assert.match(textOf(run(rows, [{ rows: [0, 1], ...ok }])), note);
  assert.doesNotMatch(
    textOf(
      run(rows, [
        { rows: [0], ...ok },
        { rows: [1], ...ok },
      ])
    ),
    note
  );
});

test("each finding is named by its own reviewers, not those of the issue", () => {
  const { reviewers } = reviewsOf(mixed());

  assert.deepEqual(reviewers.get(keyOf(3)), ["gamma"]);
  assert.deepEqual(reviewers.get(keyOf(2)), ["beta"]);
});
