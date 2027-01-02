import assert from "node:assert/strict";
import { test } from "node:test";

import { resolvePricing } from "../../../skills/dispatch/scripts/lib/pricing.ts";
import type { RunFacts } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-facts.ts";
import {
  el,
  renderHtml,
  visibleText,
} from "../../../skills/dispatch/scripts/toolkit/domain/html.ts";
import { measuredSections } from "../../../skills/dispatch/scripts/toolkit/walkthrough-measured.ts";
import { defined } from "../../helpers/guards.ts";
import { EMPTY_RUN, invocation } from "../../helpers/run-facts.ts";

const pricer = defined(
  resolvePricing(
    {
      asOf: "2026-11-14",
      source: ["https://example.test/pricing"],
      models: { alpha: { rates: { input: 1, output: 1 } } },
    },
    undefined
  )
);

const MINUTE = 60_000;
const START = Date.parse("2026-11-20T10:00:00Z");

const row = (
  stage: "plan" | "implementation",
  role: "host" | "subagent",
  millions: number,
  agent: string
) => ({
  stage,
  role,
  agent,
  model: "alpha",
  effort: "high",
  input: millions * 1_000_000,
  output: 0,
  ...(role === "subagent" && { dispatchRole: "writer" as const }),
});

/** Implementation costs $8 of $10 in 30 of 40 minutes; 5 of those minutes waited for the user. */
const measuredRun = (overrides: Partial<RunFacts> = {}): RunFacts => ({
  ...EMPTY_RUN,
  captureSpan: { start: START, end: START + 40 * MINUTE },
  stageTimes: { plan: 10 * MINUTE, implementation: 30 * MINUTE },
  userWaits: { implementation: 5 * MINUTE },
  usageUntil: START + 40 * MINUTE,
  collection: { ...EMPTY_RUN.collection, completed: 3 },
  hostUsages: [
    {
      platform: "claude",
      subagentCount: 2,
      userTurns: 1,
      rows: [
        row("plan", "host", 2, "host-1"),
        row("implementation", "host", 3, "host-1"),
        row("implementation", "subagent", 5, "subagent-1"),
      ],
    },
  ],
  ...overrides,
});

const page = (runs?: RunFacts[], priced: typeof pricer | null = pricer) =>
  el(
    "main",
    {},
    ...measuredSections(
      runs ? { runs, pricer: priced ?? undefined } : { failure: "EACCES" }
    ).sections.slice(0, 1)
  );

const seen = (...args: Parameters<typeof page>) => visibleText(page(...args));

const html = (...args: Parameters<typeof page>) => renderHtml(page(...args));

const assertOrder = (text: string, parts: readonly string[]) => {
  let from = 0;

  for (const part of parts) {
    const at = text.indexOf(part, from);
    assert.ok(at !== -1, `${part} is missing or out of order in:\n${text}`);
    from = at + part.length;
  }
};

test("the section gives the totals, the costliest stage and the stages ranked by cost", () => {
  const text = seen([measuredRun()]);

  assertOrder(text, [
    "Cost and time",
    "Estimated cost",
    "~$10.00",
    "Working time",
    "35m 0s",
    "Waiting for you",
    "5m 0s",
    "Agents started",
    "2",
    "Implementation took 80% of the cost and 71% of the working time.",
    "Everyone ~$10.00",
    "Main agent ~$5.00",
    "Agents it started ~$5.00",
    "Other platforms none",
    "Implementation",
    "~$8.00",
    "25m 0s",
    "plus 5m 0s waiting for you",
    "Plan",
    "~$2.00",
    "10m 0s",
    "[+] Costliest agents",
    "Counted up to 20 Nov 2026, 10:40 UTC.",
  ]);
  assert.ok(!text.includes("unmeasured"), text);
  assert.ok(!text.includes("Changes after delivery"));
  // The fold is closed, so its rows are not visible text.
  assert.ok(!text.includes("model response"));
});

test("the filter is radios that switch the amounts and bars of each stage", () => {
  const markup = html([measuredRun()]);

  for (const id of ["spend-0", "spend-1", "spend-2", "spend-3"]) {
    assert.ok(markup.includes(`<input type="radio" name="spend" id="${id}"`));
    assert.ok(markup.includes(`<label for="${id}">`));
  }

  assertOrder(markup, [
    "<b>Implementation</b>",
    '<em class="v0">~$8.00</em>',
    '<em class="v1">~$3.00</em>',
    '<em class="v2">~$5.00</em>',
    '<em class="v3">none</em>',
    '<i class="h" style="width:37.50%">',
    '<i class="a" style="width:62.50%">',
    '<i class="t" style="width:100.00%">',
  ]);
});

