import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { resolvePricing } from "../../../skills/dispatch/scripts/lib/pricing.ts";
import type { Pricer } from "../../../skills/dispatch/scripts/lib/pricing.ts";
import { claude } from "../../../skills/dispatch/scripts/platforms/claude.ts";
import { writeMeasured } from "../../../skills/dispatch/scripts/toolkit/diagnostics.ts";
import type {
  InvocationFacts,
  RunFacts,
  YieldRowFacts,
} from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-facts.ts";
import { parseDiagnostics } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-json.ts";
import { renderDiagnostics } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-render.ts";
import {
  yieldRowKey,
  yieldRowOf,
} from "../../../skills/dispatch/scripts/toolkit/domain/launch-facts.ts";
import type { Fold } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { observe } from "../../helpers/call-context.ts";
import { writeJson } from "../../helpers/files.ts";
import { defined } from "../../helpers/guards.ts";
import { reportingDelegate } from "../../helpers/reporting-delegate.ts";
import {
  saveSlot,
  slotPath,
  roundDirectory,
} from "../../helpers/review-round.ts";
import { EMPTY_RUN } from "../../helpers/run-facts.ts";
import { sessionFacts } from "../../helpers/session-facts.ts";
import { sessionFixture } from "../../helpers/session-world.ts";
import { slotRequest } from "../../helpers/slot-request.ts";
import { saveReviewedRound, rosterSlot } from "./helpers/diagnosed-round.ts";
import {
  attempt,
  finding,
  roundSubject,
  diagnosedSession,
} from "./helpers/diagnosed-session.ts";
import { captureRuns, writeCapture, captureBody } from "./helpers/session.ts";

const ruling = (
  seq: number,
  review: string,
  id: string,
  value: string,
  rationale = "Recorded."
) => ({
  seq,
  key: `ruling-${seq}`,
  at: `2026-01-01T00:00:0${seq}Z`,
  kind: "ruling" as const,
  by: "tool",
  data: {
    subject: `review:${review}:${id}`,
    ruling: value,
    rationale,
  },
});

/** Drops the review hash and the round. */
const shortKey = (key: string) => key.split("/").slice(2).join("/");

const issueView = (facts: RunFacts) => {
  const { rows, issues } = defined(facts.reviewYield);

  return issues.map((issue) => [
    shortKey(issue.key),
    shortKey(issue.canonical),
    issue.severity,
    issue.ruling ?? "unruled",
    issue.rows.map((index) => rowLabel(defined(rows[index]))).toSorted(),
  ]);
};

const rowLabel = (row: YieldRowFacts) =>
  `${row.kind}:${row.platform}/${row.model ?? "-"}/${row.effort ?? "-"}`;

const launchesOf = (facts: RunFacts, row: YieldRowFacts) =>
  facts.invocations.filter((i) => {
    const own = yieldRowOf(i);

    return own !== undefined && yieldRowKey(own) === yieldRowKey(row);
  });

const rowLabels = (facts: RunFacts) =>
  defined(facts.reviewYield).rows.map(rowLabel).toSorted();

/** The review values of the `diagnostics.json` that the toolkit writes for the run. */
const reportOf = (session: string, facts: RunFacts) => {
  writeMeasured(session, { runs: [facts], pricer: undefined });

  const stored = parseDiagnostics(
    fs.readFileSync(path.join(session, "diagnostics.json"), "utf-8")
  );

  assert.ok("report" in stored);

  return defined(stored.report.reviewHealth);
};

const modelOf = (runs: RunFacts[], pricer?: Pricer) =>
  renderDiagnostics(runs, pricer).model;

const yieldOf = <T extends { platform?: string; effort?: string }>(
  rows: readonly T[] | undefined,
  platform: string,
  effort = "—"
) =>
  defined(
    rows?.find((row) => row.platform === platform && row.effort === effort),
    `${platform}/${effort}`
  );

const done = (slot: string, platform: string, model: string, body = "ok") => ({
  slot,
  state: "done",
  text: body,
  responder: { slot, platform, model, native: false },
});

const failureReport = (...defects: string[]) =>
  JSON.stringify({
    status: "FINDINGS",
    findings: defects.map((defect) => ({
      impact: "blocks",
      trigger: "realistic",
      locus: "§ Work",
      tag: "correctness",
      defect,
      proposedFix: "Revise the section to close the gap",
    })),
  });

