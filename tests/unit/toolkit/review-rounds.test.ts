import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { GUARDRAIL_HEADER } from "../../../skills/dispatch/scripts/platforms/sensitive-paths.ts";
import { rejectionState } from "../../../skills/dispatch/scripts/toolkit/confirmations.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import type { LedgerRecord } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { admission } from "../../../skills/dispatch/scripts/toolkit/review-admission.ts";
import {
  completedReviewRounds,
  reviewedRound,
  reviewRulingSnapshot,
} from "../../../skills/dispatch/scripts/toolkit/review-state.ts";
import { cleanPlan, warnedPlan } from "../../helpers/artifacts.ts";
import {
  defined,
  dictionaryOf,
  flag,
  jsonObject,
  listOf,
  literal,
  narrow,
  numeric,
  optional,
  readJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import {
  CLEAN,
  fixture,
  planSource,
  report,
  treeSnapshot,
} from "../../helpers/review-fixture.ts";
import { saveRound } from "../../helpers/review-round.ts";
import {
  readRound,
  targetSlots,
  promptsOf,
  rangeGit,
  CORRECTIONS,
  outcomeRuling,
  correct,
  replyOf,
  oneReviewerDelegate,
  script,
  roomy,
  bytes,
} from "./helpers/review-rounds.ts";
import type { RoundFixture } from "./helpers/review-rounds.ts";

const READ_ONLY =
  // NOTE: parity: the full, confirmation and delegate prompts hold this exact sentence once.
  "Work read-only: output only your reply; launch no subagents.";

const spillDirectory = (f: RoundFixture) => path.join(f.directory, "spill");

test("review round passes a stableBriefPath per slot beside the review spill directory", async () => {
  const f = await fixture();

  try {
    script(f, () => CLEAN);
    const result = await f.call();
    assert.equal(result.exit, 0);
    assert.ok(fs.statSync(spillDirectory(f)).isDirectory());
    assert.ok(f.launches.length > 0);

    for (const { request } of f.launches) {
      const stable = defined(request.stableBriefPath);
      assert.equal(path.dirname(stable), spillDirectory(f));
      assert.match(path.basename(stable), /^brief-[\w.-]+\.md$/u);
      assert.equal(request.briefPath, `${request.logPath}.spill.md`);
    }

    assert.equal(
      new Set(f.launches.map(({ request }) => request.stableBriefPath)).size,
      f.launches.length
    );
  } finally {
    f.cleanup();
  }
});

test("review round still runs when its stableBriefPath directory cannot be created", async () => {
  const f = await fixture();

  try {
    // A file at the spill path makes the directory creation fail.
    fs.mkdirSync(f.directory, { recursive: true });
    fs.writeFileSync(spillDirectory(f), "");
    script(f, () => CLEAN);
    const result = await f.call();
    assert.equal(result.exit, 0);
    assert.ok(f.launches.length > 0);
    assert.ok(fs.statSync(spillDirectory(f)).isFile());
  } finally {
    f.cleanup();
  }
});

// SECTION: Later-round roster policy

test("roster: later rounds roster scoping and labeling reflect finding severity", async () => {
  // CONSIDER narrows next round to first target and labels narrowed scope
  {
    const f = await fixture();

    try {
      // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
      f.deps.delegate = () =>
        Promise.resolve({
          outcome: {
            status: "ok",
            text: report("§ Work", "Naming could be clearer", "CONSIDER"),
            sessionId: null,
          },
          invocations: [],
        });
      const callResult = await f.call();

      assert.equal(callResult.exit, 0);
      const [first] = targetSlots(readRound(f, 1));
      fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
      const callResult2 = await f.call();

      assert.equal(callResult2.exit, 0);
      assert.deepEqual(targetSlots(readRound(f, 2)), [first]);
      assert.match(readRound(f, 2).scope, /^Re-review round 2 \(narrowed\)/u);
      assert.equal(readRound(f, 1).mode, "full");
      assert.equal(readRound(f, 2).mode, "narrowed");

      // Past the cap nothing requires a round, so it reads the whole target with every target.
      const callResult7 = await f.call();

      assert.equal(callResult7.exit, 0);
      assert.deepEqual(
        targetSlots(readRound(f, 3)),
        targetSlots(readRound(f, 1))
      );
      assert.match(readRound(f, 3).scope, /^Full review/u);
      assert.equal(readRound(f, 3).mode, "full");
    } finally {
      f.cleanup();
    }
  }

  // An unchanged target within the cap has nothing new to narrow to.
  {
    const f = await fixture();

    try {
      // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
      f.deps.delegate = () =>
        Promise.resolve({
          outcome: { status: "ok", text: CLEAN, sessionId: null },
          invocations: [],
        });
      const callResult = await f.call();

      assert.equal(callResult.exit, 0);
      const callResult2 = await f.call();

      assert.equal(callResult2.exit, 0);
      assert.deepEqual(
        targetSlots(readRound(f, 2)),
        targetSlots(readRound(f, 1))
      );
      assert.match(readRound(f, 2).scope, /^Full review/u);
    } finally {
      f.cleanup();
    }
  }

  // Accepted MUST or SHOULD preserves every target and labels full scope
  for (const severity of ["MUST", "SHOULD"] as const) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const f = await fixture();

    try {
      // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
      f.deps.delegate = () =>
        Promise.resolve({
          outcome: {
            status: "ok",
            text: report(
              "§ Work",
              "Concurrent writes overwrite captured results",
              severity
            ),
            resume: null,
            sessionId: null,
          },
          invocations: [],
        });
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const callResult3 = await f.call();

      assert.equal(callResult3.exit, 0);
      const everyTarget = targetSlots(readRound(f, 1));
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await f.add("ruling", {
        subject: "review:plan-work.plan:R1-F001",
        ruling: "accepted",
        fix: "proposed",
        rationale: "Fixed",
      });
      fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const callResult4 = await f.call();

      assert.equal(callResult4.exit, 0);
      assert.deepEqual(targetSlots(readRound(f, 2)), everyTarget);
      assert.match(readRound(f, 2).scope, /^Re-review round 2 \(full\)/u);
      assert.equal(readRound(f, 2).mode, "rereview");
    } finally {
      f.cleanup();
    }
  }
});