test("the fold gives the cost by kind of agent and the costliest agents", () => {
  const launches = Array.from({ length: 2 }, () =>
    invocation({
      platform: "codex",
      model: "alpha",
      dispatchRole: "reviewer",
      phase: "implementation",
      usage: { input: 500_000, output: 0 },
    })
  );

  const markup = html([measuredRun({ invocations: launches })]);

  assertOrder(markup, [
    "<summary>Costliest agents</summary>",
    "Main agent <b>~$5.00</b>",
    "Writers <b>~$5.00</b>",
    "Platform delegates <b>~$1.00<small> incomplete</small></b>",
    "alpha high · ",
    "<b>Reviewer on codex, 2 delegate launches</b>",
  ]);
  // The two launches count beside the two subagents of the host.
  assert.match(markup, /Agents started<\/dt><dd>4</u);
});

test("more agents than the fold lists share one line", () => {
  const rows = Array.from({ length: 9 }, (_, index) =>
    row("plan", "subagent", 1, `subagent-${index + 1}`)
  );

  const markup = html([
    measuredRun({ hostUsages: [{ platform: "claude", rows }] }),
  ]);

  assert.equal(markup.match(/<li class="ag">/gu)?.length, 8);
  assertOrder(markup, ["The rest", "2 smaller agents", "~$2.00"]);
});

test("each change after delivery has its state, cost and time worked", () => {
  const text = seen([
    measuredRun({
      followUps: [
        {
          startMs: START + 8 * MINUTE,
          state: "landed",
          landedMs: START + 32 * MINUTE,
          waitedMs: 9 * MINUTE,
        },
        { startMs: START + 35 * MINUTE, state: "open" },
      ],
    }),
  ]);

  assertOrder(text, [
    "Changes after delivery",
    "Change 1, delivered: cost",
    "15m 0s of work",
    "Change 2, still open: cost",
    "no commit",
  ]);
});

const notDated = measuredRun();

delete notDated.userWaits;

const waitCases: [string, RunFacts, string][] = [
  ["no dated messages", notDated, "the host's records do not date"],
  [
    "no host usage",
    { ...notDated, hostUsages: [] },
    "the host's usage was not read",
  ],
  [
    "an unread host session",
    { ...notDated, unreadHostSessions: 1 },
    "the host's usage was read only in part",
  ],
];

for (const [name, run, reason] of waitCases) {
  test(`an unmeasured wait with ${name} says why`, () => {
    const text = seen([run]);

    assertOrder(text, ["Waiting for you", "not measured"]);
    assert.ok(text.includes(`Waiting time was not measured: ${reason}`), text);
  });
}

test("the page says what idle time it left out or could not measure", () => {
  const followUps = [
    {
      startMs: START,
      state: "landed" as const,
      landedMs: START + 24 * MINUTE,
    },
  ];

  const unmeasured = seen([{ ...notDated, followUps }]);

  assert.ok(unmeasured.includes("time not measured"), unmeasured);
  assert.ok(unmeasured.includes("can include idle time after a delivery"));

  const idle = seen([measuredRun({ followUps, idleMs: 20 * 60 * MINUTE })]);

  assert.match(idle, /leave out 20h[^.]* the work was delivered/u);
  assert.ok(!idle.includes("can include idle time"));
});

test("a wait of nothing reads as none", () => {
  assertOrder(seen([measuredRun({ userWaits: {} })]), [
    "Waiting for you",
    "none",
    "Agents started",
  ]);
});

test("a partly recorded session says that its totals are incomplete", () => {
  const collection = { ...EMPTY_RUN.collection, completed: 3, partial: 1 };
  const text = seen([measuredRun({ collection })]);

  assert.match(text, /~\$10\.00 incomplete/u);
  assert.match(text, /35m 0s incomplete/u);
  assert.ok(text.includes("Cost is incomplete"), text);
});

test("a time with an unrecorded end is a lower bound", () => {
  const captureSpan = {
    start: START,
    end: START + 40 * MINUTE,
    lowerBound: true as const,
  };

  assert.match(seen([measuredRun({ captureSpan })]), /at least 35m 0s/u);
});

