import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { ToolError } from "../../../skills/dispatch/scripts/lib/tool-error.ts";
import { hostThreadOf } from "../../../skills/dispatch/scripts/toolkit/diagnostics-capture.ts";
import { writeDiagnosticsPair } from "../../../skills/dispatch/scripts/toolkit/diagnostics.ts";
import { sanitizeFacts } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-facts.ts";
import { normalizeUsage } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-usage.ts";
import type { Finding } from "../../../skills/dispatch/scripts/toolkit/domain/types.ts";
import type { SlotOutcome } from "../../../skills/dispatch/scripts/toolkit/fanout/store.ts";
import { roundCause } from "../../../skills/dispatch/scripts/toolkit/findings.ts";
import type { Fold } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { readReviews } from "../../../skills/dispatch/scripts/toolkit/review-state.ts";
import { observe } from "../../helpers/call-context.ts";
import { writeJson } from "../../helpers/files.ts";
import { defined } from "../../helpers/guards.ts";
import { reportingDelegate } from "../../helpers/reporting-delegate.ts";
import {
  saveRound,
  slotPath,
  roundDirectory,
} from "../../helpers/review-round.ts";
import { EMPTY_RUN } from "../../helpers/run-facts.ts";
import { expectCall } from "../../helpers/session-call.ts";
import { sessionFacts } from "../../helpers/session-facts.ts";
import { sessionFixture } from "../../helpers/session-world.ts";
import { minimalConfig } from "../../helpers/skill-copy.ts";
import { slotRequest } from "../../helpers/slot-request.ts";
import { saveReviewedRound, rosterSlot } from "./helpers/diagnosed-round.ts";
import {
  readBack,
  onlyCapture,
  isoTime,
  finding,
  roundSubject,
  workloadCapture,
  reviewRun,
  usageLine,
  claudeHostDeps,
  choiceRuling,
  choiceFold,
} from "./helpers/diagnosed-session.ts";
import { ledgerRow } from "./helpers/ledger-row.ts";

const causeFinding = (
  id: string,
  origin: "original" | "fix-induced" | "unknown"
): Finding => ({
  id,
  severity: "SHOULD",
  impact: "degrades",
  trigger: "realistic",
  category: "correctness",
  locus: "§ Work",
  defect: `Defect ${id}`,
  proposedFix: "Fix it",
  sources: ["claude[0]"],
  scope: "in",
  origin,
});

const doneOutcomes: SlotOutcome[] = [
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
];

const pastCapLines = (report: string) =>
  report.split("\n").filter((line) => line.startsWith("- Rounds past cap:"));

test("rounds past the saved cap render their primary cause or unrecorded after a findings.json round trip", () => {
  const fixture = sessionFixture({ memory: true });

  try {
    const roster = [rosterSlot("claude[0]", "claude")];
    const alpha = "review-alpha";
    const cap = 2;

    const rounds = [
      { round: 1, findings: [causeFinding("R1-F001", "original")] },
      {
        round: 2,
        mode: "rereview" as const,
        findings: [causeFinding("R2-F001", "fix-induced")],
      },
      {
        round: 3,
        mode: "rereview" as const,
        findings: [causeFinding("R3-F001", "fix-induced")],
      },
      {
        round: 4,
        mode: "coverage" as const,
        findings: [causeFinding("R4-F001", "original")],
      },
      {
        round: 5,
        mode: "rereview" as const,
        findings: [causeFinding("R5-F001", "unknown")],
      },
      { round: 6, findings: [causeFinding("R6-F001", "original")] },
    ];

    for (const { round, mode, findings } of rounds) {
      saveReviewedRound({
        session: fixture.session,
        review: alpha,
        round,
        cap,
        roster,
        outcomes: doneOutcomes,
        findings,
        ...(mode && {
          result: {
            cause: roundCause({ mode, findings, replies: doneOutcomes }),
          },
        }),
      });
    }

    // Every slot failed: no findings.json, so only round.json carries the cap.
    for (const round of [1, 2, 3]) {
      saveReviewedRound({
        session: fixture.session,
        review: "review-beta",
        round,
        cap: 1,
        roster,
        outcomes: [
          {
            slot: "claude[0]",
            state: "failed",
            cls: "timeout",
            reason: "slow",
          },
        ],
      });
    }

    // The captures fix the review order: alpha started first.
    for (const [start, review] of [alpha, "review-beta"].entries()) {
      workloadCapture(
        fixture.session,
        review,
        { start: start + 1, end: start + 2 },
        "review-run-code",
        [reviewRun(roundSubject(fixture.session, review, 1))]
      );
    }

    const facts = sessionFacts(
      fixture.session,
      { records: [], lastSeq: 0 },
      "pass"
    );

    const alphaKey = defined(defined(facts.reviews[0]).phase);

    const betaKey = defined(
      facts.roundTiming?.find((timing) => timing.review !== alphaKey)
    ).review;

    assert.deepEqual(
      facts.reviews.map(({ round, cause }) => [round, cause]),
      [
        [1, undefined],
        [2, "fix-induced"],
        [3, "fix-induced"],
        [4, "coverage"],
        [5, "unknown-origin"],
        [6, undefined],
      ]
    );

    assert.deepEqual(
      facts.roundTiming?.filter((t) => t.review === betaKey).map((t) => t.cap),
      [1, 1, 1]
    );

    const report = fs.readFileSync(
      writeDiagnosticsPair(fixture.session, [facts]).path,
      "utf-8"
    );

    assert.deepEqual(pastCapLines(report), [
      "- Rounds past cap: code review (cap 2): R3 fix-induced, R4 coverage, R5 unknown-origin, R6 unrecorded",
      "- Rounds past cap: code review 2 (cap 1): R2 unrecorded, R3 unrecorded",
    ]);
  } finally {
    fixture.cleanup();
  }
});

test("a malformed cause renders unrecorded and keeps the round's findings facts", () => {
  const fixture = sessionFixture({ memory: true });

  try {
    const review = "review-gamma";
    const roster = [rosterSlot("claude[0]", "claude")];

    for (const [round, cause] of [
      [1, undefined],
      [2, { primary: "bogus", counts: "many" }],
      [3, "fix-induced"],
    ] as const) {
      saveReviewedRound({
        session: fixture.session,
        review,
        round,
        cap: 1,
        roster,
        outcomes: doneOutcomes,
        findings: [causeFinding(`R${round}-F001`, "original")],
        result: { cause },
      });
    }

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
            subject: `review:${review}:R2-F001`,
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
            subject: `review:${review}:R3-F001`,
            ruling: "rejected",
            rationale: "Outside the requirement.",
          },
        },
      ],
      lastSeq: 2,
    } as Fold;

    assert.equal(readReviews(fixture.session).length, 3);

    const facts = sessionFacts(fixture.session, fold, "pass");

    assert.deepEqual(
      facts.reviews.map(({ round, accepted, rejected, cause }) => [
        round,
        accepted,
        rejected,
        cause,
      ]),
      [
        [1, 0, 0, undefined],
        [2, 1, 0, undefined],
        [3, 0, 1, undefined],
      ]
    );

    assert.deepEqual(
      pastCapLines(
        fs.readFileSync(
          writeDiagnosticsPair(fixture.session, [facts]).path,
          "utf-8"
        )
      ),
      ["- Rounds past cap: code review (cap 1): R2 unrecorded, R3 unrecorded"]
    );
  } finally {
    fixture.cleanup();
  }
});

