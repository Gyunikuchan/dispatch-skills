import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { isRecord } from "../../../skills/dispatch/scripts/lib/json.ts";
import {
  readCaptures,
  hostThreadOf,
} from "../../../skills/dispatch/scripts/toolkit/capture-store.ts";
import { sanitizeFacts } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-facts.ts";
import { launchDigest } from "../../../skills/dispatch/scripts/toolkit/domain/dispatch-role.ts";
import type { Handler } from "../../../skills/dispatch/scripts/toolkit/handler.ts";
import { recoveryTargetHash } from "../../../skills/dispatch/scripts/toolkit/review-state.ts";
import { observe } from "../../helpers/call-context.ts";
import { defined } from "../../helpers/guards.ts";
import { reportingDelegate } from "../../helpers/reporting-delegate.ts";
import { EMPTY_RUN } from "../../helpers/run-facts.ts";
import { expectCall } from "../../helpers/session-call.ts";
import { sessionFacts } from "../../helpers/session-facts.ts";
import { sessionFixture } from "../../helpers/session-world.ts";
import { slotRequest } from "../../helpers/slot-request.ts";
import { saveReviewedRound, rosterSlot } from "./helpers/diagnosed-round.ts";
import {
  captureBodies,
  readBack,
  onlyCapture,
  launchesOf,
  roundSubject,
  diagnosedSession,
} from "./helpers/diagnosed-session.ts";
import {
  captureRuns,
  clearCaptures,
  dropDocs,
  failCaptureWrites,
  fanOutcomes,
  listCaptures,
  writeCapture,
  captureBody,
} from "./helpers/session.ts";

test("a capture keeps the configured effort and billing evidence of a Copilot launch", async () => {
  const f = diagnosedSession();

  f.deps.delegate = reportingDelegate(() => ({
    outcome: { status: "ok", text: "answer", sessionId: null },
    invocations: [
      {
        platform: "copilot",
        model: "custom/model",
        mode: "cli",
        effort: null,
        configuredEffort: "high",
        launched: true,
        outcome: "ok",
        usage: {
          input: 10,
          output: 2,
          provenance: "session",
          evidence: {
            tokens: "complete",
            lineage: "unknown",
            actor: "complete",
            billing: {
              coverage: "partial",
              totalNanoAiu: 50,
              statuses: ["pending"],
              multipliers: [2],
            },
          },
        },
      },
    ],
  }));

  const observer = defined(observe(f, "delegate run"));

  await observer.deps.delegate(
    "copilot",
    slotRequest(f.session, "copilot[0]", { effort: "high" }),
    "cli"
  );

  const [row] = sessionFacts(
    f.session,
    { records: [], lastSeq: 0 },
    "complete"
  ).invocations;

  assert.equal(row?.configuredEffort, "high");
  assert.equal(row.usage?.evidence?.billing.totalNanoAiu, 50);
});

test("a native reserve replaces the settings of its primary in the capture, and each prompt is a launch", async () => {
  const f = diagnosedSession();

  f.caller.host = "copilot";

  const input = {
    dir: path.join(
      f.session,
      ".state",
      "reviews",
      "code-alpha",
      "round-1",
      "gen-1"
    ),
    slots: [
      {
        ...rosterSlot("copilot[0]", "copilot", {
          native: true,
          model: "primary",
        }),
        effort: "high",
      },
      rosterSlot("copilot[1]", "copilot", {
        native: true,
        reserve: true,
        model: "reserve",
      }),
    ],
    prompt: "question",
    validate: (value: string) => ({ ok: true as const, text: value }),
    sessionRoot: f.session,
  };

  const observer = defined(observe(f, "review run"));

  const first = await fanOutcomes(input, observer);
  const pending = first.find((r) => r.state === "native");
  assert.ok(pending?.state === "native");

  const second = await fanOutcomes(
    {
      ...input,
      nativeFailures: [
        {
          attempt: pending.attempt,
          reason: "unavailable",
          reasonHash: "synthetic",
        },
      ],
    },
    observer
  );

  const replacement = second.find((r) => r.state === "native");
  assert.ok(replacement?.state === "native");

  assert.deepEqual(
    launchesOf(onlyCapture(f.session))
      ?.map((launch) => launch.file)
      .toSorted(),
    [pending, replacement]
      .map((outcome) =>
        launchDigest(
          path.relative(f.session, outcome.promptPath).split(path.sep).join("/")
        )
      )
      .toSorted()
  );
  assert.deepEqual(
    sessionFacts(
      f.session,
      { records: [], lastSeq: 0 },
      "complete"
    ).invocations.map((row) => [row.surface, row.model, row.effort]),
    [["native", "reserve", undefined]]
  );
});