test("review yield credits every source of an issue and counts each issue once", () => {
  const f = sessionFixture({ memory: true });

  const review = "plan-yield";

  saveReviewedRound({
    session: f.session,
    review,
    round: 1,
    roster: [
      rosterSlot("claude[0]", "claude", { model: "model-a" }),
      rosterSlot("codex[0]", "codex", { model: "model-b" }),
      rosterSlot("agy[0]", "agy", { model: "model-c" }),
      rosterSlot("native[0]", "codex", { native: true }),
    ],
    outcomes: [
      done("claude[0]", "claude", "model-a"),
      done("codex[0]", "codex", "model-b"),
      done("agy[0]", "agy", "model-c"),
      {
        slot: "native[0]",
        state: "done",
        text: "ok",
        responder: {
          slot: "native[0]",
          platform: "codex",
          model: "model-a",
          native: true,
        },
      },
    ],
    findings: [
      finding("R1-F001", { severity: "MUST", sources: ["claude[0]"] }),
      finding("R1-F002", { severity: "SHOULD", sources: ["claude[0]"] }),
      finding("R1-F003", { severity: "CONSIDER", sources: ["codex[0]"] }),
      finding("R1-F004", { severity: "SHOULD", sources: ["codex[0]"] }),
      finding("R1-F005", {
        severity: "SHOULD",
        sources: ["claude[0]", "codex[0]"],
      }),
      finding("R1-F006", { severity: "MUST", sources: ["native[0]"] }),
      finding("R1-F007", { severity: "MUST", sources: ["claude[0]"] }),
    ],
  });
  const subject = roundSubject(f.session, review, 1);
  captureRuns(f.session, [
    attempt(subject, {
      slot: "claude[0]",
      platform: "claude",
      model: "model-a",
      tokens: 1000,
    }),
    attempt(subject, {
      slot: "codex[0]",
      platform: "codex",
      model: "model-b",
      tokens: 500,
    }),
    attempt(subject, { slot: "agy[0]", platform: "agy", model: "model-c" }),
  ]);

  const fold: Fold = {
    records: [
      ruling(1, review, "R1-F001", "accepted"),
      ruling(2, review, "R1-F002", "rejected"),
      ruling(3, review, "R1-F003", "deferred"),
      ruling(
        4,
        review,
        "R1-F004",
        "duplicate",
        "Duplicate of R1-F001, raised by another model."
      ),
      ruling(5, review, "R1-F005", "accepted"),
      ruling(6, review, "R1-F006", "accepted"),
    ],
    lastSeq: 6,
  };

  const facts = sessionFacts(f.session, fold, "complete");

  assert.deepEqual(rowLabels(facts), [
    "native:codex/model-a/-",
    "platform:agy/model-c/-",
    "platform:claude/model-a/-",
    "platform:codex/model-b/-",
  ]);
  assert.deepEqual(issueView(facts), [
    [
      "g1/R1-F001",
      "g1/R1-F001",
      "MUST",
      "accepted",
      ["platform:claude/model-a/-"],
    ],
    [
      "g1/R1-F002",
      "g1/R1-F002",
      "SHOULD",
      "rejected",
      ["platform:claude/model-a/-"],
    ],
    [
      "g1/R1-F003",
      "g1/R1-F003",
      "CONSIDER",
      "unruled",
      ["platform:codex/model-b/-"],
    ],
    // A duplicate credits its raiser with the original's issue and ruling.
    [
      "g1/R1-F004",
      "g1/R1-F001",
      "MUST",
      "accepted",
      ["platform:codex/model-b/-"],
    ],
    [
      "g1/R1-F005",
      "g1/R1-F005",
      "SHOULD",
      "accepted",
      ["platform:claude/model-a/-", "platform:codex/model-b/-"],
    ],
    [
      "g1/R1-F006",
      "g1/R1-F006",
      "MUST",
      "accepted",
      ["native:codex/model-a/-"],
    ],
    [
      "g1/R1-F007",
      "g1/R1-F007",
      "MUST",
      "unruled",
      ["platform:claude/model-a/-"],
    ],
  ]);
  assert.deepEqual(facts.yieldIssues, { distinct: 6, unresolved: 0 });

  const report = reportOf(f.session, facts);

  // Total Unique equals the collector's distinct issue count, not the sum of the rows.
  assert.partialDeepStrictEqual(report.yieldTotal, {
    unique: 6,
    accepted: 3,
    rejected: 1,
  });

  for (const [platform, unique, exclusive, shared, accepted, rejected] of [
    ["claude", 4, 2, 2, 2, 1],
    ["codex", 3, 1, 2, 2, 0],
    ["agy", 0, 0, 0, 0, 0],
    ["codex (native)", 1, 1, 0, 1, 0],
  ] as const) {
    assert.partialDeepStrictEqual(yieldOf(report.yields, platform), {
      rounds: { state: "exact", value: 1 },
      unique,
      exclusive,
      shared,
      accepted,
      rejected,
    });
  }
});

test("review yield of an old session gives a finding that no reviewer raised to no row", () => {
  const f = sessionFixture({ memory: true });

  saveReviewedRound({
    session: f.session,
    review: "plan-old",
    round: 1,
    roster: [rosterSlot("claude[0]", "claude", { model: "model-a" })],
    outcomes: [done("claude[0]", "claude", "model-a")],
    findings: [
      finding("R1-F001", { severity: "MUST", sources: ["claude[0]"] }),
      finding("R1-F002", { severity: "MUST", sources: ["tool"] }),
    ],
  });

  const facts = sessionFacts(
    f.session,
    { records: [], lastSeq: 0 },
    "complete"
  );

  assert.deepEqual(rowLabels(facts), ["platform:claude/model-a/-"]);
  assert.partialDeepStrictEqual(reportOf(f.session, facts).yields, [
    {
      platform: "claude",
      model: "model-a",
      rounds: { state: "exact", value: 1 },
      raised: { MUST: 0, SHOULD: 0, CONSIDER: 0 },
      unique: 1,
      exclusive: 1,
      shared: 0,
      accepted: 0,
      rejected: 0,
    },
  ]);
});

test("a native responder without a model never borrows the roster model", () => {
  const f = sessionFixture({ memory: true });

  saveReviewedRound({
    session: f.session,
    review: "plan-null-model",
    round: 1,
    roster: [
      rosterSlot("codex[0]", "codex", {
        native: true,
        model: "model-roster",
      }),
    ],
    outcomes: [
      {
        slot: "codex[0]",
        state: "done",
        text: "ok",
        responder: {
          slot: "codex[0]",
          platform: "codex",
          model: null,
          native: true,
        },
      },
    ],
  });

  const facts = sessionFacts(
    f.session,
    { records: [], lastSeq: 0 },
    "complete"
  );

  assert.deepEqual(
    facts.invocations.map(({ slot, surface, model }) => [slot, surface, model]),
    [["codex[0]", "native", "unavailable"]]
  );
});