test("review JSON errors identify malformed round, findings, and slot files", () => {
  const malformedFile = [
    (session: string) => {
      const file = path.join(
        session,
        ".state",
        "reviews",
        "round-review",
        "round-1",
        "round.json"
      );

      fs.mkdirSync(path.dirname(file), { recursive: true });

      return file;
    },
    (session: string) => {
      saveReviewedRound({
        session,
        review: "findings-review",
        round: 1,
        roster: [],
        outcomes: [],
      });

      return path.join(
        session,
        ".state",
        "reviews",
        "findings-review",
        "round-1",
        "findings.json"
      );
    },
    (session: string) => {
      saveReviewedRound({
        session,
        review: "slot-review",
        round: 1,
        roster: [rosterSlot("claude[0]", "claude")],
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
        ],
      });

      return slotPath(roundDirectory(session, "slot-review", 1), "claude[0]");
    },
  ];

  for (const createPath of malformedFile) {
    const fixture = sessionFixture({ memory: true });

    try {
      const file = createPath(fixture.session);
      fs.writeFileSync(file, "{invalid");
      assert.throws(
        () => readReviews(fixture.session),
        // oxlint-disable-next-line promise/prefer-await-to-callbacks -- assert.throws validator must stay synchronous; an async rewrite would change the assertion contract
        (error: unknown) =>
          error instanceof ToolError &&
          error.exit === 2 &&
          error.reason === "review-corrupt" &&
          error.message.includes(file)
      );
    } finally {
      fixture.cleanup();
    }
  }
});

const reviewKey = (session: string, review: string) =>
  `review-${crypto
    .createHash("sha256")
    .update(path.join(session, ".state", "reviews", review))
    .digest("hex")
    .slice(0, 16)}`;

const sessionRows = (
  session: string,
  hostContext?: Parameters<typeof sessionFacts>[3]
) =>
  sessionFacts(session, { records: [], lastSeq: 0 }, "complete", hostContext)
    .roundWorkload;

test("round workload counts observed calls per round window by phase key", () => {
  const f = sessionFixture({ memory: true });

  try {
    saveRound(f.session, "plan-a", 1);
    saveRound(f.session, "plan-a", 2);
    workloadCapture(
      f.session,
      "r1",
      { start: 1000, end: 1400 },
      "review-run-plan",
      [reviewRun(roundSubject(f.session, "plan-a", 1))]
    );
    workloadCapture(
      f.session,
      "l1",
      { start: 1100, end: 1110 },
      "ledger-append"
    );
    workloadCapture(f.session, "l2", { start: 1200, end: 1210 }, "lint-run");
    workloadCapture(
      f.session,
      "r2",
      { start: 5000, end: 5300 },
      "review-run-plan",
      [reviewRun(roundSubject(f.session, "plan-a", 2))]
    );
    workloadCapture(
      f.session,
      "after",
      { start: 6000, end: 6100 },
      "report-render"
    );
    const key = reviewKey(f.session, "plan-a");
    assert.deepEqual(sessionRows(f.session), [
      {
        review: key,
        kind: "plan",
        round: 1,
        calls: {
          total: 3,
          phases: [
            { key: "ledger-append", count: 1 },
            { key: "lint-run", count: 1 },
            { key: "review-run-plan", count: 1 },
          ],
        },
      },
      {
        review: key,
        kind: "plan",
        round: 2,
        calls: { total: 1, phases: [{ key: "review-run-plan", count: 1 }] },
      },
    ]);
  } finally {
    f.cleanup();
  }
});

test("round workload attributes interleaved rounds of two reviews without double counting", () => {
  const f = sessionFixture({ memory: true });

  try {
    for (const review of ["plan-a", "plan-b"]) {
      for (const round of [1, 2]) {
        saveRound(f.session, review, round);
      }
    }

    workloadCapture(
      f.session,
      "a1",
      { start: 1000, end: 1100 },
      "review-run-plan",
      [reviewRun(roundSubject(f.session, "plan-a", 1))]
    );
    workloadCapture(
      f.session,
      "b1",
      { start: 1500, end: 1600 },
      "review-run-plan",
      [reviewRun(roundSubject(f.session, "plan-b", 1))]
    );
    workloadCapture(f.session, "lint", { start: 1700, end: 1710 }, "lint-run");
    workloadCapture(
      f.session,
      "a2",
      { start: 2000, end: 2100 },
      "review-run-plan",
      [reviewRun(roundSubject(f.session, "plan-a", 2))]
    );
    workloadCapture(
      f.session,
      "b2",
      { start: 2500, end: 2600 },
      "review-run-plan",
      [reviewRun(roundSubject(f.session, "plan-b", 2))]
    );
    const rows = defined(sessionRows(f.session));
    const keyA = reviewKey(f.session, "plan-a");
    assert.deepEqual(
      rows.map((row) => [
        row.review === keyA ? "a" : "b",
        row.round,
        row.calls?.total,
      ]),
      [
        ["a", 1, 1],
        ["a", 2, 1],
        ["b", 1, 1],
        ["b", 2, 1],
      ]
    );
    assert.equal(
      rows.reduce((total, row) => total + (row.calls?.total ?? 0), 0),
      4
    );
  } finally {
    f.cleanup();
  }
});