test("without a price the cost is not measured and the longest stage leads", () => {
  const text = seen([measuredRun()], null);

  assert.ok(!text.includes("$"), text);
  assertOrder(text, [
    "Estimated cost",
    "not measured",
    "Implementation took 71% of the working time.",
    "Cost was not measured: no rate table",
  ]);
});

test("Copilot billing remains visible without a table, including a mixed lower bound", () => {
  const billed = {
    ...row("implementation", "host", 1, "host-1"),
    evidence: {
      tokens: "complete",
      lineage: "complete",
      actor: "complete",
      billing: {
        coverage: "complete",
        totalNanoAiu: 2e11,
        statuses: ["complete"],
        multipliers: [1],
      },
    },
  } satisfies NonNullable<RunFacts["hostUsages"]>[number]["rows"][number];

  const text = (extra: boolean) =>
    seen(
      [
        measuredRun({
          hostUsages: [
            {
              platform: "copilot",
              rows: extra
                ? [
                    billed,
                    { ...row("plan", "host", 1, "host-1"), model: "unlisted" },
                  ]
                : [billed],
            },
          ],
        }),
      ],
      null
    );

  assert.match(text(false), /\$2\.00/u);
  assert.match(text(false), /Copilot billing telemetry/u);
  assert.doesNotMatch(text(false), /no rate table/u);
  assert.match(text(true), /\$2\.00 incomplete/u);
  assert.match(text(true), /no rate table for usage records without a price/u);
});

const unmeasured: [string, RunFacts[] | undefined, string][] = [
  ["a failed measurement", undefined, "the calculation failed"],
  ["a session without recorded calls", [EMPTY_RUN], "no toolkit call"],
  [
    "a session with unreadable records",
    [
      {
        ...EMPTY_RUN,
        collection: { ...EMPTY_RUN.collection, partial: 1, unreadable: 1 },
      },
    ],
    "missing or unreadable",
  ],
];

for (const [name, runs, reason] of unmeasured) {
  test(`${name} says that nothing was measured`, () => {
    const text = seen(runs);

    assert.ok(text.includes("Cost and time were not measured"), text);
    assert.ok(text.includes(reason), text);
    assert.ok(!/\$|0s/u.test(text), text);
  });
}

test("recorded names cannot add markup", () => {
  const hostile = "<img src=x onerror=1>";

  const markup = html([
    measuredRun({
      hostUsages: [
        {
          platform: "claude",
          rows: [{ ...row("plan", "host", 1, "host-1"), model: hostile }],
        },
      ],
    }),
  ]);

  assert.ok(!markup.includes("<img"), markup);
});

const launchOf = (overrides: Parameters<typeof invocation>[0]) =>
  invocation({
    platform: "codex",
    model: "alpha",
    dispatchRole: "reviewer",
    phase: "implementation",
    ...overrides,
  });

test("a launch with two models counts as one agent started", () => {
  const part = { input: 500_000, output: 0 };

  const launch = launchOf({
    usage: {
      input: 1_000_000,
      output: 0,
      models: { "alpha#high": part, "beta#high": part },
    },
  });

  const markup = html([measuredRun({ invocations: [launch] })]);

  // One beside the two subagents of the host.
  assert.match(markup, /Agents started<\/dt><dd>3</u);
});

test("a delegate row names its model beside the launches only once when some launches report no model", () => {
  const part = { input: 1_000_000, output: 0 };

  const markup = html([
    measuredRun({
      invocations: [
        launchOf({
          effort: "high",
          usage: { ...part, models: { "alpha#high": part } },
        }),
        launchOf({ effort: "high", usage: part }),
      ],
    }),
  ]);

  assertOrder(markup, [
    "<b>Reviewer on codex, 2 delegate launches</b>",
    "<small>alpha high +1 · ",
  ]);
});

test("a stage with an unmeasured launch marks its filter amount, total and part", () => {
  const markup = html([
    measuredRun({
      phases: [{ key: "implementation", name: "implementation" }],
      invocations: [
        launchOf({ usage: { input: 1_000_000, output: 0 } }),
        launchOf({}),
      ],
    }),
  ]);

  const marked = "<small> incomplete</small>";

  assertOrder(markup, [
    `Other platforms <b>~$1.00${marked}</b>`,
    "<b>Implementation</b>",
    `<em class="v0">~$9.00${marked}</em>`,
    '<em class="v1">~$3.00</em>',
    '<em class="v2">~$5.00</em>',
    `<em class="v3">~$1.00${marked}</em>`,
    "<b>Plan</b>",
    '<em class="v0">~$2.00</em>',
    "Main agent <b>~$5.00</b>",
    `Platform delegates <b>~$1.00${marked}</b>`,
  ]);
});

