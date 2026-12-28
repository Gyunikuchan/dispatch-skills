import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import type { JsonObject } from "../../../skills/dispatch/scripts/lib/json.ts";
import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { writeMeasured } from "../../../skills/dispatch/scripts/toolkit/diagnostics.ts";
import { sanitizeFacts } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-facts.ts";
import { renderDiagnostics } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-render.ts";
import { uncached } from "../../../skills/dispatch/scripts/toolkit/domain/usage-math.ts";
import type { Fold } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { observe } from "../../helpers/call-context.ts";
import { writeJson } from "../../helpers/files.ts";
import { defined, narrow, text } from "../../helpers/guards.ts";
import { saveRound } from "../../helpers/review-round.ts";
import { EMPTY_RUN } from "../../helpers/run-facts.ts";
import { sessionFacts } from "../../helpers/session-facts.ts";
import { sessionFixture } from "../../helpers/session-world.ts";
import { usageFs } from "../../helpers/usage-fs.ts";
import { saveReviewedRound, rosterSlot } from "./helpers/diagnosed-round.ts";
import {
  workloadCapture,
  stageRecord,
  cycleRecord,
  diagnosedSession,
} from "./helpers/diagnosed-session.ts";
import { ledgerRow } from "./helpers/ledger-row.ts";
import { clearCaptures, writeCapture, captureBody } from "./helpers/session.ts";

test("diagnostics distinguish healthy observed captures from absent and damaged collection", () => {
  const f = diagnosedSession();

  const fold = { records: [], lastSeq: 0 };

  const report = () => {
    const written = writeMeasured(f.session, {
      runs: [sessionFacts(f.session, fold, "complete")],
      pricer: undefined,
    });

    return {
      text: fs.readFileSync(defined(written.path), "utf-8"),
      health: renderDiagnostics([sessionFacts(f.session, fold, "complete")])
        .model.provenance.collection.state,
    };
  };

  assert.equal(report().health, "unknown");

  const observer = defined(observe(f, "delegate run"));

  assert.equal(report().health, "partial");
  assert.match(report().text, /^- Collection warning: partial/mu);
  observer.finish({ ok: true, summary: "done", value: null });
  assert.equal(report().health, "complete for observed captures");
  assert.doesNotMatch(report().text, /Collection warning/u);
  assert.equal(
    sessionFacts(f.session, fold, "complete").collection?.completed,
    1
  );
  writeCapture(f.session, "bad.json", { notACapture: true });
  assert.equal(report().health, "partial");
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
});

test("capture span is a lower bound when the capture with the latest start has no end", () => {
  const f = sessionFixture({ memory: true });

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
});

test("capture span is omitted without a recorded end after the first start", () => {
  const f = sessionFixture({ memory: true });

  assert.equal(captureSpanOf(f.session), undefined, "no capture");

  writeTimedCapture(f.session, "running", { start: 3000 });

  assert.equal(captureSpanOf(f.session), undefined, "no recorded end");

  writeTimedCapture(f.session, "reversed", { start: 5000, end: 1000 });

  assert.equal(captureSpanOf(f.session), undefined, "the end is earlier");
});

const NO_RECORDS: Fold = { records: [], lastSeq: 0 };

test("provenance holds one snapshot per toolkit version, build and configuration", () => {
  const f = sessionFixture({ memory: true });

  const skill = path.join(f.root, "skill");
  fs.mkdirSync(skill);
  f.deps.skillRoot = skill;

  for (const [version, concurrency] of [
    ["1.2.3", 2],
    ["1.2.3", 2],
    ["1.2.4", 3],
  ] as const) {
    fs.writeFileSync(path.join(skill, "SKILL.md"), `skill ${version}`);
    writeJson(path.join(skill, "skill-hashes.json"), { $version: version });
    writeJson(path.join(skill, "config.jsonc"), {
      diagnostics: true,
      "write-concurrency": concurrency,
    });
    defined(observe(f, "delegate run")).finish({
      ok: true,
      summary: "done",
      value: null,
    });
  }

  const provenance = defined(
    sessionFacts(f.session, NO_RECORDS, "complete").provenance
  );

  assert.deepEqual(
    provenance
      .map((p) => [p.version, p.config?.["write-concurrency"]])
      .toSorted((left, right) =>
        narrow(left[0], text).localeCompare(narrow(right[0], text))
      ),
    [
      ["1.2.3", 2],
      ["1.2.4", 3],
    ]
  );
  assert.equal(new Set(provenance.map((p) => p.build)).size, 2);
});