// oxlint-disable-next-line eslint/complexity -- workload matrix covers turns, threads and sanitization; splitting would scatter the assertions
test("round workload attributes turns, threads and reviewer turns while sanitizing facts", async () => {
  // round turns: counts host responses through the fix-review-lite note
  {
    const f = sessionFixture({ memory: true });

    try {
      const review = "plan-a";
      saveRound(f.session, review, 1);
      workloadCapture(
        f.session,
        "run",
        { start: 1000, end: 1100 },
        "review-run-plan",
        [reviewRun(roundSubject(f.session, review, 1))]
      );
      workloadCapture(
        f.session,
        "fix-review-lite",
        { start: 1400, end: 1500 },
        "brief-fix-review-lite"
      );
      workloadCapture(
        f.session,
        "after",
        { start: 1800, end: 1900 },
        "report-render"
      );

      const deps = claudeHostDeps(f, {
        clock: 2000,
        main: [
          usageLine("first", 1050, 1, 1),
          usageLine("check", 1450, 2, 2),
          usageLine("outside", 1750, 3, 3),
        ],
        subagent: [usageLine("sub", 1050, 20, 20)],
      });

      const manifest = {
        ...readManifest(f.session),
        createdAt: new Date(100).toISOString(),
      };

      const records: Fold["records"] = [
        ledgerRow({
          seq: 1,
          by: "tool",
          kind: "note",
          key: "fix-review-lite:plan-a:1:1",
          at: new Date(1600).toISOString(),
          data: {},
        }),
      ];

      const facts = sessionFacts(
        f.session,
        { records, lastSeq: 1 },
        "complete",
        { manifest, host: "claude", deps }
      );

      const row = facts.roundWorkload?.[0];
      assert.deepEqual(
        [row?.calls?.total, row?.hostTokens, row?.hostTurns],
        [2, 6, 2]
      );
    } finally {
      f.cleanup();
    }
  }

  // round turns: in-window rulings and notes set the close without counting gaps
  {
    const f = sessionFixture({ memory: true });

    try {
      const review = "plan-a";
      saveRound(f.session, review, 1);
      saveRound(f.session, review, 2);
      saveRound(f.session, "plan-b", 1);
      workloadCapture(
        f.session,
        "r1",
        { start: 500, end: 800 },
        "review-run-plan",
        [reviewRun(roundSubject(f.session, review, 1))]
      );
      workloadCapture(
        f.session,
        "r2",
        { start: 1000, end: 1100 },
        "review-run-plan",
        [reviewRun(roundSubject(f.session, review, 2))]
      );
      workloadCapture(
        f.session,
        "ruling",
        { start: 1200, end: 1250 },
        "ledger-append"
      );
      workloadCapture(
        f.session,
        "check",
        { start: 1400, end: 1450 },
        "brief-fix-review-lite"
      );
      workloadCapture(f.session, "gap", { start: 1700, end: 1750 }, "lint-run");

      const main = [
        usageLine("prior", 700, 1, 1),
        ...[1100, 1250, 1500, 1700, 2100, 2300].map((at) =>
          usageLine(String(at), at, 1, 1)
        ),
      ];

      const manifest = {
        ...readManifest(f.session),
        createdAt: new Date(100).toISOString(),
      };

      const ruling = ledgerRow({
        seq: 1,
        key: "ruling",
        by: "orchestrator",
        kind: "ruling",
        data: { subject: "review:plan-a:earlier-finding" },
        at: isoTime(1250),
      });

      const note = ledgerRow({
        seq: 2,
        by: "tool",
        kind: "note",
        key: "fix-review-lite:plan-a:2:1",
        at: isoTime(1500),
        data: {},
      });

      const unrelated = ledgerRow({
        seq: 3,
        by: "tool",
        kind: "note",
        key: "unrelated",
        at: isoTime(1800),
        data: {},
      });

      const late = { ...ruling, at: isoTime(2300) };

      const read = (
        records: Fold["records"],
        host = main,
        subagent = ["malformed"]
      ) => {
        const deps = claudeHostDeps(f, { clock: 2500, main: host, subagent });

        return sessionFacts(
          f.session,
          { records, lastSeq: records.length },
          "complete",
          { manifest, host: "claude", deps }
        ).roundWorkload;
      };

      const workload = (
        row: NonNullable<ReturnType<typeof read>>[number] | undefined
      ) => [row?.calls?.total, row?.hostTurns];

      assert.deepEqual(workload(read([unrelated])?.[1]), [1, 1]);
      assert.deepEqual(workload(read([ruling, unrelated])?.[1]), [2, 2]);
      const before = read([ruling, note, unrelated])?.[1];
      assert.deepEqual(workload(before), [3, 3]);
      workloadCapture(
        f.session,
        "other",
        { start: 2000, end: 2100 },
        "review-run-plan",
        [reviewRun(roundSubject(f.session, "plan-b", 1))]
      );
      assert.deepEqual(read([ruling, note, unrelated, late])?.[1], before);
      assert.deepEqual(
        workload(
          read([ruling, note, unrelated, late], [...main, "malformed"])?.[1]
        ),
        [3, undefined]
      );
    } finally {
      f.cleanup();
    }
  }

  // observeCall and sanitizeFacts preserve wrapUp, hostThread, and turn/tool counters while rejecting malformed values
  {
    const f = sessionFixture({ memory: true });

    try {
      const thread = hostThreadOf("claude", "host-thread-1", f.session);
      const skill = path.join(f.root, "skill");
      fs.mkdirSync(skill, { recursive: true });
      writeJson(
        path.join(skill, "config.jsonc"),
        minimalConfig({ diagnostics: true })
      );
      f.deps.skillRoot = skill;
      f.caller.host = "claude";
      f.deps.env = { CLAUDE_CODE_SESSION_ID: "host-thread-1" };
      // oxlint-disable-next-line eslint/require-await -- type requires a Promise return; this mock has no awaitable work
      f.deps.delegate = reportingDelegate(async () => ({
        outcome: {
          status: "ok",
          text: "done",
          sessionId: "secret-session-1",
        },
        invocations: [
          {
            platform: "claude",
            model: "m",
            effort: "high",
            mode: "cli",
            launched: true,
            outcome: "ok",
            wrapUp: true,
            usage: {
              input: 100,
              output: 20,
              turns: 3,
              toolCalls: 5,
              toolTurns: 2,
              provenance: "session",
              models: {
                "m#high": {
                  input: 100,
                  output: 20,
                  turns: 3,
                  toolCalls: 5,
                  toolTurns: 2,
                },
              },
            },
            responses: [
              {
                role: "delegate",
                basis: "claude-assistant-message",
                coverage: "partial",
                observed: 3,
                uncachedInput: 100,
                toolCalls: 5,
                toolTurns: 2,
              },
            ],
          },
        ],
      }));

      const observer = defined(observe(f, "delegate run"));

      await observer.deps.delegate(
        "claude",
        slotRequest(f.session, "claude[0]"),
        "cli"
      );
      observer.finish({ ok: true, exit: 0, summary: "done", value: null });

      const persisted = onlyCapture(f.session);
      assert.equal(persisted["hostThread"], thread);
      assert.equal(persisted["hostId"], "host-thread-1");
      assert.doesNotMatch(JSON.stringify(persisted), /secret-session-1/u);

      const sanitized = readBack(f.session, persisted);
      assert.equal(sanitized.hostThread, thread);
      const [inv] = sanitized.invocations;
      assert.ok(inv?.usage);
      const { usage } = inv;
      assert.equal(inv.wrapUp, true);
      assert.deepEqual(
        [usage.turns, usage.toolCalls, usage.toolTurns],
        [3, 5, 2]
      );
      const modelPart = usage.models?.["m#high"];
      assert.ok(modelPart);
      assert.deepEqual(
        [modelPart.turns, modelPart.toolCalls, modelPart.toolTurns],
        [3, 5, 2]
      );
      const resp = inv.responses?.[0];
      assert.ok(resp);
      assert.deepEqual([resp.toolCalls, resp.toolTurns], [5, 2]);

      const normalized = normalizeUsage({
        input: 30,
        output: 6,
        turns: 2,
        toolCalls: 4,
        toolTurns: 2,
        models: {
          "m#bad effort": {
            input: 10,
            output: 2,
            turns: 1,
            toolCalls: 2,
            toolTurns: 1,
          },
          "m#": {
            input: 20,
            output: 4,
            turns: 1,
            toolCalls: 2,
            toolTurns: 1,
          },
        },
      });

      assert.ok(normalized);
      assert.deepEqual(
        [normalized.turns, normalized.toolCalls, normalized.toolTurns],
        [2, 4, 2]
      );
      const mergedPart = normalized.models?.["m#"];
      assert.ok(mergedPart);
      assert.deepEqual(
        [mergedPart.turns, mergedPart.toolCalls, mergedPart.toolTurns],
        [2, 4, 2]
      );

      const partialMerged = normalizeUsage({
        input: 30,
        output: 6,
        models: {
          "m#bad effort": { input: 10, output: 2, turns: 1 },
          "m#": { input: 20, output: 4 },
        },
      });

      const partialModel = partialMerged?.models?.["m#"];
      assert.ok(partialModel);
      assert.equal(partialModel.turns, undefined);

      const malformed = readBack(f.session, {
        hostThread: "/Users/dev/secret",
        invocations: [
          {
            platform: "claude",
            model: "m",
            surface: "cli",
            launched: true,
            outcome: "ok",
            wrapUp: "yes",
            usage: {
              input: 10,
              output: 2,
              turns: -1,
              toolCalls: 1.5,
              toolTurns: Number.NaN,
            },
          },
        ],
      });

      assert.equal(malformed.hostThread, undefined);
      const [badInv] = malformed.invocations;
      assert.ok(badInv?.usage);
      assert.equal(badInv.wrapUp, undefined);
      assert.equal(badInv.usage.turns, undefined);
      assert.equal(badInv.usage.toolCalls, undefined);
      assert.equal(badInv.usage.toolTurns, undefined);

      const longHex = readBack(f.session, { hostThread: "a".repeat(32) });

      assert.equal(longHex.hostThread, undefined);
    } finally {
      f.cleanup();
    }
  }

  // hostUsageOf retains userTurnsByStage, subagentCount, maxSubagentDepth, and row turn counters while rejecting invalid values
  {
    const clean = sanitizeFacts({
      ...EMPTY_RUN,
      hostUsages: [
        {
          platform: "claude",
          userTurns: 4,
          userTurnsByStage: {
            spec: 1,
            implementation: 3,
            bogus: 9,
            "plan review": -1,
          },
          subagentCount: 5,
          maxSubagentDepth: 2,
          rows: [
            {
              stage: "spec",
              role: "host",
              model: "m",
              effort: null,
              input: 10,
              output: 2,
              turns: 2,
              toolCalls: 4,
              toolTurns: 2,
            },
            {
              stage: "implementation",
              role: "subagent",
              model: "m",
              effort: "low",
              input: 20,
              output: 4,
              turns: 3,
              toolCalls: 1,
              toolTurns: 1,
              maxDepth: 2,
            },
          ],
          responses: [
            {
              stage: "spec",
              role: "host",
              agent: "host-1",
              basis: "claude-assistant-message",
              coverage: "complete",
              observed: 2,
              uncachedInput: 10,
              toolCalls: 4,
              toolTurns: 2,
            },
            {
              stage: "implementation",
              role: "subagent",
              basis: "claude-assistant-message",
              coverage: "unknown",
              toolCalls: 99,
              toolTurns: 99,
            },
          ],
        },
      ],
    });

    const hu = clean.hostUsages?.[0];
    assert.ok(hu);
    assert.equal(hu.userTurns, 4);
    assert.deepEqual(hu.userTurnsByStage, { spec: 1, implementation: 3 });
    assert.equal(hu.subagentCount, 5);
    assert.equal(hu.maxSubagentDepth, 2);
    const [host, subagent] = hu.rows ?? [];
    assert.ok(host && subagent);
    assert.deepEqual(
      [host.turns, host.toolCalls, host.toolTurns, host.maxDepth],
      [2, 4, 2, undefined]
    );
    assert.deepEqual(
      [
        subagent.turns,
        subagent.toolCalls,
        subagent.toolTurns,
        subagent.maxDepth,
      ],
      [3, 1, 1, 2]
    );
    const [hostResponse, subagentResponse] = hu.responses ?? [];
    assert.ok(hostResponse && subagentResponse);
    assert.deepEqual([hostResponse.toolCalls, hostResponse.toolTurns], [4, 2]);
    assert.deepEqual(
      [subagentResponse.toolCalls, subagentResponse.toolTurns],
      [undefined, undefined]
    );

    const invalid = sanitizeFacts({
      ...EMPTY_RUN,
      hostUsages: [
        {
          platform: "claude",
          userTurns: -1,
          userTurnsByStage: { bogus: 1, spec: "https://evil.example.com" },
          subagentCount: 1.5,
          maxSubagentDepth: -2,
          rows: [
            {
              stage: "spec",
              role: "subagent",
              model: "m",
              effort: null,
              input: 10,
              output: 2,
              turns: -1,
              toolCalls: "bad",
              toolTurns: Number.NaN,
              maxDepth: 0.5,
            },
          ],
        },
      ],
    });

    const badHu = invalid.hostUsages?.[0];
    assert.ok(badHu);
    assert.equal(badHu.userTurns, undefined);
    assert.equal(badHu.userTurnsByStage, undefined);
    assert.equal(badHu.subagentCount, undefined);
    assert.equal(badHu.maxSubagentDepth, undefined);
    const badRow = badHu.rows?.[0];
    assert.ok(badRow);
    assert.deepEqual(
      [badRow.turns, badRow.toolCalls, badRow.toolTurns, badRow.maxDepth],
      [undefined, undefined, undefined, undefined]
    );
  }

  // multi-host roundWorkload omits hostTokens and hostTurns for rounds owned by an unread host session or no host session
  {
    const f = sessionFixture({ memory: true });

    try {
      saveRound(f.session, "plan-mh", 1);
      saveRound(f.session, "plan-mh", 2);
      saveRound(f.session, "plan-mh", 3);

      const thread = hostThreadOf("claude", "host-1", f.session);

      workloadCapture(
        f.session,
        "r1",
        { start: 1000, end: 1100 },
        "review-run-plan",
        [reviewRun(roundSubject(f.session, "plan-mh", 1))],
        { host: "codex", hostThread: thread }
      );
      workloadCapture(
        f.session,
        "r2",
        { start: 2000, end: 2100 },
        "review-run-plan",
        [reviewRun(roundSubject(f.session, "plan-mh", 2))],
        { host: "claude", hostThread: thread }
      );
      workloadCapture(
        f.session,
        "r3",
        { start: 3000, end: 3100 },
        "review-run-plan",
        [reviewRun(roundSubject(f.session, "plan-mh", 3))]
      );

      const deps = claudeHostDeps(f, {
        clock: 4000,
        main: [
          usageLine("m1", 1050, 10, 1),
          usageLine("m2", 2050, 20, 2),
          usageLine("m3", 3050, 30, 3),
        ],
      });

      const rows = defined(
        sessionRows(f.session, {
          manifest: {
            ...readManifest(f.session),
            createdAt: new Date(100).toISOString(),
          },
          host: "claude",
          deps,
        })
      );

      assert.deepEqual(
        [defined(rows[0]).hostTokens, defined(rows[0]).hostTurns],
        [undefined, undefined]
      );
      assert.deepEqual(
        [defined(rows[1]).hostTokens, defined(rows[1]).hostTurns],
        [22, 1]
      );
      assert.deepEqual(
        [defined(rows[2]).hostTokens, defined(rows[2]).hostTurns],
        [undefined, undefined]
      );

      const fAmb = sessionFixture({ memory: true });

      try {
        saveRound(fAmb.session, "plan-amb", 1);
        saveRound(fAmb.session, "plan-amb", 2);
        saveRound(fAmb.session, "plan-amb", 3);
        workloadCapture(
          fAmb.session,
          "a1",
          { start: 1000, end: 1100 },
          "review-run-plan",
          [reviewRun(roundSubject(fAmb.session, "plan-amb", 1))],
          { host: "codex" }
        );
        workloadCapture(
          fAmb.session,
          "a2",
          { start: 2000, end: 2100 },
          "review-run-plan",
          [reviewRun(roundSubject(fAmb.session, "plan-amb", 2))],
          { host: "claude" }
        );
        workloadCapture(
          fAmb.session,
          "a3",
          { start: 3000, end: 3100 },
          "review-run-plan",
          [reviewRun(roundSubject(fAmb.session, "plan-amb", 3))]
        );

        const ambDeps = claudeHostDeps(fAmb, {
          clock: 4000,
          main: [
            usageLine("m1", 1050, 10, 1),
            usageLine("m2", 2050, 20, 2),
            usageLine("m3", 3050, 30, 3),
          ],
        });

        const ambRows = defined(
          sessionRows(fAmb.session, {
            manifest: {
              ...readManifest(f.session),
              createdAt: new Date(100).toISOString(),
            },
            host: "claude",
            deps: ambDeps,
          })
        );

        assert.deepEqual(
          [defined(ambRows[0]).hostTokens, defined(ambRows[0]).hostTurns],
          [undefined, undefined]
        );
        assert.deepEqual(
          [defined(ambRows[1]).hostTokens, defined(ambRows[1]).hostTurns],
          [22, 1]
        );
        // A capture with no host fields at all belongs to the rendering host when no capture holds a host thread.
        assert.deepEqual(
          [defined(ambRows[2]).hostTokens, defined(ambRows[2]).hostTurns],
          [33, 1]
        );
      } finally {
        fAmb.cleanup();
      }
    } finally {
      f.cleanup();
    }
  }

  // mid-round thread switch leaves hostTokens and hostTurns undefined even when measured thread has rows in window
  {
    const f = sessionFixture({ memory: true });

    try {
      saveRound(f.session, "plan-sw", 1);
      saveRound(f.session, "plan-sw", 2);

      const measuredThread = hostThreadOf("claude", "host-1", f.session);

      const otherThread = "0123456789abcdef";
      workloadCapture(
        f.session,
        "r1-a",
        { start: 1000, end: 1100 },
        "review-run-plan",
        [reviewRun(roundSubject(f.session, "plan-sw", 1))],
        { host: "claude", hostThread: measuredThread }
      );
      workloadCapture(
        f.session,
        "r1-b",
        { start: 1050, end: 1080 },
        "lint-run",
        [],
        {
          host: "claude",
          hostThread: otherThread,
        }
      );
      workloadCapture(
        f.session,
        "r2",
        { start: 2000, end: 2100 },
        "review-run-plan",
        [reviewRun(roundSubject(f.session, "plan-sw", 2))],
        { host: "claude", hostThread: measuredThread }
      );

      const deps = claudeHostDeps(f, {
        clock: 3000,
        main: [usageLine("m1", 1020, 10, 1), usageLine("m2", 2050, 20, 2)],
      });

      const rows = defined(
        sessionRows(f.session, {
          manifest: {
            ...readManifest(f.session),
            createdAt: new Date(100).toISOString(),
          },
          host: "claude",
          deps,
        })
      );

      assert.deepEqual(
        [defined(rows[0]).hostTokens, defined(rows[0]).hostTurns],
        [undefined, undefined]
      );
      assert.deepEqual(
        [defined(rows[1]).hostTokens, defined(rows[1]).hostTurns],
        [22, 1]
      );

      // Mixed thread-tracked session: a round missing hostThread when another capture has hostThread omits hostTokens/hostTurns.
      const fMixed = sessionFixture({ memory: true });

      try {
        saveRound(fMixed.session, "plan-mx", 1);
        saveRound(fMixed.session, "plan-mx", 2);

        const t = hostThreadOf("claude", "host-1", fMixed.session);

        workloadCapture(
          fMixed.session,
          "r1",
          { start: 1000, end: 1100 },
          "review-run-plan",
          [reviewRun(roundSubject(fMixed.session, "plan-mx", 1))],
          { host: "claude" }
        );
        workloadCapture(
          fMixed.session,
          "r2",
          { start: 2000, end: 2100 },
          "review-run-plan",
          [reviewRun(roundSubject(fMixed.session, "plan-mx", 2))],
          { host: "claude", hostThread: t }
        );

        const mixedDeps = claudeHostDeps(fMixed, {
          clock: 3000,
          main: [usageLine("m1", 1050, 10, 1), usageLine("m2", 2050, 20, 2)],
        });

        const mixedRows = defined(
          sessionRows(fMixed.session, {
            manifest: {
              ...readManifest(f.session),
              createdAt: new Date(100).toISOString(),
            },
            host: "claude",
            deps: mixedDeps,
          })
        );

        assert.deepEqual(
          [defined(mixedRows[0]).hostTokens, defined(mixedRows[0]).hostTurns],
          [undefined, undefined]
        );
        assert.deepEqual(
          [defined(mixedRows[1]).hostTokens, defined(mixedRows[1]).hostTurns],
          [22, 1]
        );
      } finally {
        fMixed.cleanup();
      }
    } finally {
      f.cleanup();
    }
  }

  // multi-generation reviewerTurns excludes superseded generations and omits native-only or zero-launch rounds
  {
    const f = sessionFixture({ memory: true });

    try {
      saveReviewedRound({
        session: f.session,
        review: "plan-rev",
        round: 1,
        generation: 1,
        roster: [
          rosterSlot("claude[0]", "claude"),
          rosterSlot("copilot[0]", "copilot", { reserve: true }),
        ],
        outcomes: [
          {
            slot: "claude[0]",
            state: "done",
            responder: {
              slot: "claude[0]",
              platform: "claude",
              model: "m",
              native: false,
            },
          },
        ],
      });
      saveReviewedRound({
        session: f.session,
        review: "plan-rev",
        round: 1,
        generation: 2,
        roster: [
          rosterSlot("claude[0]", "claude"),
          rosterSlot("copilot[0]", "copilot", { reserve: true }),
        ],
        outcomes: [
          {
            slot: "claude[0]",
            state: "done",
            responder: {
              slot: "claude[0]",
              platform: "claude",
              model: "m",
              native: false,
            },
          },
        ],
      });
      saveReviewedRound({
        session: f.session,
        review: "plan-rev",
        round: 2,
        generation: 1,
        roster: [rosterSlot("codex[0]", "codex", { native: true })],
        outcomes: [{ slot: "codex[0]", state: "native" }],
      });
      saveReviewedRound({
        session: f.session,
        review: "plan-rev",
        round: 3,
        generation: 1,
        roster: [rosterSlot("claude[0]", "claude")],
        outcomes: [],
      });
      const g1 = roundSubject(f.session, "plan-rev", 1, 1);
      const g2 = roundSubject(f.session, "plan-rev", 1, 2);
      workloadCapture(
        f.session,
        "r1-g1",
        { start: 1000, end: 1200 },
        "review-run-plan",
        [{ ...reviewRun(g1), usage: { input: 10, output: 1, turns: 5 } }]
      );
      workloadCapture(
        f.session,
        "r1-g2",
        { start: 1300, end: 1500 },
        "review-run-plan",
        [
          { ...reviewRun(g2), usage: { input: 10, output: 1, turns: 3 } },
          {
            ...reviewRun(g2),
            slot: "copilot[0]",
            targetSlot: "claude[0]",
            usage: { input: 10, output: 1, turns: 2 },
          },
        ]
      );

      const facts = sessionFacts(
        f.session,
        { records: [], lastSeq: 0 },
        "complete"
      );

      const [first, second, third] = facts.roundWorkload ?? [];
      assert.ok(first && second && third);
      assert.equal(first.reviewerTurns, 5);
      assert.equal(first.reviewerTurnsUnmeasured, undefined);
      assert.equal(second.reviewerTurns, undefined);
      // NOTE: round 2 holds one native slot and no launch, which is one unmeasured unit
      assert.equal(second.reviewerTurnsUnmeasured, 1);
      assert.equal(third.reviewerTurns, undefined);
      assert.equal(third.reviewerTurnsUnmeasured, undefined);
      assert.equal(sanitizeFacts(facts).roundWorkload?.[0]?.reviewerTurns, 5);
    } finally {
      f.cleanup();
    }
  }

  // mixed native and CLI round marks one unmeasured native unit and uses complete non-stdout DelegateResponse fallback
  {
    const f = sessionFixture({ memory: true });

    try {
      saveReviewedRound({
        session: f.session,
        review: "code-mix",
        round: 1,
        generation: 1,
        roster: [
          rosterSlot("claude[0]", "claude"),
          rosterSlot("codex[0]", "codex", { native: true }),
        ],
        outcomes: [
          {
            slot: "claude[0]",
            state: "done",
            responder: {
              slot: "claude[0]",
              platform: "claude",
              model: "m",
              native: false,
            },
          },
          { slot: "codex[0]", state: "native" },
        ],
      });
      saveReviewedRound({
        session: f.session,
        review: "code-mix",
        round: 2,
        generation: 1,
        roster: [rosterSlot("claude[0]", "claude")],
        outcomes: [
          {
            slot: "claude[0]",
            state: "done",
            responder: {
              slot: "claude[0]",
              platform: "claude",
              model: "m",
              native: false,
            },
          },
        ],
      });
      const s1 = roundSubject(f.session, "code-mix", 1, 1);
      const s2 = roundSubject(f.session, "code-mix", 2, 1);
      workloadCapture(
        f.session,
        "r1",
        { start: 1000, end: 1200 },
        "review-run-code",
        [{ ...reviewRun(s1), usage: { input: 10, output: 1, turns: 4 } }]
      );
      workloadCapture(
        f.session,
        "r2",
        { start: 2000, end: 2200 },
        "review-run-code",
        [
          {
            ...reviewRun(s2),
            usage: { input: 10, output: 1 },
            responses: [
              {
                stage: "code review",
                role: "delegate",
                agent: "delegate-0123456789abcdef",
                basis: "claude-assistant-message",
                coverage: "complete",
                observed: 6,
              },
              {
                stage: "code review",
                role: "subagent",
                agent: "delegate-child-0123456789abcdef",
                basis: "claude-assistant-message",
                coverage: "complete",
                observed: 9,
              },
            ],
          },
        ]
      );

      const facts = sessionFacts(
        f.session,
        { records: [], lastSeq: 0 },
        "complete"
      );

      const [first, second] = facts.roundWorkload ?? [];
      assert.ok(first && second);
      assert.equal(first.reviewerTurns, 4);
      assert.equal(first.reviewerTurnsUnmeasured, 1);
      assert.equal(second.reviewerTurns, 6);
      assert.equal(second.reviewerTurnsUnmeasured, undefined);
    } finally {
      f.cleanup();
    }
  }
});