test("lost toolkit call records mark every amount and the number of agents", () => {
  const markup = html([
    measuredRun({
      phases: [{ key: "implementation", name: "implementation" }],
      invocations: [launchOf({ usage: { input: 1_000_000, output: 0 } })],
      collection: { ...EMPTY_RUN.collection, completed: 3, partial: 1 },
    }),
  ]);

  const marked = "<small> incomplete</small>";

  assertOrder(markup, [
    `Agents started</dt><dd>3${marked}`,
    `Main agent <b>~$5.00${marked}</b>`,
    `Other platforms <b>~$1.00${marked}</b>`,
    `<em class="v0">~$9.00${marked}</em>`,
    `<em class="v1">~$3.00${marked}</em>`,
    `<em class="v3">~$1.00${marked}</em>`,
    `<em class="v0">~$2.00${marked}</em>`,
    '<em class="v3">none recorded</em>',
    `Main agent <b>~$5.00${marked}</b>`,
  ]);
});

test("lost toolkit call records leave open whether another platform worked", () => {
  const collection = { ...EMPTY_RUN.collection, completed: 3, partial: 1 };

  assert.match(
    html([measuredRun({ collection })]),
    /Other platforms <b>none recorded</u
  );

  assert.match(html([measuredRun()]), /Other platforms <b>none</u);
});

test("a gap of the main agent marks its amounts and each change after delivery", () => {
  const followUp = [{ startMs: START + 20 * MINUTE, state: "open" as const }];

  const rows = [
    row("plan", "host", 2, "host-1"),
    { ...row("plan", "host", 1, "host-1"), followUp: 1 },
  ];

  const hostUsages = [{ platform: "claude", subagentCount: 0, rows }];
  const run = measuredRun({ followUps: followUp, hostUsages });
  const change = /Change 1, still open: cost ~\$1\.00(?: incomplete)?,/u;

  assert.equal(change.exec(seen([run]))?.[0].includes("incomplete"), false);

  const gap = seen([{ ...run, unreadHostSessions: 1 }]);

  assert.match(gap, /Main agent ~\$3\.00 incomplete/u);
  assert.equal(change.exec(gap)?.[0].includes("incomplete"), true);
});

test("an unmeasured wait is drawn apart from working time", () => {
  const markup = html([notDated]);

  assert.ok(markup.includes('<i class="nw" style="width:100.00%">'), markup);
  assert.ok(markup.includes("Wait not measured"));
  assert.ok(!markup.includes('<i class="t"'), markup);
  assert.ok(!html([measuredRun()]).includes("Wait not measured"));
  assertOrder(seen([notDated]), [
    "Total time",
    "40m 0s",
    "Implementation took 80% of the cost and 75% of the time.",
    "30m 0s",
    "wait not measured",
    "Waiting time was not measured",
  ]);
  assert.ok(!seen([notDated]).includes("Working"));
});

test("waiting comes off the times, their ranking and their common scale, and no bar or legend shows it", () => {
  const runs = [measuredRun({ userWaits: { implementation: 25 * MINUTE } })];

  const markup = html(runs, null);

  assertOrder(seen(runs, null), [
    "Working time",
    "15m 0s",
    "Plan took 67% of the working time.",
    "Working time",
    "Plan",
    "10m 0s",
    "Implementation",
    "5m 0s",
    "plus 25m 0s waiting for you",
  ]);
  assertOrder(markup, [
    '<i class="t" style="width:100.00%">',
    '<i class="t" style="width:50.00%">',
  ]);
  assert.ok(!markup.includes('class="wait"'), markup);
  assert.ok(!markup.includes("</i>Waiting for you"), markup);
  assert.ok(!markup.includes("Alongside another stage"), markup);
});

test("several runs show the total time, say why and give no share of it", () => {
  const runs = [measuredRun(), measuredRun()];
  const text = seen(runs);

  assertOrder(text, [
    "Total time",
    "40m 0s",
    "Implementation took 80% of the cost.",
    "Working time",
    "50m 0s",
    "plus 10m 0s waiting for you",
    "Total time also counts the time between the runs.",
  ]);
  assert.ok(!text.includes("of the time."), text);
});

