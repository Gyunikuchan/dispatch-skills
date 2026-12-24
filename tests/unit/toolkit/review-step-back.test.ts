import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { SUMMARY_MAX_BYTES } from "../../../skills/dispatch/scripts/toolkit/output.ts";
import { hotUnitsNotice } from "../../../skills/dispatch/scripts/toolkit/review-notices.ts";
import {
  defined,
  jsonObject,
  listOf,
  narrow,
  numeric,
  optional,
  parseJson,
  readJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import {
  CLEAN,
  designSource,
  fixture,
  planSource,
  report,
  taskPlan,
} from "../../helpers/review-fixture.ts";
import {
  findingsCheck,
  readRound,
  readFindings,
  targetSlots,
  promptsOf,
  outcomeRuling,
  correct,
  replyOf,
  oneReviewerDelegate,
  script,
} from "./helpers/review-rounds.ts";
import type { RoundFixture, CORRECTIONS } from "./helpers/review-rounds.ts";

// SECTION: Finding origin

const withOrigin = () => {
  // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
  const body = JSON.parse(
    report("§ Work", "Concurrent writes overwrite captured results", "SHOULD")
  );

  // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
  body.findings[0].origin = "fix-induced";

  return JSON.stringify(body);
};

test("origin: the round-2 prompt asks for it and findings.json and the summary carry the reply value", async () => {
  const f = await fixture();

  try {
    script(f, withOrigin);
    const first = await f.call();
    assert.equal(first.exit, 0, JSON.stringify(first.output));
    assert.equal(readFindings(f, 1).findings[0]?.origin, "original");
    assert.equal(readFindings(f, 1).cause, undefined);
    assert.doesNotMatch(first.output.summary, /fix-induced/u);
    assert.ok(promptsOf(f).every((prompt) => !prompt.includes("add `origin`")));
    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F001",
      ruling: "accepted",
      fix: "proposed",
      rationale: "Fixed",
    });
    fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
    const before = f.launches.length;
    const second = await f.call();
    assert.equal(second.exit, 0, JSON.stringify(second.output));
    assert.equal(readFindings(f, 2).findings[0]?.origin, "fix-induced");
    assert.deepEqual(readFindings(f, 2).cause, {
      primary: "fix-induced",
      counts: {
        fixInduced: 1,
        recurring: 0,
        unknownOrigin: 0,
        new: 0,
        failed: 0,
      },
    });
    assert.match(second.output.summary, /, 1 fix-induced/u);
    assert.ok(
      promptsOf(f)
        .slice(before)
        .every((prompt) => prompt.includes("add `origin`"))
    );
  } finally {
    f.cleanup();
  }
});

test("cause: a round-2 review interrupted after pending keeps the same cause in findings.json", async () => {
  const f = await fixture();

  try {
    script(f, withOrigin);
    const first = await f.call();
    assert.equal(first.exit, 0, JSON.stringify(first.output));
    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F001",
      ruling: "accepted",
      fix: "proposed",
      rationale: "Fixed",
    });
    fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");

    const expected = {
      primary: "fix-induced",
      counts: {
        fixInduced: 1,
        recurring: 0,
        unknownOrigin: 0,
        new: 0,
        failed: 0,
      },
    };

    let pendingCause: unknown;

    f.deps.hook = (point) => {
      if (point === "review:after-pending") {
        pendingCause = readJson(
          path.join(f.directory, "round-2", "pending.json"),
          findingsCheck
        ).cause;
        throw new Error("interrupt");
      }
    };

    await f.call();
    delete f.deps.hook;
    assert.deepEqual(pendingCause, expected);
    const resumed = await f.call();
    assert.equal(resumed.exit, 0, JSON.stringify(resumed.output));
    assert.deepEqual(readFindings(f, 2).cause, expected);
  } finally {
    f.cleanup();
  }
});