test("the calls of one phase add their wall time and mix their outcomes, whatever the capture names", () => {
  const f = sessionFixture({ memory: true });

  const calls = [
    { start: 0, result: { end: 1000, outcome: "ok" } },
    { start: 2000, result: { end: 3500, outcome: "native-pending" } },
    { start: 5000 },
  ].map((times) => captureBody("delegate-run", times));

  const phasesOf = (names: readonly string[]) => {
    clearCaptures(f.session);

    for (const [index, call] of calls.entries()) {
      writeCapture(f.session, `${names[index]}.json`, call);
    }

    return sessionFacts(f.session, NO_RECORDS, "complete").phases.map(
      ({ name, outcome, wallMs }) => [name, outcome, wallMs]
    );
  };

  assert.deepEqual(phasesOf(["a", "b", "c"]), [["delegate", "mixed", 2500]]);
  assert.deepEqual(phasesOf(["c", "b", "a"]), [["delegate", "mixed", 2500]]);
});

test("the replays of a native slot in later calls count as one completed launch", () => {
  const f = diagnosedSession();

  for (const state of ["pending", "completed", "completed"] as const) {
    const o = defined(observe(f, "delegate run"));

    o.observer.event({
      kind: "native",
      subject: path.join(f.session, ".state", "delegates", "subject"),
      slot: "codex[0]",
      platform: "codex",
      model: "m",
      attempt: state === "pending" ? 1 : 0,
      state,
      replay: state === "completed",
    });
    o.finish({ ok: true, summary: "done", value: null });
  }

  assert.deepEqual(
    sessionFacts(f.session, NO_RECORDS, "complete").invocations.map((row) => [
      row.surface,
      row.nativeState,
      row.launched,
    ]),
    [["native", "completed", false]]
  );
});

test("each damaged capture or round counts as corrupt, and an open capture as incomplete", () => {
  const f = sessionFixture({ memory: true });

  const collection = () => {
    const { corrupt, incomplete } = defined(
      sessionFacts(f.session, NO_RECORDS, "complete").collection
    );

    return { corrupt, incomplete };
  };

  writeCapture(f.session, "open.json", captureBody("lint-run", { start: 0 }));
  saveReviewedRound({
    session: f.session,
    review: "code-alpha",
    round: 1,
    roster: [],
    outcomes: [],
  });
  assert.deepEqual(collection(), { corrupt: 0, incomplete: 1 });

  writeCapture(f.session, "corrupt.json", { notACapture: true });
  writeCapture(f.session, "invalid.json", null);
  assert.deepEqual(collection(), { corrupt: 2, incomplete: 1 }, "captures");

  const reviewDir = path.join(f.session, ".state", "reviews", "code-alpha");
  fs.mkdirSync(path.join(reviewDir, "spill"));
  assert.equal(collection().corrupt, 2, "spill/ is not a round");
  fs.mkdirSync(path.join(reviewDir, "round-2"));
  assert.equal(collection().corrupt, 3, "round without round.json");
  fs.mkdirSync(path.join(reviewDir, "round-3"));
  fs.writeFileSync(path.join(reviewDir, "round-3", "round.json"), "{bad");
  assert.equal(collection().corrupt, 4, "malformed round.json");
});

test("the retro state tells a missing, malformed, invalid, unreadable and collected retro apart", () => {
  const f = sessionFixture({ memory: true });
  const file = path.join(f.session, ".state", "retro.json");
  const notes = [{ id: "retro-1", evidence: "One bounded observation." }];

  const retroOf = () => {
    const facts = sessionFacts(f.session, NO_RECORDS, "complete");

    return [facts.retroState, facts.observations];
  };

  assert.deepEqual(retroOf(), ["missing", undefined]);
  writeJson(file, notes);
  assert.deepEqual(retroOf(), ["collected", notes]);
  writeJson(file, []);
  assert.equal(retroOf()[0], "empty");
  writeJson(file, {});
  assert.equal(retroOf()[0], "invalid");
  fs.writeFileSync(file, "{invalid");
  assert.deepEqual(retroOf(), ["malformed", undefined]);
  fs.rmSync(file);
  fs.mkdirSync(file);
  assert.deepEqual(retroOf(), ["unreadable", undefined]);
});