test("roster: an accepted MUST past the round cap keeps every target", async () => {
  const f = await fixture();

  try {
    let step = 0;
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.delegate = () =>
      Promise.resolve({
        outcome: {
          status: "ok",
          // A SHOULD first keeps round 2 clear of a MUST-recurrence step-back.
          text: report(
            "§ Work",
            `Defect ${step}`,
            step === 1 ? "SHOULD" : "MUST"
          ),
          sessionId: null,
        },
        invocations: [],
      });

    const round = async () => {
      step += 1;
      const callResult5 = await f.call();

      assert.equal(callResult5.exit, 0);
      await f.add("ruling", {
        subject: `review:plan-work.plan:R${step}-F001`,
        ruling: "accepted",
        fix: "proposed",
        rationale: "Resolution",
      });
      fs.appendFileSync(f.plan, `\n## Fix ${step}\nChanged.\n`);
    };

    await round();
    const everyTarget = targetSlots(readRound(f, 1));
    await round();
    const callResult6 = await f.call();

    assert.equal(callResult6.exit, 0);
    assert.deepEqual(targetSlots(readRound(f, 3)), everyTarget);
  } finally {
    f.cleanup();
  }
});

test("roster: a Round-2 accepted SHOULD below cap1 keeps every target", async () => {
  // Round 2 raises and accepts a SHOULD; only the saved cap decides whether Round 3 runs.
  for (const cap of [3, 2]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const f = await fixture();

    try {
      const file = path.join(f.deps.skillRoot, "config.jsonc");
      // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
      const config = JSON.parse(fs.readFileSync(file, "utf-8"));

      // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      config.phases["plan-review"].rounds.medium = cap;
      fs.writeFileSync(file, JSON.stringify(config));
      let step = 0;
      // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
      f.deps.delegate = () =>
        Promise.resolve({
          outcome: {
            status: "ok",
            text: report("§ Work", `Defect ${step}`, "SHOULD"),
            sessionId: null,
          },
          invocations: [],
        });

      for (step = 1; step <= 2; step += 1) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        const ran = await f.call();

        assert.equal(ran.exit, 0);
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        await f.add("ruling", {
          subject: `review:plan-work.plan:R${step}-F001`,
          ruling: "accepted",
          fix: "proposed",
          rationale: "Resolution",
        });
        fs.appendFileSync(
          f.plan,
          `
## Fix ${step}
Changed.
`
        );
      }

      if (cap === 3) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        const third = await f.call();

        assert.equal(third.exit, 0);

        assert.deepEqual(
          targetSlots(readRound(f, 3)),
          targetSlots(readRound(f, 1))
        );

        assert.match(readRound(f, 3).scope, /^Re-review round 3 \(full\)/u);
      } else {
        assert.equal(
          admission(f.session, foldLedger(f.session), "plan-work.plan").budget
            .state,
          "optional"
        );
      }
    } finally {
      f.cleanup();
    }
  }
});

