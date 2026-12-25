import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import type { JsonObject } from "../../../skills/dispatch/scripts/lib/json.ts";
import { writeDiagnosticsPair } from "../../../skills/dispatch/scripts/toolkit/diagnostics.ts";
import { sanitizeFacts } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-facts.ts";
import { uncached } from "../../../skills/dispatch/scripts/toolkit/domain/usage-math.ts";
import type { Fold } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { readReviews } from "../../../skills/dispatch/scripts/toolkit/review-state.ts";
import { observe } from "../../helpers/call-context.ts";
import { writeJson } from "../../helpers/files.ts";
import { defined, narrow, text } from "../../helpers/guards.ts";
import { saveRound } from "../../helpers/review-round.ts";
import { EMPTY_RUN } from "../../helpers/run-facts.ts";
import { sessionFacts } from "../../helpers/session-facts.ts";
import { sessionFixture } from "../../helpers/session-world.ts";
import { minimalConfig } from "../../helpers/skill-copy.ts";
import { saveReviewedRound, rosterSlot } from "./helpers/diagnosed-round.ts";
import {
  captureBodies,
  finding,
  workloadCapture,
  stageRecord,
  cycleRecord,
} from "./helpers/diagnosed-session.ts";
import { ledgerRow } from "./helpers/ledger-row.ts";
import {
  clearCaptures,
  listCaptures,
  writeCapture,
  captureBody,
} from "./helpers/session.ts";

test("diagnostics distinguish healthy observed captures from absent and damaged collection", () => {
  const f = sessionFixture({ memory: true });

  try {
    const fold = { records: [], lastSeq: 0 };

    const render = () =>
      fs.readFileSync(
        writeDiagnosticsPair(f.session, [
          sessionFacts(f.session, fold, "complete"),
        ]).path,
        "utf-8"
      );

    assert.match(render(), /Collection health: unknown/u);
    const skill = path.join(f.root, "skill");
    fs.mkdirSync(skill);
    writeJson(
      path.join(skill, "config.jsonc"),
      minimalConfig({ diagnostics: true })
    );
    f.deps.skillRoot = skill;

    const observer = defined(observe(f, "delegate run"));

    assert.match(render(), /Collection health: partial/u);
    observer.finish({ ok: true, exit: 0, summary: "done", value: null });
    assert.match(
      render(),
      /Collection health: complete for observed captures/u
    );
    assert.equal(
      sessionFacts(f.session, fold, "complete").collection?.completed,
      1
    );
    writeCapture(f.session, "bad.json", { notACapture: true });
    assert.match(render(), /Collection health: partial/u);
  } finally {
    f.cleanup();
  }
});

const writeTimedCapture = (
  session: string,
  name: string,
  times: { start: number; end?: number }
) => {
  writeCapture(session, `${name}.json`, captureBody("lint-run", times));
};

const captureSpanOf = (session: string) =>
  sessionFacts(session, { records: [], lastSeq: 0 }, "complete").captureSpan;

test("capture span runs from the earliest valid start to the latest recorded end", () => {
  const f = sessionFixture({ memory: true });

  try {
    writeTimedCapture(f.session, "first", {
      start: 1000,
      end: 5000,
    });
    writeTimedCapture(f.session, "second", {
      start: 2000,
      end: 9000,
    });
    writeCapture(f.session, "unstarted.json", {
      tool: "lint",
      action: "run",
      invocations: [],
      result: { end: 99_000 },
    });

    assert.deepEqual(captureSpanOf(f.session), { start: 1000, end: 9000 });
  } finally {
    f.cleanup();
  }
});

test("capture span is a lower bound when the capture with the latest start has no end", () => {
  const f = sessionFixture({ memory: true });

  try {
    writeTimedCapture(f.session, "finished", {
      start: 1000,
      end: 5000,
    });
    writeTimedCapture(f.session, "running", { start: 3000 });

    assert.deepEqual(captureSpanOf(f.session), {
      start: 1000,
      end: 5000,
      lowerBound: true,
    });
  } finally {
    f.cleanup();
  }
});