test("a second launch of one task counts as a relaunch", () => {
  const f = sessionFixture({ memory: true });

  const launches = ["A", "B", "A"].map((task, index) =>
    ledgerRow({
      seq: index + 1,
      key: `launch-${index}`,
      at: "2026-01-01T00:00:00Z",
      kind: "writer",
      by: "tool",
      data: {
        task,
        phase: "launched",
        path: `launch-${index}`,
        base: {
          commit: "a".repeat(40),
          seq: 0,
          taskSection: `sha256:${"b".repeat(64)}`,
        },
      },
    })
  );

  const relaunchesAfter = (count: number) =>
    sessionFacts(
      f.session,
      { records: launches.slice(0, count), lastSeq: count },
      "complete"
    ).relaunches;

  assert.equal(relaunchesAfter(2), 0);
  assert.equal(relaunchesAfter(3), 1);
});

test("saved rounds without a capture give one phase per review and a row for a native slot only", () => {
  const f = sessionFixture({ memory: true });

  const save = (
    review: string,
    round: number,
    outcome: Parameters<typeof saveReviewedRound>[0]["outcomes"][number]
  ) => {
    saveReviewedRound({
      session: f.session,
      review,
      round,
      roster: [
        rosterSlot(outcome.slot, "codex", {
          native: outcome.state === "native",
        }),
      ],
      outcomes: [outcome],
    });
  };

  const failed = { slot: "codex[0]", state: "failed", cls: "timeout" };
  save("review-alpha", 1, failed);
  save("review-alpha", 2, {
    slot: "codex[0]",
    state: "native",
    platform: "codex",
  });
  save("review-beta", 1, failed);

  const facts = sessionFacts(f.session, NO_RECORDS, "pass");

  assert.deepEqual(
    facts.phases.map(({ name }) => name),
    ["code review", "code review"]
  );
  assert.deepEqual(
    facts.roundTiming?.map(({ round, cap }) => [round, cap]),
    [
      [1, 4],
      [2, 4],
      [1, 4],
    ]
  );
  assert.deepEqual(
    facts.invocations.map((row) => [
      row.phase,
      row.slot,
      row.surface,
      row.launched,
      row.outcome,
    ]),
    [
      [
        facts.roundTiming?.[0]?.review,
        "codex[0]",
        "native",
        false,
        "native-pending",
      ],
    ]
  );
});

const verbOf = (
  records: Fold["records"],
  prepare?: (session: string) => void
) => {
  const f = sessionFixture({ memory: true });

  prepare?.(f.session);

  return sessionFacts(
    f.session,
    { records, lastSeq: records.length },
    "complete"
  ).verb;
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
});

test("uncached tokens add reasoning only where the platform counts it apart from output", () => {
  const usage = { input: 10, cacheWrite: 4, output: 3, reasoning: 5 };

  assert.equal(uncached(usage, "opencode"), 22);
  assert.equal(uncached(usage, "claude"), 17);
  assert.equal(uncached(usage, undefined), 17);
});

const partialAfter = (recordAtMs: number) => {
  const f = sessionFixture({ memory: true });
  writeTimedCapture(f.session, "first", { start: 5000, end: 6000 });
  // A render alone is no recorded start.
  writeCapture(
    f.session,
    "render.json",
    captureBody("report-render", { start: 100, end: 200 })
  );

  const record = ledgerRow({
    seq: 1,
    key: "level",
    by: "tool",
    kind: "level",
    at: new Date(recordAtMs).toISOString(),
    data: { level: "low" },
  });

  return sessionFacts(
    f.session,
    { records: [record], lastSeq: 1 },
    "complete",
    {
      manifest: {
        ...readManifest(f.session),
        createdAt: new Date(1000).toISOString(),
      },
      host: null,
      deps: { ...f.deps, env: {}, clock: () => 0, hostUsageFs: usageFs({}) },
    }
  ).collection.partial;
};

test("a ledger record older than the first recorded call makes the collection partial, a seeded record does not", () => {
  assert.equal(partialAfter(3000), 1);
  // Seeding stamps its records with the creation time of the session.
  assert.equal(partialAfter(1000), 0);
  assert.equal(partialAfter(7000), 0);
});