test("a saved native slot overrides the captured settings and takes the state and attempt of a matching capture only", () => {
  const primary = {
    ...rosterSlot("copilot[0]", "copilot", { native: true, model: "primary" }),
    effort: "high",
  };

  const reserve = rosterSlot("copilot[1]", "copilot", {
    native: true,
    reserve: true,
    model: "reserve",
  });

  const pendingReserve = {
    slot: primary.slot,
    state: "native",
    platform: "copilot",
    model: "reserve",
  };

  const doneBy = (model: string, settings: { effort?: string } = {}) => ({
    slot: primary.slot,
    state: "done",
    responder: {
      slot: reserve.slot,
      platform: "copilot",
      model,
      native: true,
      ...settings,
    },
  });

  const failedPrimary = {
    model: "primary",
    effort: "high",
    nativeState: "failed",
    attempt: 1,
  };

  for (const { title, captured, saved, expected } of [
    {
      title: "a pending replacement beside the failed primary",
      captured: failedPrimary,
      saved: pendingReserve,
      expected: ["reserve", undefined, "pending", undefined],
    },
    {
      title: "a pending replacement whose capture already failed",
      captured: { model: "reserve", nativeState: "failed", attempt: 2 },
      saved: pendingReserve,
      expected: ["reserve", undefined, "failed", 2],
    },
    {
      title: "a replacement that answered",
      captured: failedPrimary,
      saved: doneBy("reserve"),
      expected: ["reserve", undefined, "completed", undefined],
    },
    {
      title: "the captured actor answered",
      captured: failedPrimary,
      saved: doneBy("primary", { effort: "high" }),
      expected: ["primary", "high", "completed", 1],
    },
  ]) {
    const f = sessionFixture({ memory: true });

    captureRuns(f.session, [
      {
        subject: roundSubject(f.session, "code-alpha", 1),
        slot: primary.slot,
        surface: "native",
        platform: "copilot",
        launched: false,
        outcome: "native-failed",
        ...captured,
      },
    ]);
    saveReviewedRound({
      session: f.session,
      review: "code-alpha",
      round: 1,
      roster: [primary, reserve],
      outcomes: [saved],
    });

    assert.deepEqual(
      sessionFacts(
        f.session,
        { records: [], lastSeq: 0 },
        "complete"
      ).invocations.map((row) => [
        row.model,
        row.effort,
        row.nativeState,
        row.attempt,
      ]),
      [expected],
      title
    );
  }
});

test("a failed native slot is one row that keeps its captured settings after a roster change", async () => {
  const f = diagnosedSession();

  f.caller.host = "copilot";

  const slot = {
    ...rosterSlot("copilot[0]", "copilot", { native: true, model: "m" }),
    effort: "high",
  };

  const input = {
    dir: path.join(
      f.session,
      ".state",
      "reviews",
      "code-failed",
      "round-1",
      "gen-1"
    ),
    slots: [slot],
    prompt: "question",
    validate: (value: string) => ({ ok: true as const, text: value }),
    sessionRoot: f.session,
  };

  const observer = defined(observe(f, "review run"));

  const first = await fanOutcomes(input, observer);
  const launched = first.find((row) => row.state === "native");
  assert.ok(launched?.state === "native");

  const second = await fanOutcomes(
    {
      ...input,
      nativeFailures: [
        {
          attempt: launched.attempt,
          reason: "unavailable",
          reasonHash: "failed",
        },
      ],
    },
    observer
  );

  const changed = { ...slot, model: "changed", effort: "low" };
  const failed = defined(second.find((row) => row.slot === slot.slot));
  assert.equal(failed.state, "failed");

  saveReviewedRound({
    session: f.session,
    review: "code-failed",
    round: 1,
    roster: [changed],
    outcomes: [failed],
  });

  assert.deepEqual(
    sessionFacts(
      f.session,
      { records: [], lastSeq: 0 },
      "complete"
    ).invocations.map((row) => [
      row.surface,
      row.platform,
      row.model,
      row.effort,
      row.nativeState,
      row.outcome,
    ]),
    [["native", "copilot", "m", "high", "failed", "native-failed"]]
  );
});