test("roster: a narrowed round keeps the source slot of a pending rejection", async () => {
  const f = await fixture();

  try {
    let phase = "finding";
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.delegate = (platform, request) => {
      const ids = [
        ...fs
          .readFileSync(request.promptPath, "utf-8")
          .matchAll(/Request ID: `(?<g1>[^`]+)`/gu),
      ].map((match) => defined(match[1]));

      if (phase === "finding" && platform === "agy") {
        return Promise.resolve({
          outcome: {
            status: "ok",
            text: report(
              "§ Work",
              "Concurrent writes overwrite captured results",
              "MUST"
            ),
            resume: null,
            sessionId: null,
          },
          invocations: [],
        });
      }

      return Promise.resolve({
        outcome: {
          status: "ok",
          text: JSON.stringify({
            status: "CLEAN",
            findings: [],
            confirmations: ids.map((requestId) => ({
              requestId,
              decision: "agree",
              rationale: "Checked the captured isolation",
            })),
          }),
          resume: null,
          sessionId: null,
        },
        invocations: [],
      });
    };

    const callResult7 = await f.call();

    assert.equal(callResult7.exit, 0);

    const source = defined(
      defined(
        narrow(
          f.read(1, "findings.json"),
          withFields({
            findings: listOf(withFields({ sources: listOf(text) })),
          })
        ).findings[0]
      ).sources[0]
    );

    assert.equal(
      narrow(
        f.read(1, "round.json"),
        withFields({
          roster: listOf(withFields({ slot: text, platform: text })),
        })
      ).roster.find((slot) => slot.slot === source)?.platform,
      "agy"
    );
    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F001",
      ruling: "rejected",
      rationale: "The captured implementation prevents this",
    });
    phase = "rejection";
    const callResult8 = await f.call();

    assert.equal(callResult8.exit, 0);
    assert.ok(targetSlots(readRound(f, 2)).includes(source));
  } finally {
    f.cleanup();
  }
});

// SECTION: Corrected severity governs rounds

const findingsDelegate =
  // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
  (severity: "MUST" | "SHOULD", counter: { step: number }) => async () => ({
    outcome: {
      status: "ok" as const,
      text: report("§ Work", `Defect ${counter.step}`, severity),
      sessionId: null,
    },
    invocations: [],
  });

const settledRowsShown = async (raise: boolean) => {
  const f = await fixture();

  try {
    let phase = "finding";
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.delegate = (platform, request, mode) => {
      f.launches.push({ platform, request, mode });

      const ids = [
        ...fs
          .readFileSync(request.promptPath, "utf-8")
          .matchAll(/Request ID: `(?<g2>[^`]+)`/gu),
      ].map((match) => defined(match[1]));

      if (phase === "finding" && platform === "agy") {
        return Promise.resolve({
          outcome: {
            status: "ok",
            text: report("§ Work", "Retries are unbounded", "SHOULD"),
            sessionId: null,
          },
          invocations: [],
        });
      }

      return Promise.resolve({
        outcome: {
          status: "ok",
          text: JSON.stringify({
            status: "CLEAN",
            findings: [],
            confirmations: ids.map((requestId) => ({
              requestId,
              decision: "agree",
              rationale: "Checked the captured isolation",
            })),
          }),
          resume: null,
          sessionId: null,
        },
        invocations: [],
      });
    };

    const callResult16 = await f.call();

    assert.equal(callResult16.exit, 0);

    if (raise) {
      await correct(f, "R1-F001", "must");
    }

    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F001",
      ruling: "rejected",
      rationale: "The captured implementation bounds the retries",
    });
    phase = "rejection";
    f.launches.length = 0;
    const callResult17 = await f.call();

    assert.equal(callResult17.exit, 0);

    return promptsOf(f).some((prompt) =>
      prompt.includes("### Settled in earlier rounds")
    );
  } finally {
    f.cleanup();
  }
};

const rejectionStatesFor = (
  stored: "MUST" | "SHOULD",
  chain: readonly ("must" | "should" | "rejected")[]
) => {
  const finding = {
    id: "R1-F001",
    severity: stored,
    impact: stored === "MUST" ? ("blocks" as const) : ("degrades" as const),
    trigger: "realistic" as const,
    category: "correctness" as const,
    sources: ["reviewer"],
    scope: "in" as const,
    origin: "original" as const,
    defect: "Defect",
    locus: "§ Work",
    proposedFix: "Fix",
  };

  const round: Parameters<typeof rejectionState>[0][number] = {
    review: "plan-work.plan",
    metadata: {
      round: 1,
      generation: 1,
      cap: 1,
      mode: "full",
      startSeq: 0,
      target: { base: "a".repeat(40), head: "b".repeat(40) },
      spec: { path: "spec", hash: `sha256:${"a".repeat(64)}` },
      roster: [
        {
          slot: "reviewer",
          platform: "codex",
          index: 0,
          native: false,
          reserve: false,
        },
      ],
    },
    findings: { findings: [finding] },
  };

  const rulings = chain.map((step, index) => ({
    kind: "ruling" as const,
    seq: index + 1,
    key: `k${index}`,
    at: "",
    by: "orchestrator",
    data: {
      subject: "review:plan-work.plan:R1-F001",
      ...(step === "rejected"
        ? { ruling: "rejected", rationale: `Ruling ${index}` }
        : { ruling: "accepted", ...CORRECTIONS[step] }),
    },
  }));

  return rejectionState([round], rulings, []);
};

