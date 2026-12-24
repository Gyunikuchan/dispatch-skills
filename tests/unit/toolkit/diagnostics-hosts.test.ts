import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { hostThreadOf } from "../../../skills/dispatch/scripts/toolkit/diagnostics-capture.ts";
import { rowsInSeveralRuns } from "../../../skills/dispatch/scripts/toolkit/diagnostics-hosts.ts";
import type { HostReadLog } from "../../../skills/dispatch/scripts/toolkit/diagnostics-hosts.ts";
import { sessionFacts } from "../../../skills/dispatch/scripts/toolkit/diagnostics.ts";
import { sanitizeFacts } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-facts.ts";
import { reconcileChecks } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-model.ts";
import { renderDiagnostics } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-render.ts";
import { defined } from "../../helpers/guards.ts";
import { readHostUsage } from "../../helpers/host-usage.ts";
import { saveRound } from "../../helpers/review-round.ts";
import { EMPTY_RUN } from "../../helpers/run-facts.ts";
import { sessionFixture } from "../../helpers/session-world.ts";
import { missingDb, query, usageFs } from "../../helpers/usage-fs.ts";
import {
  roundSubject,
  workloadCapture,
  reviewRun,
  usageLine,
  launchDigest,
} from "./helpers/diagnosed-session.ts";
import { writeCapture, captureBody } from "./helpers/session.ts";

// A query's own session id would name the session and bypass the env lookup under test.
const { sessionId: _queryId, ...unnamedQuery } = query;

const verifierLeadCall = (atMs: number) => ({
  role: "subagent" as const,
  model: "m",
  effort: null,
  input: 100,
  output: 10,
  atMs,
  depth: 1,
  turns: 1,
  responseActor: "v",
});

test("verifier-lead usage across implementation and code review rolls up to verification stage and utility tier", () => {
  const hostUsage = readHostUsage(
    "claude",
    {
      ...unnamedQuery,
      env: () => "host",
      stages: [
        { stage: "implementation", atMs: 1000 },
        { stage: "code review", atMs: 2000 },
      ],
      launches: {
        sessionName: "design",
        launches: [
          { role: "verifier-lead", file: launchDigest("verifier.md") },
        ],
      },
    },
    usageFs({}),
    {
      claude: {
        read: () => ({
          calls: [verifierLeadCall(1500), verifierLeadCall(2500)],
          agents: [{ id: "v", launchPrompt: "Read design/verifier.md" }],
          response: { basis: "claude-assistant-message" },
        }),
      },
    }
  );

  const { model } = renderDiagnostics([
    {
      ...EMPTY_RUN,
      hostUsages: [hostUsage],
    },
  ]);

  assert.equal(model.truncated, false);

  if (model.truncated) {
    return;
  }

  // The host row is a read gap with no tokens; only the verifier-lead tokens carry a tier.
  const tiers = model.tiers.filter((t) => t.tokens.state === "exact");

  assert.deepEqual(
    tiers.map((t) => [t.tier, t.tokens]),
    [["utility", { state: "exact", value: 220 }]]
  );
  assert.deepEqual(
    model.tokensByStage.map((r) => r.stage),
    ["verification"]
  );
  assert.deepEqual(
    model.stages.map((r) => r.stage),
    ["verification"]
  );
});

interface TranscriptFamily {
  [sessionId: string]: { lines: string[]; agents?: Record<string, string[]> };
}

const buffer = (lines: string[]) => Buffer.from(lines.join("\n"));

/** A Claude store holding each session's transcript and the agent transcripts under it; `reads` and `failAfterStats` expose the port's use. */
const claudeFamilyFs = (family: TranscriptFamily) => {
  const reads: string[] = [];
  const stats = new Map<string, number>();
  const failAfterStats = new Map<string, number>();

  const linesOf = (file: string) => {
    const name = path.basename(file, ".jsonl");

    return name.startsWith("agent-")
      ? Object.values(family)
          .flatMap(({ agents = {} }) => Object.entries(agents))
          .find(([id]) => `agent-${id}` === name)?.[1]
      : family[name]?.lines;
  };

  return {
    reads,
    /** The nth stat of a transcript throws, so a later read of it fails. */
    failAfterStats,
    list: (dir: string) => {
      if (dir.endsWith("projects")) {
        return ["p"];
      }

      return path.basename(dir) === "subagents"
        ? Object.keys(
            family[path.basename(path.dirname(dir))]?.agents ?? {}
          ).map((id) => `agent-${id}.jsonl`)
        : [];
    },
    stat: (file: string) => {
      const name = path.basename(file);
      stats.set(name, (stats.get(name) ?? 0) + 1);

      if ((stats.get(name) ?? 0) > (failAfterStats.get(name) ?? Infinity)) {
        throw Object.assign(new Error("denied"), { code: "EACCES" });
      }

      const lines = linesOf(file);

      return lines ? { size: buffer(lines).length, mtimeMs: 1_000_000 } : null;
    },
    read: (file: string) => {
      reads.push(path.basename(file));

      return buffer(defined(linesOf(file)));
    },
    decompress: null,
    readDb: missingDb,
  };
};