test("a saved invalid native reply stays terminal until its corrected reply completes", async (t) => {
  const f = diagnosedSession();

  f.caller.host = "copilot";

  const primary = {
    ...rosterSlot("copilot[0]", "copilot", {
      native: true,
      model: "saved-model",
    }),
    effort: "high",
  };

  const review = "code-invalid-saved";

  const dir = path.join(
    f.session,
    ".state",
    "reviews",
    review,
    "round-1",
    "gen-1"
  );

  const input = {
    dir,
    slots: [primary],
    prompt: "question",
    validate: (value: string) => ({ ok: true as const, text: value }),
    sessionRoot: f.session,
  };

  const observer = defined(observe(f, "review run"));

  const fanOutResult4 = await fanOutcomes(input, observer);

  const launched = fanOutResult4.find((row) => row.state === "native");

  assert.ok(launched?.state === "native");
  fs.writeFileSync(launched.replyPath, "invalid reply");

  const fanOutResult5 = await fanOutcomes(
    {
      ...input,
      validate: () => ({
        ok: false as const,
        cls: "refusal" as const,
        reason: "invalid reply",
      }),
    },
    observer
  );

  const invalid = fanOutResult5.find((row) => row.slot === primary.slot);

  assert.ok(invalid?.state === "native");
  assert.equal(invalid.error, "invalid reply");
  saveReviewedRound({
    session: f.session,
    review,
    round: 1,
    roster: [primary],
    outcomes: [invalid],
  });

  const row = defined(
    sessionFacts(
      f.session,
      { records: [], lastSeq: 0 },
      "complete"
    ).invocations.find((invocation) => invocation.surface === "native")
  );

  assert.deepEqual(
    [row.model, row.effort, row.nativeState, row.outcome],
    ["saved-model", "high", "invalid", "native-invalid"]
  );

  fs.writeFileSync(launched.replyPath, "corrected reply");
  const nativeSlotPath = path.join(dir, "slots", `${primary.slot}.json`);
  const rename = fs.renameSync;

  const interruptedSave = Object.assign(new Error("interrupted done save"), {
    code: "EIO",
  });

  const interruptedRename = t.mock.method(
    fs,
    "renameSync",
    (from: fs.PathLike, to: fs.PathLike) => {
      if (to === nativeSlotPath) {
        throw interruptedSave;
      }

      rename(from, to);
    }
  );

  try {
    await assert.rejects(
      fanOutcomes(input, observer),
      /interrupted done save/u
    );
  } finally {
    interruptedRename.mock.restore();
  }

  observer.finish({
    ok: false,
    reason: "native-pending",
    summary: "interrupted",
    value: null,
  });
  saveReviewedRound({
    session: f.session,
    review,
    round: 1,
    roster: [primary],
    outcomes: [invalid],
  });

  const interrupted = defined(
    sessionFacts(
      f.session,
      { records: [], lastSeq: 0 },
      "complete"
    ).invocations.find((invocation) => invocation.surface === "native")
  );

  assert.deepEqual(
    [
      interrupted.model,
      interrupted.effort,
      interrupted.nativeState,
      interrupted.outcome,
    ],
    ["saved-model", "high", "completed", "ok"]
  );
});

test("a native slot replaced after an interruption stays failed with its saved settings", async () => {
  const f = diagnosedSession();
  f.caller.host = "copilot";

  const original = {
    ...rosterSlot("copilot[0]", "copilot", {
      native: true,
      model: "saved-model",
    }),
    effort: "high",
  };

  const replacement = {
    ...rosterSlot("copilot[1]", "copilot", {
      native: true,
      model: "replacement-model",
    }),
  };

  const review = "code-interrupted-fallback";

  const dir = path.join(
    f.session,
    ".state",
    "reviews",
    review,
    "round-1",
    "gen-1"
  );

  const input = {
    dir,
    slots: [original],
    prompt: "question",
    validate: (value: string) => ({ ok: true as const, text: value }),
    sessionRoot: f.session,
  };

  const observer = defined(observe(f, "review run"));

  const fanOutResult6 = await fanOutcomes(input, observer);

  const launched = fanOutResult6.find((row) => row.state === "native");

  assert.ok(launched?.state === "native");

  const next = await fanOutcomes(
    {
      ...input,
      slots: [replacement],
      nativeFailures: [
        {
          attempt: launched.attempt,
          reason: "interrupted",
          reasonHash: "interrupted",
        },
      ],
    },
    observer
  );

  const savedPath = path.join(dir, "slots", `${original.slot}.json`);
  const marked: unknown = JSON.parse(fs.readFileSync(savedPath, "utf-8"));
  assert.ok(isRecord(marked));
  const { slot: savedSlot, state, failure } = marked;
  assert.equal(savedSlot, original.slot);
  assert.ok(typeof state === "string");
  assert.deepEqual(failure, {
    cls: "refusal",
    reason: "refusal: interrupted",
  });

  const newPending = defined(next.find((row) => row.slot === replacement.slot));

  observer.finish({
    ok: false,
    reason: "native-pending",
    summary: "fallback interrupted",
    value: null,
  });

  const changedOriginal = {
    ...original,
    model: "changed-roster-model",
    effort: "low",
  };

  saveReviewedRound({
    session: f.session,
    review,
    round: 1,
    roster: [changedOriginal, replacement],
    outcomes: [{ ...marked, slot: savedSlot, state }, newPending],
  });

  const row = defined(
    sessionFacts(
      f.session,
      { records: [], lastSeq: 0 },
      "complete"
    ).invocations.find(
      (invocation) =>
        invocation.surface === "native" && invocation.slot === original.slot
    )
  );

  assert.deepEqual(
    [row.model, row.effort, row.nativeState, row.outcome],
    ["saved-model", "high", "failed", "native-failed"]
  );
});

