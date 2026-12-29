import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { artifactHash } from "../../../skills/dispatch/scripts/toolkit/artifacts.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { SUMMARY_MAX_BYTES } from "../../../skills/dispatch/scripts/toolkit/output.ts";
import { rowsOf } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { appendOne } from "../../helpers/append-one.ts";
import {
  defined,
  dictionaryOf,
  jsonObject,
  listOf,
  narrow,
  parseJson,
  numeric,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { recordLevel } from "../../helpers/ledger-setup.ts";
import { scriptDelegate, failReply } from "../../helpers/reporting-delegate.ts";
import {
  CLEAN,
  fixture,
  report,
  patchConfig,
} from "../../helpers/review-fixture.ts";
import type { ReviewFixture } from "../../helpers/review-fixture.ts";
import { callTool, expectCall } from "../../helpers/session-call.ts";
import type { ToolReply } from "../../helpers/session-call.ts";
import { rejectionStates, roundBudget } from "./helpers/review-rounds.ts";
import {
  PLAN_REVIEW,
  answerConfirmation,
  ceilingId,
  openCeiling,
  resolveCeiling,
  singlePlanTarget,
  seedRound,
  seededFinding,
  seedCompletedRound,
  seedAcceptedCeiling,
  seedAcceptedRound,
  seedGrantedRerun,
  rewriteRound,
  worktreeRun,
  runPlan,
} from "./helpers/review-seeds.ts";

const ceilingRows = (f: ReviewFixture, review = PLAN_REVIEW) =>
  rowsOf(foldLedger(f.session), "escalation").filter((row) =>
    row.data.id.startsWith(`ceiling:${review}:`)
  );

const openCeilingRows = (f: ReviewFixture, review = PLAN_REVIEW) => {
  const latest = new Map<string, string>();

  for (const row of ceilingRows(f, review)) {
    latest.set(row.data.id, row.data.state);
  }

  return [...latest].filter(([, state]) => state === "open");
};

const ceilingSkeleton = (review: string, ceiling: number, options: string) => ({
  kind: "escalation",
  by: "user",
  quote: "",
  key: `${ceilingId(review, ceiling)}:resolved`,
  data: {
    id: ceilingId(review, ceiling),
    state: "resolved",
    summary: `<${options}>: <evidence>`,
  },
});

const assertSkeleton = (
  { output }: ToolReply,
  reason: string,
  skeleton: ReturnType<typeof ceilingSkeleton>
) => {
  // The summary of a refusal ends with the skeleton record.
  const { message, record } = defined(
    /^(?<message>.*); skeleton (?<record>\{.*\})$/su.exec(output.summary)
      ?.groups,
    "skeleton tail"
  );

  const { key, ...fields } = parseJson(defined(record), jsonObject);
  const { key: stem, ...expected } = skeleton;

  assert.equal(output.reason, reason);
  assert.deepEqual(fields, expected);
  // The key ends with the budget's ledger sequence.
  assert.match(narrow(key, text), new RegExp(`^${stem}-\\d+$`, "u"));

  return defined(message);
};

const assertCeilingRefusal = (
  result: ToolReply,
  review: string,
  ceiling: number,
  options: string
) => {
  const message = assertSkeleton(
    result,
    "review-ceiling",
    ceilingSkeleton(review, ceiling, options)
  );

  assert.ok(
    message.includes(
      `Review reached ceiling ${ceiling} (escalation ${ceilingId(review, ceiling)})`
    ),
    message
  );
};

const assertOpenCeiling = (
  result: ToolReply,
  review: string,
  ceiling: number,
  options: string
) => {
  assertSkeleton(
    result,
    "escalation-open",
    ceilingSkeleton(review, ceiling, options)
  );
};

const PLAN_CEILING_OPTIONS =
  "re-author|upgrade-review|extend|relax-split|close|defer";

const CODE_CEILING_OPTIONS = "re-author|upgrade-review|extend|relax-split";

const optionalMarkOf = (f: ReviewFixture, round: number) =>
  narrow(f.read(round, "round.json"), withFields({ optional: text })).optional;

const planAccepted = async (f: ReviewFixture, step: number, change = true) => {
  scriptDelegate(f, () => report("§ Work", `Defect ${step}`, "MUST"));
  const result = await f.call();
  assert.equal(result.exit, 0, JSON.stringify(result));

  if (step >= 2) {
    // A later round repeats an accepted MUST at the same locus and may need a step-back outcome; one recorded for an unmarked round is harmless.
    await f.add("ruling", {
      subject: `step-back:${PLAN_REVIEW}:${step}`,
      ruling: "patch",
      rationale: "The cause is local to one section",
    });
  }

  await f.add("ruling", {
    subject: `review:${PLAN_REVIEW}:R${step}-F001`,
    ruling: "accepted",
    fix: "proposed",
    rationale: "Resolution",
  });

  if (change) {
    fs.appendFileSync(f.plan, `\n## Fix ${step}\nChanged.\n`);
  }

  return result;
};

const callDefaultLevel = async (f: ReviewFixture) => {
  const { exit, output } = await callTool(f, [
    "review",
    "run",
    f.plan,
    "--kind",
    "plan",
    "--host",
    "opencode",
  ]);

  return { exit, output };
};

const deferCeiling = async (f: ReviewFixture, ceiling = 4) => {
  await openCeiling(f, PLAN_REVIEW, ceiling);
  await resolveCeiling(
    f,
    PLAN_REVIEW,
    ceiling,
    "defer: rule the remaining MUST findings deferred"
  );
};

const assertConfirmationOnlyRound = (f: ReviewFixture, round: number) => {
  const metadata = narrow(
    f.read(round, "round.json"),
    withFields({
      scope: text,
      requests: listOf(jsonObject),
      mode: text,
    })
  );

  assert.ok(
    metadata.scope.startsWith(`Re-review round ${round} (confirmation-only)`),
    metadata.scope
  );
  assert.equal(metadata.mode, "confirmation", metadata.scope);
  assert.equal(metadata.requests.length, 1, metadata.scope);
  assert.deepEqual(
    rejectionStates(f, PLAN_REVIEW),
    ["confirmed"],
    metadata.scope
  );
};

const codeAccepted = async (
  f: ReviewFixture,
  step: number,
  review?: string
) => {
  scriptDelegate(f, () => report("src.ts:L1", `Defect ${step}`, "MUST"));

  const result = await f.call("code", "worktree");
  assert.equal(result.exit, 0, JSON.stringify(result));

  const id =
    review ?? narrow(result.value, withFields({ review: text })).review;

  // Round 2 and later repeat an accepted MUST at `src.ts:L1`, so they need a step-back ruling before their accepted rulings.
  if (step >= 2) {
    await f.add("ruling", {
      subject: `step-back:${id}:${step}`,
      ruling: "patch",
      rationale: "Narrow fix",
    });
  }

  await f.add("ruling", {
    subject: `review:${id}:R${step}-F001`,
    ruling: "accepted",
    fix: "proposed",
    rationale: "Resolution",
  });

  return result;
};

const viaLow = async (f: ReviewFixture) =>
  await callTool(f, [
    "review",
    "run",
    f.plan,
    "--kind",
    "plan",
    "--level",
    "low",
    "--host",
    "opencode",
  ]);

// A worktree code review with round cap 1 at level low, so its ceiling is 3.
const lowCodeCap = (f: ReviewFixture) => {
  worktreeRun(f);
  patchConfig(f, "code-review", { targets: { low: 1 }, rounds: { low: 1 } });
};

type CeilingSeed =
  // eslint-disable-next-line typescript/no-invalid-void-type -- ceiling seeds legitimately resolve with no value; void keeps that contract exact
  void | { launches: number; seq: number } | { review: string };

const admissionCases: {
  name: string;
  seed: (f: ReviewFixture) => Promise<CeilingSeed>;
  invoke?: "low";
  run?: (f: ReviewFixture, ctx: CeilingSeed) => Promise<ToolReply>;
  exit: number;
  reason?: string;
  check?: (
    f: ReviewFixture,
    result: ToolReply,
    ctx: CeilingSeed
  ) => void | Promise<void>;
}[] = [
  {
    name: "accepted MUST past the ceiling opens an escalation",
    seed: async (f) => {
      await seedAcceptedCeiling(f);
    },
    exit: 4,
    reason: "review-ceiling",
    check: (f, result) => {
      assertCeilingRefusal(result, PLAN_REVIEW, 4, PLAN_CEILING_OPTIONS);
      assert.equal(f.launches.length, 0);
      assert.equal(fs.existsSync(path.join(f.directory, "round-5")), false);
      const escalation = defined(foldLedger(f.session).records.at(-1));
      assert.equal(escalation.kind, "escalation");
      assert.equal(escalation.key, ceilingId(PLAN_REVIEW, 4));
      assert.equal(escalation.data.id, ceilingId(PLAN_REVIEW, 4));
      assert.equal(escalation.data.state, "open");
    },
  },
  {
    name: "rejected MUST past the ceiling opens an escalation",
    seed: async (f) => {
      await seedAcceptedCeiling(f);
      await f.add("ruling", {
        subject: `review:${PLAN_REVIEW}:R4-F001`,
        ruling: "rejected",
        rationale: "Still broken",
      });
    },
    exit: 4,
    reason: "review-ceiling",
    check: (f) => {
      assert.equal(f.launches.length, 0);
      assert.equal(fs.existsSync(path.join(f.directory, "round-5")), false);

      const last = defined(foldLedger(f.session).records.at(-1));

      assert.equal(last.kind, "escalation");
      assert.equal(last.data.state, "open");
    },
  },
  {
    name: "a duplicate ruling leaves an optional round past the ceiling with no escalation",
    seed: async (f) => {
      await seedAcceptedCeiling(f);
      await f.add("ruling", {
        subject: `review:${PLAN_REVIEW}:R4-F001`,
        ruling: "duplicate",
        rationale: "Same original claim",
      });
      scriptDelegate(f, () => CLEAN);
    },
    exit: 0,
    check: (f, result) => {
      assert.equal(openCeilingRows(f).length, 0);
      assert.equal(optionalMarkOf(f, 5), "past-ceiling");
      assert.match(
        narrow(result.value, withFields({ warning: text })).warning,
        /round 5 is past the round cap 2 and no MUST finding requires it/u
      );
    },
  },
  {
    name: "open ceiling blocks review at any level",
    seed: async (f) => {
      await seedAcceptedCeiling(f);
      await openCeiling(f, PLAN_REVIEW, 4);

      return {
        launches: f.launches.length,
        seq: foldLedger(f.session).lastSeq,
      };
    },
    exit: 4,
    reason: "escalation-open",
    check: async (f, _result, ctx) => {
      const base = narrow(ctx, withFields({ launches: numeric, seq: numeric }));

      assert.equal(f.launches.length, base.launches);
      assert.equal(foldLedger(f.session).lastSeq, base.seq);

      const viaLevel = await expectCall(f, 4, [
        "review",
        "run",
        f.plan,
        "--kind",
        "plan",
        "--level",
        "low",
        "--host",
        "opencode",
      ]);

      assert.equal(viaLevel.output.reason, "escalation-open");
      assertOpenCeiling(viaLevel, PLAN_REVIEW, 4, PLAN_CEILING_OPTIONS);
    },
  },
  {
    name: "zero round level opens the saved ceiling",
    seed: seedAcceptedCeiling,
    invoke: "low",
    exit: 4,
    reason: "review-ceiling",
    check: (f) => {
      assert.deepEqual(openCeilingRows(f), [
        [ceilingId(PLAN_REVIEW, 4), "open"],
      ]);
    },
  },
  {
    name: "zero round level starts no optional round",
    seed: async (f) => {
      seedCompletedRound(f, 2, [seededFinding("R2-F001", "SHOULD")]);
    },
    invoke: "low",
    exit: 4,
    reason: "level-unapproved",
    check: (f) => {
      assert.ok(!fs.existsSync(path.join(f.directory, "round-3")));
    },
  },
  {
    name: "zero round level runs a pending rejection confirmation",
    seed: async (f) => {
      seedCompletedRound(f, 2, [seededFinding("R2-F001", "MUST")]);
      await f.add("ruling", {
        subject: `review:${PLAN_REVIEW}:R2-F001`,
        ruling: "rejected",
        rationale: "Still broken",
      });
      answerConfirmation(f);
    },
    invoke: "low",
    exit: 0,
    check: (f) => {
      assertConfirmationOnlyRound(f, 3);
    },
  },
  {
    name: "zero round level reuses a staffed reviewer on a moved round",
    seed: async (f) => {
      seedCompletedRound(f, 1, []);
      seedRound(f, 2);
      fs.appendFileSync(f.plan, "\n## Moved\nChanged.\n");
      scriptDelegate(f, () => CLEAN);
    },
    invoke: "low",
    exit: 0,
    check: (f) => {
      assert.ok(fs.existsSync(path.join(f.directory, "round-2/findings.json")));
    },
  },
  {
    name: "an accepted MUST in an optional round past a deferred ceiling refuses under a new ceiling id",
    seed: async (f) => {
      await seedAcceptedCeiling(f);
      await deferCeiling(f);
    },
    run: async (f) => {
      await planAccepted(f, 5);
      assert.equal(optionalMarkOf(f, 5), "past-ceiling");

      return await f.call();
    },
    exit: 4,
    reason: "review-ceiling",
    check: (f, result) => {
      assertCeilingRefusal(result, PLAN_REVIEW, 5, PLAN_CEILING_OPTIONS);
    },
  },
  {
    name: "optional rounds within the ceiling move nothing",
    seed: async (f) => {
      seedCompletedRound(f, 2, []);
    },
    run: async (f) => {
      scriptDelegate(f, () => CLEAN);
      const third = await f.call();
      assert.equal(third.exit, 0, JSON.stringify(third));
      await planAccepted(f, 4);
      assert.equal(optionalMarkOf(f, 3), "in-ceiling");
      assert.equal(optionalMarkOf(f, 4), "in-ceiling");

      return await f.call();
    },
    exit: 4,
    reason: "review-ceiling",
    check: (f, result) => {
      assertCeilingRefusal(result, PLAN_REVIEW, 4, PLAN_CEILING_OPTIONS);
    },
  },
  {
    name: "code review ceiling names only the grant options",
    seed: async (f) => {
      lowCodeCap(f);
      const first = await codeAccepted(f, 1);
      const { review } = narrow(first.value, withFields({ review: text }));

      await codeAccepted(f, 2, review);
      await codeAccepted(f, 3, review);

      return { review };
    },
    run: async (f) => {
      const blocked = await f.call("code", "worktree");

      return blocked;
    },
    exit: 4,
    reason: "review-ceiling",
    check: (f, result, ctx) => {
      const { review } = narrow(ctx, withFields({ review: text }));

      assertCeilingRefusal(result, review, 3, CODE_CEILING_OPTIONS);
    },
  },
  {
    name: "code review defer grants nothing",
    seed: async (f) => {
      lowCodeCap(f);
      const first = await codeAccepted(f, 1);

      const firstReview = narrow(
        first.value,
        withFields({ review: text })
      ).review;

      await openCeiling(f, firstReview, 3);

      return { review: firstReview };
    },
    run: async (f, ctx) => {
      const { review } = narrow(ctx, withFields({ review: text }));
      const launches = f.launches.length;
      await assert.rejects(
        resolveCeiling(f, review, 3, "defer: accept as follow-up"),
        { reason: "invalid-record" }
      );
      const blocked = await f.call("code", "worktree");
      assert.equal(f.launches.length, launches);

      return blocked;
    },
    exit: 4,
    reason: "escalation-open",
    check: (f, result, ctx) => {
      const { review } = narrow(ctx, withFields({ review: text }));

      assertOpenCeiling(result, review, 3, CODE_CEILING_OPTIONS);
    },
  },
  {
    name: "incomplete round above the ceiling is reused",
    seed: async (f) => {
      await seedAcceptedCeiling(f);
      seedRound(f, 5);
      await openCeiling(f, PLAN_REVIEW, 4);
      scriptDelegate(f, () => report("§ Work", "Defect 5", "MUST"));
    },
    exit: 0,
    check: (f) => {
      assert.ok(fs.existsSync(path.join(f.directory, "round-5/findings.json")));
    },
  },
];

for (const row of admissionCases) {
  test(`review ceiling: ${row.name}`, async () => {
    const f = await fixture();

    const ctx = await row.seed(f);

    const run =
      row.run ??
      (async () => await (row.invoke === "low" ? viaLow(f) : f.call()));

    const result = await run(f, ctx);

    assert.equal(result.exit, row.exit);

    if (row.reason !== undefined) {
      assert.equal(result.output.reason, row.reason);
    }

    await row.check?.(f, result, ctx);
  });
}

test("a deferred ceiling runs a full review for an accepted and a rejected MUST", async () => {
  const f = await fixture();

  singlePlanTarget(f);

  const accepted = await f.add("ruling", {
    subject: `review:${PLAN_REVIEW}:R4-F001`,
    ruling: "accepted",
    fix: "proposed",
    rationale: "Resolution",
  });

  const rejected = await f.add("ruling", {
    subject: `review:${PLAN_REVIEW}:R4-F002`,
    ruling: "rejected",
    rationale: "Still broken",
  });

  seedCompletedRound(
    f,
    4,
    [seededFinding("R4-F001", "MUST"), seededFinding("R4-F002", "MUST")],
    JSON.stringify([
      ["R4-F001", accepted.seq],
      ["R4-F002", rejected.seq],
    ])
  );
  await deferCeiling(f);
  answerConfirmation(f);
  const result = await f.call();
  assert.equal(result.exit, 0, JSON.stringify(result));

  const round = narrow(
    f.read(5, "round.json"),
    withFields({ scope: text, requests: listOf(jsonObject) })
  );

  assert.match(round.scope, /^Re-review round 5 \(full\)/u);
  assert.equal(round.requests.length, 1);
  assert.deepEqual(rejectionStates(f, PLAN_REVIEW), ["confirmed"]);
});

test("a closed ceiling runs a confirmation-only round for a pending rejection", async () => {
  const f = await fixture();

  singlePlanTarget(f);

  const rejected = await f.add("ruling", {
    subject: `review:${PLAN_REVIEW}:R4-F001`,
    ruling: "rejected",
    rationale: "Still broken",
  });

  const findings = [seededFinding("R4-F001", "MUST")];
  const rulings = [["R4-F001", rejected.seq]];
  seedCompletedRound(f, 4, findings, JSON.stringify(rulings));
  await openCeiling(f, PLAN_REVIEW, 4);
  await resolveCeiling(f, PLAN_REVIEW, 4, "close: proceed with fixes");
  answerConfirmation(f);
  const result = await f.call();
  assert.equal(result.exit, 0, JSON.stringify(result));

  assertConfirmationOnlyRound(f, 5);
});

test("a ceiling resolution whose key matches no open escalation grants nothing", async () => {
  const f = await fixture();

  await seedAcceptedCeiling(f);
  await resolveCeiling(f, PLAN_REVIEW, 4, "re-author: rewrite the plan", {
    key: `${ceilingId(PLAN_REVIEW, 4)}:orphan`,
  });
  const result = await f.call();
  assert.equal(result.exit, 4);
  assert.equal(result.output.reason, "review-ceiling");
  assert.deepEqual(defined(foldLedger(f.session).records.at(-1)).data, {
    id: ceilingId(PLAN_REVIEW, 4),
    state: "open",
    summary: "ceiling 4 reached",
  });
});

test("a second resolution of one ceiling grants no further rounds", async () => {
  const f = await fixture();

  await seedAcceptedCeiling(f);
  await openCeiling(f, PLAN_REVIEW, 4);
  await resolveCeiling(f, PLAN_REVIEW, 4, "re-author: first decision", {
    key: `${ceilingId(PLAN_REVIEW, 4)}:resolved-1`,
  });
  await resolveCeiling(f, PLAN_REVIEW, 4, "re-author: repeated decision", {
    key: `${ceilingId(PLAN_REVIEW, 4)}:resolved-2`,
  });
  await seedAcceptedRound(f, 5);
  await seedAcceptedRound(f, 6);
  const result = await f.call();
  assert.equal(result.exit, 4);
  assert.equal(result.output.reason, "review-ceiling");

  const last = defined(foldLedger(f.session).records.at(-1));

  assert.equal(last.kind, "escalation");
  assert.equal(last.data.id, ceilingId(PLAN_REVIEW, 6));
});

test("the saved round cap ignores a later level with a higher round cap", async () => {
  const f = await fixture();

  singlePlanTarget(f);
  patchConfig(f, "plan-review", { rounds: { high: 8 } });
  seedCompletedRound(f, 1, []);
  await recordLevel(f, "high");
  const second = await callDefaultLevel(f);
  assert.equal(second.exit, 0, JSON.stringify(second));
  assert.equal(
    narrow(f.read(2, "round.json"), withFields({ cap: numeric })).cap,
    2
  );
  assert.equal(roundBudget(f, PLAN_REVIEW).state, "pending-rulings");
});

test("an unfinished optional round stays admitted, repeats its warning and completes", async () => {
  const f = await fixture();

  seedCompletedRound(f, 2, []);
  scriptDelegate(f, () => failReply("auth", "No credentials"));
  const failed = await f.call();

  assert.equal(failed.output.reason, "review-failed");
  assert.equal(roundBudget(f, PLAN_REVIEW).state, "allowed");
  scriptDelegate(f, () => CLEAN);
  const resumed = await f.call();

  assert.equal(resumed.exit, 0, JSON.stringify(resumed));
  assert.equal(optionalMarkOf(f, 3), "in-ceiling");
  assert.match(
    narrow(resumed.value, withFields({ warning: text })).warning,
    /round 3 is past the round cap 2 and no MUST finding requires it/u
  );
  assert.equal(roundBudget(f, PLAN_REVIEW).state, "optional");
});

// SECTION: The user's close or defer
// The record that the ceiling refusal hands the user, filled with their words.
const answerCeiling = async (f: ReviewFixture, { output }: ToolReply) => {
  const tail = defined(
    /; skeleton (?<record>\{.*\})$/su.exec(output.summary)?.groups,
    "skeleton tail"
  )["record"];

  const file = path.join(f.root, "answer.json");

  fs.writeFileSync(
    file,
    JSON.stringify({
      ...parseJson(defined(tail), jsonObject),
      quote: "Close it",
      data: {
        id: ceilingId(PLAN_REVIEW, 4),
        state: "resolved",
        summary: "close: go on",
      },
    })
  );
  await expectCall(f, 0, ["ledger", "append", file]);
};

const resumeReason = async (f: ReviewFixture) => {
  const { value } = await expectCall(f, 0, ["status", "show", "--resume"]);

  return narrow(value, withFields({ reason: text })).reason;
};

test("a close covers only the findings before it: a later accepted MUST asks again and the second answer counts", async () => {
  const f = await fixture();

  await seedAcceptedCeiling(f);
  const first = await f.call();
  assert.equal(first.output.reason, "review-ceiling");
  await answerCeiling(f, first);
  assert.equal(roundBudget(f, PLAN_REVIEW).state, "optional");

  await seedAcceptedRound(f, 5, "SHOULD");
  assert.equal(roundBudget(f, PLAN_REVIEW).state, "optional");

  await seedAcceptedRound(f, 6);
  const second = await f.call();
  assert.equal(second.output.reason, "review-ceiling");
  await answerCeiling(f, second);
  assert.equal(roundBudget(f, PLAN_REVIEW).state, "optional");
});

test("a close recorded before the ceiling leaves a later ceiling to the user", async () => {
  const f = await fixture();

  await seedAcceptedRound(f, 3);
  await resolveCeiling(f, PLAN_REVIEW, 4, "close: go on");
  assert.equal(roundBudget(f, PLAN_REVIEW).state, "optional");

  await seedAcceptedRound(f, 4);
  const refused = await f.call();
  assert.equal(refused.output.reason, "review-ceiling");
  await answerCeiling(f, refused);
  assert.equal(roundBudget(f, PLAN_REVIEW).state, "optional");
});

test("a close lets the run go on without a round that has no findings yet, and a round started after it holds the run", async () => {
  const f = await fixture();

  singlePlanTarget(f);
  await seedAcceptedRound(f, 1);
  seedRound(f, 2);
  assert.equal(await resumeReason(f), "review-required");

  await resolveCeiling(f, PLAN_REVIEW, 4, "close: go on");
  assert.equal(await resumeReason(f), "fix-review-lite-pending");
  await appendOne(
    f.session,
    {
      kind: "note",
      by: "orchestrator",
      key: `fix-review-lite:${PLAN_REVIEW}:1:1`,
      data: {
        text: `mode=reviewed; hash=${artifactHash("plan", fs.readFileSync(f.plan, "utf-8"))}; kind plan`,
      },
    },
    f.deps
  );
  assert.notEqual(await resumeReason(f), "round-pending");
  assert.equal(roundBudget(f, PLAN_REVIEW).state, "optional");

  rewriteRound(f, 2, (metadata) => {
    metadata["startSeq"] = foldLedger(f.session).lastSeq;
  });
  assert.equal(await resumeReason(f), "round-pending");
  assert.equal(roundBudget(f, PLAN_REVIEW).state, "allowed");
});

test("a close recorded while a round runs does not cover the findings that the round publishes", async () => {
  const f = await fixture();

  singlePlanTarget(f);
  await seedAcceptedRound(f, 1);
  const startSeq = foldLedger(f.session).lastSeq;
  await resolveCeiling(f, PLAN_REVIEW, 4, "close: go on");
  assert.equal(roundBudget(f, PLAN_REVIEW).state, "optional");

  await f.add("ruling", {
    subject: `review:${PLAN_REVIEW}:R2-F001`,
    ruling: "accepted",
    fix: "proposed",
    rationale: "Resolution",
  });
  seedCompletedRound(f, 2, [seededFinding("R2-F001", "MUST")], "[]", startSeq);
  assert.equal(roundBudget(f, PLAN_REVIEW).state, "allowed");
});

test("a close leaves a pending MUST rejection its round", async () => {
  const f = await fixture();

  singlePlanTarget(f);
  await seedAcceptedRound(f, 1);
  rewriteRound(f, 1, (metadata) => {
    metadata["cap"] = 0;
  });
  await f.add("ruling", {
    subject: `review:${PLAN_REVIEW}:R1-F001`,
    ruling: "rejected",
    rationale: "Resolution",
  });
  await resolveCeiling(f, PLAN_REVIEW, 2, "close: go on");
  assert.equal(roundBudget(f, PLAN_REVIEW).state, "allowed");
});

test("a user rerun keeps the next round optional while findings lack rulings", async () => {
  const f = await fixture();

  await seedGrantedRerun(f);
  rewriteRound(f, 1, (metadata) => {
    metadata["cap"] = 0;
  });
  const file = path.join(f.directory, "round-1", "findings.json");

  fs.writeFileSync(
    file,
    JSON.stringify({
      ...narrow(f.read(1, "findings.json"), jsonObject),
      findings: [seededFinding("R1-F001", "SHOULD")],
    })
  );
  assert.equal(roundBudget(f, PLAN_REVIEW).state, "optional");
});

// SECTION: Advisory review budget
const statusBudget = async (f: ReviewFixture) => {
  const { value } = await expectCall(f, 0, ["status", "show"]);

  const parsed = narrow(
    value,
    withFields({
      reviews: dictionaryOf(
        withFields({
          cap: numeric,
          ceiling: numeric,
          nextRound: numeric,
          asOfSeq: numeric,
          state: text,
        })
      ),
    })
  );

  return defined(parsed.reviews[PLAN_REVIEW]);
};

test("review budget matches admission after rulings and ceiling resolutions", async () => {
  const f = await fixture();

  await seedAcceptedCeiling(f);
  const records = foldLedger(f.session).records.length;
  const boundary = await statusBudget(f);
  assert.deepEqual(
    { ...boundary, asOfSeq: undefined },
    {
      cap: 2,
      ceiling: 4,
      nextRound: 5,
      asOfSeq: undefined,
      state: "requires-ceiling-resolution",
    }
  );
  assert.equal(foldLedger(f.session).records.length, records);
  const callResult7 = await f.call();

  assert.equal(callResult7.output.reason, "review-ceiling");
  const statusBudgetResult = await statusBudget(f);

  assert.equal(statusBudgetResult.state, "escalation-open");
  const callResult8 = await f.call();

  assert.equal(callResult8.output.reason, "escalation-open");
  assertOpenCeiling(callResult8, PLAN_REVIEW, 4, PLAN_CEILING_OPTIONS);

  await resolveCeiling(
    f,
    PLAN_REVIEW,
    4,
    "re-author: rewrite the plan under current evidence"
  );
  const granted = await statusBudget(f);
  assert.deepEqual(
    {
      ceiling: granted.ceiling,
      nextRound: granted.nextRound,
      state: granted.state,
    },
    { ceiling: 6, nextRound: 5, state: "allowed" }
  );
  scriptDelegate(f, () => report("§ Work", "Defect 5", "MUST"));
  const fifth = await f.call();
  assert.equal(fifth.exit, 0, JSON.stringify(fifth));

  // The completed result is historical at its asOfSeq; the unruled round-5 MUST needs a continuation for round 6.
  const fifthBudget = narrow(
    fifth.value,
    withFields({
      budget: withFields({
        cap: numeric,
        ceiling: numeric,
        nextRound: numeric,
        asOfSeq: numeric,
        state: text,
      }),
    })
  ).budget;

  assert.deepEqual(fifthBudget, {
    cap: 2,
    ceiling: 6,
    nextRound: 6,
    asOfSeq: foldLedger(f.session).lastSeq,
    state: "pending-rulings",
  });
  assert.deepEqual(await statusBudget(f), fifthBudget);

  await f.add("ruling", {
    subject: `review:${PLAN_REVIEW}:R5-F001`,
    ruling: "accepted",
    fix: "proposed",
    rationale: "Resolution",
  });
  const accepted = await statusBudget(f);
  assert.equal(accepted.state, "allowed");
  assert.ok(accepted.asOfSeq > fifthBudget.asOfSeq);
});

test("review run --note at the ceiling appends the note and still returns the ceiling skeleton", async () => {
  const f = await fixture();

  await seedAcceptedCeiling(f);

  const file = path.join(f.root, "ceiling-note.json");

  fs.writeFileSync(
    file,
    JSON.stringify({
      kind: "note",
      by: "orchestrator",
      key: `fix-review-lite:${PLAN_REVIEW}:4:1`,
      data: { text: "kind plan; raised 1; confirmed 1; mode inline" },
    })
  );

  const result = await runPlan(f, "medium", ["--note", file]);

  assert.equal(result.exit, 4);
  assert.equal(result.output.reason, "review-ceiling");

  const note = defined(
    foldLedger(f.session).records.find(
      (row) => row.key === `fix-review-lite:${PLAN_REVIEW}:4:1`
    )
  );

  const { summary } = result.output;

  assert.ok(
    summary.startsWith(
      `review: review-ceiling: note seq ${note.seq} appended; `
    ),
    summary
  );
  assertCeilingRefusal(result, PLAN_REVIEW, 4, PLAN_CEILING_OPTIONS);
  assert.ok(Buffer.byteLength(summary, "utf-8") <= SUMMARY_MAX_BYTES);
  assert.equal(openCeilingRows(f).length, 1);
});

test("accepted MUST fixes extend the round cap until a round has none", async () => {
  const f = await fixture();

  let severity = "MUST";
  let step = 0;

  scriptDelegate(f, () => report("§ Work", `Defect ${step}`, severity));

  const round = async (ruling: string) => {
    step += 1;
    const callResult26 = await f.call();

    assert.equal(callResult26.exit, 0);

    if (step === 3) {
      // The third round repeats a hot unit, so its rulings need a step-back outcome.
      await f.add("ruling", {
        subject: "step-back:plan-work.plan:3",
        ruling: "patch",
        rationale: "The cause is local to one section",
      });
    }

    await f.add("ruling", {
      subject: `review:plan-work.plan:R${step}-F001`,
      ruling,
      rationale: "Resolution",
      fix: ruling === "accepted" ? "proposed" : "",
    });
    fs.appendFileSync(f.plan, `\n## Fix ${step}\nChanged.\n`);

    return narrow(callResult26.value, withFields({ round: numeric })).round;
  };

  await round("accepted");
  await round("deferred");
  assert.equal(roundBudget(f, PLAN_REVIEW).state, "optional");
  // Round 2 repeats the accepted round-1 MUST on one unit, so accepting its finding needs a step-back outcome.
  await f.add("ruling", {
    subject: "step-back:plan-work.plan:2",
    ruling: "patch",
    rationale: "The cause is local to one section",
  });
  await f.add("ruling", {
    subject: "review:plan-work.plan:R2-F001",
    ruling: "accepted",
    fix: "proposed",
    rationale: "Fixed after all",
  });
  severity = "SHOULD";
  assert.equal(await round("accepted"), 3);
  assert.equal(roundBudget(f, PLAN_REVIEW).state, "optional");
});