test("review run stores finding units for every round", async () => {
  const f = await fixture();

  try {
    fs.writeFileSync(f.plan, taskPlan([["T1", "Task", "Original."]]));
    const clean = false;
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.delegate = () =>
      Promise.resolve({
        outcome: {
          status: "ok",
          text: clean ? CLEAN : report("§ T1 — Task", "A defect", "SHOULD"),
          sessionId: null,
        },
        invocations: [],
      });
    const callResult39 = await f.call();

    assert.equal(callResult39.exit, 0);
    const first = readFindings(f, 1);
    assert.equal(first.units[0]?.unit, "T1");
    assert.deepEqual(first.clusters, [
      { file: f.plan, findings: [first.findings[0]?.id] },
    ]);
    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F001",
      ruling: "accepted",
      fix: "proposed",
      rationale: "Fixed",
    });
    fs.writeFileSync(
      f.plan,
      taskPlan([["T1", "Task", "Original and expanded."]])
    );
    const callResult40 = await f.call();

    assert.equal(callResult40.exit, 0);
    const second = readFindings(f, 2);
    assert.deepEqual(
      [second.units[0]?.unit, second.units[0]?.hot, second.units[0]?.hotStreak],
      ["T1", true, 1]
    );
    assert.ok((second.units[0]?.delta ?? 0) > 0);
  } finally {
    f.cleanup();
  }

  const designFixture = await fixture();

  try {
    const design = designFixture.artifact(
      "strategy.design.md",
      designSource("### AD-4 — Boundary\nDesign.", "Strategy")
    );

    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    designFixture.deps.delegate = () =>
      Promise.resolve({
        outcome: {
          status: "ok",
          text: report("§ AD-4 — Boundary"),
          sessionId: null,
        },
        invocations: [],
      });
    const result = await designFixture.call("design", design);
    assert.equal(result.exit, 0, JSON.stringify(result));

    // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
    const designResult = JSON.parse(
      fs.readFileSync(
        path.join(
          designFixture.session,
          ".state/reviews/design-strategy.design/round-1/findings.json"
        ),
        "utf-8"
      )
    );

    // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
    assert.equal(designResult.units[0].unit, "AD-4");
  } finally {
    designFixture.cleanup();
  }

  const g = await fixture();

  try {
    let saved = 0;
    g.deps.hook = (point) => {
      if (point === "review:after-pending") {
        const file = path.join(g.directory, "round-1", "pending.json");
        // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
        const value = JSON.parse(fs.readFileSync(file, "utf-8"));
        // eslint-disable-next-line typescript/no-unsafe-assignment, typescript/no-unsafe-member-access -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions; test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
        saved = value.asOfSeq;
        throw new Error("interrupt");
      }
    };

    await g.call();
    delete g.deps.hook;
    const callResult41 = await g.call();

    assert.equal(callResult41.exit, 0);
    const result = readFindings(g, 1);
    assert.ok(Array.isArray(result.units));
    assert.equal(result.asOfSeq, saved);
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    g.deps.delegate = () =>
      Promise.resolve({
        outcome: { status: "ok", text: CLEAN, sessionId: null },
        invocations: [],
      });
    const callResult42 = await g.call();

    assert.equal(callResult42.exit, 0);
    assert.deepEqual(readFindings(g, 2).units, []);
  } finally {
    g.cleanup();
  }
});

// SECTION: Hot units in the summary

const acceptAll = async (f: RoundFixture, ids: readonly string[]) => {
  for (const id of ids) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    await f.add("ruling", {
      subject: `review:plan-work.plan:${id}`,
      ruling: "accepted",
      fix: "proposed",
      rationale: "Fixed",
    });
  }
};

const itemsOf = (f: RoundFixture, round: number) =>
  narrow(
    f.read(round, "findings.json"),
    withFields({
      findings: listOf(withFields({ id: text, severity: text, defect: text })),
    })
  ).findings.map(
    (finding) => `${finding.id} ${finding.severity}: ${finding.defect}`
  );