test("recovery offers a stored capture only up to 128 KiB of UTF-8 bytes", () => {
  const f = diagnosedSession();

  const target = { base: "a".repeat(40), head: "b".repeat(40) };

  const actual = {
    review: "code-integration" as const,
    target,
    round: 2,
    generation: 1,
  };

  const ref = defined(
    defined(observe(f, "status show")).finish({
      ok: true,
      summary: "ok",
      value: { next: "review", reason: "round-pending" },
      recoverySelection: {
        review: actual.review,
        targetHash: recoveryTargetHash(target),
        round: 2,
        generation: 1,
      },
    })
  );

  const stored = onlyCapture(f.session);

  const review = defined(observe(f, "review run", "code"));

  // The pad field rides along unread; only the stored body size decides.
  const offered = (pad: string) => {
    writeCapture(f.session, `${ref}.json`, { ...stored, pad });

    return review.observer.recovery(ref, actual, f.session) !== undefined;
  };

  const limit = 128 * 1024;

  const room =
    limit - Buffer.byteLength(JSON.stringify({ ...stored, pad: "" }));

  assert.equal(offered("a".repeat(room)), true, "exactly at the bound");
  assert.equal(offered("a".repeat(room + 1)), false, "one byte over");
  assert.equal(
    offered("é".repeat(Math.floor(room / 2))),
    true,
    "multi-byte body within the byte bound"
  );
  assert.equal(
    offered("é".repeat(room - 1)),
    false,
    "fewer characters than the bound, more bytes"
  );
});

test("diagnostic storage failure preserves durable attempts and reports one bounded failure", async () => {
  const f = diagnosedSession();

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
          model: "m",
          effort: null,
          mode: "cli",
          launched: true,
          outcome: "ok",
        },
      ],
    })
  );

  const observer = defined(observe(f, "delegate run"));

  const dir = path.join(f.session, "work");
  await observer.deps.delegate("claude", slotRequest(dir, "claude[0]"), "cli");

  const previous = listCaptures(f.session);
  const restoreWrites = failCaptureWrites(f.session);

  defined(observer).observer.event({
    kind: "routing",
    state: "stop",
    subject: dir,
    slot: "claude[0]",
    platform: "claude",
    model: "m",
    attempt: 1,
  });
  assert.deepEqual(
    listCaptures(f.session).filter(
      ({ name }) => !name.endsWith(".failure.json")
    ),
    previous,
    "failed optional update leaves the durable capture row as it was"
  );
  const fold = { records: [], lastSeq: 0 };
  let facts = sessionFacts(f.session, fold, "complete");
  assert.equal(facts.invocations.length, 1);
  assert.equal(facts.collection?.storageFailed, 1);
  restoreWrites();
  observer.finish({ ok: true, summary: "done", value: null });
  facts = sessionFacts(f.session, fold, "complete");
  assert.equal(facts.invocations.length, 1);
  assert.equal(
    facts.collection?.storageFailed,
    1,
    "capture and marker describe one storage failure"
  );
});

