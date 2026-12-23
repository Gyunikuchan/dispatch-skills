import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { resolvePricing } from "../../../skills/dispatch/scripts/lib/pricing.ts";
import { claude } from "../../../skills/dispatch/scripts/platforms/claude.ts";
import { observeTool } from "../../../skills/dispatch/scripts/toolkit/diagnostics-capture.ts";
import {
  sessionFacts,
  writeDiagnosticsPair,
} from "../../../skills/dispatch/scripts/toolkit/diagnostics.ts";
import {
  yieldRowKey,
  yieldRowOf,
} from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-facts.ts";
import type {
  InvocationFacts,
  RunFacts,
  YieldRowFacts,
} from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-facts.ts";
import { renderDiagnostics } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-render.ts";
import { normalizeUsage } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-usage.ts";
import type { Fold } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { defined, narrow, text, withFields } from "../../helpers/guards.ts";
import { slotRequest } from "../../helpers/slot-request.ts";
import {
  captureRuns,
  sessionFixture,
  writeCapture,
  writeJson,
  captureBody,
} from "./helpers/session.ts";

const rosterSlot = (
  slot: string,
  platform: string,
  options: { native?: boolean; reserve?: boolean; model?: string } = {}
) => ({
  slot,
  platform,
  index: 0,
  native: options.native ?? false,
  reserve: options.reserve ?? false,
  model: options.model ?? "model-a",
});

const finding = (
  id: string,
  marker: {
    recurrence?: { of: string };
    unresolved?: { of: string };
    severity?: string;
    sources?: string[];
  } = {}
) => ({
  id,
  severity: marker.severity ?? "SHOULD",
  category: "correctness",
  locus: "scripts/dispatch.ts:L1",
  defect: `Finding ${id} describes a repeat`,
  proposedFix: `Resolve ${id}`,
  sources: marker.sources ?? ["claude[0]"],
  scope: "in",
  ...(marker.recurrence && { recurrence: marker.recurrence }),
  ...(marker.unresolved && { unresolved: marker.unresolved }),
});

const slotFile = (
  reviewDir: string,
  round: number,
  slot: string,
  generation = 1
) =>
  path.join(
    reviewDir,
    `round-${round}`,
    `gen-${generation}`,
    "slots",
    `${slot}.json`
  );

const roundSubject = (
  session: string,
  review: string,
  round: number,
  generation = 1
) =>
  crypto
    .createHash("sha256")
    .update(
      path.join(
        session,
        ".state",
        "reviews",
        review,
        `round-${round}`,
        `gen-${generation}`
      )
    )
    .digest("hex")
    .slice(0, 16);

const attempt = (
  subject: string,
  input: {
    slot: string;
    platform: string;
    model: string;
    attempt?: number;
    targetSlot?: string;
    outcome?: string;
    launched?: boolean;
    tokens?: number;
  }
) => ({
  subject,
  attempt: input.attempt ?? 1,
  platform: input.platform,
  model: input.model,
  mode: "cli",
  surface: "cli",
  launched: input.launched ?? true,
  outcome: input.outcome ?? "ok",
  slot: input.slot,
  ...((input.targetSlot ?? "").length > 0 && { targetSlot: input.targetSlot }),
  ...(!(input.tokens === undefined) && {
    usage: { input: input.tokens, output: 0 },
  }),
});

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

const saveRound = (input: {
  session: string;
  review: string;
  round: number;
  roster: ReturnType<typeof rosterSlot>[];
  outcomes: unknown[];
  findings?: unknown[];
  generation?: number;
}) => {
  const generation = input.generation ?? 1;
  const reviewDir = path.join(input.session, ".state", "reviews", input.review);
  const roundDir = path.join(reviewDir, `round-${input.round}`);
  writeJson(path.join(roundDir, "round.json"), {
    round: input.round,
    generation,
    mode: "full",
    cap: 4,
    level: "high",
    roster: input.roster,
    scope: "Full review",
    startSeq: 0,
    spec: { path: "spec.md", hash: `sha256:${"a".repeat(64)}` },
    target: { base: "a".repeat(40), head: "b".repeat(40) },
  });

  for (const outcome of input.outcomes) {
    const { slot } = narrow(outcome, withFields({ slot: text }));
    writeJson(slotFile(reviewDir, input.round, slot, generation), outcome);
  }

  if (input.findings) {
    writeJson(path.join(roundDir, "findings.json"), {
      review: input.review,
      round: input.round,
      cap: 4,
      level: "high",
      findings: input.findings,
      clusters: [],
      failed: input.outcomes.filter(
        (outcome) =>
          narrow(outcome, withFields({ state: text })).state === "failed"
      ),
    });
  }
};

