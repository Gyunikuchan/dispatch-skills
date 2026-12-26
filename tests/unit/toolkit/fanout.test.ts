import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { readConfig } from "../../../skills/dispatch/scripts/lib/config.ts";
import {
  lastSeq,
  listDocs,
  putDoc,
  readDb,
  writeDb,
} from "../../../skills/dispatch/scripts/lib/session-db.ts";
import type { DocStore } from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { CONTINUE_PROMPT } from "../../../skills/dispatch/scripts/platforms/launch-prompt.ts";
import { GUARDRAIL_HEADER } from "../../../skills/dispatch/scripts/platforms/sensitive-paths.ts";
import type {
  Invocation,
  ModeId,
  SessionBaseline,
} from "../../../skills/dispatch/scripts/platforms/types.ts";
import type { RosterSlot } from "../../../skills/dispatch/scripts/policy/roster.ts";
import type { DiagnosticEvent } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostic-events.ts";
import {
  fallbackNote,
  resolveLaunch,
  underfillNote,
} from "../../../skills/dispatch/scripts/toolkit/fanout/launch.ts";
import {
  fallbacksOf,
  readState,
  savedOutcome,
} from "../../../skills/dispatch/scripts/toolkit/fanout/store.ts";
import type {
  NativeOutcome,
  SlotOutcome,
  Validation,
} from "../../../skills/dispatch/scripts/toolkit/fanout/store.ts";
import {
  anything,
  defined,
  narrow,
  numeric,
  optional,
  readJson,
  text as stringField,
  withFields,
} from "../../helpers/guards.ts";
import {
  scriptDelegate,
  okReply,
  failReply,
} from "../../helpers/reporting-delegate.ts";
import { sessionFixture } from "../../helpers/session-world.ts";
import { coolQuota, fanOutIn, reviewLaunch, slot } from "./helpers/session.ts";
import type { FixtureFanOut } from "./helpers/session.ts";

type Call = Omit<FixtureFanOut, "prompt" | "validate"> &
  Partial<Pick<FixtureFanOut, "prompt" | "validate">>;

type Fixture = ReturnType<typeof sessionFixture>;

const fanOutRound = async (input: Call, f: Parameters<typeof fanOutIn>[1]) =>
  await fanOutIn({ prompt: "question", validate, ...input }, f);

const fanOutcomes = async (...args: Parameters<typeof fanOutRound>) => {
  const { outcomes } = await fanOutRound(...args);

  return outcomes;
};

const docRows = (
  f: { session: string },
  store: DocStore,
  prefix = ".state/quota/"
) => readDb(f.session, (db) => listDocs(db, store, prefix));

const observationRows = (f: { session: string }) =>
  docRows(f, "quota").filter((row) => !row.key.endsWith("/generation.json"));

const keyHash = (...parts: (string | null)[]) =>
  createHash("sha256")
    .update(JSON.stringify(["v2", ...parts]))
    .digest("hex");

/** Seeds a wrong-shape row at each key, so reading it fails validation, then makes every later insert into `store` abort, so only the breaker store faults and the manifest read still passes. */
const faultStore = (
  f: { session: string },
  store: DocStore,
  keys: string[]
) => {
  writeDb(f.session, (tx) => {
    for (const key of keys) {
      putDoc(tx, store, key, { wrongShape: true });
    }

    tx.exec(
      `CREATE TRIGGER fault_${store} BEFORE INSERT ON docs WHEN NEW.store = '${store}' BEGIN SELECT RAISE(ABORT, 'store faulted'); END`
    );
  });
};

const recordFailures = (f: ReturnType<typeof sessionFixture>) => {
  const failed: string[] = [];

  f.caller.observer = {
    event: (event) => {
      if (
        event.kind === "slot" &&
        event.state === "failed" &&
        event.replay !== true
      ) {
        failed.push(event.slot);
      }
    },
  };

  return failed;
};

const validate = (text: string) =>
  text.trim()
    ? { ok: true as const, text: text.trim() }
    : { ok: false as const, cls: "empty-output" as const, reason: "empty" };

const validateBlocked = (text: string): Validation =>
  text === "BLOCKED"
    ? {
        ok: false,
        cls: "blocked",
        reason: "blocked: Artifact denied",
        blocked: { reason: "Artifact denied", reasonHash: "hash-1" },
      }
    : validate(text);

const finalReportOnly = (text: string): Validation =>
  text === "FINAL"
    ? { ok: true, text }
    : { ok: false, cls: "no-report", reason: "uncovered-scope: none" };

const validateInvalid = (text: string): Validation =>
  text === "invalid"
    ? { ok: false, cls: "no-report", reason: "missing" }
    : validate(text);

const gate = () => {
  let resolve!: () => void;

  // oxlint-disable-next-line promise/avoid-new, promise/param-names -- deferred handle needs an externally-resolved promise; release assigns the outer resolver
  const promise = new Promise<void>((release) => {
    resolve = release;
  });

  return { promise, resolve };
};

const nativeOf = (outcome: SlotOutcome | undefined) => {
  assert.equal(outcome?.state, "native");

  return outcome;
};

const at = (outcomes: readonly SlotOutcome[], id: string) =>
  outcomes.find((outcome) => outcome.slot === id);

const nativeAt = (outcomes: readonly SlotOutcome[], id: string) =>
  nativeOf(at(outcomes, id));

/** The host's report that a native attempt ended. */
const gone = ({ attempt }: { attempt: string }, reason = "gone") => ({
  attempt,
  reason,
  reasonHash: "h1",
});

/** Sorted, because the call's own return order is not part of the contract. */
const outcomeStates = (outcomes: readonly SlotOutcome[]) =>
  outcomes.map((outcome) => `${outcome.slot}:${outcome.state}`).toSorted();

const modelsAndResumes = (f: Fixture) =>
  f.launches.map(({ request }) => [request.model, request.resume]);

const recordPrompts = (f: Fixture) => {
  const prompts: string[] = [];
  const { delegate } = f.deps;

  f.deps.delegate = async (platform, request, mode) => {
    prompts.push(fs.readFileSync(request.promptPath, "utf-8"));

    return await delegate(platform, request, mode);
  };

  return prompts;
};

const assertWrappedNativePrompt = (
  native: Extract<SlotOutcome, { state: "native" }>
) => {
  const prompt = fs.readFileSync(native.promptPath, "utf-8");
  const exceptions = prompt.match(/^\[REPLY FILE EXCEPTION\].*$/gmu) ?? [];
  const sections = prompt.match(/^## Native reply\n\nWork in /gmu) ?? [];

  assert.ok(prompt.startsWith(GUARDRAIL_HEADER));
  assert.match(prompt, /\[SESSION ARTIFACTS\]/u);
  assert.equal(exceptions.length, 1);
  assert.ok(exceptions[0]?.includes(`\`${native.replyPath}\``));
  assert.equal(sections.length, 1);
  assert.equal(
    prompt.split(`to \`${native.replyPath}\`; do not return it inline`).length,
    2
  );
};

const hasBlockedReason = (outcome: unknown, reasonHash: string) =>
  typeof outcome === "object" &&
  outcome !== null &&
  "blocked" in outcome &&
  Array.isArray(outcome.blocked) &&
  outcome.blocked.some(
    (entry: unknown) =>
      typeof entry === "object" &&
      entry !== null &&
      "reasonHash" in entry &&
      entry.reasonHash === reasonHash
  );

const seedCall = (
  dir: string,
  outcomes: readonly SlotOutcome[],
  wave?: "pending" | "done"
) => {
  for (const name of ["slots", "prompts", "replies"]) {
    fs.mkdirSync(path.join(dir, name), { recursive: true });
  }

  for (const outcome of outcomes) {
    fs.writeFileSync(
      path.join(dir, "prompts", `${outcome.slot}.md`),
      "question"
    );
    fs.writeFileSync(
      path.join(dir, "slots", `${outcome.slot}.json`),
      JSON.stringify(outcome)
    );
  }

  if (wave) {
    fs.writeFileSync(path.join(dir, "fanout.json"), JSON.stringify({ wave }));
  }
};

const savedAnswer = (id: string, text: string): SlotOutcome => ({
  slot: id,
  state: "done",
  text,
  responder: {
    slot: id,
    platform: defined(id.split("[")[0]),
    model: "good",
    native: false,
  },
});

/** `attempt` is `<physical slot>#<nonce>`; `id` is the logical slot. */
const seedNative = (
  dir: string,
  id: string,
  attempt: string,
  {
    wave,
    failure,
  }: { wave?: "pending" | "done"; failure?: NativeOutcome["failure"] } = {}
): NativeOutcome => {
  const native: NativeOutcome = {
    slot: id,
    state: "native",
    promptPath: path.join(dir, "prompts", `${id}.native.md`),
    replyPath: path.join(dir, "replies", `${id}.${attempt.split("#")[1]}.md`),
    platform: defined(attempt.split("[")[0]),
    attempt,
    cwd: path.dirname(dir),
    model: "good",
    launchAs: "launch: model good, no effort set",
    ...(failure && { failure }),
  };

  seedCall(dir, [native], wave);

  return native;
};

/** An `undefined` override drops the field. */
const seedSlotState = (
  dir: string,
  platform: string,
  overrides: {
    physicalSlot?: string;
    model?: string;
    pending?: "stall" | "report";
    baseline?: SessionBaseline | undefined;
    resumesUsed?: number;
    reportResumes?: number;
    sessionId?: string | null;
    origin?: "handoff";
    openLaunch?: unknown;
  } = {}
) => {
  const logs = path.join(dir, "logs");
  const statePath = path.join(logs, `${platform}[0].state.json`);

  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(
    statePath,
    JSON.stringify({
      physicalSlot: `${platform}[0]`,
      platform,
      model: "good",
      pending: "stall",
      baseline: { known: true },
      resumesUsed: 0,
      reportResumes: 0,
      sessionId: "ses_abc",
      origin: "own",
      mode: "cli",
      ...overrides,
    })
  );

  return { statePath, logPath: path.join(logs, `${platform}[0].log`) };
};

test("each reply is validated under its logical slot, also a reserve's", async () => {
  const f = sessionFixture({ memory: true });

  const seen: string[] = [];

  const check = (text: string, source: string) => {
    seen.push(source);

    return validate(text);
  };

  f.caller.host = "codex";
  f.script("opencode", "good", failReply("auth", "unavailable"));
  f.script("copilot", "good", "reserve");

  const input = {
    dir: path.join(f.session, "confirmation"),
    slots: [
      slot("opencode"),
      slot("copilot", "good", true),
      slot("codex", "good", false, true),
    ],
    validate: check,
  };

  const first = await fanOutcomes(input, f);
  fs.writeFileSync(nativeAt(first, "codex[0]").replyPath, "native");

  const second = await fanOutcomes(input, f);
  const reserved = at(second, "opencode[0]");

  assert.ok(reserved?.state === "done");
  assert.equal(reserved.responder?.slot, "copilot[0]");
  assert.deepEqual(new Set(seen), new Set(["opencode[0]", "codex[0]"]));
});

test("diagnostics retain terminal routing and unlaunched failure classes", async () => {
  const f = sessionFixture({ memory: true });

  const events: DiagnosticEvent[] = [];
  f.caller.observer = {
    event: (e) => {
      events.push(e);
    },
  };

  f.deps.modes = () => [];

  const result = await fanOutcomes(
    { dir: path.join(f.session, "unlaunched"), slots: [slot("claude")] },
    f
  );

  assert.equal(result[0]?.state, "failed");
  assert.equal(f.launches.length, 0);
  assert.ok(
    events.some(
      (e: DiagnosticEvent) =>
        e.kind === "routing" && e.state === "stop" && e.cls === "not-found"
    )
  );
  assert.ok(
    events.some(
      (e: DiagnosticEvent) =>
        e.kind === "slot" && e.state === "failed" && e.cls === "not-found"
    )
  );
  events.length = 0;
  f.deps.modes = () => ["cli"];
  f.script("claude", "good", failReply("auth", "private"));
  await fanOutcomes(
    { dir: path.join(f.session, "terminal"), slots: [slot("claude")] },
    f
  );
  assert.equal(
    events.filter(
      (e: DiagnosticEvent) =>
        e.kind === "routing" && e.state === "stop" && e.cls === "auth"
    ).length,
    2,
    "voice and wave exhaustion use the same terminal contract"
  );
});

test("fan-out launches concurrent slots in roster order and persists before hooks", async () => {
  const f = sessionFixture({ memory: true });

  const dir = path.join(f.session, ".state", "fanout");
  const waiting: (() => void)[] = [];
  scriptDelegate(f, async (_platform, request) => {
    assert.equal(fs.readFileSync(request.promptPath, "utf-8"), "question");
    // oxlint-disable-next-line promise/avoid-new -- barrier coordinates three concurrent delegates; no async rewrite preserves the rendezvous
    await new Promise<void>((resolve) => {
      waiting.push(resolve);

      if (waiting.length === 3) {
        for (const done of waiting) {
          done();
        }
      }
    });

    return "answer";
  });

  let hooks = 0;
  f.deps.hook = () => {
    hooks += 1;

    if (hooks === 1) {
      throw new Error("crash");
    }
  };

  await assert.rejects(
    fanOutcomes(
      { dir, slots: [slot("claude"), slot("agy"), slot("codex")] },
      f
    ),
    /crash/u
  );
  assert.equal(hooks, 3);
  assert.equal(fs.readdirSync(path.join(dir, "slots")).length, 3);
  f.deps.delegate = () => {
    throw new Error("must reuse");
  };

  delete f.deps.hook;

  const fanOutResult = await fanOutcomes(
    { dir, slots: [slot("claude"), slot("agy"), slot("codex")] },
    f
  );

  assert.deepEqual(
    fanOutResult.map((x) => x.state),
    ["done", "done", "done"]
  );
});

test("a CLI voice runs sandboxed unless its roster slot opts out", async () => {
  const f = sessionFixture({ memory: true });

  scriptDelegate(f, () => "answer");
  await fanOutcomes(
    {
      dir: path.join(f.session, "fanout"),
      slots: [slot("claude"), { ...slot("codex"), sandbox: false }],
    },
    f
  );

  assert.deepEqual(
    Object.fromEntries(
      f.launches.map(({ platform, request }) => [platform, request.sandbox])
    ),
    { claude: true, codex: false }
  );
});

test("a slot name that would leave the round's directory stops the fan-out before any launch", async () => {
  const f = sessionFixture({ memory: true });

  scriptDelegate(f, () => "answer");
  await assert.rejects(
    fanOutcomes(
      {
        dir: path.join(f.session, "fanout"),
        slots: [{ ...slot("claude"), slot: "../../escape" }],
      },
      f
    ),
    /Invalid roster slot/u
  );
  assert.deepEqual(f.launches, []);
});

test("fan-out cascades validation models modes quota and one reserve", async () => {
  const f = sessionFixture({ memory: true });

  f.script("claude", "bad", failReply("model-not-found", "missing"));
  f.script("claude", "good", "accepted");
  f.script("agy", "bad", failReply("quota", "quota"));
  f.script("agy", "good", "");
  f.script("copilot", "good", "reserve answer");
  f.script("opencode", "good", failReply("auth", "auth"));

  const slots = [
    slot("claude", ["bad", "good"]),
    slot("agy", ["bad", "good"]),
    slot("opencode"),
    slot("copilot", "good", true),
  ];

  const outcomes = await fanOutcomes(
    { dir: path.join(f.session, "fanout"), slots },
    f
  );

  assert.deepEqual(
    outcomes.map((x) => x.state),
    ["done", "failed", "done"]
  );
  assert.deepEqual(
    f.launches.map((x) => `${x.platform}:${x.request.model}`),
    [
      "claude:bad",
      "agy:bad",
      "opencode:good",
      "claude:good",
      "agy:good",
      "copilot:good",
    ]
  );
  const outcome = defined(outcomes[2]);

  assert.equal(outcome.state === "done" && outcome.text, "reserve answer");

  // Empty-output breaker rows hold streak records, not cooldown observations.
  assert.equal(observationRows(f).length, 1);
  f.deps.modes = () => ["cli", "desktop"];
  scriptDelegate(f, (_platform, _request, mode) =>
    mode === "cli" ? failReply("quota", "quota") : "desktop"
  );

  const modes = await fanOutcomes(
    { dir: path.join(f.session, "modes"), slots: [slot("agy")] },
    f
  );

  const modeOutcome = defined(modes[0]);

  assert.equal(modeOutcome.state === "done" && modeOutcome.text, "desktop");
});

const unavailable = (platform: string) => ({
  platform,
  model: "bad",
  cls: "empty-output",
  reason: "Model unavailable",
});

test("fallbacks name each failed CLI model and the voice that took its slot", async () => {
  const f = sessionFixture({ memory: true });

  const missing = {
    status: "fail" as const,
    cls: "empty-output" as const,
    detail: "Model unavailable",
  };

  f.caller.host = "copilot";
  f.script("claude", "bad", missing);
  f.script("claude", "good", "fallback answer");
  f.script("agy", "bad", missing);
  f.script("opencode", "good", "first answer");
  f.script("codex", "bad", missing);

  const dir = path.join(f.session, "fallbacks");

  const call = async () =>
    await fanOutcomes(
      {
        dir,
        slots: [
          slot("claude", ["bad", "good"]),
          slot("agy", "bad"),
          slot("opencode"),
          slot("codex", "bad"),
          slot("copilot", "host", true),
        ],
      },
      f
    );

  const taken = [
    {
      slot: "claude[0]",
      failed: [unavailable("claude")],
      by: { platform: "claude", model: "good" },
    },
    {
      slot: "agy[0]",
      failed: [unavailable("agy")],
      by: { platform: "copilot", model: "host" },
    },
  ];

  const bySlot = () =>
    fallbacksOf(dir).toSorted((a, b) => b.slot.localeCompare(a.slot));

  const first = await call();
  const reserve = nativeOf(first[1]);
  assert.equal(first[3]?.state, "failed");
  assert.deepEqual(bySlot(), taken, "a slot with no answer is no fallback");

  fs.writeFileSync(reserve.replyPath, "reserve answer");
  // A retry that answers on its own model drops the earlier failure.
  f.script("codex", "bad", "recovered");
  const second = await call();
  assert.deepEqual(
    second.map((outcome) => outcome.state),
    ["done", "done", "done", "done"]
  );
  assert.deepEqual(bySlot(), taken, "the record survives the consume call");
});

test("fallbacks name only the models that failed before the answering one", async () => {
  const f = sessionFixture({ memory: true });
  const failure = { status: "fail", cls: "quota", detail: "quota" } as const;
  let now = 0;
  f.deps.clock = () => now;
  f.deps.modes = () => ["cli", "desktop"];

  const reportOf = async (
    name: string,
    slots: Call["slots"],
    answers: (platform: string, model: unknown, mode: string) => boolean
  ) => {
    const dir = path.join(f.session, name);
    scriptDelegate(f, (platform, request, mode) =>
      answers(platform, request.model, mode) ? "answer" : failure
    );

    const [outcome] = await fanOutcomes({ dir, slots }, f);

    assert.equal(outcome?.state, "done", name);

    return fallbacksOf(dir).map(({ failed, by }) => ({
      failed: failed.map((entry) => entry.model),
      by: by.model,
    }));
  };

  const pair = [slot("agy", ["a", "b"])];

  assert.deepEqual(
    await reportOf(
      "first-model",
      pair,
      (_platform, _model, mode) => mode === "desktop"
    ),
    [],
    "the first model answers in a later mode"
  );
  assert.deepEqual(
    await reportOf(
      "second-model",
      pair,
      (_platform, model, mode) => mode === "desktop" && model === "b"
    ),
    [{ failed: ["a"], by: "b" }]
  );
  assert.deepEqual(
    await reportOf(
      "deadline",
      [slot("claude", ["slow", "unstarted"]), slot("copilot", "good", true)],
      (platform) => {
        now += platform === "claude" ? 31 * 60 * 1000 : 0;

        return platform === "copilot";
      }
    ),
    [{ failed: ["slow"], by: "good" }],
    "a model that the deadline kept from starting did not fail"
  );
});

test("an open empty-output breaker reports only the model that tripped it", async () => {
  const f = sessionFixture({ memory: true });

  f.script("codex", "dead", "");
  f.script("copilot", "good", "reserve answer");
  const reserve = slot("copilot", "good", true);

  const run = async (name: string, models: string[]) => {
    const dir = path.join(f.session, name);
    await fanOutcomes({ dir, slots: [slot("codex", models), reserve] }, f);

    return fallbacksOf(dir);
  };

  await run("trip-1", ["dead"]);
  await run("trip-2", ["dead"]);

  assert.deepEqual(await run("tripped", ["healthy", "dead"]), [
    {
      slot: "codex[0]",
      failed: [
        {
          platform: "codex",
          model: "dead",
          cls: "empty-output",
          reason: "empty-output-breaker",
        },
      ],
      by: { platform: "copilot", model: "good" },
    },
  ]);
});

test("the fallback note shows three bounded entries and counts the rest", () => {
  const note = fallbackNote(
    [0, 1, 2, 3].map((index) => ({
      slot: `claude[${index}]`,
      failed: [
        {
          platform: "claude",
          model: "bad",
          cls: "empty-output",
          reason: "é".repeat(200),
        },
      ],
      by: { platform: "claude", model: "good" },
    }))
  );

  const [lead, ...entries] = note.split("; ");
  const rest = entries.pop();
  assert.equal(lead, "");
  assert.equal(rest, "+1 more fallbacks in result");
  assert.equal(entries.length, 3);

  for (const [index, entry] of entries.entries()) {
    assert.ok(
      entry.startsWith(`fallback claude[${index}]: good took over from bad (é`)
    );
    assert.ok(Buffer.byteLength(entry, "utf-8") <= 160);
  }
});

test("a fault in the fallback record never fails the voice or the report", async (t) => {
  const f = sessionFixture({ memory: true });

  f.script("claude", "bad", failReply("empty-output", "Model unavailable"));
  f.script("claude", "good", "fallback answer");
  const dir = path.join(f.session, "faulted");
  const rename = fs.renameSync;

  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (path.basename(to) === "fanout.json") {
      throw new Error("state write faulted");
    }

    rename(from, to);
  });

  const [outcome] = await fanOutcomes(
    { dir, slots: [slot("claude", ["bad", "good"])] },
    f
  );

  assert.equal(outcome?.state, "done");
  fs.writeFileSync(path.join(dir, "fanout.json"), "{ torn");
  assert.deepEqual(fallbacksOf(dir), []);
});

