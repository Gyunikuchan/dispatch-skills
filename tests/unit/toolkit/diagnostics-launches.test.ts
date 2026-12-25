import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  BRIEF_GOLDEN_INPUTS,
  goldenDesignRecords,
  goldenIncrementFolder,
  incrementDesignSource,
} from "../../../scripts/fixtures/brief-golden-inputs.ts";
import { isRecord } from "../../../skills/dispatch/scripts/lib/json.ts";
import { resolvePricing } from "../../../skills/dispatch/scripts/lib/pricing.ts";
import {
  insertLedgerRows,
  writeDb,
} from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { diagnosticSubject } from "../../../skills/dispatch/scripts/toolkit/diagnostics-capture.ts";
import { writeDiagnosticsPair } from "../../../skills/dispatch/scripts/toolkit/diagnostics.ts";
import {
  currentHashes,
  foldRows,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import type { Fold } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { reviewGenerationDirectory } from "../../../skills/dispatch/scripts/toolkit/review-state.ts";
import { cleanSpec } from "../../helpers/artifacts.ts";
import { observe } from "../../helpers/call-context.ts";
import { defined } from "../../helpers/guards.ts";
import { reportingDelegate } from "../../helpers/reporting-delegate.ts";
import { expectCall, callTool } from "../../helpers/session-call.ts";
import { sessionFacts } from "../../helpers/session-facts.ts";
import { sessionFixture } from "../../helpers/session-world.ts";
import { copySkill } from "../../helpers/skill-copy.ts";
import { slotRequest } from "../../helpers/slot-request.ts";
import { usageFs } from "../../helpers/usage-fs.ts";
import { saveReviewedRound, rosterSlot } from "./helpers/diagnosed-round.ts";
import {
  captureBodies,
  readBack,
  onlyCapture,
  launchesOf,
  usageLine,
  launchDigest,
  HOSTED_CONFIG,
  diagnosedSession,
} from "./helpers/diagnosed-session.ts";
import { ledgerRow, seedRows } from "./helpers/ledger-row.ts";
import { writeCapture, captureBody, fanOutIn } from "./helpers/session.ts";

const LAUNCH_SUBJECT = "0123456789abcdef";

const emptyFold: Fold = { records: [], lastSeq: 0 };

interface LaunchRowFields {
  attempt?: number;
  outcome?: string;
  nudge?: true;
  subject?: string | undefined;
  slot?: string | undefined;
  startMs?: number | undefined;
  usage?: { input: number; output: number };
}

const launchRow = (fields: LaunchRowFields = {}) => ({
  platform: "claude",
  model: "m",
  mode: "cli",
  surface: "cli",
  launched: true,
  outcome: "ok",
  subject: LAUNCH_SUBJECT,
  slot: "claude[0]",
  startMs: 1000,
  attempt: 1,
  usage: { input: 100, output: 0 },
  ...fields,
});

const launchCapture = (
  session: string,
  name: string,
  start: number,
  invocations: unknown[]
) => {
  writeCapture(
    session,
    `${name}.json`,
    captureBody("review-run-code", { start, end: start + 1, invocations })
  );
};

test("repeated launch row with the same subject, slot and start is counted once with its usage", () => {
  const f = sessionFixture({ memory: true });

  launchCapture(f.session, "first", 1000, [launchRow({ attempt: 2 })]);
  launchCapture(f.session, "second", 2000, [launchRow({ attempt: 1 })]);

  const facts = sessionFacts(f.session, emptyFold, "complete");

  assert.deepEqual(
    facts.invocations.map((i) => i.usage?.input),
    [100],
    "one launch counts its usage once"
  );
});

test("repeated launch row that differs only in attempt keeps the first process row and its nudge row", () => {
  const f = sessionFixture({ memory: true });

  launchCapture(f.session, "first", 1000, [
    launchRow({ attempt: 2, outcome: "timeout" }),
  ]);
  launchCapture(f.session, "second", 2000, [
    launchRow({ attempt: 1, outcome: "timeout" }),
    launchRow({ attempt: 2, startMs: 3000, nudge: true }),
  ]);

  const facts = sessionFacts(f.session, emptyFold, "complete");

  assert.deepEqual(
    facts.invocations.map((i) => [i.attempt, i.outcome, i.nudge === true]),
    [
      [2, "timeout", false],
      [2, "ok", true],
    ]
  );
});

test("repeated launch rows that differ in subject, slot or start are all kept", () => {
  const f = sessionFixture({ memory: true });

  launchCapture(f.session, "first", 1000, [launchRow()]);
  launchCapture(f.session, "second", 2000, [
    launchRow(),
    launchRow({ subject: "fedcba9876543210" }),
    launchRow({ slot: "codex[0]" }),
    launchRow({ startMs: 1500 }),
  ]);

  const facts = sessionFacts(f.session, emptyFold, "complete");

  assert.deepEqual(
    facts.invocations.map((i) => [i.subject, i.slot, i.startMs]),
    [
      [LAUNCH_SUBJECT, "claude[0]", 1000],
      ["fedcba9876543210", "claude[0]", 1000],
      [LAUNCH_SUBJECT, "codex[0]", 1000],
      [LAUNCH_SUBJECT, "claude[0]", 1500],
    ]
  );
});

test("repeated launch rows that lack a subject, a slot or a start are never dropped", () => {
  const f = sessionFixture({ memory: true });

  const missing = [
    { subject: undefined },
    { slot: undefined },
    { startMs: undefined },
  ];

  for (const [index, fields] of missing.entries()) {
    for (const start of [1000, 2000]) {
      launchCapture(f.session, `missing-${index}-${start}`, start, [
        launchRow(fields),
      ]);
    }
  }

  const facts = sessionFacts(f.session, emptyFold, "complete");

  assert.equal(facts.invocations.length, 6);
});

test("repeated launch row followed by a nudge row gives the recovery figures of one process", () => {
  const recovered = launchRow({
    outcome: "timeout",
    usage: { input: 100, output: 0 },
  });

  const nudge = launchRow({
    attempt: 2,
    nudge: true,
    startMs: 3000,
    usage: { input: 300, output: 0 },
  });

  const pricer = resolvePricing(
    { asOf: "2026-11-24", source: [], models: {} },
    { m: { rates: { input: 1_000_000, output: 0 } } }
  );

  assert.ok(pricer);

  const single = sessionFixture({ memory: true });
  const repeated = sessionFixture({ memory: true });

  launchCapture(single.session, "one", 1000, [recovered, nudge]);
  launchCapture(repeated.session, "first", 500, [{ ...recovered, attempt: 2 }]);
  launchCapture(repeated.session, "second", 2000, [recovered, nudge]);

  const wasteLineOf = (session: string) => {
    const report = fs.readFileSync(
      writeDiagnosticsPair(
        session,
        [sessionFacts(session, emptyFold, "complete")],
        pricer
      ).path,
      "utf-8"
    );

    return /^- Waste \/ recovery: .*$/mu.exec(report)?.[0];
  };

  assert.match(
    wasteLineOf(single.session) ?? "",
    /extra 1 · superseded 0 · nudge 1 · wrap-up 0/u
  );
  assert.match(
    wasteLineOf(single.session) ?? "",
    /~\$300\.00/u,
    "only the nudge row's cost is recovery cost"
  );
  assert.equal(wasteLineOf(repeated.session), wasteLineOf(single.session));
});

const phaseAt = (seq: number, ms: number, phase: string) =>
  ledgerRow({
    seq,
    key: `k${seq}`,
    at: new Date(ms).toISOString(),
    kind: "integrate",
    by: "tool",
    data: { phase, included: [] },
  });

test("launches of a dropped round and of a later round with the same number count once each, the dropped ones in one line of no stage", () => {
  const f = sessionFixture({ memory: true });

  const dir = saveReviewedRound({
    session: f.session,
    review: "code-integration",
    round: 2,
    roster: [rosterSlot("claude[0]", "claude", { model: "m" })],
    outcomes: [{ slot: "claude[0]", state: "done" }],
  });

  const subject = diagnosticSubject(reviewGenerationDirectory(dir, 1));

  const reviewPhase = sessionFacts(f.session, emptyFold, "complete").phases[0]
    ?.key;

  const fold = foldRows([
    phaseAt(1, 100, "opened"),
    phaseAt(2, 1000, "reopened"),
    phaseAt(3, 2000, "dropped"),
  ]);

  launchCapture(f.session, "dropped", 1500, [
    launchRow({ subject, startMs: 1500 }),
  ]);
  launchCapture(f.session, "later", 3000, [
    launchRow({ subject, startMs: 3000, usage: { input: 7, output: 0 } }),
  ]);

  const facts = sessionFacts(f.session, fold, "complete");

  assert.deepEqual(
    facts.invocations.map((i) => [i.phase, i.reviewRound, i.usage?.input]),
    [
      ["dropped-follow-ups", undefined, 100],
      [reviewPhase, 2, 7],
    ]
  );
  assert.deepEqual(
    facts.phases.filter(({ name }) => name === "dropped follow-ups"),
    [{ key: "dropped-follow-ups", name: "dropped follow-ups" }]
  );
});

test("launch record: a capture stores the role and a digest of each launched file", () => {
  const f = diagnosedSession();

  const observer = defined(observe(f, "brief explorer"));

  observer.observer.launch(
    "explorer",
    path.join(f.session, ".state", "briefs", "explorer-1.md")
  );
  observer.finish({ ok: true, exit: 0, summary: "done", value: null });

  assert.deepEqual(onlyCapture(f.session)["launches"], [
    { role: "explorer", file: launchDigest(".state/briefs/explorer-1.md") },
  ]);
});

test("a native slot takes its span from the one host subagent that names its prompt file", () => {
  const promptFile =
    ".state/reviews/plan-a/round-1/gen-1/prompts/native[0].native.md";

  const spanOf = (
    subagents: readonly (readonly [string, number, number])[]
  ) => {
    const f = sessionFixture({ memory: true });

    saveReviewedRound({
      session: f.session,
      review: "plan-a",
      round: 1,
      roster: [rosterSlot("native[0]", "native", { native: true, model: "m" })],
      outcomes: [{ slot: "native[0]", state: "native" }],
    });
    writeCapture(
      f.session,
      "run.json",
      captureBody("lint-run", {
        start: 1000,
        end: 1100,
        launches: [{ role: "reviewer", file: launchDigest(promptFile) }],
      })
    );

    const named = JSON.stringify({
      type: "user",
      timestamp: new Date(0).toISOString(),
      message: {
        role: "user",
        content: `Read ${path.basename(f.session)}/${promptFile}`,
      },
    });

    const files = new Map([
      ["/home/.claude/projects/p/host-1.jsonl", usageLine("h", 1050, 1, 1)],
    ]);

    for (const [index, [prompt, first, last]] of subagents.entries()) {
      files.set(
        `/home/.claude/projects/p/host-1/subagents/agent-${index}.jsonl`,
        [
          prompt === "named" ? named : "{}",
          usageLine(`s${index}a`, first, 1, 1),
          usageLine(`s${index}b`, last, 1, 1),
        ].join("\n")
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
        deps: {
          ...f.deps,
          clock: () => 2000,
          env: {
            CLAUDE_CODE_SESSION_ID: "host-1",
            HOME: "/home",
            USERPROFILE: "/home",
          },
          hostUsageFs: usageFs(Object.fromEntries(files)),
        },
      }
    );

    return defined(facts.roundTiming?.[0]?.slots[0]).attempts.flatMap((a) =>
      a.startMs === undefined ? [] : [[a.startMs, a.endMs]]
    );
  };

  assert.deepEqual(
    spanOf([
      ["named", 1100, 1300],
      ["other", 1200, 1900],
    ]),
    [[1100, 1300]]
  );
  assert.deepEqual(spanOf([["other", 1200, 1900]]), []);
  assert.deepEqual(
    spanOf([
      ["named", 1100, 1300],
      ["named", 1200, 1900],
    ]),
    []
  );
});

test("launch record: the allowlist drops a role outside the launch roles or a malformed digest and bounds the list at 256", () => {
  const valid = Array.from({ length: 300 }, (_, index) => ({
    role: "utility",
    file: index.toString(16).padStart(16, "0"),
  }));

  const f = sessionFixture({ memory: true });

  const { launches } = readBack(f.session, {
    launches: [
      { role: "explorer", file: "9f2c41d07ab3e655" },
      { role: "delegate", file: "9f2c41d07ab3e655" },
      { role: "writer", file: "9f2c41d07ab3e65" },
      { role: "reviewer", file: "zzzzzzzzzzzzzzzz" },
      ...valid,
    ],
  });

  assert.deepEqual(launches, [
    { role: "explorer", file: "9f2c41d07ab3e655" },
    ...valid.slice(0, 255),
  ]);
});

test("launch record: review run records reviewer and delegate run records voice for CLI and native launches", async () => {
  for (const [tool, kind, role] of [
    ["review", "code", "reviewer"],
    ["delegate", undefined, "voice"],
  ] as const) {
    const f = diagnosedSession();

    f.deps.hostUsageFs = usageFs({});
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
            model: null,
            mode: "cli",
            effort: null,
            launched: true,
            outcome: "ok",
          },
        ],
      })
    );

    const observer = defined(
      observe({ ...f, caller: { host: "claude" } }, `${tool} run`, kind)
    );

    await fanOutIn(
      {
        dir: path.join(f.session, "native"),
        slots: [rosterSlot("claude[0]", "claude", { native: true })],
        prompt: "question",
        validate: (text) => ({ ok: true, text }),
      },
      observer
    );
    await observer.deps.delegate(
      "claude",
      slotRequest(f.session, "claude[0]"),
      "cli"
    );
    observer.finish({ ok: true, exit: 0, summary: "done", value: null });

    const { invocations } = onlyCapture(f.session);
    assert.ok(Array.isArray(invocations));
    assert.equal(
      invocations.filter(isRecord).find((row) => row["launched"] === true)?.[
        "dispatchRole"
      ],
      role,
      `${tool} run invocation dispatch role`
    );
    assert.deepEqual(
      launchesOfSession(f.session).map((launch) => launch.role),
      [role],
      `${tool} run native launch role`
    );
  }
});