test("review yield credits the model of the answering attempt when a reserve serves a slot", () => {
  const f = sessionFixture({ memory: true });

  const review = "plan-reserve-alias";

  saveReviewedRound({
    session: f.session,
    review,
    round: 1,
    roster: [
      rosterSlot("claude[0]", "claude"),
      rosterSlot("codex[0]", "codex"),
      rosterSlot("copilot[0]", "copilot", {
        reserve: true,
        model: "model-r",
      }),
    ],
    outcomes: [
      done("claude[0]", "copilot", "model-r"),
      done("codex[0]", "copilot", "model-r"),
    ],
    findings: [
      finding("R1-F001", { severity: "MUST", sources: ["claude[0]"] }),
      finding("R1-F002", { severity: "MUST", sources: ["codex[0]"] }),
    ],
  });
  const subject = roundSubject(f.session, review, 1);
  captureRuns(f.session, [
    attempt(subject, {
      slot: "claude[0]",
      platform: "claude",
      model: "model-a",
      outcome: "auth",
      tokens: 100,
    }),
    attempt(subject, {
      slot: "copilot[0]",
      platform: "copilot",
      model: "model-r",
      targetSlot: "claude[0]",
      attempt: 2,
      tokens: 300,
    }),
    attempt(subject, {
      slot: "copilot[0]",
      platform: "copilot",
      model: "model-r",
      targetSlot: "claude[0]",
      attempt: 3,
      tokens: 300,
    }),
    attempt(subject, {
      slot: "copilot[0]",
      platform: "copilot",
      model: "model-r",
      targetSlot: "codex[0]",
      attempt: 1,
      tokens: 200,
    }),
  ]);

  const fold: Fold = {
    records: [
      ruling(1, review, "R1-F001", "accepted"),
      ruling(2, review, "R1-F002", "accepted"),
    ],
    lastSeq: 2,
  };

  const facts = sessionFacts(f.session, fold, "complete");

  // The failed first attempt keeps its own row and its spend; the answering model gets the issues.
  assert.deepEqual(
    defined(facts.reviewYield).rows.map((row) => [
      rowLabel(row),
      launchesOf(facts, row).map((i) => i.usage?.input),
    ]),
    [
      ["platform:claude/model-a/-", [100]],
      ["platform:copilot/model-r/-", [300, 300, 200]],
    ]
  );
  assert.deepEqual(
    issueView(facts).map((view) => [view[0], view[4]]),
    [
      ["g1/R1-F001", ["platform:copilot/model-r/-"]],
      ["g1/R1-F002", ["platform:copilot/model-r/-"]],
    ]
  );
});

test("review yield keeps a row per attempted model and counts its cost and runtime without issues", () => {
  const f = sessionFixture({ memory: true });

  const review = "plan-retry-capture";

  saveReviewedRound({
    session: f.session,
    review,
    round: 1,
    roster: [rosterSlot("claude[0]", "claude")],
    outcomes: [{ slot: "claude[0]", state: "failed", cls: "timeout" }],
  });
  const subject = roundSubject(f.session, review, 1);
  writeCapture(
    f.session,
    "run-1.json",
    captureBody("review-run-plan", {
      start: 1,
      end: 2,
      invocations: [
        attempt(subject, {
          slot: "claude[0]",
          platform: "claude",
          model: "model-a",
          attempt: 1,
          outcome: "auth",
          tokens: 100,
        }),
        attempt(subject, {
          slot: "claude[0]",
          platform: "claude",
          model: "model-b",
          attempt: 2,
          outcome: "timeout",
          tokens: 200,
        }),
      ],
    })
  );
  writeCapture(
    f.session,
    "run-2.json",
    captureBody("review-run-plan", {
      start: 3,
      end: 4,
      invocations: [
        attempt(subject, {
          slot: "claude[0]",
          platform: "claude",
          model: "model-a",
          attempt: 1,
          outcome: "timeout",
          tokens: 300,
        }),
      ],
    })
  );

  const facts = sessionFacts(
    f.session,
    { records: [], lastSeq: 0 },
    "complete"
  );

  assert.deepEqual(
    defined(facts.reviewYield).rows.map((row) => [
      rowLabel(row),
      launchesOf(facts, row).map((i) => i.usage?.input),
    ]),
    [
      ["platform:claude/model-a/-", [100, 300]],
      ["platform:claude/model-b/-", [200]],
    ]
  );
  assert.equal(facts.yieldIssues, undefined);
});