/** Each issue as `[key, canonical, severity, ruling, rows]`; keys drop the review hash and round so one review reads at a glance. */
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

/** The launches that the report counts under a row. */
const launchesOf = (facts: RunFacts, row: YieldRowFacts) =>
  facts.invocations.filter((i) => {
    const own = yieldRowOf(i);

    return own !== undefined && yieldRowKey(own) === yieldRowKey(row);
  });

const rowLabels = (facts: RunFacts) =>
  defined(facts.reviewYield).rows.map(rowLabel).toSorted();

const reportOf = (session: string, facts: RunFacts) =>
  fs.readFileSync(writeDiagnosticsPair(session, [facts]).path, "utf-8");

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

  try {
    const review = "plan-yield";

    saveRound({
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
        finding("R1-F007", { severity: "MUST", sources: ["tool"] }),
        finding("R1-F008", { severity: "MUST", sources: ["claude[0]"] }),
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

    // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
    const fold = {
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
        ruling(7, review, "R1-F007", "accepted"),
      ],
      lastSeq: 7,
    } as Fold;

    const facts = sessionFacts(f.session, fold, "complete");

    assert.deepEqual(rowLabels(facts), [
      "native:codex/model-a/-",
      "platform:agy/model-c/-",
      "platform:claude/model-a/-",
      "platform:codex/model-b/-",
      "tool:tool/-/-",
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
      ["g1/R1-F007", "g1/R1-F007", "MUST", "accepted", ["tool:tool/-/-"]],
      [
        "g1/R1-F008",
        "g1/R1-F008",
        "MUST",
        "unruled",
        ["platform:claude/model-a/-"],
      ],
    ]);
    assert.deepEqual(facts.yieldIssues, { distinct: 7, unresolved: 0 });

    const report = reportOf(f.session, facts);

    assert.match(report, /### Responder yield/u);
    assert.match(
      report,
      /^\| Platform \| Model \| Effort \| Rounds \| Raised \(M\/S\/C\) \| Unique \| Exclusive \| Shared \| Accepted \| Rejected \| Runtime \| Cost \| Cost \/ accepted \| Notes \|$/mu
    );
    // Total Unique equals the collector's distinct issue count, not the sum of the rows.
    assert.match(
      report,
      /^\| Total \| — \| — \| — \| 0 \(0\/0\/0\) \| 7 \| — \| — \| 4 \| 1 \|/mu
    );
    assert.match(
      report,
      /^\| claude \| model-a \| — \| 1 \| 0 \(0\/0\/0\) \| 4 \| 2 \| 2 \| 2 \| 1 \|/mu
    );
    assert.match(
      report,
      /^\| codex \| model-b \| — \| 1 \| 0 \(0\/0\/0\) \| 3 \| 1 \| 2 \| 2 \| 0 \|/mu
    );
    assert.match(
      report,
      /^\| agy \| model-c \| — \| 1 \| 0 \(0\/0\/0\) \| 0 \| 0 \| 0 \| 0 \| 0 \|/mu
    );
    assert.match(
      report,
      /^\| codex \(native\) \| model-a \| — \| 1 \| 0 \(0\/0\/0\) \| 1 \| 1 \| 0 \| 1 \| 0 \|/mu
    );
    assert.match(
      report,
      /^\| tool \| n\/a \| n\/a \| n\/a \| n\/a \| 1 \| 1 \| 0 \| 1 \| 0 \|/mu
    );
  } finally {
    f.cleanup();
  }
});