const hostCapture = (
  f: ReturnType<typeof sessionFixture>,
  hostId: string,
  start: number,
  end: number
) => {
  writeCapture(
    f.session,
    `${hostId}-${start}.json`,
    captureBody("lint-run", { start, end, host: "claude", hostId })
  );
};

const familyFacts = (
  f: ReturnType<typeof sessionFixture>,
  hostFs: ReturnType<typeof claudeFamilyFs>,
  env: Record<string, string> = {},
  scope: { envOnly?: true } = {}
) =>
  sessionFacts(f.session, { records: [], lastSeq: 0 }, "complete", {
    ...scope,
    manifest: {
      ...readManifest(f.session),
      createdAt: new Date(100).toISOString(),
    },
    host: "claude",
    deps: {
      ...f.deps,
      clock: () => 9000,
      env,
      hostUsageFs: hostFs,
    },
  });

const inputOf = (
  usage: { rows: { role: string; input: number }[] },
  role: string
) => usage.rows.filter((r) => r.role === role).reduce((n, r) => n + r.input, 0);

test("a subagent that ran toolkit calls counts once under its parent whatever the capture order", () => {
  const f = sessionFixture({ memory: true });

  try {
    const hostFs = claudeFamilyFs({
      "parent-id": {
        lines: [usageLine("p1", 1050, 10, 1)],
        agents: {
          "child-aaa": [usageLine("a1", 5050, 20, 2)],
          "child-bbb": [usageLine("b1", 350, 30, 3)],
        },
      },
      "other-id": {
        lines: [usageLine("o1", 2050, 40, 4)],
        agents: { "other-sub": [usageLine("s1", 2060, 60, 6)] },
      },
    });

    // One subagent captured before its parent's first capture and one after its last; the unrelated session sits between.
    hostCapture(f, "child-bbb", 300, 400);
    hostCapture(f, "parent-id", 1000, 1100);
    hostCapture(f, "other-id", 2000, 2100);
    hostCapture(f, "child-aaa", 5000, 5100);

    const facts = familyFacts(f, hostFs);
    const usages = facts.hostUsages ?? [];

    assert.equal(usages.length, 2);
    assert.equal(facts.unreadHostSessions, undefined);
    // The parent's window grows to the later subagent's capture end, so its row at 5050 is counted.
    assert.deepEqual(
      usages.map((u) => [inputOf(u, "host"), inputOf(u, "subagent")]),
      [
        [10, 50],
        [40, 60],
      ]
    );

    // Labels continue across the kept sessions without overlap.
    const labels = usages.flatMap((u) =>
      (u.responses ?? []).flatMap((r) =>
        r.agent === undefined ? [] : [r.agent]
      )
    );

    assert.equal(new Set(labels).size, labels.length);
    assert.equal(labels.filter((l) => l.startsWith("subagent-")).length, 3);

    // Only a parent whose window grew reads twice.
    assert.equal(hostFs.reads.filter((n) => n === "parent-id.jsonl").length, 2);
    assert.equal(hostFs.reads.filter((n) => n === "other-id.jsonl").length, 1);

    const serialized = JSON.stringify(facts);

    for (const id of ["parent-id", "other-id", "child-aaa", "child-bbb"]) {
      assert.equal(serialized.includes(id), false);
    }

    assert.equal(serialized.includes("childSessionIds"), false);
  } finally {
    f.cleanup();
  }
});

test("a grandchild first linked through an absorbed child folds into the root parent and extends its window", () => {
  const f = sessionFixture({ memory: true });

  try {
    // A real root read lists descendants at every depth, so the root lists the grandchild beside the child.
    const grandchild = [usageLine("g1", 4060, 7, 1)];

    const hostFs = claudeFamilyFs({
      "parent-id": {
        lines: [usageLine("p1", 1050, 10, 1)],
        agents: {
          "child-aaa": [usageLine("a1", 1060, 20, 2)],
          "grand-ccc": grandchild,
        },
      },
      "child-aaa": {
        lines: [usageLine("c1", 350, 5, 5)],
        agents: { "grand-ccc": grandchild },
      },
    });

    // The child comes first in session order, so the grandchild links to it before the root claims it.
    hostCapture(f, "child-aaa", 300, 400);
    hostCapture(f, "parent-id", 1000, 1100);
    hostCapture(f, "grand-ccc", 4000, 4100);

    const usages = familyFacts(f, hostFs).hostUsages ?? [];

    assert.equal(usages.length, 1);
    assert.deepEqual(
      [
        inputOf(usages[0] ?? { rows: [] }, "host"),
        inputOf(usages[0] ?? { rows: [] }, "subagent"),
      ],
      [10, 27]
    );
  } finally {
    f.cleanup();
  }
});

