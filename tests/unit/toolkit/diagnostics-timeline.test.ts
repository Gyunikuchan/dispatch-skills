import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { stageAt } from "../../../skills/dispatch/scripts/lib/usage/read.ts";
import type { StoredCapture } from "../../../skills/dispatch/scripts/toolkit/capture-store.ts";
import {
  readCaptures,
  callKeyOf,
  callStageOf,
} from "../../../skills/dispatch/scripts/toolkit/capture-store.ts";
import {
  followUpsOf,
  stageMilestones,
} from "../../../skills/dispatch/scripts/toolkit/diagnostics-timeline.ts";
import { sanitizeFacts } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-facts.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { rowsOf } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import type { Fold } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { cleanSpec } from "../../helpers/artifacts.ts";
import { saveRound } from "../../helpers/review-round.ts";
import { EMPTY_RUN } from "../../helpers/run-facts.ts";
import { expectCall } from "../../helpers/session-call.ts";
import { sessionFacts } from "../../helpers/session-facts.ts";
import { sessionFixture } from "../../helpers/session-world.ts";
import { copySkill } from "../../helpers/skill-copy.ts";
import { missingDb } from "../../helpers/usage-fs.ts";
import { saveReviewedRound, rosterSlot } from "./helpers/diagnosed-round.ts";
import {
  isoTime,
  roundSubject,
  workloadCapture,
  reviewRun,
  usageLine,
  claudeHostDeps,
  choiceFold,
  stageMin,
  stageRecord,
  cycleRecord,
  HOSTED_CONFIG,
} from "./helpers/diagnosed-session.ts";
import { ledgerRow } from "./helpers/ledger-row.ts";
import {
  listCaptures,
  patchManifest,
  writeCapture,
  captureBody,
} from "./helpers/session.ts";

const finishedReview = (
  kind: string,
  start: number,
  end: number
): StoredCapture => ({
  ref: `${kind}-${start}`,
  tool: "review",
  action: "run",
  kind,
  start,
  result: { end, outcome: "ok" },
  invocations: [],
});

test("design-led milestones enter plan after the last design review and implementation at the earlier launch", () => {
  const basic: Fold = {
    records: [
      ledgerRow({
        seq: 1,
        key: "confirm",
        by: "user",
        kind: "confirm",
        at: isoTime(1),
        data: {},
      }),
    ],
    lastSeq: 1,
  };

  assert.deepEqual(stageMilestones(basic, [], 0, []), [
    { stage: "spec", atMs: 0 },
    { stage: "plan", atMs: 1 },
  ]);

  const fold: Fold = {
    records: [
      ledgerRow({
        seq: 1,
        key: "confirm",
        by: "user",
        kind: "confirm",
        at: isoTime(2),
        data: {},
      }),
      ledgerRow({
        seq: 2,
        key: "writer",
        by: "tool",
        kind: "writer",
        at: isoTime(9),
        data: { phase: "launched" },
      }),
      ledgerRow({
        seq: 3,
        key: "approval",
        by: "user",
        kind: "approval",
        at: isoTime(10),
        data: {},
      }),
    ],
    lastSeq: 3,
  };

  const stages = stageMilestones(
    fold,
    [
      finishedReview("design", 3, 4),
      finishedReview("design", 5, 6),
      finishedReview("plan", 7, 8),
    ],
    1,
    []
  );

  assert.deepEqual(stages, [
    { stage: "spec", atMs: 1 },
    { stage: "design", atMs: 2 },
    { stage: "design review", atMs: 3 },
    { stage: "plan", atMs: 6 },
    { stage: "plan review", atMs: 7 },
    { stage: "implementation", atMs: 9 },
  ]);
  assert.deepEqual(
    stageMilestones(
      { records: [], lastSeq: 0 },
      [finishedReview("design", 3, 4)],
      1,
      []
    ),
    [{ stage: "design review", atMs: 1 }]
  );
});