test("review yield reads earlier generations from slot texts and folds a repeat into the current issue", () => {
  const f = sessionFixture({ memory: true });

  const review = "plan-rerun";
  const repeated = "the work section never states how a retry stops";
  const earlierOnly = "the review scope omits the migration step";

  saveReviewedRound({
    session: f.session,
    review,
    round: 2,
    generation: 2,
    roster: [
      rosterSlot("claude[0]", "claude", { model: "model-a" }),
      rosterSlot("codex[0]", "codex", { model: "model-b" }),
    ],
    outcomes: [done("claude[0]", "claude", "model-a")],
    findings: [
      {
        ...finding("R2-F001", { severity: "MUST", sources: ["claude[0]"] }),
        locus: "§ Work",
        defect: repeated,
      },
    ],
  });

  // The earlier generation reuses R2-F001 for a different defect; only the current one is ruled.
  for (const [slot, platform, model, defect] of [
    ["claude[0]", "claude", "model-a", earlierOnly],
    ["codex[0]", "codex", "model-b", repeated],
  ] as const) {
    writeJson(
      slotPath(roundDirectory(f.session, review, 2), slot),
      done(slot, platform, model, failureReport(defect))
    );
  }

  captureRuns(f.session, [
    attempt(roundSubject(f.session, review, 2, 1), {
      slot: "claude[0]",
      platform: "claude",
      model: "model-a",
      tokens: 900,
    }),
    attempt(roundSubject(f.session, review, 2, 1), {
      slot: "codex[0]",
      platform: "codex",
      model: "model-b",
      tokens: 400,
    }),
    attempt(roundSubject(f.session, review, 2, 2), {
      slot: "claude[0]",
      platform: "claude",
      model: "model-a",
      attempt: 2,
      tokens: 100,
    }),
  ]);

  const fold: Fold = {
    records: [ruling(1, review, "R2-F001", "accepted")],
    lastSeq: 1,
  };

  const facts = sessionFacts(f.session, fold, "complete");

  assert.deepEqual(issueView(facts), [
    [
      "g2/R2-F001",
      "g2/R2-F001",
      "MUST",
      "accepted",
      ["platform:claude/model-a/-"],
    ],
    [
      "g1/R2-F001",
      "g1/R2-F001",
      "MUST",
      "unruled",
      ["platform:claude/model-a/-"],
    ],
    // The codex find of the same defect folds into the current issue and keeps codex credited.
    [
      "g1/R2-F002",
      "g2/R2-F001",
      "MUST",
      "accepted",
      ["platform:codex/model-b/-"],
    ],
  ]);
  assert.deepEqual(facts.yieldIssues, { distinct: 2, unresolved: 0 });
});

test("an issue carries the category, replaced mark and corrected severity of its canonical issue", () => {
  const f = sessionFixture({ memory: true });

  const review = "plan-rated";

  saveReviewedRound({
    session: f.session,
    review,
    round: 1,
    generation: 2,
    roster: [
      rosterSlot("claude[0]", "claude", { model: "model-a" }),
      rosterSlot("codex[0]", "codex", { model: "model-b" }),
    ],
    outcomes: [done("claude[0]", "claude", "model-a")],
    findings: [
      finding("R1-F001", { severity: "MUST", sources: ["claude[0]"] }),
      {
        ...finding("R1-F002", { severity: "SHOULD", sources: ["codex[0]"] }),
        category: "security",
      },
      {
        ...finding("R1-F003", { sources: ["codex[0]"] }),
        category: "style",
      },
    ],
  });
  writeJson(
    slotPath(roundDirectory(f.session, review, 1), "codex[0]"),
    done(
      "codex[0]",
      "codex",
      "model-b",
      failureReport("the review scope omits the migration step")
    )
  );

  const corrected = ruling(1, review, "R1-F001", "accepted");

  const fold: Fold = {
    records: [
      {
        ...corrected,
        data: { ...corrected.data, impact: "minor", trigger: "realistic" },
      },
      ruling(2, review, "R1-F001", "accepted"),
      ruling(3, review, "R1-F002", "duplicate", "Duplicate of R1-F001."),
    ],
    lastSeq: 3,
  };

  const { issues: facts } = defined(
    sessionFacts(f.session, fold, "complete").reviewYield
  );

  assert.deepEqual(
    facts.map((issue) => [
      shortKey(issue.key),
      issue.severity,
      issue.category,
      issue.replaced ?? false,
    ]),
    [
      ["g2/R1-F001", "CONSIDER", "correctness", false],
      // The duplicate takes the values of its original.
      ["g2/R1-F002", "CONSIDER", "correctness", false],
      // An unknown category drops the field, never the issue.
      ["g2/R1-F003", "SHOULD", undefined, false],
      ["g1/R1-F001", "MUST", "correctness", true],
    ]
  );
});

test("a fault of a review record counts apart from a fault of another record", () => {
  const f = sessionFixture({ memory: true });

  const review = "plan-faults";

  saveReviewedRound({
    session: f.session,
    review,
    round: 1,
    roster: [rosterSlot("claude[0]", "claude", { model: "model-a" })],
    outcomes: [done("claude[0]", "claude", "model-a")],
  });
  writeCapture(f.session, "broken.json", "{broken");

  const factsOf = () =>
    sessionFacts(f.session, { records: [], lastSeq: 0 }, "complete");

  const before = factsOf();

  assert.equal(before.collection.corrupt, 1);
  assert.equal(before.reviewRecordFaults, undefined);

  writeJson(slotPath(roundDirectory(f.session, review, 1), "claude[0]"), {
    state: "done",
  });

  const after = factsOf();

  assert.equal(after.reviewRecordFaults, 1);
  assert.equal(after.collection.corrupt, 2);
});

test("an earlier-generation repeat folds through the alternate tags of the current finding", () => {
  const f = sessionFixture({ memory: true });

  const review = "plan-rerun";
  const repeated = "the work section never states how a retry stops";

  saveReviewedRound({
    session: f.session,
    review,
    round: 2,
    generation: 2,
    roster: [rosterSlot("claude[0]", "claude", { model: "model-a" })],
    outcomes: [done("claude[0]", "claude", "model-a")],
    findings: [
      {
        ...finding("R2-F001", { severity: "MUST", sources: ["claude[0]"] }),
        locus: "§ Work",
        defect: repeated,
        category: "style",
        alternateTags: ["correctness"],
      },
    ],
  });
  writeJson(
    slotPath(roundDirectory(f.session, review, 2), "claude[0]"),
    done("claude[0]", "claude", "model-a", failureReport(repeated))
  );

  const facts = sessionFacts(
    f.session,
    { records: [], lastSeq: 0 },
    "complete"
  );

  assert.deepEqual(
    issueView(facts).map(([key, canonical]) => [key, canonical]),
    [
      ["g2/R2-F001", "g2/R2-F001"],
      ["g1/R2-F001", "g2/R2-F001"],
    ]
  );
});

