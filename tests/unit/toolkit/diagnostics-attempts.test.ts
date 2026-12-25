import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { writeDb } from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { readDelegateSession } from "../../../skills/dispatch/scripts/lib/usage/delegate.ts";
import { agy } from "../../../skills/dispatch/scripts/platforms/agy.ts";
import { measureLaunch } from "../../../skills/dispatch/scripts/platforms/measure.ts";
import { nodeProcess } from "../../../skills/dispatch/scripts/platforms/node-process.ts";
import { NEW_SESSION } from "../../../skills/dispatch/scripts/platforms/types.ts";
import type {
  Invocation,
  LifecycleStep,
} from "../../../skills/dispatch/scripts/platforms/types.ts";
import { writeDiagnosticsPair } from "../../../skills/dispatch/scripts/toolkit/diagnostics.ts";
import { heuristics } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-heuristics.ts";
import type { Fold } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { recoveryTargetHash } from "../../../skills/dispatch/scripts/toolkit/review-state.ts";
import { buildGenMetadataBlob } from "../../helpers/agy-blob.ts";
import { observe } from "../../helpers/call-context.ts";
import {
  defined,
  flag,
  jsonObject,
  narrow,
  numeric,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { mainWith } from "../../helpers/main-with.ts";
import { reportingDelegate } from "../../helpers/reporting-delegate.ts";
import { sessionFacts } from "../../helpers/session-facts.ts";
import { sessionFixture } from "../../helpers/session-world.ts";
import { minimalConfig } from "../../helpers/skill-copy.ts";
import { slotRequest } from "../../helpers/slot-request.ts";
import { agyDb } from "../../helpers/usage-db.ts";
import { usageFs } from "../../helpers/usage-fs.ts";
import { sessionReadOf } from "../platforms/helpers/runner-harness.ts";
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
  writeJson,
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

test("a resume launch keeps its nudge marker in the facts and the report", async () => {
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
  observer.finish({ ok: true, exit: 0, summary: "done", value: null });

  const facts = sessionFacts(
    f.session,
    { records: [], lastSeq: 0 },
    "complete"
  );

  assert.equal(facts.invocations.length, 2);
  assert.equal(
    narrow(facts.invocations[1], withFields({ nudge: flag })).nudge,
    true
  );

  const report = fs.readFileSync(
    writeDiagnosticsPair(f.session, [facts]).path,
    "utf-8"
  );

  assert.match(report, /ok · nudge/u);
});

test("a stored nudge marker that is not boolean is dropped", () => {
  const f = sessionFixture({ memory: true });

  captureRuns(f.session, [
    {
      phase: "plan-review",
      attempt: 1,
      platform: "codex",
      model: "m",
      mode: "cli",
      surface: "cli",
      launched: true,
      outcome: "ok",
      slot: "codex[0]",
      subject: "aaaaaaaaaaaaaaaa",
      nudge: "yes",
    },
    {
      phase: "plan-review",
      attempt: 2,
      platform: "codex",
      model: "m",
      mode: "cli",
      surface: "cli",
      launched: true,
      outcome: "ok",
      slot: "codex[0]",
      subject: "aaaaaaaaaaaaaaaa",
      nudge: 1,
    },
  ]);

  const facts = sessionFacts(
    f.session,
    { records: [], lastSeq: 0 },
    "complete"
  );

  assert.ok(facts.invocations.every((i) => !("nudge" in i)));

  const report = fs.readFileSync(
    writeDiagnosticsPair(f.session, [facts]).path,
    "utf-8"
  );

  assert.doesNotMatch(report, /ok · nudge/u);
});

/** The facts of one review slot chain per listed slot, in launch order. */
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
      heuristics(chainFacts(launches).facts)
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
  const { session, facts } = chainFacts([
    stalled,
    stalledResume,
    stalledResume,
    recovered,
  ]);

  const report = fs.readFileSync(
    writeDiagnosticsPair(session, [facts]).path,
    "utf-8"
  );

  assert.equal((report.match(/(?:timeout|ok) · nudge/gu) ?? []).length, 3);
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

  const finding = heuristics(
    sessionFacts(f.session, { records: [], lastSeq: 0 }, "complete")
  ).find(({ source }) => source === "H1");

  assert.match(
    defined(finding).evidence,
    /failed \(opencode\/slow-model ×2, opencode\/fast-model ×1\)/u
  );
});