test("a slot that never launched is captured as an unlaunched failure, and a native slot adds no CLI row", async () => {
  const f = diagnosedSession();

  f.deps.modes = () => [];

  const observer = defined(observe(f, "delegate run"));

  const mixedRound = {
    dir: path.join(f.session, "unlaunched"),
    slots: [
      rosterSlot("claude[0]", "claude"),
      rosterSlot("codex[0]", "codex", { native: true }),
    ],
    prompt: "question",
    validate: (value: string) => ({ ok: true as const, text: value }),
  };

  // The first call hands the native slot to the host; the next runs the CLI slot.
  await fanOutcomes(mixedRound, observer);
  await fanOutcomes(mixedRound, observer);

  const { invocations } = sessionFacts(
    f.session,
    { records: [], lastSeq: 0 },
    "pending"
  );

  assert.deepEqual(
    invocations
      .filter((row) => row.surface === "cli")
      .map((row) => [
        row.slot,
        row.launched,
        row.outcome,
        row.routingOutcome,
        row.slotState,
      ]),
    [["claude[0]", false, "not-found", "stop", "failed"]]
  );
  assert.equal(invocations.filter((row) => row.slot === "codex[0]").length, 1);
});

test("the routing and slot results of a failed launch join its attempt row", async () => {
  const f = diagnosedSession();

  f.deps.modes = () => ["cli"];
  f.caller.host = "agy";
  f.deps.delegate = reportingDelegate(async () => ({
    outcome: { status: "fail", cls: "auth", detail: "private" },
    invocations: [
      {
        platform: "claude",
        model: "model-a",
        effort: null,
        mode: "cli",
        launched: true,
        outcome: "auth",
      },
    ],
  }));

  await fanOutcomes(
    {
      dir: path.join(f.session, "fallback"),
      slots: [rosterSlot("claude[0]", "claude")],
      prompt: "question",
      validate: (value) => ({ ok: true, text: value }),
    },
    defined(observe(f, "delegate run"))
  );

  assert.deepEqual(
    sessionFacts(
      f.session,
      { records: [], lastSeq: 0 },
      "pending"
    ).invocations.map((row) => [
      row.launched,
      row.outcome,
      row.routingOutcome,
      row.slotState,
    ]),
    [[true, "auth", "stop", "failed"]]
  );
});

const rejectedClasses = (
  rows: ReturnType<typeof sessionFacts>["rejectedTools"]
) => rows?.map(({ cls }) => cls);

test("a refused request counts as a rejected tool, and a workflow state or a fault does not", () => {
  const f = diagnosedSession();
  const reasons = ["out-of-scope", "coverage-required", "fault"] as const;

  for (const reason of reasons) {
    defined(observe(f, "delegate run")).finish({
      ok: false,
      reason,
      summary: "private",
      value: null,
    });
  }

  assert.deepEqual(
    rejectedClasses(
      sessionFacts(f.session, { records: [], lastSeq: 0 }, "complete")
        .rejectedTools
    ),
    ["out-of-scope"]
  );

  // A stored row passes the same list on read.
  assert.deepEqual(
    rejectedClasses(
      sanitizeFacts({
        ...EMPTY_RUN,
        rejectedTools: [...reasons, "Not A Token"].map((cls) => ({
          tool: "delegate",
          action: "run",
          cls,
        })),
      }).rejectedTools
    ),
    ["out-of-scope"]
  );
});

test("enabled toolkit diagnostics retain attempts, normalized usage, time and reserve identity without replay duplication", async () => {
  const f = diagnosedSession();

  let now = 0;
  f.deps.clock = () => now;
  f.deps.delegate = reportingDelegate((platform, request, mode) => {
    now += 1200;

    const outcome =
      platform === "claude"
        ? {
            status: "fail" as const,
            cls: "auth" as const,
            detail: "private failure",
          }
        : {
            status: "ok" as const,
            text: "private answer",
            sessionId: null,
          };

    return Promise.resolve({
      outcome,
      invocations: [
        {
          platform,
          model: request.model,
          effort: request.effort,
          mode,
          launched: true,
          durationMs: 1200,
          outcome: outcome.status === "ok" ? "ok" : "auth",
          usage: {
            input: 60,
            cacheRead: 40,
            output: 10,
            provenance: "stdout",
            actualModels: ["actual-model"],
          },
        },
      ],
    });
  });

  const handler: Handler = async ({ deps }) => {
    const value = await fanOutcomes(
      {
        dir: path.join(f.session, ".state", "delegates"),
        slots: [
          rosterSlot("claude[0]", "claude"),
          rosterSlot("copilot[0]", "copilot", { reserve: true }),
        ],
        prompt: "private question",
        validate: (value) => ({ ok: true, text: value }),
      },
      { session: f.session, deps, caller: f.caller }
    );

    return { ok: true, exit: 0, summary: "done", value };
  };

  for (let i = 0; i < 2; i += 1) {
    await expectCall(f, 0, ["delegate", "run", "--host", "opencode"], {
      handler,
    });
  }

  const facts = sessionFacts(
    f.session,
    { records: [], lastSeq: 0 },
    "complete"
  );

  assert.deepEqual(
    facts.invocations.map((i) => [
      i.platform,
      i.model,
      i.outcome,
      i.durationMs,
      i.usage?.input,
      i.usage?.cacheRead,
      i.usage?.output,
    ]),
    [
      ["claude", "model-a", "auth", 1200, 60, 40, 10],
      ["copilot", "model-a", "ok", 1200, 60, 40, 10],
    ]
  );
  assert.deepEqual(
    facts.invocations.map((i) => i.reportedModels),
    [["actual-model"], ["actual-model"]]
  );
  assert.equal(
    facts.phases.reduce((n, p) => n + (p.wallMs ?? 0), 0),
    2400
  );

  const bytes = listCaptures(f.session)
    .map(({ body }) => JSON.stringify(body))
    .join("");

  assert.doesNotMatch(bytes, /private|promptPath|logPath|sessionId/u);
});