const done = (slot: string, platform: string) => ({
  slot,
  state: "done",
  responder: { slot, platform, model: "m", native: false },
});

test("reviewer units count each unmeasured launch and native slot beside the measured turns", () => {
  const f = sessionFixture({ memory: true });

  try {
    // round 1: claude has one measured and one unmeasured launch, codex one unmeasured launch, gemini no launch
    saveReviewedRound({
      session: f.session,
      review: "code-unit",
      round: 1,
      generation: 1,
      roster: [
        rosterSlot("claude[0]", "claude"),
        rosterSlot("codex[0]", "codex"),
        rosterSlot("gemini[0]", "gemini"),
      ],
      outcomes: [
        done("claude[0]", "claude"),
        done("codex[0]", "codex"),
        done("gemini[0]", "gemini"),
      ],
    });
    // round 2: a native slot with one measured CLI launch
    saveReviewedRound({
      session: f.session,
      review: "code-unit",
      round: 2,
      generation: 1,
      roster: [rosterSlot("codex[0]", "codex", { native: true })],
      outcomes: [{ slot: "codex[0]", state: "native" }],
    });
    // round 3: one CLI launch without a turn count
    saveReviewedRound({
      session: f.session,
      review: "code-unit",
      round: 3,
      generation: 1,
      roster: [rosterSlot("claude[0]", "claude")],
      outcomes: [done("claude[0]", "claude")],
    });

    const subjectOf = (round: number) =>
      roundSubject(f.session, "code-unit", round, 1);

    workloadCapture(
      f.session,
      "unit-1",
      { start: 1000, end: 1200 },
      "review-run-code",
      [
        {
          ...reviewRun(subjectOf(1)),
          usage: { input: 10, output: 1, turns: 5 },
        },
        {
          ...reviewRun(subjectOf(1)),
          attempt: 2,
          usage: { input: 10, output: 1 },
        },
        {
          ...reviewRun(subjectOf(1)),
          slot: "codex[0]",
          platform: "codex",
          usage: { input: 10, output: 1 },
        },
      ]
    );
    workloadCapture(
      f.session,
      "unit-2",
      { start: 2000, end: 2200 },
      "review-run-code",
      [
        {
          ...reviewRun(subjectOf(2)),
          slot: "codex[0]",
          platform: "codex",
          usage: { input: 10, output: 1, turns: 4 },
        },
      ]
    );
    workloadCapture(
      f.session,
      "unit-3",
      { start: 3000, end: 3200 },
      "review-run-code",
      [{ ...reviewRun(subjectOf(3)), usage: { input: 10, output: 1 } }]
    );

    const facts = sessionFacts(
      f.session,
      { records: [], lastSeq: 0 },
      "complete"
    );

    const rowOf = (round: number) =>
      defined(facts.roundWorkload?.find((row) => row.round === round));

    assert.equal(rowOf(1).reviewerTurns, 5);
    assert.equal(rowOf(1).reviewerTurnsUnmeasured, 2);
    assert.equal(rowOf(2).reviewerTurns, 4);
    assert.equal(rowOf(2).reviewerTurnsUnmeasured, 1);
    assert.equal(rowOf(3).reviewerTurns, undefined);
    assert.equal(rowOf(3).reviewerTurnsUnmeasured, 1);
    assert.equal(
      sanitizeFacts(facts).roundWorkload?.find((row) => row.round === 3)
        ?.reviewerTurnsUnmeasured,
      1
    );
  } finally {
    f.cleanup();
  }
});