test("an attempt row that the callback and the reply both report persists once", async () => {
  const f = diagnosedSession();

  f.deps.delegate = async (_platform, request) => {
    await Promise.resolve();

    const row = {
      platform: "claude" as const,
      model: "m",
      effort: null,
      mode: "cli" as const,
      launched: true,
      outcome: "ok",
    };

    request.onInvocation?.(row);

    const facts = sessionFacts(
      f.session,
      { records: [], lastSeq: 0 },
      "complete"
    );

    assert.equal(facts.invocations.length, 1);

    return {
      outcome: {
        status: "ok",
        text: "answer",
        sessionId: null,
      },
      invocations: [row],
    };
  };

  const observer = defined(observe(f, "delegate run"));

  await observer.deps.delegate(
    "claude",
    slotRequest(f.session, "claude[0]"),
    "cli"
  );
  assert.equal(
    sessionFacts(f.session, { records: [], lastSeq: 0 }, "complete").invocations
      .length,
    1
  );
});

test("an attempt row persists when its launch throws", async () => {
  const f = diagnosedSession();

  const row = {
    platform: "claude" as const,
    model: "m",
    effort: null,
    mode: "cli" as const,
    launched: false,
    outcome: "launch-failed",
  };

  f.deps.delegate = (_platform, request) => {
    request.onInvocation?.(row);
    throw new Error("launch");
  };

  const observer = defined(observe(f, "delegate run"));

  await assert.rejects(
    observer.deps.delegate(
      "claude",
      slotRequest(f.session, "claude[0]"),
      "cli"
    ),
    /launch/u
  );
  assert.equal(
    sessionFacts(f.session, { records: [], lastSeq: 0 }, "complete").invocations
      .length,
    1
  );
});

test("the first persisted row keeps its preflight lifecycle steps", async (t) => {
  const f = diagnosedSession();

  try {
    const { nodeDeps } =
      await import("../../../skills/dispatch/scripts/toolkit/node-deps.ts");

    t.mock.method(fs, "existsSync", () => true);
    const stat = fs.statSync;
    t.mock.method(fs, "statSync", (filePath: fs.PathLike) => {
      try {
        return stat(filePath);
      } catch {
        const fallback = stat(process.execPath);
        fallback.mode = 0o755;

        return fallback;
      }
    });
    t.mock.method(nodeProcess, "start", () => ({
      pid: 50,
      done: Promise.resolve({
        exit: 2,
        stdout: "",
        stdoutPath: "/unused",
        stderrTail: "permission denied",
        durationMs: 1,
        timedOut: false,
        truncated: false,
      }),
    }));
    const native = nodeDeps();
    f.deps.delegate = native.delegate;

    const observer = defined(observe(f, "delegate run"));

    const result = await observer.deps.delegate(
      "opencode",
      slotRequest(f.session, "opencode[0]", { cwd: f.root, timeoutMs: 60_000 }),
      "cli"
    );

    const facts = sessionFacts(
      f.session,
      { records: [], lastSeq: 0 },
      "complete"
    );

    assert.ok((result.invocations[0]?.lifecycleSteps?.length ?? 0) > 0);
    assert.deepEqual(
      facts.invocations[0]?.lifecycleSteps,
      result.invocations[0]?.lifecycleSteps
    );
  } finally {
    t.mock.restoreAll();
  }
});