test("voice deadline: targets share the wave budget across validation retries", async () => {
  const f = sessionFixture({ memory: true });

  const budgets: number[] = [];
  let now = 0;
  f.deps.clock = () => now;
  scriptDelegate(f, (_platform, request) => {
    budgets.push(request.timeoutMs);
    now += 100;

    return request.model === "bad" ? "" : "accepted";
  });

  const outcomes = await fanOutcomes(
    {
      dir: path.join(f.session, "validate"),
      slots: [slot("claude", ["bad", "good"])],
    },
    f
  );

  assert.equal(outcomes[0]?.state, "done");
  assert.deepEqual(budgets, [1_800_000, 1_799_900]);
});

test("no-report resume retries the report in the saved session, up to three times", async () => {
  const f = sessionFixture({ memory: true });

  const dir = path.join(f.session, "no-report");
  const texts = ["Draft one", "Draft two", "FINAL"];
  scriptDelegate(f, (platform, request, mode) => {
    const index = f.launches.length - 1;
    fs.appendFileSync(request.logPath, `launch ${index + 1}\n`);

    const row = {
      platform,
      model: request.model,
      mode,
      effort: null,
      launched: true,
    };

    return {
      outcome: {
        status: "ok",
        text: defined(texts[index]),
        sessionId: index === 0 ? "session-one" : null,
      },
      stallResumes: index < 2 ? ["session-one"] : [],
      // A report resume launch is itself a nudge; only later stall resumes count against the runner limit.
      invocations: [
        {
          ...row,
          outcome: "ok",
          ...(index > 0 && { nudge: true as const }),
        },
        ...(index < 2
          ? [{ ...row, outcome: "timeout", nudge: true as const }]
          : []),
      ],
    };
  });

  const outcomes = await fanOutcomes(
    {
      dir,
      slots: [slot("claude")],
      validate: finalReportOnly,
      review: reviewLaunch(f),
    },
    f
  );

  assert.equal(outcomes[0]?.state, "done");
  assert.deepEqual(
    f.launches.map(({ request }) => [request.resume, request.resumesUsed]),
    [
      [null, 0],
      ["session-one", 1],
      ["session-one", 2],
    ],
    "a resume without a new session id keeps the last valid one"
  );

  const [first, ...retries] = f.launches.map((launch) => launch.request);

  assert.ok(first);
  assert.equal(first.nudge, undefined);

  for (const retry of retries) {
    assert.match(retry.nudge ?? "", /uncovered-scope: none/u);
    assert.doesNotMatch(retry.nudge ?? "", /[\r\n]/u);

    for (const key of ["sandbox", "cwd", "model", "effort"] as const) {
      assert.deepEqual(retry[key], first[key], key);
    }
  }

  assert.equal(
    fs.readFileSync(path.join(dir, "logs", "claude[0].log.no-report"), "utf-8"),
    "launch 1\nlaunch 2\n",
    "the slot log is copied before the resumed launch"
  );

  f.launches.length = 0;
  scriptDelegate(f, () => okReply("still prose", "session-one"));

  const [exhausted] = await fanOutcomes(
    {
      dir: path.join(f.session, "limit"),
      slots: [slot("claude")],
      validate: finalReportOnly,
      review: reviewLaunch(f),
    },
    f
  );

  assert.ok(exhausted?.state === "failed");
  assert.equal(exhausted.cls, "no-report");
  assert.deepEqual(
    f.launches.map((launch) => launch.request.resume),
    [null, "session-one", "session-one", "session-one"]
  );
});

test("a reply that is no missing report gets no report resume", async () => {
  const f = sessionFixture({ memory: true });

  scriptDelegate(f, () => okReply("answer", "session-one"));

  const [outcome] = await fanOutcomes(
    {
      dir: path.join(f.session, "cascade"),
      slots: [slot("claude")],
      validate: () => ({ ok: false, cls: "refusal", reason: "refusal: no" }),
      review: reviewLaunch(f),
    },
    f
  );

  assert.ok(outcome?.state === "failed");
  assert.equal(outcome.cls, "refusal");
  assert.equal(f.launches.length, 1);
});

test("the no-report resume limit resets for the next model", async () => {
  const f = sessionFixture({ memory: true });

  scriptDelegate(f, (platform, request, mode) => {
    const row = {
      platform,
      model: request.model,
      mode,
      effort: null,
      launched: true,
    };

    return {
      outcome: {
        status: "ok",
        text: request.model === "second" ? "FINAL" : "draft",
        sessionId: "first-session",
      },
      invocations: [
        {
          ...row,
          outcome: "ok",
          ...((request.resume ?? "") !== "" && { nudge: true as const }),
        },
        { ...row, outcome: "timeout", nudge: true as const },
      ],
      stallResumes: ["first-session"],
    };
  });

  const outcomes = await fanOutcomes(
    {
      dir: path.join(f.session, "models"),
      slots: [slot("claude", ["first", "second"])],
      validate: finalReportOnly,
      review: reviewLaunch(f),
    },
    f
  );

  assert.equal(outcomes[0]?.state, "done");
  assert.deepEqual(
    f.launches.map(({ request }) => [
      request.model,
      request.resume,
      request.resumesUsed,
    ]),
    [
      ["first", null, 0],
      ["first", "first-session", 1],
      ["first", "first-session", 2],
      ["first", "first-session", 3],
      ["second", "first-session", 0],
    ]
  );
});

test("reserve deadline gives a CLI reserve its own 30 minutes after the wave deadline", async () => {
  const f = sessionFixture({ memory: true });

  let now = 0;
  f.deps.clock = () => now;
  const budgets: number[] = [];
  scriptDelegate(f, (platform, request) => {
    budgets.push(request.timeoutMs);

    if (platform === "claude") {
      now += 31 * 60 * 1000;

      return failReply("auth", "unavailable");
    }

    return "reserve answer";
  });

  const outcomes = await fanOutcomes(
    {
      dir: path.join(f.session, "reserve"),
      slots: [slot("claude"), slot("copilot", "good", true)],
    },
    f
  );

  const served = at(outcomes, "claude[0]");
  assert.equal(served?.state, "done");
  assert.deepEqual(
    f.launches.map((launch) => launch.platform),
    ["claude", "copilot"]
  );
  assert.deepEqual(
    budgets,
    [1_800_000, 1_800_000],
    "the reserve starts after the wave deadline with a fresh 30-minute budget"
  );
});

test("terminal failures take no reserve and publish no cooldown", async () => {
  const f = sessionFixture({ memory: true });

  f.script("claude", "good", failReply("config", "bad config"));
  f.script("copilot", "good", "reserve answer");

  const terminal = await fanOutcomes(
    {
      dir: path.join(f.session, "terminal"),
      slots: [slot("claude"), slot("copilot", "good", true)],
    },
    f
  );

  assert.equal(at(terminal, "claude[0]")?.state, "failed");
  assert.deepEqual(
    f.launches.map((launch) => launch.platform),
    ["claude"],
    "a terminal config failure never spends the reserve"
  );
  f.launches.length = 0;
  scriptDelegate(f, () => ({
    status: "fail",
    cls: "capacity",
    detail: "at capacity",
    retryAfterMs: 30_000,
  }));

  const outcomes = await fanOutcomes(
    { dir: path.join(f.session, "capacity"), slots: [slot("claude")] },
    f
  );

  assert.equal(outcomes[0]?.state, "failed");
  assert.equal(outcomes[0]?.state === "failed" && outcomes[0].cls, "capacity");
  assert.ok(
    docRows(f, "quota").length > 0,
    "the quota store is consulted before the failure"
  );

  // Empty-output breaker rows hold streak records, not cooldown observations.
  assert.deepEqual(observationRows(f), []);
});