test("review facts count the findings by severity and by each ruling", () => {
  const f = sessionFixture({ memory: true });

  try {
    saveReviewedRound({
      session: f.session,
      review: "review-alpha",
      round: 1,
      roster: [rosterSlot("claude[0]", "claude")],
      outcomes: doneOutcomes,
      findings: [
        finding("F001", { severity: "MUST" }),
        finding("F002"),
        finding("F003"),
        finding("F004", { severity: "CONSIDER" }),
        finding("F005", { severity: "CONSIDER" }),
      ],
    });

    const [review] = sessionFacts(
      f.session,
      choiceFold(
        choiceRuling(1, "review:review-alpha:F001", "accepted"),
        choiceRuling(2, "review:review-alpha:F002", "rejected"),
        choiceRuling(3, "review:review-alpha:F003", "duplicate"),
        choiceRuling(4, "review:review-alpha:F004", "deferred")
      ),
      "pass"
    ).reviews;

    const { raised, accepted, rejected, duplicate, deferred, open } =
      defined(review);

    assert.deepEqual(
      { raised, accepted, rejected, duplicate, deferred, open },
      {
        raised: { MUST: 1, SHOULD: 2, CONSIDER: 2 },
        accepted: 1,
        rejected: 1,
        duplicate: 1,
        deferred: 1,
        open: 1,
      }
    );
  } finally {
    f.cleanup();
  }
});