test("capture span is omitted without any capture that has a recorded end", () => {
  const f = sessionFixture({ memory: true });

  try {
    assert.equal(captureSpanOf(f.session), undefined);

    writeTimedCapture(f.session, "running", { start: 3000 });

    assert.equal(captureSpanOf(f.session), undefined);
  } finally {
    f.cleanup();
  }
});

test("capture span is omitted when the recorded end precedes the start", () => {
  const f = sessionFixture({ memory: true });

  try {
    writeTimedCapture(f.session, "reversed", {
      start: 5000,
      end: 1000,
    });

    assert.equal(captureSpanOf(f.session), undefined);
  } finally {
    f.cleanup();
  }
});

test("diagnostics aggregate subjects provenance and partial collection deterministically", () => {
  const f = sessionFixture({ memory: true });

  try {
    const skill = path.join(f.root, "skill");
    fs.mkdirSync(skill);
    f.deps.skillRoot = skill;
    const fold = { records: [], lastSeq: 0 };
    let now = 0;
    f.deps.clock = () => now;

    for (const [version, concurrency] of [
      ["1.2.3", 2],
      // The memory file system reports no timestamps, so the cached build only refreshes when the size changes.
      ["1.2.40", 3],
    ] as const) {
      fs.writeFileSync(path.join(skill, "SKILL.md"), `skill ${version}`);
      writeJson(path.join(skill, "skill-hashes.json"), { $version: version });
      writeJson(path.join(skill, "config.jsonc"), {
        diagnostics: true,
        "write-concurrency": concurrency,
      });

      const o = defined(observe(f, "delegate run"));

      now += 1000;
      o.finish({
        ok: concurrency === 2,
        exit: concurrency === 2 ? 0 : 4,
        reason: "native-pending",
        summary: "done",
        value: null,
      });
    }

    const captures = captureBodies(f.session);

    const versions = captures.map((capture) => capture["version"]);
    assert.equal(versions.length, 2);
    assert.deepEqual(new Set(versions), new Set(["1.2.3", "1.2.40"]));
    assert.notEqual(captures[0]?.["build"], captures[1]?.["build"]);

    const nativeDir = path.join(
      f.session,
      ".state",
      "delegates",
      "subject",
      "attempt-1"
    );

    for (const state of ["pending", "completed", "completed"] as const) {
      const o = defined(observe(f, "delegate run"));

      defined(o).observer.event({
        kind: "native",
        subject: nativeDir,
        slot: "codex[0]",
        platform: "codex",
        model: "m",
        attempt: state === "pending" ? 1 : 0,
        state,
        replay: state === "completed",
      });
      o.finish({ ok: true, exit: 0, summary: "done", value: null });
    }

    writeCapture(f.session, "corrupt.json", { notACapture: true });
    writeCapture(f.session, "invalid.json", null);
    writeCapture(f.session, "open.json", captureBody("lint-run", { start: 0 }));
    saveReviewedRound({
      session: f.session,
      review: "code-alpha",
      round: 1,
      roster: [rosterSlot("codex[0]", "codex", { native: true })],
      outcomes: [
        {
          slot: "codex[0]",
          state: "done",
          text: "ok",
          responder: {
            slot: "codex[0]",
            platform: "codex",
            model: "good",
            native: true,
          },
        },
      ],
      findings: [finding("F1", { recurrence: { of: "F0" } })],
    });
    saveReviewedRound({
      session: f.session,
      review: "plan-beta",
      round: 1,
      roster: [],
      outcomes: [],
      findings: [],
    });

    const broken = path.join(
      f.session,
      ".state",
      "reviews",
      "bad",
      "round-1",
      "round.json"
    );

    fs.mkdirSync(path.dirname(broken), { recursive: true });
    fs.writeFileSync(broken, "{bad");
    const facts = sessionFacts(f.session, fold, "complete");
    assert.equal(facts.provenance?.length, 3);
    assert.deepEqual(
      facts.provenance
        ?.filter((p) => (p.version ?? "").length > 0)
        .map((p) => [p.version, p.config?.["write-concurrency"]])
        .toSorted((left, right) =>
          narrow(left[0], text).localeCompare(narrow(right[0], text))
        ),
      [
        ["1.2.3", 2],
        ["1.2.40", 3],
      ]
    );
    assert.ok((facts.collection?.corrupt ?? 0) >= 3);

    const corrupt = () =>
      sessionFacts(f.session, fold, "complete").collection?.corrupt;

    const corruptBefore = defined(facts.collection?.corrupt);
    const reviewDir = path.join(f.session, ".state", "reviews", "code-alpha");
    fs.mkdirSync(path.join(reviewDir, "spill"));
    assert.equal(corrupt(), corruptBefore, "spill/ is not a round");
    fs.mkdirSync(path.join(reviewDir, "round-2"));
    assert.equal(corrupt(), corruptBefore + 1, "round without round.json");
    fs.mkdirSync(path.join(reviewDir, "round-3"));
    fs.writeFileSync(path.join(reviewDir, "round-3", "round.json"), "{bad");
    assert.equal(corrupt(), corruptBefore + 2, "malformed round.json");
    assert.equal(facts.collection?.incomplete, 1);
    assert.equal(
      facts.phases.find((p) => p.name === "delegate")?.outcome,
      "mixed"
    );
    assert.equal(facts.phases.find((p) => p.name === "delegate")?.wallMs, 2000);
    assert.equal(
      facts.invocations.filter((i) => i.surface === "native").length,
      2,
      "native replay and later completion share one logical slot"
    );
    assert.ok(
      facts.invocations
        .filter((i) => i.surface === "native")
        .every((i) => i.nativeState === "completed" && !i.launched && !i.usage)
    );
    assert.equal(facts.retroState, "missing");
    writeJson(path.join(f.session, ".state", "retro.json"), {});
    assert.equal(
      sessionFacts(f.session, fold, "complete").retroState,
      "invalid"
    );
    fs.rmSync(path.join(f.session, ".state", "retro.json"));
    fs.mkdirSync(path.join(f.session, ".state", "retro.json"));
    assert.equal(
      sessionFacts(f.session, fold, "complete").retroState,
      "unreadable"
    );

    const report = fs.readFileSync(
      writeDiagnosticsPair(f.session, [facts]).path,
      "utf-8"
    );

    assert.match(report, /code review/u);
    assert.match(report, /plan review/u);
    assert.doesNotMatch(report, /review-[a-f0-9]{16}/u);
    assert.match(report, /unknown historical/u);

    const stored = listCaptures(f.session);
    clearCaptures(f.session);

    for (const [i, { body }] of stored.entries()) {
      writeCapture(f.session, `shuffled-${stored.length - i}.json`, body);
    }

    assert.deepEqual(
      sessionFacts(f.session, fold, "complete").phases,
      facts.phases
    );
  } finally {
    f.cleanup();
  }
});