test("hot units are named with streak and byte delta within the bound", async () => {
  const f = await fixture();

  try {
    fs.writeFileSync(
      f.plan,
      taskPlan([
        ["T1", "Task", "Original."],
        ["T2", "Other", "Original."],
      ])
    );
    f.deps.delegate = oneReviewerDelegate(
      replyOf(
        ["§ T1 — Task", "Defect on T1", "SHOULD"],
        ["§ T2 — Other", "Defect on T2", "SHOULD"]
      )
    );
    const callResult43 = await f.call();

    assert.equal(callResult43.exit, 0);
    await acceptAll(f, ["R1-F001", "R1-F002"]);
    fs.writeFileSync(
      f.plan,
      taskPlan([
        ["T1", "Task", "Original and expanded."],
        ["T2", "Other", "Original and expanded too."],
      ])
    );
    const second = await f.call();
    assert.equal(second.exit, 0);

    const { units } = narrow(
      f.read(2, "findings.json"),
      withFields({
        units: listOf(withFields({ unit: text, delta: optional(numeric) })),
      })
    );

    const t1 = defined(units.find((entry) => entry.unit === "T1"));
    const t2 = defined(units.find((entry) => entry.unit === "T2"));

    assert.ok(
      defined(t1.delta) > 0 && defined(t2.delta) > 0,
      JSON.stringify(units)
    );
    assert.ok(
      second.output.summary.includes(
        `; 2 hot units: T1 ×1 +${t1.delta} B, T2 ×1 +${t2.delta} B; first 2: ${itemsOf(f, 2).join("; ")}`
      ),
      second.output.summary
    );
  } finally {
    f.cleanup();
  }

  // a spec unit names its streak alone
  {
    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    const f = await fixture();

    try {
      f.deps.delegate = oneReviewerDelegate(
        replyOf(["§ REQ-1", "Spec gap", "SHOULD"])
      );
      const callResult44 = await f.call();

      assert.equal(callResult44.exit, 0);
      await acceptAll(f, ["R1-F001"]);
      fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
      const second = await f.call();
      assert.equal(second.exit, 0);
      assert.ok(
        second.output.summary.includes(
          `; 1 hot unit: spec:REQ-1 ×1; first 1: ${itemsOf(f, 2).join("; ")}`
        ),
        second.output.summary
      );
      assert.equal(
        defined(
          narrow(
            f.read(2, "findings.json"),
            withFields({
              units: listOf(
                withFields({ unit: text, delta: optional(numeric) })
              ),
            })
          ).units.find((entry) => entry.unit === "spec:REQ-1")
        ).delta,
        undefined
      );
    } finally {
      f.cleanup();
    }
  }

  // six long-named units are all named and items drop first
  {
    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    const f = await fixture();

    try {
      const titles = Array.from(
        { length: 6 },
        (_, i) =>
          `Unit ${i + 1} of six with a long descriptive heading that the summary clips`
      );

      fs.writeFileSync(
        f.plan,
        planSource(titles.map((title) => `### ${title}\nOriginal.\n`).join(""))
      );
      f.deps.delegate = oneReviewerDelegate(
        replyOf(
          ...titles.map(
            (title) =>
              [
                `§ ${title}`,
                `Long defect ${"word ".repeat(30)}`,
                "SHOULD",
              ] as const
          )
        )
      );
      const callResult45 = await f.call();

      assert.equal(callResult45.exit, 0);
      await acceptAll(
        f,
        Array.from({ length: 6 }, (_, i) => `R1-F00${i + 1}`)
      );
      fs.writeFileSync(
        f.plan,
        planSource(
          titles
            .map((title) => `### ${title}\nOriginal and expanded.\n`)
            .join("")
        )
      );
      const second = await f.call();
      assert.equal(second.exit, 0);
      const { summary } = second.output;
      assert.ok(summary.includes("; 6 hot units: "), summary);

      for (let i = 1; i <= 6; i += 1) {
        assert.ok(summary.includes(`§ Unit ${i} of six with a long`), summary);
      }

      assert.ok(Buffer.byteLength(summary) <= SUMMARY_MAX_BYTES, summary);
      assert.ok(summary.includes(" more in result"), summary);
    } finally {
      f.cleanup();
    }
  }
});