test("host usage rows carry the phase of interleaved review subjects", () => {
  const f = sessionFixture({ memory: true });

  const roster = [rosterSlot("claude[0]", "claude", { model: "m" })];

  const metadata = { roster };
  const reviewA = saveRound(f.session, "code-a", 1, { metadata });
  const reviewB = saveRound(f.session, "code-b", 1, { metadata });

  const subjA = crypto
    .createHash("sha256")
    .update(path.join(reviewA, "gen-1"))
    .digest("hex")
    .slice(0, 16);

  const subjB = crypto
    .createHash("sha256")
    .update(path.join(reviewB, "gen-1"))
    .digest("hex")
    .slice(0, 16);

  const writeCap = (
    name: string,
    subject: string,
    attempt: number,
    start: number
  ) => {
    writeCapture(
      f.session,
      `${name}.json`,
      captureBody("review-run-code", {
        start,
        end: start + 500,
        invocations: [
          {
            subject,
            attempt,
            platform: "claude",
            model: "m",
            surface: "cli",
            launched: true,
            outcome: "ok",
          },
        ],
      })
    );
  };

  writeCap("c1", subjA, 1, 1000);
  writeCap("c2", subjB, 1, 2000);
  writeCap("c3", subjA, 2, 3000);

  const expectedPhaseA = `review-${crypto
    .createHash("sha256")
    .update(path.join(f.session, ".state", "reviews", "code-a"))
    .digest("hex")
    .slice(0, 16)}`;

  const expectedPhaseB = `review-${crypto
    .createHash("sha256")
    .update(path.join(f.session, ".state", "reviews", "code-b"))
    .digest("hex")
    .slice(0, 16)}`;

  const content = Buffer.from(
    [500, 1200, 2200, 3200]
      .map((at, index) => usageLine(`m${index}`, at, 10, 1))
      .join("\n")
  );

  const customDeps = {
    ...f.deps,
    clock: () => 4000,
    env: { CLAUDE_CODE_SESSION_ID: "host-1" },
    hostUsageFs: {
      list: (dir: string) => (dir.endsWith("projects") ? ["p"] : []),
      stat: (file: string) =>
        file.endsWith("host-1.jsonl")
          ? { size: content.length, mtimeMs: 4000 }
          : null,
      read: () => content,
      decompress: null,
      readDb: missingDb,
    },
  };

  const manifest = {
    ...readManifest(f.session),
    createdAt: new Date(100).toISOString(),
  };

  const facts = sessionFacts(
    f.session,
    { records: [], lastSeq: 0 },
    "complete",
    {
      manifest,
      host: "claude",
      deps: customDeps,
    }
  );

  // The stored record is one host session's facts: the read's alias chain and round rows stay out of it.
  assert.equal(facts.hostUsages?.length, 1);
  assert.deepEqual(
    Object.keys(facts.hostUsages?.[0] ?? {}).filter((key) =>
      ["aliasNext", "roundRows"].includes(key)
    ),
    []
  );

  const rows = facts.hostUsages?.[0]?.rows ?? [];
  assert.equal(rows.length, 3);
  assert.equal(rows[0]?.phase, undefined);
  assert.equal(rows[0]?.input, 10);
  const rowA = rows.find((r) => r.phase === expectedPhaseA);
  const rowB = rows.find((r) => r.phase === expectedPhaseB);
  assert.equal(rowA?.input, 20);
  assert.equal(rowB?.input, 10);
  assert.ok(facts.invocations.some((i) => i.phase === expectedPhaseA));
});