test("diagnostics observe validation, the reserve and native replay without changing slots", async () => {
  const f = sessionFixture({ memory: true });

  const events: DiagnosticEvent[] = [];
  f.caller.observer = {
    event: (e) => {
      events.push(e);
    },
  };

  const dir = path.join(f.session, "observed");
  const slots = [slot("claude", "good", false, true)];

  const { replyPath } = nativeAt(
    await fanOutcomes({ dir, slots }, f),
    "claude[0]"
  );

  assert.ok(events.some((e) => e.kind === "native" && e.state === "pending"));
  fs.writeFileSync(replyPath, " ");
  await fanOutcomes({ dir, slots }, f);
  assert.ok(events.some((e) => e.kind === "native" && e.state === "invalid"));
  fs.writeFileSync(replyPath, "answer");

  const done = await fanOutcomes({ dir, slots }, f);

  assert.equal(done[0]?.state, "done");
  assert.ok(events.some((e) => e.kind === "native" && e.state === "completed"));
  f.script("claude", "good", "");
  await fanOutcomes(
    { dir: path.join(f.session, "invalid-output"), slots: [slot("claude")] },
    f
  );
  assert.ok(
    events.some((e) => e.kind === "validation" && e.outcome === "empty-output")
  );
  f.script("opencode", "good", failReply("auth", "private"));
  f.script("copilot", "good", "reserve answer");

  const reserved = await fanOutcomes(
    {
      dir: path.join(f.session, "reserve"),
      slots: [slot("opencode"), slot("copilot", "good", true)],
    },
    f
  );

  assert.equal(reserved[0]?.state, "done");
  assert.ok(
    events.some((e) => e.kind === "slot" && e.targetSlot === "opencode[0]")
  );
  f.caller.observer = {
    event: () => {
      throw new Error("observer");
    },
  };

  assert.deepEqual(await fanOutcomes({ dir, slots }, f), done);
});

const denied = (platform: string, model: string) => ({
  platform,
  model,
  reason: "Artifact denied",
  reasonHash: "hash-1",
});

test("the answer of a later model keeps the blocked evidence of an earlier one", async () => {
  const f = sessionFixture({ memory: true });

  f.script("claude", "bad", "BLOCKED");
  f.script("claude", "good", "answer");
  const dir = path.join(f.session, "alias");

  const [outcome] = await fanOutcomes(
    {
      dir,
      slots: [slot("claude", ["bad", "good"])],
      validate: validateBlocked,
    },
    f
  );

  assert.equal(outcome?.state, "done");
  assert.deepEqual(outcome.blocked, [denied("claude", "bad")]);
  assert.deepEqual(fallbacksOf(dir), [
    {
      slot: "claude[0]",
      failed: [
        {
          platform: "claude",
          model: "bad",
          cls: "blocked",
          reason: "blocked: Artifact denied",
        },
      ],
      by: { platform: "claude", model: "good" },
    },
  ]);
});

test("a reserve's answer keeps the blocked evidence of the voice it replaces", async () => {
  const f = sessionFixture({ memory: true });

  f.script("claude", "good", "BLOCKED");
  f.script("copilot", "good", "reserve answer");

  const [served] = await fanOutcomes(
    {
      dir: path.join(f.session, "reserve"),
      slots: [slot("claude"), slot("copilot", "good", true)],
      validate: validateBlocked,
    },
    f
  );

  assert.ok(served?.state === "done");
  assert.equal(served.text, "reserve answer");
  assert.deepEqual(served.blocked, [denied("claude", "good")]);
});

test("a rerun's answer keeps the blocked evidence of the failed call", async () => {
  const f = sessionFixture({ memory: true });

  f.script("claude", "good", "BLOCKED");

  const input = {
    dir: path.join(f.session, "retry"),
    slots: [slot("claude")],
    validate: validateBlocked,
  };

  const [failed] = await fanOutcomes(input, f);
  assert.ok(failed?.state === "failed");
  assert.equal(failed.cls, "blocked");

  f.script("claude", "good", "answer");
  const [done] = await fanOutcomes(input, f);

  assert.equal(done?.state, "done");
  assert.deepEqual(done.blocked, [denied("claude", "good")]);
});

test("blocked evidence deduplicates retries and keeps long alias chains", async () => {
  const f = sessionFixture({ memory: true });

  f.script("claude", "bad", "BLOCKED");
  f.script("claude", "good", failReply("auth", "denied"));

  const input = {
    dir: path.join(f.session, "single"),
    slots: [slot("claude", ["bad", "good"])],
    validate: validateBlocked,
  };

  const [first] = await fanOutcomes(input, f);
  assert.equal(first?.state, "failed");

  f.script("claude", "good", "answer");
  const [done] = await fanOutcomes(input, f);

  assert.equal(done?.state, "done");
  assert.deepEqual(done.blocked, [denied("claude", "bad")]);

  const models = Array.from({ length: 10 }, (_, index) => `m${index}`);
  scriptDelegate(f, () => "BLOCKED");

  const [failed] = await fanOutcomes(
    {
      dir: path.join(f.session, "many"),
      slots: [slot("claude", models)],
      validate: validateBlocked,
    },
    f
  );

  assert.equal(failed?.state, "failed");
  assert.equal(failed.blocked?.length, 10);
});

test("coverage round failure evidence is written before the failed slot file, including retries", async (t) => {
  const f = sessionFixture({ memory: true });

  f.script("claude", "good", failReply("auth", "unavailable"));
  f.script("agy", "good", "answer");

  const dir = path.join(f.session, "coverage");
  const file = path.join(dir, "slots", "claude[0].json");
  const attempts = path.join(dir, "attempts.json");

  const input = {
    dir,
    slots: [slot("claude"), slot("agy")],
    review: reviewLaunch(f),
  };

  const seq = lastSeq(f.session);

  const attempt = {
    slot: "claude[0]",
    seq,
    wholeTarget: true,
    outcome: "auth",
  };

  const realRename = fs.renameSync;

  // The slot file write fails, so only what came before it is on disk.
  const rename = t.mock.method(
    fs,
    "renameSync",
    (from: fs.PathLike, to: fs.PathLike) => {
      if (String(to) === file) {
        throw new Error("slot write interrupted");
      }

      realRename(from, to);
    }
  );

  await assert.rejects(fanOutcomes(input, f), /slot write interrupted/u);
  rename.mock.restore();
  assert.deepEqual(readJson(attempts, anything), [attempt]);
  assert.equal(fs.existsSync(file), false);

  const first = await fanOutcomes(input, f);
  assert.deepEqual(
    first.map((reply) => reply.state),
    ["failed", "done"]
  );
  assert.deepEqual(readJson(attempts, anything), [attempt, attempt]);
});

test("native-first launch defers CLI work and consume replays its saved result", async () => {
  const f = sessionFixture({ memory: true });

  f.caller.host = "claude";
  f.script("agy", "good", "cli answer");
  const dir = path.join(f.session, "launch-order");
  const input = { dir, slots: [slot("claude"), slot("agy")] };
  const replayed: string[] = [];
  f.caller.observer = {
    event: (event) => {
      if (
        event.kind === "slot" &&
        event.state === "done" &&
        event.replay === true
      ) {
        replayed.push(event.slot);
      }
    },
  };

  const first = await fanOutcomes(input, f);
  assert.deepEqual(outcomeStates(first), ["claude[0]:native"]);
  assert.equal(f.launches.length, 0);
  assert.equal(readState(dir).wave, "pending");

  await fanOutcomes(input, f);
  assert.equal(readState(dir).wave, "done");
  replayed.length = 0;

  const resumed = await fanOutcomes(input, f);
  assert.deepEqual(outcomeStates(resumed), ["agy[0]:done", "claude[0]:native"]);
  assert.deepEqual(
    f.launches.map((launch) => launch.platform),
    ["agy"]
  );
  assert.deepEqual(replayed, ["agy[0]"]);
});

test("a native descriptor carries the cwd, models, effort and launch line of the voice that the host launches", async () => {
  const f = sessionFixture({ memory: true });

  f.caller.host = "claude";
  f.script("agy", "good", failReply("auth", "denied"));
  const dir = path.join(f.session, "descriptor");

  const outcomes = await fanOutcomes(
    {
      dir,
      slots: [{ ...slot("claude", ["a", "b"]), effort: "high" }],
      cwd: f.root,
    },
    f
  );

  const native = nativeAt(outcomes, "claude[0]");

  assert.equal(native.cwd, f.root);
  assert.deepEqual(native.model, ["a", "b"]);
  assert.equal(native.effort, "high");
  assert.equal(native.launchAs, "launch: model a, effort high, else b");
  assert.ok(native.attempt.startsWith("claude[0]#"));
  assert.match(
    fs.readFileSync(native.promptPath, "utf-8"),
    /\[PRIMARY WORKSPACE\]/u
  );
  assert.deepEqual(
    fs.readdirSync(path.join(dir, "prompts")),
    ["claude[0].native.md"],
    "only a CLI launch writes the CLI prompt"
  );

  const reserved = await fanOutcomes(
    {
      dir: path.join(f.session, "reserve-descriptor"),
      slots: [slot("agy"), { ...slot("claude", "r", true), effort: "low" }],
    },
    f
  );

  assert.equal(
    nativeAt(reserved, "agy[0]").launchAs,
    "launch: model r, effort low"
  );
});

test("stale and replayed reports are ignored without ending a later launch", async () => {
  const f = sessionFixture({ memory: true });

  f.caller.host = "claude";
  f.script("agy", "good", "cli answer");

  const input = {
    dir: path.join(f.session, "stale"),
    slots: [slot("claude"), slot("agy")],
  };

  const reporting = async (attempt: string) =>
    await fanOutRound({ ...input, nativeFailures: [gone({ attempt })] }, f);

  const launch = await reporting("claude[0]#deadbe");
  assert.deepEqual(launch.ignoredReports, ["claude[0]#deadbe"]);
  const native = nativeAt(launch.outcomes, "claude[0]");

  const wave = await reporting("claude[0]#deadbe");
  assert.deepEqual(wave.ignoredReports, ["claude[0]#deadbe"]);
  assert.equal(at(wave.outcomes, "claude[0]")?.state, "native");

  fs.writeFileSync(native.replyPath, "valid answer");
  const reported = await reporting(native.attempt);
  assert.deepEqual(reported.ignoredReports, []);
  assert.equal(
    at(reported.outcomes, "claude[0]")?.state,
    "failed",
    "the host's report wins over the reply file"
  );

  const replayed = await reporting(native.attempt);
  assert.deepEqual(replayed.ignoredReports, [native.attempt]);
});

// A launch with no CLI work marks the wave done; the host then waits on its
// handles and consumes in one call.
test("launch keeps the cli wave pending only when cli work remains", async () => {
  const cases: {
    name: string;
    slots: RosterSlot[];
    seed?: (dir: string) => void;
    reports?: Call["nativeFailures"];
    wave: "pending" | "done";
  }[] = [
    {
      name: "cli target beside a native-first slot",
      wave: "pending",
      slots: [slot("claude"), slot("agy")],
    },
    {
      name: "saved ended attempt beside a new native-first slot",
      wave: "pending",
      slots: [slot("claude"), { ...slot("claude"), slot: "claude[1]" }],
      seed: (dir) => {
        seedNative(dir, "claude[0]", "claude[0]#m1", {
          failure: { cls: "refusal", reason: "refusal: host changed" },
        });
      },
    },
    {
      name: "saved answer of a slot outside the roster",
      wave: "done",
      slots: [slot("claude")],
      seed: (dir) => {
        seedCall(dir, [savedAnswer("codex[0]", "kept")]);
      },
    },
    {
      name: "stale failure report in the call",
      wave: "done",
      slots: [slot("claude")],
      reports: [{ attempt: "claude[0]#gone", reason: "gone", reasonHash: "h" }],
    },
  ];

  for (const { name, slots, seed, reports, wave } of cases) {
    const f = sessionFixture({ memory: true });

    f.caller.host = "claude";
    f.script("agy", "good", "cli answer");
    const dir = path.join(f.session, "pending-wave");
    seed?.(dir);

    await fanOutcomes(
      {
        dir,
        slots,
        ...(reports && { nativeFailures: reports }),
      },
      f
    );

    assert.equal(readState(dir).wave, wave, name);
  }
});

// A native voice beside a CLI slot: the CLI wave call runs while the native voice answers.
const waveFixture = (nativeSlots: readonly RosterSlot[]) => {
  const f = sessionFixture({ memory: true });
  f.caller.host = "claude";
  f.script("agy", "good", "cli answer");
  const events: DiagnosticEvent[] = [];

  f.caller.observer = {
    event: (event) => {
      events.push(event);
    },
  };

  const dir = path.join(f.session, "wave-ready-replies");

  const input = { dir, slots: [...nativeSlots, slot("agy")] } satisfies Call;

  // The subject is the per-fixture session directory.
  const nativeEvents = () =>
    events.flatMap(({ subject: _subject, ...event }) =>
      event.kind === "native" ||
      (event.kind === "validation" && event.surface === "native")
        ? [JSON.stringify(event)]
        : []
    );

  return { f, input, events, nativeEvents };
};

test("the cli wave call settles a ready native-only reply with the replay events of the consume call", async () => {
  // The native-first voice keeps the roster in the wave flow; the native-only host voice answers.
  const roster = [
    slot("claude"),
    { ...slot("claude"), slot: "claude[1]", native: true },
  ];

  const settle = async (readyBeforeWave: boolean) => {
    const { f, input, events, nativeEvents } = waveFixture(roster);

    const launched = await fanOutcomes(input, f);

    if (!readyBeforeWave) {
      const waved = await fanOutcomes(input, f);
      assert.equal(at(waved, "claude[1]")?.state, "native");
    }

    fs.writeFileSync(
      nativeAt(launched, "claude[1]").replyPath,
      "native answer"
    );
    events.length = 0;
    const settled = await fanOutcomes(input, f);

    return {
      outcome: at(settled, "claude[1]"),
      saved: savedOutcome(input.dir, "claude[1]"),
      events: nativeEvents(),
    };
  };

  const sameCall = await settle(true);
  const nextCall = await settle(false);

  assert.equal(sameCall.outcome?.state, "done");
  assert.ok(
    nextCall.events.some((event) =>
      event.includes('"state":"completed","replay":true')
    )
  );
  assert.deepEqual(sameCall, nextCall);
});

test("the cli wave call leaves a missing, blank or blocked native reply pending and untouched", async () => {
  for (const [name, content] of [
    ["missing", undefined],
    ["blank", "  \n"],
    ["blocked", "BLOCKED: cannot write the reply"],
  ] as const) {
    const { f, input, events, nativeEvents } = waveFixture([slot("claude")]);

    const launched = await fanOutcomes(input, f);
    const pending = nativeAt(launched, "claude[0]");

    if (content !== undefined) {
      fs.writeFileSync(pending.replyPath, content);
    }

    events.length = 0;
    const waved = await fanOutcomes(input, f);

    assert.deepEqual(
      outcomeStates(waved),
      ["agy[0]:done", "claude[0]:native"],
      name
    );
    assert.equal(readState(input.dir).wave, "done", name);
    assert.deepEqual(savedOutcome(input.dir, "claude[0]"), pending, name);
    assert.deepEqual(nativeEvents(), [], name);
    assert.deepEqual(
      fs.readdirSync(path.dirname(pending.replyPath)),
      content === undefined ? [] : [path.basename(pending.replyPath)],
      name
    );

    if (content !== undefined) {
      assert.equal(fs.readFileSync(pending.replyPath, "utf-8"), content, name);
    }
  }
});

