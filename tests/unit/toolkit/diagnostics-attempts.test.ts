import assert from "node:assert/strict";
import crypto from "node:crypto";
import path from "node:path";
import test from "node:test";

import { readDelegateSession } from "../../../skills/dispatch/scripts/lib/usage/delegate.ts";
import type {
  Invocation,
  LifecycleStep,
} from "../../../skills/dispatch/scripts/platforms/types.ts";
import { renderDiagnostics } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-render.ts";
import { recoveryTargetHash } from "../../../skills/dispatch/scripts/toolkit/review-state.ts";
import { observe } from "../../helpers/call-context.ts";
import { writeJson } from "../../helpers/files.ts";
import {
  defined,
  jsonObject,
  narrow,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { mainWith } from "../../helpers/main-with.ts";
import { reportingDelegate } from "../../helpers/reporting-delegate.ts";
import { unpricedFindings } from "../../helpers/run-facts.ts";
import { sessionFacts } from "../../helpers/session-facts.ts";
import { sessionFixture } from "../../helpers/session-world.ts";
import { minimalConfig } from "../../helpers/skill-copy.ts";
import { slotRequest } from "../../helpers/slot-request.ts";
import { usageFs } from "../../helpers/usage-fs.ts";
import { saveReviewedRound, rosterSlot } from "./helpers/diagnosed-round.ts";
import {
  attempt,
  roundSubject,
  diagnosedSession,
} from "./helpers/diagnosed-session.ts";
import {
  captureRuns,
  failCaptureWrites,
  listCaptures,
  writeCapture,
} from "./helpers/session.ts";

const step = (
  name: string,
  elapsedMs: number,
  budgetMs: number,
  outcome: string
) => ({
  step: name,
  elapsedMs,
  budgetMs,
  outcome,
});

test("OpenCode lifecycle steps survive failure without private data", async () => {
  const f = diagnosedSession();

  const kept = [
    step("debug-config", 12, 5000, "ok"),
    step("prepare", 3, 400, "failed"),
    step("response", 400, 400, "timeout"),
    step("teardown", 900, 2000, "unconfirmed"),
  ];

  // Listed before the kept rows: each fails its own check, not the one-row-per-step rule.
  const invalid = [
    step("debug-config", -1, 5, "ok"),
    step("debug-config", 1.5, 5, "ok"),
    step("debug-config", 1, 2_147_483_648, "ok"),
    step("debug-config", 1, 2, String.raw`C:\private\path`),
    {
      ...step("debug-config", 1, 2, "failed"),
      detail: "/home/private/secret",
    },
  ];

  const rejected = [step("prepare", 1, 1, "ok"), step("custom", 1, 1, "ok")];

  const seen = new Map<string, boolean | undefined>();
  f.deps.delegate = (platform, request) => {
    seen.set(platform, request.collectDiagnostics);
    request.onInvocation?.({
      platform,
      model: "m",
      effort: null,
      mode: "cli",
      launched: true,
      outcome: "timeout",
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion, anti-slop/require-safety-comment-for-type-assertion -- the rejected steps are outside the type on purpose
      lifecycleSteps: [...invalid, ...kept, ...rejected] as LifecycleStep[],
    });
    throw new Error("private error");
  };

  const observer = defined(observe(f, "delegate run"));

  for (const platform of ["opencode", "claude"] as const) {
    await assert.rejects(
      observer.deps.delegate(
        platform,
        slotRequest(f.session, `${platform}[0]`),
        "cli"
      )
    );
  }

  assert.deepEqual(
    Object.fromEntries(seen),
    { opencode: true, claude: true },
    "the observer asks every delegate for lifecycle steps; the runner keeps them only for specs that own a process tree"
  );

  const facts = sessionFacts(
    f.session,
    { records: [], lastSeq: 0 },
    "complete"
  );

  assert.deepEqual(
    facts.invocations.map((i) => i.lifecycleSteps),
    [kept, kept],
    "failed launches keep only bounded, unique, allowlisted steps"
  );
  assert.doesNotMatch(
    listCaptures(f.session)
      .map(({ body }) => JSON.stringify(body))
      .join(""),
    /private|secret|detail/u
  );
});

test("a resume launch keeps its nudge marker", async () => {
  const f = diagnosedSession();

  f.deps.delegate = reportingDelegate(() => ({
    outcome: {
      status: "ok",
      text: "answer",
      sessionId: null,
    },
    invocations: [
      {
        platform: "codex",
        model: "m",
        mode: "cli",
        effort: null,
        launched: true,
        outcome: "timeout",
        durationMs: 10,
      },
      {
        platform: "codex",
        model: "m",
        mode: "cli",
        effort: null,
        launched: true,
        outcome: "ok",
        durationMs: 10,
        nudge: true,
      },
    ],
    stallResumes: ["session"],
  }));

  const observer = defined(observe(f, "delegate run"));

  const dir = path.join(f.session, "work");
  await observer.deps.delegate("codex", slotRequest(dir, "codex[0]"), "cli");
  observer.finish({ ok: true, summary: "done", value: null });

  const facts = sessionFacts(
    f.session,
    { records: [], lastSeq: 0 },
    "complete"
  );

  assert.deepEqual(
    facts.invocations.map((row) => row.nudge),
    [undefined, true]
  );
});

test("a stored nudge marker that is not boolean is dropped", () => {
  const f = sessionFixture({ memory: true });

  captureRuns(
    f.session,
    ["yes", 1].map((nudge, index) => ({
      ...attempt("aaaaaaaaaaaaaaaa", {
        slot: "codex[0]",
        platform: "codex",
        model: "m",
        attempt: index + 1,
      }),
      nudge,
    }))
  );

  const facts = sessionFacts(
    f.session,
    { records: [], lastSeq: 0 },
    "complete"
  );

  assert.deepEqual(
    facts.invocations.map((row) => row.nudge),
    [undefined, undefined]
  );
});

const chainFacts = (
  launches: readonly {
    slot?: string;
    model?: string;
    outcome: "ok" | "timeout";
    nudge?: true;
    validationOutcome?: string;
  }[]
) => {
  const f = sessionFixture({ memory: true });
  const attempts = new Map<string, number>();

  captureRuns(
    f.session,
    launches.map(({ slot = "codex[0]", model = "m", outcome, ...marks }) => {
      attempts.set(slot, (attempts.get(slot) ?? 0) + 1);

      return {
        ...attempt("aaaaaaaaaaaaaaaa", {
          slot,
          platform: "codex",
          model,
          attempt: defined(attempts.get(slot)),
          outcome,
        }),
        ...marks,
      };
    })
  );

  return {
    session: f.session,
    facts: sessionFacts(f.session, { records: [], lastSeq: 0 }, "complete"),
  };
};

const stalled = { outcome: "timeout" } as const;
const recovered = { outcome: "ok", nudge: true } as const;
const stalledResume = { outcome: "timeout", nudge: true } as const;

for (const { title, launches, waste } of [
  {
    title: "two recovered stalls are no waste",
    launches: [
      stalled,
      recovered,
      { ...stalled, slot: "codex[1]" },
      { ...recovered, slot: "codex[1]" },
    ],
    waste: [],
  },
  {
    title: "a recovered stall does not count beside one unrelated failure",
    launches: [stalled, recovered, { ...stalled, slot: "codex[1]" }],
    waste: [],
  },
  {
    title: "a resume whose answer fails validation is waste",
    launches: [stalled, { ...recovered, validationOutcome: "timeout" }],
    waste: ["`timeout`: 2 of 2 CLI attempts failed"],
  },
  {
    title: "a recovered stall leaves the failures of another model as waste",
    launches: [
      { ...stalled, model: "model-a" },
      { ...stalled, model: "model-a" },
      { ...stalled, model: "model-b" },
      { ...recovered, model: "model-b" },
    ],
    waste: ["`timeout`: 2 of 4 CLI attempts failed"],
  },
  {
    title: "a third resume that succeeds absorbs two failed ones",
    launches: [stalled, stalledResume, stalledResume, recovered],
    waste: [],
  },
  {
    title: "a resume chain without a successful end is waste",
    launches: [stalled, stalledResume, stalledResume],
    waste: ["`timeout`: 3 of 3 CLI attempts failed"],
  },
]) {
  test(`H1: ${title}`, () => {
    assert.deepEqual(
      unpricedFindings(chainFacts(launches).facts)
        .filter(({ source }) => source === "H1")
        .map(
          ({ evidence }) =>
            /`timeout`: \d+ of \d+ CLI attempts failed/u.exec(evidence)?.[0]
        ),
      waste
    );
  });
}

test("the report marks every resume launch of a chain as a nudge", () => {
  const { facts } = chainFacts([
    stalled,
    stalledResume,
    stalledResume,
    recovered,
  ]);

  const { invocations } = renderDiagnostics([facts]).model;

  assert.equal(
    invocations.filter((row) => / · nudge\b/u.test(row.outcome)).length,
    3
  );
});

test("H1 lists two models of one platform separately with their counts", () => {
  const f = sessionFixture({ memory: true });

  const subject = "dddddddddddddddd";

  captureRuns(
    f.session,
    [
      ["opencode[0]", "slow-model"],
      ["opencode[0]", "slow-model"],
      ["opencode[1]", "fast-model"],
    ].map(([slot, model], index) =>
      attempt(subject, {
        slot: slot ?? "",
        platform: "opencode",
        model: model ?? "",
        attempt: index + 1,
        outcome: "timeout",
      })
    )
  );

  const finding = unpricedFindings(
    sessionFacts(f.session, { records: [], lastSeq: 0 }, "complete")
  ).find(({ source }) => source === "H1");

  assert.match(
    defined(finding).evidence,
    /failed \(opencode\/slow-model ×2, opencode\/fast-model ×1\)/u
  );
});

test("an attempt whose first write failed persists before the call goes on", async () => {
  const f = diagnosedSession();

  const observer = defined(observe(f, "delegate run"));
  const restoreWrites = failCaptureWrites(f.session);

  f.deps.delegate = async (_platform, request) => {
    await Promise.resolve();
    request.onInvocation?.({
      platform: "claude",
      model: "m",
      effort: null,
      mode: "cli",
      launched: true,
      outcome: "ok",
      startMs: 0,
      endMs: 30,
    });
    restoreWrites();

    return {
      outcome: { status: "ok", text: "answer", sessionId: null },
      invocations: [],
    };
  };

  await observer.deps.delegate(
    "claude",
    slotRequest(f.session, "claude[0]"),
    "cli"
  );

  const facts = sessionFacts(
    f.session,
    { records: [], lastSeq: 0 },
    "complete"
  );

  assert.deepEqual(
    facts.invocations.map((row) => [row.startMs, row.endMs]),
    [[0, 30]]
  );
  assert.equal(facts.collection?.storageFailed, 1);
});

test("capture reread retains selected usage sources", async () => {
  const f = diagnosedSession();

  const invocation = {
    platform: "claude",
    effort: null,
    mode: "cli",
    launched: true,
  } as const;

  const usage = {
    input: 0,
    output: 0,
  } as const;

  const rows = [
    {
      ...invocation,
      model: "event-zero",
      outcome: "quota" as const,
      usage: { ...usage, provenance: "session" as const },
    },
    {
      ...invocation,
      model: "fallback",
      outcome: "ok" as const,
      usage: { ...usage, input: 3, provenance: "stdout" as const },
      // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
      coverage: ["transcript unavailable", "invalid counters"] as (
        | "transcript unavailable"
        | "invalid counters"
      )[],
    },
  ];

  f.deps.delegate = async (_platform, request) => {
    await Promise.resolve();

    for (const row of rows) {
      request.onInvocation?.(row);
    }

    return {
      outcome: {
        status: "ok",
        text: "answer",
        sessionId: null,
      },
      invocations: rows,
    };
  };

  const observer = defined(observe(f, "delegate run"));

  await observer.deps.delegate(
    "claude",
    slotRequest(f.session, "claude[0]"),
    "cli"
  );
  observer.finish({ ok: true, summary: "done", value: null });

  const observed = sessionFacts(
    f.session,
    { records: [], lastSeq: 0 },
    "complete"
  ).invocations;

  assert.deepEqual(
    observed
      .map((row) => [
        row.model,
        row.usage?.input,
        row.usageSource,
        row.coverage,
      ])
      .toSorted((a, b) => String(a[0]).localeCompare(String(b[0]))),
    [
      ["event-zero", 0, "session", undefined],
      ["fallback", 3, "stdout", ["transcript unavailable", "invalid counters"]],
    ]
  );
});

const event = (id: string, at: number) =>
  JSON.stringify({
    type: "assistant",
    timestamp: new Date(at).toISOString(),
    message: { id, model: "m", usage: { input_tokens: 42, output_tokens: 1 } },
  });

test("response evidence retains verified aliases across captures and distinguishes zero from unknown", async () => {
  const f = diagnosedSession();

  const first = "private-session-one";
  const second = "private-session-two";

  const files = usageFs({
    [`/home/.claude/projects/-repo/${first}.jsonl`]: [
      event("private-event", 12),
      event("private-event", 22),
    ].join("\n"),
    [`/home/.claude/projects/-repo/${second}.jsonl`]: event(
      "private-event-two",
      12
    ),
  });

  for (const [sessionId, startMs, endMs, resumed, model] of [
    [first, 0, 20, false, "first"],
    [first, 21, 30, true, "resume"],
    [second, 0, 20, false, "other"],
  ] as const) {
    // Read the first capture before its streaming update is available.
    const hostFs =
      model === "first"
        ? usageFs({
            [`/home/.claude/projects/-repo/${first}.jsonl`]: event(
              "private-event",
              12
            ),
          })
        : files;

    const { responses } = readDelegateSession({
      platform: "claude",
      sessionId,
      startMs,
      endMs,
      resumed,
      home: "/home",
      env: () => {},
      cwd: "/repo",
      fs: hostFs,
      budget: { remaining: 1024 },
    });

    assert.ok((responses?.length ?? 0) > 0);
    f.deps.delegate = reportingDelegate(async () => ({
      outcome: {
        status: "ok",
        text: "answer",
        sessionId: null,
      },
      invocations: [
        {
          platform: "claude",
          effort: null,
          mode: "cli",
          launched: true,
          model,
          outcome: "ok",
          responses: defined(responses),
        },
      ],
    }));

    const observer = defined(observe(f, "delegate run"));

    await observer.deps.delegate(
      "claude",
      slotRequest(f.session, "claude[0]"),
      "cli"
    );
    observer.finish({ ok: true, summary: "done", value: null });
  }

  const bare = {
    platform: "claude",
    model: "bare",
    launched: true,
    outcome: "ok",
  };

  captureRuns(f.session, [
    bare,
    {
      ...bare,
      model: "unsafe",
      responses: [
        {
          stage: "delegate",
          role: "delegate",
          agent: first,
          basis: "claude-assistant-message",
          coverage: "complete",
          observed: 9,
        },
        {
          stage: "delegate",
          role: "delegate",
          basis: "unavailable",
          coverage: "unknown",
          observed: 0,
        },
      ],
    },
  ]);

  const observed = new Map(
    sessionFacts(
      f.session,
      { records: [], lastSeq: 0 },
      "complete"
    ).invocations.map((row) => [row.model, row.responses?.[0]])
  );

  const agent = observed.get("first")?.agent;
  assert.match(agent ?? "", /^delegate-[a-f0-9]{16}$/u);
  assert.notEqual(observed.get("other")?.agent, agent);
  assert.deepEqual(observed.get("first"), {
    stage: "delegate",
    role: "delegate",
    agent,
    dispatchRole: "voice",
    basis: "claude-assistant-message",
    coverage: "complete",
    observed: 1,
    uncachedInput: 42,
    toolCalls: 0,
    toolTurns: 0,
  });
  assert.deepEqual(observed.get("resume"), {
    stage: "delegate",
    role: "delegate",
    agent,
    dispatchRole: "voice",
    basis: "claude-assistant-message",
    coverage: "complete",
    observed: 0,
    uncachedInput: 0,
  });
  assert.equal(observed.get("bare"), undefined);
  assert.equal(observed.get("unsafe"), undefined);

  for (const { body } of listCaptures(f.session).filter(
    ({ name }) => name !== "run-1.json"
  )) {
    assert.doesNotMatch(JSON.stringify(body), /private-session|private-event/u);
  }
});

const TIMED_LAUNCH = {
  platform: "claude",
  model: "m",
  mode: "cli",
  effort: null,
  launched: true,
  outcome: "ok",
  startMs: 0,
  endMs: 30,
} as const;

const TIMED_SPAN = { surface: "cli", startMs: 0, endMs: 30, outcome: "ok" };

const timedRound = ({
  outcomes = [],
  launches = [TIMED_LAUNCH],
}: {
  outcomes?: Parameters<typeof saveReviewedRound>[0]["outcomes"];
  launches?: readonly Invocation[];
} = {}) => {
  const f = diagnosedSession();
  saveReviewedRound({
    session: f.session,
    review: "plan-a",
    round: 1,
    generation: 2,
    roster: [
      rosterSlot("codex[0]", "codex"),
      rosterSlot("claude[0]", "claude", { reserve: true }),
    ],
    outcomes,
  });
  f.deps.delegate = reportingDelegate(async () => ({
    outcome: { status: "ok", text: "ok", sessionId: null },
    invocations: [...launches],
  }));

  const observer = defined(observe(f, "review run", "plan"));
  const review = path.join(f.session, ".state", "reviews", "plan-a");
  const generation = path.join(review, "round-1", "gen-2");

  return {
    session: f.session,
    observer,
    review,
    generation,
    launchReserve: async () => {
      await observer.deps.delegate(
        "claude",
        slotRequest(generation, "claude[0]", { targetSlot: "codex[0]" }),
        "cli"
      );
      observer.observer.event({
        kind: "routing",
        subject: generation,
        slot: "claude[0]",
        targetSlot: "codex[0]",
        attempt: 1,
        state: "reserve",
      });
    },
    timing: () => {
      observer.finish({ ok: true, summary: "done", value: null });

      return sessionFacts(f.session, { records: [], lastSeq: 0 }, "complete")
        .roundTiming;
    },
  };
};

test("review timing joins current generation and reserve attempts", async () => {
  const { session, observer, review, launchReserve, timing } = timedRound({
    launches: [
      TIMED_LAUNCH,
      {
        ...TIMED_LAUNCH,
        launched: false,
        outcome: "launch-error",
        startMs: 1,
        endMs: 99,
      },
    ],
  });

  saveReviewedRound({
    session,
    review: "plan-a",
    round: 2,
    roster: [
      rosterSlot("codex[0]", "codex"),
      rosterSlot("native[0]", "native", { native: true }),
    ],
    outcomes: [],
  });

  const earlierGeneration = path.join(review, "round-1", "gen-1");
  const nextRound = path.join(review, "round-2", "gen-1");

  await launchReserve();
  await observer.deps.delegate(
    "claude",
    slotRequest(earlierGeneration, "codex[0]"),
    "cli"
  );
  observer.observer.event({
    kind: "native",
    subject: earlierGeneration,
    slot: "codex[0]",
    platform: "native",
    attempt: 1,
    state: "failed",
  });
  await observer.deps.delegate(
    "claude",
    slotRequest(nextRound, "codex[0]"),
    "cli"
  );
  await observer.deps.delegate(
    "claude",
    slotRequest(nextRound, "claude[0]", { targetSlot: "native[0]" }),
    "cli"
  );
  observer.observer.event({
    kind: "native",
    subject: nextRound,
    slot: "native[0]",
    platform: "native",
    attempt: 1,
    state: "failed",
  });
  const rounds = timing();

  assert.deepEqual(rounds?.[1]?.slots, [
    {
      slot: "codex[0]",
      model: "m",
      attempts: [TIMED_SPAN],
    },
    {
      slot: "native[0]",
      responder: "claude[0]",
      model: "m",
      attempts: [TIMED_SPAN, { surface: "native" }],
    },
  ]);
  assert.deepEqual(rounds?.[0]?.slots, [
    {
      slot: "codex[0]",
      responder: "claude[0]",
      model: "m",
      attempts: [TIMED_SPAN],
    },
  ]);
});

test("review timing drops a reserve responder once the target retries", async () => {
  const { observer, generation, launchReserve, timing } = timedRound();

  await launchReserve();
  await observer.deps.delegate(
    "codex",
    slotRequest(generation, "codex[0]"),
    "cli"
  );

  // The target retry was the last launch serving codex[0], so the reserve is not its responder.
  assert.deepEqual(timing()?.[0]?.slots, [
    {
      slot: "codex[0]",
      model: "m",
      attempts: [TIMED_SPAN, TIMED_SPAN],
    },
  ]);
});

test("review timing trusts a saved done outcome over a stale reserve launch", async () => {
  const { launchReserve, timing } = timedRound({
    outcomes: [
      {
        slot: "codex[0]",
        state: "done",
        responder: {
          slot: "codex[0]",
          platform: "codex",
          model: "answering-model",
          native: false,
        },
      },
    ],
  });

  await launchReserve();

  // The saved outcome says codex[0] answered itself; the reserve launch is only an attempt.
  assert.deepEqual(timing()?.[0]?.slots, [
    {
      slot: "codex[0]",
      model: "answering-model",
      attempts: [TIMED_SPAN],
    },
  ]);
});

test("review timing takes the responder from a saved done outcome without a reserve launch", async () => {
  const { observer, generation, timing } = timedRound({
    outcomes: [
      {
        slot: "codex[0]",
        state: "done",
        responder: {
          slot: "claude[0]",
          platform: "claude",
          model: "answering-model",
          native: false,
        },
      },
    ],
  });

  await observer.deps.delegate(
    "codex",
    slotRequest(generation, "codex[0]"),
    "cli"
  );

  assert.deepEqual(timing()?.[0]?.slots, [
    {
      slot: "codex[0]",
      responder: "claude[0]",
      model: "answering-model",
      attempts: [TIMED_SPAN],
    },
  ]);
});

test("review timing keeps the measured CLI span of a slot that a native reviewer took over", () => {
  const f = sessionFixture({ memory: true });

  const roster = [
    rosterSlot("codex[0]", "codex"),
    rosterSlot("claude[0]", "claude"),
  ];

  for (const [round, outcome] of [
    [
      1,
      {
        slot: "codex[0]",
        state: "done",
        responder: {
          slot: "native[0]",
          platform: "native",
          model: null,
          native: true,
        },
      },
    ],
    [2, { slot: "codex[0]", state: "native" }],
  ] as const) {
    saveReviewedRound({
      session: f.session,
      review: "plan-a",
      round,
      roster,
      outcomes: [outcome],
    });
  }

  captureRuns(
    f.session,
    [1, 2].flatMap((round) =>
      ["codex[0]", "claude[0]"].map((slot) => ({
        ...attempt(roundSubject(f.session, "plan-a", round), {
          slot,
          platform: "codex",
          model: "m",
          outcome: "timeout",
        }),
        startMs: 0,
        endMs: 1000,
      }))
    )
  );

  const facts = sessionFacts(
    f.session,
    { records: [], lastSeq: 0 },
    "complete"
  );

  for (const round of defined(facts.roundTiming)) {
    assert.deepEqual(defined(round.slots[0]).attempts, [
      { surface: "cli", startMs: 0, endMs: 1000, outcome: "timeout" },
      { surface: "native" },
    ]);
  }
});

test("links a completed explicit selection to observed logical slot work", async () => {
  const f = diagnosedSession();

  const target = { base: "a".repeat(40), head: "b".repeat(40) };

  const actual = {
    review: "code-integration" as const,
    target,
    round: 2,
    generation: 1,
  };

  const recoverySelection = {
    review: actual.review,
    targetHash: recoveryTargetHash(target),
    round: 2,
    generation: 1,
  };

  const outcome = {
    ok: true,
    summary: "ok",
    value: { next: "review", reason: "round-pending" },
    recoverySelection,
  } as const;

  const observer = defined(observe(f, "status show"));

  const ref = observer.finish(outcome);
  assert.match(defined(ref), /^[0-9a-f-]{36}$/u);

  const review = defined(
    observe(
      {
        ...f,
        deps: {
          ...f.deps,
          delegate: reportingDelegate(async () => ({
            outcome: {
              status: "ok",
              text: "complete",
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
          })),
        },
      },
      "review run",
      "code"
    )
  );

  const subject = path.join(
    f.session,
    ".state",
    "reviews",
    "code-integration",
    "round-2",
    "gen-1"
  );

  assert.equal(
    review.observer.recovery(ref, { ...actual, generation: 2 }, subject),
    undefined
  );
  assert.equal(
    review.observer.recovery(
      ref,
      { ...actual, target: { ...target, head: target.base } },
      subject
    ),
    undefined
  );

  const capture = narrow(
    listCaptures(f.session).find(({ name }) => name === `${ref}.json`)?.body,
    jsonObject
  );

  const incomplete = crypto.randomUUID();
  writeCapture(f.session, `${incomplete}.json`, {
    ...capture,
    result: undefined,
  });
  assert.equal(
    review.observer.recovery(incomplete, actual, subject),
    undefined
  );

  const settled = defined(review.observer.recovery(ref, actual, subject));

  defined(review).observer.event({
    kind: "slot",
    subject,
    slot: "codex[0]",
    attempt: 1,
    state: "done",
    replay: true,
  });
  defined(review).observer.event({
    kind: "slot",
    subject,
    slot: "codex[0]",
    attempt: 2,
    state: "done",
    replay: true,
  });

  const ordinary = defined(observe(f, "review run", "code"));

  defined(ordinary).observer.event({
    kind: "slot",
    subject,
    slot: "codex[0]",
    attempt: 2,
    state: "done",
    replay: true,
  });
  ordinary.finish({ ok: true, summary: "ok", value: {} });
  await review.deps.delegate(
    "claude",
    slotRequest(subject, "claude[1]", { targetSlot: "opencode[0]" }),
    "cli"
  );
  await review.deps.delegate(
    "claude",
    slotRequest(subject, "claude[2]", { targetSlot: "opencode[0]" }),
    "cli"
  );
  defined(review).observer.event({
    kind: "slot",
    subject,
    slot: "opencode[0]",
    attempt: 1,
    state: "done",
    replay: true,
  });
  settled([
    { slot: "codex[0]", state: "done" },
    { slot: "claude[0]", state: "native" },
    { slot: "opencode[0]", state: "done" },
  ]);
  review.finish({ ...outcome, ok: false, reason: "native-pending" });

  const facts = sessionFacts(
    f.session,
    { records: [], lastSeq: 0 },
    "complete"
  );

  assert.deepEqual(facts.recoveryExecutions, [
    { ref, reused: 1, launched: 1, unresolved: 1 },
  ]);
  assert.equal(facts.collection?.incomplete, 1);
});

test("status returns a recovery ref only after an enabled capture completes", async () => {
  const f = sessionFixture({ memory: true });

  const skill = path.join(f.root, "skill");
  const config = path.join(skill, "config.jsonc");

  const value = { next: "review", reason: "round-pending" };

  const recoverySelection = {
    review: "code-integration" as const,
    targetHash: "a".repeat(64),
    round: 1,
    generation: 1,
  };

  let result: unknown;

  const deps = {
    ...f.deps,
    skillRoot: skill,
    handler: async () => ({
      ok: true as const,
      summary: JSON.stringify(value),
      value,
      recoverySelection,
    }),
    writeResult: (
      _session: string,
      _tool: string,
      _action: string,
      payload: unknown
    ) => {
      result = payload;

      return path.join(f.session, "result.json");
    },
  };

  const run = async () =>
    await mainWith(
      ["status", "show", "--resume", "--session", f.session],
      deps
    );

  writeJson(config, minimalConfig({ diagnostics: false }));
  assert.equal(await run(), 0);
  assert.deepEqual(result, value);
  assert.equal(listCaptures(f.session).length, 1);

  writeJson(config, minimalConfig({ diagnostics: true }));
  const restoreWrites = failCaptureWrites(f.session);
  assert.equal(await run(), 0);
  assert.deepEqual(result, value);

  restoreWrites();
  assert.equal(await run(), 0);
  const { resumeRef } = narrow(result, withFields({ resumeRef: text }));

  const capture = narrow(
    listCaptures(f.session).find(({ name }) => name === `${resumeRef}.json`)
      ?.body,
    withFields({ result: withFields({ recoverySelection: jsonObject }) })
  );

  assert.deepEqual(capture.result.recoverySelection, recoverySelection);
  assert.deepEqual(result, { ...value, resumeRef });
});