test("attempt persistence retries a failed write without repeating successful writes", async () => {
  const f = diagnosedSession();

  const observer = defined(observe(f, "delegate run"));

  // Counts each stored capture write; a failed write rolls back and leaves no entry.
  writeDb(f.session, (tx) => {
    tx.exec(
      "CREATE TABLE capture_writes(key TEXT NOT NULL);\nCREATE TRIGGER log_insert AFTER INSERT ON docs WHEN NEW.key NOT LIKE '%.failure.json' BEGIN INSERT INTO capture_writes VALUES (NEW.key); END;\nCREATE TRIGGER log_update AFTER UPDATE ON docs WHEN NEW.key NOT LIKE '%.failure.json' BEGIN INSERT INTO capture_writes VALUES (NEW.key); END"
    );
  });

  const takeWrites = () =>
    writeDb(f.session, (tx) => {
      const { n } = narrow(
        tx.prepare("SELECT count(*) AS n FROM capture_writes").get(),
        withFields({ n: numeric })
      );

      tx.exec("DELETE FROM capture_writes");

      return n;
    });

  takeWrites();

  // The first callback write fails; the stub restores writes as the call returns.
  const restoreWrites = failCaptureWrites(f.session);

  const row = {
    platform: "claude" as const,
    model: "m",
    effort: null,
    mode: "cli" as const,
    launched: true,
    outcome: "ok",
    startMs: 0,
    endMs: 30,
  };

  f.deps.delegate = async (_platform, request) => {
    await Promise.resolve();
    request.onInvocation?.(row);
    restoreWrites();

    return {
      outcome: {
        status: "ok",
        text: "answer",
        sessionId: null,
      },
      invocations: [row],
    };
  };

  await observer.deps.delegate(
    "claude",
    slotRequest(f.session, "claude[0]"),
    "cli"
  );
  assert.equal(takeWrites(), 1, "return retries failed callback persistence");
  assert.equal(
    listCaptures(f.session).filter(({ name }) => name.endsWith(".failure.json"))
      .length,
    1,
    "the failed callback write leaves one storage-failure marker"
  );
  assert.deepEqual(
    sessionFacts(
      f.session,
      { records: [], lastSeq: 0 },
      "complete"
    ).invocations.map((i) => [i.startMs, i.endMs]),
    [[0, 30]]
  );
  const second = { ...row };
  f.deps.delegate = async (_platform, request) => {
    await Promise.resolve();
    request.onInvocation?.(second);

    return {
      outcome: {
        status: "ok",
        text: "answer",
        sessionId: null,
      },
      invocations: [second],
    };
  };

  await observer.deps.delegate(
    "claude",
    slotRequest(f.session, "claude[0]"),
    "cli"
  );
  assert.equal(
    takeWrites(),
    1,
    "return does not repeat successful callback persistence"
  );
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
  observer.finish({ ok: true, exit: 0, summary: "done", value: null });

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
    observer.finish({ ok: true, exit: 0, summary: "done", value: null });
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
    dispatchRole: "reviewer",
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
    dispatchRole: "reviewer",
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

test("agy delegate invocations render resolved model and effort in diagnostics report", async () => {
  const f = diagnosedSession();

  const turnInit = buildGenMetadataBlob({
    input: 100,
    output: 20,
    cacheRead: 50,
    reasoning: 10,
    modelSlug: "gemini-4-argon-trial",
    displayName: "Gemini 4 Argon (Medium)",
    lastStepIndex: 1,
  });

  const turnResume = buildGenMetadataBlob({
    input: 150,
    output: 30,
    cacheRead: 60,
    reasoning: 15,
    modelSlug: "gemini-3.8-flash-tiered",
    displayName: "Gemini 3.8 Flash (High)",
    lastStepIndex: 5,
  });

  const agyFs = {
    ...usageFs({
      "/home/.gemini/antigravity-cli/conversations/conv-init.db": "sqlite",
      "/home/.gemini/antigravity-cli/conversations/conv-resume.db": "sqlite",
    }),
    readDb: agyDb((file) =>
      file.includes("conv-init") ? [turnInit] : [turnInit, turnResume]
    ),
  };

  const usageOf = (stdout: string) =>
    measureLaunch({
      read: sessionReadOf(agy, stdout, { fs: agyFs, startMs: 0, endMs: 1 }),
      stdout: agy.report(stdout).usage,
      ok: true,
      baseline: NEW_SESSION,
    }).usage;

  const stdoutInit = JSON.stringify({
    conversation_id: "conv-init",
    usage: {
      input_tokens: 100,
      output_tokens: 20,
      cache_read_tokens: 50,
      thinking_tokens: 10,
    },
  });

  const stdoutResume = JSON.stringify({
    conversation_id: "conv-resume",
    usage: {
      input_tokens: 250,
      output_tokens: 50,
      cache_read_tokens: 110,
      thinking_tokens: 25,
    },
  });

  const usageInit = usageOf(stdoutInit);
  const usageResume = usageOf(stdoutResume);

  f.deps.delegate = async (_platform, request) => {
    await Promise.resolve();
    const isResume = Boolean(request.resume);
    const usage = isResume ? usageResume : usageInit;

    const row = {
      platform: "agy" as const,
      model: usage?.actualModels?.[0] ?? request.model,
      effort:
        usage?.actualEffort === undefined ? request.effort : usage.actualEffort,
      mode: "cli" as const,
      launched: true,
      outcome: "ok",
      ...(isResume && { nudge: true as const }),
      ...(usage && { usage }),
    };

    request.onInvocation?.(row);

    return {
      outcome: {
        status: "ok",
        text: "answer",
        sessionId: null,
      },
      invocations: [row],
    };
  };

  const observer = defined(observe(f, "delegate run"));

  const dir = path.join(f.session, "work");
  await observer.deps.delegate(
    "agy",
    slotRequest(dir, "agy[0]", { model: "launch-m1", effort: "low" }),
    "cli"
  );
  await observer.deps.delegate(
    "agy",
    slotRequest(dir, "agy[0]", {
      model: "launch-m2",
      effort: "low",
      resume: "conv-1",
    }),
    "cli"
  );
  observer.finish({ ok: true, exit: 0, summary: "done", value: null });

  const fold: Fold = { records: [], lastSeq: 0 };
  const facts = sessionFacts(f.session, fold, "complete");
  assert.equal(facts.invocations.length, 2);

  const reportPath = writeDiagnosticsPair(f.session, [facts]).path;
  const report = fs.readFileSync(reportPath, "utf-8");

  assert.match(report, /### Tokens by stage/u);
  assert.match(
    report,
    /^\| delegate \| agy \| delegate \| gemini-4-argon \| medium \|/mu
  );
  assert.match(
    report,
    /^\| delegate \| agy \| delegate \| gemini-3.8-flash \| high \|/mu
  );
  assert.doesNotMatch(report, /gemini-4-argon \(configured\)/u);
  assert.doesNotMatch(report, /gemini-3.8-flash \(configured\)/u);

  assert.doesNotMatch(report, /gemini-4-argon \(reported: gemini-4-argon\)/u);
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

/** An observed plan review: codex[0] with the reserve claude[0], in generation 2 of round 1. */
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
      observer.finish({ ok: true, exit: 0, summary: "done", value: null });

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
        outcome: "launch-failed",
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
      attempts: [TIMED_SPAN],
    },
    {
      slot: "native[0]",
      responder: "claude[0]",
      attempts: [TIMED_SPAN, { surface: "native" }],
    },
  ]);
  assert.deepEqual(rounds?.[0]?.slots, [
    {
      slot: "codex[0]",
      responder: "claude[0]",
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
          model: "m",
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
          model: "m",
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
      attempts: [TIMED_SPAN],
    },
  ]);
});