test("diagnostics detect toolkit rejection and writer relaunch evidence", () => {
  const f = sessionFixture({ memory: true });

  try {
    const skill = path.join(f.root, "skill");
    fs.mkdirSync(skill);
    writeJson(
      path.join(skill, "config.jsonc"),
      minimalConfig({ diagnostics: true })
    );
    f.deps.skillRoot = skill;

    for (const reason of [
      "native-pending",
      "approval-required",
      "invalid-record",
      "invalid-record",
    ]) {
      defined(observe(f, "ledger append")).finish({
        ok: false,
        exit: 4,
        reason,
        summary: "/private/path",
        value: null,
      });
    }

    const records = [
      ["A", "launched", "one"],
      ["B", "launched", "two"],
      ["A", "launched", "three"],
    ].map(([task, phase, key], n) =>
      ledgerRow({
        seq: n + 1,
        key: defined(key),
        at: "2026-01-01T00:00:00Z",
        kind: "writer",
        by: "tool",
        data: {
          task: defined(task),
          phase: defined(phase),
          path: defined(key),
          base: {
            commit: "a".repeat(40),
            seq: 0,
            taskSection: `sha256:${"b".repeat(64)}`,
          },
        },
      })
    );

    const fold: Fold = {
      records: records.slice(0, 2),
      lastSeq: 2,
    };

    assert.equal(sessionFacts(f.session, fold, "complete").relaunches, 0);
    fold.records = records;
    fold.lastSeq = 3;
    const facts = sessionFacts(f.session, fold, "complete");
    assert.equal(facts.relaunches, 1);
    assert.deepEqual(facts.rejectedTools, [
      { tool: "ledger", action: "append", cls: "invalid-record" },
      { tool: "ledger", action: "append", cls: "invalid-record" },
    ]);

    const report = fs.readFileSync(
      writeDiagnosticsPair(f.session, [facts]).path,
      "utf-8"
    );

    assert.match(report, /toolkit operation.*rejected/u);
    assert.doesNotMatch(report, /- Source: H9/u);
    assert.match(report, /writer relaunches 1/u);
    assert.equal(facts.verb, "implement");
    assert.equal(
      sessionFacts(f.session, { ...fold, records: [] }, "complete").verb,
      undefined
    );
    assert.doesNotMatch(report, /defective writer|private/u);
  } finally {
    f.cleanup();
  }
});