const ruled = (seq: number, id: string, ruling: string) =>
  choiceRuling(seq, `review:review-alpha:${id}`, ruling);

test("a re-raise counts only when the earlier finding was rejected", () => {
  const f = sessionFixture({ memory: true });

  try {
    saveReviewedRound({
      session: f.session,
      review: "review-alpha",
      round: 1,
      roster: [rosterSlot("claude[0]", "claude")],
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
      ],
      findings: [finding("F001"), finding("F002"), finding("F003")],
    });
    saveReviewedRound({
      session: f.session,
      review: "review-alpha",
      round: 2,
      roster: [rosterSlot("claude[0]", "claude")],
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
      ],
      findings: [
        finding("F004", { recurrence: { of: "F001" } }),
        finding("F005", { unresolved: { of: "F002" } }),
        finding("F006", { unresolved: { of: "F003" } }),
      ],
    });

    const reviewsOf = (...records: ReturnType<typeof ruled>[]) =>
      sessionFacts(f.session, choiceFold(...records), "pass").reviews.find(
        (row) => row.round === 2
      );

    // A rejected finding that reappears as `unresolved.of` or `recurrence.of` is a re-raise; accepted and unruled findings are not.
    const settled = defined(
      reviewsOf(
        ruled(1, "F001", "rejected"),
        ruled(2, "F002", "accepted"),
        ruled(3, "F003", "rejected"),
        ruled(4, "F001", "accepted")
      )
    );

    assert.deepEqual(settled.reraised, ["F003"]);
    assert.equal(settled.recurring, 3);

    assert.deepEqual(
      defined(
        reviewsOf(ruled(1, "F001", "rejected"), ruled(2, "F002", "rejected"))
      ).reraised,
      ["F001", "F002"]
    );
    assert.equal(defined(reviewsOf()).reraised, undefined);
  } finally {
    f.cleanup();
  }
});

