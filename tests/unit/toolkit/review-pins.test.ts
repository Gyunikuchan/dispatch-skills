import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";

import {
  defined,
  flag,
  listOf,
  narrow,
  optional,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { scriptDelegate } from "../../helpers/reporting-delegate.ts";
import {
  CLEAN,
  fixture,
  report,
  reviewConfig,
} from "../../helpers/review-fixture.ts";
import type { ReviewFixture } from "../../helpers/review-fixture.ts";
import {
  blockedReport,
  PLAN_REVIEW,
  singlePlanTarget,
  seededFinding,
  seedCompletedRound,
  rejectedMustRound,
  answerConfirmation,
  rewriteRound,
  runPlan,
  runValue,
} from "./helpers/review-seeds.ts";

const runPinned = async (f: ReviewFixture, pins: string) =>
  await runPlan(f, "medium", ["--pins", pins]);

const platformsOf = (f: ReviewFixture, round: number) =>
  narrow(
    f.read(round, "round.json"),
    withFields({ roster: listOf(withFields({ platform: text })) })
  ).roster.map(({ platform }) => platform);

test("review run staffs every configured platform for the (all) pin", async () => {
  const f = await fixture();

  singlePlanTarget(f);
  scriptDelegate(f, () => CLEAN);
  const all = await runPinned(f, "(all)");
  assert.equal(all.exit, 0, JSON.stringify(all));
  assert.deepEqual(platformsOf(f, 1), ["claude", "agy"]);
});

test("review run rejects invalid pins", async () => {
  const f = await fixture();

  for (const bad of ["(0)", "(unknown)"]) {
    const err = await runPinned(f, bad);
    assert.equal(err.exit, 1, bad);
    assert.equal(err.output.reason, "invalid-input", bad);
  }

  assert.equal(f.launches.length, 0);
});

test("explicit pins override the roster of the round before", async () => {
  const f = await fixture();

  scriptDelegate(f, () => report("§ Work", "Minor note", "SHOULD"));
  const first = await f.call();
  assert.equal(first.exit, 0, JSON.stringify(first));
  assert.deepEqual(platformsOf(f, 1), ["claude", "agy"]);
  await f.add("ruling", {
    subject: "review:plan-work.plan:R1-F001",
    ruling: "deferred",
    rationale: "Later",
  });
  f.launches.length = 0;
  fs.appendFileSync(f.plan, "\n## Update\nRevised.\n");
  scriptDelegate(f, () => CLEAN);

  const second = await runPinned(f, "(agy)");

  assert.equal(second.exit, 0, JSON.stringify(second));
  assert.deepEqual(platformsOf(f, 2), ["agy"]);
  assert.deepEqual(
    f.launches.map((l) => l.platform),
    ["agy"]
  );
  assert.match(
    narrow(f.read(2, "round.json"), withFields({ scope: text })).scope,
    /^Re-review round 2 \(full\)/u
  );
});

// SECTION: review run --model and --effort grants

const rosterOf = (f: ReviewFixture, round = 1) =>
  narrow(
    f.read(round, "round.json"),
    withFields({
      roster: listOf(
        withFields({
          slot: text,
          platform: text,
          reserve: flag,
          models: listOf(text),
          effort: optional(text),
        })
      ),
    })
  ).roster.map(({ slot, reserve, models, effort }) => ({
    slot,
    reserve,
    models,
    effort,
  }));

test("review run grants a pinned platform its model and effort in the roster, launch and attribution", async () => {
  const f = await fixture();

  const result = await runPlan(f, "medium", [
    "--pins",
    "(claude)",
    "--model",
    "granted-model",
    "--effort",
    "high",
  ]);

  assert.equal(result.exit, 0, JSON.stringify(result));
  assert.deepEqual(rosterOf(f), [
    {
      slot: "claude[0]",
      reserve: false,
      models: ["granted-model"],
      effort: "high",
    },
  ]);
  assert.equal(f.launches[0]?.request.model, "granted-model");
  assert.equal(f.launches[0]?.request.effort, "high");
  assert.match(fs.readFileSync(f.plan, "utf-8"), /granted-model\/high/u);
});

test("review run --model and --effort grants reach each target of the roster", async () => {
  const rows: {
    name: string;
    setup: (f: ReviewFixture) => void;
    flags: string[];
    roster: ReturnType<typeof rosterOf>;
  }[] = [
    {
      name: "effort alone reaches a target and a reserve and leaves models alone",
      setup: (f) => {
        singlePlanTarget(f);
      },
      flags: ["--effort", "high"],
      roster: [
        { slot: "claude[0]", reserve: false, models: ["fake"], effort: "high" },
        { slot: "agy[0]", reserve: true, models: ["fake"], effort: "high" },
      ],
    },
    {
      name: "model without pins grants the only reasoning platform",
      setup: (f) => {
        reviewConfig(f, { platforms: ["claude"] });
      },
      flags: ["--model", "granted-model"],
      roster: [
        {
          slot: "claude[0]",
          reserve: false,
          models: ["granted-model"],
          effort: undefined,
        },
      ],
    },
    {
      name: "effort keeps both targets of a two-target platform",
      setup: (f) => {
        reviewConfig(f, { platforms: { claude: ["a", "b"] } });
      },
      flags: ["--effort", "high"],
      roster: [
        { slot: "claude[0]", reserve: false, models: ["a"], effort: "high" },
        { slot: "claude[1]", reserve: false, models: ["b"], effort: "high" },
      ],
    },
  ];

  for (const row of rows) {
    const f = await fixture();

    row.setup(f);

    const result = await runPlan(f, "medium", row.flags);
    assert.equal(result.exit, 0, `${row.name}: ${JSON.stringify(result)}`);
    assert.deepEqual(rosterOf(f), row.roster, row.name);
  }
});

test("review run --model needs one pinned platform, as delegate run does", async () => {
  const f = await fixture();

  const result = await runPlan(f, "medium", ["--model", "granted-model"]);
  assert.equal(result.exit, 1);
  assert.equal(result.output.reason, "invalid-input");
  assert.match(result.output.summary, /--model/u);
});

test("review run keeps the model of a confirmation-only slot on another platform and warns naming it", async () => {
  const f = await fixture();

  reviewConfig(f, { platforms: ["claude", "agy", "copilot"] });
  await rejectedMustRound(f, f.plan, "plan");
  answerConfirmation(f);

  const result = await runPlan(f, "medium", [
    "--pins",
    "(copilot)",
    "--model",
    "granted-model",
    "--effort",
    "high",
  ]);

  assert.equal(result.exit, 0, JSON.stringify(result));
  assert.deepEqual(rosterOf(f, 2), [
    { slot: "agy[0]", reserve: false, models: ["fake"], effort: "high" },
  ]);
  assert.match(defined(runValue(result).warning), /--model.*agy\[0\]/u);
});

test("review run keeps the model of a request slot the pins leave out and warns naming it", async () => {
  const f = await fixture();

  reviewConfig(f, { platforms: ["claude", "agy", "copilot"] });
  await rejectedMustRound(f, f.plan, "plan");
  fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
  answerConfirmation(f);

  const result = await runPlan(f, "medium", [
    "--pins",
    "(claude)",
    "--model",
    "granted-model",
  ]);

  assert.equal(result.exit, 0, JSON.stringify(result));
  assert.deepEqual(
    rosterOf(f, 2).map(({ slot, models }) => ({ slot, models })),
    [
      { slot: "claude[0]", models: ["granted-model"] },
      { slot: "agy[0]", models: ["fake"] },
    ]
  );
  assert.match(defined(runValue(result).warning), /--model.*agy\[0\]/u);
});

test("review run grants a request slot on the pinned platform that no target covers", async () => {
  const f = await fixture();

  singlePlanTarget(f);
  seedCompletedRound(f, 1, [
    { ...seededFinding("R1-F001", "MUST"), sources: ["agy[1]"] },
  ]);
  rewriteRound(f, 1, (metadata) => {
    metadata["roster"] = [
      {
        slot: "agy[1]",
        platform: "agy",
        models: ["fake"],
        reserve: false,
      },
    ];
  });
  await f.add("ruling", {
    subject: `review:${PLAN_REVIEW}:R1-F001`,
    ruling: "rejected",
    rationale: "The captured implementation bounds each write",
  });
  fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
  answerConfirmation(f);

  const result = await runPlan(f, "medium", [
    "--pins",
    "(agy)",
    "--model",
    "granted-model",
  ]);

  assert.equal(result.exit, 0, JSON.stringify(result));
  assert.deepEqual(
    rosterOf(f, 2).map(({ slot, models }) => ({ slot, models })),
    [
      { slot: "agy[0]", models: ["granted-model"] },
      { slot: "agy[1]", models: ["granted-model"] },
    ]
  );
});

test("review run continuing a saved round keeps its roster and warns naming the ignored flags", async () => {
  const f = await fixture();

  scriptDelegate(f, () => blockedReport("fixture"));

  const first = await runPlan(f, "medium");
  assert.equal(first.exit, 2);
  scriptDelegate(f, () => CLEAN);

  const second = await runPlan(f, "medium", [
    "--pins",
    "(claude)",
    "--model",
    "granted-model",
    "--effort",
    "high",
  ]);

  assert.equal(second.exit, 0, JSON.stringify(second));
  assert.deepEqual(rosterOf(f), [
    { slot: "claude[0]", reserve: false, models: ["fake"], effort: undefined },
    { slot: "agy[0]", reserve: false, models: ["fake"], effort: undefined },
  ]);
  assert.match(
    defined(runValue(second).warning),
    /--model.*--effort|--effort.*--model/u
  );
});

test("a later round without the flags keeps the granted values of a reused slot", async () => {
  const f = await fixture();

  singlePlanTarget(f);
  scriptDelegate(f, () => report("§ Work", "Minor note", "SHOULD"));

  const first = await runPlan(f, "medium", ["--effort", "high"]);
  assert.equal(first.exit, 0, JSON.stringify(first));

  await f.add("ruling", {
    subject: "review:plan-work.plan:R1-F001",
    ruling: "deferred",
    rationale: "Later",
  });
  fs.appendFileSync(f.plan, "\n## Update\nRevised.\n");
  scriptDelegate(f, () => CLEAN);

  const second = await runPlan(f, "medium");
  assert.equal(second.exit, 0, JSON.stringify(second));
  assert.deepEqual(
    rosterOf(f, 2).filter(({ reserve }) => !reserve),
    [{ slot: "claude[0]", reserve: false, models: ["fake"], effort: "high" }]
  );
});