test("corrected finding severity governs roster, continuation, snapshot and confirmation", async () => {
  for (const plainRulingAfter of [false, true]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const f = await fixture();

    try {
      f.deps.delegate = findingsDelegate("MUST", { step: 1 });
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const callResult9 = await f.call();

      assert.equal(callResult9.exit, 0);
      const [first] = targetSlots(readRound(f, 1));
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await correct(f, "R1-F001", "consider");

      if (plainRulingAfter) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        await f.add("ruling", {
          subject: "review:plan-work.plan:R1-F001",
          ruling: "accepted",
          fix: "proposed",
          rationale: "Applied the fix",
        });
      }

      fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const callResult10 = await f.call();

      assert.equal(callResult10.exit, 0);
      assert.deepEqual(targetSlots(readRound(f, 2)), [first]);
    } finally {
      f.cleanup();
    }
  }

  // oxlint-disable-next-line eslint/no-lone-blocks -- scoped block keeps fixture bindings isolated
  {
    // MUST downgraded to SHOULD still earns continuation past cap
    {
      const f = await fixture();

      try {
        const counter = { step: 0 };
        f.deps.delegate = findingsDelegate("MUST", counter);

        for (const id of ["R1-F001", "R2-F001"]) {
          counter.step += 1;
          // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
          const callResult11 = await f.call();

          assert.equal(callResult11.exit, 0);

          if (id === "R2-F001") {
            // Round 2 repeats the gating MUST of round 1 on one unit, so it needs its step-back outcome first.
            // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
            await f.add("ruling", outcomeRuling("patch", 2));
          }

          // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
          await correct(f, id, "should");
          fs.appendFileSync(f.plan, `\n## Fix ${counter.step}\nChanged.\n`);
        }

        const continued = await f.call();
        assert.equal(continued.exit, 0);
      } finally {
        f.cleanup();
      }
    }

    // SHOULD raised to MUST earns continuation and a full roster past the cap
    {
      const f = await fixture();

      try {
        const counter = { step: 0 };
        f.deps.delegate = findingsDelegate("SHOULD", counter);
        let everyTarget: string[] = [];

        for (const id of ["R1-F001", "R2-F001"]) {
          counter.step += 1;
          // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
          const callResult12 = await f.call();

          assert.equal(callResult12.exit, 0);

          if (id === "R1-F001") {
            everyTarget = targetSlots(readRound(f, 1));
          }

          // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
          await correct(f, id, "must");
          fs.appendFileSync(f.plan, `\n## Fix ${counter.step}\nChanged.\n`);
        }

        const callResult13 = await f.call();
        assert.equal(callResult13.exit, 0);
        assert.deepEqual(targetSlots(readRound(f, 3)), everyTarget);
      } finally {
        f.cleanup();
      }
    }
  }

  // the ruling snapshot lists a finding at its higher stored or corrected severity
  // oxlint-disable-next-line eslint/no-lone-blocks -- scoped block keeps fixture bindings isolated
  {
    for (const [stored, to] of [
      ["SHOULD", "must"],
      ["MUST", "should"],
    ] as const) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const f = await fixture();

      try {
        f.deps.delegate = findingsDelegate(stored, { step: 1 });
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        const callResult14 = await f.call();

        assert.equal(callResult14.exit, 0);
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        const ruling = await correct(f, "R1-F001", to);
        fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        const callResult15 = await f.call();

        assert.equal(callResult15.exit, 0);
        assert.equal(
          readRound(f, 2).rulingSnapshot,
          JSON.stringify([["R1-F001", ruling.seq]])
        );
      } finally {
        f.cleanup();
      }
    }
  }

  assert.equal(await settledRowsShown(false), true);
  assert.equal(await settledRowsShown(true), false);

  assert.equal(rejectionStatesFor("MUST", ["should", "rejected"]).length, 1);
  assert.equal(rejectionStatesFor("SHOULD", ["must", "rejected"]).length, 1);
  assert.equal(
    rejectionStatesFor("SHOULD", ["must", "should", "rejected"]).length,
    0
  );
  assert.equal(rejectionStatesFor("SHOULD", ["rejected"]).length, 0);
  assert.equal(rejectionStatesFor("MUST", ["rejected"]).length, 1);
});

// SECTION: Refuted ratings reach confirmations, settled rows and snapshots

const refutedFinding = {
  id: "R1-F001",
  severity: "MUST" as const,
  impact: "blocks" as const,
  trigger: "realistic" as const,
  category: "correctness" as const,
  sources: ["reviewer"],
  scope: "in" as const,
  origin: "original" as const,
  defect: "Defect",
  locus: "§ Work",
  proposedFix: "Fix",
};

type RulingStep = Omit<LedgerRecord<"ruling">["data"], "subject">;

const refutedRulings = (
  ...steps: readonly RulingStep[]
): Parameters<typeof rejectionState>[1] =>
  steps.map((data, index) => ({
    kind: "ruling",
    seq: index + 1,
    key: `k${index}`,
    at: "",
    by: "orchestrator",
    data: { subject: "review:plan-work.plan:R1-F001", ...data },
  }));

const refutedRound = (): Parameters<typeof rejectionState>[0][number] => ({
  review: "plan-work.plan",
  metadata: {
    round: 1,
    generation: 1,
    cap: 1,
    mode: "full",
    startSeq: 0,
    target: { base: "a".repeat(40), head: "b".repeat(40) },
    spec: { path: "spec", hash: `sha256:${"a".repeat(64)}` },
    roster: [
      {
        slot: "reviewer",
        platform: "codex",
        index: 0,
        native: false,
        reserve: false,
      },
    ],
  },
  findings: { findings: [refutedFinding] },
});

const requestFor = (...steps: RulingStep[]) =>
  defined(rejectionState([refutedRound()], refutedRulings(...steps), [])[0])
    .request;

const snapshot = (...steps: RulingStep[]) =>
  reviewRulingSnapshot(
    "plan-work.plan",
    [refutedRound().findings],
    refutedRulings(...steps)
  );

