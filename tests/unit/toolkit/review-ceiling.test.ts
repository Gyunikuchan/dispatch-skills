import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { SUMMARY_MAX_BYTES } from "../../../skills/dispatch/scripts/toolkit/output.ts";
import { rowsOf } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import {
  defined,
  dictionaryOf,
  jsonObject,
  listOf,
  narrow,
  numeric,
  optional,
  readJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { recordLevel } from "../../helpers/ledger-setup.ts";
import { CLEAN, fixture, report } from "../../helpers/review-fixture.ts";
import { callTool, expectCall } from "../../helpers/session-call.ts";
import type { ToolReply } from "../../helpers/session-call.ts";
import {
  PLAN_REVIEW,
  ceilingId,
  openCeiling,
  resolveCeiling,
  planDelegate,
  singlePlanTarget,
  seedRound,
  seededFinding,
  seedCompletedRound,
  seedAcceptedCeiling,
  seedAcceptedRound,
  worktreeRun,
  runPlan,
} from "./helpers/review-seeds.ts";
import type { ReviewFixture } from "./helpers/review-seeds.ts";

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

// The ceiling refusal names the escalation first and returns the resolution record with the review kind's options and an empty quote.
const ceilingMessage = (review: string, ceiling: number) =>
  `Review reached ceiling ${ceiling} (escalation ${ceilingId(review, ceiling)}); present the review escalation Decision Frame, then append the skeleton with the user's option, evidence and actual quote and rerun review run`;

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

const ceilingRefusal = (review: string, ceiling: number, options: string) =>
  `${ceilingMessage(review, ceiling)}; skeleton ${JSON.stringify(
    ceilingSkeleton(review, ceiling, options)
  )}`;

const assertCeilingValue = (
  { output }: ToolReply,
  review: string,
  ceiling: number,
  options: string
) => {
  assert.deepEqual(readJson(defined(output.path), jsonObject), {
    reason: "review-ceiling",
    message: ceilingMessage(review, ceiling),
    skeleton: ceilingSkeleton(review, ceiling, options),
  });
};

// While the ceiling escalation stays open, every escalation-open refusal returns the same resolution skeleton.
const OPEN_ESCALATION =
  "Resolve the open review escalation (ledger query --kind escalation) before another round";

const assertOpenCeiling = (
  { output }: ToolReply,
  review: string,
  ceiling: number,
  options: string
) => {
  const skeleton = ceilingSkeleton(review, ceiling, options);

  assert.equal(
    output.summary,
    `${OPEN_ESCALATION}; skeleton ${JSON.stringify(skeleton)}`
  );
  assert.deepEqual(readJson(defined(output.path), jsonObject), {
    reason: "escalation-open",
    message: OPEN_ESCALATION,
    skeleton,
  });
};

const PLAN_CEILING_OPTIONS =
  "re-author|upgrade-review|extend|relax-split|close|defer";

const CODE_CEILING_OPTIONS = "re-author|upgrade-review|extend|relax-split";

const planAccepted = async (f: ReviewFixture, step: number, change = true) => {
  planDelegate(f, report("§ Work", `Defect ${step}`, "MUST"));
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

  return {
    exit,
    output,
    // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
    value:
      (output.path ?? "").length > 0
        ? JSON.parse(fs.readFileSync(defined(output.path), "utf-8"))
        : null,
  };
};

const setPlanRounds = (f: ReviewFixture, level: string, rounds: number) => {
  const file = path.join(f.deps.skillRoot, "config.jsonc");

  const config = readJson(
    file,
    withFields({
      phases: dictionaryOf(
        withFields({
          rounds: optional(dictionaryOf(numeric)),
          targets: optional(dictionaryOf(numeric)),
        })
      ),
    })
  );

  defined(defined(config.phases["plan-review"]).rounds)[level] = rounds;
  fs.writeFileSync(file, JSON.stringify(config));
};

const grantCeiling = async (
  f: ReviewFixture,
  ceiling = 4,
  summary = "re-author: rewrite the plan under current evidence"
) => {
  await openCeiling(f, PLAN_REVIEW, ceiling);
  await resolveCeiling(f, PLAN_REVIEW, ceiling, summary);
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

const confirmDelegate = (
  f: ReviewFixture,
  decision: "agree" | "disagree" = "agree"
) => {
  // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
  f.deps.delegate = (platform, request, mode) => {
    f.launches.push({ platform, request, mode });

    const ids = [
      ...fs
        .readFileSync(request.promptPath, "utf-8")
        .matchAll(/Request ID: `(?<g1>[^`]+)`/gu),
    ].map((match) => defined(match[1]));

    return Promise.resolve({
      outcome: {
        status: "ok",
        text: JSON.stringify({
          status: "CLEAN",
          findings: [],
          confirmations: ids.map((requestId) => ({
            requestId,
            decision,
            rationale: "Verified the captured evidence",
          })),
        }),
        resume: null,
        sessionId: null,
      },
      invocations: [],
    });
  };
};

// A confirmation-only round asks only the pending rejection's request, answered by one confirmation.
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
  assert.equal(
    narrow(
      f.read(round, "findings.json"),
      withFields({ confirmations: listOf(jsonObject) })
    ).confirmations.length,
    1,
    metadata.scope
  );
};

const codeAccepted = async (
  f: ReviewFixture,
  step: number,
  review?: string
) => {
  // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
  f.deps.delegate = (platform, request, mode) => {
    f.launches.push({ platform, request, mode });

    return Promise.resolve({
      outcome: {
        status: "ok",
        text: report("src.ts:L1", `Defect ${step}`, "MUST"),
        sessionId: null,
      },
      invocations: [],
    });
  };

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
  const file = path.join(f.deps.skillRoot, "config.jsonc");

  const config = readJson(
    file,
    withFields({
      phases: dictionaryOf(
        withFields({
          rounds: optional(dictionaryOf(numeric)),
          targets: optional(dictionaryOf(numeric)),
        })
      ),
    })
  );

  defined(defined(config.phases["code-review"]).targets)["low"] = 1;
  defined(defined(config.phases["code-review"]).rounds)["low"] = 1;
  fs.writeFileSync(file, JSON.stringify(config));
};

type CeilingSeed =
  // eslint-disable-next-line typescript/no-invalid-void-type -- ceiling seeds legitimately resolve with no value; void keeps that contract exact
  void | { launches: number; seq: number } | { review: string };

test("review ceiling admission grants rounds by resolution and refuses otherwise", async () => {
  const rows: {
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
        assert.equal(
          result.output.summary,
          ceilingRefusal(PLAN_REVIEW, 4, PLAN_CEILING_OPTIONS)
        );
        assertCeilingValue(result, PLAN_REVIEW, 4, PLAN_CEILING_OPTIONS);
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
      name: "duplicate ruling past the ceiling stays round-cap",
      seed: async (f) => {
        await seedAcceptedCeiling(f);
        await f.add("ruling", {
          subject: `review:${PLAN_REVIEW}:R4-F001`,
          ruling: "duplicate",
          rationale: "Same original claim",
        });
      },
      exit: 4,
      reason: "round-cap",
      check: (f) => {
        assert.equal(openCeilingRows(f).length, 0);
        assert.equal(fs.existsSync(path.join(f.directory, "round-5")), false);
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
        const base = narrow(
          ctx,
          withFields({ launches: numeric, seq: numeric })
        );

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
      name: "zero round level refuses a saved round cap",
      // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
      seed: async (f) => {
        seedCompletedRound(f, 2, [seededFinding("R2-F001", "SHOULD")]);
      },
      invoke: "low",
      exit: 4,
      reason: "round-cap",
      check: (f, result) => {
        assert.match(result.output.summary, /round cap 2/u);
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
        confirmDelegate(f);
      },
      invoke: "low",
      exit: 0,
      check: (f) => {
        assertConfirmationOnlyRound(f, 3);
      },
    },
    {
      name: "zero round level reuses an incomplete saved round",
      seed: async (f) => {
        await seedAcceptedCeiling(f);
        seedRound(f, 5);
        planDelegate(f, report("§ Work", "Defect 5", "MUST"));
      },
      invoke: "low",
      exit: 0,
      check: (f) => {
        assert.ok(
          fs.existsSync(path.join(f.directory, "round-5/findings.json"))
        );
        assert.equal(openCeilingRows(f).length, 0);
      },
    },
    {
      name: "zero round level reuses a staffed reviewer on a moved round",
      // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
      seed: async (f) => {
        seedCompletedRound(f, 1, []);
        seedRound(f, 2);
        fs.appendFileSync(f.plan, "\n## Moved\nChanged.\n");
        planDelegate(f, CLEAN);
      },
      invoke: "low",
      exit: 0,
      check: (f) => {
        assert.ok(
          fs.existsSync(path.join(f.directory, "round-2/findings.json"))
        );
      },
    },
    {
      name: "resolved ceiling grants two rounds",
      seed: async (f) => {
        await seedAcceptedCeiling(f);
        await grantCeiling(f);
      },
      run: async (f) => {
        await planAccepted(f, 5);
        const sixth = await planAccepted(f, 6);
        assert.match(sixth.output.summary, /round 6\/2/u);

        return sixth;
      },
      exit: 0,
      check: (f) => {
        assert.equal(
          narrow(f.read(5, "round.json"), withFields({ cap: numeric })).cap,
          2
        );
        assert.equal(
          narrow(f.read(6, "round.json"), withFields({ cap: numeric })).cap,
          2
        );
        assert.ok(
          fs.existsSync(path.join(f.directory, "round-6/findings.json"))
        );
      },
    },
    {
      name: "extend ceiling grants two rounds",
      seed: async (f) => {
        await seedAcceptedCeiling(f);
        await grantCeiling(f, 4, "extend: converging review needs rounds");
      },
      run: async (f) => {
        await planAccepted(f, 5);
        const sixth = await planAccepted(f, 6);
        assert.match(sixth.output.summary, /round 6\/2/u);

        return sixth;
      },
      exit: 0,
      check: (f) => {
        assert.ok(
          fs.existsSync(path.join(f.directory, "round-6/findings.json"))
        );
      },
    },
    {
      name: "deferred ceiling grants no rounds",
      seed: async (f) => {
        await seedAcceptedCeiling(f);
        await deferCeiling(f);
      },
      exit: 4,
      reason: "round-cap",
      check: async (f) => {
        assert.equal(fs.existsSync(path.join(f.directory, "round-5")), false);
        assert.equal(openCeilingRows(f).length, 0);
        await f.add("ruling", {
          subject: `review:${PLAN_REVIEW}:R4-F001`,
          ruling: "deferred",
          rationale: "Follow-up",
        });
        const second = await f.call();
        assert.equal(second.exit, 4);
        assert.equal(second.output.reason, "round-cap");
        assert.equal(openCeilingRows(f).length, 0);
      },
    },
    {
      name: "closed ceiling grants no rounds",
      seed: async (f) => {
        await seedAcceptedCeiling(f);
        await openCeiling(f, PLAN_REVIEW, 4);
        await resolveCeiling(f, PLAN_REVIEW, 4, "close: proceed with fixes");
      },
      exit: 4,
      reason: "round-cap",
      check: (f) => {
        assert.equal(fs.existsSync(path.join(f.directory, "round-5")), false);
        assert.equal(openCeilingRows(f).length, 0);
      },
    },
    {
      name: "closed ceiling runs full review for mixed MUSTs",
      seed: async (f) => {
        singlePlanTarget(f);

        const rejected = await f.add("ruling", {
          subject: `review:${PLAN_REVIEW}:R4-F001`,
          ruling: "rejected",
          rationale: "Still broken",
        });

        const accepted = await f.add("ruling", {
          subject: `review:${PLAN_REVIEW}:R4-F002`,
          ruling: "accepted",
          fix: "proposed",
          rationale: "Fixed",
        });

        const findings = [
          seededFinding("R4-F001", "MUST"),
          seededFinding("R4-F002", "MUST"),
        ];

        seedCompletedRound(
          f,
          4,
          findings,
          JSON.stringify([
            ["R4-F001", rejected.seq],
            ["R4-F002", accepted.seq],
          ])
        );
        await openCeiling(f, PLAN_REVIEW, 4);
        await resolveCeiling(f, PLAN_REVIEW, 4, "close: proceed with fixes");
        confirmDelegate(f);
      },
      exit: 0,
      check: (f) => {
        const round = narrow(
          f.read(5, "round.json"),
          withFields({ scope: text, requests: listOf(jsonObject) })
        );

        assert.match(round.scope, /^Re-review round 5 \(full\)/u);
        assert.equal(round.requests.length, 1);
        assert.equal(
          narrow(
            f.read(5, "findings.json"),
            withFields({ confirmations: listOf(jsonObject) })
          ).confirmations.length,
          1
        );
      },
    },
    {
      name: "accepted MUST after a granted ceiling opens an escalation",
      seed: async (f) => {
        await seedAcceptedCeiling(f);
        await grantCeiling(f);
        await seedAcceptedRound(f, 5);
        await seedAcceptedRound(f, 6);
      },
      exit: 4,
      reason: "review-ceiling",
      check: (f) => {
        assert.deepEqual(defined(foldLedger(f.session).records.at(-1)).data, {
          id: ceilingId(PLAN_REVIEW, 6),
          state: "open",
          summary: "ceiling 6 reached",
        });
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

        assert.equal(
          result.output.summary,
          ceilingRefusal(review, 3, CODE_CEILING_OPTIONS)
        );
        assertCeilingValue(result, review, 3, CODE_CEILING_OPTIONS);
      },
    },
    {
      name: "code review extend raises the ceiling by two rounds",
      seed: async (f) => {
        lowCodeCap(f);
        const first = await codeAccepted(f, 1);
        const { review } = narrow(first.value, withFields({ review: text }));

        await codeAccepted(f, 2, review);
        await codeAccepted(f, 3, review);
        await openCeiling(f, review, 3);
        await resolveCeiling(f, review, 3, "extend: converging review");

        return { review };
      },
      run: async (f, ctx) => {
        const { review } = narrow(ctx, withFields({ review: text }));

        await codeAccepted(f, 4, review);
        await codeAccepted(f, 5, review);
        const blocked = await f.call("code", "worktree");

        return blocked;
      },
      exit: 4,
      reason: "review-ceiling",
      check: (f, result, ctx) => {
        const { review } = narrow(ctx, withFields({ review: text }));

        assert.equal(
          result.output.summary,
          ceilingRefusal(review, 5, CODE_CEILING_OPTIONS)
        );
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
      name: "cap past without a ceiling starts a round",
      seed: async (f) => {
        singlePlanTarget(f);

        const ruling = await f.add("ruling", {
          subject: `review:${PLAN_REVIEW}:R2-F001`,
          ruling: "accepted",
          fix: "proposed",
          rationale: "Resolution",
        });

        seedCompletedRound(
          f,
          2,
          [seededFinding("R2-F001", "MUST")],
          JSON.stringify([["R2-F001", ruling.seq]])
        );
      },
      run: async (f) => {
        const result = await planAccepted(f, 3);
        assert.match(result.output.summary, /round 3\/2/u);

        return result;
      },
      exit: 0,
      check: (f) => {
        assert.equal(
          narrow(f.read(3, "round.json"), withFields({ cap: numeric })).cap,
          2
        );
      },
    },
    {
      name: "granted clean round then launch stays round-cap",
      seed: async (f) => {
        await seedAcceptedCeiling(f);
        await grantCeiling(f);
        seedCompletedRound(f, 5, [], "[]", foldLedger(f.session).lastSeq);
      },
      exit: 4,
      reason: "round-cap",
      check: (f) => {
        assert.equal(f.launches.length, 0);
      },
    },
    {
      name: "incomplete round above the ceiling is reused",
      seed: async (f) => {
        await seedAcceptedCeiling(f);
        seedRound(f, 5);
        await openCeiling(f, PLAN_REVIEW, 4);
        planDelegate(f, report("§ Work", "Defect 5", "MUST"));
      },
      exit: 0,
      check: (f) => {
        assert.ok(
          fs.existsSync(path.join(f.directory, "round-5/findings.json"))
        );
      },
    },
    {
      name: "incomplete round past the cap without a MUST stays round-cap",
      // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
      seed: async (f) => {
        seedCompletedRound(f, 2, [seededFinding("R2-F001", "SHOULD")]);
        seedRound(f, 3);
      },
      exit: 4,
      reason: "round-cap",
      check: (f) => {
        assert.equal(f.launches.length, 0);
        assert.equal(
          fs.existsSync(path.join(f.directory, "round-3/findings.json")),
          false
        );
      },
    },
  ];

  for (const row of rows) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const f = await fixture();

    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const ctx = await row.seed(f);

      const run =
        row.run ??
        (async () => await (row.invoke === "low" ? viaLow(f) : f.call()));

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const result = await run(f, ctx);

      assert.equal(result.exit, row.exit, row.name);

      if (row.reason !== undefined) {
        assert.equal(result.output.reason, row.reason, row.name);
      }

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await row.check?.(f, result, ctx);
    } finally {
      f.cleanup();
    }
  }
});

test("zero-round ceiling resolutions run required review for pending rejections", async () => {
  // Case 1: Rejection ruled before defer
  {
    const f = await fixture();

    try {
      await seedAcceptedCeiling(f);
      await f.add("ruling", {
        subject: `review:${PLAN_REVIEW}:R4-F001`,
        ruling: "rejected",
        rationale: "Still broken",
      });
      await deferCeiling(f);
      confirmDelegate(f);
      const result = await f.call();
      assert.equal(result.exit, 0, JSON.stringify(result));

      assertConfirmationOnlyRound(f, 5);
    } finally {
      f.cleanup();
    }
  }

  // Case 2: Rejection ruled after defer
  {
    const f = await fixture();

    try {
      await seedAcceptedCeiling(f);
      await deferCeiling(f);
      await f.add("ruling", {
        subject: `review:${PLAN_REVIEW}:R4-F001`,
        ruling: "rejected",
        rationale: "Late evidence",
      });
      confirmDelegate(f);
      const result = await f.call();
      assert.equal(result.exit, 0, JSON.stringify(result));

      assertConfirmationOnlyRound(f, 5);
    } finally {
      f.cleanup();
    }
  }

  // Case 3: Mixed accepted and rejected findings with deferred ceiling
  {
    const f = await fixture();

    try {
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
      confirmDelegate(f);
      const result = await f.call();
      assert.equal(result.exit, 0, JSON.stringify(result));

      const round = narrow(
        f.read(5, "round.json"),
        withFields({ scope: text, requests: listOf(jsonObject) })
      );

      assert.match(round.scope, /^Re-review round 5 \(full\)/u);
      assert.equal(round.requests.length, 1);
      assert.equal(
        narrow(
          f.read(5, "findings.json"),
          withFields({ confirmations: listOf(jsonObject) })
        ).confirmations.length,
        1
      );
    } finally {
      f.cleanup();
    }
  }

  // Case 4: Close with a pending rejection uses the confirmation-only prompt
  {
    const f = await fixture();

    try {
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
      confirmDelegate(f);
      const result = await f.call();
      assert.equal(result.exit, 0, JSON.stringify(result));

      assertConfirmationOnlyRound(f, 5);
    } finally {
      f.cleanup();
    }
  }
});

test("ceiling resolution grants once through the matching open key", async () => {
  // Orphan resolution with a non-open key grants nothing.
  {
    const f = await fixture();

    try {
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
    } finally {
      f.cleanup();
    }
  }

  // A repeated resolution for the same open ceiling grants only once.
  {
    const f = await fixture();

    try {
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
    } finally {
      f.cleanup();
    }
  }
});

test("saved ceiling and round cap ignore subsequent level cap raises", async () => {
  // Saved ceiling ignores later level cap
  {
    const f = await fixture();

    try {
      await seedAcceptedCeiling(f);
      await grantCeiling(f);
      setPlanRounds(f, "high", 8);
      await recordLevel(f, "high");
      await seedAcceptedRound(f, 5);
      await seedAcceptedRound(f, 6);
      const result = await callDefaultLevel(f);
      assert.equal(result.exit, 4);
      assert.equal(result.output.reason, "review-ceiling");

      const last = defined(foldLedger(f.session).records.at(-1));

      assert.equal(last.kind, "escalation");
      assert.equal(last.data.id, ceilingId(PLAN_REVIEW, 6));
    } finally {
      f.cleanup();
    }
  }

  // Saved round cap ignores later level cap
  {
    const f = await fixture();

    try {
      singlePlanTarget(f);
      setPlanRounds(f, "high", 8);
      seedCompletedRound(f, 1, []);
      await recordLevel(f, "high");
      const second = await callDefaultLevel(f);
      assert.equal(second.exit, 0, JSON.stringify(second));
      assert.equal(
        narrow(f.read(2, "round.json"), withFields({ cap: numeric })).cap,
        2
      );
      const third = await callDefaultLevel(f);
      assert.equal(third.exit, 4);
      assert.equal(third.output.reason, "round-cap");
    } finally {
      f.cleanup();
    }
  }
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

  try {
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
    // Reporting the boundary opens no escalation and grants no round.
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
    planDelegate(f, report("§ Work", "Defect 5", "MUST"));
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
      state: "requires-continuation",
    });
    assert.deepEqual(await statusBudget(f), fifthBudget);
    const callResult9 = await f.call();

    assert.equal(callResult9.output.reason, "round-cap");

    await f.add("ruling", {
      subject: `review:${PLAN_REVIEW}:R5-F001`,
      ruling: "accepted",
      fix: "proposed",
      rationale: "Resolution",
    });
    const accepted = await statusBudget(f);
    assert.equal(accepted.state, "allowed");
    assert.ok(accepted.asOfSeq > fifthBudget.asOfSeq);
  } finally {
    f.cleanup();
  }
});

test("review run --note at the ceiling appends the note and still returns the ceiling skeleton", async () => {
  const f = await fixture();

  try {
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

    const { output: out } = result;

    assert.equal(
      out.summary,
      `review: review-ceiling: note seq ${note.seq} appended; ${ceilingRefusal(
        PLAN_REVIEW,
        4,
        PLAN_CEILING_OPTIONS
      )}`
    );
    assert.ok(Buffer.byteLength(out.summary, "utf-8") <= SUMMARY_MAX_BYTES);
    assert.deepEqual(
      readJson(defined(out.path), withFields({ skeleton: jsonObject }))
        .skeleton,
      ceilingSkeleton(PLAN_REVIEW, 4, PLAN_CEILING_OPTIONS)
    );
    assert.equal(openCeilingRows(f).length, 1);
  } finally {
    f.cleanup();
  }
});

test("accepted MUST fixes extend the round cap until a round has none", async () => {
  const f = await fixture();

  try {
    let severity = "MUST";
    let step = 0;

    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.delegate = (platform, request, mode) => {
      f.launches.push({ platform, request, mode });

      return Promise.resolve({
        outcome: {
          status: "ok",
          text: report("§ Work", `Defect ${step}`, severity),
          sessionId: null,
        },
        invocations: [],
      });
    };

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

      return callResult26.output.summary;
    };

    await round("accepted");
    await round("deferred");
    const callResult27 = await f.call();

    assert.equal(callResult27.output.reason, "round-cap");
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
    assert.match(await round("accepted"), /round 3\/2/u);
    const callResult28 = await f.call();

    assert.equal(callResult28.output.reason, "round-cap");
  } finally {
    f.cleanup();
  }
});