test("session facts hold the start day, the hosts and one yield row per launched effort", () => {
  const f = sessionFixture({ memory: true });

  const review = "plan-yield-attempts";

  for (const round of [1, 2]) {
    saveReviewedRound({
      session: f.session,
      review,
      round,
      roster: [rosterSlot("opencode[0]", "opencode")],
      outcomes: [
        {
          slot: "opencode[0]",
          state: "done",
          text: "ok",
          responder: {
            slot: "opencode[0]",
            platform: "opencode",
            model: "model-a",
            native: false,
          },
        },
      ],
    });
  }

  const sub1 = crypto
    .createHash("sha256")
    .update(
      path.join(f.session, ".state", "reviews", review, "round-1", "gen-1")
    )
    .digest("hex")
    .slice(0, 16);

  const sub2 = crypto
    .createHash("sha256")
    .update(
      path.join(f.session, ".state", "reviews", review, "round-2", "gen-1")
    )
    .digest("hex")
    .slice(0, 16);

  writeCapture(
    f.session,
    "run-1.json",
    captureBody("review-run-plan", {
      start: Date.parse("2026-12-05T09:00:00Z"),
      end: Date.parse("2026-12-05T09:01:00Z"),
      host: "claude",
      invocations: [
        {
          subject: sub1,
          attempt: 1,
          platform: "opencode",
          model: "model-a",
          effort: "low",
          mode: "cli",
          surface: "cli",
          launched: true,
          outcome: "ok",
          slot: "opencode[0]",
          usage: {
            input: 100,
            output: 20,
            reasoning: 30,
          },
        },
      ],
    })
  );
  writeCapture(
    f.session,
    "run-2.json",
    captureBody("review-run-plan", {
      start: Date.parse("2026-12-05T10:00:00Z"),
      end: Date.parse("2026-12-05T10:01:00Z"),
      host: "agy",
      invocations: [
        {
          subject: sub2,
          attempt: 1,
          platform: "opencode",
          model: "model-a",
          mode: "cli",
          surface: "cli",
          launched: true,
          outcome: "ok",
          slot: "opencode[0]",
          usage: {
            input: 200,
            output: 10,
            reasoning: 40,
          },
        },
      ],
    })
  );

  const facts = sessionFacts(
    f.session,
    { records: [], lastSeq: 0 },
    "complete"
  );

  assert.equal(facts.startedAt, "2026-12-05");
  assert.deepEqual(facts.hosts, ["claude", "agy"]);
  assert.deepEqual(
    facts.reviewYield?.rows.map((row) => [row.platform, row.model, row.effort]),
    [
      ["opencode", "model-a", null],
      ["opencode", "model-a", "low"],
    ]
  );
});

test("a capture start that no clock can give falls back to the session creation day", () => {
  const f = sessionFixture({ memory: true });

  patchManifest(f.session, { createdAt: "2026-11-20T08:00:00Z" });

  for (const start of [-1, 1e100]) {
    writeCapture(
      f.session,
      "run-0.json",
      captureBody("lint-run", { start, end: 1 })
    );
    assert.equal(
      sessionFacts(f.session, { records: [], lastSeq: 0 }, "complete")
        .startedAt,
      "2026-11-20",
      String(start)
    );
  }
});

test("phases list in start order, a review whose first call has no result included", () => {
  const f = sessionFixture({ memory: true });

  saveRound(f.session, "plan-a", 1);
  const subject = roundSubject(f.session, "plan-a", 1);
  workloadCapture(f.session, "open", { start: 1000 }, "review-run-plan", [
    reviewRun(subject),
  ]);
  workloadCapture(f.session, "lint", { start: 2000, end: 2100 }, "lint-run");
  workloadCapture(
    f.session,
    "retry",
    { start: 3000, end: 3100 },
    "review-run-plan",
    [reviewRun(subject)]
  );

  const { phases } = sessionFacts(f.session, choiceFold(), "pass");

  // The review's key sorts after the lint key, so only its first start puts it first.
  assert.deepEqual(
    phases.map((phase) => [phase.name, phase.wallMs]),
    [
      ["plan review", 100],
      ["implementation", 100],
    ]
  );
});

const cycleBrief = (seq: number, minutes: number, cycle: number) =>
  stageRecord(seq, "integrate", minutes, {
    phase: "verification-brief",
    cycle,
    briefs: [`.state/briefs/verifier-${seq}.md`],
  });

const cycleRecheck = (seq: number, minutes: number, cycle: number) =>
  stageRecord(seq, "integrate", minutes, {
    phase: "verification-recheck",
    cycle,
    head: "a".repeat(40),
    reason: "re-check after a fix",
  });

const foldOf = (records: Fold["records"]): Fold => ({
  records,
  lastSeq: records.length,
});