test("hot-unit summary truncation, pointers and absence stay within the bound", async () => {
  const f = await fixture();

  try {
    const titles = Array.from(
      { length: 60 },
      (_, i) => `Unit ${i + 1} of many with a long descriptive heading`
    );

    fs.writeFileSync(
      f.plan,
      planSource(titles.map((title) => `### ${title}\nOriginal.\n`).join(""))
    );
    f.deps.delegate = oneReviewerDelegate(
      replyOf(
        ...titles.map((title) => [`§ ${title}`, "A defect", "SHOULD"] as const)
      )
    );
    const callResult46 = await f.call();

    assert.equal(callResult46.exit, 0);
    await acceptAll(
      f,
      Array.from(
        { length: 60 },
        (_, i) => `R1-F${String(i + 1).padStart(3, "0")}`
      )
    );
    fs.writeFileSync(
      f.plan,
      planSource(
        titles.map((title) => `### ${title}\nOriginal and expanded.\n`).join("")
      )
    );
    const second = await f.call();
    assert.equal(second.exit, 0);
    const { summary } = second.output;

    const match =
      /; 60 hot units: (?<g5>.+), \+(?<g6>\d+) more in findings\.json units/u.exec(
        summary
      );

    assert.ok(match, summary);
    const named = defined(match[1]).split(", ");
    assert.ok(
      named.length >= 1 && named.length + Number(match[2]) === 60,
      summary
    );
    assert.ok(Buffer.byteLength(summary) <= SUMMARY_MAX_BYTES, summary);
  } finally {
    f.cleanup();
  }

  // a near-bound base head keeps the count and pointer before the repository suffix
  {
    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    const f = await fixture();

    try {
      fs.writeFileSync(f.plan, taskPlan([["T1", "Task", "Original."]]));
      f.deps.delegate = oneReviewerDelegate(
        replyOf(["§ T1 — Task", "A defect", "SHOULD"])
      );
      const callResult47 = await f.call();

      assert.equal(callResult47.exit, 0);
      await acceptAll(f, ["R1-F001"]);
      fs.writeFileSync(
        f.plan,
        taskPlan([["T1", "Task", "Original and expanded."]])
      );

      const paths = Array.from(
        { length: 26 },
        (_, i) => `src/generated/${i}/${"x".repeat(80)}.ts`
      );

      f.deps.hook = (point) => {
        if (point === "review:after-pending") {
          const file = path.join(f.directory, "round-2", "pending.json");
          // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
          const value = JSON.parse(fs.readFileSync(file, "utf-8"));
          // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
          value.repositoryChanges = [{ cwd: ".", paths }];
          fs.writeFileSync(file, JSON.stringify(value));
          throw new Error("interrupt");
        }
      };

      await f.call();
      delete f.deps.hook;
      const second = await f.call();
      assert.equal(second.exit, 0);
      const { summary } = second.output;

      const pointer = summary.indexOf(
        "; 1 hot unit: +1 more in findings.json units"
      );

      assert.ok(
        pointer !== -1 && pointer < summary.indexOf(", repository changes: "),
        summary
      );
    } finally {
      f.cleanup();
    }
  }

  // a round with no hot unit adds no hot-unit text
  {
    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    const f = await fixture();

    try {
      fs.writeFileSync(
        f.plan,
        taskPlan([
          ["T1", "Task", "Original."],
          ["T2", "Other", "Original."],
        ])
      );
      f.deps.delegate = oneReviewerDelegate(
        replyOf(["§ T1 — Task", "A defect", "SHOULD"])
      );
      const callResult48 = await f.call();

      assert.equal(callResult48.exit, 0);
      await acceptAll(f, ["R1-F001"]);
      f.deps.delegate = oneReviewerDelegate(
        replyOf(["§ T2 — Other", "Other defect", "SHOULD"])
      );
      const second = await f.call();
      assert.equal(second.exit, 0);
      assert.doesNotMatch(second.output.summary, /hot unit/u);
      assert.ok(
        second.output.summary.endsWith(
          "; first 1: R2-F001 SHOULD: Other defect"
        ),
        second.output.summary
      );
    } finally {
      f.cleanup();
    }
  }
});

// SECTION: Step-back

const planOf = (body: string) => taskPlan([["T1", "Task", body]]);

const DEFECTS = [
  "Retries never stop",
  "Writes get lost",
  "Locks leak",
] as const;

/** Runs rounds 1 to 3 over one unit that every round hits and every fix touches, so round 3 shows a streak of two; round 1 draws a SHOULD so round 2 leaves the MUST recurrence to round 3. */
const churned = async () => {
  const f = await fixture();
  fs.writeFileSync(f.plan, planOf("Original."));
  let summary = "";

  for (const [index, defect] of DEFECTS.entries()) {
    const round = index + 1;

    f.deps.delegate = oneReviewerDelegate(
      replyOf(["§ T1 — Task", defect, round === 1 ? "SHOULD" : "MUST"])
    );
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const result = await f.call();
    assert.equal(result.exit, 0, JSON.stringify(result.output));
    ({ summary } = result.output);

    if (round < DEFECTS.length) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await acceptAll(f, [`R${round}-F001`]);
      fs.writeFileSync(
        f.plan,
        planOf(`Revised ${round} ${"x".repeat(round)}.`)
      );
    }
  }

  return { f, summary };
};