test("review yield counts one issue for a defect two sources raised in an earlier generation", () => {
  const f = sessionFixture({ memory: true });

  const review = "plan-merged";
  const defect = "the work section never states how a retry stops";

  saveReviewedRound({
    session: f.session,
    review,
    round: 1,
    generation: 2,
    roster: [
      rosterSlot("claude[0]", "claude", { model: "model-a" }),
      rosterSlot("codex[0]", "codex", { model: "model-b" }),
    ],
    outcomes: [done("claude[0]", "claude", "model-a")],
  });

  for (const [slot, platform, model] of [
    ["claude[0]", "claude", "model-a"],
    ["codex[0]", "codex", "model-b"],
  ] as const) {
    writeJson(
      slotPath(roundDirectory(f.session, review, 1), slot),
      done(slot, platform, model, failureReport(defect))
    );
  }

  const fold: Fold = { records: [], lastSeq: 0 };
  const facts = sessionFacts(f.session, fold, "complete");

  assert.deepEqual(issueView(facts), [
    [
      "g1/R1-F001",
      "g1/R1-F001",
      "MUST",
      "unruled",
      ["platform:claude/model-a/-", "platform:codex/model-b/-"],
    ],
  ]);
  assert.deepEqual(facts.yieldIssues, { distinct: 1, unresolved: 0 });
});

test("a duplicate without a resolvable original counts as unresolved and keeps its own issue", () => {
  const f = sessionFixture({ memory: true });

  const review = "plan-dup";

  saveReviewedRound({
    session: f.session,
    review,
    round: 1,
    roster: [
      rosterSlot("claude[0]", "claude"),
      rosterSlot("codex[0]", "codex", { model: "model-b" }),
    ],
    outcomes: [
      done("claude[0]", "claude", "model-a"),
      done("codex[0]", "codex", "model-b"),
    ],
    findings: [
      finding("R1-F001", { severity: "MUST", sources: ["claude[0]"] }),
      finding("R1-F002", { severity: "SHOULD", sources: ["codex[0]"] }),
      finding("R1-F003", { severity: "SHOULD", sources: ["codex[0]"] }),
      finding("R1-F004", { severity: "SHOULD", sources: ["codex[0]"] }),
    ],
  });

  const fold: Fold = {
    records: [
      ruling(1, review, "R1-F001", "accepted"),
      ruling(2, review, "R1-F002", "duplicate", "Duplicate of R1-F001."),
      ruling(3, review, "R1-F003", "duplicate", "Same as an earlier finding."),
      ruling(4, review, "R1-F004", "duplicate", "Duplicate of R1-F099."),
    ],
    lastSeq: 4,
  };

  const facts = sessionFacts(f.session, fold, "complete");

  assert.deepEqual(
    issueView(facts).map(([key, canonical]) => [key, canonical]),
    [
      ["g1/R1-F001", "g1/R1-F001"],
      ["g1/R1-F002", "g1/R1-F001"],
      ["g1/R1-F003", "g1/R1-F003"],
      ["g1/R1-F004", "g1/R1-F004"],
    ]
  );
  assert.deepEqual(facts.yieldIssues, { distinct: 3, unresolved: 2 });
  assert.partialDeepStrictEqual(reportOf(f.session, facts).yieldTotal, {
    raised: { MUST: 0, SHOULD: 0, CONSIDER: 0 },
    unique: 3,
    accepted: 1,
    rejected: 0,
    unresolvedDuplicates: 2,
  });
});

test("two runs that each raise R1-F001 in code-integration round 1 count two issues", () => {
  const sessions = [
    sessionFixture({ memory: true }),
    sessionFixture({ memory: true }),
  ];

  const runs = sessions.map((f) => {
    saveReviewedRound({
      session: f.session,
      review: "code-integration",
      round: 1,
      roster: [rosterSlot("claude[0]", "claude")],
      outcomes: [done("claude[0]", "claude", "model-a")],
      findings: [
        finding("R1-F001", { severity: "MUST", sources: ["claude[0]"] }),
      ],
    });

    return sessionFacts(f.session, { records: [], lastSeq: 0 }, "complete");
  });

  const keys = runs.flatMap((run) =>
    defined(run.reviewYield).issues.map((issue) => issue.key)
  );

  assert.equal(
    new Set(keys).size,
    2,
    `review keys are run-unique: ${keys.join(", ")}`
  );
  assert.partialDeepStrictEqual(modelOf(runs).reviewHealth.yieldTotal, {
    raised: { MUST: 0, SHOULD: 0, CONSIDER: 0 },
    unique: 2,
  });
});

test("Claude total and per model reasoning survive the observer capture", async () => {
  const f = diagnosedSession();

  const stdout = JSON.stringify({
    type: "result",
    modelUsage: {
      alpha: { inputTokens: 10, outputTokens: 2, thinkingTokens: 3 },
      beta: { inputTokens: 5, outputTokens: 1, thinkingTokens: 4 },
    },
  });

  const { counters } = defined(claude.report(stdout).usage);
  const usage = { ...counters, provenance: "stdout" as const };
  f.deps.delegate = reportingDelegate(() =>
    Promise.resolve({
      outcome: {
        status: "ok",
        text: "answer",
        sessionId: null,
      },
      invocations: [
        {
          platform: "claude",
          model: "aggregate",
          effort: "high",
          mode: "cli",
          launched: true,
          outcome: "ok",
          usage,
        },
      ],
    })
  );

  const observer = defined(observe(f, "delegate run"));

  const dir = path.join(f.session, "work");
  await observer.deps.delegate("claude", slotRequest(dir, "claude[0]"), "cli");

  const facts = sessionFacts(
    f.session,
    { records: [], lastSeq: 0 },
    "complete"
  );

  assert.equal(facts.invocations[0]?.usage?.reasoning, 7);
  assert.deepEqual(facts.invocations[0]?.usage?.models, {
    alpha: { input: 10, output: 2, reasoning: 3 },
    beta: { input: 5, output: 1, reasoning: 4 },
  });
});

