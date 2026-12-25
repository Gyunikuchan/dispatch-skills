import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { writeDb } from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { loadRejections } from "../../../skills/dispatch/scripts/toolkit/confirmations.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { withHeader } from "../../helpers/artifacts.ts";
import {
  defined,
  jsonObject,
  listOf,
  narrow,
  numeric,
  optional,
  readJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import type { JsonObject } from "../../helpers/guards.ts";
import { recordPlanChecks } from "../../helpers/ledger-setup.ts";
import type { StoredRound } from "../../helpers/review-round.ts";
import { saveRound } from "../../helpers/review-round.ts";
import { sessionFixture } from "../../helpers/session-world.ts";
import { writeStory } from "../../helpers/story.ts";
import { openIntegration } from "./helpers/integration-git.ts";
import {
  REJECTED_ROSTER,
  rejectedFinding,
  answeredRequest,
} from "./helpers/rejection.ts";
import {
  reportPlan,
  append,
  reportFixture,
  invoke,
  recordDelivered,
  openFollowUpWork,
} from "./helpers/report-fixture.ts";
import { leaseNames, skipLowApproval } from "./helpers/session.ts";

const fixture = async (
  count = 4,
  risk?: string,
  source = risk === undefined
    ? reportPlan(count)
    : withHeader(reportPlan(count), {
        risk: `${risk} — completion gate fixture`,
      })
) => await reportFixture(source, { diagnostics: false });

test("review tool rows do not complete a report, while manual evidence does", async () => {
  const source = reportPlan(1).replace(
    "(REQ-1 · check)",
    "(REQ-1 · review)\n  - Review: artifact: src/task-1.ts; scenario: inspect the delivered source; pass: the user records review evidence"
  );

  const f = await fixture(1, undefined, source);

  const repo = await openIntegration(f);
  await recordPlanChecks(f, repo.tree);
  await recordDelivered(f, repo.head);

  const rendered = await invoke(f, "report", "render");
  assert.match(
    rendered.output.summary,
    /SC verified 1, manual 0, waived 0, missing 1/u
  );
  const blocked = await invoke(f, "report", "complete");
  assert.equal(blocked.output.reason, "criteria-unmet");

  await append(f, {
    kind: "manual-complete",
    by: "user",
    quote: "I reviewed the delivered source against the scenario.",
    data: { criterion: "SC1", evidence: "manual/SC1-review.md" },
  });
  const invokeResult = await invoke(f, "report", "complete");

  assert.equal(invokeResult.exit, 0);
});

const inspectSource = () =>
  reportPlan(1).replace(
    "(REQ-1 · check)",
    [
      "(REQ-1 · inspect)",
      "  - Review: artifact: src/task-1.ts; scenario: read the delivered source; pass: the source matches the outcome",
    ].join("\n")
  );

const rulingRecord = (data: JsonObject) => ({
  kind: "ruling",
  by: "orchestrator",
  data,
});

test("an inspection ruling on the delivered tree completes the report while an orchestrator manual-complete is refused", async () => {
  const f = await fixture(1, undefined, inspectSource());

  const repo = await openIntegration(f);
  await recordPlanChecks(f, repo.tree);
  await recordDelivered(f, repo.head);

  const blocked = await invoke(f, "report", "complete");
  assert.equal(blocked.output.reason, "criteria-unmet");

  const refused = await invoke(
    f,
    "ledger",
    "append",
    f.artifact(
      "manual.json",
      JSON.stringify({
        kind: "manual-complete",
        by: "orchestrator",
        key: "manual:orchestrator",
        data: { criterion: "SC1", evidence: "manual/SC1.md" },
      })
    )
  );

  assert.equal(refused.output.reason, "user-only");

  const stillBlocked = await invoke(f, "report", "complete");
  assert.equal(stillBlocked.output.reason, "criteria-unmet");

  await append(
    f,
    rulingRecord({
      subject: "inspection:SC1",
      ruling: "met",
      rationale: "read src/task-1.ts against the scenario",
    })
  );

  const rendered = await invoke(f, "report", "render");

  assert.match(
    rendered.output.summary,
    /SC verified 1, inspected 1, manual 0, waived 0, missing 0/u
  );

  const completed = await invoke(f, "report", "complete");
  assert.equal(completed.exit, 0);
});

test("an inspection ruling on an older tree leaves the report incomplete until re-inspected", async () => {
  const f = await fixture(1, undefined, inspectSource());

  const repo = await openIntegration(f);
  await recordPlanChecks(f, repo.tree);
  await append(
    f,
    rulingRecord({
      subject: "inspection:SC1",
      ruling: "met",
      rationale: "read src/task-1.ts against the scenario",
    })
  );
  const next = await repo.commit({ "src/task-1.ts": "two\n" });
  await recordPlanChecks(f, next.tree);
  await recordDelivered(f, next.head);

  const stale = await invoke(f, "report", "complete");
  assert.equal(stale.output.reason, "criteria-unmet");

  await append(
    f,
    rulingRecord({
      subject: "inspection:SC1",
      ruling: "met",
      rationale: "re-read src/task-1.ts on the new tree",
    })
  );

  const completed = await invoke(f, "report", "complete");
  assert.equal(completed.exit, 0);
});

test("pending MUST rejection prevents report completion until attributed agreement", async () => {
  const f = await fixture(1);

  const repo = await openIntegration(f);
  await recordPlanChecks(f, repo.tree);
  await recordDelivered(f, repo.head);
  const review = "plan-report.plan";

  const metadata = {
    cap: 1,
    startSeq: 0,
    target: "captured",
    spec: { path: path.join(f.root, "brief.spec.md"), hash: "original" },
    artifactPath: path.join(f.root, "report.plan.md"),
    roster: REJECTED_ROSTER,
  };

  const rejected = { metadata, findings: [rejectedFinding()] };

  const dir = saveRound(f.session, review, 1, rejected);
  await append(f, {
    kind: "ruling",
    by: "orchestrator",
    key: "rejection-test",
    data: {
      subject: "review:plan-report.plan:R1-F001",
      ruling: "rejected",
      rationale: "Writes have a bound",
    },
  });
  const invokeResult2 = await invoke(f, "report", "complete");

  assert.equal(invokeResult2.output.reason, "review-confirmation-required");
  fs.writeFileSync(path.join(dir, "round.json"), "{invalid");
  const rendered = await invoke(f, "report", "render");
  assert.equal(rendered.exit, 0, JSON.stringify(rendered));
  assert.match(rendered.output.summary, /confirmation unavailable/u);
  const invokeResult3 = await invoke(f, "report", "complete");

  assert.equal(invokeResult3.output.reason, "review-confirmation-required");
  saveRound(f.session, review, 1, rejected);
  await append(f, {
    kind: "ruling",
    by: "orchestrator",
    key: "duplicate-original",
    data: {
      subject: "review:plan-report.plan:R1-F001",
      ruling: "duplicate",
      rationale: "Same issue as R1-F999",
    },
  });
  const invokeResult4 = await invoke(f, "report", "complete");

  assert.equal(
    invokeResult4.output.reason,
    "review-confirmation-required",
    "a duplicate ruling cannot discard the pending original rejection"
  );
  await append(f, {
    kind: "escalation",
    by: "tool",
    key: "open-rejection",
    data: {
      id: "rejection:plan-report.plan:R1-F001",
      state: "open",
      summary: "Reviewer disputes rejection",
    },
  });
  const invokeResult5 = await invoke(f, "report", "complete");

  assert.equal(invokeResult5.output.reason, "review-confirmation-required");
  await append(f, {
    kind: "escalation",
    by: "orchestrator",
    key: "resolved-rejection",
    data: {
      id: "rejection:plan-report.plan:R1-F001",
      state: "resolved",
      summary: "User asks to recheck bounded write evidence",
    },
  });

  const { request } = defined(
    loadRejections(f.session, foldLedger(f.session), ["plan-report.plan"])[0]
  );

  const answer = (reply: Partial<StoredRound>) => {
    saveRound(f.session, review, 2, {
      metadata: {
        ...metadata,
        startSeq: foldLedger(f.session).lastSeq,
      },
      requests: [request],
      ...reply,
    });
  };

  answer(answeredRequest(request, { responder: null }));
  const invokeResult6 = await invoke(f, "report", "complete");

  assert.equal(invokeResult6.output.reason, "review-confirmation-required");
  answer(
    answeredRequest(request, {
      responder: {
        slot: "agy[0]",
        platform: "agy",
        model: null,
        native: false,
      },
    })
  );
  const invokeResult7 = await invoke(f, "report", "complete");

  assert.equal(invokeResult7.output.reason, "review-confirmation-required");
  answer(answeredRequest(request, { rationale: " " }));
  const invokeResult8 = await invoke(f, "report", "complete");

  assert.equal(invokeResult8.output.reason, "review-confirmation-required");
  answer({
    findings: [],
    result: {
      failed: [
        {
          slot: "claude[0]",
          state: "failed",
          cls: "auth",
          reason: "No reply",
        },
      ],
    },
  });
  const invokeResult9 = await invoke(f, "report", "complete");

  assert.equal(invokeResult9.output.reason, "review-confirmation-required");
  answer(answeredRequest(request));
  const invokeResult10 = await invoke(f, "report", "complete");

  assert.equal(invokeResult10.exit, 0);
});

test("report complete statuses enforces user records and counts unique integrated tasks", async () => {
  const f = await fixture(4);

  const repo = await openIntegration(f);

  // Three commands pass, one fails and one never ran: every automated row lacks both of those.
  await recordPlanChecks(f, repo.tree, {
    commands: [
      "node verify-1.js",
      "node verify-2.js",
      "node verify-3.js",
      "node contract-check.js",
    ],
    exits: { "node verify-3.js": 1 },
  });

  const malformedReview = path.join(
    f.session,
    ".state",
    "reviews",
    "malformed-review",
    "round-1",
    "round.json"
  );

  fs.mkdirSync(path.dirname(malformedReview), { recursive: true });
  fs.writeFileSync(malformedReview, "{invalid");

  let result = await invoke(f, "report", "complete");
  assert.equal(result.exit, 4);
  assert.equal(result.output.reason, "criteria-unmet");
  assert.match(result.output.summary, /SC2/u);
  assert.match(result.output.summary, /SC3/u);
  assert.equal(
    fs.existsSync(path.join(f.session, "report.walkthrough.html")),
    false
  );
  fs.rmSync(path.dirname(malformedReview), { recursive: true, force: true });

  const bad = await invoke(
    f,
    "ledger",
    "append",
    f.artifact(
      "event.json",
      JSON.stringify({
        kind: "waiver",
        by: "orchestrator",
        data: { command: "node verify-3.js", reason: "not mine to waive" },
      })
    )
  );

  assert.equal(bad.exit, 1);
  assert.equal(bad.output.reason, "user-only");

  result = await invoke(f, "report", "complete");
  assert.equal(result.exit, 4);
  assert.equal(result.output.reason, "criteria-unmet");
  assert.match(
    result.output.summary,
    /Missing criteria: SC1, SC2, SC3, SC4, contract/u
  );

  // The user waives the failing command; the command that never ran still holds every row.
  await append(f, {
    kind: "waiver",
    by: "user",
    quote: "verify-3 approved",
    data: { command: "node verify-3.js", reason: "approved exception" },
  });
  result = await invoke(f, "report", "complete");
  assert.equal(result.exit, 4);
  assert.equal(result.output.reason, "criteria-unmet");
  assert.match(
    result.output.summary,
    /Missing criteria: SC1, SC2, SC3, SC4, contract/u
  );

  await append(f, {
    kind: "waiver",
    by: "user",
    quote: "verify-4 approved",
    data: { command: "node verify-4.js", reason: "never ran here" },
  });
  result = await invoke(f, "report", "complete");
  assert.equal(result.exit, 4);
  assert.equal(result.output.reason, "undelivered");

  for (const task of ["T1", "T2", "T1", "T99"]) {
    await append(f, {
      kind: "integrate",
      by: "tool",
      data: { phase: "done", task, commit: repo.head },
    });
  }

  await append(f, {
    kind: "integrate",
    by: "tool",
    data: { phase: "started", task: "T3", candidate: repo.head },
  });
  await append(f, {
    kind: "integrate",
    by: "tool",
    data: { phase: "fix", commit: repo.head, reason: "fixture repair" },
  });
  await append(f, {
    kind: "integrate",
    by: "tool",
    data: {
      phase: "abandoned",
      task: "T4",
      candidate: repo.head,
      reason: "fixture abandoned",
    },
  });
  await recordDelivered(f, repo.head);
  const recordCount = foldLedger(f.session).records.length;
  result = await invoke(f, "report", "complete");
  assert.equal(result.exit, 0, result.output.summary);

  const completed = foldLedger(f.session).records;
  assert.equal(completed.length, recordCount + 1);
  assert.equal(completed.at(-1)?.kind, "note");

  result = await invoke(f, "report", "complete");
  assert.equal(result.exit, 0, result.output.summary);
  assert.equal(foldLedger(f.session).records.length, recordCount + 1);

  const page = fs.readFileSync(
    path.join(f.session, "report.walkthrough.html"),
    "utf-8"
  );

  // The page lists each waived command once, with its reason and not the user's chat words.
  assert.match(page, /2 waived checks/u);
  assert.match(
    page,
    /node verify-3\.js: waived by the user\. Reason: approved exception/u
  );
  assert.match(
    page,
    /node verify-4\.js: waived by the user\. Reason: never ran here/u
  );
  assert.doesNotMatch(page, /verify-3 approved/u);
  assert.ok(page.includes(`Commit ${repo.head.slice(0, 12)} on main`), page);
});

const resumeView = async (f: ReturnType<typeof sessionFixture>) => {
  const result = await invoke(f, "status", "show", "--resume");
  assert.equal(result.exit, 0, result.output.summary);

  return readJson(defined(result.output.path), jsonObject);
};

const resumeReason = async (f: ReturnType<typeof sessionFixture>) => {
  const view = await resumeView(f);

  return view["reason"];
};

const landedFixture = async () => {
  const f = await fixture(1);
  const repo = await openIntegration(f);
  await recordPlanChecks(f, repo.tree);
  await recordDelivered(f, repo.head);

  return f;
};

test("resume ends at complete after report complete and reopens on any later non-note record", async () => {
  const f = await landedFixture();

  assert.equal(await resumeReason(f), "delivered");

  const result = await invoke(f, "report", "complete");
  assert.equal(result.exit, 0, result.output.summary);

  const view = await resumeView(f);
  assert.equal(view["reason"], "complete");
  assert.equal(view["next"], "done");
  assert.equal(Object.hasOwn(view, "action"), false);

  await append(f, {
    kind: "level",
    by: "orchestrator",
    key: "level:late",
    data: { level: "low" },
  });
  assert.equal(await resumeReason(f), "delivered");

  const again = await invoke(f, "report", "complete");
  assert.equal(again.exit, 0, again.output.summary);
  assert.equal(await resumeReason(f), "complete");
});

test("a completion note write fault after publishing leaves resume at delivered and a rerun appends the note", async () => {
  const f = await landedFixture();

  const recordCount = foldLedger(f.session).records.length;

  // The trigger fails only the completion note's insert; the walkthrough write passes through.
  writeDb(f.session, (tx) => {
    tx.exec(
      "CREATE TRIGGER abort_note BEFORE INSERT ON ledger WHEN NEW.key LIKE 'report-complete:%' BEGIN SELECT RAISE(ABORT, 'note'); END"
    );
  });

  const faulted = await invoke(f, "report", "complete");

  writeDb(f.session, (tx) => {
    tx.exec("DROP TRIGGER abort_note");
  });

  assert.equal(faulted.output.reason, "state-unreadable");
  assert.equal(
    fs.existsSync(path.join(f.session, "report.walkthrough.html")),
    true
  );
  assert.equal(foldLedger(f.session).records.length, recordCount);
  assert.equal(await resumeReason(f), "delivered");

  const rerun = await invoke(f, "report", "complete");
  assert.equal(rerun.exit, 0, rerun.output.summary);
  assert.equal(foldLedger(f.session).records.length, recordCount + 1);
  assert.equal(await resumeReason(f), "complete");
});

const nextActionCases = [
  {
    evidence: "inspect",
    names: "inspection:SC1",
    excludes: ["manual-complete", "check run"],
  },
  {
    evidence: "review",
    names: "manual-complete",
    excludes: ["inspection:", "check run"],
  },
  {
    evidence: "check",
    names: "check run",
    excludes: ["manual-complete", "inspection:"],
  },
];

for (const item of nextActionCases) {
  test(`the criteria-unmet refusal for a ${item.evidence} criterion names ${item.names}`, async () => {
    const reviewLine =
      "  - Review: artifact: src/task-1.ts; scenario: read the delivered source; pass: the source matches the outcome";

    const source = reportPlan(1).replace(
      "(REQ-1 · check)",
      item.evidence === "check"
        ? "(REQ-1 · check)"
        : `(REQ-1 · ${item.evidence})
${reviewLine}`
    );

    const f = await fixture(1, undefined, source);

    const repo = await openIntegration(f);

    // Every plan command passes except for a check criterion, so only the class under test is missing.
    await (item.evidence === "check"
      ? Promise.resolve()
      : recordPlanChecks(f, repo.tree));
    await recordDelivered(f, repo.head);

    const refused = await invoke(f, "report", "complete");
    assert.equal(refused.exit, 4);
    assert.equal(refused.output.reason, "criteria-unmet");
    assert.ok(refused.output.summary.includes(item.names));

    for (const other of item.excludes) {
      assert.ok(!refused.output.summary.includes(other), other);
    }
  });
}

test("report complete delivery binds evidence and delivery to the locked tree and HEAD", async () => {
  const f = await fixture(1);

  const repo = await openIntegration(f);
  const treeReadLocked: boolean[] = [];

  f.deps.run = async (argv, options) => {
    if (argv.includes("write-tree")) {
      treeReadLocked.push(leaseNames(f.session).includes("session"));
    }

    return await repo.git.run(argv, options);
  };

  // Only the reads of the gate count, not those of the fixture's story.
  const delivered = async (head: string) => {
    const reads = treeReadLocked.length;

    await recordDelivered(f, head);
    treeReadLocked.length = reads;
  };

  await recordPlanChecks(f, repo.tree);
  await delivered(repo.head);
  const invokeResult11 = await invoke(f, "report", "complete");

  assert.equal(invokeResult11.exit, 0);

  const next = await repo.commit({ "src/task-1.ts": "two\n" });
  await append(f, {
    kind: "integrate",
    by: "tool",
    data: {
      phase: "fix",
      commit: next.head,
      reason: "new integrated commit",
    },
  });
  let result = await invoke(f, "report", "complete");
  assert.equal(result.exit, 4);
  assert.equal(result.output.reason, "undelivered");

  await delivered(next.head);
  result = await invoke(f, "report", "complete");
  assert.equal(result.exit, 4);
  assert.equal(result.output.reason, "criteria-unmet");

  await recordPlanChecks(f, next.tree);
  const invokeResult12 = await invoke(f, "report", "complete");

  assert.equal(invokeResult12.exit, 0);

  repo.write({ "src/task-1.ts": "dirty\n" });
  result = await invoke(f, "report", "complete");
  assert.equal(result.exit, 4);
  assert.equal(result.output.reason, "undelivered");

  // The delivered source answers for the work once the checkout is gone.
  fs.rmSync(repo.checkout, { recursive: true });
  result = await invoke(f, "report", "complete");
  assert.equal(result.exit, 0, result.output.summary);

  const expanded = f.artifact("expanded.plan.md", reportPlan(2));
  await append(f, {
    kind: "bind",
    by: "tool",
    data: { spec: "brief.spec.md", plan: path.relative(f.root, expanded) },
  });
  result = await invoke(f, "report", "complete");
  assert.equal(result.exit, 4);
  assert.equal(result.output.reason, "criteria-unmet");
  assert.match(result.output.summary, /SC2/u);

  // Another writer must not change the tree between the gate's read of it and the verdict.
  assert.deepEqual(new Set(treeReadLocked), new Set([true]));
});

test("report complete low session accepts bound evidence and a user contract waiver without approval", async () => {
  const f = await fixture(1);

  skipLowApproval(f);
  const repo = await openIntegration(f);
  await append(f, {
    kind: "level",
    by: "tool",
    data: { level: "low" },
  });

  await recordPlanChecks(f, repo.tree, {
    commands: ["node verify-1.js"],
  });

  await append(f, {
    kind: "waiver",
    by: "user",
    quote: "contract waiver quote",
    data: {
      command: "node contract-check.js",
      reason: "manual contract acceptance",
    },
  });
  await append(f, {
    kind: "edit",
    by: "tool",
    data: {
      artifact: "plan",
      before: `sha256:${"1".repeat(64)}`,
      after: `sha256:${"2".repeat(64)}`,
      class: "intent",
      affects: ["SC1"],
      rationale: "clarified the acceptance boundary",
      diffRef: "plan-edit.diff",
    },
  });
  await recordDelivered(f, repo.head);

  const result = await invoke(f, "report", "complete");
  assert.equal(result.exit, 0, result.output.summary);

  const page = fs.readFileSync(
    path.join(f.session, "report.walkthrough.html"),
    "utf-8"
  );

  assert.match(
    page,
    /node contract-check\.js: waived by the user\. Reason: manual contract acceptance/u
  );
  assert.match(
    page,
    /Changed the plan \(intent\): clarified the acceptance boundary/u
  );
  assert.doesNotMatch(page, /contract waiver quote|sha256:|brief\.spec\.md/u);
  assert.equal(
    foldLedger(f.session).records.some((record) => record.kind === "approval"),
    false
  );
});

test("report complete refuses story-required at every risk tier until the story is valid", async () => {
  for (const tier of ["low", "med", "high"]) {
    const f = await fixture(1, tier);

    skipLowApproval(f);
    const repo = await openIntegration(f);
    await recordPlanChecks(f, repo.tree);
    await recordDelivered(f, repo.head);
    fs.rmSync(path.join(f.session, "report.story.json"));

    const refused = await invoke(f, "report", "complete");
    assert.equal(refused.exit, 4);
    assert.equal(refused.output.reason, "story-required");
    assert.match(refused.output.summary, /the file is missing/u);
    assert.equal(
      fs.existsSync(path.join(f.session, "report.walkthrough.html")),
      false
    );

    await writeStory(f, { title: "" });
    const invalid = await invoke(f, "report", "complete");
    assert.equal(invalid.output.reason, "story-required");
    assert.match(invalid.output.summary, /: title: /u);

    await writeStory(f);
    const completed = await invoke(f, "report", "complete");
    assert.equal(completed.exit, 0, completed.output.summary);
  }
});

test("a landed delivery completes by source and ignores later caller history", async () => {
  const f = await fixture(1);

  const repo = await openIntegration(f);
  await recordPlanChecks(f, repo.tree);
  await append(f, {
    kind: "integrate",
    by: "tool",
    data: {
      phase: "delivered",
      dest: { path: f.root, branch: "main" },
      from: repo.base,
      source: repo.head,
    },
  });
  await append(f, {
    kind: "integrate",
    by: "tool",
    data: { phase: "committed", commit: "e".repeat(40), source: repo.head },
  });
  await writeStory(f);
  f.artifact("later.txt", "caller work after the delivery\n");
  repo.git.commit(f.root);
  const invokeResult15 = await invoke(f, "report", "complete");

  assert.equal(invokeResult15.exit, 0);
  // The same tree at another commit is still not the delivered one.
  await repo.commit({}, "later integration commit");
  const invokeResult16 = await invoke(f, "report", "complete");

  assert.equal(invokeResult16.output.reason, "undelivered");
});

// SECTION: standalone summary
const putSessionFile = (
  f: ReturnType<typeof sessionFixture>,
  relative: string,
  body: string
) => {
  const file = path.join(f.session, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
};

// A verification record of another tree with one inspected claim.
const appendOtherTree = async (f: ReturnType<typeof sessionFixture>) => {
  putSessionFile(f, "verification/report.txt", "# Report\n");
  putSessionFile(
    f,
    "verification/1/claims.json",
    JSON.stringify({
      rows: [
        {
          id: "B1",
          req: "REQ-2",
          claim: "named revision claim",
          grade: "inspected",
          source: ["docs/a.md"],
        },
      ],
    })
  );
  await append(f, {
    kind: "integrate",
    by: "orchestrator",
    data: {
      phase: "verification",
      cycle: 1,
      outcome: "partial",
      head: "a".repeat(40),
      reason: "named revision",
      open: [],
      report: "verification/report.txt",
      claims: ["verification/1/claims.json"],
      target: "other",
    },
  });
};

test("report complete standalone summary keeps its lint-errors refusal without a bound plan", async () => {
  const f = sessionFixture({ memory: true });

  const skillRoot = path.join(f.root, "isolated-skill");
  fs.mkdirSync(skillRoot);
  f.deps.skillRoot = skillRoot;
  await appendOtherTree(f);

  const result = await invoke(f, "report", "complete");
  assert.equal(result.exit, 4);
  assert.equal(result.output.reason, "lint-errors");
  assert.equal(
    fs.existsSync(path.join(f.session, "verification-summary.md")),
    false
  );
});

test("report complete standalone summary writes the summary and returns summaryPath only with an other-tree record", async () => {
  const f = await fixture(1);

  const repo = await openIntegration(f);
  await recordPlanChecks(f, repo.tree);
  await recordDelivered(f, repo.head);

  const summaryFile = path.join(f.session, "verification-summary.md");

  const plain = await invoke(f, "report", "complete");
  assert.equal(plain.exit, 0, plain.output.summary);
  assert.equal(fs.existsSync(summaryFile), false);
  assert.equal(
    readJson(
      defined(plain.output.path),
      withFields({ summaryPath: optional(text) })
    ).summaryPath,
    undefined
  );

  await appendOtherTree(f);

  const result = await invoke(f, "report", "complete");
  assert.equal(result.exit, 0, result.output.summary);
  assert.equal(
    readJson(
      defined(result.output.path),
      withFields({ summaryPath: optional(text) })
    ).summaryPath,
    "verification-summary.md"
  );
  assert.ok(fs.readFileSync(summaryFile, "utf-8").includes("| B1 | REQ-2 |"));
});

test("report complete lists the integration changes against the current base after a sync and names the unplanned path", async () => {
  const f = await fixture(1);

  const repo = await openIntegration(f);
  // The caller moves on, and the sync brings its file into the integration.
  f.artifact("caller.txt", "caller\n");
  const caller = repo.git.commit(f.root);

  const merge = await repo.commit({
    "caller.txt": "caller\n",
    "src/unplanned.ts": "extra\n",
  });

  await recordPlanChecks(f, merge.tree);
  await append(f, {
    kind: "integrate",
    by: "tool",
    data: {
      phase: "synced",
      from: repo.base,
      to: caller,
      head: repo.head,
      merge: merge.head,
    },
  });
  await append(f, {
    kind: "integrate",
    by: "tool",
    data: {
      phase: "delivered",
      dest: { path: f.root, branch: "main" },
      from: caller,
      source: merge.head,
    },
  });
  await append(f, {
    kind: "integrate",
    by: "tool",
    data: { phase: "committed", commit: "e".repeat(40), source: merge.head },
  });

  await writeStory(f);
  const completed = await invoke(f, "report", "complete");
  assert.equal(completed.exit, 0, completed.output.summary);

  const reported = readJson(
    defined(completed.output.path),
    withFields({
      changes: listOf(withFields({ action: text, path: text })),
      deviations: withFields({ unplannedPaths: listOf(text) }),
    })
  );

  assert.deepEqual(
    reported.changes.map((change) => [change.action, change.path]),
    [
      ["NEW", "src/task-1.ts"],
      ["NEW", "src/unplanned.ts"],
    ]
  );
  assert.deepEqual(reported.deviations.unplannedPaths, ["src/unplanned.ts"]);
});

/** Completes a session with three commits of the work; returns how many of them the report offers to squash. */
const squashOffer = async (
  others: boolean,
  pushed: (first: string) => string[] | undefined = () => {}
) => {
  const f = await fixture(1);
  const repo = await openIntegration(f);
  const work = await openFollowUpWork(f, repo, { others });
  await recordPlanChecks(f, work.tree);
  await work.land();

  const update = pushed(`${work.named}^`);

  if (update) {
    await f.deps.run(["git", "update-ref", ...update], { cwd: f.root });
  }

  const { exit, output, value } = await invoke(f, "report", "complete");
  assert.equal(exit, 0, output.summary);

  return narrow(
    value,
    withFields({ squash: optional(withFields({ commits: numeric })) })
  ).squash?.commits;
};

test("report complete offers a squash only while it is safe", async () => {
  assert.equal(await squashOffer(false), 3);
  assert.equal(await squashOffer(true), undefined);
  assert.equal(
    await squashOffer(false, (first) => ["refs/remotes/origin/main", first]),
    undefined
  );
});