test("verification stage attributes host and subagent rows to each cycle interval", () => {
  const f = sessionFixture({ memory: true });

  writeCapture(
    f.session,
    "review.json",
    captureBody("review-run-code", { start: stageMin(20), end: stageMin(22) })
  );

  const records = [
    stageRecord(1, "confirm", 1, {}),
    stageRecord(2, "approval", 2, {}),
    cycleBrief(3, 10, 1),
    cycleRecord(4, 16, 1),
    cycleRecheck(5, 30, 2),
    cycleBrief(6, 31, 2),
    cycleRecord(7, 35, 2),
  ];

  const deps = claudeHostDeps(f, {
    clock: stageMin(50),
    main: [
      usageLine("in1", stageMin(12), 1, 1),
      usageLine("between", stageMin(18), 2, 1),
      usageLine("review", stageMin(25), 4, 1),
      usageLine("in2", stageMin(33), 8, 1),
      usageLine("after", stageMin(40), 16, 1),
    ],
    subagent: [usageLine("sub", stageMin(13), 32, 1)],
  });

  const facts = sessionFacts(f.session, foldOf(records), "complete", {
    manifest: {
      ...readManifest(f.session),
      createdAt: new Date(stageMin(0)).toISOString(),
    },
    host: "claude",
    deps,
  });

  const inputOf = (stage: string, role: string) =>
    facts.hostUsages?.[0]?.rows
      .filter((row) => row.stage === stage && row.role === role)
      .reduce((total, row) => total + row.input, 0);

  assert.equal(inputOf("verification", "host"), 1 + 8);
  assert.equal(inputOf("verification", "subagent"), 32);
  assert.equal(inputOf("implementation", "host"), 2);
  assert.equal(inputOf("code review", "host"), 4 + 16);

  assert.deepEqual(facts.verification, {
    cycles: 2,
    durationMs: 10 * 60_000,
    verifiers: 2,
  });
});

test("verification stage reads a reused cycle that opens its re-check as pending: no interval and no span ms", () => {
  const f = sessionFixture({ memory: true });

  const records = [
    stageRecord(1, "confirm", 1, {}),
    stageRecord(2, "approval", 2, {}),
    cycleBrief(3, 10, 1),
    cycleRecord(4, 16, 1, { outcome: "partial", open: ["1:V1"] }),
    cycleRecheck(5, 30, 1),
  ];

  const deps = claudeHostDeps(f, {
    clock: stageMin(50),
    main: [
      usageLine("between", stageMin(20), 1, 1),
      usageLine("after", stageMin(33), 2, 1),
    ],
  });

  const facts = sessionFacts(f.session, foldOf(records), "complete", {
    manifest: {
      ...readManifest(f.session),
      createdAt: new Date(stageMin(0)).toISOString(),
    },
    host: "claude",
    deps,
  });

  const inputOf = (stage: string) =>
    facts.hostUsages?.[0]?.rows
      .filter((row) => row.stage === stage)
      .reduce((total, row) => total + row.input, 0);

  assert.equal(inputOf("verification"), 0);
  assert.equal(inputOf("implementation"), 1 + 2);
  assert.deepEqual(facts.verification, {
    cycles: 0,
    durationMs: 0,
    verifiers: 0,
  });
});

test("verification stage keeps the aggregate when host usage is unavailable and flags an untimed cycle", () => {
  const f = sessionFixture({ memory: true });

  const facts = sessionFacts(
    f.session,
    foldOf([cycleBrief(1, 0, 1), cycleRecord(2, 6, 1), cycleRecord(3, 9, 2)]),
    "complete"
  );

  assert.deepEqual(facts.hostUsages, [
    { platform: null, rows: [], unavailable: "invalid session start" },
  ]);
  assert.deepEqual(facts.verification, {
    cycles: 2,
    durationMs: 6 * 60_000,
    verifiers: 2,
    untimed: 1,
  });
  assert.equal(
    sessionFacts(f.session, foldOf([]), "complete").verification,
    undefined
  );
});

const milestones = (records: Fold["records"]) =>
  stageMilestones(foldOf(records), [], stageMin(0), []);

