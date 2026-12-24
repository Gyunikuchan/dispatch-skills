import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import {
  both,
  defined,
  flag,
  jsonObject,
  listOf,
  narrow,
  optional,
  text,
  withFields,
} from "../../helpers/guards.ts";
import type { JsonValue } from "../../helpers/guards.ts";
import { CLEAN, fixture, report } from "../../helpers/review-fixture.ts";
import { callTool, expectCall } from "../../helpers/session-call.ts";
import {
  blockedReport,
  reply,
  configure,
  PLAN_REVIEW,
  planDelegate,
  singlePlanTarget,
  seededFinding,
  seedCompletedRound,
  configureAssignable,
  rejectedMustRound,
  answerConfirmation,
  seedConfirmationRound,
  rewriteRound,
  runPlan,
  runValue,
} from "./helpers/review-seeds.ts";
import type { ReviewFixture } from "./helpers/review-seeds.ts";

const runPinned = async (
  f: Awaited<ReturnType<typeof fixture>>,
  pins: string
) =>
  await callTool(f, [
    "review",
    "run",
    f.plan,
    "--kind",
    "plan",
    "--level",
    "medium",
    "--host",
    "opencode",
    "--pins",
    pins,
  ]);

test("review run honors pins for all and platform selection and rejects invalid pins", async () => {
  {
    const f = await fixture();

    try {
      fs.writeFileSync(
        path.join(f.deps.skillRoot, "config.jsonc"),
        JSON.stringify({
          reasoning: {
            claude: { targets: [{ medium: { model: "fake" } }] },
            agy: { targets: [{ medium: { model: "fake" } }] },
          },
          phases: {
            "plan-review": { targets: { medium: 1 }, rounds: { medium: 2 } },
            "code-review": { targets: { low: 2 }, rounds: { low: 2 } },
          },
        })
      );
      // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
      f.deps.delegate = () => reply(CLEAN);
      const all = await runPinned(f, "(all)");
      assert.equal(all.exit, 0, JSON.stringify(all));
      assert.deepEqual(
        narrow(
          f.read(1, "round.json"),
          withFields({ roster: listOf(withFields({ platform: text })) })
        ).roster.map((r) => r.platform),
        ["claude", "agy"]
      );
    } finally {
      f.cleanup();
    }
  }

  {
    const f = await fixture();

    try {
      // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
      f.deps.delegate = () => reply(CLEAN);
      const single = await runPinned(f, "(agy)");
      assert.equal(single.exit, 0, JSON.stringify(single));
      assert.deepEqual(
        narrow(
          f.read(1, "round.json"),
          withFields({ roster: listOf(withFields({ platform: text })) })
        ).roster.map((r) => r.platform),
        ["agy"]
      );

      for (const bad of ["(0)", "(unknown)"]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        const err = await runPinned(f, bad);
        assert.equal(err.exit, 1, bad);
        assert.equal(err.output.reason, "invalid-input", bad);
      }
    } finally {
      f.cleanup();
    }
  }
});

test("explicit pins override prior-round narrowing on a non-decisive follow-up round", async () => {
  const f = await fixture();

  try {
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.delegate = () => reply(report("§ Work", "Minor note", "SHOULD"));
    const first = await f.call();
    assert.equal(first.exit, 0, JSON.stringify(first));
    assert.deepEqual(
      narrow(
        f.read(1, "round.json"),
        withFields({ roster: listOf(withFields({ platform: text })) })
      ).roster.map((r) => r.platform),
      ["claude", "agy"]
    );
    f.launches.length = 0;
    fs.appendFileSync(f.plan, "\n## Update\nRevised.\n");
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.delegate = (platform, request, mode) => {
      f.launches.push({ platform, request, mode });

      return reply(CLEAN);
    };

    await expectCall(f, 0, [
      "review",
      "run",
      f.plan,
      "--kind",
      "plan",
      "--level",
      "medium",
      "--host",
      "opencode",
      "--pins",
      "(agy)",
    ]);

    assert.deepEqual(
      narrow(
        f.read(2, "round.json"),
        withFields({ roster: listOf(withFields({ platform: text })) })
      ).roster.map((r) => r.platform),
      ["agy"]
    );
    assert.deepEqual(
      f.launches.map((l) => l.platform),
      ["agy"]
    );
    assert.match(
      narrow(f.read(2, "round.json"), withFields({ scope: text })).scope,
      /^Re-review round 2 \(full\)/u
    );
  } finally {
    f.cleanup();
  }
});

