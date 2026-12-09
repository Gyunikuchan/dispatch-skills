import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  findingId,
  FINDING_ID_SOURCE,
  incrementId,
  isIncrementId,
  isIssueId,
  liteNoteKey,
  liteNoteKeyPrefix,
  namesIncrement,
  parseLiteNoteKey,
  parseRepositoryNoteKey,
  parseReviewSubject,
  redGapId,
  reviewSubject,
  STEP_BACK_SUBJECT,
  stepBackSubject,
} from "../../../../skills/dispatch/scripts/toolkit/domain/ids.ts";

const FINDING = new RegExp(`^${FINDING_ID_SOURCE}$`, "u");

describe("document IDs", () => {
  test("the finding grammar matches what findingId writes and nothing shorter", () => {
    assert.equal(findingId(2, 7), "R2-F007");
    assert.match(findingId(2, 7), FINDING);
    assert.match(findingId(1, 1234), FINDING);
    assert.doesNotMatch("R2-F7", FINDING);
  });

  test("incrementId writes IDs the increment grammar accepts", () => {
    assert.equal(incrementId(1), "I01");
    assert.equal(incrementId(100), "I100");
    assert.ok(isIncrementId(incrementId(100)));
    assert.ok(!isIncrementId("I1"));
  });

  test("namesIncrement reads single increments and dash ranges", () => {
    assert.ok(namesIncrement("in `I01`–`I04`", "I03"));
    assert.ok(namesIncrement("in I02", "I02"));
    assert.ok(!namesIncrement("in I01-I02", "I03"));
  });
});

describe("ledger subjects and keys", () => {
  test("a review subject round-trips for reviewer and gap findings", () => {
    for (const finding of [findingId(3, 1), redGapId(3, 1)]) {
      assert.deepEqual(
        parseReviewSubject(reviewSubject("plan-a.plan", finding)),
        {
          review: "plan-a.plan",
          finding,
          round: 3,
        }
      );
    }

    assert.equal(parseReviewSubject("review:../x:R1-F001"), null);
    assert.equal(parseReviewSubject("review:plan-a:R1-F1"), null);
  });

  test("a step-back subject is built and parsed by one grammar", () => {
    assert.deepEqual(STEP_BACK_SUBJECT.parse(stepBackSubject("plan-a", 2)), {
      review: "plan-a",
      round: "2",
    });
    assert.equal(STEP_BACK_SUBJECT.parse("step-back:plan-a:0"), null);
  });

  test("an issue ID names a positive issue of its own cycle", () => {
    assert.ok(isIssueId("2:V1", 2));
    assert.ok(!isIssueId("2:V0", 2));
    assert.ok(!isIssueId("2:V01", 2));
    assert.ok(!isIssueId("1:V1", 2));
  });

  test("a lite note key round-trips and its prefix scopes a review or round", () => {
    const key = liteNoteKey("plan-a", 2, 3);

    assert.deepEqual(parseLiteNoteKey(key), {
      review: "plan-a",
      round: 2,
      ordinal: 3,
    });
    assert.ok(key.startsWith(liteNoteKeyPrefix("plan-a", 2)));
    assert.ok(key.startsWith(liteNoteKeyPrefix("plan-a")));
    assert.equal(parseLiteNoteKey("fix-review-lite:plan-a:2:0"), null);
  });

  test("a repository note key names its kind", () => {
    assert.deepEqual(parseRepositoryNoteKey("repository-rerun:code-x:1:9"), {
      kind: "rerun",
      review: "code-x",
      round: 1,
      reportSeq: 9,
    });
  });
});