test("verification stage intervals cover a standalone session and follow-up records, and skip pending and zero spans", () => {
  // no confirm record: the base list is one milestone and each interval overlays it
  const standalone = milestones([cycleBrief(1, 10, 1), cycleRecord(2, 16, 1)]);

  assert.equal(stageAt(standalone, stageMin(5)), "spec");
  assert.equal(stageAt(standalone, stageMin(12)), "verification");
  assert.equal(stageAt(standalone, stageMin(20)), "spec");

  // the start row reads verification; the end row reads the resumed stage
  assert.equal(stageAt(standalone, stageMin(10)), "verification");
  assert.equal(stageAt(standalone, stageMin(16)), "spec");

  // a pending cycle adds no interval
  const pending = milestones([cycleBrief(1, 10, 1)]);
  assert.equal(stageAt(pending, stageMin(12)), "spec");
  assert.equal(pending.length, 1);

  // a record at or before its brief adds no interval
  for (const minutes of [10, 8]) {
    const flat = milestones([cycleBrief(1, 10, 1), cycleRecord(2, minutes, 1)]);
    assert.equal(flat.length, 1);
    assert.equal(stageAt(flat, stageMin(10)), "spec");
  }

  // a follow-up record of the same cycle extends the interval to its time
  const followUp = milestones([
    cycleBrief(1, 10, 1),
    cycleRecord(2, 15, 1),
    cycleRecord(3, 19, 1),
  ]);

  assert.equal(stageAt(followUp, stageMin(17)), "verification");
  assert.equal(stageAt(followUp, stageMin(20)), "spec");

  // warned overlapping cycles nest one span in another and still attribute the gap
  const overlapping = [
    cycleBrief(1, 0, 5),
    cycleBrief(2, 2, 3),
    cycleRecord(3, 4, 3),
    cycleRecord(4, 10, 5),
  ];

  const nested = milestones(overlapping);

  assert.equal(stageAt(nested, stageMin(6)), "verification");
  assert.equal(stageAt(nested, stageMin(11)), "spec");

  const f = sessionFixture({ memory: true });

  const facts = sessionFacts(
    f.session,
    foldOf([...overlapping, cycleBrief(5, 12, 6), cycleRecord(6, 12, 6)]),
    "complete"
  );

  assert.deepEqual(facts.verification, {
    cycles: 3,
    durationMs: 12 * 60_000,
    verifiers: 3,
  });
});

test("verification stage sanitizeFacts keeps counts and drops malformed values", () => {
  assert.deepEqual(
    sanitizeFacts({
      ...EMPTY_RUN,
      verification: {
        cycles: 2,
        durationMs: 840_000,
        verifiers: 2,
        untimed: 1,
        extra: "x",
      },
    }).verification,
    { cycles: 2, durationMs: 840_000, verifiers: 2, untimed: 1 }
  );

  assert.equal(
    sanitizeFacts({
      ...EMPTY_RUN,
      verification: { cycles: -1, durationMs: "x", verifiers: 1.5 },
    }).verification,
    undefined
  );

  assert.deepEqual(
    sanitizeFacts({
      ...EMPTY_RUN,
      verification: { cycles: 0, durationMs: 0, verifiers: 0 },
    }).verification,
    { cycles: 0, durationMs: 0, verifiers: 0 }
  );

  assert.equal(
    sanitizeFacts({ ...EMPTY_RUN, verification: "none" }).verification,
    undefined
  );

  assert.deepEqual(
    sanitizeFacts({
      ...EMPTY_RUN,
      phases: [{ key: "brief-verifier", name: "verification" }],
    }).phases.map((phase) => phase.name),
    ["verification"]
  );
});