const rulingsOf = (f: RoundFixture, round: number) =>
  narrow(
    f.read(round, "rulings.json"),
    listOf(withFields({ key: text, data: jsonObject }))
  );

test("step-back: a unit hot for two rounds saves the marker, names it in the summary and adds the outcome skeleton", async () => {
  const { f, summary } = await churned();

  try {
    assert.deepEqual(readFindings(f, 3).stepBack, { units: ["T1"] });
    assert.equal(readFindings(f, 2).stepBack, undefined);
    assert.equal(readFindings(f, 1).stepBack, undefined);
    assert.match(summary, /; step-back due: T1(?:;|$)/u);

    assert.deepEqual(
      rulingsOf(f, 3).map((entry) => entry.key),
      ["ruling:plan-work.plan:3:R3-F001", "step-back:plan-work.plan:3"]
    );
    assert.deepEqual(rulingsOf(f, 3)[1]?.data, {
      subject: "step-back:plan-work.plan:3",
      ruling: "",
      rationale: "",
    });
    assert.equal(rulingsOf(f, 2).length, 1);
  } finally {
    f.cleanup();
  }
});

const gaps = (names: readonly string[], severity: string, origin?: string) =>
  JSON.stringify({
    status: "FINDINGS",
    findings: parseJson(
      replyOf(...names.map((name) => ["§ Work", name, severity] as const)),
      withFields({ findings: listOf(jsonObject) })
    ).findings.map((finding, index) => ({
      ...finding,
      proposedFix: `Close gap ${names[index]}`,
      origin,
    })),
  });

test("step-back: a round of mostly fix-induced findings is marked from round 2 by share alone", async () => {
  const f = await fixture();

  try {
    // Round 1 draws SHOULD gaps so the MUST-recurrence rule leaves round 2 to the fix-induced share alone.
    f.deps.delegate = oneReviewerDelegate(
      gaps(["Retries never stop", "Writes get lost"], "SHOULD")
    );
    const first = await f.call();
    assert.equal(first.exit, 0);
    await acceptAll(f, ["R1-F001", "R1-F002"]);
    fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
    f.deps.delegate = oneReviewerDelegate(
      gaps(["Locks leak", "Handles stay open"], "MUST", "fix-induced")
    );

    const second = await f.call();
    assert.equal(second.exit, 0, JSON.stringify(second.output));
    assert.deepEqual(readFindings(f, 2).stepBack, {
      units: [],
      fixInduced: [2, 2],
    });
    assert.match(second.output.summary, /; step-back due: fix-induced 2 of 2/u);
    assert.deepEqual(
      rulingsOf(f, 2).map((entry) => entry.key),
      [
        "ruling:plan-work.plan:2:R2-F001",
        "ruling:plan-work.plan:2:R2-F002",
        "step-back:plan-work.plan:2",
      ]
    );
  } finally {
    f.cleanup();
  }
});

test("step-back: a marked round refuses its accepted rulings until an outcome is recorded", async () => {
  const { f } = await churned();

  try {
    await assert.rejects(acceptAll(f, ["R3-F001"]), {
      reason: "invalid-record",
      message: /step-back:plan-work\.plan:3/u,
    });
  } finally {
    f.cleanup();
  }
});

/** Round 1 draws `first` on a unit, the fix is accepted (with `correction` when given), and round 2 draws a MUST on the same unit. */
const recurredMust = async (
  first: "MUST" | "SHOULD",
  correction?: keyof typeof CORRECTIONS
) => {
  const f = await fixture();
  fs.writeFileSync(f.plan, planOf("Original."));
  f.deps.delegate = oneReviewerDelegate(
    replyOf(["§ T1 — Task", DEFECTS[0], first])
  );
  const opening = await f.call();
  assert.equal(opening.exit, 0);

  await (correction
    ? correct(f, "R1-F001", correction)
    : acceptAll(f, ["R1-F001"]));

  fs.writeFileSync(f.plan, planOf("Revised."));
  f.deps.delegate = oneReviewerDelegate(
    replyOf(["§ T1 — Task", DEFECTS[1], "MUST"])
  );

  const second = await f.call();
  assert.equal(second.exit, 0, JSON.stringify(second.output));

  return { f, summary: second.output.summary };
};

