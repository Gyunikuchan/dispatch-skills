import assert from "node:assert/strict";
import { test } from "node:test";

import {
  codeReviewOwed,
  designApprovalCurrent,
  gate,
  levelGate,
  planApprovalSkipped,
} from "../../../skills/dispatch/scripts/toolkit/gates.ts";
import { verificationCarrySource } from "../../../skills/dispatch/scripts/toolkit/verification-record.ts";
import type { JsonObject } from "../../helpers/guards.ts";
import { ledgerRow } from "./helpers/ledger-row.ts";

// `plan-review` targets 0 at `low` is the one config that skips plan approval there.
const SKIP_LOW = { targets: { low: 0 }, rounds: { low: 1 } };

const levelFold = (level?: string, by = "user") => ({
  records:
    (level ?? "").length > 0
      ? [
          ledgerRow({
            seq: 1,
            kind: "level",
            data: { level: level ?? "" },
            by,
            key: "level",
            at: "now",
          }),
        ]
      : [],
  lastSeq: (level ?? "").length > 0 ? 1 : 0,
});

test("level gate requires the latest matching user selection for extreme levels", () => {
  for (const level of ["xhigh", "max"]) {
    for (const f of [
      levelFold(),
      levelFold(level, "orchestrator"),
      levelFold(level === "max" ? "xhigh" : "max"),
    ]) {
      assert.deepEqual(levelGate(f, level), {
        allowed: false,
        reason: "level-unapproved",
      });
    }

    assert.equal(
      gate(levelFold(level, "orchestrator"), {}, undefined).reason,
      "level-unapproved"
    );

    assert.deepEqual(levelGate(levelFold(level), level), { allowed: true });
    assert.deepEqual(levelGate(levelFold(level)), { allowed: true });
  }

  for (const level of ["low", "medium", "high"]) {
    assert.deepEqual(levelGate(levelFold(), level), { allowed: true });
  }
});

const record = (
  seq: number,
  kind: string,
  data: JsonObject,
  by = "orchestrator"
) => ({
  seq,
  kind,
  data,
  by,
  key: String(seq),
  at: "now",
});

// eslint-disable-next-line typescript/no-explicit-any -- test JsonObject and LedgerRecord JsonObject are distinct types; the fold only forwards records
const recordsFold = (records: any[]) => ({
  records,
  lastSeq: records.length,
});

const selectedLevelFold = (level?: string) =>
  recordsFold(level === undefined ? [] : [record(1, "level", { level })]);

test("approval gate follows edit chains and refuses broken authority", () => {
  const bind = record(1, "bind", { spec: "s", plan: "p" });
  const confirm = record(2, "confirm", { spec: "s0" }, "user");
  const approval = record(3, "approval", { spec: "s0", plan: "p0" }, "user");

  assert.deepEqual(
    gate(recordsFold([bind, confirm]), { spec: "s0", plan: "p0" }, undefined),
    {
      allowed: false,
      reason: "missing-approval",
    }
  );
  assert.deepEqual(
    gate(
      recordsFold([bind, confirm, record(3, "level", { level: "low" })]),
      { spec: "s0", plan: "p0" },
      SKIP_LOW
    ),
    { allowed: true }
  );

  const edit = (
    seq: number,
    before: string,
    after: string,
    klass = "non-intent"
  ) => record(seq, "edit", { artifact: "plan", before, after, class: klass });

  for (const klass of ["intent", "dependency", "discard"]) {
    assert.equal(
      gate(
        recordsFold([bind, confirm, approval, edit(4, "p0", "p1", klass)]),
        {
          spec: "s0",
          plan: "p1",
        },
        undefined
      ).reason,
      "intent-change"
    );
  }

  for (const current of ["p1", null]) {
    assert.equal(
      gate(
        recordsFold([bind, confirm, approval]),
        {
          spec: "s0",
          plan: current,
        },
        undefined
      ).reason,
      "unrecorded-change"
    );
  }

  assert.equal(
    gate(
      recordsFold([bind, confirm, approval, edit(4, "wrong", "p1")]),
      {
        spec: "s0",
        plan: "p1",
      },
      undefined
    ).reason,
    "unrecorded-change"
  );
  assert.deepEqual(
    gate(
      recordsFold([
        bind,
        confirm,
        approval,
        edit(4, "p0", "p1"),
        edit(5, "p1", "p0"),
      ]),
      { spec: "s0", plan: "p0" },
      undefined
    ),
    { allowed: true }
  );
  assert.deepEqual(
    gate(
      recordsFold([
        bind,
        confirm,
        approval,
        edit(4, "p0", "p1", "intent"),
        { ...approval, seq: 5 },
      ]),
      {
        spec: "s0",
        plan: "p0",
      },
      undefined
    ),
    { allowed: true }
  );
  assert.equal(
    gate(
      recordsFold([
        { ...bind, data: { ...bind.data, design: "d" } },
        confirm,
        approval,
      ]),
      {
        spec: "s0",
        plan: "p0",
        design: "d0",
      },
      undefined
    ).reason,
    "missing-approval"
  );

  for (const level of ["xhigh", "max"] as const) {
    assert.equal(
      gate(
        recordsFold([bind, confirm, approval, record(4, "level", { level })]),
        { spec: "s0", plan: "p0" },
        undefined
      ).reason,
      "level-unapproved"
    );
    assert.deepEqual(
      gate(
        recordsFold([
          bind,
          confirm,
          approval,
          record(4, "level", { level }, "user"),
        ]),
        { spec: "s0", plan: "p0" },
        undefined
      ),
      { allowed: true }
    );
  }
});