test("confirmation request carries the refuted rating only when a ruling changed it", () => {
  const rejected = { ruling: "rejected", rationale: "Bounded by the guard" };

  const plain = requestFor(rejected);
  assert.equal(plain.rating, undefined);

  // A downgrade of one dimension on a rejection keeps the MUST request and records the host rating.
  assert.deepEqual(requestFor({ ...rejected, impact: "degrades" }).rating, {
    impact: "degrades",
    trigger: "realistic",
    severity: "SHOULD",
  });
  assert.deepEqual(requestFor({ ...rejected, trigger: "contrived" }).rating, {
    impact: "blocks",
    trigger: "contrived",
    severity: "SHOULD",
  });

  // A refuted rating leaves the request identity unchanged for the same ruling.
  assert.equal(
    requestFor({ ...rejected, impact: "minor", trigger: "contrived" })
      .requestId,
    plain.requestId
  );
});

test("round ruling snapshot changes on a trigger-only override of a deferred MUST", () => {
  const deferred = { ruling: "deferred", rationale: "Later" };

  assert.equal(snapshot(deferred), JSON.stringify([["R1-F001", 0]]));
  assert.equal(
    snapshot(deferred, { ...deferred, trigger: "contrived" }),
    JSON.stringify([["R1-F001", 2]])
  );
});

test("settled rows of a re-review carry the refuted rating", async () => {
  const f = await fixture();

  try {
    f.deps.delegate = async (platform, request, mode) => {
      await Promise.resolve();
      f.launches.push({ platform, request, mode });

      return {
        outcome: {
          status: "ok",
          text:
            platform === "agy" ? report("§ Work", "Retries", "SHOULD") : CLEAN,
          sessionId: null,
        },
        invocations: [],
      };
    };

    const first = await f.call();
    assert.equal(first.exit, 0);
    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F001",
      ruling: "accepted",
      fix: "proposed",
      trigger: "contrived",
      rationale: "Only a hand-edited input reaches the retry",
    });
    fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
    f.launches.length = 0;
    const second = await f.call();
    assert.equal(second.exit, 0);

    assert.ok(
      promptsOf(f).some((prompt) =>
        prompt.includes(
          "— accepted (new): Only a hand-edited input reaches the retry [rating: degrades/contrived (CONSIDER)]"
        )
      )
    );
  } finally {
    f.cleanup();
  }
});

// SECTION: Loose-locus findings

const LOOSE = "A – T5 – Fix skill";

test("round keeps loose-locus findings listed, counted and unlinked", async () => {
  for (const kind of ["plan", "code"] as const) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const f = await fixture();

    try {
      const valid = kind === "plan" ? "§ Work" : "src/a.ts:L3";
      f.deps.delegate = oneReviewerDelegate(
        replyOf(
          [LOOSE, "Naming drifts here", "CONSIDER"],
          [valid, "Retries never stop", "MUST"],
          [LOOSE, "Writes get lost", "MUST"]
        )
      );

      if (kind === "code") {
        rangeGit(
          f,
          { feature: "feature-1" },
          { "main-id..feature-1": ["src/a.ts"] }
        );
      }

      const result =
        kind === "plan"
          ? // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
            await f.call()
          : // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
            await f.call("code", "main..feature", "low");

      assert.equal(result.exit, 0);
      const marked = `unresolved-locus: ${LOOSE}`;

      const resultValue = narrow(
        result.value,
        withFields({
          path: text,
          unresolvedLoci: listOf(withFields({ id: text, locus: text })),
        })
      );

      assert.deepEqual(resultValue.unresolvedLoci, [
        { id: "R1-F003", locus: marked },
        { id: "R1-F001", locus: marked },
      ]);
      assert.match(result.output.summary, /, 2 unresolved loci/u);
      assert.ok(
        result.output.summary.includes(
          `first 3: R1-F003 MUST: ${
            marked
          } — Writes get lost; R1-F001 CONSIDER: ${
            marked
          } — Naming drifts here; R1-F002 MUST: Retries never stop`
        ),
        result.output.summary
      );

      const roundDir = path.dirname(resultValue.path);

      const saved = readJson(
        resultValue.path,
        withFields({
          findings: listOf(withFields({ id: text, locus: text, scope: text })),
          clusters: listOf(withFields({ findings: listOf(text) })),
          failed: listOf(jsonObject),
        })
      );

      assert.deepEqual(
        saved.findings.map((finding) => [
          finding.id,
          finding.locus,
          finding.scope,
        ]),
        [
          ["R1-F001", marked, "in"],
          ["R1-F002", valid, "in"],
          ["R1-F003", marked, "in"],
        ]
      );
      assert.deepEqual(
        saved.clusters.flatMap((cluster) => cluster.findings).toSorted(),
        ["R1-F001", "R1-F002", "R1-F003"]
      );
      assert.deepEqual(saved.failed, []);

      const { roster } = readJson(
        path.join(roundDir, "round.json"),
        withFields({
          roster: listOf(withFields({ slot: text, reserve: flag })),
        })
      );

      for (const { slot } of roster.filter((entry) => !entry.reserve)) {
        assert.equal(
          JSON.parse(
            fs.readFileSync(
              path.join(roundDir, "gen-1/slots", `${slot}.json`),
              "utf-8"
            )
            // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
          ).state,
          "done",
          slot
        );
      }
    } finally {
      f.cleanup();
    }
  }

  // all six past the summary bound
  {
    const f = await fixture();

    try {
      f.deps.delegate = oneReviewerDelegate(
        replyOf(
          ...Array.from(
            { length: 6 },
            (_, index) =>
              [`loose ${index}`, `Defect number ${index}`, "SHOULD"] as const
          )
        )
      );
      const result = await f.call();
      assert.equal(result.exit, 0);
      assert.deepEqual(
        narrow(
          result.value,
          withFields({ unresolvedLoci: listOf(withFields({ locus: text })) })
        ).unresolvedLoci.map((entry) => entry.locus),
        Array.from(
          { length: 6 },
          (_, index) => `unresolved-locus: loose ${index}`
        )
      );
      assert.match(result.output.summary, /, 6 unresolved loci/u);
      assert.match(result.output.summary, /\+1 more in result/u);
    } finally {
      f.cleanup();
    }
  }

  // a repeat in a later round links to no earlier finding
  {
    const f = await fixture();

    try {
      f.deps.delegate = oneReviewerDelegate(
        replyOf([LOOSE, "Writes get lost", "SHOULD"])
      );
      const callResult19 = await f.call();

      assert.equal(callResult19.exit, 0);
      await f.add("ruling", {
        subject: "review:plan-work.plan:R1-F001",
        ruling: "accepted",
        fix: "proposed",
        rationale: "Fixed",
      });
      fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
      const second = await f.call();
      assert.equal(second.exit, 0);

      // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
      const [finding] = JSON.parse(
        fs.readFileSync(
          narrow(second.value, withFields({ path: text })).path,
          "utf-8"
        )
        // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      ).findings;

      // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      assert.equal(finding.recurrence, undefined);
      // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      assert.equal(finding.unresolved, undefined);
    } finally {
      f.cleanup();
    }
  }
});