test("verification stage names a brief verifier capture and collects nothing when diagnostics are disabled", async () => {
  for (const enabled of [false, true]) {
    const f = sessionFixture();

    const skill = path.join(f.root, "skill");
    copySkill(skill, { ...HOSTED_CONFIG, diagnostics: enabled });
    f.deps.skillRoot = skill;

    const values = path.join(f.session, "values.json");

    fs.writeFileSync(
      values,
      JSON.stringify({
        checkoutPath: "checkout",
        base: "base",
        specPath: f.artifact("spec.md", cleanSpec()),
        cycle: "1",
        constraints: "Cycle 1. Re-check the proof.",
      })
    );

    const { output } = await expectCall(f, 0, [
      "brief",
      "verifier",
      values,
      "--host",
      "codex",
    ]);

    assert.equal(
      rowsOf(foldLedger(f.session), "integrate", "verification-brief").length,
      1
    );

    if (enabled) {
      assert.deepEqual(
        readCaptures(f.session).captures.map((capture) => [
          callKeyOf(capture),
          callStageOf(capture),
        ]),
        [["brief-verifier", "verification"]]
      );
    } else {
      assert.deepEqual(listCaptures(f.session), []);
      assert.doesNotMatch(JSON.stringify(output), /diagnostic|retro/iu);
    }
  }
});

const call = (
  name: "review run" | "brief fix-review-lite" | "lint run",
  minutes: number,
  { endMinutes = minutes, outcome = "ok", launched = false } = {}
): StoredCapture => {
  const [tool = "", action = ""] = name.split(" ");

  return {
    ref: `${name}-${minutes}`,
    tool,
    action,
    start: stageMin(minutes),
    result: { end: stageMin(endMinutes), outcome },
    invocations: [],
    ...(launched && {
      launches: [{ role: "reviewer", file: "0123456789abcdef" }],
    }),
  };
};

const phaseRow = (seq: number, minutes: number, phase: string) =>
  stageRecord(seq, "integrate", minutes, { phase });

const findingRuling = (seq: number, minutes: number) =>
  stageRecord(seq, "ruling", minutes, {
    subject: "review:code-a:R1-F001",
    ruling: "accepted",
  });

const note = (seq: number, minutes: number, key: string, text: string) => ({
  ...stageRecord(seq, "note", minutes, { text }),
  key,
});

const codeNote = (seq: number, minutes: number) =>
  note(seq, minutes, "fix-review-lite:code-a:1:1", "kind code; commits=abc");

/** A dropped follow-up from minute 20 to 40 and a landed one from minute 50. */
const followedUp: Fold = {
  records: [
    stageRecord(1, "confirm", 1, {}),
    stageRecord(2, "approval", 2, {}),
    phaseRow(10, 50, "reopened"),
    findingRuling(11, 63),
    codeNote(12, 70),
    note(13, 74, "fix-review-lite:plan-a:1:1", "mode=reviewed"),
    note(14, 81, "fix-review-lite:code-a:2:1", "mode=skipped; hash=a"),
    cycleBrief(15, 90, 1),
    note(16, 94, "sync-review:abc:1", "kind sync; commits=abc"),
    cycleRecord(17, 96, 1),
    findingRuling(18, 98),
    note(19, 104, "fix-review-lite:design-a:1:1", "mode=reviewed"),
    stageRecord(20, "integrate", 110, { phase: "delivered", noop: true }),
  ],
  dropped: [
    phaseRow(3, 20, "reopened"),
    findingRuling(4, 28),
    codeNote(5, 33),
    cycleBrief(6, 35, 1),
    cycleRecord(7, 38, 1),
    phaseRow(8, 40, "dropped"),
  ],
  lastSeq: 20,
};

const followedUpCaptures = [
  finishedReview("code", stageMin(3), stageMin(4)),
  call("review run", 25, { endMinutes: 26 }),
  call("brief fix-review-lite", 30, { launched: true }),
  call("review run", 52, { endMinutes: 53, outcome: "native-pending" }),
  call("review run", 60, { endMinutes: 61 }),
  call("lint run", 65, { launched: true }),
  call("lint run", 72),
  call("brief fix-review-lite", 80, { launched: true }),
  call("review run", 91),
  call("brief fix-review-lite", 92, { launched: true }),
  call("brief fix-review-lite", 100, { launched: true }),
  call("brief fix-review-lite", 102, { launched: true }),
];