test("plan approval follows the plan-review config: only an exact zero at the selected level skips it", () => {
  const bind = record(1, "bind", { spec: "s", plan: "p" });
  const confirm = record(2, "confirm", { spec: "s0" }, "user");
  const current = { spec: "s0", plan: "p0" };
  const fold = recordsFold([bind, confirm]);
  const required = { allowed: false, reason: "missing-approval" };

  const withLevel = (level: string) =>
    recordsFold([bind, confirm, record(3, "level", { level })]);

  assert.deepEqual(gate(withLevel("high"), current, SKIP_LOW), required);
  assert.deepEqual(gate(withLevel("low"), current, undefined), required);
  assert.deepEqual(
    gate(withLevel("low"), current, { targets: { low: 1 } }),
    required
  );
  assert.deepEqual(
    gate(withLevel("low"), current, { rounds: { low: 0 } }),
    required
  );
  assert.deepEqual(
    gate(withLevel("medium"), current, { targets: { medium: 0 } }),
    { allowed: true }
  );
  assert.deepEqual(
    gate(withLevel("low"), current, { targets: { medium: 0 } }),
    required
  );

  // An absent or unknown level keeps the approval.
  assert.deepEqual(gate(withLevel("low"), current, SKIP_LOW), {
    allowed: true,
  });
  assert.deepEqual(gate(withLevel("medium"), current, SKIP_LOW), required);
  assert.deepEqual(gate(fold, current, SKIP_LOW), required);
  assert.deepEqual(gate(withLevel("bogus"), current, SKIP_LOW), required);
});

test("plan approval and code review owed read one selected level", () => {
  assert.equal(planApprovalSkipped(selectedLevelFold("low"), SKIP_LOW), true);
  assert.equal(
    planApprovalSkipped(selectedLevelFold("medium"), SKIP_LOW),
    false
  );
  assert.equal(planApprovalSkipped(selectedLevelFold(), SKIP_LOW), false);

  const zeroReview = { targets: { low: 0 }, rounds: { low: 1 } };

  assert.equal(codeReviewOwed(selectedLevelFold("low"), zeroReview), false);
  assert.equal(codeReviewOwed(selectedLevelFold("medium"), zeroReview), true);
  assert.equal(
    codeReviewOwed(selectedLevelFold("low"), { rounds: { low: 0 } }),
    false
  );
  assert.equal(codeReviewOwed(selectedLevelFold("low"), undefined), true);
  assert.equal(codeReviewOwed(selectedLevelFold(), zeroReview), true);
});

test("design approval skips with the plan-review config and only at the selected level", () => {
  const bind = record(1, "bind", { spec: "s", design: "d" });
  const confirm = record(2, "confirm", { spec: "s0" }, "user");
  const current = { spec: "s0", design: "d0" };

  const withLevel = (level: string) =>
    recordsFold([bind, confirm, record(3, "level", { level })]);

  const low = withLevel("low");
  const medium = withLevel("medium");

  assert.equal(designApprovalCurrent(low, "s0", "d0", SKIP_LOW), true);
  assert.equal(designApprovalCurrent(medium, "s0", "d0", SKIP_LOW), false);
  assert.equal(designApprovalCurrent(low, "s0", "d0", undefined), false);
  assert.deepEqual(gate(low, current, SKIP_LOW), { allowed: true });
  assert.deepEqual(gate(medium, current, SKIP_LOW), {
    allowed: false,
    reason: "missing-approval",
  });
});

