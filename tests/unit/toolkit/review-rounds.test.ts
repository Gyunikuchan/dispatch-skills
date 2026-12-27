import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { GUARDRAIL_HEADER } from "../../../skills/dispatch/scripts/platforms/sensitive-paths.ts";
import { rejectionState } from "../../../skills/dispatch/scripts/toolkit/confirmations.ts";
import type { LedgerRecord } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import {
  completedReviewRounds,
  reviewedRound,
  reviewRulingSnapshot,
} from "../../../skills/dispatch/scripts/toolkit/review-state.ts";
import type { RoundFinding } from "../../../skills/dispatch/scripts/toolkit/review-state.ts";
import { cleanPlan, warnedPlan } from "../../helpers/artifacts.ts";
import {
  anything,
  defined,
  dictionaryOf,
  flag,
  jsonObject,
  listOf,
  literal,
  narrow,
  optional,
  readJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { scriptDelegate } from "../../helpers/reporting-delegate.ts";
import {
  CLEAN,
  fixture,
  planSource,
  report,
  treeSnapshot,
  requestIds,
  confirmReply,
  reviewConfig,
} from "../../helpers/review-fixture.ts";
import type { ReviewFixture } from "../../helpers/review-fixture.ts";
import { saveRound } from "../../helpers/review-round.ts";
import { findingsJsonOf } from "../../helpers/session-results.ts";
import {
  readRound,
  targetSlots,
  promptsOf,
  rangeGit,
  CORRECTIONS,
  outcomeRuling,
  correct,
  replyOf,
  bytes,
  roundBudget,
  oneReviewer,
} from "./helpers/review-rounds.ts";

const READ_ONLY =
  // The full, confirmation and delegate prompts hold this exact sentence once.
  "Work read-only: output only your reply; launch no subagents.";

const spillDirectory = (f: ReviewFixture) => path.join(f.directory, "spill");

test("review round passes a stableBriefPath per slot beside the review spill directory", async () => {
  const f = await fixture();

  scriptDelegate(f, () => CLEAN);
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
});

test("review round still runs when its stableBriefPath directory cannot be created", async () => {
  const f = await fixture();

  // A file at the spill path makes the directory creation fail.
  fs.mkdirSync(f.directory, { recursive: true });
  fs.writeFileSync(spillDirectory(f), "");
  scriptDelegate(f, () => CLEAN);
  const result = await f.call();
  assert.equal(result.exit, 0);
  assert.ok(f.launches.length > 0);
  assert.ok(fs.statSync(spillDirectory(f)).isFile());
});

// SECTION: Later-round roster policy

test("roster: a CONSIDER narrows the next round to the first target", async () => {
  const f = await fixture();

  scriptDelegate(f, () =>
    report("§ Work", "Naming could be clearer", "CONSIDER")
  );
  const callResult = await f.call();

  assert.equal(callResult.exit, 0);
  const [first] = targetSlots(readRound(f, 1));
  await f.add("ruling", {
    subject: "review:plan-work.plan:R1-F001",
    ruling: "deferred",
    rationale: "Later",
  });
  fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
  const callResult2 = await f.call();

  assert.equal(callResult2.exit, 0);
  assert.deepEqual(targetSlots(readRound(f, 2)), [first]);
  assert.match(readRound(f, 2).scope, /^Re-review round 2 \(narrowed\)/u);
  assert.equal(readRound(f, 1).mode, "full");
  assert.equal(readRound(f, 2).mode, "narrowed");

  await f.add("ruling", {
    subject: "review:plan-work.plan:R2-F001",
    ruling: "deferred",
    rationale: "Later",
  });

  // Past the cap nothing requires a round, so it reads the whole target with every target.
  const callResult7 = await f.call();

  assert.equal(callResult7.exit, 0);
  assert.deepEqual(targetSlots(readRound(f, 3)), targetSlots(readRound(f, 1)));
  assert.match(readRound(f, 3).scope, /^Full review/u);
  assert.equal(readRound(f, 3).mode, "full");
});

test("roster: an accepted SHOULD keeps every target in the next round", async () => {
  const f = await fixture();

  scriptDelegate(f, () => report("§ Work", "Writes get lost", "SHOULD"));
  const first = await f.call();

  assert.equal(first.exit, 0);
  await f.add("ruling", {
    subject: "review:plan-work.plan:R1-F001",
    ruling: "accepted",
    fix: "proposed",
    rationale: "Fixed",
  });
  fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
  const second = await f.call();

  assert.equal(second.exit, 0);
  assert.deepEqual(targetSlots(readRound(f, 2)), targetSlots(readRound(f, 1)));
  assert.equal(readRound(f, 2).mode, "rereview");
});

test("roster: a Round-2 accepted SHOULD below cap1 keeps every target", async () => {
  // Round 2 raises and accepts a SHOULD; only the saved cap decides whether Round 3 runs.
  for (const cap of [3, 2]) {
    const f = await fixture();

    reviewConfig(f, { plan: { rounds: cap } });
    let step = 0;
    scriptDelegate(f, () => report("§ Work", `Defect ${step}`, "SHOULD"));

    for (step = 1; step <= 2; step += 1) {
      const ran = await f.call();

      assert.equal(ran.exit, 0);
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
      const third = await f.call();

      assert.equal(third.exit, 0);

      assert.deepEqual(
        targetSlots(readRound(f, 3)),
        targetSlots(readRound(f, 1))
      );

      assert.match(readRound(f, 3).scope, /^Re-review round 3 \(full\)/u);
    } else {
      assert.equal(roundBudget(f, "plan-work.plan").state, "optional");
    }
  }
});

// SECTION: Corrected severity governs rounds

const settledRowsShown = async (raise: boolean) => {
  const f = await fixture();

  let phase = "finding";
  scriptDelegate(f, (platform, request) => {
    if (phase === "finding" && platform === "agy") {
      return report("§ Work", "Retries are unbounded", "SHOULD");
    }

    return confirmReply(requestIds(request));
  });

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
};

const refutedFinding: RoundFinding = {
  id: "R1-F001",
  severity: "MUST",
  impact: "blocks",
  trigger: "realistic",
  category: "correctness",
  sources: ["reviewer"],
  scope: "in",
  origin: "original",
  defect: "Defect",
  locus: "§ Work",
  proposedFix: "Fix",
};

type RulingStep = Omit<LedgerRecord<"ruling">["data"], "subject">;

const refutedRulings = (
  ...steps: readonly RulingStep[]
): Parameters<typeof rejectionState>[2] =>
  steps.map((data, index) => ({
    kind: "ruling",
    seq: index + 1,
    key: `k${index}`,
    at: "",
    by: "orchestrator",
    data: { subject: "review:plan-work.plan:R1-F001", ...data },
  }));

const refutedRound = (
  finding = refutedFinding
): Parameters<typeof rejectionState>[1][number] => ({
  metadata: {
    round: 1,
    cap: 1,
    startSeq: 0,
    target: { base: "a".repeat(40), head: "b".repeat(40) },
    spec: { path: "spec", hash: `sha256:${"a".repeat(64)}` },
    roster: [
      {
        slot: "reviewer",
        platform: "codex",
        native: false,
        reserve: false,
      },
    ],
  },
  findings: { findings: [finding] },
});

const rejectionStatesFor = (
  stored: "MUST" | "SHOULD",
  chain: readonly ("must" | "should" | "rejected")[]
) =>
  rejectionState(
    "plan-work.plan",
    [
      refutedRound({
        ...refutedFinding,
        severity: stored,
        impact: stored === "MUST" ? "blocks" : "degrades",
      }),
    ],
    refutedRulings(
      ...chain.map((step, index) =>
        step === "rejected"
          ? { ruling: "rejected" as const, rationale: `Ruling ${index}` }
          : { ruling: "accepted" as const, ...CORRECTIONS[step] }
      )
    ),
    []
  );

test("a MUST corrected to CONSIDER narrows the next round, also after a plain ruling", async () => {
  const f = await fixture();

  scriptDelegate(f, () => report("§ Work", "Defect 1", "MUST"));
  const first = await f.call();

  assert.equal(first.exit, 0);
  await correct(f, "R1-F001", "consider");
  await f.add("ruling", {
    subject: "review:plan-work.plan:R1-F001",
    ruling: "accepted",
    fix: "proposed",
    rationale: "Applied the fix",
  });
  fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
  const second = await f.call();

  assert.equal(second.exit, 0);
  assert.deepEqual(
    targetSlots(readRound(f, 2)),
    targetSlots(readRound(f, 1)).slice(0, 1)
  );
});

test("a MUST corrected to SHOULD still earns a continuation past the cap", async () => {
  const f = await fixture();

  let step = 0;
  scriptDelegate(f, () => report("§ Work", `Defect ${step}`, "MUST"));

  for (const id of ["R1-F001", "R2-F001"]) {
    step += 1;
    const callResult11 = await f.call();

    assert.equal(callResult11.exit, 0);

    if (id === "R2-F001") {
      // Round 2 repeats the gating MUST of round 1 on one unit, so it needs its step-back outcome first.
      await f.add("ruling", outcomeRuling("patch", 2));
    }

    await correct(f, id, "should");
    fs.appendFileSync(f.plan, `\n## Fix ${step}\nChanged.\n`);
  }

  const continued = await f.call();
  assert.equal(continued.exit, 0);
});

test("a SHOULD raised to MUST earns a continuation and a full roster past the cap", async () => {
  const f = await fixture();

  let step = 0;
  scriptDelegate(f, () => report("§ Work", `Defect ${step}`, "SHOULD"));
  let everyTarget: string[] = [];

  for (const id of ["R1-F001", "R2-F001"]) {
    step += 1;
    const callResult12 = await f.call();

    assert.equal(callResult12.exit, 0);

    if (id === "R1-F001") {
      everyTarget = targetSlots(readRound(f, 1));
    }

    await correct(f, id, "must");
    fs.appendFileSync(f.plan, `\n## Fix ${step}\nChanged.\n`);
  }

  const callResult13 = await f.call();
  assert.equal(callResult13.exit, 0);
  assert.deepEqual(targetSlots(readRound(f, 3)), everyTarget);
});

test("the ruling snapshot lists a finding at its higher stored or corrected severity", async () => {
  for (const [stored, to] of [
    ["SHOULD", "must"],
    ["MUST", "should"],
  ] as const) {
    const f = await fixture();

    scriptDelegate(f, () => report("§ Work", "Defect 1", stored));
    const callResult14 = await f.call();

    assert.equal(callResult14.exit, 0);
    const ruling = await correct(f, "R1-F001", to);
    fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
    const callResult15 = await f.call();

    assert.equal(callResult15.exit, 0);
    assert.equal(
      readRound(f, 2).rulingSnapshot,
      JSON.stringify([["R1-F001", ruling.seq]])
    );
  }
});

test("a rejected SHOULD is a settled row, and one raised to MUST first is not", async () => {
  assert.equal(await settledRowsShown(false), true);
  assert.equal(await settledRowsShown(true), false);
});

test("a rejection asks for confirmation when the stored or the last corrected severity is MUST", async () => {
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

const requestFor = (...steps: RulingStep[]) =>
  defined(
    rejectionState(
      "plan-work.plan",
      [refutedRound()],
      refutedRulings(...steps),
      []
    )[0]
  ).request;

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

  scriptDelegate(f, (platform) =>
    platform === "agy" ? report("§ Work", "Retries", "SHOULD") : CLEAN
  );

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
});

// SECTION: Loose-locus findings

const LOOSE = "A – T5 – Fix skill";

for (const kind of ["plan", "code"] as const) {
  test(`a ${kind} round keeps loose-locus findings listed and counted`, async () => {
    const f = await fixture();

    const valid = kind === "plan" ? "§ Work" : "src/a.ts:L3";
    scriptDelegate(
      f,
      oneReviewer(
        replyOf(
          [LOOSE, "Naming drifts here", "CONSIDER"],
          [valid, "Retries never stop", "MUST"],
          [LOOSE, "Writes get lost", "MUST"]
        )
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
        ? await f.call()
        : await f.call("code", "main..feature", "low");

    assert.equal(result.exit, 0);
    const marked = `unresolved-locus: ${LOOSE}`;

    const resultValue = narrow(
      result.value,
      withFields({
        counts: text,
        unresolvedLoci: listOf(withFields({ id: text, locus: text })),
      })
    );

    assert.deepEqual(resultValue.unresolvedLoci, [
      { id: "R1-F003", locus: marked },
      { id: "R1-F001", locus: marked },
    ]);
    assert.match(resultValue.counts, /, 2 unresolved loci/u);

    const findingsJson = findingsJsonOf(f.session, result.value);
    const roundDir = path.dirname(findingsJson);

    const saved = readJson(
      findingsJson,
      withFields({
        findings: listOf(withFields({ id: text, locus: text, scope: text })),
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
    assert.deepEqual(saved.failed, []);

    const { roster } = readJson(
      path.join(roundDir, "round.json"),
      withFields({
        roster: listOf(withFields({ slot: text, reserve: flag })),
      })
    );

    for (const { slot } of roster.filter((entry) => !entry.reserve)) {
      assert.equal(
        readJson(
          path.join(roundDir, "gen-1/slots", `${slot}.json`),
          withFields({ state: text })
        ).state,
        "done",
        slot
      );
    }
  });
}

test("a loose locus that repeats in a later round links to no earlier finding", async () => {
  const f = await fixture();

  scriptDelegate(f, oneReviewer(replyOf([LOOSE, "Writes get lost", "SHOULD"])));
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

  const [finding] = readJson(
    findingsJsonOf(f.session, second.value),
    withFields({
      findings: listOf(
        withFields({ recurrence: anything, unresolved: anything })
      ),
    })
  ).findings;

  assert.equal(defined(finding).recurrence, undefined);
  assert.equal(defined(finding).unresolved, undefined);
});

test("confirmation: a reply keyed by the finding ID closes the stored hash request", async () => {
  const f = await fixture();

  reviewConfig(f, { plan: { rounds: 6 } });
  let phase = "finding";

  scriptDelegate(f, (platform, request) =>
    phase === "finding" && platform === "agy"
      ? replyOf([
          "§ Work",
          "Concurrent writes overwrite captured results",
          "MUST",
        ])
      : confirmReply(requestIds(request).filter((id) => id === "R1-F001"))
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
});

// SECTION: Reviewed spec snapshot

test("spec snapshot: a failed snapshot write does not refuse the round", async () => {
  const f = await fixture();
  const obstacle = path.join(f.directory, "round-1", "spec.snapshot.md");

  // A directory in place of the file makes the write fail.
  fs.mkdirSync(obstacle, { recursive: true });
  const result = await f.call();
  assert.equal(result.exit, 0, JSON.stringify(result.output));
  assert.ok(fs.statSync(obstacle).isDirectory());
});

// SECTION: Lint gate on new and superseded rounds

test("review run refuses lint errors on a new plan or design round before any snapshot or launch", async () => {
  const f = await fixture();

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
    treeSnapshot(path.join(f.session, ".state/reviews/design-strategy.design")),
    { "round-1": "" }
  );

  fs.writeFileSync(f.plan, planSource());
  const clean = await f.call("plan", f.plan);
  assert.equal(clean.exit, 0, JSON.stringify(clean.output));
});

// SECTION: Rulings file

test("review run writes no rulings file and advertises none for a clean round", async () => {
  const clean = await fixture();

  scriptDelegate(clean, () => CLEAN);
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
});

// SECTION: completed rounds of one review

const seedStoredRound = (
  f: ReviewFixture,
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
});

test("the reviewed round is the last done round that is not confirmation-only", async () => {
  const f = await fixture();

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
});

// SECTION: Summary bound

test("round summary keeps the whole review ID until the byte cap leaves no room, then clips it to 40 bytes", async () => {
  for (const [length, whole] of [
    [400, true],
    [1200, false],
  ] as const) {
    const f = await fixture();

    reviewConfig(f, { code: { rounds: 6 } });
    const target = `main..${"f".repeat(length)}`;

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

    // Long unmatched loci push the result past the printed limit, so the summary prints.
    scriptDelegate(
      f,
      oneReviewer(
        replyOf(
          ...[1, 2, 3, 4].map(
            (i) =>
              [`§ Missing ${i} ${"x".repeat(600)}`, "Gap", "SHOULD"] as const
          )
        )
      )
    );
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
      // A bound of 1,021 B would cut the ID.
      assert.ok(bytes(summary) > 1021, String(bytes(summary)));
    }
  }
});

// SECTION: Native-only prompt and stored round of an earlier version

const nativeOnlyHost = (f: ReviewFixture) => {
  reviewConfig(f, {
    platforms: { codex: { native: ["native"] } },
    plan: { targets: 1 },
  });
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
});

test("a review round passes its wrap-up policy to the voices and saves their records in findings.json", async () => {
  const f = await fixture();

  scriptDelegate(f, (_platform, request) => {
    request.softWrapUp?.onOutcome({ state: "triggered" });

    return CLEAN;
  });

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
});

const lintValue = (result: { value: unknown }) =>
  narrow(result.value, withFields({ lintWarnings: optional(listOf(text)) }));

test("review run returns every lint warning with the round that it starts or supersedes, native-pending included", async () => {
  for (const native of [false, true]) {
    const f = await fixture();

    if (native) {
      reviewConfig(f, { platforms: { codex: { native: ["native"] } } });
      f.deps.liveness = {};
      f.caller.host = "codex";
    }

    fs.writeFileSync(f.plan, cleanPlan());
    const clean = await f.call("plan", f.plan);

    assert.equal(lintValue(clean).lintWarnings, undefined);

    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F001",
      ruling: "deferred",
      rationale: "Later",
    });
    fs.writeFileSync(f.plan, warnedPlan());
    const moved = await f.call("plan", f.plan);
    const lines = defined(lintValue(moved).lintWarnings);

    assert.equal(moved.exit, native ? 4 : 0, moved.output.summary);
    assert.equal(lines.length, 2);

    for (const code of ["missing-seams", "missing-section"]) {
      assert.ok(lines.some((line) => line.includes(` ${code}: `)));
    }
  }
});

test("a malformed findings file refuses the next round as review-corrupt", async () => {
  const f = await fixture();

  const first = await f.call();
  assert.equal(first.exit, 0);

  const file = path.join(f.directory, "round-1", "findings.json");
  fs.writeFileSync(file, "{");

  const refused = await f.call();

  assert.equal(refused.exit, 2);
  assert.equal(refused.output.reason, "review-corrupt");
});