test("follow-up work counts as implementation unless a review, verification or lite review covers it", () => {
  const followUps = followUpsOf(followedUp);

  assert.deepEqual(followUps, [
    { reopenedMs: stageMin(20), state: "dropped" },
    { reopenedMs: stageMin(50), state: "landed", landedMs: stageMin(110) },
  ]);

  const stages = stageMilestones(
    followedUp,
    followedUpCaptures,
    stageMin(0),
    followUps
  );

  for (const [minutes, stage] of [
    // before the first follow-up, the clock stands
    [10, "code review"],
    // the dropped follow-up
    [21, "implementation"],
    [27, "code review"],
    [29, "implementation"],
    [31, "lite review"],
    [34, "implementation"],
    [36, "verification"],
    [39, "implementation"],
    // native reviewers are out until the next run; its rulings end that one
    [57, "code review"],
    [62, "code review"],
    [64, "implementation"],
    // a brief that `lint run` rendered, then a `lint run` without one
    [68, "lite review"],
    [73, "implementation"],
    // a skipped note
    [80.5, "implementation"],
    // lite review over verification over a full review
    [91.5, "verification"],
    [93, "lite review"],
    [95, "verification"],
    [97, "code review"],
    [99, "implementation"],
    // the last render before a note
    [101, "implementation"],
    [103, "lite review"],
    [105, "implementation"],
  ] as const) {
    assert.equal(stageAt(stages, stageMin(minutes)), stage, `${minutes}`);
  }
});

test("a re-check in a follow-up keeps the verification stage of the first delivery", () => {
  const rechecked = foldOf([
    cycleBrief(1, 10, 1),
    cycleRecord(2, 16, 1),
    phaseRow(3, 20, "reopened"),
    cycleRecheck(4, 30, 1),
    cycleBrief(5, 31, 1),
    cycleRecord(6, 36, 1),
  ]);

  const stages = stageMilestones(
    rechecked,
    [],
    stageMin(0),
    followUpsOf(rechecked)
  );

  assert.deepEqual(
    [5, 12, 18, 25, 33, 40].map((minutes) =>
      stageAt(stages, stageMin(minutes))
    ),
    [
      "spec",
      "verification",
      "spec",
      "implementation",
      "verification",
      "implementation",
    ]
  );
});

test("a follow-up without a landing is open, and a brief without a note moves nothing", () => {
  const open: Fold = {
    records: [phaseRow(1, 20, "reopened")],
    lastSeq: 1,
  };

  const followUps = followUpsOf(open);

  assert.deepEqual(followUps, [{ reopenedMs: stageMin(20), state: "open" }]);
  assert.equal(
    stageAt(
      stageMilestones(
        open,
        [call("brief fix-review-lite", 30, { launched: true })],
        stageMin(0),
        followUps
      ),
      stageMin(31)
    ),
    "implementation"
  );
});

test("a host turn and a subagent between a lite-review brief and its note count under lite review", () => {
  const f = sessionFixture({ memory: true });

  writeCapture(
    f.session,
    "brief.json",
    captureBody("brief-render", {
      action: "fix-review-lite",
      start: stageMin(10),
      end: stageMin(11),
      launches: [{ role: "reviewer", file: "0123456789abcdef" }],
    })
  );

  const facts = sessionFacts(f.session, foldOf([codeNote(1, 16)]), "complete", {
    manifest: {
      ...readManifest(f.session),
      createdAt: new Date(stageMin(0)).toISOString(),
    },
    host: "claude",
    deps: claudeHostDeps(f, {
      clock: stageMin(50),
      main: [
        usageLine("before", stageMin(9), 1, 1),
        usageLine("in", stageMin(12), 2, 1),
        usageLine("after", stageMin(17), 4, 1),
      ],
      subagent: [usageLine("sub", stageMin(13), 8, 1)],
    }),
  });

  const inputOf = (stage: string, role: string) =>
    facts.hostUsages?.[0]?.rows
      .filter((row) => row.stage === stage && row.role === role)
      .reduce((total, row) => total + row.input, 0);

  assert.equal(inputOf("lite review", "host"), 2);
  assert.equal(inputOf("lite review", "subagent"), 8);
  assert.equal(inputOf("spec", "host"), 1 + 4);
});
