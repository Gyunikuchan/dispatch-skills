import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  currentRating,
  currentSeverity,
  effectiveSeverity,
  findingRulings,
  gatingSeverity,
  IMPACTS,
  isOmittedRating,
  isSeverity,
  TRIGGERS,
} from "../../../../skills/dispatch/scripts/toolkit/domain/severity.ts";

const ruling = (
  decision: string,
  extra: { impact?: string; trigger?: string; rationale?: string } = {}
) => ({
  data: { ruling: decision, ...extra },
});

const SHOULD = {
  severity: "SHOULD",
  impact: "degrades",
  trigger: "realistic",
} as const;

const MUST = {
  severity: "MUST",
  impact: "blocks",
  trigger: "realistic",
} as const;

describe("currentRating", () => {
  test("keeps the stored dimension when a ruling overrides only the other", () => {
    assert.deepEqual(
      currentRating(SHOULD, [ruling("accepted", { trigger: "contrived" })]),
      { impact: "degrades", trigger: "contrived" }
    );
    assert.deepEqual(
      currentRating(SHOULD, [ruling("accepted", { impact: "blocks" })]),
      { impact: "blocks", trigger: "realistic" }
    );
  });

  test("folds each dimension independently across later rulings", () => {
    assert.deepEqual(
      currentRating(SHOULD, [
        ruling("accepted", { impact: "blocks" }),
        ruling("rejected", { trigger: "contrived" }),
        ruling("accepted", { rationale: "no values" }),
      ]),
      { impact: "blocks", trigger: "contrived" }
    );
  });

  test("ignores invalid values and returns the stored rating without a ruling", () => {
    assert.deepEqual(
      currentRating(SHOULD, [ruling("accepted", { impact: "severe" })]),
      { impact: "degrades", trigger: "realistic" }
    );
    assert.deepEqual(currentRating({}, []), {});
  });
});

describe("gatingSeverity", () => {
  test("keeps MUST for an accepted MUST that a correction lowers to SHOULD", () => {
    const lowered = [ruling("accepted", { impact: "degrades" })];

    assert.equal(effectiveSeverity(MUST, lowered), "SHOULD");
    assert.equal(gatingSeverity(MUST, lowered), "MUST");
  });

  test("follows a raised rating and equals the stored rating without a correction", () => {
    assert.equal(
      gatingSeverity(SHOULD, [ruling("accepted", { impact: "blocks" })]),
      "MUST"
    );
    assert.equal(gatingSeverity(SHOULD, []), "SHOULD");
    assert.equal(gatingSeverity(MUST, []), "MUST");
  });
});

describe("effectiveSeverity", () => {
  test("derives severity from the merged dimensions on an accepted ruling", () => {
    assert.equal(
      effectiveSeverity(SHOULD, [ruling("accepted", { impact: "blocks" })]),
      "MUST"
    );
    assert.equal(
      effectiveSeverity(MUST, [ruling("accepted", { trigger: "contrived" })]),
      "SHOULD"
    );
  });

  test("lowers a critical impact fully on an accepted ruling", () => {
    assert.equal(
      effectiveSeverity(
        { severity: "MUST", impact: "critical", trigger: "realistic" },
        [ruling("accepted", { impact: "minor" })]
      ),
      "CONSIDER"
    );
  });

  test("keeps the higher of original and corrected on rejected and deferred rulings", () => {
    for (const decision of ["rejected", "deferred"]) {
      assert.equal(
        effectiveSeverity(MUST, [ruling(decision, { impact: "minor" })]),
        "MUST",
        decision
      );
      assert.equal(
        effectiveSeverity(SHOULD, [ruling(decision, { impact: "blocks" })]),
        "MUST",
        decision
      );
      assert.equal(
        effectiveSeverity(SHOULD, [ruling(decision, { trigger: "contrived" })]),
        "SHOULD",
        decision
      );
    }
  });

  test("applies the decision of the latest accepted, rejected or deferred ruling", () => {
    assert.equal(
      effectiveSeverity(MUST, [
        ruling("rejected", { impact: "minor" }),
        ruling("accepted", { rationale: "fixed after all" }),
      ]),
      "CONSIDER"
    );
    assert.equal(
      effectiveSeverity(MUST, [
        ruling("accepted", { impact: "minor" }),
        ruling("deferred", { rationale: "later" }),
      ]),
      "MUST"
    );
  });

  test("returns the stored severity without an override or with an unresolved dimension", () => {
    assert.equal(effectiveSeverity(MUST, [ruling("accepted")]), "MUST");
    assert.equal(
      effectiveSeverity({ severity: "SHOULD" }, [
        ruling("accepted", { impact: "blocks" }),
      ]),
      "SHOULD"
    );
  });

  test("honors a paired override on a legacy finding without stored dimensions", () => {
    assert.equal(
      effectiveSeverity({ severity: "SHOULD" }, [
        ruling("accepted", { impact: "blocks", trigger: "realistic" }),
      ]),
      "MUST"
    );
  });
});

describe("currentSeverity", () => {
  test("corrects a stored severity and keeps a value outside the vocabulary", () => {
    assert.equal(
      currentSeverity(SHOULD, [ruling("accepted", { impact: "blocks" })]),
      "MUST"
    );
    assert.equal(currentSeverity({ severity: "HIGH" }, []), "HIGH");
    assert.equal(currentSeverity({}, []), "unknown");
  });

  test("isSeverity accepts only the vocabulary", () => {
    assert.ok(isSeverity("CONSIDER"));
    assert.ok(!isSeverity("constructor"));
  });
});

describe("findingRulings", () => {
  test("selects the rulings of one finding of one review in ledger order", () => {
    const rows = [
      { kind: "ruling", data: { subject: "review:plan-a:R1-F001", n: 1 } },
      { kind: "note", data: { subject: "review:plan-a:R1-F001", n: 2 } },
      { kind: "ruling", data: { subject: "review:plan-a:R1-F002", n: 3 } },
      { kind: "ruling", data: { subject: "review:plan-a:R1-F001", n: 4 } },
    ];

    assert.deepEqual(
      findingRulings(rows, "plan-a", "R1-F001").map(({ data }) => data.n),
      [1, 4]
    );
  });
});

describe("isOmittedRating", () => {
  test("holds for exactly the two contrived low-impact cells of the table in every other category", () => {
    for (const category of [
      "reliability",
      "intent",
      "adjacent",
      "uncategorized",
    ]) {
      const omitted = IMPACTS.flatMap((impact) =>
        TRIGGERS.filter((trigger) =>
          isOmittedRating(impact, trigger, category)
        ).map((trigger) => `${impact}/${trigger}`)
      );

      assert.deepEqual(
        omitted,
        ["degrades/contrived", "minor/contrived"],
        category
      );
    }
  });

  test("never holds for the standards or maintainability categories", () => {
    for (const category of ["standards", "maintainability"]) {
      for (const impact of IMPACTS) {
        for (const trigger of TRIGGERS) {
          assert.equal(
            isOmittedRating(impact, trigger, category),
            false,
            `${category} ${impact}/${trigger}`
          );
        }
      }
    }
  });

  test("keeps a finding without a rating", () => {
    assert.equal(isOmittedRating(undefined, undefined, "reliability"), false);
  });
});