test("session diagnostics include producer rounds, invocations, and gated retro findings", () => {
  const fixture = sessionFixture({ memory: true });
  const empty = sessionFixture({ memory: true });

  try {
    const a = "review-alpha";
    const first = [finding("F001"), finding("F002")];

    const reraised = [
      finding("F003", { recurrence: { of: "F001" } }),
      finding("F004", { unresolved: { of: "F002" } }),
    ];

    saveReviewedRound({
      session: fixture.session,
      review: a,
      round: 1,
      roster: [rosterSlot("claude[0]", "claude"), rosterSlot("agy[0]", "agy")],
      outcomes: [
        {
          slot: "claude[0]",
          state: "done",
          text: "review complete",
          responder: {
            slot: "claude[0]",
            platform: "claude",
            model: "good",
            native: false,
          },
        },
        {
          slot: "agy[0]",
          state: "failed",
          cls: "timeout",
          reason: "review timed out",
        },
      ],
      findings: first,
    });
    saveReviewedRound({
      session: fixture.session,
      review: a,
      round: 2,
      roster: [
        rosterSlot("claude[0]", "claude"),
        rosterSlot("copilot[0]", "copilot", { reserve: true }),
      ],
      outcomes: [
        {
          slot: "claude[0]",
          state: "failed",
          cls: "config",
          reason: "platform unavailable",
        },
        {
          slot: "copilot[0]",
          state: "done",
          text: "reserve review complete",
          responder: {
            slot: "copilot[0]",
            platform: "copilot",
            model: "good",
            native: false,
          },
        },
      ],
      findings: reraised,
    });
    saveReviewedRound({
      session: fixture.session,
      review: a,
      round: 3,
      roster: [rosterSlot("codex[0]", "codex", { native: true })],
      outcomes: [
        {
          slot: "codex[0]",
          state: "native",
          platform: "codex",
          promptPath: "prompts/codex[0].md",
          replyPath: "replies/codex[0].md",
        },
      ],
    });
    saveReviewedRound({
      session: fixture.session,
      review: "review-beta",
      round: 1,
      roster: [rosterSlot("agy[0]", "agy"), rosterSlot("claude[0]", "claude")],
      outcomes: [
        {
          slot: "agy[0]",
          state: "failed",
          cls: "not-found",
          reason: "platform missing",
        },
        {
          slot: "claude[0]",
          state: "failed",
          cls: "timeout",
          reason: "review timed out",
        },
      ],
    });

    const observations = [
      {
        id: "retro-1",
        component: "references/toolkit.md",
        category: "correctness",
        evidence: "One bounded observation.",
        impact: "One review repeated work.",
        proposedFix: "Use the prior ruling.",
      },
      {
        id: "retro-2",
        component: "outside-component.ts",
        category: "correctness",
        evidence: "Invalid component.",
        impact: "Not dispatch owned.",
        proposedFix: "No change.",
      },
    ];

    writeJson(path.join(fixture.session, ".state", "retro.json"), observations);

    // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
    const fold = {
      records: [
        {
          seq: 1,
          key: "ruling-1",
          at: "2026-01-01T00:00:00Z",
          kind: "ruling",
          by: "tool",
          data: {
            subject: "review:review-alpha:F001",
            ruling: "accepted",
            rationale: "Matches the bound rules.",
          },
        },
        {
          seq: 2,
          key: "ruling-2",
          at: "2026-01-01T00:00:01Z",
          kind: "ruling",
          by: "tool",
          data: {
            subject: "review:review-alpha:F002",
            ruling: "rejected",
            rationale: "Outside the requirement.",
          },
        },
      ],
      lastSeq: 2,
    } as Fold;

    const rounds = readReviews(fixture.session);
    assert.deepEqual(
      rounds.map((round) => [round.review, round.round]),
      [
        ["review-alpha", 1],
        ["review-alpha", 2],
        ["review-alpha", 3],
        ["review-beta", 1],
      ]
    );
    assert.equal(rounds[0]?.findings?.findings?.length, 2);
    assert.equal(rounds[2]?.findings, null);
    assert.equal(rounds[3]?.findings, null);

    const facts = sessionFacts(fixture.session, fold, "pass");
    assert.deepEqual(facts.reviews, [
      {
        phase: defined(facts.reviews[0]).phase,
        round: 1,
        cap: 4,
        accepted: 1,
        rejected: 1,
        duplicate: 0,
        deferred: 0,
        open: 0,
        raised: { MUST: 0, SHOULD: 2, CONSIDER: 0 },
        recurring: 0,
      },
      {
        phase: defined(facts.reviews[0]).phase,
        round: 2,
        cap: 4,
        accepted: 0,
        rejected: 0,
        duplicate: 0,
        deferred: 0,
        open: 2,
        raised: { MUST: 0, SHOULD: 2, CONSIDER: 0 },
        recurring: 2,
        reraised: ["F002"],
      },
    ]);
    assert.deepEqual(facts.observations, observations);
    assert.equal(facts.phases.length, 2);
    assert.ok(facts.phases.every((p) => p.name === "code review"));
    assert.deepEqual(facts.rejectedTools, []);

    const invocations = [...facts.invocations].toSorted((left, right) =>
      `${left.phase}:${left.slot}:${left.outcome}`.localeCompare(
        `${right.phase}:${right.slot}:${right.outcome}`
      )
    );

    assert.deepEqual(
      invocations.map(({ phase, slot, outcome, launched, surface }) => ({
        phase,
        slot,
        outcome,
        launched,
        surface,
      })),
      [
        {
          phase: defined(facts.reviews[0]).phase,
          slot: "codex[0]",
          outcome: "native-pending",
          launched: false,
          surface: "native",
        },
      ]
    );
    assert.equal(invocations[0]?.platform, "codex");

    const outputPath = writeDiagnosticsPair(fixture.session, [facts]).path;
    assert.equal(path.basename(outputPath), "diagnostics.md");
    const report = fs.readFileSync(outputPath, "utf-8");
    assert.ok(report.startsWith("# Dispatch diagnostics"));
    assert.match(report, /Host retro: collected · 1 accepted · 1 rejected/u);
    assert.match(report, /Review convergence/u);
    assert.match(report, /1 finding re-raised across rounds \(F002\)/u);
    assert.doesNotMatch(report, /F001/u);

    fs.writeFileSync(
      path.join(fixture.session, ".state", "retro.json"),
      "{invalid"
    );
    const malformedRetroFacts = sessionFacts(fixture.session, fold, "pass");
    assert.equal("observations" in malformedRetroFacts, false);

    const malformedRetroPath = writeDiagnosticsPair(fixture.session, [
      malformedRetroFacts,
    ]).path;

    assert.match(
      fs.readFileSync(malformedRetroPath, "utf-8"),
      /Host retro: malformed/u
    );

    const emptyRounds = readReviews(empty.session);

    const emptyFacts = sessionFacts(
      empty.session,
      { records: [], lastSeq: 0 },
      "pass"
    );

    assert.deepEqual(emptyRounds, []);
    assert.deepEqual(emptyFacts.reviews, []);
    assert.deepEqual(emptyFacts.invocations, []);
    const emptyPath = writeDiagnosticsPair(empty.session, [emptyFacts]).path;
    assert.match(fs.readFileSync(emptyPath, "utf-8"), /Host retro: missing/u);
  } finally {
    empty.cleanup();
    fixture.cleanup();
  }
});