test("confirmation: a reply keyed by the finding ID closes the stored hash request", async () => {
  const f = await fixture();

  try {
    roomy(f);
    let phase = "finding";

    script(f, (platform, prompt) =>
      phase === "finding" && platform === "agy"
        ? replyOf([
            "§ Work",
            "Concurrent writes overwrite captured results",
            "MUST",
          ])
        : JSON.stringify({
            status: "CLEAN",
            findings: [],
            confirmations: prompt.includes("Request ID: `R1-F001`")
              ? [
                  {
                    requestId: "R1-F001",
                    decision: "agree",
                    rationale: "Checked the captured isolation",
                  },
                ]
              : [],
          })
    );
    const first = await f.call();
    assert.equal(first.exit, 0);
    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F001",
      ruling: "rejected",
      rationale: "The captured implementation prevents this",
    });
    phase = "confirm";
    const second = await f.call();
    assert.equal(second.exit, 0);

    const stored = narrow(
      f.read(2, "round.json"),
      withFields({ requests: listOf(withFields({ requestId: text })) })
    ).requests;

    const recorded = narrow(
      f.read(2, "findings.json"),
      withFields({
        confirmations: listOf(withFields({ requestId: text, decision: text })),
      })
    ).confirmations;

    assert.equal(stored.length, 1);
    assert.match(defined(stored[0]).requestId, /^[a-f0-9]{64}$/u);
    assert.deepEqual(recorded, [
      { ...defined(recorded[0]), requestId: defined(stored[0]).requestId },
    ]);
    assert.equal(defined(recorded[0]).decision, "agree");

    // The loader re-parses the saved reply: the rejection stays closed, so no later prompt assigns it again.
    const before = f.launches.length;
    const third = await f.call();
    assert.equal(third.exit, 0);
    assert.ok(
      promptsOf(f)
        .slice(before)
        .every((prompt) => !prompt.includes("Request ID:"))
    );
  } finally {
    f.cleanup();
  }
});

// SECTION: Reviewed spec snapshot

test("spec snapshot: round directory holds the captured spec text for a plan round and no temporary file", async () => {
  const f = await fixture();

  const callResult49 = await f.call();

  try {
    assert.equal(callResult49.exit, 0);
    const roundDir = path.join(f.directory, "round-1");
    assert.equal(
      fs.readFileSync(path.join(roundDir, "spec.snapshot.md"), "utf-8"),
      fs.readFileSync(f.spec, "utf-8")
    );
    assert.deepEqual(
      fs.readdirSync(roundDir).filter((name) => name.endsWith(".tmp")),
      []
    );
  } finally {
    f.cleanup();
  }
});

test("spec snapshot: a failed snapshot write does not refuse the round", async () => {
  const f = await fixture();
  const obstacle = path.join(f.directory, "round-1", "spec.snapshot.md");

  try {
    // A directory in place of the file makes the write fail.
    fs.mkdirSync(obstacle, { recursive: true });
    const result = await f.call();
    assert.equal(result.exit, 0, JSON.stringify(result.output));
    assert.ok(fs.statSync(obstacle).isDirectory());
  } finally {
    f.cleanup();
  }
});

// SECTION: Lint gate on new and superseded rounds

