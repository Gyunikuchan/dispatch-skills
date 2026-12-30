import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import { appendOne } from "../../helpers/append-one.ts";
import {
  defined,
  listOf,
  optional,
  readJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { scriptDelegate } from "../../helpers/reporting-delegate.ts";
import {
  CLEAN,
  fixture,
  taskPlan,
  promptOf,
  reviewConfig,
} from "../../helpers/review-fixture.ts";
import type { ReviewFixture } from "../../helpers/review-fixture.ts";
import { findingsJsonOf, isRoundFile } from "../../helpers/session-results.ts";
import {
  coverageReview,
  launchTask,
  modelRepository,
  integrationOver,
} from "./helpers/review-model-fixture.ts";

const Findings = withFields({
  findings: listOf(
    withFields({
      id: text,
      recurrence: optional(withFields({ of: text })),
      unresolved: optional(withFields({ of: text })),
    })
  ),
  escalations: optional(listOf(withFields({ key: text }))),
});

const FINDING = {
  status: "FINDINGS",
  findings: [
    {
      impact: "degrades",
      trigger: "realistic",
      tag: "correctness",
      locus: "src/t1.ts:L1",
      defect: "The file returns an invalid result",
      proposedFix: "Return the expected result",
    },
  ],
};

const integrationReview = async (f: ReviewFixture) => {
  const result = await f.call("code", "integration", "low");

  assert.equal(result.exit, 0, JSON.stringify(result.output));

  return readJson(findingsJsonOf(f.session, result.value), Findings);
};

test("a code review runs without admission gates and tracks changed targets", async () => {
  const f = await fixture();
  const { git, base } = modelRepository(f);

  reviewConfig(f, {
    platforms: ["claude"],
    code: { targets: 1, rounds: 3 },
  });
  f.deps.liveness = { claude: true };
  f.caller.host = null;

  const prompts: string[] = [];

  scriptDelegate(f, (_platform, request) => {
    prompts.push(promptOf(request));

    return CLEAN;
  });

  const unknownTarget = await f.call("code", "unknown", "low");

  assert.equal(unknownTarget.output.reason, "invalid-input");

  const nothing = await f.call("code", "integration", "low");

  assert.equal(nothing.output.reason, "nothing-to-review");

  const { candidate: head } = await launchTask(f, git, "T1", 1, base, {
    "src/work.ts": "first\n",
  });

  const integration = await integrationOver(f, git, base);

  await integration.land("T1", { "src/work.ts": "first\n" });

  const review = async (target = "T1") => {
    const result = await f.call("code", target, "low");

    assert.equal(result.exit, 0, JSON.stringify(result.output));

    return readJson(findingsJsonOf(f.session, result.value), Findings);
  };

  const first = await review();

  assert.deepEqual(first.findings, []);

  const metadata = readJson(
    path.join(f.session, ".state/reviews/code-T1/round-1/round.json"),
    isRoundFile
  );

  assert.equal(metadata.target.head, head);
  assert.ok(
    defined(prompts[0], "prompt").includes(
      `comparison: ${metadata.target.base}..${head}`
    )
  );

  await review();

  const { candidate: next } = await launchTask(
    f,
    git,
    "T1",
    2,
    integration.head(),
    {
      "src/work.ts": "second\n",
    }
  );

  await integration.land("T1", { "src/work.ts": "second\n" });
  await review();

  assert.ok(
    defined(prompts.at(-1), "prompt").includes(`comparison: ${head}..${next}`)
  );
  assert.ok(defined(prompts.at(-1), "prompt").includes("src/work.ts"));

  const integrated = await review("integration");

  assert.deepEqual(integrated.findings, []);
  assert.ok(defined(prompts.at(-1), "prompt").includes("Integrated tasks: T1"));

  const integrationTarget = readJson(
    path.join(f.session, ".state/reviews/code-integration/round-1/round.json"),
    isRoundFile
  ).target;

  assert.ok(
    defined(prompts.at(-1), "prompt").includes(
      `comparison: ${integrationTarget.base}..${integrationTarget.head}`
    )
  );

  let moved = false;

  f.deps.hook = async (point) => {
    await Promise.resolve();

    if (point === "fanout:after-slot" && !moved) {
      moved = true;
      fs.writeFileSync(path.join(integration.checkout, "src/work.ts"), "fix\n");
      integration.commit();
    }
  };

  const result = await f.call("code", "integration", "low");

  assert.equal(result.output.reason, "target-moved");
  assert.equal(
    fs.existsSync(
      path.join(
        f.session,
        ".state/reviews/code-integration/round-2/findings.json"
      )
    ),
    false
  );
});

// The two tasks own `src/t1.ts` and `src/t2.ts`; the first review finds a defect in T1's file.
const recurrenceScope = async (fixOwner: boolean) => {
  const f = await fixture();

  const { git, base } = modelRepository(f, {
    "src/t1.ts": "initial\n",
    "src/t2.ts": "initial\n",
  });

  fs.writeFileSync(
    f.plan,
    taskPlan([
      ["T1", "File", "none"],
      ["T2", "Other", "none"],
    ])
  );
  reviewConfig(f, {
    platforms: ["claude"],
    code: { targets: 1, rounds: 3 },
  });
  f.deps.liveness = { claude: true };
  f.caller.host = null;
  scriptDelegate(f, () => JSON.stringify(FINDING));

  await launchTask(f, git, "T1", 1, base, { "src/t1.ts": "changed\n" });

  const integration = await integrationOver(f, git, base);

  await integration.land("T1", { "src/t1.ts": "changed\n" });

  const first = await integrationReview(f);
  const finding = defined(first.findings[0], "finding");

  await appendRecords(
    f.session,
    {
      kind: "ruling",
      key: "accepted",
      by: "orchestrator",
      data: {
        subject: `review:code-integration:${finding.id}`,
        ruling: "accepted",
        fix: "proposed",
        rationale: "Fix accepted",
      },
    },
    f.deps
  );

  if (fixOwner) {
    fs.writeFileSync(
      path.join(integration.checkout, "src/t1.ts"),
      "attempted fix\n"
    );
    integration.commit();
  } else {
    await launchTask(f, git, "T2", 1, integration.head(), {
      "src/t2.ts": "changed\n",
    });
    await integration.land("T2", { "src/t2.ts": "changed\n" });
    fs.writeFileSync(
      path.join(integration.checkout, "src/t1.ts"),
      "uncommitted attempted fix\n"
    );
    fs.mkdirSync(path.join(integration.checkout, "tests"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(integration.checkout, "tests/file.test.ts"),
      "untracked test\n"
    );
  }

  const second = await integrationReview(f);

  const again = defined(
    second.findings.find((row) => row.id === "R2-F001"),
    "R2-F001"
  );

  const escalations = defined(second.escalations, "escalations");

  if (fixOwner) {
    assert.deepEqual(again.recurrence, { of: finding.id });
    assert.deepEqual(
      escalations.filter((row) => row.key.startsWith("recurrence:")),
      []
    );
  } else {
    assert.deepEqual(again.unresolved, { of: finding.id });
    assert.equal(escalations.length, 0);
  }
};

test("an integration review reports recurrence after the owner task changes", async () => {
  await recurrenceScope(true);
});

test("an integration review reports an unresolved finding, not a recurrence, when no owner change landed", async () => {
  await recurrenceScope(false);
});

/** Reviews the integration once, lets it change, and reopens with `included`, which start the range at the reviewed head. */
const reopenedAfterReview = async (
  rounds: number,
  included: { commit: string; reason: string }[]
) => {
  const c = await coverageReview(rounds);
  const first = await c.review();

  assert.equal(first.exit, 0, JSON.stringify(first.output));

  const { base, head } = c.round(1).target;

  await c.change();
  await appendOne(
    c.f.session,
    {
      kind: "integrate",
      by: "tool",
      data: {
        phase: "reopened",
        from: base,
        to: base,
        head,
        merge: head,
        included,
        ...(included.length > 0 && { reviewFrom: head }),
      },
    },
    c.f.deps
  );

  const review = async (round: number) => {
    const result = await c.review();

    assert.equal(result.exit, 0, JSON.stringify(result.output));

    return { base: c.round(round).target.base, slots: c.targets(round).length };
  };

  return { c, base, head, review };
};

const BY_HAND = [{ commit: "c".repeat(40), reason: "fix by hand" }];

test("the first round after a reopening with included commits reads them all with the full roster, and a later one narrows", async () => {
  const { c, head, review } = await reopenedAfterReview(3, BY_HAND);

  assert.deepEqual(await review(2), { base: head, slots: 3 });
  assert.match(c.calls.at(-1)?.prompt ?? "", /cccccccccccc fix by hand/u);

  await c.change();
  assert.deepEqual(await review(3), { base: head, slots: 1 });
});

test("that first round reads them with the full roster also when the review used its capped rounds", async () => {
  const { head, review } = await reopenedAfterReview(1, BY_HAND);

  assert.deepEqual(await review(2), { base: head, slots: 3 });
});

test("a reopening without included commits keeps the target and the staffing", async () => {
  const { base, review } = await reopenedAfterReview(3, []);

  assert.deepEqual(await review(2), { base, slots: 1 });
});