interface LaunchEntry {
  role: string;
  file: string;
}

const byFile = (a: LaunchEntry, b: LaunchEntry) => a.file.localeCompare(b.file);

const launchesOfSession = (session: string): LaunchEntry[] =>
  captureBodies(session).flatMap((capture) => launchesOf(capture) ?? []);

const { orchestrator } = BRIEF_GOLDEN_INPUTS;

/** `brief orchestrator` flags for one increment of the fixture design session. */
const orchestratorFlags = [
  "brief",
  "orchestrator",
  "--increment",
  orchestrator.increment,
  "--parent-model-effort",
  orchestrator.parentModelEffort,
];

/** Seeds the design session that `brief orchestrator --increment` reads: the bound spec and design, a current approval and one seeded increment. */
const seedDesignSession = (f: ReturnType<typeof sessionFixture>) => {
  const spec = f.artifact(
    BRIEF_GOLDEN_INPUTS.specFile,
    BRIEF_GOLDEN_INPUTS.spec
  );

  f.artifact(orchestrator.designFile, incrementDesignSource(orchestrator.rows));
  fs.mkdirSync(path.dirname(path.join(f.root, orchestrator.planFile)), {
    recursive: true,
  });
  fs.writeFileSync(path.join(f.root, orchestrator.planFile), "done\n");

  for (const [id] of orchestrator.rows) {
    fs.mkdirSync(path.join(f.root, goldenIncrementFolder(id)), {
      recursive: true,
    });
  }

  const hashes = currentHashes(f.root, {
    spec: path.basename(spec),
    design: orchestrator.designFile,
  });

  const rows = goldenDesignRecords({
    spec: hashes.spec ?? "",
    design: hashes.design ?? "",
  }).map((entry, index) => ({
    seq: index + 1,
    at: BRIEF_GOLDEN_INPUTS.at,
    key: `record-${index + 1}`,
    by: "orchestrator",
    ...entry,
  }));

  writeDb(f.session, (tx) => {
    insertLedgerRows(tx, seedRows(rows));
  });
};