test("confirm gate refuses without a matching user confirm at every level", () => {
  const bind = record(1, "bind", { spec: "s", plan: "p" });

  for (const level of ["low", "medium", "high"] as const) {
    const selected = record(3, "level", { level });

    assert.deepEqual(
      gate(
        recordsFold([bind, selected]),
        { spec: "s0", plan: "p0" },
        undefined
      ),
      {
        allowed: false,
        reason: "missing-confirmation",
      }
    );
    assert.deepEqual(
      gate(
        recordsFold([
          bind,
          record(2, "confirm", { spec: "s1" }, "user"),
          selected,
        ]),
        { spec: "s0", plan: "p0" },
        undefined
      ),
      { allowed: false, reason: "missing-confirmation" }
    );
    assert.deepEqual(
      gate(
        recordsFold([
          bind,
          record(2, "confirm", { spec: "s0" }, "user"),
          selected,
        ]),
        { plan: "p0" },
        undefined
      ),
      {
        allowed: false,
        reason: "missing-confirmation",
      }
    );
  }

  assert.deepEqual(gate(selectedLevelFold("low"), {}, undefined), {
    allowed: false,
    reason: "missing-confirmation",
  });
});

test("confirm gate carries non-intent spec edits forward and refuses intent edits", () => {
  const bind = record(1, "bind", { spec: "s", plan: "p" });
  const confirm = record(2, "confirm", { spec: "s0" }, "user");
  const approval = record(3, "approval", { spec: "s0", plan: "p0" }, "user");

  const specEdit = (
    seq: number,
    before: string,
    after: string,
    klass: string
  ) => record(seq, "edit", { artifact: "spec", before, after, class: klass });

  assert.deepEqual(
    gate(
      recordsFold([
        bind,
        confirm,
        specEdit(3, "s0", "s1", "non-intent"),
        record(4, "level", { level: "low" }),
      ]),
      { spec: "s1", plan: "p0" },
      SKIP_LOW
    ),
    { allowed: true }
  );
  assert.deepEqual(
    gate(
      recordsFold([
        bind,
        confirm,
        approval,
        specEdit(4, "s0", "s1", "non-intent"),
      ]),
      { spec: "s1", plan: "p0" },
      undefined
    ),
    { allowed: true }
  );
  assert.deepEqual(
    gate(
      recordsFold([
        bind,
        confirm,
        specEdit(3, "s0", "s1", "intent"),
        record(4, "level", { level: "low" }),
      ]),
      { spec: "s1", plan: "p0" },
      SKIP_LOW
    ),
    {
      allowed: false,
      reason: "missing-confirmation",
    }
  );
  assert.deepEqual(
    gate(
      recordsFold([bind, confirm, approval, specEdit(4, "s0", "s1", "intent")]),
      { spec: "s1", plan: "p0" },
      undefined
    ),
    { allowed: false, reason: "missing-confirmation" }
  );
  const reconfirm = record(4, "confirm", { spec: "s1" }, "user");
  assert.deepEqual(
    gate(
      recordsFold([
        bind,
        confirm,
        specEdit(3, "s0", "s1", "intent"),
        reconfirm,
        record(5, "level", { level: "low" }),
      ]),
      { spec: "s1", plan: "p0" },
      SKIP_LOW
    ),
    { allowed: true }
  );
});

test("a design-only session gates on a current design approval whatever allIncrements says", () => {
  const bind = record(1, "bind", { spec: "s", design: "d" });
  const confirm = record(2, "confirm", { spec: "s0" }, "user");
  const current = { spec: "s0", design: "d0" };

  assert.deepEqual(gate(recordsFold([bind, confirm]), current, undefined), {
    allowed: false,
    reason: "missing-approval",
  });

  for (const allIncrements of [true, false, undefined]) {
    const approval = record(
      3,
      "approval",
      {
        spec: "s0",
        design: "d0",
        ...(allIncrements !== undefined && { allIncrements }),
      },
      "user"
    );

    assert.deepEqual(
      gate(recordsFold([bind, confirm, approval]), current, undefined),
      {
        allowed: true,
      }
    );
    assert.deepEqual(
      gate(
        recordsFold([bind, confirm, approval]),
        {
          ...current,
          design: "d1",
        },
        undefined
      ),
      { allowed: false, reason: "unrecorded-change", artifact: "design" }
    );
  }

  assert.deepEqual(
    gate(
      recordsFold([
        bind,
        confirm,
        record(3, "approval", { spec: "s0", plan: "p0" }, "user"),
      ]),
      current,
      undefined
    ),
    { allowed: false, reason: "missing-approval" }
  );
});