test("review yield prices an observed route, else the configured one, and keeps redacted mixed usage in the partial subtotal", () => {
  const f = sessionFixture({ memory: true });

  const review = "plan-observed-model";
  const configured = "configured/alpha";
  const observed = "actual/alpha";
  const subject = roundSubject(f.session, review, 1);
  saveReviewedRound({
    session: f.session,
    review,
    round: 1,
    roster: [rosterSlot("opencode[0]", "opencode", { model: configured })],
    outcomes: [
      {
        slot: "opencode[0]",
        state: "done",
        text: "ok",
        responder: { platform: "opencode", model: configured, native: false },
      },
    ],
    findings: [finding("R1-F001", { sources: ["opencode[0]"] })],
  });

  const raw = attempt(subject, {
    slot: "opencode[0]",
    platform: "opencode",
    model: configured,
    tokens: 1_000_000,
  });

  captureRuns(f.session, [
    { ...raw, reportedModels: [observed], usageSource: "session" },
    {
      ...raw,
      attempt: 2,
      usage: { input: 25, output: 0 },
      reportedModels: [observed, "bad model"],
      usageSource: "session",
    },
    {
      ...raw,
      attempt: 3,
      usage: { input: 1_000_000, output: 0 },
      usageSource: "stdout",
      coverage: ["transcript unavailable"],
    },
  ]);

  const fold: Fold = {
    records: [ruling(1, review, "R1-F001", "accepted")],
    lastSeq: 1,
  };

  const facts = sessionFacts(f.session, fold, "complete");
  assert.equal(facts.invocations[1]?.reportedModelAmbiguous, true);
  assert.deepEqual(facts.invocations[1]?.reportedModels, [observed]);

  const pricer = defined(
    resolvePricing(
      {
        asOf: "2026-11-16",
        source: ["https://example.test/pricing"],
        models: {
          alpha: { rates: { input: 0, output: 0 } },
          [configured]: { rates: { input: 9, output: 9 } },
        },
      },
      { [observed]: { rates: { input: 3, output: 3 } } }
    )
  );

  const model = modelOf([facts], pricer);
  // 3 for the observed route and 9 for the launch that reported none.
  const usd = { low: 12, high: 12 };

  const delegates = defined(model.roles.find((row) => row.role === "delegate"));

  assert.partialDeepStrictEqual(delegates, {
    cost: usd,
    tokens: { state: "exact", value: 2_000_025 },
    coverage: {
      unpricedUnits: 1,
      sources: { session: 2, "stdout fallback": 1 },
    },
  });

  const tokens = defined(
    model.tokensByPlatform.find((row) => row.platform === "opencode")
  );

  assert.match(tokens.coverage, /transcript unavailable/u);
  assert.ok(tokens.costNotes.includes("unpriced model"));
  assert.partialDeepStrictEqual(model.reviewHealth.yields, [
    { cost: usd, costPartial: true },
  ]);
  assert.partialDeepStrictEqual(model.reviewHealth.yieldTotal, {
    cost: usd,
    costPartial: true,
  });
});

/** A row without the reply counts, which hand-built facts default to none, and the launches it ran. */
type RowSeed = Omit<YieldRowFacts, "rounds" | "raised"> &
  Partial<Pick<YieldRowFacts, "rounds" | "raised">> & {
    attempts?: Partial<InvocationFacts>[];
  };

const handBuilt = (
  rows: RowSeed[],
  issues: [number[], "accepted" | "rejected" | undefined][]
): RunFacts => ({
  ...EMPTY_RUN,
  invocations: rows.flatMap(({ platform, model, effort, attempts = [] }) =>
    attempts.map((launch) => ({
      phase: "review",
      platform,
      model: model ?? "",
      ...(effort !== null && { effort }),
      surface: "cli" as const,
      launched: true,
      outcome: "ok",
      reviewRound: 1,
      ...launch,
    }))
  ),
  reviewYield: {
    rows: rows.map(({ attempts: _launches, ...row }) => ({
      rounds: 0,
      raised: { MUST: 0, SHOULD: 0, CONSIDER: 0 },
      ...row,
    })),
    issues: issues.map(([held, verdict], index) => {
      const key = `review-0123456789abcdef/1/g1/R1-F${String(index + 1).padStart(3, "0")}`;

      return {
        key,
        canonical: key,
        severity: "MUST",
        ...(verdict !== undefined && { ruling: verdict }),
        rows: held,
      };
    }),
  },
});