const skillWithConfig = (root: string, enabled: boolean) =>
  copySkill(path.join(root, "skill"), {
    ...HOSTED_CONFIG,
    diagnostics: enabled,
  });

test("launch record: brief explorer and brief orchestrator each record the brief they wrote", async () => {
  const f = sessionFixture();

  const skill = skillWithConfig(f.root, true);
  const deps = { ...f.deps, skillRoot: skill };
  seedDesignSession(f);

  await expectCall(
    f,
    0,
    [
      "brief",
      "explorer",
      "--json",
      '{"objective":"Explore","questions":["How?"]}',
      "--host",
      "codex",
    ],
    deps
  );
  await expectCall(f, 0, [...orchestratorFlags, "--host", "codex"], deps);
  assert.deepEqual(
    launchesOfSession(f.session).toSorted(byFile),
    [
      {
        role: "explorer",
        file: launchDigest(".state/briefs/explorer-1.md"),
      },
      {
        role: "child-orchestrator",
        file: launchDigest(".state/briefs/orchestrator-1.md"),
      },
    ].toSorted(byFile)
  );
});

test("launch record: brief verifier records the verifier lead brief it wrote as a verifier-lead launch", async () => {
  const f = sessionFixture();

  const skill = skillWithConfig(f.root, true);
  f.artifact("mission.spec.md", cleanSpec());

  await expectCall(
    f,
    0,
    [
      "brief",
      "verifier",
      "--json",
      JSON.stringify({
        checkoutPath: "chk",
        base: "abc",
        specPath: "mission.spec.md",
        cycle: "1",
        constraints: "Check the first increment goal",
      }),
      "--host",
      "codex",
    ],
    { skillRoot: skill }
  );

  assert.deepEqual(launchesOfSession(f.session), [
    {
      role: "verifier-lead",
      file: launchDigest(".state/briefs/verifier-1.md"),
    },
  ]);
});

test("launch record: a failed brief orchestrator writes no record", async () => {
  const f = sessionFixture();

  const skill = skillWithConfig(f.root, true);

  seedDesignSession(f);

  // The seeded increment is complete but for one required flag, so the render refuses before it writes a brief.
  const { exit } = await callTool(
    f,
    [...orchestratorFlags.slice(0, 4), "--host", "codex"],
    { skillRoot: skill }
  );

  assert.notEqual(exit, 0);
  assert.deepEqual(launchesOfSession(f.session), []);
});