test("a wait measured in part stays in the time and is stated as a lower bound", () => {
  const runs = [measuredRun(), notDated];
  const markup = html(runs);

  assertOrder(seen(runs), [
    "Time",
    "1h 0m",
    "at least 5m 0s of it waiting for you",
    "Waiting time was measured only in part: the host's records do not date",
  ]);
  assert.ok(markup.includes('<i class="nw"'), markup);
  assert.ok(!markup.includes('<i class="t"'), markup);
});

/** Verification holds 1 s of the clock, ran 20 more minutes beside implementation and 1 beside the plan. */
const overlappedRun = (overrides: Partial<RunFacts> = {}) =>
  measuredRun({
    stageTimes: {
      plan: 10 * MINUTE,
      implementation: 30 * MINUTE - 1000,
      verification: 1000,
    },
    stageOverlaps: {
      verification: { plan: MINUTE, implementation: 20 * MINUTE },
    },
    ...overrides,
  });

test("an overlapped stage shows its elapsed time, the stages beside it and where the main agent's cost is", () => {
  const runs = [overlappedRun()];
  const markup = html(runs);

  assertOrder(seen(runs), [
    "Verification",
    "counted in implementation and plan",
    "21m 1s",
    "20m 0s of it alongside implementation, 1m 0s alongside plan",
    "Alongside another stage",
  ]);
  assert.match(markup, /<em class="v1">counted in implementation and plan</u);
  assert.match(markup, /<em class="v2">none</u);
  assert.ok(markup.includes('<i class="lap" style="width:'));
  // The notes stand beside the time cell, in the item of their stage.
  assert.match(
    markup,
    /<li class="fly"><b>Verification<\/b>(?:(?!<\/li>).)*<\/span><small class="note">20m 0s of it alongside implementation, 1m 0s alongside plan<\/small><\/li>/u
  );
});

test("waiting comes off an overlapped stage and leaves the part alongside", () => {
  const markup = html([overlappedRun({ userWaits: { verification: 1000 } })]);

  assertOrder(markup, [
    "<b>Verification</b>",
    '<i class="lap" style="width:',
    "<em>21m 0s</em>",
    "plus 1s waiting for you",
  ]);
  assert.ok(markup.includes("</i>Alongside another stage"), markup);
});

test("the takeaway gives the elapsed time's share of an overlapped stage", () => {
  const costly = overlappedRun({
    stageTimes: { implementation: 1000 },
    stageOverlaps: { implementation: { plan: 20 * MINUTE - 1000 } },
    userWaits: {},
  });

  assert.ok(
    seen([costly]).includes(
      "Implementation took 80% of the cost and 50% of the working time."
    )
  );
});

test("an overlap under one second leaves the section as it was", () => {
  const overlapped = measuredRun({
    stageOverlaps: { plan: { implementation: 999 } },
  });

  assert.equal(html([overlapped]), html([measuredRun()]));
});

test("an overlapped stage ranks and draws by its elapsed time", () => {
  const markup = html([
    measuredRun({
      stageOverlaps: { plan: { implementation: 30 * MINUTE } },
      hostUsages: [
        {
          platform: "claude",
          rows: [
            row("plan", "host", 2, "host-1"),
            row("implementation", "host", 2, "host-1"),
          ],
        },
      ],
    }),
  ]);

  // The clock gives implementation more time, but the plan ran longest: 10 + 30 minutes.
  assertOrder(markup, [
    "<b>Plan</b>",
    '<i class="t" style="width:25.00%">',
    '<i class="lap" style="width:75.00%">',
    "<b>Implementation</b>",
    '<i class="t" style="width:62.50%">',
  ]);
});

test("an overlapped stage keeps a main agent cost that it has or that nobody measured", () => {
  const overlapped = measuredRun({
    stageOverlaps: { plan: { implementation: 5 * MINUTE } },
  });

  const priced = html([overlapped]);
  const unpriced = html([overlapped], null);

  assertOrder(priced, ["<b>Plan</b>", '<em class="v1">~$2.00</em>']);
  assertOrder(unpriced, ["<b>Plan</b>", '<em class="v1">not measured']);
  assert.ok(!`${priced}${unpriced}`.includes("counted in"));
});