test("a subagent stays its own host session when its parent's read is unavailable", () => {
  const f = sessionFixture({ memory: true });

  try {
    const hostFs = claudeFamilyFs({
      "child-aaa": { lines: [usageLine("c1", 5050, 7, 1)] },
    });

    hostCapture(f, "parent-id", 1000, 1100);
    hostCapture(f, "child-aaa", 5000, 5100);

    const facts = familyFacts(f, hostFs);

    assert.equal(facts.hostUsages?.length, 2);
    assert.equal(facts.unreadHostSessions, 1);
    assert.equal(inputOf(defined(facts.hostUsages?.[1]), "host"), 7);
  } finally {
    f.cleanup();
  }
});

test("a subagent stays its own host session when its parent's extended read fails", () => {
  const f = sessionFixture({ memory: true });

  try {
    const hostFs = claudeFamilyFs({
      "parent-id": {
        lines: [usageLine("p1", 1050, 10, 1)],
        agents: { "child-aaa": [usageLine("a1", 1060, 20, 2)] },
      },
      "child-aaa": { lines: [usageLine("c1", 5050, 7, 1)] },
    });

    hostFs.failAfterStats.set("parent-id.jsonl", 2);
    hostCapture(f, "parent-id", 1000, 1100);
    hostCapture(f, "child-aaa", 5000, 5100);

    const usages = familyFacts(f, hostFs).hostUsages ?? [];

    assert.equal(usages.length, 2);
    assert.deepEqual(
      usages.map((u) => inputOf(u, "host")),
      [10, 7]
    );
  } finally {
    f.cleanup();
  }
});

test("a host transcript that cannot be read counts as an unread session and names the error", () => {
  const f = sessionFixture({ memory: true });

  try {
    const hostFs = claudeFamilyFs({
      "parent-id": { lines: [usageLine("p1", 1050, 10, 1)] },
    });

    hostFs.failAfterStats.set("parent-id.jsonl", 0);
    hostCapture(f, "parent-id", 1000, 1100);

    const facts = familyFacts(f, hostFs);

    assert.equal(facts.unreadHostSessions, 1);
    assert.deepEqual(
      facts.hostUsages?.map(({ rows, unavailable }) => [rows, unavailable]),
      [[[], "read-error:EACCES"]]
    );
  } finally {
    f.cleanup();
  }
});

const agents = (prefix: string) =>
  Object.fromEntries(
    Array.from({ length: 20 }, (_, n) => [
      `${prefix}-${n}`,
      [usageLine(`${prefix}${n}`, 1050 + n, 1, 1)],
    ])
  );

test("response labels stop at the shared cap across kept host sessions", () => {
  const f = sessionFixture({ memory: true });

  try {
    const hostFs = claudeFamilyFs({
      "first-id": {
        lines: [usageLine("f1", 1050, 1, 1)],
        agents: agents("fa"),
      },
      "second-id": {
        lines: [usageLine("s1", 2050, 1, 1)],
        agents: agents("sb"),
      },
    });

    hostCapture(f, "first-id", 1000, 1100);
    hostCapture(f, "second-id", 2000, 2100);

    const [first, second] = familyFacts(f, hostFs).hostUsages ?? [];

    const labelsOf = (usage: typeof first) =>
      (usage?.responses ?? []).flatMap((r) =>
        r.agent === undefined ? [] : [r.agent]
      );

    assert.equal(first?.agentsDropped, false);
    assert.equal(second?.agentsDropped, true);
    assert.equal(new Set([...labelsOf(first), ...labelsOf(second)]).size, 32);

    const dropped = second?.responses?.filter(
      (r) => r.agent === undefined && r.role === "subagent"
    );

    assert.ok((dropped?.length ?? 0) > 0);
    assert.equal(
      dropped?.every(
        (r) => r.coverage === "partial" && r.dispatchRole === "unknown"
      ),
      true
    );
  } finally {
    f.cleanup();
  }
});

