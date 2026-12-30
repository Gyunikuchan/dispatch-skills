import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import {
  both,
  defined,
  flag,
  jsonObject,
  listOf,
  narrow,
  numeric,
  optional,
  readJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { scriptDelegate, failReply } from "../../helpers/reporting-delegate.ts";
import {
  CLEAN,
  fixture,
  report,
  promptOf,
  requestIds,
  confirmReply,
  reviewConfig,
  patchConfig,
} from "../../helpers/review-fixture.ts";
import type { ReviewFixture } from "../../helpers/review-fixture.ts";
import { slotPath } from "../../helpers/review-round.ts";
import { rejectionStates, roundBudget } from "./helpers/review-rounds.ts";
import {
  PLAN_REVIEW,
  openCeiling,
  resolveCeiling,
  seededFinding,
  seedCompletedRound,
  seedGrantedRerun,
  rejectedMustRound,
  answerConfirmation,
  seedConfirmationRound,
  rewriteRound,
} from "./helpers/review-seeds.ts";

// SECTION: Confirmation-only fast path

const delegateSlots = (f: ReviewFixture) =>
  f.launches.map((launch) => launch.platform);

const targetSlotIds = (metadata: {
  roster: { slot: string; reserve: boolean }[];
}) => metadata.roster.filter((slot) => !slot.reserve).map((slot) => slot.slot);

const reserveSlotIds = (metadata: {
  roster: { slot: string; reserve: boolean }[];
}) => metadata.roster.filter((slot) => slot.reserve).map((slot) => slot.slot);

test("confirmation-only: a plan rejection asks the source slot alone, with a focused prompt and the reserve carried", async () => {
  const f = await fixture();

  reviewConfig(f, { platforms: ["claude", "agy", "copilot"] });
  await rejectedMustRound(f, f.plan, "plan");
  const reads = answerConfirmation(f);
  f.launches.length = 0;
  const second = await f.call();
  assert.equal(second.exit, 0, JSON.stringify(second));

  const round = narrow(
    f.read(2, "round.json"),
    withFields({
      scope: text,
      roster: listOf(withFields({ slot: text, reserve: flag })),
      requests: listOf(jsonObject),
      spec: withFields({ path: text, hash: text }),
      target: text,
    })
  );

  assert.match(
    round.scope,
    /^Re-review round 2 \(confirmation-only\) — comparison: sha256:[a-f0-9]+\.\.sha256:[a-f0-9]+$/u
  );
  assert.deepEqual(targetSlotIds(round), ["agy[0]"]);
  assert.deepEqual(reserveSlotIds(round), ["copilot[0]"]);
  assert.deepEqual(delegateSlots(f), ["agy"]);
  assert.equal(round.requests.length, 1);
  assert.deepEqual(rejectionStates(f, PLAN_REVIEW), ["confirmed"]);
  const { prompt } = defined(reads[0]);

  for (const expected of [
    `- Spec Hash: ${round.spec.hash}`,
    `- Target Revision: ${round.target}`,
    `- Plan: ${path.join(f.directory, "round-2.input.md")}`,
    "- Original finding: Writes are unbounded",
    "- Host rejection: The captured implementation bounds each write",
    "Request ID: `R1-F001`",
  ]) {
    assert.ok(prompt.includes(expected), expected);
  }

  assert.doesNotMatch(prompt, /### Review against/u);
});

test("confirmation-only: a revision-range rejection renders the base..head revision and the task context", async () => {
  const f = await fixture();

  const base = "a".repeat(40);
  const head = "b".repeat(40);

  f.deps.run = (argv) => {
    if (argv[1] === "rev-parse") {
      return Promise.resolve({
        exit: 0,
        stdout: argv.at(-1) === "main^{commit}" ? base : head,
        stderr: "",
      });
    }

    if (argv[1] === "diff") {
      return Promise.resolve({
        exit: 0,
        stdout: "src/file.ts\0",
        stderr: "",
      });
    }

    return Promise.resolve({ exit: 0, stdout: "", stderr: "" });
  };

  await rejectedMustRound(f, "main..feature", "code", "low");
  const reads = answerConfirmation(f);
  f.launches.length = 0;
  const second = await f.call("code", "main..feature", "low");
  assert.equal(second.exit, 0, JSON.stringify(second));

  const round = readJson(
    path.join(
      f.session,
      ".state/reviews",
      narrow(second.value, withFields({ review: text })).review,
      "round-2",
      "round.json"
    ),
    withFields({
      scope: text,
      roster: listOf(withFields({ slot: text, reserve: flag })),
    })
  );

  assert.match(
    round.scope,
    /^Re-review round 2 \(confirmation-only\) — comparison: b{40}\.\.b{40}$/u
  );
  assert.deepEqual(targetSlotIds(round), ["agy[0]"]);
  const { prompt } = defined(reads[0]);
  assert.ok(prompt.includes(`- Target Revision: ${base}..${head}`), prompt);
  assert.match(prompt, /- Plan: .*work\.plan\.md/u);
  assert.match(prompt, /- Task: /u);
  assert.ok(!prompt.includes("Keep captured work recoverable."), prompt);
  assert.ok(prompt.includes("Read the whole spec at Spec Path first"), prompt);
  assert.equal(
    prompt.split("a user quote outranks its paraphrase").length - 1,
    1,
    prompt
  );
});

for (const severity of ["MUST", "SHOULD"] as const) {
  test(`confirmation-only: an accepted ${severity} beside a rejected MUST ${severity === "MUST" ? "keeps the standard prompt and every target" : "stays confirmation-only"}`, async () => {
    const f = await fixture();

    const accepted = await f.add("ruling", {
      subject: `review:${PLAN_REVIEW}:R1-F001`,
      ruling: "accepted",
      fix: "proposed",
      rationale: "Resolution",
    });

    const rejected = await f.add("ruling", {
      subject: `review:${PLAN_REVIEW}:R1-F002`,
      ruling: "rejected",
      rationale: "Still broken",
    });

    seedCompletedRound(
      f,
      1,
      [seededFinding("R1-F001", severity), seededFinding("R1-F002", "MUST")],
      JSON.stringify([
        ["R1-F001", accepted.seq],
        ["R1-F002", rejected.seq],
      ]),
      rejected.seq
    );
    const reads = answerConfirmation(f);
    const second = await f.call();
    assert.equal(second.exit, 0, JSON.stringify(second));

    const round = narrow(
      f.read(2, "round.json"),
      withFields({
        mode: text,
        scope: text,
        roster: listOf(withFields({ slot: text, reserve: flag })),
      })
    );

    if (severity === "SHOULD") {
      assert.match(round.scope, /^Re-review round 2 \(confirmation-only\)/u);
      assert.deepEqual(targetSlotIds(round), ["claude[0]"]);
    } else {
      assert.match(round.scope, /^Re-review round 2 \(full\)/u);
      assert.deepEqual(targetSlotIds(round), ["claude[0]", "agy[0]"]);
      assert.equal(round.mode, "rereview");
      assert.match(defined(reads[0]).prompt, /### Review against/u);
      assert.match(
        defined(reads[0]).prompt,
        /### Pending MUST rejection confirmation/u
      );
    }
  });
}

test("confirmation-only: a round after a confirmation-only round takes its targets from the substantive round", async () => {
  const f = await fixture();

  seedCompletedRound(f, 1, [seededFinding("R1-F001", "SHOULD")]);
  rewriteRound(f, 1, (metadata) => {
    metadata["cap"] = 3;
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
  await f.add("ruling", {
    subject: `review:${PLAN_REVIEW}:R1-F001`,
    ruling: "accepted",
    fix: "proposed",
    rationale: "Resolution",
  });
  scriptDelegate(f, () => CLEAN);
  fs.appendFileSync(f.plan, "\n## Later\nChanged.\n");
  const third = await f.call();
  assert.equal(third.exit, 0, JSON.stringify(third));

  const round = narrow(
    f.read(3, "round.json"),
    withFields({
      scope: text,
      roster: listOf(withFields({ slot: text, reserve: flag })),
    })
  );

  assert.match(round.scope, /^Re-review round 3 \(full\)/u);
  assert.deepEqual(targetSlotIds(round), ["claude[0]", "agy[0]"]);
});

test("confirmation-only: an accepted MUST that a confirmation-only round reports keeps every target in the next round", async () => {
  const f = await fixture();

  seedCompletedRound(f, 1, []);
  rewriteRound(f, 1, (metadata) => {
    metadata["cap"] = 3;
  });

  const first = narrow(
    f.read(1, "round.json"),
    both(jsonObject, withFields({ target: text }))
  );

  seedConfirmationRound(
    f,
    2,
    { ...first, generation: 1, mode: "confirmation" },
    [seededFinding("R2-F001", "MUST")]
  );
  await f.add("ruling", {
    subject: `review:${PLAN_REVIEW}:R2-F001`,
    ruling: "accepted",
    fix: "proposed",
    rationale: "Resolution",
  });
  scriptDelegate(f, () => CLEAN);
  fs.appendFileSync(f.plan, "\n## Later\nChanged.\n");
  const third = await f.call();
  assert.equal(third.exit, 0, JSON.stringify(third));

  const round = narrow(
    f.read(3, "round.json"),
    withFields({ roster: listOf(withFields({ slot: text, reserve: flag })) })
  );

  assert.deepEqual(targetSlotIds(round), ["claude[0]", "agy[0]"]);
});

test("confirmation-only: a granted repository rerun after a confirmation-only round reruns every substantive slot", async () => {
  const f = await fixture();

  await seedGrantedRerun(f, ["agy"]);
  scriptDelegate(f, () => CLEAN);
  const third = await f.call();
  assert.equal(third.exit, 0, JSON.stringify(third));

  const round = narrow(
    f.read(3, "round.json"),
    withFields({
      scope: text,
      roster: listOf(withFields({ slot: text, reserve: flag })),
    })
  );

  assert.match(round.scope, /^Full review — comparison: sha256:[a-f0-9]{64}$/u);
  assert.deepEqual(targetSlotIds(round), ["claude[0]", "agy[0]"]);
});

test("confirmation-only: a rejection whose source slot is missing refuses the round", async () => {
  const f = await fixture();

  seedCompletedRound(f, 1, [
    { ...seededFinding("R1-F001", "MUST"), sources: ["ghost[0]"] },
  ]);
  await f.add("ruling", {
    subject: `review:${PLAN_REVIEW}:R1-F001`,
    ruling: "rejected",
    rationale: "Still broken",
  });
  scriptDelegate(f, () => CLEAN);
  const result = await f.call();
  assert.equal(result.exit, 4);
  assert.equal(result.output.reason, "review-confirmation-required");
  assert.match(
    result.output.summary,
    /Missing original reviewer slot ghost\[0\]/u
  );
});

test("confirmation-only: a confirmation-only round whose every slot fails is review-failed", async () => {
  const f = await fixture();

  await rejectedMustRound(f, f.plan, "plan");
  scriptDelegate(f, () => failReply("auth", "No credentials"));
  const failed = await f.call();
  assert.equal(failed.exit, 2);
  assert.equal(failed.output.reason, "review-failed");
  assert.match(
    narrow(f.read(2, "round.json"), withFields({ scope: text })).scope,
    /\(confirmation-only\)/u
  );
});

test("confirmation-only: a failed source slot falls back to a reserve, which confirms the rejection", async () => {
  const f = await fixture();

  reviewConfig(f, { platforms: ["claude", "agy", "copilot"] });
  await rejectedMustRound(f, f.plan, "plan");
  const reads: { platform: string; prompt: string }[] = [];
  scriptDelegate(f, (platform, request) => {
    if (platform === "agy") {
      return failReply("auth", "No credentials");
    }

    const prompt = promptOf(request);
    reads.push({ platform, prompt });

    return confirmReply(requestIds(request));
  });

  f.launches.length = 0;
  const second = await f.call();
  assert.equal(second.exit, 0, JSON.stringify(second));

  const round = narrow(
    f.read(2, "round.json"),
    withFields({
      scope: text,
      roster: listOf(withFields({ slot: text, reserve: flag })),
    })
  );

  assert.deepEqual(targetSlotIds(round), ["agy[0]"]);
  assert.deepEqual(reserveSlotIds(round), ["copilot[0]"]);
  assert.deepEqual(delegateSlots(f), ["agy", "copilot"]);
  assert.match(defined(reads[0]).prompt, /\(confirmation-only\)/u);

  assert.equal(
    readJson(
      slotPath(path.join(f.directory, "round-2"), "agy[0]"),
      withFields({ responder: withFields({ slot: text }) })
    ).responder.slot,
    "copilot[0]"
  );
  assert.deepEqual(rejectionStates(f, PLAN_REVIEW), ["confirmed"]);
  assert.equal(roundBudget(f, PLAN_REVIEW).state, "optional");
});

// SECTION: Rejection confirmations

test("the reply of a confirming round counts its own confirmations", async () => {
  const f = await fixture();

  await rejectedMustRound(f, f.plan, "plan");
  answerConfirmation(f);

  const second = await f.call();

  assert.equal(second.exit, 0, JSON.stringify(second.output));

  assert.equal(
    narrow(second.value, withFields({ budget: withFields({ state: text }) }))
      .budget.state,
    "optional"
  );
});

test("a rejection stays confirmed only while the saved slot report answers its request", async () => {
  const f = await fixture();

  await rejectedMustRound(f, f.plan, "plan");
  answerConfirmation(f);

  const second = await f.call();

  assert.equal(second.exit, 0, JSON.stringify(second.output));

  const file = slotPath(path.join(f.directory, "round-2"), "agy[0]");
  const saved = readJson(file, both(jsonObject, withFields({ text })));

  const statesWith = (reply: string) => {
    fs.writeFileSync(file, JSON.stringify({ ...saved, text: reply }));

    return rejectionStates(f, PLAN_REVIEW);
  };

  assert.deepEqual(statesWith(saved.text), ["confirmed"]);

  for (const reply of [
    confirmReply(["R1-F001"], "disagree"),
    confirmReply(["R1-F002"]),
    CLEAN,
    "no report",
  ]) {
    assert.deepEqual(statesWith(reply), ["pending"], reply);
  }

  fs.rmSync(file);
  assert.deepEqual(rejectionStates(f, PLAN_REVIEW), ["pending"]);
});

test("a duplicate ruling after a rejection keeps its confirmation pending for every source", async () => {
  const f = await fixture();

  scriptDelegate(f, () => report("§ Work", "Writes get lost", "MUST"));
  const first = await f.call();

  assert.equal(first.exit, 0);
  await f.add("ruling", {
    subject: "review:plan-work.plan:R1-F001",
    ruling: "rejected",
    rationale: "The captured implementation prevents this",
  });
  await f.add("ruling", {
    subject: "review:plan-work.plan:R1-F001",
    ruling: "duplicate",
    rationale: "Same original claim; confirmation remains pending",
  });
  const launched = f.launches.length;

  answerConfirmation(f);
  const second = await f.call();

  assert.equal(second.exit, 0);
  assert.deepEqual(
    f.launches
      .slice(launched)
      .map(({ platform }) => platform)
      .toSorted(),
    ["agy", "claude"]
  );
  assert.deepEqual(rejectionStates(f, PLAN_REVIEW), ["confirmed"]);
  assert.equal(roundBudget(f, PLAN_REVIEW).state, "optional");
});

test("confirmed rejection survives ordinary target edits and a changed ruling needs fresh agreement", async () => {
  const f = await fixture();

  patchConfig(f, "plan-review", { rounds: { medium: 4 } });

  const pass = async () => {
    const result = await f.call();
    assert.equal(result.exit, 0, JSON.stringify(result));
  };

  let expected = 0;
  let phase = 0;

  const ids: string[] = [];
  scriptDelegate(f, (_platform, request) => {
    const assigned = requestIds(request);

    if (phase) {
      assert.equal(assigned.length, expected);
    }

    ids.push(...assigned);

    return phase
      ? confirmReply(assigned)
      : report(undefined, undefined, "MUST");
  });

  await pass();

  await f.add("ruling", {
    subject: "review:plan-work.plan:R1-F001",
    ruling: "rejected",
    rationale: "Writes are isolated",
  });
  phase = 1;
  expected = 1;
  await pass();

  // The prompt shows the finding ID; the stored request keeps its hash identity.
  const storedIds = () =>
    fs
      .readdirSync(f.directory)
      .filter((name) => /^round-\d+$/u.test(name))
      .toSorted((a, b) => Number(a.slice(6)) - Number(b.slice(6)))
      .flatMap(
        (name) =>
          narrow(
            JSON.parse(
              fs.readFileSync(
                path.join(f.directory, name, "round.json"),
                "utf-8"
              )
            ),
            withFields({ requests: optional(listOf(jsonObject)) })
          ).requests ?? []
      )
      .map(
        (request) => narrow(request, withFields({ requestId: text })).requestId
      );

  const [original] = storedIds();
  expected = 0;
  fs.appendFileSync(f.plan, "\n## New context\nMore detail.\n");
  await pass();

  await pass();

  await f.add("ruling", {
    subject: "review:plan-work.plan:R1-F001",
    ruling: "rejected",
    rationale: "Updated rejection evidence",
  });
  expected = 1;
  await pass();

  assert.deepEqual(new Set(ids), new Set(["R1-F001"]));
  assert.match(defined(original), /^[a-f0-9]{64}$/u);
  assert.notEqual(storedIds().at(-1), original);
});

test("rejected MUST disagreement escalates and explicit resolution re-arms retained count", async () => {
  const f = await fixture();

  // One recorded grant keeps the rejection retry below its ceiling.
  await openCeiling(f, PLAN_REVIEW, 4);
  await resolveCeiling(
    f,
    PLAN_REVIEW,
    4,
    "re-author: allow the rejection retry"
  );

  let decision = "disagree";
  let launched = 0;
  let phase = 0;

  scriptDelegate(f, (_platform, request) => {
    launched += 1;

    const text = phase
      ? confirmReply(requestIds(request), decision)
      : report(
          "§ Work",
          "Concurrent writes overwrite captured results",
          "MUST"
        );

    return text;
  });

  const callResult6 = await f.call();

  assert.equal(callResult6.exit, 0);
  await f.add("ruling", {
    subject: "review:plan-work.plan:R1-F001",
    ruling: "rejected",
    rationale: "Writes are isolated",
  });
  phase = 1;
  const callResult7 = await f.call();

  assert.equal(callResult7.exit, 0);
  const callResult8 = await f.call();

  assert.equal(callResult8.exit, 0);
  const id = "rejection:plan-work.plan:R1-F001";
  assert.equal(
    foldLedger(f.session).records.findLast((row) => row.kind === "escalation")
      ?.data.id,
    id
  );
  fs.appendFileSync(
    f.plan,
    "\n## New evidence\nWrites use separate records.\n"
  );

  const before = launched;
  const seq = foldLedger(f.session).lastSeq;
  const callResult9 = await f.call();

  assert.equal(callResult9.output.reason, "escalation-open");
  assert.match(callResult9.output.summary, /ledger query --kind escalation/u);
  assert.equal(launched, before);
  assert.equal(foldLedger(f.session).lastSeq, seq);
  await f.add("escalation", {
    id,
    state: "resolved",
    summary: "User decision: recheck the separate record evidence",
  });
  const callResult10 = await f.call();

  assert.equal(callResult10.exit, 0);
  assert.equal(
    foldLedger(f.session).records.findLast((row) => row.kind === "escalation")
      ?.data.state,
    "open"
  );
  const callResult11 = await f.call();

  assert.equal(callResult11.output.reason, "escalation-open");
  await f.add("escalation", {
    id,
    state: "resolved",
    summary: "User decision: confirm isolated records",
  });
  decision = "agree";
  const callResult12 = await f.call();

  assert.equal(callResult12.exit, 0);
  assert.equal(roundBudget(f, PLAN_REVIEW).state, "optional");
});

test("unanswered source in past-cap rejection rounds escalate across edits and resolution grants a bounded retry", async () => {
  const f = await fixture();

  // Three recorded grants keep the no-response retry below its ceiling.
  for (const ceiling of [4, 6, 8]) {
    await openCeiling(f, PLAN_REVIEW, ceiling);
    await resolveCeiling(
      f,
      PLAN_REVIEW,
      ceiling,
      "upgrade-review: retry the missing source"
    );
  }

  let launches = 0;
  let phase = "finding";

  scriptDelegate(f, (platform, request) => {
    launches += 1;

    const ids = requestIds(request);

    if (phase === "finding") {
      return report(undefined, undefined, "MUST");
    }

    if (ids.length && phase === "missing" && platform === "claude") {
      return failReply("auth", "Source credentials unavailable");
    }

    return confirmReply(ids, platform === "agy" ? "agree" : phase);
  });

  const callResult14 = await f.call();

  assert.equal(callResult14.exit, 0);
  await f.add("ruling", {
    subject: "review:plan-work.plan:R1-F001",
    ruling: "rejected",
    rationale: "Writes are isolated",
  });
  phase = "missing";
  const callResult15 = await f.call();

  assert.equal(callResult15.exit, 0);
  const callResult16 = await f.call();

  assert.equal(callResult16.exit, 0);
  const id = "rejection:plan-work.plan:R1-F001";
  assert.equal(
    foldLedger(f.session).records.some(
      (row) => row.kind === "escalation" && row.data.id === id
    ),
    false
  );
  fs.appendFileSync(f.plan, "\n## New evidence\nCaptured isolation.\n");
  await f.add("ruling", {
    subject: "review:plan-work.plan:R1-F001",
    ruling: "rejected",
    rationale: "New evidence for isolation",
  });
  const callResult17 = await f.call();

  assert.equal(callResult17.exit, 0);
  assert.equal(
    foldLedger(f.session).records.findLast((row) => row.kind === "escalation")
      ?.data.id,
    id
  );

  const before = launches;
  const seq = foldLedger(f.session).lastSeq;
  const callResult18 = await f.call();

  assert.equal(callResult18.output.reason, "escalation-open");
  assert.equal(launches, before);
  assert.equal(foldLedger(f.session).lastSeq, seq);
  await f.add("escalation", {
    id,
    state: "resolved",
    summary: "User decision: retry source credentials",
  });
  const callResult19 = await f.call();

  assert.equal(callResult19.exit, 0);
  phase = "disagree";
  const callResult20 = await f.call();

  assert.equal(callResult20.exit, 0);
  phase = "missing";
  const callResult21 = await f.call();

  assert.equal(callResult21.exit, 0);
  assert.equal(
    foldLedger(f.session).records.findLast((row) => row.kind === "escalation")
      ?.data.state,
    "resolved"
  );
  const callResult22 = await f.call();

  assert.equal(callResult22.exit, 0);
  assert.equal(
    foldLedger(f.session).records.findLast((row) => row.kind === "escalation")
      ?.data.state,
    "open"
  );
  await f.add("ruling", {
    subject: "review:plan-work.plan:R1-F001",
    ruling: "accepted",
    fix: "proposed",
    rationale: "Repair the original finding",
  });
  phase = "agree";
  const callResult23 = await f.call();

  assert.equal(callResult23.exit, 0);
});

test("rejected MUST saved confirmation generation survives crashes and supersedes relevant rulings only", async () => {
  for (const changed of [false, true]) {
    const f = await fixture();

    scriptDelegate(f, () =>
      report("§ Work", "Concurrent writes overwrite captured results", "MUST")
    );
    await f.call();
    await f.add("ruling", {
      subject: "review:plan-work.plan:R1-F001",
      ruling: "rejected",
      rationale: "Isolated writes",
    });
    let launches = 0;
    scriptDelegate(f, (_platform, request) => {
      launches += 1;

      return confirmReply(requestIds(request));
    });

    f.deps.hook = (point) => {
      if (point === "review:after-pending") {
        throw new Error("crash");
      }
    };

    const callResult24 = await f.call();

    assert.equal(callResult24.exit, 2);
    delete f.deps.hook;

    await (changed
      ? f.add("ruling", {
          subject: "review:plan-work.plan:R1-F001",
          ruling: "rejected",
          rationale: "New evidence for isolated writes",
        })
      : f.add("note", { text: "Unrelated observation" }));

    const before = launches;
    const result = await f.call();
    assert.equal(result.exit, changed ? 4 : 0);
    assert.equal(launches, before);

    if (changed) {
      assert.equal(result.output.reason, "target-moved");
      const callResult25 = await f.call();

      assert.equal(callResult25.exit, 0);
      assert.ok(launches > before);
      assert.equal(
        narrow(f.read(2, "round.json"), withFields({ generation: numeric }))
          .generation,
        2
      );
    } else {
      assert.equal(
        narrow(f.read(2, "round.json"), withFields({ generation: numeric }))
          .generation,
        1
      );
    }
  }
});