const verbOf = (
  records: Fold["records"],
  prepare?: (session: string) => void
) => {
  const f = sessionFixture({ memory: true });

  try {
    prepare?.(f.session);

    return sessionFacts(
      f.session,
      { records, lastSeq: records.length },
      "complete"
    ).verb;
  } finally {
    f.cleanup();
  }
};

const record = (kind: string, data: JsonObject) =>
  stageRecord(1, kind, 1, data);

test("the verb comes from the first artifact the ledger or round state holds", () => {
  const bind = (data: JsonObject) => [record("bind", data)];
  const cycle = [cycleRecord(1, 1, 1)];

  assert.equal(
    verbOf([
      record("writer", { task: "T1", phase: "launched" }),
      ...bind({ spec: "s", plan: "p", design: "d" }),
    ]),
    "implement"
  );
  assert.equal(verbOf(bind({ spec: "s", plan: "p", design: "d" })), "plan");
  assert.equal(verbOf(bind({ spec: "s", design: "d" })), "design");
  assert.equal(
    verbOf([], (session) => {
      saveRound(session, "plan-a", 1);
    }),
    "review"
  );
  assert.equal(verbOf(cycle), "verify");
  assert.equal(verbOf([record("confirm", {})]), "spec");
  assert.equal(verbOf(bind({ spec: "s" })), "spec");
  assert.equal(verbOf([]), undefined);
});

