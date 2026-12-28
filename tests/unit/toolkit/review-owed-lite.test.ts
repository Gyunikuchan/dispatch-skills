import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { artifactHash } from "../../../skills/dispatch/scripts/toolkit/artifacts.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { nextOwedLite } from "../../../skills/dispatch/scripts/toolkit/lite-debt.ts";
import { SUMMARY_MAX_BYTES } from "../../../skills/dispatch/scripts/toolkit/output.ts";
import { appendOne } from "../../helpers/append-one.ts";
import {
  defined,
  jsonObject,
  narrow,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { recordOpened } from "../../helpers/ledger-setup.ts";
import { scriptDelegate } from "../../helpers/reporting-delegate.ts";
import {
  CLEAN,
  fixture,
  planSource,
  report,
  treeSnapshot,
} from "../../helpers/review-fixture.ts";
import type { ReviewFixture } from "../../helpers/review-fixture.ts";
import { doneSlot, saveRound } from "../../helpers/review-round.ts";
import { expectCall } from "../../helpers/session-call.ts";
import { oneReviewer, readRound, replyOf } from "./helpers/review-rounds.ts";
import {
  PLAN_REVIEW,
  answerConfirmation,
  singlePlanTarget,
  seededFinding,
  seedCompletedRound,
  seedAcceptedRound,
  rewriteRound,
  runPlan,
  runValue,
} from "./helpers/review-seeds.ts";

const durableState = (f: ReviewFixture) => ({
  ledger: foldLedger(f.session).records,
  review: treeSnapshot(f.directory),
});

const noteFile = (
  f: ReviewFixture,
  body = "kind plan; raised 1; confirmed 1; mode inline"
) => {
  const file = path.join(f.root, "note.json");

  fs.writeFileSync(
    file,
    JSON.stringify({
      kind: "note",
      by: "orchestrator",
      key: `fix-review-lite:${PLAN_REVIEW}:1:1`,
      data: { text: body },
    })
  );

  return file;
};

const hashOfPlan = (f: ReviewFixture) =>
  artifactHash("plan", fs.readFileSync(f.plan, "utf-8"));

// A SHOULD batch of a round-1 cap of 1 has no admitted round 2, so the bound plan owes its lite review. Only a run of another plan starts a round while it is owed.
const acceptedRoundOne = async (f: ReviewFixture) => {
  singlePlanTarget(f);
  await seedAcceptedRound(f, 1, "SHOULD");
  rewriteRound(f, 1, (metadata) => {
    metadata["cap"] = 1;
  });
  fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
  scriptDelegate(f, () => CLEAN);
  const other = path.join(path.dirname(f.plan), "other.plan.md");
  fs.writeFileSync(other, planSource("Another body."));

  return other;
};

test("review run reports an earlier accepted round that has no lite note as skipped", async () => {
  const f = await fixture();

  const other = await acceptedRoundOne(f);

  const result = await f.call("plan", other);
  assert.equal(result.exit, 0, JSON.stringify(result));

  const { owedLite, warning } = runValue(result);
  assert.deepEqual(owedLite, { review: PLAN_REVIEW, round: 1 });
  assert.match(
    defined(warning),
    new RegExp(
      `fix-review-lite skipped for ${PLAN_REVIEW} round 1; record a note`,
      "u"
    )
  );

  // A clean round has no findings hint to keep, so the hint names the skip and prescribes no lint run.
  const hint = defined(result.output.hint);
  assert.match(hint, new RegExp(`${PLAN_REVIEW} round 1`, "u"));
  assert.doesNotMatch(hint, /lint run/u);
});

// NOTE: the name lengths place the bare summary near 1.0 KB and near the cap, so the ~110 B owed-lite prefix fits the 2,048 B cap only for the first.
test("review run prefixes the owed-lite warning while the summary fits the byte cap and keeps the bare summary above it", async () => {
  for (const [length, prefixed] of [
    [450, true],
    [1850, false],
  ] as const) {
    const f = await fixture();

    await acceptedRoundOne(f);

    const other = path.join(
      path.dirname(f.plan),
      `${"o".repeat(length)}.plan.md`
    );

    fs.writeFileSync(other, planSource("Another body."));

    const result = await f.call("plan", other);
    assert.equal(result.exit, 0, JSON.stringify(result));

    const { summary } = result.output;
    const size = Buffer.byteLength(summary, "utf-8");

    assert.ok(size <= SUMMARY_MAX_BYTES, String(size));
    assert.equal(
      summary.startsWith("warning: fix-review-lite skipped"),
      prefixed,
      String(size)
    );
    assert.match(defined(runValue(result).warning), /fix-review-lite skipped/u);

    if (prefixed) {
      // A bound of 1,024 B would drop this prefix.
      assert.ok(size > 1024, String(size));
    }
  }
});

test("review run keeps the adjudication hint when an earlier round was skipped", async () => {
  const f = await fixture();

  const other = await acceptedRoundOne(f);
  scriptDelegate(f, () => report("§ Work", "Defect 2", "MUST"));

  const result = await f.call("plan", other);
  assert.equal(result.exit, 0, JSON.stringify(result));
  assert.deepEqual(runValue(result).owedLite, {
    review: PLAN_REVIEW,
    round: 1,
  });
  assert.match(defined(result.output.hint), /^Adjudicate findings — /u);
});

test("review run --note refuses an orchestrator note that declares mode=skipped and writes nothing", async () => {
  const f = await fixture();

  seedCompletedRound(f, 1, [seededFinding("R1-F001", "SHOULD")]);
  const before = durableState(f);

  const result = await runPlan(f, "medium", [
    "--note",
    noteFile(f, `mode=skipped; hash=${hashOfPlan(f)}; reason=Glance only`),
  ]);

  assert.equal(result.exit, 1);
  assert.equal(result.output.reason, "invalid-input");
  assert.deepEqual(durableState(f), before);
});

test("review run --note refuses an unfilled skeleton and writes nothing, then takes the filled note and clears the owed review", async () => {
  const f = await fixture();

  await acceptedRoundOne(f);
  assert.equal(await resumeReason(f), "fix-review-lite-pending");

  const before = durableState(f);

  const refused = await runPlan(f, "medium", [
    "--note",
    noteFile(f, `mode=reviewed; hash=${hashOfPlan(f)}; kind plan; raised <n>`),
  ]);

  assert.equal(refused.exit, 1);
  assert.equal(refused.output.reason, "invalid-record");
  assert.deepEqual(durableState(f), before);
  assert.equal(await resumeReason(f), "fix-review-lite-pending");

  // The zero-round level refuses the round, so only the note can clear the review.
  const noted = await runPlan(f, "low", [
    "--note",
    noteFile(f, `mode=reviewed; hash=${hashOfPlan(f)}; kind plan`),
  ]);

  assert.equal(noted.output.reason, "level-unapproved");
  assert.equal(await resumeReason(f), "approval-pending");
});

test("review run on an earlier round the brief cannot render adds a warning and no owed round", async () => {
  const f = await fixture();

  const other = await acceptedRoundOne(f);
  rewriteRound(f, 1, (metadata) => {
    metadata["spec"] = { path: "moved.spec.md", hash: "sha256:moved" };
  });

  const result = await f.call("plan", other);
  assert.equal(result.exit, 0, JSON.stringify(result));

  const { owedLite, warning } = runValue(result);
  assert.equal(owedLite, undefined);
  assert.match(
    defined(warning),
    new RegExp(`round 1 of ${PLAN_REVIEW}.*Cannot read spec moved.spec.md`, "u")
  );
});

const resumeReason = async (f: ReviewFixture) => {
  const { value } = await expectCall(f, 0, ["status", "show", "--resume"]);

  return narrow(value, withFields({ reason: text })).reason;
};

test("review run reports no owed lite review for a batch that this run re-reviews", async () => {
  const f = await fixture();

  await seedAcceptedRound(f, 1, "MUST");
  fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
  scriptDelegate(f, () => CLEAN);

  const result = await f.call();
  assert.equal(result.exit, 0, JSON.stringify(result));

  const { owedLite, warning } = runValue(result);
  assert.equal(owedLite, undefined);
  assert.equal(warning, undefined);
});

// Round 1 reports a MUST, which is rejected, and a SHOULD, which is accepted; round 2 only confirms the rejection.
const confirmedBesideAccepted = async (f: ReviewFixture) => {
  scriptDelegate(
    f,
    oneReviewer(
      replyOf(
        ["§ Work", "Writes are lost", "MUST"],
        ["§ At a Glance", "The summary names no owner", "SHOULD"]
      )
    )
  );
  const first = await f.call();
  assert.equal(first.exit, 0, JSON.stringify(first));

  for (const [id, data] of [
    ["R1-F001", { ruling: "rejected" }],
    ["R1-F002", { ruling: "accepted", fix: "proposed" }],
  ] as const) {
    await f.add("ruling", {
      subject: `review:${PLAN_REVIEW}:${id}`,
      ...data,
      rationale: "Checked the captured evidence",
    });
  }

  answerConfirmation(f);
  const second = await f.call();
  assert.equal(second.exit, 0, JSON.stringify(second));
  assert.equal(readRound(f, 2).mode, "confirmation");
};

test("an accepted SHOULD stays the reviewed round's debt after a confirmation-only round", async () => {
  const f = await fixture();

  await confirmedBesideAccepted(f);

  // The target has not moved, so the accepted finding still waits for its fix.
  const { value } = await expectCall(f, 0, ["status", "show", "--resume"]);

  assert.deepEqual(narrow(value, withFields({ reason: text })), {
    ...narrow(value, jsonObject),
    reason: "findings-pending",
    evidence: `.state/reviews/${PLAN_REVIEW}/round-1/findings.json`,
  });

  fs.appendFileSync(f.plan, "\n## Fix\nThe summary names its owner.\n");
  assert.equal(await resumeReason(f), "fix-review-lite-pending");

  const noted = await runPlan(f, "low", [
    "--note",
    noteFile(f, `mode=reviewed; hash=${hashOfPlan(f)}; kind plan`),
  ]);

  // The zero-round level refuses the round after the note is stored.
  assert.equal(noted.output.reason, "level-unapproved");
  assert.equal(await resumeReason(f), "approval-pending");
});

// SECTION: Debt of an integration with syncs and a reopening

const [BASE, CALLER, MERGE] = ["a", "b", "c"].map((id) => id.repeat(40));
const [FIX, NAMED, REVIEWED] = ["d", "e", "f"].map((id) => id.repeat(40));

const STEPS = {
  fix: { phase: "fix", commit: FIX, reason: "tweak" },
  sync: {
    phase: "synced",
    from: BASE,
    to: CALLER,
    head: REVIEWED,
    merge: MERGE,
  },
  reopen: {
    phase: "reopened",
    from: BASE,
    to: CALLER,
    head: REVIEWED,
    merge: MERGE,
    included: [],
  },
  include: {
    phase: "reopened",
    from: BASE,
    to: CALLER,
    head: REVIEWED,
    merge: MERGE,
    included: [{ commit: NAMED, reason: "asked for" }],
  },
};

const DEBTS: [steps: (keyof typeof STEPS | "round")[], owed: object][] = [
  [["fix", "sync"], { code: [FIX] }],
  [["sync", "fix"], { sync: [FIX] }],
  [["sync", "reopen", "fix"], { code: [FIX] }],
  [["reopen", "sync", "fix"], { sync: [FIX] }],
  [["sync", "include"], { code: [NAMED] }],
  [["reopen", "fix", "round"], {}],
  [["sync", "include", "fix", "round"], { code: [NAMED] }],
];

for (const [steps, expected] of DEBTS) {
  test(`light-review debt after ${steps.join(", ")} is ${JSON.stringify(Object.keys(expected))}`, async () => {
    const f = await fixture();
    let rounds = 0;

    const fullRound = () => {
      rounds += 1;
      saveRound(f.session, "code-integration", rounds, {
        metadata: {
          startSeq: foldLedger(f.session).lastSeq,
          spec: { path: f.spec, hash: "sha256:spec" },
          target: { base: BASE, head: REVIEWED },
        },
        slots: [doneSlot("reviewer")],
        findings: [],
      });
    };

    await recordOpened(f, defined(BASE));
    fullRound();

    for (const step of steps) {
      if (step === "round") {
        fullRound();
      } else {
        // oxlint-disable-next-line eslint/no-await-in-loop -- each row follows the one before it.
        await appendOne(
          f.session,
          { kind: "integrate", by: "tool", data: STEPS[step] },
          f.deps
        );
      }
    }

    const owes = () => {
      const { sync, owed } = nextOwedLite(f.session, foldLedger(f.session));

      return {
        ...(sync && { sync: sync.repairs }),
        ...(owed && { code: owed.kind === "code" && owed.commits }),
      };
    };

    assert.deepEqual(owes(), expected);
  });
}