test("review choices count the latest fix choice per finding and list every step-back in ledger order without a findings file", () => {
  const fixture = sessionFixture({ memory: true });

  try {
    const alpha = "review-alpha";

    saveReviewedRound({
      session: fixture.session,
      review: alpha,
      round: 1,
      cap: 3,
      roster: [rosterSlot("claude[0]", "claude")],
      outcomes: doneOutcomes,
      findings: [causeFinding("R1-F001", "original")],
    });

    const accepted = (seq: number, id: string, fix?: string) =>
      choiceRuling(
        seq,
        `review:${alpha}:${id}`,
        "accepted",
        fix === undefined ? {} : { fix }
      );

    const facts = sessionFacts(
      fixture.session,
      choiceFold(
        accepted(1, "R1-F001", "proposed"),
        accepted(2, "R1-F002", "alternative: the proposal edits a shared type"),
        accepted(3, "R1-F003", "proposed"),
        accepted(4, "R1-F003", "alternative: later evidence"),
        accepted(5, "R1-F004", "proposed"),
        choiceRuling(6, `review:${alpha}:R1-F004`, "rejected"),
        accepted(7, "R1-F005"),
        choiceRuling(8, `review:${alpha}:R1-F006`, "deferred"),
        choiceRuling(9, `step-back:${alpha}:2`, "patch"),
        choiceRuling(10, "step-back:review-beta:3", "user"),
        choiceRuling(11, `step-back:${alpha}:1`, "rewrite"),
        choiceRuling(12, `step-back:${alpha}:2`, "patch")
      ),
      "pass"
    );

    const alphaKey = defined(defined(facts.reviews[0]).phase);
    const betaKey = defined(facts.reviewChoices?.[1]).phase;

    assert.match(betaKey, /^review-[a-f0-9]{16}$/u);
    assert.notEqual(betaKey, alphaKey);

    assert.deepEqual(facts.reviewChoices, [
      {
        phase: alphaKey,
        proposed: 1,
        alternative: 2,
        stepBacks: [
          { round: 2, outcome: "patch" },
          { round: 1, outcome: "rewrite" },
          { round: 2, outcome: "patch" },
        ],
      },
      {
        phase: betaKey,
        proposed: 0,
        alternative: 0,
        stepBacks: [{ round: 3, outcome: "user" }],
      },
    ]);

    assert.match(
      fs.readFileSync(
        writeDiagnosticsPair(fixture.session, [facts]).path,
        "utf-8"
      ),
      /- Fix choices: [a-z ]*review: 1 proposed, 2 alternative\n- Step-backs: [a-z ]*review: R2 patch, R1 rewrite, R2 patch/u
    );
  } finally {
    fixture.cleanup();
  }
});

