import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { artifactHash } from "../../../skills/dispatch/scripts/toolkit/artifacts.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { SUMMARY_MAX_BYTES } from "../../../skills/dispatch/scripts/toolkit/output.ts";
import { defined, narrow, text, withFields } from "../../helpers/guards.ts";
import {
  CLEAN,
  fixture,
  planSource,
  report,
  treeSnapshot,
} from "../../helpers/review-fixture.ts";
import { expectCall } from "../../helpers/session-call.ts";
import {
  PLAN_REVIEW,
  planDelegate,
  singlePlanTarget,
  seededFinding,
  seedCompletedRound,
  seedAcceptedCeiling,
  seedAcceptedRound,
  rewriteRound,
  runPlan,
  runValue,
} from "./helpers/review-seeds.ts";
import type { ReviewFixture } from "./helpers/review-seeds.ts";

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
  planDelegate(f, CLEAN);
  const other = path.join(path.dirname(f.plan), "other.plan.md");
  fs.writeFileSync(other, planSource("Another body."));

  return other;
};

test("review run reports an earlier accepted round that has no lite note as skipped", async () => {
  const f = await fixture();

  try {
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
    assert.match(
      result.output.summary,
      /^warning: fix-review-lite skipped for /u
    );

    // A clean round has no findings hint to keep, so the hint names the skip and prescribes no lint run.
    const hint = defined(result.output.hint);
    assert.match(hint, new RegExp(`${PLAN_REVIEW} round 1`, "u"));
    assert.doesNotMatch(hint, /lint run/u);
  } finally {
    f.cleanup();
  }
});

// NOTE: the name lengths place the bare summary near 1.0 KB and near the cap, so the ~110 B owed-lite prefix fits the 2,048 B cap only for the first.
test("review run prefixes the owed-lite warning while the summary fits the byte cap and keeps the bare summary above it", async () => {
  for (const [length, prefixed] of [
    [450, true],
    [1850, false],
  ] as const) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    const f = await fixture();

    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
      await acceptedRoundOne(f);

      const other = path.join(
        path.dirname(f.plan),
        `${"o".repeat(length)}.plan.md`
      );

      fs.writeFileSync(other, planSource("Another body."));

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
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
      assert.match(
        defined(runValue(result).warning),
        /fix-review-lite skipped/u
      );

      if (prefixed) {
        // The old 1,024 B bound would have dropped this prefix.
        assert.ok(size > 1024, String(size));
      }
    } finally {
      f.cleanup();
    }
  }
});

test("review run keeps the adjudication hint when an earlier round was skipped", async () => {
  const f = await fixture();

  try {
    const other = await acceptedRoundOne(f);
    planDelegate(f, report("§ Work", "Defect 2", "MUST"));

    const result = await f.call("plan", other);
    assert.equal(result.exit, 0, JSON.stringify(result));
    assert.deepEqual(runValue(result).owedLite, {
      review: PLAN_REVIEW,
      round: 1,
    });
    assert.match(defined(result.output.hint), /^Adjudicate findings — /u);
  } finally {
    f.cleanup();
  }
});

test("review run --note refuses an orchestrator note that declares mode=skipped and writes nothing", async () => {
  const f = await fixture();

  try {
    seedCompletedRound(f, 1, [seededFinding("R1-F001", "SHOULD")]);
    const before = durableState(f);

    const result = await runPlan(f, "medium", [
      "--note",
      noteFile(f, `mode=skipped; hash=${hashOfPlan(f)}; reason=Glance only`),
    ]);

    assert.equal(result.exit, 1);
    assert.equal(result.output.reason, "invalid-input");
    assert.deepEqual(durableState(f), before);
  } finally {
    f.cleanup();
  }
});

test("review run --note refuses an unfilled skeleton and writes nothing, then takes the filled note and clears the owed review", async () => {
  const f = await fixture();

  try {
    await acceptedRoundOne(f);
    assert.equal(await resumeReason(f), "fix-review-lite-pending");

    const before = durableState(f);

    const refused = await runPlan(f, "medium", [
      "--note",
      noteFile(
        f,
        `mode=reviewed; hash=${hashOfPlan(f)}; kind plan; raised <n>`
      ),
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
  } finally {
    f.cleanup();
  }
});

test("review run on an earlier round the brief cannot render adds a warning and no owed round", async () => {
  const f = await fixture();

  try {
    const other = await acceptedRoundOne(f);
    rewriteRound(f, 1, (metadata) => {
      delete metadata["spec"];
    });

    const result = await f.call("plan", other);
    assert.equal(result.exit, 0, JSON.stringify(result));

    const { owedLite, warning } = runValue(result);
    assert.equal(owedLite, undefined);
    assert.match(
      defined(warning),
      new RegExp(
        `round 1 of ${PLAN_REVIEW}.*Round records no spec path and hash`,
        "u"
      )
    );
    assert.match(result.output.summary, /^warning: .*round 1 of/u);
  } finally {
    f.cleanup();
  }
});

const resumeReason = async (f: ReviewFixture) => {
  const { value } = await expectCall(f, 0, ["status", "show", "--resume"]);

  return narrow(value, withFields({ reason: text })).reason;
};

// A batch of either severity that the next round re-reviews owes no lite review; only the severity of the accepted batch differs.
for (const severity of ["MUST", "SHOULD"] as const) {
  test(`a ${severity} batch that the next round re-reviews owes no lite review in review run or status show`, async () => {
    const f = await fixture();

    try {
      await seedAcceptedRound(f, 1, severity);
      fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
      assert.equal(await resumeReason(f), "review-required", severity);

      planDelegate(f, CLEAN);
      const result = await f.call();
      assert.equal(result.exit, 0, `${severity}: ${JSON.stringify(result)}`);

      const { owedLite, warning } = runValue(result);
      assert.equal(owedLite, undefined, severity);
      assert.equal(warning, undefined, severity);
    } finally {
      f.cleanup();
    }
  });
}

test("a MUST batch past the ceiling still owes its lite review in status show", async () => {
  const f = await fixture();

  try {
    await seedAcceptedCeiling(f);
    fs.appendFileSync(f.plan, "\n## Fix\nChanged.\n");
    assert.equal(await resumeReason(f), "fix-review-lite-pending");
    const result = await runPlan(f, "medium");
    assert.equal(result.exit, 4);
    assert.equal(result.output.reason, "review-ceiling");
  } finally {
    f.cleanup();
  }
});
