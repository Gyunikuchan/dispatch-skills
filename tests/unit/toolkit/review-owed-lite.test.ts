import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { artifactHash } from "../../../skills/dispatch/scripts/toolkit/artifacts.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { nextOwedLite } from "../../../skills/dispatch/scripts/toolkit/lite-debt.ts";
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
  confirmReply,
  fixture,
  requestIds,
  treeSnapshot,
} from "../../helpers/review-fixture.ts";
import type { ReviewFixture } from "../../helpers/review-fixture.ts";
import { doneSlot, saveRound } from "../../helpers/review-round.ts";
import { expectCall } from "../../helpers/session-call.ts";
import { oneReviewer, readRound, replyOf } from "./helpers/review-rounds.ts";
import {
  PLAN_REVIEW,
  answerConfirmation,
  openCeiling,
  resolveCeiling,
  seedRound,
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

const acceptedRoundOne = async (f: ReviewFixture) => {
  await seedAcceptedRound(f, 1, "SHOULD");
  fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
};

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

const resumeReason = async (f: ReviewFixture) => {
  const { value } = await expectCall(f, 0, ["status", "show", "--resume"]);

  return narrow(value, withFields({ reason: text })).reason;
};

// A round-1 cap of 1 puts round 2 past the cap; the seeded cap of 2 keeps it below.
const capAt = (f: ReviewFixture, where: "below" | "past") => {
  if (where === "past") {
    rewriteRound(f, 1, (metadata) => {
      metadata["cap"] = 1;
    });
  }
};

for (const where of ["below", "past"] as const) {
  test(`review run ${where} the cap reads applied smaller fixes and names no lite review`, async () => {
    const f = await fixture();

    await acceptedRoundOne(f);
    capAt(f, where);
    scriptDelegate(f, () => CLEAN);

    const result = await f.call();
    assert.equal(result.exit, 0, JSON.stringify(result));
    assert.notEqual(readRound(f, 2).mode, "confirmation");

    const { owedLite, warning } = runValue(result);
    assert.equal(owedLite, undefined);
    // Past the cap the reply still warns that nothing requires the round.
    assert.doesNotMatch(warning ?? "", /lite/iu);
    assert.doesNotMatch(result.output.hint ?? "", /lite/iu);
    assert.doesNotMatch(result.output.summary, /lite/iu);
  });

  test(`an unfinished round ${where} the cap holds the lite review until the user's close`, async () => {
    const f = await fixture();

    await acceptedRoundOne(f);
    capAt(f, where);
    assert.equal(await resumeReason(f), "fix-review-lite-pending");

    seedRound(f, 2);
    assert.equal(await resumeReason(f), "review-required");

    await resolveCeiling(f, PLAN_REVIEW, 3, "close: go on");
    assert.equal(await resumeReason(f), "fix-review-lite-pending");
  });
}

// Round 1 reports a MUST, which is rejected, and a SHOULD, which is accepted; round 2 only confirms the rejection.
const rejectedBesideAccepted = async (f: ReviewFixture) => {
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
};

const confirmedBesideAccepted = async (f: ReviewFixture) => {
  await rejectedBesideAccepted(f);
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

for (const where of ["below", "past"] as const) {
  test(`a pending MUST rejection beside an accepted SHOULD ${where} the cap resumes at its round`, async () => {
    const f = await fixture();

    await rejectedBesideAccepted(f);
    capAt(f, where);
    fs.appendFileSync(f.plan, "\n## Fix\nThe summary names its owner.\n");

    assert.equal(await resumeReason(f), "review-required");
  });
}

test("an escalated MUST rejection beside an accepted SHOULD resumes at the lite review, then at the escalation", async () => {
  const f = await fixture();

  // One recorded grant keeps the rejection retry below its ceiling.
  await openCeiling(f, PLAN_REVIEW, 4);
  await resolveCeiling(
    f,
    PLAN_REVIEW,
    4,
    "re-author: allow the rejection retry"
  );
  await rejectedBesideAccepted(f);
  scriptDelegate(f, (_platform, request) =>
    confirmReply(requestIds(request), "disagree")
  );

  for (const round of [2, 3]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- the second disagreement escalates.
    const result = await f.call();
    assert.equal(result.exit, 0, `${round} ${JSON.stringify(result)}`);
  }

  fs.appendFileSync(f.plan, "\n## Fix\nThe summary names its owner.\n");
  assert.equal(await resumeReason(f), "fix-review-lite-pending");

  await runPlan(f, "low", [
    "--note",
    noteFile(f, `mode=reviewed; hash=${hashOfPlan(f)}; kind plan`),
  ]);
  const { value } = await expectCall(f, 0, ["status", "show", "--resume"]);
  assert.match(JSON.stringify(value), /escalat/u);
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
  [["sync", "include", "fix", "round"], {}],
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