test("review yield gives cost and cost per accepted finding per model and effort", () => {
  const pricer = defined(
    resolvePricing(
      {
        asOf: "2026-11-16",
        source: ["https://example.test/pricing"],
        models: {
          alpha: { rates: { input: 2, output: 10 } },
        },
      },
      undefined
    )
  );

  const { reviewHealth } = modelOf(
    [
      handBuilt(
        [
          {
            kind: "platform",
            platform: "claude",
            model: "alpha",
            effort: "high",
            attempts: [{ usage: { input: 1_000_000, output: 0 } }, {}],
          },
          {
            kind: "platform",
            platform: "claude",
            model: "alpha",
            effort: "low",
            attempts: [{ usage: { input: 1_000_000, output: 0 } }],
          },
        ],
        [
          [[0], "accepted"],
          [[0], "accepted"],
          [[1], "rejected"],
        ]
      ),
    ],
    pricer
  );

  assert.partialDeepStrictEqual(
    yieldOf(reviewHealth.yields, "claude", "high"),
    {
      model: "alpha",
      accepted: 2,
      cost: { low: 2, high: 2 },
      costPartial: true,
      costPerAccepted: { low: 1, high: 1 },
    }
  );
  assert.partialDeepStrictEqual(yieldOf(reviewHealth.yields, "claude", "low"), {
    model: "alpha",
    accepted: 0,
    cost: { low: 2, high: 2 },
    costPartial: false,
    costPerAccepted: { state: "notApplicable" },
  });
});

const alphaHighRow = (attempts: RowSeed["attempts"] = []): RowSeed => ({
  kind: "platform",
  platform: "claude",
  model: "alpha",
  effort: "high",
  attempts,
});

test("review yield merges launch timing and usage across runs for one model and effort", () => {
  const pricer = defined(
    resolvePricing(
      {
        asOf: "2026-11-16",
        source: ["https://example.test/pricing"],
        models: { alpha: { rates: { input: 2, output: 10 } } },
      },
      undefined
    )
  );

  const { reviewHealth } = modelOf(
    [
      handBuilt(
        [alphaHighRow([{ usage: { input: 1_000_000, output: 0 } }])],
        [[[0], "accepted"]]
      ),
      handBuilt(
        [alphaHighRow([{ startMs: 1000, endMs: 4000 }])],
        [[[0], "accepted"]]
      ),
    ],
    pricer
  );

  assert.partialDeepStrictEqual(
    yieldOf(reviewHealth.yields, "claude", "high"),
    {
      runtimeMs: { state: "lowerBound", value: 3000 },
      costPartial: true,
    }
  );
});

test("review round counts a launch with an unrecorded step as measured turns and one unmeasured launch", () => {
  const f = sessionFixture({ memory: true });

  const review = "plan-unrecorded";

  saveReviewedRound({
    session: f.session,
    review,
    round: 1,
    roster: [rosterSlot("claude[0]", "claude")],
    outcomes: [done("claude[0]", "claude", "model-a")],
  });
  writeCapture(
    f.session,
    "run-1.json",
    captureBody("review-run-plan", {
      start: 1000,
      end: 2000,
      invocations: [
        {
          ...attempt(roundSubject(f.session, review, 1), {
            slot: "claude[0]",
            platform: "opencode",
            model: "model-a",
          }),
          usage: { input: 10, output: 1, turns: 5 },
          usageSource: "session",
          coverage: ["unrecorded steps"],
        },
      ],
    })
  );

  const facts = sessionFacts(
    f.session,
    { records: [], lastSeq: 0 },
    "complete"
  );

  const [round] = defined(facts.roundWorkload);
  assert.equal(round?.reviewerTurns, 5);
  assert.equal(round?.reviewerTurnsUnmeasured, 1);
});

const replyOfRatings = (
  ...items: [impact: string, defect: string, trigger?: string][]
) =>
  JSON.stringify({
    status: "FINDINGS",
    findings: items.map(([impact, defect, trigger = "realistic"]) => ({
      impact,
      trigger,
      locus: "§ Work",
      tag: "correctness",
      defect,
      proposedFix: "Revise the section to close the gap",
    })),
  });

test("review yield counts everything each reviewer raised, across rounds, reviews and generations", () => {
  const f = sessionFixture({ memory: true });

  const shared = "the work section never states how a retry stops";
  const own = "the review scope omits the migration step";

  const roster = [
    rosterSlot("claude[0]", "claude", { model: "model-a" }),
    rosterSlot("codex[0]", "codex", { model: "model-b" }),
    rosterSlot("agy[0]", "agy", { model: "model-c" }),
  ];

  const failed = { slot: "agy[0]", state: "failed", cls: "timeout" };

  const claudeReply = (body: string) =>
    done("claude[0]", "claude", "model-a", body);

  // Round 1 keeps an earlier generation; claude states one finding twice and one that the rubric omits.
  saveReviewedRound({
    session: f.session,
    review: "plan-raised",
    round: 1,
    generation: 2,
    roster,
    outcomes: [
      claudeReply(
        replyOfRatings(
          ["degrades", shared],
          ["degrades", shared],
          ["minor", own, "contrived"]
        )
      ),
      done("codex[0]", "codex", "model-b", replyOfRatings(["blocks", shared])),
      failed,
    ],
    findings: [
      {
        ...finding("R1-F001", { sources: ["claude[0]", "codex[0]"] }),
        defect: shared,
      },
    ],
  });
  saveSlot(
    roundDirectory(f.session, "plan-raised", 1),
    claudeReply(replyOfRatings(["minor", own]))
  );
  saveReviewedRound({
    session: f.session,
    review: "plan-raised",
    round: 2,
    roster,
    outcomes: [claudeReply(replyOfRatings(["degrades", shared])), failed],
    findings: [
      { ...finding("R2-F001"), defect: shared },
      { ...finding("R2-F002"), defect: own },
    ],
  });
  // Round 1 of a second review is a second round.
  saveReviewedRound({
    session: f.session,
    review: "design-raised",
    round: 1,
    roster,
    outcomes: [claudeReply("not a report")],
  });
  captureRuns(f.session, [
    attempt(roundSubject(f.session, "plan-raised", 2), {
      slot: "agy[0]",
      platform: "agy",
      model: "model-c",
      outcome: "timeout",
    }),
  ]);

  const fold: Fold = {
    records: [
      ruling(1, "plan-raised", "R2-F001", "rejected"),
      ruling(2, "plan-raised", "R2-F002", "duplicate", "Duplicate of R2-F001."),
    ],
    lastSeq: 2,
  };

  const report = reportOf(f.session, sessionFacts(f.session, fold, "complete"));

  // Rounds 3 is round 1 and 2 of one review and round 1 of another; the earlier generation adds a CONSIDER, not a round.
  for (const [platform, rounds, MUST, SHOULD, CONSIDER] of [
    ["claude", 3, 0, 3, 1],
    ["codex", 1, 1, 0, 0],
    ["agy", 0, 0, 0, 0],
  ] as const) {
    assert.partialDeepStrictEqual(yieldOf(report.yields, platform), {
      rounds: { state: "exact", value: rounds },
      raised: { MUST, SHOULD, CONSIDER },
    });
  }

  assert.deepEqual(report.yieldTotal?.raised, {
    MUST: 1,
    SHOULD: 3,
    CONSIDER: 1,
  });
});

