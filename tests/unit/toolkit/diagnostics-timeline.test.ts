import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { resolvePricing } from "../../../skills/dispatch/scripts/lib/pricing.ts";
import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import type { StoredCapture } from "../../../skills/dispatch/scripts/toolkit/capture-store.ts";
import {
  followUpsOf,
  stageMilestones,
} from "../../../skills/dispatch/scripts/toolkit/diagnostics-timeline.ts";
import { sanitizeFacts } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-facts.ts";
import { renderDiagnostics } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-render.ts";
import { launchDigest } from "../../../skills/dispatch/scripts/toolkit/domain/dispatch-role.ts";
import { skippedNote } from "../../../skills/dispatch/scripts/toolkit/domain/fix-review-lite.ts";
import { clockFromRequests } from "../../../skills/dispatch/scripts/toolkit/domain/host-calls.ts";
import { stageAt } from "../../../skills/dispatch/scripts/toolkit/domain/stages.ts";
import type { Fold } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { defined } from "../../helpers/guards.ts";
import { saveRound } from "../../helpers/review-round.ts";
import { EMPTY_RUN } from "../../helpers/run-facts.ts";
import { sessionFacts } from "../../helpers/session-facts.ts";
import { sessionFixture } from "../../helpers/session-world.ts";
import { usageFs } from "../../helpers/usage-fs.ts";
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
} from "./helpers/diagnosed-session.ts";
import { ledgerRow } from "./helpers/ledger-row.ts";
import { patchManifest, writeCapture, captureBody } from "./helpers/session.ts";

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

  for (const review of ["code-a", "code-b"]) {
    saveRound(f.session, review, 1);
  }

  for (const [start, review] of [
    [1000, "code-a"],
    [2000, "code-b"],
    [3000, "code-a"],
  ] as const) {
    workloadCapture(
      f.session,
      `c${start}`,
      { start, end: start + 500 },
      "review-run-code",
      [reviewRun(roundSubject(f.session, review, 1))]
    );
  }

  const facts = sessionFacts(
    f.session,
    { records: [], lastSeq: 0 },
    "complete",
    {
      manifest: {
        ...readManifest(f.session),
        createdAt: new Date(100).toISOString(),
      },
      host: "claude",
      deps: claudeHostDeps(f, {
        clock: 4000,
        main: [500, 1200, 2200, 3200].map((at, index) =>
          usageLine(`m${index}`, at, 10, 1)
        ),
      }),
    }
  );

  const [first, second] = facts.invocations.map(({ phase }) => phase);
  assert.notEqual(first, second);

  // Rows sort by phase key, a hash of the session path, so the test fixes no order.
  assert.deepEqual(
    new Map(facts.hostUsages?.[0]?.rows.map((row) => [row.phase, row.input])),
    new Map([
      [undefined, 10],
      [first, 20],
      [second, 10],
    ])
  );
});