test("unconfigured native responder renders unavailable instead of the roster model", () => {
  const f = sessionFixture({ memory: true });

  try {
    saveRound({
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
    // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
    const fold = { records: [], lastSeq: 0 } as Fold;
    const facts = sessionFacts(f.session, fold, "complete");
    const row = facts.invocations.find((i) => i.slot === "codex[0]");
    assert.ok(row, "the native invocation is reported");
    assert.equal(row?.surface, "native");
    assert.equal(row?.platform, "codex");
    assert.equal(
      row?.model,
      "unavailable",
      `a null responder model never borrows the roster model: ${JSON.stringify(row)}`
    );
  } finally {
    f.cleanup();
  }
});

test("review yield credits the model of the answering attempt when a reserve serves a slot", () => {
  const f = sessionFixture({ memory: true });

  try {
    const review = "plan-reserve-alias";

    saveRound({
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

    // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
    const fold = {
      records: [
        ruling(1, review, "R1-F001", "accepted"),
        ruling(2, review, "R1-F002", "accepted"),
      ],
      lastSeq: 2,
    } as Fold;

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
    assert.match(
      reportOf(f.session, facts),
      /^\| copilot \| model-r \| — \| 1 \| 0 \(0\/0\/0\) \| 2 \| 2 \| 0 \| 2 \| 0 \|/mu
    );
  } finally {
    f.cleanup();
  }
});

test("review yield keeps a row per attempted model and counts its cost and runtime without issues", () => {
  const f = sessionFixture({ memory: true });

  try {
    const review = "plan-retry-capture";

    saveRound({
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
    assert.match(
      reportOf(f.session, facts),
      /^\| claude \| model-a \| — \| 0 \| 0 \(0\/0\/0\) \| 0 \| 0 \| 0 \| 0 \| 0 \|/mu
    );
  } finally {
    f.cleanup();
  }
});

test("review yield reads earlier generations from slot texts and folds a repeat into the current issue", () => {
  const f = sessionFixture({ memory: true });

  try {
    const review = "plan-rerun";
    const reviewDir = path.join(f.session, ".state", "reviews", review);
    const repeated = "the work section never states how a retry stops";
    const earlierOnly = "the review scope omits the migration step";

    saveRound({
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
        slotFile(reviewDir, 2, slot, 1),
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

    // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
    const fold = {
      records: [ruling(1, review, "R2-F001", "accepted")],
      lastSeq: 1,
    } as Fold;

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
  } finally {
    f.cleanup();
  }
});

test("review yield folds an earlier-generation repeat into the current issue through the current finding's alternate tags", () => {
  const f = sessionFixture({ memory: true });

  try {
    const review = "plan-rerun";
    const reviewDir = path.join(f.session, ".state", "reviews", review);
    const repeated = "the work section never states how a retry stops";
    const earlierOnly = "the review scope omits the migration step";

    saveRound({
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
          category: "style",
          alternateTags: ["correctness"],
        },
      ],
    });

    // The earlier generation reuses R2-F001 for a different defect; only the current one is ruled.
    for (const [slot, platform, model, defect] of [
      ["claude[0]", "claude", "model-a", earlierOnly],
      ["codex[0]", "codex", "model-b", repeated],
    ] as const) {
      writeJson(
        slotFile(reviewDir, 2, slot, 1),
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

    // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
    const fold = {
      records: [ruling(1, review, "R2-F001", "accepted")],
      lastSeq: 1,
    } as Fold;

    const facts = sessionFacts(f.session, fold, "complete");

    assert.deepEqual(
      issueView(facts).map(([key, canonical]) => [key, canonical]),
      [
        ["g2/R2-F001", "g2/R2-F001"],
        ["g1/R2-F001", "g1/R2-F001"],
        ["g1/R2-F002", "g2/R2-F001"],
      ]
    );
    assert.deepEqual(facts.yieldIssues, { distinct: 2, unresolved: 0 });
  } finally {
    f.cleanup();
  }
});

test("review yield counts one issue for a defect two sources raised in an earlier generation", () => {
  const f = sessionFixture({ memory: true });

  try {
    const review = "plan-merged";
    const reviewDir = path.join(f.session, ".state", "reviews", review);
    const defect = "the work section never states how a retry stops";

    saveRound({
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
        slotFile(reviewDir, 1, slot, 1),
        done(slot, platform, model, failureReport(defect))
      );
    }

    // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
    const fold = { records: [], lastSeq: 0 } as Fold;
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
  } finally {
    f.cleanup();
  }
});

test("a duplicate without a resolvable original counts as unresolved and keeps its own issue", () => {
  const f = sessionFixture({ memory: true });

  try {
    const review = "plan-dup";

    saveRound({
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

    // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
    const fold = {
      records: [
        ruling(1, review, "R1-F001", "accepted"),
        ruling(2, review, "R1-F002", "duplicate", "Duplicate of R1-F001."),
        ruling(
          3,
          review,
          "R1-F003",
          "duplicate",
          "Same as an earlier finding."
        ),
        ruling(4, review, "R1-F004", "duplicate", "Duplicate of R1-F099."),
      ],
      lastSeq: 4,
    } as Fold;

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
    assert.match(
      reportOf(f.session, facts),
      /^\| Total \| — \| — \| — \| 0 \(0\/0\/0\) \| 3 \| — \| — \| 1 \| 0 \| — \| — \| — \| 2 unresolved duplicates \|$/mu
    );
  } finally {
    f.cleanup();
  }
});

test("two runs that each raise R1-F001 in code-integration round 1 count two issues", () => {
  const sessions = [
    sessionFixture({ memory: true }),
    sessionFixture({ memory: true }),
  ];

  try {
    const runs = sessions.map((f) => {
      saveRound({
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
    assert.match(
      renderDiagnostics(runs).text,
      /^\| Total \| — \| — \| — \| 0 \(0\/0\/0\) \| 2 \|/mu
    );
  } finally {
    for (const f of sessions) {
      f.cleanup();
    }
  }
});

test("token table groups by effort and persists reasoning tokens", () => {
  const f = sessionFixture({ memory: true });

  try {
    assert.equal(
      normalizeUsage({ input: 100, output: 10, reasoning: 7 })?.reasoning,
      7
    );
    captureRuns(f.session, [
      {
        phase: "plan-review",
        attempt: 1,
        platform: "codex",
        model: "gpt",
        effort: "low",
        mode: "cli",
        surface: "cli",
        launched: true,
        outcome: "ok",
        usage: { input: 100, output: 10 },
      },
      {
        phase: "plan-review",
        attempt: 2,
        platform: "codex",
        model: "gpt",
        effort: "high",
        mode: "cli",
        surface: "cli",
        launched: true,
        outcome: "ok",
        usage: { input: 200, output: 20 },
      },
      {
        phase: "plan-review",
        attempt: 3,
        platform: "copilot",
        model: "auto",
        effort: "high",
        mode: "cli",
        surface: "cli",
        launched: true,
        outcome: "ok",
        coverage: ["no usage"],
      },
      {
        phase: "plan-review",
        attempt: 4,
        platform: "claude",
        model: "m",
        effort: "high",
        mode: "cli",
        surface: "cli",
        launched: true,
        outcome: "ok",
        usage: {
          input: 100,
          output: 10,
          cacheRead: 20,
          cacheWrite: 3,
          reasoning: 7,
          provenance: "stdout",
        },
      },
    ]);

    const facts = sessionFacts(
      f.session,
      { records: [], lastSeq: 0 },
      "complete"
    );

    assert.deepEqual(
      facts.invocations.find((i) => i.platform === "copilot")?.coverage,
      ["no usage"]
    );
    assert.deepEqual(
      facts.invocations.find((i) => i.platform === "claude")?.usage,
      {
        input: 100,
        output: 10,
        cacheRead: 20,
        cacheWrite: 3,
        reasoning: 7,
      }
    );

    const table = fs.readFileSync(
      writeDiagnosticsPair(f.session, [facts]).path,
      "utf-8"
    );

    assert.match(table, /### Tokens by stage/u);
    assert.match(
      table,
      // NOTE: parity: diagnostics-render.ts emits this column order that diagnostics-format.md defines.
      /^\| Stage \| Platform \| Role \| Model \| Effort \| Uncached input \| Cache read \| Cache write \| Output \| Reasoning \| Coverage \| Cost notes \| Cost \|$/mu
    );
    assert.match(
      table,
      /^\| delegate \| codex \| delegate \| gpt \(configured\) \| low \| 100 \| — \| — \| 10 \| — \| 1\/1 measured \| — \| — \|$/mu
    );
    assert.match(
      table,
      /^\| delegate \| codex \| delegate \| gpt \(configured\) \| high \| 200 \| — \| — \| 20 \| — \| 1\/1 measured \| — \| — \|$/mu
    );
    assert.match(
      table,
      /^\| delegate \| copilot \| delegate \| auto \(configured\) \| high \| — \| — \| — \| — \| — \| 0\/1 measured \(no usage\) \| — \| — \|$/mu
    );
    assert.match(
      table,
      /^\| delegate \| claude \| delegate \| m \(configured\) \| high \| 100 \| 20 \| 3 \| 10 \| 7 \| 1\/1 measured \| — \| — \|$/mu
    );
    assert.doesNotMatch(
      table,
      /^\| delegate \| codex \| delegate \| all models \|/mu
    );
  } finally {
    f.cleanup();
  }
});

test("Claude per model reasoning survives the observer capture", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const skill = path.join(f.root, "skill");
    fs.mkdirSync(skill);
    writeJson(path.join(skill, "config.jsonc"), { diagnostics: true });
    f.deps.skillRoot = skill;

    const stdout = JSON.stringify({
      type: "result",
      modelUsage: {
        alpha: { inputTokens: 10, outputTokens: 2, thinkingTokens: 3 },
        beta: { inputTokens: 5, outputTokens: 1, thinkingTokens: 4 },
      },
    });

    const { counters } = defined(claude.report(stdout).usage);
    const usage = { ...counters, provenance: "stdout" as const };
    // eslint-disable-next-line typescript/promise-function-async -- mock returns a Promise; async would require a no-op await
    f.deps.delegate = () =>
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
      });

    const observer = defined(
      observeTool(f.session, "delegate", "run", undefined, f.deps)
    );

    const dir = path.join(f.session, "work");
    await observer.deps.delegate(
      "claude",
      slotRequest(dir, "claude[0]"),
      "cli"
    );

    const facts = sessionFacts(
      f.session,
      { records: [], lastSeq: 0 },
      "complete"
    );

    assert.deepEqual(facts.invocations[0]?.usage?.models, {
      alpha: { input: 10, output: 2, reasoning: 3 },
      beta: { input: 5, output: 1, reasoning: 4 },
    });

    const table = fs.readFileSync(
      writeDiagnosticsPair(f.session, [facts]).path,
      "utf-8"
    );

    assert.match(
      table,
      /^\| — \| claude \| delegate \| alpha \| high \| 10 \| — \| — \| 2 \| 3 \| 1\/1 measured · stdout \| — \| — \|$/mu
    );
    assert.match(
      table,
      /^\| — \| claude \| delegate \| beta \| high \| 5 \| — \| — \| 1 \| 4 \| 1\/1 measured · stdout \| — \| — \|$/mu
    );
    assert.doesNotMatch(table, /^\| — \| claude \| delegate \| aggregate \|/mu);
  } finally {
    f.cleanup();
  }
});

test("review yield prices an observed route and keeps redacted mixed usage in the partial subtotal", () => {
  const f = sessionFixture({ memory: true });

  try {
    const review = "plan-observed-model";
    const configured = "configured/alpha";
    const observed = "actual/alpha";
    const subject = roundSubject(f.session, review, 1);
    saveRound({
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

    // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
    const fold = {
      records: [ruling(1, review, "R1-F001", "accepted")],
      lastSeq: 1,
    } as Fold;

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

    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    const { text } = renderDiagnostics([facts], pricer);
    assert.match(
      text,
      /^\| Platform delegates \| ██████████ 100% \| ~\$3\.00 \| 2,000,025 \| — \| n\/a \| — \| — \| 2 session, 1 stdout fallback, transcript unavailable, 1 observed unit unpriced \|$/mu
    );
    const yieldRows = defined(text.split("### Responder yield")[1]);
    assert.match(
      yieldRows,
      /\| ~\$3\.00 partial \| ~\$3\.00 partial \| unpriced model, override qualified rate .*session, stdout fallback, reported: actual\/alpha \|/u
    );
  } finally {
    f.cleanup();
  }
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
  phases: [],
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
  reviews: [],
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

test("count value: a tool row prints n/a for Model, Effort, Runtime, Cost and Cost / accepted", () => {
  const { text: rendered } = renderDiagnostics([
    handBuilt(
      [
        {
          kind: "tool",
          platform: "tool",
          model: null,
          effort: null,
        },
      ],
      [[[0], "accepted"]]
    ),
  ]);

  assert.match(
    rendered,
    /^\| tool \| n\/a \| n\/a \| n\/a \| n\/a \| 1 \| 1 \| 0 \| 1 \| 0 \| n\/a \| n\/a \| n\/a \| none \|$/mu
  );
});

test("review yield renders Cost, Cost / accepted, Notes and 0 accepted cells per model and effort", () => {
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

  const { text: rendered } = renderDiagnostics(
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

  assert.match(
    rendered,
    /^\| claude \| alpha \| high \| 0 \| 0 \(0\/0\/0\) \| 2 \| 2 \| 0 \| 2 \| 0 \| [^|]+ \| ~\$2\.00 partial \| ~\$1\.00 partial \| no usage \|$/mu
  );
  assert.match(
    rendered,
    /^\| claude \| alpha \| low \| 0 \| 0 \(0\/0\/0\) \| 1 \| 1 \| 0 \| 0 \| 1 \| [^|]+ \| ~\$2\.00 \| 0 accepted \| none \|$/mu
  );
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

  const { text: rendered } = renderDiagnostics(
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

  const line = defined(
    rendered.split("\n").find((l) => l.startsWith("| claude | alpha | high"))
  );

  assert.match(line, /≥3s/u, line);
  assert.match(line, /partial/u, line);
});

test("review round counts a launch with an unrecorded step as measured turns and one unmeasured launch", () => {
  const f = sessionFixture({ memory: true });

  try {
    const review = "plan-unrecorded";

    saveRound({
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
  } finally {
    f.cleanup();
  }
});

/** A reply with one finding per `[impact, defect, trigger?]`. */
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

  try {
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
    saveRound({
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
        done(
          "codex[0]",
          "codex",
          "model-b",
          replyOfRatings(["blocks", shared])
        ),
        failed,
      ],
      findings: [
        {
          ...finding("R1-F001", { sources: ["claude[0]", "codex[0]"] }),
          defect: shared,
        },
      ],
    });
    writeJson(
      slotFile(
        path.join(f.session, ".state", "reviews", "plan-raised"),
        1,
        "claude[0]",
        1
      ),
      claudeReply(replyOfRatings(["minor", own]))
    );
    saveRound({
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
    saveRound({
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

    // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
    const fold = {
      records: [
        ruling(1, "plan-raised", "R2-F001", "rejected"),
        ruling(
          2,
          "plan-raised",
          "R2-F002",
          "duplicate",
          "Duplicate of R2-F001."
        ),
      ],
      lastSeq: 2,
    } as Fold;

    const report = reportOf(
      f.session,
      sessionFacts(f.session, fold, "complete")
    );

    // Rounds 3 is round 1 and 2 of one review and round 1 of another; the earlier generation adds a CONSIDER, not a round.
    assert.match(
      report,
      /^\| claude \| model-a \| — \| 3 \| 4 \(0\/3\/1\) \|/mu
    );
    assert.match(
      report,
      /^\| codex \| model-b \| — \| 1 \| 1 \(1\/0\/0\) \|/mu
    );
    assert.match(report, /^\| agy \| model-c \| — \| 0 \| 0 \(0\/0\/0\) \|/mu);
    assert.match(report, /^\| Total \| — \| — \| — \| 5 \(1\/3\/1\) \|/mu);
  } finally {
    f.cleanup();
  }
});

test("the yield Total row sums Raised over folded rows and the report defines the yield terms", () => {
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

  const full = renderDiagnostics(runs).text;

  const compact = renderDiagnostics(
    runs,
    undefined,
    Buffer.byteLength(full) - 1000
  ).text;

  assert.match(compact, /yield rows omitted\./u);

  for (const rendered of [full, compact]) {
    assert.match(rendered, /^\| Total \| — \| — \| — \| 80 \(40\/40\/0\) \|/mu);
  }

  const definitions = defined(
    defined(full.split("### Responder yield")[1]).split("| Platform |")[0]
  );

  for (const term of [
    "Raised:",
    "Unique:",
    "Exclusive:",
    "Shared:",
    "Accepted and Rejected:",
    "Unique = Exclusive + Shared",
  ]) {
    assert.ok(definitions.includes(term), term);
  }
});