test("review run refuses lint errors on a new plan or design round before any snapshot or launch", async () => {
  const f = await fixture();

  try {
    fs.writeFileSync(f.plan, "# Work\n## Work\nNo task map.\n");

    const plan = await f.call("plan", f.plan);
    assert.equal(plan.exit, 4);
    assert.equal(plan.output.reason, "lint-errors");
    assert.match(plan.output.summary, /task-map/u);
    assert.equal(f.launches.length, 0);
    // NOTE: the empty round directory predates the gate; snapshots and the round record must be absent.
    assert.deepEqual(treeSnapshot(f.directory), { "round-1": "" });

    const design = f.artifact(
      "strategy.design.md",
      "# Strategy\n## Boundaries\nA boundary.\n"
    );

    const designRefused = await f.call("design", design);
    assert.equal(designRefused.exit, 4);
    assert.equal(designRefused.output.reason, "lint-errors");
    assert.match(designRefused.output.summary, /missing-section/u);
    assert.equal(f.launches.length, 0);

    assert.deepEqual(
      treeSnapshot(
        path.join(f.session, ".state/reviews/design-strategy.design")
      ),
      { "round-1": "" }
    );

    fs.writeFileSync(f.plan, planSource());
    const clean = await f.call("plan", f.plan);
    assert.equal(clean.exit, 0, JSON.stringify(clean.output));
  } finally {
    f.cleanup();
  }
});

test("review run refuses lint errors on a superseded plan round and keeps the round generation", async () => {
  const f = await fixture();

  try {
    f.deps.delegate = async (platform, request, mode) => {
      await Promise.resolve();
      f.launches.push({ platform, request, mode });
      fs.writeFileSync(f.plan, "# Work\n## Work\nNo task map.\n");

      return {
        outcome: { status: "ok", text: CLEAN, sessionId: null },
        invocations: [],
      };
    };

    const superseded = await f.call("plan", f.plan);
    assert.equal(superseded.exit, 4);
    assert.equal(superseded.output.reason, "lint-errors");
    assert.match(superseded.output.summary, /task-map/u);

    assert.equal(
      narrow(f.read(1, "round.json"), withFields({ generation: numeric }))
        .generation,
      1
    );
  } finally {
    f.cleanup();
  }
});

// SECTION: Rulings file

test("review run writes no rulings file and advertises none for a clean round", async () => {
  const clean = await fixture();

  try {
    script(clean, () => CLEAN);
    const result = await clean.call();
    assert.equal(result.exit, 0, JSON.stringify(result.output));

    assert.equal(
      fs.existsSync(path.join(clean.directory, "round-1", "rulings.json")),
      false
    );
    assert.equal(
      fs.existsSync(path.join(clean.directory, "round-1", "findings.md")),
      true
    );
    assert.doesNotMatch(result.output.summary, /rulings/u);
    assert.equal(
      Object.hasOwn(narrow(result.value, jsonObject), "rulingsFile"),
      false
    );
  } finally {
    clean.cleanup();
  }
});

// SECTION: completed rounds of one review

const seedStoredRound = (
  f: RoundFixture,
  review: string,
  round: number,
  { generation = 1, mode = "full", done = true } = {}
) => {
  saveRound(f.session, review, round, {
    metadata: {
      generation,
      startSeq: 0,
      target: { base: "a".repeat(40), head: String(round).repeat(40) },
      mode,
    },
    slots: [{ slot: "reviewer", state: done ? "done" : "failed" }],
    findings: [],
  });
};

test("completed rounds read the named review and read each round's own generation", async () => {
  const f = await fixture();

  try {
    seedStoredRound(f, "code-integration", 1);
    seedStoredRound(f, "code-worktree-abc", 1, { generation: 2 });

    const integration = completedReviewRounds(f.session);

    const other = completedReviewRounds(f.session, {
      review: "code-worktree-abc",
    });

    assert.deepEqual(
      integration.map(({ round, done }) => ({ round, done })),
      [{ round: 1, done: true }]
    );
    assert.deepEqual(
      other.map(({ round, done, head }) => ({ round, done, head })),
      [{ round: 1, done: true, head: "1".repeat(40) }]
    );
  } finally {
    f.cleanup();
  }
});

test("the reviewed round is the last done round that is not confirmation-only", async () => {
  const f = await fixture();

  try {
    assert.equal(reviewedRound([]), undefined);

    seedStoredRound(f, "code-integration", 1);
    seedStoredRound(f, "code-integration", 2, { done: false });
    seedStoredRound(f, "code-integration", 3, { mode: "confirmation" });

    const rounds = completedReviewRounds(f.session);

    assert.equal(rounds.length, 3);
    assert.equal(reviewedRound(rounds)?.round, 1);

    seedStoredRound(f, "code-integration", 4, { generation: 2 });

    const latest = defined(reviewedRound(completedReviewRounds(f.session)));

    assert.equal(latest.round, 4);
  } finally {
    f.cleanup();
  }
});

// SECTION: Summary bound

test("round summary keeps the whole review ID until the byte cap leaves no room, then clips it to 40 bytes", async () => {
  for (const [length, whole] of [
    [400, true],
    [1200, false],
  ] as const) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const f = await fixture();

    try {
      roomy(f);
      const target = `main..${"f".repeat(length)}`;

      // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
      f.deps.run = (argv) => {
        if (argv[1] === "rev-parse") {
          return Promise.resolve({
            exit: 0,
            stdout: argv.at(-1) === "main^{commit}" ? "main-id" : "head-id",
            stderr: "",
          });
        }

        return Promise.resolve({
          exit: 0,
          stdout: argv[1] === "diff" ? "src/a.ts\0" : "",
          stderr: "",
        });
      };

      script(f, () => CLEAN);
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const result = await f.call("code", target, "low");
      assert.equal(result.exit, 0, JSON.stringify(result.output));
      const { review } = narrow(result.value, withFields({ review: text }));
      const { summary } = result.output;

      assert.ok(bytes(summary) <= 2048);
      assert.equal(
        summary.includes(`review ${review} round`),
        whole,
        String(length)
      );

      if (whole) {
        // Between the old 1,021 B threshold and the byte cap the ID stays whole.
        assert.ok(bytes(summary) > 1021, String(bytes(summary)));
      }
    } finally {
      f.cleanup();
    }
  }
});