test("the start instant is the full UTC time beside the date-only pricing day", () => {
  const f = sessionFixture({ memory: true });

  try {
    workloadCapture(
      f.session,
      "first",
      { start: 1_767_225_600_123, end: 1_767_225_700_000 },
      "lint-run"
    );

    const facts = sessionFacts(
      f.session,
      { records: [], lastSeq: 0 },
      "complete"
    );

    assert.equal(facts.startedAt, "2026-01-01");
    assert.equal(facts.startedAtInstant, "2026-01-01T00:00:00.123Z");

    for (const startedAtInstant of [
      "2026-01-01",
      "2026-02-30T00:00:00.000Z",
      "2026-01-01T00:00:00Z",
      "2026-01-01T01:00:00.000+01:00",
      5,
    ]) {
      assert.equal(
        sanitizeFacts({ ...EMPTY_RUN, startedAtInstant }).startedAtInstant,
        undefined
      );
    }
  } finally {
    f.cleanup();
  }
});

test("uncached tokens add reasoning only where the platform counts it apart from output", () => {
  const usage = { input: 10, cacheWrite: 4, output: 3, reasoning: 5 };

  assert.equal(uncached(usage, "opencode"), 22);
  assert.equal(uncached(usage, "claude"), 17);
  assert.equal(uncached(usage, undefined), 17);
});