test("native substitution keeps the measured CLI span", () => {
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

  const report = fs.readFileSync(
    writeDiagnosticsPair(f.session, [facts]).path,
    "utf-8"
  );

  assert.match(report, /codex\[0\][^|]* \| <1s \| 1s \| <1s \| ✓ \|/u);
  assert.doesNotMatch(report, /\(lower bound\)/u);
  assert.match(report, /\| delegate \| 1 \| 1s \|/u);
  assert.match(report, /\| delegate \| 2 \| 1s \|/u);
});

test("failed native reserve keeps the measured CLI spans", () => {
  const f = diagnosedSession();

  const roster = [
    rosterSlot("codex[0]", "codex"),
    rosterSlot("claude[0]", "claude"),
  ];

  saveReviewedRound({
    session: f.session,
    review: "plan-a",
    round: 1,
    roster,
    outcomes: [{ slot: "codex[0]", state: "failed", cls: "refusal" }],
  });
  const subject = roundSubject(f.session, "plan-a", 1);
  captureRuns(f.session, [
    {
      ...attempt(subject, {
        slot: "codex[0]",
        platform: "codex",
        model: "m",
        outcome: "timeout",
      }),
      startMs: 0,
      endMs: 1000,
    },
    {
      ...attempt(subject, {
        slot: "claude[0]",
        platform: "claude",
        model: "m",
      }),
      startMs: 0,
      endMs: 5000,
    },
  ]);

  const observer = defined(observe(f, "review run", "plan"));

  defined(observer).observer.event({
    kind: "native",
    subject: path.join(
      f.session,
      ".state",
      "reviews",
      "plan-a",
      "round-1",
      "gen-1"
    ),
    slot: "codex[0]",
    platform: "native",
    attempt: 1,
    state: "failed",
  });
  observer.finish({ ok: true, exit: 0, summary: "done", value: null });

  const facts = sessionFacts(
    f.session,
    { records: [], lastSeq: 0 },
    "complete"
  );

  assert.deepEqual(facts.roundTiming?.[0]?.slots[0]?.attempts, [
    { surface: "cli", startMs: 0, endMs: 1000, outcome: "timeout" },
    { surface: "native" },
  ]);

  const report = fs.readFileSync(
    writeDiagnosticsPair(f.session, [facts]).path,
    "utf-8"
  );

  assert.match(report, /claude\[0\] \| <1s \| 5s \| <1s \| ✓ \|/u);
  assert.match(report, /codex\[0\] \| <1s \| 1s \| 4s \| — \|/u);
  assert.match(report, /\| delegate \| 1 \| 5s \|/u);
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
    exit: 0,
    summary: "ok",
    value: { next: "review", reason: "round-pending" },
    recoverySelection,
  };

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
  ordinary.finish({ ok: true, exit: 0, summary: "ok", value: {} });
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
      ok: true,
      summary: JSON.stringify(value),
      exit: 0,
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
  assert.deepEqual(listCaptures(f.session), []);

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