test("concurrent failures claim one reserve", async () => {
  const f = sessionFixture({ memory: true });

  const dir = path.join(f.session, "concurrent-reserve");

  const slots = [slot("agy"), slot("claude"), slot("copilot", "good", true)];

  f.script("agy", "good", failReply("auth", "denied"));
  f.script("claude", "good", failReply("auth", "denied"));
  f.script("copilot", "good", "reserve answer");
  const secondTargetStarted = gate();
  const ownerReserveStarted = gate();
  const contenderFinished = gate();
  const ownersAtLaunch: (string | undefined)[] = [];
  const { delegate } = f.deps;
  f.deps.delegate = async (platform, request, mode) => {
    if (platform === "copilot") {
      ownersAtLaunch.push(readState(dir).reserve?.owner);
    }

    const result = await delegate(platform, request, mode);

    if (platform === "agy") {
      await secondTargetStarted.promise;
    }

    if (platform === "claude") {
      secondTargetStarted.resolve();
      await ownerReserveStarted.promise;
    }

    if (platform === "copilot") {
      ownerReserveStarted.resolve();

      // Keep the owner's substitute pending until the contender has tried the reserve.
      if (request.targetSlot === "agy[0]") {
        await contenderFinished.promise;
      } else {
        contenderFinished.resolve();
      }
    }

    return result;
  };

  f.caller.observer = {
    event: (event) => {
      if (
        event.kind === "slot" &&
        event.state === "failed" &&
        event.slot === "claude[0]"
      ) {
        contenderFinished.resolve();
      }
    },
  };

  const input = { dir, slots };

  const outcomes = await fanOutcomes(input, f);
  assert.deepEqual(ownersAtLaunch, ["agy[0]"]);

  const reserveLaunches = f.launches.filter(
    (launch) => launch.platform === "copilot"
  );

  assert.deepEqual(
    reserveLaunches.map((launch) => launch.request.targetSlot),
    ["agy[0]"]
  );
  assert.equal(readState(dir).reserve?.owner, "agy[0]");
  const owner = at(outcomes, "agy[0]");
  assert.ok(owner?.state === "done");
  assert.equal(owner.text, "reserve answer");
  assert.deepEqual(owner.responder, {
    slot: "copilot[0]",
    platform: "copilot",
    model: "good",
    native: false,
  });
  assert.equal(at(outcomes, "claude[0]")?.state, "failed");
});

test("late write from an earlier attempt is not read as the reserve reply", async () => {
  const f = sessionFixture({ memory: true });

  f.caller.host = "claude";

  const input = {
    dir: path.join(f.session, "late-write"),
    slots: [
      slot("claude"),
      { ...slot("claude"), slot: "claude[1]", reserve: true },
    ],
  };

  const pending = nativeAt(await fanOutcomes(input, f), "claude[0]");

  const waved = await fanOutcomes(
    { ...input, nativeFailures: [gone(pending)] },
    f
  );

  const reserve = nativeAt(waved, "claude[0]");
  assert.notEqual(reserve.attempt, pending.attempt);
  fs.writeFileSync(pending.replyPath, "late answer");

  const consumed = await fanOutcomes(input, f);
  assert.equal(at(consumed, "claude[0]")?.state, "native");

  fs.writeFileSync(reserve.replyPath, "reserve answer");
  const finished = at(await fanOutcomes(input, f), "claude[0]");

  assert.ok(finished?.state === "done");
  assert.equal(finished.text, "reserve answer");
});

test("underfill names the sandbox gap through resolveLaunch and the note", () => {
  const f = sessionFixture({ memory: true });

  const skillRoot = path.join(f.root, "skill");
  fs.mkdirSync(skillRoot);
  fs.writeFileSync(
    path.join(skillRoot, "config.jsonc"),
    JSON.stringify({
      reasoning: {
        opencode: { targets: [{ medium: { model: "o" } }] },
        codex: { targets: [{ medium: { model: "c" } }] },
      },
    })
  );
  f.deps.skillRoot = skillRoot;
  f.caller.host = "claude";
  f.deps.sandboxSupported = { opencode: false };

  const { roster } = resolveLaunch(
    {
      values: {},
      host: f.caller.host,
      config: readConfig(skillRoot),
      deps: f.deps,
    },
    {
      level: "medium",
      policy: { targets: { medium: 1 }, rounds: { medium: 1 } },
    },
    { overridesShapeRoster: false }
  );

  assert.deepEqual(
    roster.targets.map((item) => item.slot),
    ["codex[0]"]
  );
  assert.deepEqual(roster.reserves, []);
  assert.equal(
    underfillNote(roster),
    "; underfill 1/1 targets, host claude, excluded native-only: none, sandbox unsupported: opencode"
  );
});

test("reply quarantine failure preserves evidence or surfaces instead of silently continuing", async (t) => {
  const f = sessionFixture({ memory: true });

  f.caller.host = "claude";

  const launchBlank = async (name: string) => {
    const input = { dir: path.join(f.session, name), slots: [slot("claude")] };
    const pending = nativeAt(await fanOutcomes(input, f), "claude[0]");
    fs.writeFileSync(pending.replyPath, "   ");

    return { input, pending };
  };

  const copied = await launchBlank("quarantine-copy");
  const surfaced = await launchBlank("quarantine-surfaces");
  const { renameSync, rmSync } = fs;

  t.mock.method(
    fs,
    "renameSync",
    (source: fs.PathLike, target: fs.PathLike) => {
      if (String(source).includes("replies")) {
        throw new Error("locked by another process");
      }

      renameSync(source, target);
    }
  );

  const [rejected] = await fanOutcomes(copied.input, f);

  assert.equal(rejected?.state, "native");
  assert.ok(rejected?.state === "native" && rejected.error !== undefined);
  assert.equal(
    fs.readFileSync(`${copied.pending.replyPath}.invalid-1`, "utf-8"),
    "   "
  );
  assert.ok(!fs.existsSync(copied.pending.replyPath));

  t.mock.method(fs, "rmSync", (...args: Parameters<typeof rmSync>) => {
    if (String(args[0]).includes("replies")) {
      throw new Error("permission denied");
    }

    rmSync(...args);
  });

  await assert.rejects(
    fanOutcomes(surfaced.input, f),
    /Cannot quarantine rejected reply/u
  );
});

test("host change while a native-only reserve is pending saves failed without a new descriptor", async () => {
  const f = sessionFixture({ memory: true });

  f.caller.host = "codex";
  f.script("agy", "good", failReply("auth", "denied"));
  const dir = path.join(f.session, "native-only-host-change");

  const input = {
    dir,
    slots: [slot("agy"), slot("codex", "good", true, true)],
  };

  const pending = nativeAt(await fanOutcomes(input, f), "agy[0]");
  assert.ok(pending.attempt.startsWith("codex[0]#"));
  const { reserve, nativeLaunched } = readState(dir);

  assert.deepEqual(reserve, { owner: "agy[0]", state: "claimed" });
  assert.equal(nativeLaunched, true);

  f.caller.host = "opencode";
  f.launches.length = 0;

  const [failed] = await fanOutcomes(input, f);

  assert.equal(failed?.state, "failed");
  assert.deepEqual(f.launches, []);
});

test("reported native-only reserve stays failed across retries", async () => {
  const f = sessionFixture({ memory: true });

  f.caller.host = "codex";
  f.script("agy", "good", failReply("auth", "denied"));
  const dir = path.join(f.session, "native-only-stays-failed");

  const input = {
    dir,
    slots: [slot("agy"), slot("codex", "good", true, true)],
  };

  const pending = nativeAt(await fanOutcomes(input, f), "agy[0]");

  const [failed] = await fanOutcomes(
    { ...input, nativeFailures: [gone(pending)] },
    f
  );

  assert.equal(failed?.state, "failed");
  assert.equal(readState(dir).reserve?.state, "consumed");
  f.launches.length = 0;

  const [retried] = await fanOutcomes(input, f);

  assert.equal(retried?.state, "failed");
  assert.deepEqual(
    f.launches.map((launch) => launch.platform),
    ["agy"],
    "only the target CLI reruns"
  );
});

test("cli-only failed slot releases its reserve for another target after recovering", async () => {
  const f = sessionFixture({ memory: true });

  f.script("agy", "good", failReply("auth", "denied"));
  f.script("copilot", "good", failReply("auth", "denied"));
  const dir = path.join(f.session, "cli-retake-cross-owner");
  const reserve = { ...slot("copilot"), reserve: true };

  const first = await fanOutcomes({ dir, slots: [slot("agy"), reserve] }, f);

  assert.equal(at(first, "agy[0]")?.state, "failed");
  f.script("agy", "good", "recovered");
  f.script("codex", "good", failReply("auth", "denied"));
  f.script("copilot", "good", "reserve answer");

  const second = await fanOutcomes(
    { dir, slots: [slot("agy"), slot("codex"), reserve] },
    f
  );

  assert.equal(at(second, "agy[0]")?.state, "done");
  const served = at(second, "codex[0]");
  assert.equal(served?.state, "done");
  assert.equal(served.text, "reserve answer");
  assert.ok(
    f.launches.some(
      (launch) =>
        launch.platform === "copilot" &&
        launch.request.targetSlot === "codex[0]"
    )
  );
});

test("a native-only slot prompt holds the safety scope and one reply file, also when the review text quotes a reply heading", async () => {
  const f = sessionFixture({ memory: true });

  f.caller.host = "codex";
  const dir = path.join(f.session, "native-only-wrap");

  const outcomes = await fanOutcomes(
    {
      dir,
      slots: [slot("codex", "good", false, true)],
      prompt: "question\n\n## Native reply\nquoted by the review text",
    },
    f
  );

  const native = nativeAt(outcomes, "codex[0]");
  assertWrappedNativePrompt(native);
  assert.match(
    fs.readFileSync(native.promptPath, "utf-8"),
    /question\n\n## Native reply\nquoted by the review text/u
  );
});

test("the CLI wave rewrites a stale base prompt before its CLI voice reads it", async () => {
  const f = sessionFixture({ memory: true });

  f.caller.host = "claude";
  const prompts = recordPrompts(f);
  const dir = path.join(f.session, "wave-prompt-rewrite");
  fs.mkdirSync(path.join(dir, "prompts"), { recursive: true });
  fs.writeFileSync(path.join(dir, "prompts", "agy[0].md"), "stale");

  const input = { dir, slots: [slot("claude"), slot("agy")] };

  f.script("agy", "good", "answer");
  await fanOutcomes(input, f);
  await fanOutcomes(input, f);
  assert.deepEqual(prompts, ["question"]);
});

test("a failed-slot retry hands the CLI its own prompt after a native-only reserve", async () => {
  const f = sessionFixture({ memory: true });

  f.caller.host = "codex";
  f.script("agy", "good", failReply("auth", "denied"));
  const prompts = recordPrompts(f);

  const input = {
    dir: path.join(f.session, "retry-prompt-rewrite"),
    slots: [
      slot("codex", "good", false, true),
      slot("agy"),
      { ...slot("codex", "good", true, true), slot: "codex[1]" },
    ],
  };

  const native = nativeAt(await fanOutcomes(input, f), "codex[0]");
  const substitute = nativeAt(await fanOutcomes(input, f), "agy[0]");

  assert.ok(substitute.attempt.startsWith("codex[1]#"));
  assertWrappedNativePrompt(substitute);
  fs.writeFileSync(native.replyPath, "native answer");

  const reported = await fanOutcomes(
    { ...input, nativeFailures: [gone(substitute)] },
    f
  );

  assert.equal(at(reported, "agy[0]")?.state, "failed");

  f.script("agy", "good", "recovered");
  prompts.length = 0;
  const retried = await fanOutcomes(input, f);

  assert.equal(at(retried, "agy[0]")?.state, "done");
  assert.deepEqual(prompts, ["question"]);
});

test("launch replays every saved outcome when the host changes past a pending reserve", async () => {
  const f = sessionFixture({ memory: true });

  f.caller.host = "claude";
  f.script("agy", "good", "target answer");
  f.script("codex", "good", failReply("auth", "denied"));
  f.script("claude", "good", "reserve cli answer");

  const input = {
    dir: path.join(f.session, "launch-nonfirst-host-change"),
    slots: [slot("agy"), slot("codex"), slot("claude", "good", true)],
  };

  const pending = nativeAt(await fanOutcomes(input, f), "codex[0]");
  assert.ok(pending.attempt.startsWith("claude[0]#"));

  // agy turns native-first while codex keeps its pending claude reserve attempt.
  f.caller.host = "agy";

  const { outcomes, ignoredReports } = await fanOutRound(
    { ...input, nativeFailures: [gone(pending, "BLOCKED: old host denied")] },
    f
  );

  assert.deepEqual(ignoredReports, []);
  assert.deepEqual(outcomeStates(outcomes), ["agy[0]:done", "codex[0]:done"]);
  const done = at(outcomes, "codex[0]");
  assert.equal(done?.state === "done" && done.text, "reserve cli answer");
  assert.ok(hasBlockedReason(done, "h1"));
});

test("native responder keeps the launched model and effort when the roster changes before consumption", async () => {
  const f = sessionFixture({ memory: true });

  f.caller.host = "claude";
  const dir = path.join(f.session, "launch-config-keep");

  const first = await fanOutcomes(
    { dir, slots: [{ ...slot("claude", ["launch-model"]), effort: "high" }] },
    f
  );

  fs.writeFileSync(nativeAt(first, "claude[0]").replyPath, "valid answer");

  const [done] = await fanOutcomes(
    { dir, slots: [{ ...slot("claude", ["changed-model"]), effort: "low" }] },
    f
  );

  assert.ok(done?.state === "done");
  assert.deepEqual(done.responder, {
    slot: "claude[0]",
    platform: "claude",
    model: "launch-model",
    native: true,
    effort: "high",
  });
});

test("a blocked host substitute waits for the call after the handover, then fails without its CLI", async () => {
  const f = sessionFixture({ memory: true });

  f.caller.host = "claude";
  f.script("claude", "good", "substitute cli answer");
  const dir = path.join(f.session, "wave-early-substitute");
  const open = seedNative(dir, "agy[0]", "claude[1]#m1", { wave: "pending" });
  const failed = recordFailures(f);

  const input = {
    dir,
    slots: [
      slot("agy"),
      slot("claude"),
      { ...slot("claude", "good", true), slot: "claude[1]" },
    ],
  };

  const waved = await fanOutcomes(
    { ...input, nativeFailures: [gone(open, "BLOCKED: host denied")] },
    f
  );

  assert.deepEqual(outcomeStates(waved), ["claude[0]:native"]);
  assert.deepEqual(failed, [], "the deferred substitute marks no failure");

  const saved = nativeOf(savedOutcome(dir, "agy[0]"));

  assert.deepEqual(saved.failure, {
    cls: "blocked",
    reason: "blocked: host denied",
  });
  assert.ok(hasBlockedReason(saved, "h1"));

  const resumed = await fanOutcomes(input, f);

  assert.equal(at(resumed, "agy[0]")?.state, "failed");
  assert.deepEqual(f.launches, []);
});