const pendingHandler: Handler = async () => ({
  ok: false,
  reason: "native-pending",
  summary: "pending",
  value: { pending: [] },
});

test("disabled diagnostics record the call and change no output, and diagnostic I/O cannot change a result", async () => {
  const replies = [];

  for (const enabled of [false, true]) {
    const f = diagnosedSession({ enabled });
    let now = 0;
    f.deps.clock = () => (now += 1000);

    if (enabled) {
      dropDocs(f.session);
    }

    const { output } = await expectCall(
      f,
      4,
      ["review", "run", "plan.md", "--host", "codex"],
      { handler: pendingHandler }
    );

    assert.equal(output.reason, "native-pending");
    assert.doesNotMatch(JSON.stringify(output), /diagnostic|retro/u);
    replies.push([output.ok, output.reason, output.summary]);

    if (!enabled) {
      assert.partialDeepStrictEqual(onlyCapture(f.session), {
        start: 1000,
        result: { end: 2000, outcome: "native-pending" },
      });
    }
  }

  assert.deepEqual(replies[0], replies[1]);
});

for (const [label, configured] of [
  ["diagnostics off", true],
  ["no config file", false],
] as const) {
  test(`with ${label}, a delegate launch records times, host session and usage, and a failing store changes no result`, async () => {
    const f = configured
      ? diagnosedSession({ enabled: false })
      : sessionFixture({ memory: true });

    if (!configured) {
      f.deps.skillRoot = path.join(f.root, "no-config");
    }

    f.deps.clock = () => 5000;
    f.deps.env = { CLAUDE_CODE_SESSION_ID: "host-thread-1" };
    f.deps.delegate = reportingDelegate(async () => ({
      outcome: { status: "ok", text: "answer", sessionId: null },
      invocations: [
        {
          platform: "codex",
          model: "m",
          effort: null,
          mode: "cli",
          launched: true,
          outcome: "ok",
          usage: { input: 60, output: 10, provenance: "stdout" },
        },
      ],
    }));

    const handler: Handler = async ({ deps }) => {
      await deps.delegate("codex", slotRequest(f.session, "codex[0]"), "cli");

      return { ok: true, exit: 0, summary: "done", value: null };
    };

    const run = async () => {
      const { output } = await expectCall(
        f,
        0,
        ["delegate", "run", "--host", "claude"],
        { handler }
      );

      return [output.ok, output.summary];
    };

    const recorded = await run();
    const capture = onlyCapture(f.session);

    assert.partialDeepStrictEqual(capture, {
      start: 5000,
      hostId: "host-thread-1",
      result: { end: 5000 },
      invocations: [{ usage: { input: 60, output: 10 } }],
    });
    assert.equal("config" in capture, configured);

    dropDocs(f.session);
    assert.deepEqual(await run(), recorded);
  });
}