test("design approval stays current across recorded non-intent edits and ends on an intent edit of either artifact", () => {
  const bind = record(1, "bind", { spec: "s", design: "d" });
  const confirm = record(2, "confirm", { spec: "s0" }, "user");

  const approval = record(
    3,
    "approval",
    { spec: "s0", design: "d0", allIncrements: true },
    "user"
  );

  const edit = (
    seq: number,
    artifact: string,
    before: string,
    after: string,
    klass = "non-intent"
  ) => record(seq, "edit", { artifact, before, after, class: klass });

  const base = [bind, confirm, approval];
  assert.equal(
    designApprovalCurrent(recordsFold(base), "s0", "d0", undefined),
    true
  );
  assert.equal(
    designApprovalCurrent(
      recordsFold([...base, edit(4, "design", "d0", "d1")]),
      "s0",
      "d1",
      undefined
    ),
    true
  );
  assert.equal(
    designApprovalCurrent(
      recordsFold([...base, edit(4, "spec", "s0", "s1")]),
      "s1",
      "d0",
      undefined
    ),
    true
  );

  for (const artifact of ["spec", "design"]) {
    const intent = recordsFold([
      ...base,
      edit(
        4,
        artifact,
        artifact === "spec" ? "s0" : "d0",
        `${artifact}1`,
        "intent"
      ),
    ]);

    assert.equal(
      designApprovalCurrent(
        intent,
        artifact === "spec" ? "spec1" : "s0",
        artifact === "design" ? "design1" : "d0",
        undefined
      ),
      false,
      artifact
    );
  }

  assert.equal(
    designApprovalCurrent(recordsFold(base), "s0", "d1", undefined),
    false
  );
  assert.equal(
    designApprovalCurrent(recordsFold(base), undefined, "d0", undefined),
    false
  );
  assert.equal(
    designApprovalCurrent(recordsFold(base), "s0", null, undefined),
    false
  );
  assert.equal(
    designApprovalCurrent(recordsFold([bind, confirm]), "s0", "d0", undefined),
    false
  );
});

test("design approval reads the latest approval that holds a design", () => {
  const bind = record(1, "bind", { spec: "s", plan: "p", design: "d" });

  const designApproval = record(
    2,
    "approval",
    { spec: "s0", design: "d0" },
    "user"
  );

  const planApproval = record(
    3,
    "approval",
    { spec: "s9", plan: "p0" },
    "user"
  );

  assert.equal(
    designApprovalCurrent(
      recordsFold([bind, designApproval, planApproval]),
      "s0",
      "d0",
      undefined
    ),
    true
  );
  assert.equal(
    designApprovalCurrent(
      recordsFold([bind, planApproval]),
      "s9",
      "d0",
      undefined
    ),
    false
  );
});

test("the verification carry source is the latest earlier record of the same target and spec that is not no-op", () => {
  const verification = (seq: number, data: JsonObject) =>
    record(seq, "integrate", {
      phase: "verification",
      cycle: seq,
      head: "h",
      reason: "r",
      open: [],
      ...data,
    });

  const early = verification(1, { spec: "a.spec.md", outcome: "proved" });
  const opened = record(2, "integrate", { phase: "opened" });

  const other1 = verification(3, {
    target: "other",
    spec: "a.spec.md",
    outcome: "proved",
  });

  const other2 = verification(4, {
    target: "other",
    spec: "a.spec.md",
    outcome: "no-op",
  });

  const inside = verification(5, { spec: "a.spec.md", outcome: "partial" });
  const folded = recordsFold([early, opened, other1, other2, inside]);

  assert.equal(
    verificationCarrySource(folded, { target: "other", spec: "a.spec.md" })
      ?.seq,
    3
  );
  assert.equal(
    verificationCarrySource(folded, {
      target: "integration",
      spec: "a.spec.md",
    })?.seq,
    5
  );
  assert.equal(
    verificationCarrySource(folded, {
      target: "integration",
      spec: "b.spec.md",
    }),
    undefined
  );
  assert.equal(
    verificationCarrySource(recordsFold([early, opened]), {
      target: "integration",
      spec: "a.spec.md",
    }),
    undefined
  );
});