test("the yield Total row sums Raised over every row", () => {
  const rows = Array.from({ length: 40 }, (_, index) => ({
    kind: "platform" as const,
    platform: "claude",
    model: `model-${index}`,
    effort: null,
    rounds: 1,
    raised: { MUST: 1, SHOULD: 1, CONSIDER: 0 },
  }));

  const runs = [
    handBuilt(
      rows,
      rows.map((_, index) => [[index], "accepted"])
    ),
  ];

  assert.deepEqual(modelOf(runs).reviewHealth.yieldTotal.raised, {
    MUST: 40,
    SHOULD: 40,
    CONSIDER: 0,
  });
});

for (const outcome of ["quota", "capacity"]) {
  test(`a reviewer whose platform reports another model name has one row with its rounds and cost, and a ${outcome} refusal has none`, () => {
    const f = sessionFixture({ memory: true });

    const review = "plan-renamed";
    const subject = roundSubject(f.session, review, 1);

    saveReviewedRound({
      session: f.session,
      review,
      round: 1,
      roster: [
        rosterSlot("opencode[0]", "opencode", { model: "configured" }),
        rosterSlot("opencode[1]", "opencode", { model: "refused" }),
      ],
      outcomes: [done("opencode[0]", "opencode", "reported")],
      findings: [finding("R1-F001", { sources: ["opencode[0]"] })],
    });

    const launch = (slot: string, model: string) =>
      attempt(subject, { slot, platform: "opencode", model, tokens: 10 });

    const { usage: _usage, ...refused } = launch("opencode[1]", "refused");

    captureRuns(f.session, [
      { ...launch("opencode[0]", "configured"), slotState: "done" },
      { ...refused, outcome },
    ]);

    const facts = sessionFacts(
      f.session,
      { records: [], lastSeq: 0 },
      "complete"
    );

    const { rows, issues } = defined(facts.reviewYield);

    assert.deepEqual(rows.map(rowLabel), ["platform:opencode/configured/-"]);
    assert.equal(rows[0]?.rounds, 1);
    assert.deepEqual(issues[0]?.rows, [0]);
  });
}

/** The turns of the review round of one measured launch and one more launch, which `second` builds for the round's subject. */
const roundTurnsWith = (second: (subject: string) => object) => {
  const f = sessionFixture({ memory: true });

  const review = "plan-quota-turns";
  const subject = roundSubject(f.session, review, 1);

  saveReviewedRound({
    session: f.session,
    review,
    round: 1,
    roster: [
      rosterSlot("opencode[0]", "opencode"),
      rosterSlot("opencode[1]", "opencode"),
    ],
    outcomes: [done("opencode[0]", "opencode", "model-a")],
  });

  captureRuns(f.session, [
    {
      ...attempt(subject, {
        slot: "opencode[0]",
        platform: "opencode",
        model: "model-a",
      }),
      slotState: "done",
      usage: { input: 10, output: 1, turns: 5 },
      usageSource: "session",
    },
    second(subject),
  ]);

  const facts = sessionFacts(
    f.session,
    { records: [], lastSeq: 0 },
    "complete"
  );

  return defined(facts.roundWorkload)[0];
};

const secondLaunch = (
  subject: string,
  extra: { outcome: string; responses?: object[] }
) => ({
  ...attempt(subject, {
    slot: "opencode[1]",
    platform: "opencode",
    model: "model-b",
  }),
  ...extra,
});

for (const outcome of ["quota", "capacity"]) {
  test(`a ${outcome} refusal leaves the reviewer turns of a round exact, while a timeout or a refusal with a partial response does not`, () => {
    const exact = roundTurnsWith((subject) =>
      secondLaunch(subject, { outcome })
    );

    assert.equal(exact?.reviewerTurns, 5);
    assert.equal(exact?.reviewerTurnsUnmeasured, undefined);

    const timedOut = roundTurnsWith((subject) =>
      secondLaunch(subject, { outcome: "timeout" })
    );

    assert.equal(timedOut?.reviewerTurnsUnmeasured, 1);

    const partial = roundTurnsWith((subject) =>
      secondLaunch(subject, {
        outcome,
        responses: [
          {
            stage: "code review",
            role: "delegate",
            basis: "claude-assistant-message",
            coverage: "partial",
            observed: 3,
          },
        ],
      })
    );

    assert.equal(partial?.reviewerTurnsUnmeasured, 1);
  });
}