test("diagnostics keep durable attempts across a later crash and exclude cumulative or unlaunched usage", async () => {
  const f = diagnosedSession();

  let now = 0;
  f.deps.clock = () => now;
  f.deps.delegate = reportingDelegate(async () => {
    now += 1500;

    return {
      outcome: {
        status: "ok",
        text: "answer",
        sessionId: null,
      },
      invocations: [
        {
          platform: "codex",
          model: "first",
          effort: "high",
          mode: "cli",
          launched: false,
          outcome: "config",
          usage: {
            input: 90,
            output: 10,
            provenance: "stdout",
          },
        },
        {
          platform: "codex",
          model: "second",
          effort: "high",
          mode: "cli",
          launched: true,
          outcome: "ok",
          durationMs: 1500,
        },
      ],
    };
  });

  const handler: Handler = async ({ deps }) => {
    await deps.delegate(
      "codex",
      slotRequest(".", "codex[0]", { model: "second", effort: "high" }),
      "cli"
    );

    const facts = sessionFacts(
      f.session,
      { records: [], lastSeq: 0 },
      "running"
    );

    assert.equal(
      facts.invocations.length,
      2,
      "attempts persisted before handler completion"
    );
    throw new Error("after durable slot boundary");
  };

  await expectCall(
    f,
    2,
    ["review", "run", "example.plan.md", "--host", "codex"],
    { handler }
  );
  writeCapture(f.session, "corrupt.json", { notACapture: true });

  const facts = sessionFacts(f.session, { records: [], lastSeq: 0 }, "fault");

  assert.equal(facts.invocations.length, 2);
  assert.ok(facts.invocations.every((i) => i.usage === undefined));
  assert.deepEqual(
    facts.invocations.map((i) => [i.model, i.mode, i.effort, i.launched]),
    [
      ["first", "cli", "high", false],
      ["second", "cli", "high", true],
    ]
  );
  assert.equal(facts.phases[0]?.name, "plan review");
  assert.equal(facts.phases[0]?.outcome, "fault");
});

test("diagnostics preserve exception attempts and durable capture boundaries", async () => {
  const f = diagnosedSession();

  const error = new Error("private error");

  f.deps.delegate = (_platform, request) => {
    request.onInvocation?.({
      platform: "claude",
      model: "m",
      effort: null,
      mode: "cli",
      launched: true,
      outcome: "ok",
    });
    throw error;
  };

  const observer = defined(observe(f, "delegate run"));

  assert.equal(listCaptures(f.session).length, 1);
  await assert.rejects(
    observer.deps.delegate(
      "claude",
      slotRequest(f.session, "claude[0]"),
      "cli"
    ),
    (e) => e === error
  );
  const opened = onlyCapture(f.session);
  assert.ok(Array.isArray(opened["invocations"]));
  assert.equal(opened["invocations"].length, 1);
  assert.equal(opened["result"], undefined);
  observer.finish({
    ok: false,
    reason: "invalid-input",
    summary: "/private/path",
    value: null,
  });
  const completed = onlyCapture(f.session);
  assert.ok(isRecord(completed["result"]));
  assert.doesNotMatch(JSON.stringify(completed), /private/u);
});

test("capture records the raw host id beside an unchanged host thread", () => {
  const f = diagnosedSession();

  f.caller.host = "claude";

  const captureWith = (env: Record<string, string>) => {
    clearCaptures(f.session);
    f.deps.env = env;

    defined(observe(f, "delegate run")).finish({
      ok: true,
      summary: "done",
      value: null,
    });

    return onlyCapture(f.session);
  };

  const valid = captureWith({ CLAUDE_CODE_SESSION_ID: "host-thread-1" });
  assert.equal(valid["hostId"], "host-thread-1");

  assert.equal(
    valid["hostThread"],
    hostThreadOf("claude", "host-thread-1", f.session)
  );
  assert.equal(readCaptures(f.session).captures[0]?.hostId, "host-thread-1");

  const malformed = captureWith({ CLAUDE_CODE_SESSION_ID: "../bad-id" });
  assert.equal(malformed["hostId"], undefined);
  assert.equal(malformed["hostThread"], undefined);

  const absent = captureWith({});
  assert.equal(absent["hostId"], undefined);
  assert.equal(absent["hostThread"], undefined);

  for (const hostId of ["../bad-id", "has space", "", 7]) {
    assert.equal(readBack(f.session, { hostId }).hostId, undefined);
  }
});