test("a blocked native-only substitute fails in the call that hands over a new native voice", async () => {
  const f = sessionFixture({ memory: true });

  f.caller.host = "codex";
  const dir = path.join(f.session, "wave-early-native-only");
  const open = seedNative(dir, "agy[0]", "codex[1]#m1", { wave: "pending" });
  const failed = recordFailures(f);

  const waved = await fanOutcomes(
    {
      dir,
      slots: [
        slot("agy"),
        slot("codex", "good", false, true),
        { ...slot("codex", "good", true, true), slot: "codex[1]" },
      ],
      nativeFailures: [gone(open, "BLOCKED: host denied")],
    },
    f
  );

  assert.equal(at(waved, "codex[0]")?.state, "native");
  const reported = at(waved, "agy[0]");
  assert.ok(reported?.state === "failed");
  assert.equal(reported.cls, "blocked");
  assert.ok(hasBlockedReason(reported, "h1"));
  assert.deepEqual(failed, ["agy[0]"]);
});

test("deferred fallback persists its marker before quarantining the reply", async (t) => {
  const f = sessionFixture({ memory: true });

  f.caller.host = "claude";
  f.script("claude", "good", "cli answer");
  const dir = path.join(f.session, "defer-marker-order");
  const input = { dir, slots: [slot("claude"), slot("agy")] };

  const pending = nativeAt(await fanOutcomes(input, f), "claude[0]");
  fs.writeFileSync(pending.replyPath, "partial answer");
  f.caller.host = "agy";
  const { renameSync } = fs;

  const rename = t.mock.method(
    fs,
    "renameSync",
    (...args: Parameters<typeof renameSync>) => {
      if (String(args[0]).includes("replies")) {
        throw new Error("crash before quarantine");
      }

      renameSync(...args);
    }
  );

  const copy = t.mock.method(fs, "copyFileSync", () => {
    throw new Error("crash before quarantine");
  });

  await assert.rejects(
    fanOutcomes(
      { ...input, nativeFailures: [gone(pending, "BLOCKED: old host denied")] },
      f
    ),
    /crash before quarantine/u
  );
  copy.mock.restore();
  rename.mock.restore();

  assert.deepEqual(nativeOf(savedOutcome(dir, "claude[0]")).failure, {
    cls: "blocked",
    reason: "blocked: old host denied",
  });
  assert.ok(fs.existsSync(pending.replyPath));

  const done = at(await fanOutcomes(input, f), "claude[0]");

  assert.ok(done?.state === "done");
  assert.equal(done.text, "cli answer");
  assert.ok(hasBlockedReason(done, "h1"));
  assert.ok(fs.existsSync(`${pending.replyPath}.invalid-1`));
});

test("a lowercase blocked report for a native-only reserve saves refusal without evidence", async () => {
  const f = sessionFixture({ memory: true });

  f.caller.host = "codex";
  f.script("agy", "good", failReply("auth", "denied"));

  const input = {
    dir: path.join(f.session, "lowercase"),
    slots: [slot("agy"), slot("codex", "good", true, true)],
  };

  const pending = nativeAt(await fanOutcomes(input, f), "agy[0]");

  assert.deepEqual(
    await fanOutcomes(
      { ...input, nativeFailures: [gone(pending, "blocked: reserve denied")] },
      f
    ),
    [
      {
        slot: "agy[0]",
        state: "failed",
        cls: "refusal",
        reason: "refusal: blocked: reserve denied",
      },
    ]
  );
});

test("a last-pending retry carries saved blocked evidence into the reserve descriptor", async () => {
  const f = sessionFixture({ memory: true });

  f.caller.host = "claude";
  f.script("agy", "good", failReply("auth", "denied"));
  const published: string[] = [];
  f.caller.observer = {
    event: (event) => {
      if (event.kind === "slot" && event.state === "native") {
        published.push(event.slot);
      }
    },
  };

  const dir = path.join(f.session, "retry-prior-blocked");

  const { replyPath } = seedNative(dir, "claude[0]", "claude[0]#r1", {
    wave: "done",
  });

  fs.writeFileSync(replyPath, "native answer");
  seedCall(dir, [
    {
      slot: "agy[0]",
      state: "failed",
      cls: "auth",
      reason: "denied",
      blocked: [denied("agy", "good")],
    },
  ]);

  await fanOutcomes(
    {
      dir,
      slots: [
        slot("claude"),
        slot("agy"),
        { ...slot("claude", "good", true), slot: "claude[1]" },
      ],
    },
    f
  );

  assert.deepEqual(nativeOf(savedOutcome(dir, "agy[0]")).blocked, [
    denied("agy", "good"),
  ]);
  assert.deepEqual(published, ["agy[0]"], "one slot event per descriptor");
});

test("an off-host native-only reserve takes no failed slot", async () => {
  const f = sessionFixture({ memory: true });

  f.caller.host = "claude";
  f.script("agy", "good", failReply("auth", "denied"));
  f.script("codex", "good", "reserve cli answer");

  const [outcome] = await fanOutcomes(
    {
      dir: path.join(f.session, "offhost-reserve"),
      slots: [slot("agy"), slot("codex", "good", true, true)],
    },
    f
  );

  assert.equal(outcome?.state, "failed");
  assert.deepEqual(
    f.launches.map((launch) => launch.platform),
    ["agy"]
  );
});

test("a reported orphan waits for the wave call and keeps its evidence through the CLI fallback", async () => {
  const f = sessionFixture({ memory: true });

  f.caller.host = "claude";
  f.script("agy", "good", "cli answer");
  const dir = path.join(f.session, "orphan");
  const orphan = seedNative(dir, "agy[0]", "agy[0]#orphan1");
  const input = { dir, slots: [slot("claude")] };

  const { outcomes, ignoredReports } = await fanOutRound(
    { ...input, nativeFailures: [gone(orphan, "BLOCKED: gone")] },
    f
  );

  assert.deepEqual(outcomeStates(outcomes), ["claude[0]:native"]);
  assert.deepEqual(f.launches, []);
  assert.deepEqual(ignoredReports, []);

  const second = await fanOutcomes(input, f);

  assert.equal(at(second, "claude[0]")?.state, "native");
  const answered = at(second, "agy[0]");
  assert.ok(answered?.state === "done");
  assert.equal(answered.text, "cli answer");
  assert.ok(hasBlockedReason(answered, "h1"));
});

test("a failed host voice goes to the reserve", async () => {
  const f = sessionFixture({ memory: true });

  f.caller.host = "claude";
  f.script("copilot", "good", "reserve answer");

  const input = {
    dir: path.join(f.session, "host-failure-reserve"),
    slots: [slot("claude"), slot("copilot", "good", true)],
  };

  const pending = nativeAt(await fanOutcomes(input, f), "claude[0]");

  const [outcome] = await fanOutcomes(
    { ...input, nativeFailures: [gone(pending)] },
    f
  );

  assert.ok(outcome?.state === "done");
  assert.equal(outcome.text, "reserve answer");
  assert.equal(outcome.responder?.platform, "copilot");
});

test("a failed host voice without a reserve stays failed and never runs the host CLI", async () => {
  const f = sessionFixture({ memory: true });

  f.caller.host = "claude";
  f.script("claude", "good", "should not run");

  const input = {
    dir: path.join(f.session, "host-failure-alone"),
    slots: [slot("claude")],
  };

  const pending = nativeAt(await fanOutcomes(input, f), "claude[0]");

  const [failed] = await fanOutcomes(
    { ...input, nativeFailures: [gone(pending)] },
    f
  );

  const [retried] = await fanOutcomes(input, f);

  assert.equal(failed?.state, "failed");
  assert.equal(retried?.state, "failed");
  assert.deepEqual(f.launches, []);
});

test("a slot that failed on its CLI goes to the host voice once its platform is the host", async () => {
  const f = sessionFixture({ memory: true });

  f.script("claude", "good", failReply("auth", "denied"));

  const input = {
    dir: path.join(f.session, "host-change-after-failure"),
    slots: [slot("claude")],
  };

  const [failed] = await fanOutcomes(input, f);
  assert.equal(failed?.state, "failed");

  f.caller.host = "claude";
  assert.deepEqual(outcomeStates(await fanOutcomes(input, f)), [
    "claude[0]:native",
  ]);
});

// An undefined `startMs` gives an unlaunched row.
const interruptedRow = (startMs: number | undefined): Invocation => ({
  platform: "opencode",
  model: "good",
  mode: "cli",
  effort: null,
  launched: startMs !== undefined,
  outcome: startMs === undefined ? "timeout" : "ok",
  ...(startMs !== undefined && { startMs, endMs: startMs + 500 }),
});

const savedState = (stateFile: string) =>
  readJson(
    stateFile,
    withFields({
      openLaunch: optional(anything),
      resumesUsed: numeric,
      baseline: optional(anything),
    })
  );

const answerOutcome = {
  status: "ok" as const,
  text: "answer",
  sessionId: "new",
};

test("interrupted launch: only a row with its start clears the open launch from the slot state", async () => {
  for (const { launch, row, after } of [
    {
      launch: { startMs: 1000, nudge: true, wrapUp: true } as const,
      row: 1000,
      after: undefined,
    },
    {
      launch: { startMs: 1000 } as const,
      row: undefined,
      after: { startMs: 1000 },
    },
  ]) {
    const f = sessionFixture({ memory: true });

    const dir = path.join(f.session, "open-launch");
    const stateFile = path.join(dir, "logs", "opencode[0].state.json");
    const seen: unknown[] = [];

    scriptDelegate(f, (_p, req) => {
      req.onLaunch?.(launch);
      seen.push(savedState(stateFile).openLaunch);
      req.onInvocation?.(interruptedRow(row));
      seen.push(savedState(stateFile).openLaunch);

      return answerOutcome;
    });

    await fanOutcomes({ dir, slots: [slot("opencode")] }, f);

    assert.deepEqual(seen, [launch, after], `row start ${row}`);
  }
});

test("interrupted launch: a rerun that starts fresh passes no saved open launch", async () => {
  const f = sessionFixture({ memory: true });

  const dir = path.join(f.session, "open-launch-fresh");
  const openLaunch = { startMs: 1000, nudge: true };

  seedSlotState(dir, "opencode", { openLaunch });
  scriptDelegate(f, (_p, req) =>
    (req.resume ?? "") === "" ? answerOutcome : failReply("auth", "failed")
  );

  await fanOutcomes({ dir, slots: [slot("opencode")] }, f);

  assert.deepEqual(
    f.launches.map(({ request }) => [request.resume, request.openLaunch]),
    [
      ["ses_abc", openLaunch],
      [null, undefined],
    ]
  );
});

const savedPlaceCases: {
  name: string;
  modes: ModeId[];
  models: string[];
  launches: [string | null, ModeId, string | null][];
}[] = [
  {
    name: "a mode that left the list starts fresh in the mode at its index",
    modes: ["desktop"],
    models: ["good"],
    launches: [["good", "desktop", null]],
  },
  {
    name: "a mode that moved in the list resumes in its own mode",
    modes: ["desktop", "cli"],
    models: ["good"],
    launches: [["good", "cli", "ses_abc"]],
  },
  {
    name: "a model that moved in the list resumes on its own model",
    modes: ["cli"],
    models: ["other", "good"],
    launches: [["good", "cli", "ses_abc"]],
  },
];

test("a saved session resumes only in the model and mode that it was saved in, wherever they now stand", async () => {
  for (const { name, modes, models, launches } of savedPlaceCases) {
    const f = sessionFixture({ memory: true });

    const dir = path.join(f.session, "saved-place");

    seedSlotState(dir, "opencode");
    const calls: unknown[] = [];

    f.deps.modes = () => modes;
    scriptDelegate(f, (_p, req, mode) => {
      calls.push([req.model, mode, req.resume]);

      return answerOutcome;
    });

    await fanOutcomes({ dir, slots: [slot("opencode", models)] }, f);

    assert.deepEqual(calls, launches, name);
  }
});

test("interrupted launch: an invalid saved open launch is ignored and the slot still resumes", async () => {
  for (const openLaunch of [
    { startMs: -1 },
    { startMs: 1000, nudge: false },
    { startMs: 1000, wrapUp: "yes" },
    "not-an-object",
  ]) {
    const f = sessionFixture({ memory: true });

    const dir = path.join(f.session, "open-launch-invalid");
    const label = JSON.stringify(openLaunch);

    seedSlotState(dir, "opencode", { openLaunch });
    f.script("opencode", "good", "answer");
    await fanOutcomes({ dir, slots: [slot("opencode")] }, f);

    assert.deepEqual(
      f.launches.map(({ request }) => [request.resume, request.openLaunch]),
      [["ses_abc", undefined]],
      label
    );
  }
});

test("interrupted launch: a recovered row updates the saved usage and leaves the resume count at the saved count plus one", async () => {
  const f = sessionFixture({ memory: true });

  const dir = path.join(f.session, "open-launch-recovered");
  const stateFile = path.join(dir, "logs", "opencode[0].state.json");
  const seen: unknown[] = [];

  seedSlotState(dir, "opencode", {
    resumesUsed: 1,
    openLaunch: { startMs: 1000 },
  });

  scriptDelegate(f, (_p, req) => {
    seen.push(req.openLaunch);
    req.onInvocation?.({
      ...interruptedRow(1000),
      outcome: "timeout",
      endMs: 1600,
      baseline: { known: false, endMs: 1600 },
    });

    const state = savedState(stateFile);

    seen.push({
      openLaunch: state.openLaunch,
      resumesUsed: state.resumesUsed,
      baseline: state.baseline,
    });

    return answerOutcome;
  });

  await fanOutcomes({ dir, slots: [slot("opencode", ["good"])] }, f);

  assert.deepEqual(seen, [
    { startMs: 1000 },
    {
      openLaunch: undefined,
      resumesUsed: 2,
      baseline: { known: false, endMs: 1600 },
    },
  ]);
});

test("a rerun whose resume fails or throws starts the saved model fresh", async () => {
  for (const end of ["fails", "throws"] as const) {
    const f = sessionFixture({ memory: true });

    const dir = path.join(f.session, `resume-${end}`);

    seedSlotState(dir, "opencode");
    scriptDelegate(f, (_p, req) => {
      if ((req.resume ?? "") === "") {
        return okReply("answer", "new");
      }

      if (end === "throws") {
        throw new Error("spawn");
      }

      return failReply("auth", "failed");
    });

    await fanOutcomes({ dir, slots: [slot("opencode", ["bad", "good"])] }, f);

    assert.deepEqual(
      f.launches.map(({ request }) => [
        request.model,
        request.resume,
        request.nudge,
      ]),
      [
        ["good", "ses_abc", CONTINUE_PROMPT],
        ["good", null, undefined],
      ],
      end
    );
  }
});

test("a saved failure or an empty saved answer starts fresh from the first model", async () => {
  for (const outcome of [
    { state: "failed", cls: "auth", reason: "denied" },
    { state: "done", text: "" },
  ]) {
    const f = sessionFixture({ memory: true });

    const dir = path.join(f.session, outcome.state);
    const slots = path.join(dir, "slots");

    fs.mkdirSync(slots, { recursive: true });
    fs.writeFileSync(
      path.join(slots, "opencode[0].json"),
      JSON.stringify({ slot: "opencode[0]", ...outcome })
    );
    seedSlotState(dir, "opencode", { model: "second", sessionId: "old" });
    f.script("opencode", "first", "answer");

    await fanOutcomes(
      { dir, slots: [slot("opencode", ["first", "second"])] },
      f
    );
    assert.deepEqual(modelsAndResumes(f), [["first", null]], outcome.state);
  }
});