test("a round keeps the parent's host tokens when the rendering session is its absorbed subagent", () => {
  const f = sessionFixture({ memory: true });

  try {
    const review = "plan-a";
    saveRound(f.session, review, 1);
    // A capture without a host id belongs to the rendering host, here the subagent.
    workloadCapture(
      f.session,
      "run",
      { start: 1000, end: 1100 },
      "review-run-plan",
      [reviewRun(roundSubject(f.session, review, 1))],
      { host: "claude" }
    );
    hostCapture(f, "parent-id", 3000, 3100);

    const hostFs = claudeFamilyFs({
      "parent-id": {
        lines: [usageLine("p1", 1050, 10, 1)],
        agents: { "child-aaa": [usageLine("a1", 1060, 20, 2)] },
      },
    });

    const facts = familyFacts(f, hostFs, {
      CLAUDE_CODE_SESSION_ID: "child-aaa",
    });

    const row = defined(facts.roundWorkload?.[0]);

    assert.equal(facts.hostUsages?.length, 1);
    assert.equal(facts.unreadHostSessions, undefined);
    assert.equal(row.hostTokens, 11);
    assert.equal(row.hostPlatform, "claude");
    assert.deepEqual(row.hostModels?.["m#"]?.bands?.le100k, {
      input: 10,
      output: 1,
    });

    // The stored round survives the allowlist, bands included.
    assert.deepEqual(
      sanitizeFacts(structuredClone(facts)).roundWorkload?.[0]?.hostModels,
      row.hostModels
    );
  } finally {
    f.cleanup();
  }
});

/** Renders from `env-b` a session that holds one `host-a` capture and, when given, one round capture with `round`'s host fields. */
const renderFromEnvB = (
  round: ((session: string) => Parameters<typeof workloadCapture>[5]) | null,
  render: { env?: Record<string, string>; envOnly?: true } = {}
) => {
  const f = sessionFixture({ memory: true });

  try {
    hostCapture(f, "host-a", 1000, 1100);

    if (round) {
      saveRound(f.session, "plan-a", 1);
      workloadCapture(
        f.session,
        "run",
        { start: 2000, end: 2100 },
        "review-run-plan",
        [reviewRun(roundSubject(f.session, "plan-a", 1))],
        round(f.session)
      );
    }

    const hostFs = claudeFamilyFs({
      "host-a": { lines: [usageLine("a1", 1050, 10, 1)] },
      "env-b": { lines: [usageLine("b1", 2050, 20, 2)] },
    });

    const facts = familyFacts(
      f,
      hostFs,
      render.env ?? { CLAUDE_CODE_SESSION_ID: "env-b" },
      render.envOnly ? { envOnly: true } : {}
    );

    return {
      inputs: (facts.hostUsages ?? []).map((usage) => inputOf(usage, "host")),
      roundTokens: facts.roundWorkload?.[0]?.hostTokens,
      reads: hostFs.reads,
    };
  } finally {
    f.cleanup();
  }
};

test("a render from a conversation that owns no capture adds no host row and reads none of its usage", () => {
  const { inputs, reads } = renderFromEnvB(null);

  assert.deepEqual(inputs, [10]);
  assert.deepEqual(reads, ["host-a.jsonl"]);
});

test("the rendering session keeps its host row and round tokens when it owns a capture by id, host thread or fallback", () => {
  const owned = [
    () => ({ host: "claude", hostId: "env-b" }),
    (session: string) => ({
      host: "claude",
      hostThread: hostThreadOf("claude", "env-b", session),
    }),
    () => ({}),
  ];

  for (const round of owned) {
    const { inputs, roundTokens } = renderFromEnvB(round);

    assert.deepEqual(inputs, [20, 10]);
    assert.equal(roundTokens, 22);
  }
});

test("an env-only render reads the rendering session although it owns no capture", () => {
  const { inputs, reads } = renderFromEnvB(null, { envOnly: true });

  assert.deepEqual(inputs, [20]);
  assert.deepEqual(reads, ["env-b.jsonl"]);
});

test("a render outside any host adds no row for host-less captures beside host-named ones", () => {
  const { inputs, roundTokens } = renderFromEnvB(() => ({}), { env: {} });

  assert.deepEqual(inputs, [10]);
  assert.equal(roundTokens, undefined);
});

const readLogOf = (...times: number[]): HostReadLog => [
  {
    window: { platform: "claude", hostId: "host", startMs: 0, endMs: 9 },
    rows: times.map((atMs) => ({
      role: "host",
      model: "opus",
      effort: null,
      atMs,
      input: 1,
      output: 1,
    })),
  },
];

const countedOnce = (...logs: HostReadLog[]) =>
  reconcileChecks({
    usageCountedOnce: rowsInSeveralRuns(logs).reduce((n, c) => n + c, 0),
    driverCents: [0, 0],
    yieldIssues: [0, 0],
    yieldUnresolved: 0,
    roundsWithoutCritical: 0,
  }).filter((c) => !c.passed);

test("reconcile: a usage row found in two runs' sets fails usage-counted-once and a disjoint pair passes", () => {
  assert.deepEqual(countedOnce(readLogOf(1, 2), readLogOf(2, 3)), [
    { check: "usage-counted-once", passed: false, values: [2, 0] },
  ]);
  assert.deepEqual(countedOnce(readLogOf(1, 2), readLogOf(3)), []);
});