test("refusal message and recovery selection are captured only when diagnostics are on", () => {
  const summary =
    "Unknown value incrementFacts in /Users/alice/Client Acme/plan.md";

  const captureOf = (enabled: boolean) => {
    const f = diagnosedSession({ enabled });

    defined(observe(f, "delegate run")).finish({
      ok: false,
      reason: "invalid-input",
      summary,
      value: null,
    });

    const resumeRef = defined(observe(f, "status show")).finish({
      ok: true,
      summary: "done",
      value: null,
      recoverySelection: {
        review: "code-integration",
        targetHash: "a".repeat(64),
        round: 1,
        generation: 1,
      },
    });

    return {
      resumeRef,
      bodies: captureBodies(f.session),
      rejected: sessionFacts(f.session, { records: [], lastSeq: 0 }, "complete")
        .rejectedTools,
    };
  };

  const { bodies, rejected, resumeRef } = captureOf(true);

  assert.equal(typeof resumeRef, "string");
  assert.match(JSON.stringify(bodies), /recoverySelection/u);

  assert.deepEqual(rejected, [
    {
      tool: "delegate",
      action: "run",
      cls: "invalid-input",
      message: "Unknown value incrementFacts in <redacted>",
    },
  ]);
  assert.doesNotMatch(JSON.stringify(bodies), /alice|Acme|plan\.md/u);
  const off = captureOf(false);

  assert.equal(off.resumeRef, undefined);
  assert.equal(off.bodies.length, 2);
  assert.doesNotMatch(
    JSON.stringify(off.bodies),
    /recoverySelection|message|incrementFacts/u
  );
  assert.deepEqual(off.rejected, [
    { tool: "delegate", action: "run", cls: "invalid-input" },
  ]);

  // A hand-edited capture passes the same allowlist on read.
  assert.deepEqual(
    sanitizeFacts({
      ...EMPTY_RUN,
      rejectedTools: [
        {
          tool: "delegate",
          action: "run",
          cls: "invalid-input",
          message: "ok 42",
        },
        {
          tool: "delegate",
          action: "run",
          cls: "invalid-input",
          message: "/Users/alice/secret",
        },
        { tool: "delegate", action: "run", cls: "invalid-input", message: 7 },
      ],
    }).rejectedTools,
    [
      {
        tool: "delegate",
        action: "run",
        cls: "invalid-input",
        message: "ok <redacted>",
      },
      { tool: "delegate", action: "run", cls: "invalid-input" },
      { tool: "delegate", action: "run", cls: "invalid-input" },
    ]
  );
});

test("a capture whose start no clock can give counts as corrupt, and a start of zero is read", () => {
  const f = sessionFixture({ memory: true });

  const body = captureBody("lint-run", { start: 0, end: 1 });
  writeCapture(f.session, "zero.json", body);
  writeCapture(f.session, "missing.json", { ...body, start: undefined });
  writeCapture(f.session, "negative.json", { ...body, start: -1 });
  writeCapture(f.session, "past-date.json", { ...body, start: 9e15 });
  const { captures, corrupt } = readCaptures(f.session);

  assert.deepEqual(
    captures.map(({ ref }) => ref),
    ["zero"]
  );
  assert.equal(corrupt, 3);
});

test("a capture that dispatch 0.9.2 stored counts as corrupt", () => {
  const f = sessionFixture({ memory: true });

  writeCapture(f.session, "old.json", {
    os: "linux",
    host: "claude",
    phases: [{ key: "lint-run", name: "implementation", outcome: "ok" }],
    invocations: [],
    reviews: [],
    capture: { state: "completed", start: 1000, end: 1100 },
  });
  writeCapture(
    f.session,
    "new.json",
    captureBody("lint-run", { start: 2000, end: 2100 })
  );

  const facts = sessionFacts(
    f.session,
    { records: [], lastSeq: 0 },
    "complete"
  );

  assert.equal(facts.collection?.completed, 1);
  assert.equal(facts.collection?.corrupt, 1);
});

test("recovery selections follow the start of their call, not the name of its capture", () => {
  const f = sessionFixture({ memory: true });

  const later = "00000000-0000-4000-8000-000000000000";
  const earlier = "ffffffff-ffff-4fff-8fff-ffffffffffff";

  for (const [ref, start] of [
    [later, 20],
    [earlier, 10],
  ] as const) {
    writeCapture(
      f.session,
      `${ref}.json`,
      captureBody("status-show", {
        start,
        result: {
          end: start + 1,
          outcome: "ok",
          recoverySelection: {
            review: "code-integration",
            targetHash: "a".repeat(64),
            round: 2,
            generation: 1,
          },
        },
      })
    );
  }

  assert.deepEqual(
    sessionFacts(
      f.session,
      { records: [], lastSeq: 0 },
      "complete"
    ).recoverySelections?.map(({ ref }) => ref),
    [earlier, later]
  );
});