test("a session that another physical slot saved is not resumed, and its log is kept", async () => {
  const f = sessionFixture({ memory: true });

  const dir = path.join(f.session, "retaken-slot");

  const { logPath } = seedSlotState(dir, "opencode", {
    physicalSlot: "opencode[1]",
  });

  fs.writeFileSync(logPath, "previous");
  f.script("opencode", "good", "answer");

  await fanOutcomes({ dir, slots: [slot("opencode")] }, f);
  assert.deepEqual(
    f.launches.map(({ request }) => request.resume),
    [null]
  );
  assert.equal(fs.readFileSync(`${logPath}.stalled`, "utf-8"), "previous");
});

test("an interrupted voice whose platform names its session only at exit starts fresh from the first model", async () => {
  const f = sessionFixture({ memory: true });

  const dir = path.join(f.session, "exit-only");

  const { logPath } = seedSlotState(dir, "claude", {
    model: "second",
    sessionId: null,
  });

  fs.writeFileSync(logPath, "partial output without the exit envelope");
  f.script("claude", "first", "answer");

  await fanOutcomes({ dir, slots: [slot("claude", ["first", "second"])] }, f);
  assert.deepEqual(modelsAndResumes(f), [["first", null]]);
  assert.equal(
    fs.readFileSync(`${logPath}.stalled`, "utf-8"),
    "partial output without the exit envelope"
  );
});

test("a rerun after an interrupted fresh launch ignores the session in the older log", async () => {
  const f = sessionFixture({ memory: true });

  const dir = path.join(f.session, "boundary");
  const logs = path.join(dir, "logs");

  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(
    path.join(logs, "opencode[0].log"),
    '{"type":"step_start","sessionID":"old_session"}\n'
  );
  let first = true;
  scriptDelegate(f, (_p, req) => {
    if (first) {
      first = false;
      assert.equal(req.resume, null);
      assert.equal(fs.readFileSync(req.logPath, "utf-8"), "");
      throw new Error("interrupted");
    }

    assert.equal(req.resume, null);

    return okReply("answer", "new");
  });

  const input = { dir, slots: [slot("opencode")] };

  await assert.rejects(fanOutcomes(input, f), /interrupted/u);
  await fanOutcomes(input, f);
  assert.match(
    fs.readFileSync(path.join(logs, "opencode[0].log.stalled"), "utf-8"),
    /old_session/u
  );
});

test("a slot state that could not be saved is removed, so the rerun starts fresh", async (t) => {
  const f = sessionFixture({ memory: true });

  let failPath: string | null = null;
  const rename = fs.renameSync;
  // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
  t.mock.method(fs, "renameSync", ((from: fs.PathLike, to: fs.PathLike) => {
    if ((failPath ?? "") !== "" && String(to) === failPath) {
      failPath = null;
      throw new Error("write failure");
    }

    rename(from, to);
  }) as typeof fs.renameSync);

  const usageRow = {
    platform: "codex" as const,
    model: "good",
    mode: "cli" as const,
    effort: null,
    launched: true,
    outcome: "ok",
    usage: {
      input: 10,
      output: 2,
      provenance: "stdout" as const,
    },
    baseline: { known: true, counted: { input: 10, output: 2 } },
  };

  for (const platform of ["opencode", "codex"] as const) {
    const dir = path.join(f.session, `checkpoint-${platform}`);
    const log = path.join(dir, "logs", `${platform}[0].log`);
    const state = log.replace(/\.log$/u, ".state.json");

    let first = true;
    // eslint-disable-next-line eslint/no-loop-func -- for-of const plus inner let give each iteration fresh bindings; no state is shared across iterations
    scriptDelegate(f, (_p, req) => {
      if (first) {
        first = false;
        fs.writeFileSync(req.logPath, "leftover");
        failPath = state;

        if (platform === "opencode") {
          req.onResume?.("ses_abc", 1);
        } else {
          req.onInvocation?.(usageRow);
        }

        throw new Error("interrupted");
      }

      assert.equal(req.resume, null, platform);

      if (platform === "codex") {
        assert.deepEqual(req.baseline, { known: true }, platform);
      }

      return okReply("answer", "new");
    });

    const input = { dir, slots: [slot(platform)] };

    await assert.rejects(fanOutcomes(input, f), /interrupted/u);
    assert.equal(fs.existsSync(state), false);
    await fanOutcomes(input, f);
    assert.equal(fs.readFileSync(`${log}.stalled`, "utf-8"), "leftover");
  }
});

test("a rerun reads the session from the log when the slot state names none", async () => {
  const f = sessionFixture({ memory: true });

  const dir = path.join(f.session, "log-session");

  const { logPath } = seedSlotState(dir, "opencode", {
    resumesUsed: 2,
    sessionId: null,
  });

  fs.writeFileSync(logPath, '{"type":"step_start","sessionID":"ses_abc"}\n');
  f.script("opencode", "good", okReply("answer", "ses_abc"));

  await fanOutcomes({ dir, slots: [slot("opencode")] }, f);

  assert.deepEqual(
    f.launches.map(({ request }) => [request.resume, request.resumesUsed]),
    [["ses_abc", 3]]
  );
});

test("a rerun resumes a pending report with the report prompt", async () => {
  const f = sessionFixture({ memory: true });

  const dir = path.join(f.session, "report");
  const prompts = path.join(dir, "prompts");

  fs.mkdirSync(prompts, { recursive: true });
  fs.writeFileSync(
    path.join(prompts, "opencode[0].no-report.md"),
    "report prompt"
  );
  seedSlotState(dir, "opencode", {
    pending: "report",
    resumesUsed: 1,
    reportResumes: 1,
  });
  f.script("opencode", "good", okReply("answer", "ses_abc"));

  await fanOutcomes({ dir, slots: [slot("opencode")] }, f);

  assert.deepEqual(
    f.launches.map(({ request }) => [
      request.resume,
      request.resumesUsed,
      request.nudge,
    ]),
    [["ses_abc", 1, "report prompt"]]
  );
});

test("a stall inside a report resume continues with the continue prompt", async () => {
  const f = sessionFixture({ memory: true });

  scriptDelegate(f, (_p, req) => {
    if (f.launches.length === 1) {
      return okReply("invalid", "ses_abc");
    }

    if (f.launches.length === 2) {
      req.onResume?.("ses_abc", 1);
      throw new Error("interrupted");
    }

    return okReply("answer", "ses_abc");
  });

  const input = {
    dir: path.join(f.session, "report-stall"),
    slots: [slot("opencode")],
    validate: validateInvalid,
    review: reviewLaunch(f),
  };

  await assert.rejects(fanOutcomes(input, f), /interrupted/u);
  await fanOutcomes(input, f);

  const [, report, ...reruns] = f.launches.map((launch) => launch.request);

  assert.match(report?.nudge ?? "", /Validation failure: missing/u);
  assert.deepEqual(
    reruns.map(({ resume, resumesUsed, nudge }) => [
      resume,
      resumesUsed,
      nudge,
    ]),
    [["ses_abc", 2, CONTINUE_PROMPT]]
  );
});

test("a later checkpoint replaces one that could not be saved", async (t) => {
  const f = sessionFixture({ memory: true });

  const dir = path.join(f.session, "later-checkpoint");
  const state = path.join(dir, "logs", "opencode[0].state.json");

  let fail = false;
  const rename = fs.renameSync;
  // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
  t.mock.method(fs, "renameSync", ((from: fs.PathLike, to: fs.PathLike) => {
    if (fail && String(to) === state) {
      fail = false;
      throw new Error("write failure");
    }

    rename(from, to);
  }) as typeof fs.renameSync);
  let calls = 0;
  scriptDelegate(f, (_p, req) => {
    calls += 1;

    if (calls === 1) {
      fail = true;
      req.onResume?.("ses_abc", 1);

      return okReply("invalid", "ses_abc");
    }

    if (calls === 2) {
      assert.equal(
        readJson(state, withFields({ pending: stringField })).pending,
        "report"
      );
      throw new Error("interrupted");
    }

    assert.equal(req.resume, "ses_abc");

    return okReply("answer", "ses_abc");
  });

  const input = {
    dir,
    slots: [slot("opencode")],
    validate: validateInvalid,
    review: reviewLaunch(f),
  };

  await assert.rejects(fanOutcomes(input, f), /interrupted/u);
  await fanOutcomes(input, f);
  assert.equal(calls, 3);
});

test("saved session usage: a report resume starts from the usage already counted", async () => {
  const f = sessionFixture({ memory: true });

  const dir = path.join(f.session, "usage-resume");
  const saved = { known: true, counted: { input: 10, output: 2 }, endMs: 1234 };
  const later = { known: true, counted: { input: 18, output: 6 }, endMs: 2500 };

  seedSlotState(dir, "codex", { baseline: saved });

  const row = {
    platform: "codex" as const,
    model: "good",
    mode: "cli" as const,
    effort: null,
    launched: true,
    outcome: "ok",
    usage: { input: 3, output: 2, provenance: "stdout" as const },
    baseline: { known: true, counted: { input: 13, output: 4 }, endMs: 2000 },
  };

  scriptDelegate(f, () =>
    f.launches.length === 1
      ? {
          outcome: okReply("invalid", "ses_abc"),
          invocations: [row, { ...row, baseline: later }],
        }
      : okReply("answer", "ses_abc")
  );

  await fanOutcomes(
    {
      dir,
      slots: [slot("codex")],
      validate: validateInvalid,
      review: reviewLaunch(f),
    },
    f
  );

  assert.deepEqual(
    f.launches.map((launch) => launch.request.baseline),
    [saved, later]
  );
});

test("saved session usage: a slot with an invalid or missing baseline launches fresh", async () => {
  for (const baseline of [
    { known: true, counted: { input: -1, output: 2 } },
    undefined,
  ]) {
    const f = sessionFixture({ memory: true });

    const dir = path.join(f.session, "stale-baseline");

    seedSlotState(dir, "codex", { baseline });
    f.script("codex", "good", "answer");

    await fanOutcomes({ dir, slots: [slot("codex")] }, f);

    assert.deepEqual(
      f.launches.map(({ request }) => [request.resume, request.baseline]),
      [[null, { known: true }]],
      JSON.stringify(baseline)
    );
  }
});

test("saved session usage: an unknown baseline resumes and passes its window end to the report resume", async () => {
  const f = sessionFixture({ memory: true });

  const dir = path.join(f.session, "baseline-none");
  const saved = { known: false, endMs: 5000 };
  const later = { known: false, endMs: 7777 };
  const { statePath } = seedSlotState(dir, "codex", { baseline: saved });

  scriptDelegate(f, () =>
    f.launches.length === 1
      ? {
          outcome: okReply("invalid", "ses_abc"),
          invocations: [
            {
              platform: "codex",
              model: "good",
              mode: "cli",
              effort: null,
              launched: true,
              outcome: "ok",
              baseline: later,
            },
          ],
        }
      : okReply("answer", "ses_abc")
  );

  await fanOutcomes(
    {
      dir,
      slots: [slot("codex")],
      validate: validateInvalid,
      review: reviewLaunch(f),
    },
    f
  );

  assert.deepEqual(
    f.launches.map(({ request }) => [request.resume, request.baseline]),
    [
      ["ses_abc", saved],
      ["ses_abc", later],
    ]
  );
  assert.deepEqual(savedState(statePath).baseline, later);
});

test("a relaunch without the rejected effort leaves the stall resume count unchanged", async () => {
  const f = sessionFixture({ memory: true });

  const dir = path.join(f.session, "effort-relaunch");

  seedSlotState(dir, "codex", { sessionId: "thread_effort" });

  // Both launches of the first call resume the saved session, so both rows carry the nudge mark and neither is a stall resume.
  scriptDelegate(f, (platform, request, mode) => {
    const row = {
      platform,
      model: request.model,
      mode,
      launched: true,
      nudge: true as const,
    };

    return {
      outcome: {
        status: "ok",
        text: f.launches.length === 1 ? "draft" : "FINAL",
        sessionId: "thread_effort",
      },
      invocations:
        f.launches.length === 1
          ? [
              { ...row, effort: "high", outcome: "config" },
              { ...row, effort: null, outcome: "ok" },
            ]
          : [],
    };
  });

  const outcomes = await fanOutcomes(
    {
      dir,
      slots: [{ ...slot("codex"), effort: "high" }],
      validate: (text: string): Validation =>
        text === "FINAL"
          ? { ok: true, text }
          : { ok: false, cls: "no-report", reason: "missing" },
      review: reviewLaunch(f),
    },
    f
  );

  assert.equal(outcomes[0]?.state, "done");
  assert.deepEqual(
    f.launches.map((launch) => launch.request.resumesUsed),
    [1, 1],
    "only the resume of the interrupted call counts"
  );
});

// SECTION: Empty-output breaker routing

test("empty-output breaker routes a voice straight to reserve after two consecutive empty outputs", async () => {
  const f = sessionFixture({ memory: true });

  f.script("codex", "a", "");
  f.script("codex", "b", "b answer");
  f.script("copilot", "good", "reserve answer");
  const slots = [slot("codex", ["a", "b"]), slot("copilot", "good", true)];

  const run = async (name: string) =>
    await fanOutcomes({ dir: path.join(f.session, name), slots }, f);

  await run("first-empty");
  await run("second-empty");
  f.launches.length = 0;

  const outcomes = await run("breaker-open");

  const routed = defined(at(outcomes, "codex[0]"));

  assert.ok(routed.state === "done");
  assert.equal(routed.text, "reserve answer");
  assert.equal(routed.responder?.slot, "copilot[0]");
  assert.deepEqual(
    f.launches.map((launch) => launch.platform),
    ["copilot"]
  );
});

test("a settled success resets the empty-output streak", async () => {
  const f = sessionFixture({ memory: true });

  f.script("codex", "b", "b answer");

  for (const [index, answer] of ["", "a answer", "", ""].entries()) {
    f.launches.length = 0;
    f.script("codex", "a", answer);
    await fanOutcomes(
      {
        dir: path.join(f.session, `call-${index}`),
        slots: [slot("codex", ["a", "b"])],
      },
      f
    );
  }

  assert.deepEqual(launched(f, "codex"), ["a", "b"]);
});

test("empty-output breaker faults fail open and keep the alias cascade", async () => {
  const f = sessionFixture({ memory: true });

  // The rows the voices read hold the wrong shape and every breaker write aborts, so every breaker read and write fails.
  faultStore(
    f,
    "empty_output",
    ["a", "b"].map(
      (model) => `.state/quota/empty-output-${keyHash("codex", model)}/1.json`
    )
  );
  f.script("codex", "a", "");
  f.script("codex", "b", "b answer");
  const slots = [slot("codex", ["a", "b"])];

  const run = async (name: string) =>
    await fanOutcomes({ dir: path.join(f.session, name), slots }, f);

  const rounds = [await run("one"), await run("two"), await run("three")];

  for (const [outcome] of rounds) {
    assert.equal(outcome?.state === "done" && outcome.text, "b answer");
  }

  assert.deepEqual(
    f.launches.map((launch) => launch.request.model),
    ["a", "b", "a", "b", "a", "b"]
  );
});