test("a ledger without a fix choice or step-back builds no review choices", () => {
  const fixture = sessionFixture({ memory: true });

  try {
    const facts = sessionFacts(
      fixture.session,
      choiceFold(
        choiceRuling(1, "review:review-alpha:R1-F001", "accepted"),
        choiceRuling(2, "review:review-alpha:R1-F002", "rejected"),
        choiceRuling(3, "verification:review-alpha", "accepted", {
          fix: "proposed",
        })
      ),
      "pass"
    );

    assert.equal("reviewChoices" in facts, false);
  } finally {
    fixture.cleanup();
  }
});

test("diagnostics render reads review choices only while diagnostics are enabled", async () => {
  for (const enabled of [false, true]) {
    const f = sessionFixture({ memory: true });

    try {
      const skill = path.join(f.root, "skill");
      fs.mkdirSync(skill);
      fs.writeFileSync(
        path.join(skill, "config.jsonc"),
        JSON.stringify(minimalConfig({ diagnostics: enabled }))
      );
      f.deps.skillRoot = skill;

      for (const [name, data] of [
        [
          "fix",
          {
            subject: "review:review-alpha:R1-F001",
            ruling: "accepted",
            rationale: "Checked against the source.",
            fix: "proposed",
          },
        ],
        [
          "step-back",
          {
            subject: "step-back:review-alpha:2",
            ruling: "patch",
            rationale: "The cause is local.",
          },
        ],
      ] as const) {
        const file = path.join(f.root, `${name}.json`);

        fs.writeFileSync(
          file,
          JSON.stringify({
            kind: "ruling",
            by: "orchestrator",
            key: `choice-${name}`,
            data,
          })
        );

        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential appends build the ledger the render reads
        await expectCall(f, 0, ["ledger", "append", file]);
      }

      const diagnostics = path.join(f.session, "diagnostics.md");

      // oxlint-disable-next-line eslint/no-await-in-loop -- each iteration observes its own fixture
      await expectCall(f, 0, ["diagnostics", "render"]);

      if (enabled) {
        assert.match(
          fs.readFileSync(diagnostics, "utf-8"),
          /- Fix choices: .*1 proposed, 0 alternative\n- Step-backs: .*R2 patch/u
        );
      } else {
        assert.equal(fs.existsSync(diagnostics), false);
      }
    } finally {
      f.cleanup();
    }
  }
});

test("review facts record fix-induced counts and invocations record their review round", () => {
  const f = sessionFixture({ memory: true });

  try {
    const review = "plan-a";
    const roster = [rosterSlot("claude[0]", "claude")];

    saveReviewedRound({
      session: f.session,
      review,
      round: 1,
      roster,
      outcomes: doneOutcomes,
      findings: [
        causeFinding("R1-F001", "fix-induced"),
        causeFinding("R1-F002", "fix-induced"),
        causeFinding("R1-F003", "original"),
      ],
    });
    saveReviewedRound({
      session: f.session,
      review,
      round: 2,
      roster,
      outcomes: doneOutcomes,
      findings: [causeFinding("R2-F001", "original")],
    });

    const subjects = [
      roundSubject(f.session, review, 1),
      roundSubject(f.session, review, 2),
    ];

    workloadCapture(
      f.session,
      "r1",
      { start: 1000, end: 1100 },
      "review-run-plan",
      [reviewRun(defined(subjects[0]))]
    );
    workloadCapture(
      f.session,
      "r2",
      { start: 2000, end: 2100 },
      "review-run-plan",
      [reviewRun(defined(subjects[1]))]
    );
    workloadCapture(f.session, "lint", { start: 3000, end: 3100 }, "lint-run", [
      reviewRun("a".repeat(16)),
    ]);

    const facts = sessionFacts(
      f.session,
      { records: [], lastSeq: 0 },
      "complete"
    );

    assert.deepEqual(
      facts.reviews.map((r) => [r.round, r.fixInduced]),
      [
        [1, 2],
        [2, undefined],
      ]
    );
    assert.deepEqual(
      facts.invocations
        .map((i) => i.reviewRound)
        .filter((round) => round !== undefined)
        .toSorted((a, b) => a - b),
      [1, 2]
    );
    // Only the non-review launch lacks a round, so an absent round never reads as round 0.
    assert.deepEqual(
      facts.invocations
        .filter((i) => i.reviewRound === undefined)
        .map((i) => i.phase),
      ["lint-run"]
    );
  } finally {
    f.cleanup();
  }
});

test("a superseded generation's launches record the round of their review", () => {
  const f = sessionFixture({ memory: true });

  try {
    saveRound(f.session, "plan-a", 3, { metadata: { generation: 2 } });
    workloadCapture(
      f.session,
      "old",
      { start: 1000, end: 1100 },
      "review-run-plan",
      [reviewRun(roundSubject(f.session, "plan-a", 3, 1))]
    );
    workloadCapture(
      f.session,
      "new",
      { start: 2000, end: 2100 },
      "review-run-plan",
      [reviewRun(roundSubject(f.session, "plan-a", 3, 2))]
    );

    const facts = sessionFacts(
      f.session,
      { records: [], lastSeq: 0 },
      "complete"
    );

    assert.deepEqual(
      facts.invocations.map((i) => [i.superseded === true, i.reviewRound]),
      [
        [true, 3],
        [false, 3],
      ]
    );
  } finally {
    f.cleanup();
  }
});

test("a slot file of an earlier generation and a findings file with another shape count as corrupt", () => {
  const f = sessionFixture({ memory: true });

  try {
    saveReviewedRound({
      session: f.session,
      review: "code-alpha",
      round: 1,
      generation: 2,
      roster: [],
      outcomes: [],
    });

    const roundDir = roundDirectory(f.session, "code-alpha", 1);

    const corrupt = () =>
      sessionFacts(f.session, { records: [], lastSeq: 0 }, "complete")
        .collection?.corrupt ?? 0;

    const before = corrupt();
    writeJson(path.join(roundDir, "gen-1", "slots", "codex[0].json"), {
      state: "done",
    });
    assert.equal(corrupt(), before + 1);
    writeJson(path.join(roundDir, "findings.json"), null);
    assert.equal(corrupt(), before + 2);
  } finally {
    f.cleanup();
  }
});