test("step-back: a MUST that recurs after an accepted MUST marks round 2 and gates its accepted rulings", async () => {
  // A MUST corrected down to SHOULD still gates, so only the gating-severity read marks it.
  for (const [first, correction] of [
    ["MUST", undefined],
    ["SHOULD", "must"],
    ["MUST", "should"],
  ] as const) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const { f, summary } = await recurredMust(first, correction);

    try {
      assert.deepEqual(
        readFindings(f, 2).stepBack,
        { units: ["T1"] },
        `${first} ${correction}`
      );
      assert.match(summary, /; step-back due: T1(?:;|$)/u);
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await assert.rejects(acceptAll(f, ["R2-F001"]), {
        reason: "invalid-record",
        message: /step-back:plan-work\.plan:2/u,
      });
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await f.add("ruling", outcomeRuling("patch", 2));
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await acceptAll(f, ["R2-F001"]);
    } finally {
      f.cleanup();
    }
  }
});

test("step-back: no outcome value changes the next round's admission or roster", async () => {
  for (const ruling of ["patch", "rewrite", "re-author", "user"]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const { f } = await churned();

    try {
      const roster = targetSlots(readRound(f, 3));
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await f.add("ruling", outcomeRuling(ruling));
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await acceptAll(f, ["R3-F001"]);
      fs.writeFileSync(f.plan, planOf(`Rewritten ${ruling}.`));
      f.deps.delegate = oneReviewerDelegate(
        replyOf(["§ T1 — Task", `Fresh gap ${ruling}`, "SHOULD"])
      );
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const fourth = await f.call();

      assert.equal(
        fourth.exit,
        0,
        `${ruling} ${JSON.stringify(fourth.output)}`
      );
      assert.deepEqual(targetSlots(readRound(f, 4)), roster, ruling);
      assert.match(readRound(f, 4).scope, /^Re-review round 4 \(full\)/u);
    } finally {
      f.cleanup();
    }
  }
});

const hotUnit = (unit: string, hotStreak: number) => ({
  unit,
  hot: true,
  hotStreak,
});

test("hotUnitsNotice formats units, step-back clause and bounds", () => {
  const withCold = [
    { ...hotUnit("T1", 1), delta: 12 },
    { unit: "T2", hot: false, hotStreak: 0 },
  ];

  assert.equal(
    hotUnitsNotice(withCold, 100),
    "; 1 hot unit: T1 ×1 +12 B",
    "no marker"
  );
  assert.equal(
    hotUnitsNotice(withCold, 100, undefined),
    "; 1 hot unit: T1 ×1 +12 B",
    "undefined marker"
  );
  assert.equal(hotUnitsNotice([], 100), "", "no hot unit");

  assert.equal(
    hotUnitsNotice([hotUnit("T1", 2), hotUnit("T2", 1)], 100, {
      units: ["T1"],
      fixInduced: [5, 8],
    }),
    "; 2 hot units: T1 ×2, T2 ×1; step-back due: T1; fix-induced 5 of 8"
  );
  assert.equal(
    hotUnitsNotice([], 100, { units: [], fixInduced: [2, 3] }),
    "; step-back due: fix-induced 2 of 3"
  );

  const units = Array.from(
    { length: 100 },
    (_, i) => `Unit number ${i} of many`
  );

  const notice = hotUnitsNotice(
    units.map((unit) => hotUnit(unit, 2)),
    200,
    { units, fixInduced: [9, 10] }
  );

  assert.ok(Buffer.byteLength(notice) <= SUMMARY_MAX_BYTES - 200, notice);
  assert.match(
    notice,
    /; step-back due: \+100 more in findings\.json stepBack; fix-induced 9 of 10$/u
  );
  assert.match(notice, /^; 100 hot units: Unit number 0 of many ×2, /u);

  assert.match(
    hotUnitsNotice([hotUnit("T1", 2)], SUMMARY_MAX_BYTES - 70, {
      units: ["T1"],
      fixInduced: [9, 10],
    }),
    /; step-back due: \+1 more in findings\.json stepBack; fix-induced 9 of 10$/u
  );
});