// SECTION: Dead-CLI breaker routing

// One review round: every call of the same round number shares the review id.
const deadRound = async (
  f: Fixture,
  name: string,
  slots: ReturnType<typeof slot>[],
  round: number,
  { pinned = false, ...extra }: Partial<Call> & { pinned?: boolean } = {}
) =>
  await fanOutcomes(
    {
      dir: path.join(f.session, name),
      slots,
      review: reviewLaunch(f, { round: { review: "code:a", round }, pinned }),
      ...extra,
    },
    f
  );

const deadRows = (f: Fixture, slotId: string) =>
  docRows(f, "dead_cli")
    .map(({ body }) =>
      narrow(
        body,
        withFields({
          slot: stringField,
          seq: numeric,
          kind: stringField,
          round: optional(numeric),
          cls: optional(stringField),
          reason: optional(stringField),
        })
      )
    )
    .filter((row) => row.slot === slotId)
    .toSorted((a, b) => a.seq - b.seq)
    .map((row) => `${row.kind}:${row.round}:${row.cls ?? row.reason}`);

const launched = (f: Fixture, platform: string) =>
  f.launches
    .filter((launch) => launch.platform === platform)
    .map((launch) => launch.request.model);

test("dead-CLI breaker sends a dead slot to its reserve from round 3", async () => {
  const f = sessionFixture({ memory: true });

  f.script("codex", "a", "");
  f.script("codex", "b", "");
  f.script("copilot", "good", "reserve answer");
  const slots = [slot("codex", ["a", "b"]), slot("copilot", "good", true)];

  await deadRound(f, "r1", slots, 1);
  await deadRound(f, "r2", slots, 2);
  assert.deepEqual(launched(f, "codex"), ["a", "b", "a", "b"]);
  f.launches.length = 0;

  const outcomes = await deadRound(f, "r3", slots, 3);
  const routed = defined(at(outcomes, "codex[0]"));

  assert.ok(routed.state === "done");
  assert.equal(routed.responder?.slot, "copilot[0]");
  assert.deepEqual(
    f.launches.map((launch) => launch.platform),
    ["copilot"]
  );
  assert.deepEqual(deadRows(f, "codex[0]"), [
    "round-failure:1:empty-output",
    "round-failure:2:empty-output",
  ]);
  assert.deepEqual(
    docRows(f, "empty_output"),
    [],
    "review rounds leave the attempt-level streak untouched"
  );
});

// A saved position other than the start hides the earlier classes of the cascade.
const seedResumedOpencode = (f: Fixture, name: string) => {
  seedSlotState(path.join(f.session, name), "opencode", { model: "b" });
};

test("dead-CLI breaker writes no verdict when a resumed voice exhausts", async () => {
  const f = sessionFixture({ memory: true });

  f.script("opencode", "a", "");
  f.script("opencode", "b", "");
  const slots = [slot("opencode", ["a", "b"])];

  await deadRound(f, "r1", slots, 1);
  seedResumedOpencode(f, "r2");
  const [outcome] = await deadRound(f, "r2", slots, 2);

  assert.equal(outcome?.state, "failed");
  assert.deepEqual(deadRows(f, "opencode[0]"), [
    "round-failure:1:empty-output",
  ]);
});

const modelGone = {
  status: "fail" as const,
  cls: "model-not-found" as const,
  detail: "Model unavailable",
};

const deadCliClasses = [
  {
    cls: "not-found",
    setup: (f: Fixture) => {
      f.deps.modes = () => [];
    },
    models: ["a"],
  },
  {
    cls: "model-not-found",
    setup: (f: Fixture) => {
      f.script("codex", "a", modelGone);
      f.script("codex", "b", modelGone);
    },
    models: ["a", "b"],
  },
  {
    cls: "timeout",
    setup: (f: Fixture) => {
      f.script(
        "codex",
        "a",
        failReply("timeout", "no reply within the window")
      );
    },
    models: ["a"],
  },
] as const;

test("dead-CLI breaker opens a slot on round 3 for each dead failure class", async () => {
  for (const c of deadCliClasses) {
    const f = sessionFixture({ memory: true });

    c.setup(f);
    const slots = [slot("codex", [...c.models])];

    const [first] = await deadRound(f, "r1", slots, 1);
    await deadRound(f, "r2", slots, 2);
    f.launches.length = 0;
    const [third] = await deadRound(f, "r3", slots, 3);

    assert.ok(first?.state === "failed", `${c.cls}: round 1 fails`);
    assert.equal(first.cls, c.cls, `${c.cls}: round 1 class`);
    assert.ok(third?.state === "failed", `${c.cls}: round 3 fails`);
    assert.equal(third.cls, c.cls, `${c.cls}: round 3 class`);
    assert.equal(third.reason, "dead-cli-breaker", `${c.cls}: round 3 reason`);

    assert.deepEqual(f.launches, [], `${c.cls}: round 3 launches nothing`);

    assert.deepEqual(
      deadRows(f, "codex[0]"),
      [`round-failure:1:${c.cls}`, `round-failure:2:${c.cls}`],
      `${c.cls}: breaker rows for rounds 1 and 2`
    );
  }
});

test("dead-CLI breaker records a timeout when the outer deadline ends the voice after an attempt", async () => {
  const f = sessionFixture({ memory: true });

  let now = 0;
  f.deps.clock = () => now;

  scriptDelegate(f, () => {
    now = 31 * 60 * 1000;

    return "";
  });

  const slots = [slot("codex", ["a", "b"])];

  const [outcome] = await deadRound(f, "r1", slots, 1);

  assert.ok(outcome?.state === "failed");
  assert.equal(outcome.cls, "timeout");
  assert.deepEqual(deadRows(f, "codex[0]"), ["round-failure:1:timeout"]);
});

// The wave deadline is read once at the start, then once at the loop top and once more before the launch; the clock crosses it on the given read.
const crossDeadlineAt = (f: Fixture, crossing: number) => {
  let reads = 0;

  f.deps.clock = () => {
    reads += 1;

    return reads >= crossing ? 31 * 60 * 1000 : 0;
  };
};

test("timed-out exit before any attempt records nothing and keeps a prior failure", async () => {
  // Crossing read 2 ends the voice at the loop top; read 3 ends it at the inner budget check.
  for (const crossing of [2, 3]) {
    const f = sessionFixture({ memory: true });

    f.script("codex", "a", "");
    const slots = [slot("codex", ["a"])];

    await deadRound(f, "r1", slots, 1);
    f.launches.length = 0;
    crossDeadlineAt(f, crossing);

    const [outcome] = await deadRound(f, "r2", slots, 2);

    assert.ok(outcome?.state === "failed", `crossing ${crossing}`);
    assert.equal(outcome.cls, "timeout");
    assert.deepEqual(launched(f, "codex"), []);
    assert.deepEqual(deadRows(f, "codex[0]"), ["round-failure:1:empty-output"]);
  }
});

test("timed-out report resume after a live reply records nothing", async () => {
  const f = sessionFixture({ memory: true });

  f.script("codex", "a", okReply("partial notes", "ses_abc"));

  // Reads: wave start, loop top, first launch budget, resume check, then the resumed launch budget crosses.
  crossDeadlineAt(f, 5);

  const [outcome] = await deadRound(f, "r1", [slot("codex", ["a"])], 1, {
    validate: () => ({
      ok: false,
      cls: "no-report" as const,
      reason: "no report",
    }),
  });

  assert.ok(outcome?.state === "failed");
  assert.equal(outcome.cls, "timeout");
  assert.deepEqual(launched(f, "codex"), ["a"]);
  assert.deepEqual(deadRows(f, "codex[0]"), []);
});

test("dead-CLI breaker is bypassed by pins, keeps a failing trip and closes on a pinned success", async () => {
  const f = sessionFixture({ memory: true });

  f.script("codex", "a", "");
  f.script("copilot", "good", "reserve answer");
  const slots = [slot("codex", ["a"]), slot("copilot", "good", true)];

  await deadRound(f, "r1", slots, 1);
  await deadRound(f, "r2", slots, 2);
  f.launches.length = 0;
  await deadRound(f, "r3", slots, 3, { pinned: true });

  assert.deepEqual(launched(f, "codex"), ["a"]);
  assert.deepEqual(deadRows(f, "codex[0]"), [
    "round-failure:1:empty-output",
    "round-failure:2:empty-output",
    "round-failure:3:empty-output",
  ]);

  f.script("codex", "a", "recovered answer");
  await deadRound(f, "r4", slots, 4, { pinned: true });
  f.launches.length = 0;
  await deadRound(f, "r5", slots, 5);

  assert.deepEqual(launched(f, "codex"), ["a"]);
  assert.deepEqual(deadRows(f, "codex[0]").slice(3), ["round-reset:4:settled"]);
});

test("dead-CLI breaker keys a failing reserve on its own slot", async () => {
  const f = sessionFixture({ memory: true });

  f.script("codex", "a", "");
  f.script("copilot", "good", "reserve answer");
  const slots = [slot("codex", ["a"]), slot("copilot", "good", true)];

  await deadRound(f, "r1", slots, 1);
  await deadRound(f, "r2", slots, 2);
  f.script("copilot", "good", "");
  await deadRound(f, "r3", slots, 3);

  assert.deepEqual(deadRows(f, "codex[0]"), [
    "round-failure:1:empty-output",
    "round-failure:2:empty-output",
  ]);
  assert.deepEqual(deadRows(f, "copilot[0]"), ["round-failure:3:empty-output"]);
});

test("dead-CLI breaker leaves a native-first CLI fallback under the attempt-level breaker", async () => {
  const f = sessionFixture({ memory: true });

  f.script("codex", "good", "");
  const slots = [slot("codex")];
  const reasons: (string | undefined)[] = [];

  for (const round of [1, 2, 3]) {
    const dir = `native-${round}`;

    f.caller.host = "codex";
    const pending = nativeAt(await deadRound(f, dir, slots, round), "codex[0]");
    f.caller.host = "opencode";

    const [outcome] = await deadRound(f, dir, slots, round, {
      nativeFailures: [gone(pending)],
    });

    assert.ok(outcome?.state === "failed");
    reasons.push(outcome.reason);
  }

  assert.equal(reasons[2], "empty-output-breaker");
  assert.deepEqual(launched(f, "codex"), ["good", "good"]);
  assert.deepEqual(docRows(f, "dead_cli"), []);
});

// SECTION: Mixed native and CLI recovery replay

test("stableBriefPath is set only on a fresh launch of a fan-out with a spill directory", async () => {
  {
    const f = sessionFixture({ memory: true });

    const dir = path.join(f.session, "stable-fresh");
    const spillDir = path.join(f.session, "spill");

    f.script("claude", "good", "answer");
    await fanOutcomes(
      { dir, slots: [slot("claude")], review: reviewLaunch(f, { spillDir }) },
      f
    );
    const { request } = defined(f.launches[0]);
    assert.equal(
      request.stableBriefPath,
      path.join(spillDir, "brief-claude-0-.md")
    );
    assert.equal(
      request.briefPath,
      path.join(dir, "logs", "claude[0].log.spill.md")
    );
  }

  {
    const f = sessionFixture({ memory: true });

    f.script("claude", "good", "answer");
    await fanOutcomes(
      { dir: path.join(f.session, "stable-none"), slots: [slot("claude")] },
      f
    );
    assert.equal(defined(f.launches[0]).request.stableBriefPath, undefined);
  }

  // a report resume in the same run keeps only the first launch on the stable path
  {
    const f = sessionFixture({ memory: true });

    const texts = ["Draft one", "FINAL"];

    scriptDelegate(f, (platform, request) => {
      const index = f.launches.length - 1;
      fs.appendFileSync(request.logPath, `launch ${index + 1}\n`);

      return okReply(defined(texts[index]), "session-one");
    });

    await fanOutcomes(
      {
        dir: path.join(f.session, "stable-report"),
        slots: [slot("claude")],
        validate: finalReportOnly,
        review: reviewLaunch(f),
      },
      f
    );
    assert.deepEqual(
      f.launches.map((launch) => launch.request.stableBriefPath !== undefined),
      [true, false]
    );
  }

  // cross-run continue and report resumes carry no stable path
  for (const pending of ["stall", "report"] as const) {
    const f = sessionFixture({ memory: true });

    const dir = path.join(f.session, `stable-${pending}`);
    const prompts = path.join(dir, "prompts");

    fs.mkdirSync(prompts, { recursive: true });
    fs.writeFileSync(
      path.join(prompts, "opencode[0].no-report.md"),
      "report prompt"
    );
    seedSlotState(dir, "opencode", {
      pending,
      resumesUsed: 1,
      reportResumes: 1,
    });
    scriptDelegate(f, () => okReply("answer", "ses_abc"));

    await fanOutcomes(
      { dir, slots: [slot("opencode")], review: reviewLaunch(f) },
      f
    );
    assert.equal(f.launches.length, 1);
    assert.equal(defined(f.launches[0]).request.resume, "ses_abc");
    assert.equal(defined(f.launches[0]).request.stableBriefPath, undefined);
  }
});

test("ran is false only for a call that reads saved outcomes", async () => {
  const f = sessionFixture({ memory: true });

  f.caller.host = "claude";
  f.script("agy", "good", "cli answer");

  const input = {
    dir: path.join(f.session, "ran"),
    slots: [slot("claude"), slot("agy")],
  };

  const handover = await fanOutRound(input, f);
  const wave = await fanOutRound(input, f);
  const waiting = await fanOutRound(input, f);
  const pending = nativeOf(wave.outcomes[0]);
  fs.writeFileSync(pending.replyPath, "native answer");
  const settled = await fanOutRound(input, f);
  const replayed = await fanOutRound(input, f);

  assert.deepEqual(
    [handover, wave, waiting, settled, replayed].map(({ ran }) => ran),
    [true, true, false, true, false]
  );
});

const mixedNativeOnlyRound = (
  f: ReturnType<typeof sessionFixture>,
  name: string
) => {
  f.caller.host = "codex";
  f.script("claude", "good", "cli answer");

  const dir = path.join(f.session, name);

  const input = {
    dir,
    slots: [slot("claude"), slot("codex", "good", false, true)],
  } satisfies Call;

  return { dir, input };
};

test("a mixed native-only round returns before any CLI launch", async () => {
  // The next call settles a native reply that is ready; a later call settles one that was not.
  for (const readyAtSecondCall of [true, false]) {
    const f = sessionFixture({ memory: true });

    const { dir, input } = mixedNativeOnlyRound(
      f,
      readyAtSecondCall ? "mixed-ready" : "mixed-late"
    );

    const first = await fanOutcomes(input, f);
    assert.deepEqual(outcomeStates(first), ["codex[0]:native"]);
    assert.equal(f.launches.length, 0, "no CLI before the host launches");
    assert.equal(readState(dir).wave, "pending");

    const { replyPath } = nativeOf(first[0]);

    if (readyAtSecondCall) {
      fs.writeFileSync(replyPath, "native answer");
    }

    const second = await fanOutcomes(input, f);
    assert.equal(f.launches.length, 1);
    assert.equal(readState(dir).wave, "done");
    assert.deepEqual(
      outcomeStates(second),
      readyAtSecondCall
        ? ["claude[0]:done", "codex[0]:done"]
        : ["claude[0]:done", "codex[0]:native"]
    );

    if (!readyAtSecondCall) {
      fs.writeFileSync(replyPath, "native answer");
      const third = await fanOutcomes(input, f);
      assert.deepEqual(outcomeStates(third), [
        "claude[0]:done",
        "codex[0]:done",
      ]);
      assert.equal(f.launches.length, 1, "the CLI never reruns");
    }
  }
});