test("session facts hold the first start day and each host once", () => {
  const f = sessionFixture({ memory: true });

  for (const [day, host] of [
    [5, "claude"],
    [6, "agy"],
    [7, "claude"],
  ] as const) {
    const start = Date.UTC(2026, 11, day, 9);

    workloadCapture(
      f.session,
      `run-${day}`,
      { start, end: start + 1000 },
      "lint-run",
      [],
      { host }
    );
  }

  const facts = sessionFacts(
    f.session,
    { records: [], lastSeq: 0 },
    "complete"
  );

  assert.equal(facts.startedAt, "2026-12-05");
  assert.deepEqual(facts.hosts, ["claude", "agy"]);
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

test("a verification interval holds its start, not its end, and a follow-up record extends it", () => {
  // Without a confirm record the base list is one milestone, which each interval overlays.
  const standalone = milestones([cycleBrief(1, 10, 1), cycleRecord(2, 16, 1)]);

  for (const [minutes, stage] of [
    [5, "spec"],
    [10, "verification"],
    [12, "verification"],
    [16, "spec"],
    [20, "spec"],
  ] as const) {
    assert.equal(stageAt(standalone, stageMin(minutes)), stage, `${minutes}`);
  }

  const followUp = milestones([
    cycleBrief(1, 10, 1),
    cycleRecord(2, 15, 1),
    cycleRecord(3, 19, 1),
  ]);

  assert.equal(stageAt(followUp, stageMin(17)), "verification");
  assert.equal(stageAt(followUp, stageMin(20)), "spec");
});

test("a pending verification cycle and a record at or before its brief add no interval", () => {
  for (const records of [
    [cycleBrief(1, 10, 1)],
    [cycleBrief(1, 10, 1), cycleRecord(2, 10, 1)],
    [cycleBrief(1, 10, 1), cycleRecord(2, 8, 1)],
  ]) {
    assert.deepEqual(milestones(records), [
      { stage: "spec", atMs: stageMin(0) },
    ]);
  }
});

test("nested verification cycles attribute the gap between them, and a zero-span cycle counts", () => {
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

  assert.deepEqual(
    sessionFacts(
      f.session,
      foldOf([...overlapping, cycleBrief(5, 12, 6), cycleRecord(6, 12, 6)]),
      "complete"
    ).verification,
    { cycles: 3, durationMs: 12 * 60_000, verifiers: 3 }
  );
});

const sanitized = (verification: unknown) =>
  sanitizeFacts({ ...EMPTY_RUN, verification }).verification;

test("sanitizeFacts keeps verification counts, a zero included, and drops malformed ones", () => {
  const counts = {
    cycles: 2,
    durationMs: 840_000,
    verifiers: 2,
    untimed: 1,
  };

  const zero = { cycles: 0, durationMs: 0, verifiers: 0 };

  assert.deepEqual(sanitized({ ...counts, extra: "x" }), counts);
  assert.deepEqual(sanitized(zero), zero);

  for (const malformed of [
    { cycles: -1, durationMs: "x", verifiers: 1.5 },
    "none",
  ]) {
    assert.equal(sanitized(malformed), undefined);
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
    note(
      14,
      81,
      "fix-review-lite:code-a:2:1",
      skippedNote(`sha256:${"a".repeat(64)}`, "small change")
    ),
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
    // lite review over a full review over verification
    [91.5, "code review"],
    [93, "lite review"],
    [95, "code review"],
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

// SECTION: delivery

const deliveryRow = (seq: number, minutes: number, phase: string) =>
  stageRecord(seq, "integrate", minutes, { phase });

const stagesAt = (
  stages: ReturnType<typeof stageMilestones>,
  minutes: readonly number[]
) => minutes.map((at) => stageAt(stages, stageMin(at)));

const delivering = [
  stageRecord(1, "confirm", 1, {}),
  stageRecord(2, "approval", 2, {}),
];

const command = (name: "check run" | "worktree deliver", minutes: number) => {
  const [tool = "", action = ""] = name.split(" ");

  return {
    ref: `${name}-${minutes}`,
    tool,
    action,
    start: stageMin(minutes),
    result: { end: stageMin(minutes + 1), outcome: "ok" },
    invocations: [],
  } satisfies StoredCapture;
};

test("the clock reads delivery from a delivery start, and a refused or absent one adds no stage", () => {
  const refused = stageMilestones(
    foldOf(delivering),
    [command("worktree deliver", 20)],
    stageMin(0),
    []
  );

  assert.deepEqual(stagesAt(refused, [21, 40]), [
    "implementation",
    "implementation",
  ]);

  const delivered = stageMilestones(
    foldOf([
      ...delivering,
      deliveryRow(3, 20, "deliver-started"),
      deliveryRow(4, 25, "delivered"),
    ]),
    [command("check run", 30)],
    stageMin(0),
    []
  );

  assert.deepEqual(stagesAt(delivered, [19, 22, 40]), [
    "implementation",
    "delivery",
    "delivery",
  ]);
});

test("a repair after an unfinished delivery returns to its own stage", () => {
  const fold = foldOf([
    ...delivering,
    deliveryRow(3, 20, "deliver-started"),
    stageRecord(4, "writer", 30, { phase: "launched" }),
    deliveryRow(5, 50, "deliver-started"),
    deliveryRow(6, 55, "delivered"),
    deliveryRow(7, 60, "reopened"),
    deliveryRow(8, 70, "deliver-started"),
  ]);

  const stages = stageMilestones(
    fold,
    [
      finishedReview("code", stageMin(10), stageMin(11)),
      command("check run", 40),
      finishedReview("code", stageMin(44), stageMin(46)),
    ],
    stageMin(0),
    followUpsOf(fold)
  );

  assert.deepEqual(stagesAt(stages, [25, 35, 45, 48, 52, 57, 65, 75]), [
    "delivery",
    "implementation",
    "code review",
    "implementation",
    "delivery",
    "delivery",
    "implementation",
    "delivery",
  ]);

  const checked = stageMilestones(
    foldOf([...delivering, deliveryRow(3, 20, "deliver-started")]),
    [command("check run", 30)],
    stageMin(0),
    []
  );

  assert.deepEqual(stagesAt(checked, [25, 35]), ["delivery", "implementation"]);
});

test("a follow-up request ends the delivery before it, in every follow-up", () => {
  const clock = clockFromRequests(
    [
      { stage: "delivery", atMs: 0 },
      { stage: "implementation", atMs: 20 },
      { stage: "delivery", atMs: 30 },
      { stage: "implementation", atMs: 50 },
    ],
    [
      { startMs: 10, reopenedMs: 20 },
      { startMs: 40, reopenedMs: 50 },
    ]
  );

  assert.deepEqual(
    [5, 15, 35, 45].map((ms) => stageAt(clock, ms)),
    ["delivery", "implementation", "delivery", "implementation"]
  );
});

// SECTION: stage attribution of one session

const briefPath = (file: string) => `.state/briefs/${file}.md`;

const PRICES = {
  asOf: "2026-11-01",
  source: ["test"],
  models: {
    m: { rates: { input: 2, output: 10, cacheRead: 0.2, cacheWrite5m: 2.5 } },
  },
};

test("reviewers and a verifier lead count to the stage they serve, stage times sum to the capture span, and a helper without a brief is ad hoc", () => {
  const f = sessionFixture({ memory: true });
  const name = path.basename(f.session);

  const launchedBy = (
    call: string,
    start: number,
    role: string,
    file: string
  ) => {
    writeCapture(
      f.session,
      `${file}.json`,
      captureBody(call, {
        start: stageMin(start),
        end: stageMin(start + 1),
        launches: [{ role, file: launchDigest(briefPath(file)) }],
      })
    );
  };

  launchedBy("review-run-plan", 4, "reviewer", "planner");
  writeCapture(
    f.session,
    "lint.json",
    captureBody("lint-run", { start: stageMin(8), end: stageMin(9) })
  );
  launchedBy("brief-verifier", 10, "verifier-lead", "lead");
  launchedBy("review-run-code", 12, "reviewer", "coder");
  writeCapture(
    f.session,
    "lite.json",
    captureBody("brief-render", {
      action: "fix-review-lite",
      start: stageMin(14),
      end: stageMin(15),
      launches: [
        { role: "utility", file: launchDigest(briefPath("lite-reviewer")) },
      ],
    })
  );
  writeCapture(
    f.session,
    "render.json",
    captureBody("report-render", {
      start: stageMin(33),
      end: stageMin(34),
      walkthrough: {},
      launches: [
        { role: "voice", file: launchDigest(briefPath("cold-reader")) },
      ],
    })
  );
  writeCapture(
    f.session,
    "check.json",
    captureBody("check-run", { start: stageMin(35), end: stageMin(36) })
  );

  const project = "/claude/projects/p";

  const subagent = (
    id: string,
    at: number,
    prompt: string
  ): [string, string] => [
    `${project}/host-1/subagents/agent-${id}.jsonl`,
    [
      JSON.stringify({
        type: "user",
        timestamp: isoTime(stageMin(at)),
        message: { role: "user", content: prompt },
      }),
      usageLine(id, stageMin(at), 100, 1),
    ].join("\n"),
  ];

  const files = Object.fromEntries<string>([
    [`${project}/host-1.jsonl`, usageLine("host", stageMin(31), 100, 1)],
    // The plan reviewer ends after approval, both others run beside the verification, and the verifier lead ends after it.
    subagent("planner", 3, `Read ${name}/${briefPath("planner")}`),
    subagent("coder", 15, `Read ${name}/${briefPath("coder")}`),
    subagent("lite", 16, `Read ${name}/${briefPath("lite-reviewer")}`),
    subagent("lead", 22, `Read ${name}/${briefPath("lead")}`),
    subagent("cold", 33, `Read ${name}/${briefPath("cold-reader")}`),
    subagent("helper", 17, "Find the configuration loader."),
    subagent("stray", 18, `Read ${name}/${briefPath("unrecorded")}`),
  ]);

  const facts = sessionFacts(
    f.session,
    foldOf([
      stageRecord(1, "confirm", 1, {}),
      stageRecord(2, "approval", 2, {}),
      cycleBrief(3, 10, 1),
      cycleRecord(4, 20, 1),
      deliveryRow(5, 30, "deliver-started"),
      deliveryRow(6, 32, "delivered"),
    ]),
    "complete",
    {
      manifest: {
        ...readManifest(f.session),
        createdAt: new Date(stageMin(0)).toISOString(),
      },
      host: "claude",
      deps: {
        ...claudeHostDeps(f, { clock: stageMin(50), main: [] }),
        hostUsageFs: usageFs(
          files,
          Object.fromEntries(
            Object.keys(files).map((file) => [file, stageMin(50)])
          )
        ),
      },
    }
  );

  const rows = facts.hostUsages?.[0]?.rows ?? [];

  assert.deepEqual(
    rows
      .filter((row) => row.role === "subagent")
      .map((row) => `${row.stage}: ${row.dispatchRole}`)
      .toSorted(),
    [
      "code review: reviewer",
      "lite review: utility",
      "plan review: reviewer",
      "verification: ad hoc",
      "verification: unknown",
      "verification: verifier-lead",
      "walkthrough: voice",
    ]
  );

  const { captureSpan, stageTimes = {} } = facts;

  // The span starts at the first call, 4 minutes after the session.
  assert.deepEqual(captureSpan, { start: stageMin(4), end: stageMin(36) });
  assert.equal(
    Object.values(stageTimes).reduce((sum, ms) => sum + ms, 0),
    stageMin(36) - stageMin(4)
  );

  const { model, text } = renderDiagnostics(
    [facts],
    resolvePricing(PRICES, undefined)
  );

  assert.ok(!model.truncated);

  const walkthrough = defined(
    model.stages.find((row) => row.stage === "walkthrough")
  );

  assert.ok("low" in walkthrough.cost);
  assert.deepEqual(walkthrough.timeMs, { state: "unavailable" });
  assert.match(
    text,
    /Host cost counts to the stage that was open at that time\. Walkthrough work is counted on its own/u
  );
});

const rulingRow = (seq: number, minutes: number) =>
  stageRecord(seq, "ruling", minutes, {
    subject: `review:plan-a:R1-F00${seq}`,
    verdict: "upheld",
  });

const writerRow = (seq: number, minutes: number) =>
  stageRecord(seq, "writer", minutes, { phase: "launched" });

const reviewAt = (
  kind: string,
  start: number,
  end: number,
  outcome: "ok" | "native-pending" = "ok"
): StoredCapture => ({
  ...finishedReview(kind, stageMin(start), stageMin(end)),
  result: { end: stageMin(end), outcome },
});

test("implementation waits for the plan review that an approval precedes", () => {
  const confirm = stageRecord(5, "confirm", 1, {});
  const approval = stageRecord(3, "approval", 10, {});

  // Two rounds of one plan review; the writer starts after the last ruling.
  const stages = stageMilestones(
    foldOf([
      confirm,
      rulingRow(1, 15),
      rulingRow(2, 30),
      approval,
      writerRow(4, 35),
    ]),
    [reviewAt("plan", 11, 14), reviewAt("plan", 20, 28)],
    0,
    []
  );

  assert.deepEqual(
    [12, 18, 29, 32].map((minutes) => stageAt(stages, stageMin(minutes))),
    ["plan review", "plan review", "plan review", "implementation"]
  );

  // A plan review that starts after the first writer launch delays nothing.
  const late = stageMilestones(
    foldOf([confirm, approval, writerRow(4, 12)]),
    [reviewAt("plan", 20, 28)],
    0,
    []
  );

  assert.equal(stageAt(late, stageMin(15)), "implementation");
});

test("a full review wins over the verification that holds it", () => {
  const fold = foldOf([
    cycleBrief(1, 10, 1),
    rulingRow(2, 30),
    cycleRecord(3, 60, 1),
  ]);

  const stages = stageMilestones(
    fold,
    [reviewAt("code", 20, 25, "native-pending"), reviewAt("plan", 45, 46)],
    0,
    []
  );

  // A native run waits only for a run of its own kind.
  assert.deepEqual(
    [15, 22, 28, 35, 45.5, 50].map((minutes) =>
      stageAt(stages, stageMin(minutes))
    ),
    [
      "verification",
      "code review",
      "code review",
      "verification",
      "plan review",
      "verification",
    ]
  );
});

test("a review kind that first runs after a delivery started returns to the open stage", () => {
  const stages = stageMilestones(
    foldOf([
      deliveryRow(1, 20, "deliver-started"),
      deliveryRow(2, 40, "delivered"),
    ]),
    [reviewAt("code", 10, 11), reviewAt("plan", 25, 26)],
    0,
    []
  );

  assert.deepEqual(
    [15, 25.5, 30].map((minutes) => stageAt(stages, stageMin(minutes))),
    ["code review", "plan review", "delivery"]
  );
});