// SECTION: Native-only prompt and stored round of an earlier version

const nativeOnlyHost = (f: RoundFixture) => {
  fs.writeFileSync(
    path.join(f.deps.skillRoot, "config.jsonc"),
    JSON.stringify({
      reasoning: {
        codex: {
          nativeSubagentsOnly: true,
          targets: [{ low: { model: "native", effort: "high" } }],
        },
      },
      phases: {
        "plan-review": {
          targets: { low: 0, medium: 1 },
          rounds: { low: 0, medium: 2 },
        },
      },
    })
  );
  f.caller.host = "codex";
};

const nativeSlot = (result: { value: unknown }) =>
  defined(
    narrow(
      result.value,
      withFields({
        pending: listOf(withFields({ promptPath: text, replyPath: text })),
      })
    ).pending[0]
  );

test("a native-only review prompt holds the safety scope, one reply-file exception and the read-only sentence, and forbids no write the exception allows", async () => {
  const f = await fixture();

  try {
    nativeOnlyHost(f);
    const pending = await f.call();
    assert.equal(pending.output.reason, "native-pending");
    const slot = nativeSlot(pending);
    const prompt = fs.readFileSync(slot.promptPath, "utf-8");
    const exception = prompt.indexOf("[REPLY FILE EXCEPTION]");

    assert.ok(prompt.startsWith(GUARDRAIL_HEADER));
    assert.match(prompt, /\[SESSION ARTIFACTS\]/u);
    assert.equal(prompt.split("[REPLY FILE EXCEPTION]").length, 2);
    assert.ok(prompt.includes(`\`${slot.replyPath}\``));
    assert.equal(prompt.split(READ_ONLY).length, 2);
    assert.ok(prompt.indexOf(READ_ONLY) < exception);
    assert.doesNotMatch(prompt, /Edit no files|Do not edit|write the ledger/iu);
  } finally {
    f.cleanup();
  }
});

test("a review round passes its wrap-up policy to the voices and saves their records in findings.json", async () => {
  const f = await fixture();

  try {
    script(f, () => CLEAN);
    const reply = f.deps.delegate;

    // eslint-disable-next-line typescript/promise-function-async -- forwards the scripted Promise
    f.deps.delegate = (platform, request, mode) => {
      request.softWrapUp?.onOutcome({ state: "triggered" });

      return reply(platform, request, mode);
    };

    const result = await f.call();
    assert.equal(result.exit, 0);

    assert.ok(f.launches.every(({ request }) => request.softWrapUp));

    const { wrapUps } = narrow(
      f.read(1, "findings.json"),
      withFields({
        wrapUps: dictionaryOf(
          listOf(withFields({ state: literal("triggered") }))
        ),
      })
    );

    assert.deepEqual(
      Object.keys(wrapUps).toSorted(),
      targetSlots(readRound(f, 1)).toSorted()
    );
    assert.ok(Object.values(wrapUps).every((records) => records.length === 1));
  } finally {
    f.cleanup();
  }
});

const lintValue = (result: { output: { path?: string | null } }) =>
  readJson(
    defined(result.output.path),
    withFields({ lintWarnings: optional(listOf(text)) })
  );

test("review run returns every lint warning with the round that it starts or supersedes, native-pending included", async () => {
  for (const native of [false, true]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const f = await fixture();

    try {
      if (native) {
        f.config(true);
        f.deps.liveness = {};
        f.caller.host = "codex";
      }

      fs.writeFileSync(f.plan, cleanPlan());
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const clean = await f.call("plan", f.plan);

      assert.equal(lintValue(clean).lintWarnings, undefined);

      fs.writeFileSync(f.plan, warnedPlan());
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      const moved = await f.call("plan", f.plan);
      const lines = defined(lintValue(moved).lintWarnings);

      assert.equal(moved.exit, native ? 4 : 0, moved.output.summary);
      assert.equal(lines.length, 2);

      for (const code of ["missing-seams", "missing-section"]) {
        assert.ok(lines.some((line) => line.includes(` ${code}: `)));
        assert.ok(moved.output.summary.includes(code), code);
      }
    } finally {
      f.cleanup();
    }
  }
});

test("a malformed findings file refuses the next round as review-corrupt", async () => {
  const f = await fixture();

  try {
    const first = await f.call();
    assert.equal(first.exit, 0);

    const file = path.join(f.directory, "round-1", "findings.json");
    fs.writeFileSync(file, "{");

    const refused = await f.call();

    assert.equal(refused.exit, 2);
    assert.equal(refused.output.reason, "review-corrupt");
  } finally {
    f.cleanup();
  }
});