test("explicit pins override saved roster on an admitted repository rerun", async () => {
  const f = await fixture();

  try {
    seedCompletedRound(f, 1, []);
    rewriteRound(f, 1, (metadata) => {
      metadata["roster"] = [
        {
          slot: "claude[0]",
          platform: "claude",
          model: "fake",
          index: 0,
          reserve: false,
        },
        {
          slot: "agy[0]",
          platform: "agy",
          model: "fake",
          index: 1,
          reserve: false,
        },
      ];
    });

    const first = narrow(
      f.read(1, "round.json"),
      both(jsonObject, withFields({ target: text }))
    );

    seedConfirmationRound(f, 2, {
      ...first,
      generation: 1,
      scope: `Re-review round 2 (confirmation-only) — comparison: ${first.target}..${first.target}`,
      mode: "confirmation",
    });
    const second = narrow(f.read(2, "findings.json"), jsonObject);
    fs.writeFileSync(
      path.join(f.directory, "round-2", "findings.json"),
      JSON.stringify({
        ...second,
        asOfSeq: 1,
        repositoryCheck: { state: "unavailable", reason: "fixture" },
      })
    );
    await appendRecords(
      f.session,
      {
        kind: "note",
        by: "user",
        quote: "Grant one rerun",
        key: `repository-rerun:${PLAN_REVIEW}:2:1`,
        data: { text: "Grant one rerun" },
      },
      f.deps
    );
    f.launches.length = 0;
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.delegate = (platform, request, mode) => {
      f.launches.push({ platform, request, mode });

      return reply(CLEAN);
    };

    await expectCall(f, 0, [
      "review",
      "run",
      f.plan,
      "--kind",
      "plan",
      "--level",
      "medium",
      "--host",
      "opencode",
      "--pins",
      "(agy)",
    ]);

    assert.deepEqual(
      narrow(
        f.read(3, "round.json"),
        withFields({ roster: listOf(withFields({ platform: text })) })
      ).roster.map((r) => r.platform),
      ["agy"]
    );
    assert.deepEqual(
      f.launches.map((l) => l.platform),
      ["agy"]
    );
  } finally {
    f.cleanup();
  }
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
          model: optional(text),
          effort: optional(text),
        })
      ),
    })
  ).roster.map(({ slot, reserve, model, effort }) => ({
    slot,
    reserve,
    model,
    effort,
  }));

const reasoningOf = (platforms: Record<string, JsonValue[]>) => ({
  reasoning: Object.fromEntries(
    Object.entries(platforms).map(([platform, targets]) => [
      platform,
      { targets },
    ])
  ),
});

test("review run grants a pinned platform its model and effort in the roster, launch and attribution", async () => {
  const f = await fixture();

  try {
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
        model: "granted-model",
        effort: "high",
      },
    ]);
    assert.equal(f.launches[0]?.request.model, "granted-model");
    assert.equal(f.launches[0]?.request.effort, "high");
    assert.match(fs.readFileSync(f.plan, "utf-8"), /granted-model\/high/u);
  } finally {
    f.cleanup();
  }
});

// Each row is one grant shape; the roster must carry it to every target and reserve the flags reach.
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
        configure(
          f,
          reasoningOf({
            claude: [{ medium: { model: "fake" } }],
            agy: [{ medium: { model: "fake" } }],
          })
        );
        singlePlanTarget(f);
      },
      flags: ["--effort", "high"],
      roster: [
        { slot: "claude[0]", reserve: false, model: "fake", effort: "high" },
        { slot: "agy[0]", reserve: true, model: "fake", effort: "high" },
      ],
    },
    {
      name: "model without pins grants the only reasoning platform",
      setup: (f) => {
        configure(f, reasoningOf({ claude: [{ medium: { model: "fake" } }] }));
      },
      flags: ["--model", "granted-model"],
      roster: [
        {
          slot: "claude[0]",
          reserve: false,
          model: "granted-model",
          effort: undefined,
        },
      ],
    },
    {
      name: "effort keeps both targets of a two-target platform",
      setup: (f) => {
        configure(
          f,
          reasoningOf({
            claude: [{ medium: { model: "a" } }, { medium: { model: "b" } }],
          })
        );
      },
      flags: ["--effort", "high"],
      roster: [
        { slot: "claude[0]", reserve: false, model: "a", effort: "high" },
        { slot: "claude[1]", reserve: false, model: "b", effort: "high" },
      ],
    },
  ];

  for (const row of rows) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const f = await fixture();

    try {
      row.setup(f);

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const result = await runPlan(f, "medium", row.flags);
      assert.equal(result.exit, 0, `${row.name}: ${JSON.stringify(result)}`);
      assert.deepEqual(rosterOf(f), row.roster, row.name);
    } finally {
      f.cleanup();
    }
  }
});

test("review run --model needs one pinned platform, as delegate run does", async () => {
  const f = await fixture();

  try {
    const result = await runPlan(f, "medium", ["--model", "granted-model"]);
    assert.equal(result.exit, 1);
    assert.equal(result.output.reason, "invalid-input");
    assert.match(result.output.summary, /--model/u);
  } finally {
    f.cleanup();
  }
});