test("a rerun gives a failed native-only slot a fresh attempt with its blocked evidence", async () => {
  const f = sessionFixture({ memory: true });

  const { input } = mixedNativeOnlyRound(f, "mixed-retry");

  await fanOutcomes(input, f);
  const pending = nativeAt(await fanOutcomes(input, f), "codex[0]");

  const reported = await fanOutcomes(
    { ...input, nativeFailures: [gone(pending, "BLOCKED: host unavailable")] },
    f
  );

  assert.equal(at(reported, "codex[0]")?.state, "failed");

  const fresh = nativeAt(await fanOutcomes(input, f), "codex[0]");

  assert.notEqual(fresh.attempt, pending.attempt);
  assert.ok(hasBlockedReason(fresh, "h1"));
  assert.equal(f.launches.length, 1, "the CLI slot never reruns");

  fs.writeFileSync(fresh.replyPath, "native answer");
  const done = await fanOutcomes(input, f);

  assert.deepEqual(outcomeStates(done), ["claude[0]:done", "codex[0]:done"]);
  assert.ok(hasBlockedReason(at(done, "codex[0]"), "h1"));
});

// SECTION: alias session handoff

interface Step {
  status: "fail";
  cls: "quota" | "context-overflow" | "auth";
  sessionId?: string;
}

const failStep = (cls: Step["cls"], sessionId?: string): Step => ({
  status: "fail",
  cls,
  ...(sessionId !== undefined && { sessionId }),
});

const handoffRun = async (
  platform: "codex" | "copilot",
  models: string[],
  steps: Record<string, Step | "ok" | "throw">,
  extra: {
    cooldown?: string;
    modes?: ModeId[];
    dirName?: string;
  } = {}
) => {
  const f = sessionFixture({ memory: true });

  if (extra.modes) {
    const { modes } = extra;
    f.deps.modes = () => modes;
  }

  const seen: {
    model: string | null;
    resume: string | null;
    nudge: string | undefined;
    resumesUsed: number;
    promptPath: string;
    baseline: SessionBaseline | undefined;
  }[] = [];

  const usageRow = (model: string | null, input: number): Invocation => ({
    platform,
    model,
    mode: "cli",
    effort: null,
    launched: true,
    outcome: "fail",
    usage: {
      input,
      output: 1,
      provenance: "stdout",
    },
    baseline: { known: true, counted: { input, output: 1 } },
  });

  scriptDelegate(f, (_p, req) => {
    seen.push({
      model: req.model,
      resume: req.resume,
      nudge: req.nudge,
      resumesUsed: req.resumesUsed ?? 0,
      promptPath: req.promptPath,
      baseline: req.baseline,
    });
    // Each scripted failure fires once; later launches of that model answer.
    const step = steps[req.model ?? ""] ?? "ok";
    steps[req.model ?? ""] = "ok";

    if (step === "throw") {
      throw new Error("spawn");
    }

    if (step === "ok") {
      return okReply("answer", "S");
    }

    const row = usageRow(req.model, seen.length * 10);
    req.onInvocation?.(row);

    return {
      outcome: {
        status: "fail",
        cls: step.cls,
        detail: "x",
        ...(step.sessionId !== undefined && { sessionId: step.sessionId }),
      },
      invocations: [row],
    };
  });

  const dir = path.join(f.session, extra.dirName ?? "handoff");

  if (extra.cooldown !== undefined) {
    coolQuota(f, { platform, model: extra.cooldown, mode: "cli" });
  }

  const outcomes = await fanOutcomes(
    { dir, slots: [slot(platform, models)] },
    f
  );

  return { outcomes, seen, dir, fallbacks: fallbacksOf(dir) };
};

test("alias handoff: the next alias resumes the failed alias's session with its own model and the continue nudge", async () => {
  for (const cls of ["quota", "context-overflow"] as const) {
    const { outcomes, seen } = await handoffRun("codex", ["a", "b"], {
      a: failStep(cls, "S"),
    });

    assert.deepEqual(
      seen.map((row) => [row.model, row.resume, row.nudge]),
      [
        ["a", null, undefined],
        ["b", "S", CONTINUE_PROMPT],
      ],
      cls
    );
    assert.equal(seen[1]?.resumesUsed, 0);
    assert.deepEqual(seen[1]?.baseline, {
      known: true,
      counted: { input: 10, output: 1 },
    });
    assert.equal(outcomes[0]?.state, "done");
    assert.equal(
      outcomes[0]?.state === "done" && outcomes[0].responder?.model,
      "b"
    );
  }
});

test("alias handoff: no session means a fresh full-brief launch, also for a mode change after a skipped handoff", async () => {
  const none = await handoffRun("codex", ["a", "b"], {
    a: failStep("quota"),
  });

  assert.deepEqual(
    none.seen.map((row) => [row.model, row.resume, row.nudge]),
    [
      ["a", null, undefined],
      ["b", null, undefined],
    ]
  );
  assert.equal(none.seen[1]?.promptPath, none.seen[0]?.promptPath);

  const mode = await handoffRun(
    "copilot",
    ["a", "b"],
    { a: failStep("quota", "S") },
    { cooldown: "b", modes: ["cli", "desktop"], dirName: "handoff-mode" }
  );

  assert.deepEqual(
    mode.seen.map((row) => [row.model, row.resume, row.nudge]),
    [
      ["a", null, undefined],
      ["a", null, undefined],
    ]
  );
  assert.equal(mode.seen[1]?.promptPath, mode.seen[0]?.promptPath);
});

test("alias handoff: the session carries past a failed handoff and a quota-cooldown skip", async () => {
  const failed = await handoffRun("codex", ["a", "b", "c"], {
    a: failStep("quota", "S"),
    b: failStep("auth"),
  });

  assert.deepEqual(
    failed.seen.map((row) => [row.model, row.resume, row.nudge]),
    [
      ["a", null, undefined],
      ["b", "S", CONTINUE_PROMPT],
      ["c", "S", CONTINUE_PROMPT],
    ]
  );

  const skipped = await handoffRun(
    "codex",
    ["a", "b", "c"],
    { a: failStep("quota", "S") },
    { cooldown: "b", dirName: "handoff-skip" }
  );

  assert.deepEqual(
    skipped.seen.map((row) => [row.model, row.resume, row.nudge]),
    [
      ["a", null, undefined],
      ["c", "S", CONTINUE_PROMPT],
    ]
  );
});

test("alias handoff: a launch that throws fails its alias, so the next alias resumes the session; at the last alias the throw propagates", async () => {
  const { outcomes, seen, fallbacks } = await handoffRun(
    "codex",
    ["a", "b", "c"],
    { a: failStep("quota", "S"), b: "throw" },
    { dirName: "handoff-throw" }
  );

  assert.deepEqual(
    seen.map((row) => [row.model, row.resume, row.nudge, row.resumesUsed]),
    [
      ["a", null, undefined, 0],
      ["b", "S", CONTINUE_PROMPT, 0],
      ["c", "S", CONTINUE_PROMPT, 0],
    ]
  );
  assert.equal(
    outcomes[0]?.state === "done" && outcomes[0].responder?.model,
    "c"
  );
  assert.deepEqual(
    fallbacks[0]?.failed.map((entry) => [entry.model, entry.cls, entry.reason]),
    [
      ["a", "quota", "x"],
      ["b", "launch-error", "spawn"],
    ]
  );

  await assert.rejects(
    handoffRun("codex", ["a", "b"], { a: failStep("quota", "S"), b: "throw" }),
    /spawn/u
  );
});

test("alias handoff: a rerun after the handoff checkpoint resumes on the new alias, and its failure or throw continues the cascade with the session", async () => {
  for (const rerunB of ["fail", "throw"] as const) {
    const f = sessionFixture({ memory: true });

    const dir = path.join(f.session, `handoff-rerun-${rerunB}`);

    const seen: [string | null, string | null, number, string | undefined][] =
      [];

    let interrupted = false;
    // The run stops at its next clock read, as a killed process would, before any later checkpoint.
    let stopped = false;

    f.deps.clock = () => {
      if (stopped) {
        throw new Error("interrupted");
      }

      return 0;
    };

    scriptDelegate(f, (_p, req) => {
      seen.push([req.model, req.resume, req.resumesUsed ?? 0, req.nudge]);

      if (req.model === "a") {
        return {
          status: "fail",
          cls: "quota",
          detail: "x",
          sessionId: "S",
        };
      }

      if (req.model === "b" && !interrupted) {
        interrupted = true;
        stopped = true;
        throw new Error("interrupted");
      }

      if (req.model === "b" && rerunB === "throw") {
        throw new Error("spawn");
      }

      if (req.model === "b") {
        return failReply("quota", "x");
      }

      return okReply("answer", "S");
    });

    const run = async () =>
      await fanOutcomes({ dir, slots: [slot("codex", ["a", "b", "c"])] }, f);

    await assert.rejects(run(), /interrupted/u);
    stopped = false;
    const second = await run();

    assert.deepEqual(
      seen.slice(2),
      [
        ["b", "S", 0, CONTINUE_PROMPT],
        ["c", "S", 0, CONTINUE_PROMPT],
      ],
      rerunB
    );
    assert.equal(second[0]?.state, "done", rerunB);
  }
});

test("a blocked reply ends a host native-only slot, by its marker or by the validator", async () => {
  // With a CLI slot the round runs as a wave; without one, one call does everything.
  for (const { reply, wave, withReserve } of [
    { reply: "BLOCKED: cannot write", wave: true, withReserve: true },
    { reply: "BLOCKED", wave: false, withReserve: false },
  ]) {
    const f = sessionFixture({ memory: true });

    f.caller.host = "codex";
    f.script("claude", "good", "cli answer");
    f.script("copilot", "good", "reserve answer");
    const validations: string[] = [];

    f.caller.observer = {
      event: (event) => {
        if (event.kind === "validation" && event.surface === "native") {
          validations.push(event.outcome);
        }
      },
    };

    const input = {
      dir: path.join(f.session, "json-blocked"),
      slots: [
        slot("codex", "good", false, true),
        ...(wave ? [slot("claude")] : []),
        ...(withReserve ? [slot("copilot", "good", true)] : []),
      ],
      validate: validateBlocked,
    };

    const { replyPath } = nativeAt(await fanOutcomes(input, f), "codex[0]");

    if (wave) {
      await fanOutcomes(input, f);
    }

    fs.writeFileSync(replyPath, reply);
    const outcome = at(await fanOutcomes(input, f), "codex[0]");

    if (withReserve) {
      assert.ok(outcome?.state === "done");
      assert.equal(outcome.text, "reserve answer");
    } else {
      assert.ok(outcome?.state === "failed");
      assert.equal(outcome.reason, "blocked: Artifact denied");
    }

    assert.deepEqual(validations, ["blocked"]);
  }
});

const jsonOnly = (raw: string) => {
  try {
    JSON.parse(raw);

    return { ok: true as const, text: raw };
  } catch {
    return {
      ok: false as const,
      cls: "no-report" as const,
      reason: "invalid JSON",
    };
  }
};

test("malformed non-BLOCKED native reply stays open with quarantine while sibling settles, and BLOCKED or --native-failed still ends the attempt", async () => {
  const f = sessionFixture({ memory: true });
  const dir = path.join(f.session, "native-malformed-repair");

  f.caller.host = "claude";
  f.script("agy", "good", '{"ok":true}');

  const input = {
    dir,
    slots: [slot("claude"), slot("agy")],
    validate: jsonOnly,
    review: reviewLaunch(f),
  };

  const { replyPath } = nativeAt(await fanOutcomes(input, f), "claude[0]");
  await fanOutcomes(input, f);

  // Malformed JSON quarantines to .invalid-1, keeps claude[0] in state: "native" with error, and settles agy[0].
  fs.writeFileSync(replyPath, "{not-json");
  const afterBad = await fanOutcomes(input, f);
  const badNative = nativeAt(afterBad, "claude[0]");

  assert.equal(badNative.error, "invalid JSON");
  assert.equal(afterBad.find((item) => item.slot === "agy[0]")?.state, "done");
  assert.equal(fs.readFileSync(`${replyPath}.invalid-1`, "utf-8"), "{not-json");
  assert.equal(fs.existsSync(replyPath), false);

  // Repairing the syntax in replyPath settles claude[0] cleanly without re-running agy[0].
  fs.writeFileSync(replyPath, '{"repaired":true}');
  const afterRepair = await fanOutcomes(input, f);

  assert.equal(
    afterRepair.find((item) => item.slot === "claude[0]")?.state,
    "done"
  );
  assert.equal(
    afterRepair.find((item) => item.slot === "agy[0]")?.state,
    "done"
  );

  // Explicit --native-failed still ends the attempt.
  const failDir = path.join(f.session, "native-failed-ends");

  const failInput = {
    dir: failDir,
    slots: [slot("claude")],
    validate: jsonOnly,
    review: reviewLaunch(f),
  };

  const pendingFail = nativeAt(await fanOutcomes(failInput, f), "claude[0]");

  const [endedByReport] = await fanOutcomes(
    {
      ...failInput,
      nativeFailures: [gone(pendingFail, "model refused")],
    },
    f
  );

  assert.equal(endedByReport?.state, "failed");
});

test("a rejected native reply stays open for syntax repair, while a BLOCKED reply ends the attempt and adds no second attempt on retry", async () => {
  const f = sessionFixture({ memory: true });

  const dir = path.join(f.session, "native-class");

  f.caller.host = "claude";
  f.script("agy", "good", "cli answer");

  const input = {
    dir,
    slots: [slot("claude"), slot("agy")],
    validate: finalReportOnly,
    review: reviewLaunch(f),
  };

  f.script("agy", "good", "FINAL");
  const { replyPath } = nativeAt(await fanOutcomes(input, f), "claude[0]");
  await fanOutcomes(input, f);
  fs.writeFileSync(replyPath, "no verdict");

  const [pending] = await fanOutcomes(input, f);

  assert.equal(pending?.state, "native");
  assert.equal(
    pending?.state === "native" ? pending.error : undefined,
    "uncovered-scope: none"
  );
  assert.equal(
    fs.readFileSync(`${replyPath}.invalid-1`, "utf-8"),
    "no verdict"
  );

  fs.writeFileSync(replyPath, "BLOCKED: no verdict");

  const [first] = await fanOutcomes(input, f);
  const [retried] = await fanOutcomes(input, f);

  assert.equal(first?.state, "failed");
  assert.equal(first.cls, "blocked");
  assert.equal(first.reason, "blocked: no verdict");
  assert.deepEqual(retried, first);
  assert.deepEqual(readJson(path.join(dir, "attempts.json"), anything), [
    {
      slot: "claude[0]",
      seq: lastSeq(f.session),
      wholeTarget: true,
      outcome: "blocked",
    },
  ]);
});