test("review run grants confirmation-only source slots and reserves", async () => {
  {
    const f = await fixture();

    try {
      configureAssignable(f);
      await rejectedMustRound(f, f.plan, "plan");
      answerConfirmation(f);

      const result = await runPlan(f, "medium", ["--effort", "high"]);
      assert.equal(result.exit, 0, JSON.stringify(result));
      assert.deepEqual(rosterOf(f, 2), [
        { slot: "agy[0]", reserve: false, model: "fake", effort: "high" },
        { slot: "copilot[0]", reserve: true, model: "fake", effort: "high" },
      ]);
    } finally {
      f.cleanup();
    }
  }

  {
    const f = await fixture();

    try {
      configureAssignable(f);
      await rejectedMustRound(f, f.plan, "plan");
      answerConfirmation(f);

      const result = await runPlan(f, "medium", [
        "--pins",
        "(agy)",
        "--model",
        "granted-model",
      ]);

      assert.equal(result.exit, 0, JSON.stringify(result));
      assert.deepEqual(rosterOf(f, 2), [
        {
          slot: "agy[0]",
          reserve: false,
          model: "granted-model",
          effort: undefined,
        },
      ]);
    } finally {
      f.cleanup();
    }
  }
});

test("review run keeps the model of a confirmation-only slot on another platform and warns naming it", async () => {
  const f = await fixture();

  try {
    configureAssignable(f);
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
      { slot: "agy[0]", reserve: false, model: "fake", effort: "high" },
    ]);
    assert.match(defined(runValue(result).warning), /--model.*agy\[0\]/u);
  } finally {
    f.cleanup();
  }
});

test("review run grants a pending-rejection request slot added to a moved-target round", async () => {
  {
    const f = await fixture();

    try {
      configureAssignable(f);
      await rejectedMustRound(f, f.plan, "plan");
      fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
      answerConfirmation(f);

      const result = await runPlan(f, "medium", ["--effort", "high"]);
      assert.equal(result.exit, 0, JSON.stringify(result));
      assert.deepEqual(
        rosterOf(f, 2).map(({ slot, effort }) => ({ slot, effort })),
        [
          { slot: "claude[0]", effort: "high" },
          { slot: "agy[0]", effort: "high" },
          { slot: "copilot[0]", effort: "high" },
        ]
      );
    } finally {
      f.cleanup();
    }
  }

  {
    const f = await fixture();

    try {
      configureAssignable(f);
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
        rosterOf(f, 2).map(({ slot, model }) => ({ slot, model })),
        [
          { slot: "claude[0]", model: "granted-model" },
          { slot: "agy[0]", model: "fake" },
        ]
      );
      assert.match(defined(runValue(result).warning), /--model.*agy\[0\]/u);
    } finally {
      f.cleanup();
    }
  }
});

test("review run grants a request slot on the pinned platform that no target covers", async () => {
  const f = await fixture();

  try {
    singlePlanTarget(f);
    seedCompletedRound(f, 1, [
      { ...seededFinding("R1-F001", "MUST"), sources: ["agy[1]"] },
    ]);
    rewriteRound(f, 1, (metadata) => {
      metadata["roster"] = [
        {
          slot: "agy[1]",
          platform: "agy",
          model: "fake",
          index: 1,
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
      rosterOf(f, 2).map(({ slot, model }) => ({ slot, model })),
      [
        { slot: "agy[0]", model: "granted-model" },
        { slot: "agy[1]", model: "granted-model" },
      ]
    );
  } finally {
    f.cleanup();
  }
});

test("review run continuing a saved round keeps its roster and warns naming the ignored flags", async () => {
  const f = await fixture();

  try {
    f.deps.delegate = async (platform, request, mode) => {
      await Promise.resolve();
      f.launches.push({ platform, request, mode });

      return {
        outcome: {
          status: "ok",
          text: blockedReport("fixture"),
          sessionId: null,
        },
        invocations: [],
      };
    };

    const first = await runPlan(f, "medium");
    assert.equal(first.exit, 2);
    planDelegate(f, CLEAN);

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
      { slot: "claude[0]", reserve: false, model: "fake", effort: undefined },
      { slot: "agy[0]", reserve: false, model: "fake", effort: undefined },
    ]);
    assert.match(
      defined(runValue(second).warning),
      /--model.*--effort|--effort.*--model/u
    );
  } finally {
    f.cleanup();
  }
});

test("a later round without the flags keeps the granted values of a reused slot", async () => {
  const f = await fixture();

  try {
    singlePlanTarget(f);
    planDelegate(f, report("§ Work", "Minor note", "SHOULD"));

    const first = await runPlan(f, "medium", ["--effort", "high"]);
    assert.equal(first.exit, 0, JSON.stringify(first));

    fs.appendFileSync(f.plan, "\n## Update\nRevised.\n");
    planDelegate(f, CLEAN);

    const second = await runPlan(f, "medium");
    assert.equal(second.exit, 0, JSON.stringify(second));
    assert.deepEqual(
      rosterOf(f, 2).filter(({ reserve }) => !reserve),
      [{ slot: "claude[0]", reserve: false, model: "fake", effort: "high" }]
    );
  } finally {
    f.cleanup();
  }
});
