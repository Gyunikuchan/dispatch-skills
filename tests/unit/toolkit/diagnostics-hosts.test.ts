import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { hostThreadOf } from "../../../skills/dispatch/scripts/toolkit/capture-store.ts";
import { measureRun } from "../../../skills/dispatch/scripts/toolkit/diagnostics.ts";
import { launchDigest } from "../../../skills/dispatch/scripts/toolkit/domain/dispatch-role.ts";
import type { Fold } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { defined } from "../../helpers/guards.ts";
import { readRaw } from "../../helpers/host-usage.ts";
import { saveRound } from "../../helpers/review-round.ts";
import { facts as runFacts } from "../../helpers/run-facts.ts";
import { sessionFacts } from "../../helpers/session-facts.ts";
import { sessionFixture } from "../../helpers/session-world.ts";
import { opencodeDb } from "../../helpers/usage-db.ts";
import { lines, missingDb, query, usageFs } from "../../helpers/usage-fs.ts";
import {
  roundSubject,
  workloadCapture,
  reviewRun,
  usageLine,
  isoTime,
} from "./helpers/diagnosed-session.ts";
import { ledgerRow } from "./helpers/ledger-row.ts";
import { writeCapture, captureBody } from "./helpers/session.ts";

interface TranscriptFamily {
  [sessionId: string]: { lines: string[]; agents?: Record<string, string[]> };
}

const buffer = (lines: string[]) => Buffer.from(lines.join("\n"));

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
  records: Fold["records"] = [],
  sessionId?: string,
  siblings: Parameters<typeof measureRun>[4] = []
) => {
  const fold = { records, lastSeq: records.length };

  const context: NonNullable<Parameters<typeof sessionFacts>[3]> = {
    manifest: {
      ...readManifest(f.session),
      createdAt: new Date(100).toISOString(),
      ...(sessionId !== undefined && { sessionId }),
    },
    host: "claude",
    deps: {
      ...f.deps,
      clock: () => 9000,
      env,
      hostUsageFs: hostFs,
      skillRoot: path.resolve("skills/dispatch"),
    },
  };

  if (siblings.length === 0) {
    return sessionFacts(f.session, fold, "complete", context);
  }

  const measured = measureRun(
    f.session,
    fold,
    "complete",
    { ...context, config: { state: "absent", message: "no config" } },
    siblings
  );

  assert.ok("runs" in measured);

  return defined(measured.runs[0]);
};

const inputOf = (
  usage: { rows: { role: string; input: number }[] },
  role: string
) => usage.rows.filter((r) => r.role === role).reduce((n, r) => n + r.input, 0);

test("a subagent that ran toolkit calls counts once under its parent whatever the capture order", () => {
  const f = sessionFixture({ memory: true });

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

  const labels = usages.flatMap((u) =>
    (u.responses ?? []).flatMap((r) => (r.agent === undefined ? [] : [r.agent]))
  );

  assert.equal(new Set(labels).size, labels.length);
  assert.equal(labels.filter((l) => l.startsWith("subagent-")).length, 3);

  const serialized = JSON.stringify(facts);

  for (const id of ["parent-id", "other-id", "child-aaa", "child-bbb"]) {
    assert.equal(serialized.includes(id), false);
  }

  assert.equal(serialized.includes("childSessionIds"), false);
});

test("a grandchild first linked through an absorbed child folds into the root parent and extends its window", () => {
  const f = sessionFixture({ memory: true });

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
});

test("a subagent stays its own host session when its parent's read is unavailable", () => {
  const f = sessionFixture({ memory: true });

  const hostFs = claudeFamilyFs({
    "child-aaa": { lines: [usageLine("c1", 5050, 7, 1)] },
  });

  hostCapture(f, "parent-id", 1000, 1100);
  hostCapture(f, "child-aaa", 5000, 5100);

  const facts = familyFacts(f, hostFs);

  assert.equal(facts.hostUsages?.length, 2);
  assert.equal(facts.unreadHostSessions, 1);
  assert.equal(inputOf(defined(facts.hostUsages?.[1]), "host"), 7);
});

test("a subagent stays its own host session when its parent's extended read fails", () => {
  const f = sessionFixture({ memory: true });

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
});

test("a host transcript that cannot be read counts as an unread session and names the error", () => {
  const f = sessionFixture({ memory: true });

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
});

const agents = (prefix: string, startMs: number) =>
  Object.fromEntries(
    Array.from({ length: 20 }, (_, n) => [
      `${prefix}-${n}`,
      [usageLine(`${prefix}${n}`, startMs + n, 1, 1)],
    ])
  );

test("response labels stop at the shared cap across kept host sessions", () => {
  const f = sessionFixture({ memory: true });

  const hostFs = claudeFamilyFs({
    "first-id": {
      lines: [usageLine("f1", 1050, 1, 1)],
      agents: agents("fa", 1050),
    },
    "second-id": {
      lines: [usageLine("s1", 2050, 1, 1)],
      agents: agents("sb", 2050),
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
});

test("a round keeps the parent's host tokens when the rendering session is its absorbed subagent", () => {
  const f = sessionFixture({ memory: true });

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
});

const renderFromEnvB = (
  round: ((session: string) => Parameters<typeof workloadCapture>[5]) | null,
  hostId = "env-b"
) => {
  const f = sessionFixture({ memory: true });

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
    hostId === "" ? {} : { CLAUDE_CODE_SESSION_ID: hostId }
  );

  return {
    inputs: (facts.hostUsages ?? []).map((usage) => inputOf(usage, "host")),
    roundTokens: facts.roundWorkload?.[0]?.hostTokens,
    reads: hostFs.reads,
  };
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

const lookedFacts = (looks: { call: string; hostId: string }[]) => {
  const f = sessionFixture({ memory: true });
  hostCapture(f, "host-a", 1000, 1100);

  for (const [index, { call, hostId }] of looks.entries()) {
    const start = 3000 + index;

    writeCapture(
      f.session,
      `look-${start}.json`,
      captureBody(call, { start, end: start + 1, host: "claude", hostId })
    );
  }

  const hostFs = claudeFamilyFs({
    "host-a": {
      lines: [usageLine("a1", 1050, 10, 1), usageLine("a2", 2900, 40, 1)],
    },
    "env-b": { lines: [usageLine("b1", 2050, 20, 2)] },
  });

  const facts = familyFacts(f, hostFs);

  return {
    inputs: (facts.hostUsages ?? []).map((usage) => inputOf(usage, "host")),
    end: facts.captureSpan?.end,
    reads: [...new Set(hostFs.reads)],
  };
};

test("a conversation that only looked at the session adds no cost, no time and no read", () => {
  assert.deepEqual(
    lookedFacts([
      { call: "status-show", hostId: "env-b" },
      { call: "ledger-query", hostId: "env-b" },
    ]),
    { inputs: [10], end: 1100, reads: ["host-a.jsonl"] }
  );

  // The same call by a conversation that also worked on the session counts.
  assert.deepEqual(lookedFacts([{ call: "status-show", hostId: "host-a" }]), {
    inputs: [50],
    end: 3001,
    reads: ["host-a.jsonl"],
  });
});

test("a render outside any host adds no row for host-less captures beside host-named ones", () => {
  const { inputs, roundTokens } = renderFromEnvB(() => ({}), "");

  assert.deepEqual(inputs, [10]);
  assert.equal(roundTokens, undefined);
});

const agentPrompt = (file: string) =>
  JSON.stringify({ type: "user", message: { content: `Read ${file}` } });

const renderedRun = (renders: boolean) => {
  const f = sessionFixture({ memory: true });

  const hostFs = claudeFamilyFs({
    "parent-id": {
      lines: [
        usageLine("p1", 1050, 1, 1),
        usageLine("p2", 1500, 2, 1),
        usageLine("p3", 1900, 4, 1),
      ],
      agents: {
        cold: [
          agentPrompt(`${path.basename(f.session)}/cold.md`),
          usageLine("c1", 1600, 8, 1),
        ],
        worker: [usageLine("w1", 1800, 16, 1)],
      },
    },
    "other-id": {
      lines: [usageLine("o1", 2050, 32, 1), usageLine("o2", 2500, 64, 1)],
    },
    "render-only": { lines: [usageLine("r1", 1000, 128, 1)] },
  });

  hostCapture(f, "parent-id", 1000, 2000);
  hostCapture(f, "other-id", 2000, 3000);

  const render = (
    start: number,
    fields: { hostId?: string; end?: number; storyAt?: number } & {
      unmarked?: true;
      launches?: unknown;
    }
  ) => {
    const { hostId, end, storyAt, unmarked, launches } = fields;

    writeCapture(
      f.session,
      `render-${start}.json`,
      captureBody("report-render", {
        start,
        end,
        ...(hostId !== undefined && { host: "claude", hostId }),
        ...(!unmarked && {
          walkthrough: { ...(storyAt !== undefined && { storyAt }) },
        }),
        ...(launches !== undefined && { launches }),
      })
    );
  };

  if (renders) {
    // Ran in the turn of p2; the story was last written in the turn of p1.
    render(1600, {
      hostId: "parent-id",
      end: 1650,
      storyAt: 1100,
      launches: [{ role: "utility", file: launchDigest("cold.md") }],
    });
    render(1850, { hostId: "worker", end: 1860 });
    // No host id: only the rendering host's session.
    render(2100, { end: 2110 });
    // Without a result, after the session's window, or without the mark: nothing.
    render(1950, { hostId: "parent-id" });
    render(2400, { hostId: "parent-id", end: 2410 });
    render(1960, { hostId: "parent-id", end: 1970, unmarked: true });
    render(1010, { hostId: "render-only", end: 1020 });
  }

  return familyFacts(f, hostFs, { CLAUDE_CODE_SESSION_ID: "other-id" });
};

test("render captures move the turns they mark to walkthrough and change nothing else", () => {
  const rowsOf = (facts: ReturnType<typeof renderedRun>) =>
    (facts.hostUsages ?? []).map((usage) =>
      usage.rows
        .map(
          ({ role, dispatchRole, stage, input }) =>
            `${role}/${dispatchRole ?? "-"}/${stage === "walkthrough" ? stage : "clock"} ${input}`
        )
        .toSorted()
    );

  const marked = renderedRun(true);
  const plain = renderedRun(false);

  assert.deepEqual(rowsOf(marked), [
    ["host/-/clock 64", "host/-/walkthrough 32"],
    [
      "host/-/clock 4",
      "host/-/walkthrough 3",
      "subagent/unknown/walkthrough 16",
      "subagent/utility/walkthrough 8",
    ],
  ]);

  for (const key of [
    "captureSpan",
    "collection",
    "phases",
    "invocations",
    "provenance",
  ] as const) {
    assert.deepEqual(marked[key], plain[key], key);
  }
});

const conversation = (name: string) => ({
  lines: [
    JSON.stringify({
      type: "user",
      timestamp: isoTime(1000),
      message: { role: "user", content: "change it" },
    }),
    usageLine(name, 1500, 1, 1),
  ],
});

const delivered = (seq: number, at: number) =>
  ledgerRow({
    seq,
    key: `delivered-${seq}`,
    by: "tool",
    kind: "integrate",
    at: isoTime(at),
    data: { phase: "delivered", noop: true, from: "a".repeat(40) },
  });

test("each host session dates a follow-up from its first message after the delivery", () => {
  const f = sessionFixture({ memory: true });

  hostCapture(f, "reopening", 200, 1800);
  hostCapture(f, "other", 400, 1800);
  writeCapture(
    f.session,
    "reopen.json",
    captureBody("worktree-reopen", {
      start: 1900,
      end: 2100,
      host: "claude",
      hostId: "reopening",
    })
  );

  const facts = familyFacts(
    f,
    claudeFamilyFs({
      reopening: conversation("r1"),
      other: conversation("o1"),
    }),
    {},
    [
      delivered(1, 500),
      ledgerRow({
        seq: 2,
        key: "reopened",
        by: "tool",
        kind: "integrate",
        at: isoTime(2000),
        data: { phase: "reopened" },
      }),
    ]
  );

  assert.deepEqual(
    (facts.hostUsages ?? []).map(({ rows }) => rows.map(({ stage }) => stage)),
    [["implementation"], ["implementation"]]
  );
  assert.deepEqual(facts.followUps, [{ startMs: 1000, state: "open" }]);
});

const joinedFacts = (dated: boolean) => {
  const f = sessionFixture({ memory: true });
  const message = (at: number) => (dated ? [userLine(at)] : []);

  hostCapture(f, "first", 200, 500);
  writeCapture(
    f.session,
    "look.json",
    captureBody("status-show", {
      start: 1600,
      end: 1610,
      host: "claude",
      hostId: "joined",
    })
  );
  writeCapture(
    f.session,
    "reopen.json",
    captureBody("worktree-reopen", {
      start: 3000,
      end: 3100,
      host: "claude",
      hostId: "joined",
    })
  );
  hostCapture(f, "joined", 3900, 4000);

  const facts = familyFacts(
    f,
    claudeFamilyFs({
      first: { lines: [usageLine("f1", 300, 1, 1)] },
      joined: {
        lines: [
          ...message(1000),
          usageLine("unrelated", 1500, 100, 1),
          ...message(2000),
          usageLine("asked", 2500, 20, 1),
          usageLine("worked", 3500, 3, 1),
        ],
      },
    }),
    {},
    [
      delivered(1, 500),
      ledgerRow({
        seq: 2,
        key: "reopened",
        by: "tool",
        kind: "integrate",
        at: isoTime(3050),
        data: { phase: "reopened" },
      }),
    ]
  );

  return {
    inputs: (facts.hostUsages ?? []).map((usage) => inputOf(usage, "host")),
    followUps: facts.followUps,
    idleMs: facts.idleMs,
  };
};

test("a conversation that joined the run counts from the message that led to its first work on it", () => {
  assert.deepEqual(joinedFacts(true), {
    inputs: [1, 23],
    followUps: [{ startMs: 2000, state: "open" }],
    idleMs: 1500,
  });
});

test("a joined conversation without dated messages counts from its first work on the run", () => {
  assert.deepEqual(joinedFacts(false), {
    inputs: [1, 3],
    followUps: [{ startMs: 3050, state: "open" }],
    idleMs: undefined,
  });
});

test("a review between a follow-up's request and its reopening overlaps the implementation that the clock reads there", () => {
  const f = sessionFixture({ memory: true });

  hostCapture(f, "main", 200, 500);
  writeCapture(
    f.session,
    "review.json",
    captureBody("review-run-code", {
      start: 1500,
      end: 2500,
      host: "claude",
      hostId: "main",
    })
  );
  hostCapture(f, "main", 3900, 4000);

  const facts = familyFacts(
    f,
    claudeFamilyFs({
      main: {
        lines: [
          usageLine("m1", 300, 1, 1),
          userLine(1000),
          usageLine("m2", 3500, 1, 1),
        ],
      },
    }),
    {},
    [
      delivered(1, 500),
      ledgerRow({
        seq: 2,
        key: "reopened",
        by: "tool",
        kind: "integrate",
        at: isoTime(3050),
        data: { phase: "reopened" },
      }),
    ]
  );

  assert.deepEqual(facts.stageOverlaps, {
    "code review": { implementation: 1000 },
  });
});

const written = (id: string, at: number, cacheWrite: number, read: number) =>
  JSON.stringify({
    type: "assistant",
    timestamp: new Date(at).toISOString(),
    message: {
      id,
      model: "m",
      usage: {
        input_tokens: 0,
        cache_creation_input_tokens: cacheWrite,
        cache_read_input_tokens: read,
        output_tokens: 0,
      },
    },
  });

const contextSharesOf = (excluded: boolean) => {
  const { contextSources } = readRaw(
    "claude",
    {
      ...query,
      sessionId: "parent-id",
      excludeWindows: excluded
        ? [
            {
              platform: "claude",
              hostId: "parent-id",
              startMs: 0,
              endMs: 1500,
            },
          ]
        : [],
    },
    claudeFamilyFs({
      "parent-id": {
        lines: [written("p1", 1050, 100, 0), written("p2", 2050, 300, 100)],
      },
    })
  );

  const { turns, rows } = defined(contextSources);

  return [
    turns,
    rows.reduce((n, row) => n + row.tokens, 0),
    rows.reduce((n, row) => n + row.rereadTokens, 0),
  ];
};

test("context that another run's window counts adds to no source of this run", () => {
  assert.deepEqual(
    [contextSharesOf(false), contextSharesOf(true)],
    [
      [2, 400, 100],
      [1, 300, 0],
    ]
  );
});

const userLine = (at: number, content: unknown = "go on") =>
  JSON.stringify({
    type: "user",
    timestamp: isoTime(at),
    message: { role: "user", content },
  });

const questionLine = (id: string, at: number) =>
  JSON.stringify({
    type: "assistant",
    timestamp: isoTime(at),
    message: {
      id,
      model: "m",
      content: [{ type: "tool_use", id: "q1", name: "AskUserQuestion" }],
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  });

const waitingRun = (
  fault?: "unread session" | "unparsed subagent line" | "unmeasured compaction"
) => {
  const f = sessionFixture({ memory: true });
  hostCapture(f, "a", 200, 1000);
  hostCapture(f, "a", 20_000, 21_000);

  if (fault === "unread session") {
    hostCapture(f, "gone", 1000, 1100);
  }

  return familyFacts(
    f,
    claudeFamilyFs({
      a: {
        lines: [
          userLine(150),
          questionLine("h1", 1500),
          userLine(3000, [{ type: "tool_result", tool_use_id: "q1" }]),
          usageLine("h2", 3500, 1, 1),
          ...(fault === "unmeasured compaction"
            ? [
                JSON.stringify({
                  type: "system",
                  subtype: "compact_boundary",
                  timestamp: isoTime(3600),
                }),
              ]
            : []),
          userLine(9000),
          userLine(14_000),
          userLine(15_000),
        ],
        // The subagent runs one long command between its two calls.
        agents: {
          worker: [
            usageLine("w1", 4000, 1, 1),
            ...(fault === "unparsed subagent line" ? ["{"] : []),
            usageLine("w2", 10_000, 1, 1),
          ],
        },
      },
    })
  );
};

test("an answer and a message end a wait, and time with a running subagent is none", () => {
  const facts = waitingRun();

  // 1500 to the answer at 3000, and from the subagent's last call to the message at 14 000.
  assert.deepEqual(facts.userWaits, { spec: 1500 + 4000 });
  assert.equal(facts.usageUntil, 21_000);
  // The subagent runs 6000 ms and the two calls 1800 ms of the 20 800 ms span.
  assert.deepEqual(facts.workingTime, {
    agentsMs: 6000,
    toolkitMs: 1800,
    mainMs: 7500,
  });
});

const totalOf = (times: Partial<Record<string, number>> = {}) =>
  Object.values(times).reduce((sum: number, ms = 0) => sum + ms, 0);

test("time while the work is delivered is in no wait or stage time, and a follow-up's waits are counted", () => {
  const f = sessionFixture({ memory: true });
  hostCapture(f, "a", 200, 1000);
  hostCapture(f, "a", 4000, 5000);
  hostCapture(f, "a", 72_000, 73_000);
  hostCapture(f, "a", 89_000, 90_000);

  const facts = familyFacts(
    f,
    claudeFamilyFs({
      a: {
        lines: [
          userLine(150),
          usageLine("h1", 200, 1, 1),
          // A short message with no work, then the pause.
          userLine(6000),
          userLine(50_000),
          usageLine("h2", 51_000, 1, 1),
          userLine(70_000),
          usageLine("h3", 71_000, 1, 1),
          userLine(80_000),
          usageLine("h4", 81_000, 1, 1),
        ],
      },
    }),
    {},
    [
      delivered(1, 5000),
      ledgerRow({
        seq: 2,
        key: "reopened",
        by: "tool",
        kind: "integrate",
        at: isoTime(72_000),
        data: { phase: "reopened" },
      }),
      delivered(3, 90_000),
    ]
  );

  const { start, end } = defined(facts.captureSpan);

  // 1000 to 6000 ms of delivered waits are idle, and so are 6000 to 50 000 and 51 000 to 70 000; the wait after the reopening stays.
  assert.equal(facts.idleMs, 1000 + 44_000 + 19_000);
  assert.equal(totalOf(facts.userWaits), 7000);
  assert.equal(totalOf(facts.stageTimes), end - start - 64_000);
  assert.deepEqual(facts.followUps, [
    { startMs: 6000, state: "landed", landedMs: 90_000, waitedMs: 70_000 },
  ]);
});

test("an unmeasured compaction leaves the waits and the working-time split measured", () => {
  const facts = waitingRun("unmeasured compaction");
  const { userWaits, workingTime } = waitingRun();

  assert.deepEqual(facts.hostUsages?.[0]?.notes, {
    host: { "unmeasured compactions": 1 },
  });
  assert.ok(workingTime);
  assert.deepEqual(
    [facts.userWaits, facts.workingTime],
    [userWaits, workingTime]
  );
});

test("an unread host session leaves the waiting time unmeasured", () => {
  const facts = waitingRun("unread session");

  assert.equal(facts.unreadHostSessions, 1);
  assert.ok(facts.stageTimes);
  assert.equal(facts.userWaits, undefined);
  assert.equal(facts.workingTime, undefined);
});

test("a subagent transcript read in part leaves the working-time split unmeasured", () => {
  assert.equal(waitingRun("unparsed subagent line").workingTime, undefined);
});

// Session init is at 100: the first user message there is earlier work, the second is the request.
const requestedRun = ({
  sessionId = "init",
  asked = true,
  answered = true,
  records,
  siblings,
}: {
  sessionId?: string;
  asked?: boolean;
  /** Whether the init session has calls before init. */
  answered?: boolean;
  records?: Fold["records"];
  siblings?: Parameters<typeof measureRun>[4];
} = {}) => {
  const f = sessionFixture({ memory: true });
  hostCapture(f, "init", 200, 1000);
  hostCapture(f, "other", 300, 1000);

  return familyFacts(
    f,
    claudeFamilyFs({
      init: {
        lines: [
          ...(asked ? [userLine(10)] : []),
          ...(answered ? [usageLine("i1", 20, 1, 1)] : []),
          ...(asked ? [userLine(50)] : []),
          ...(answered ? [usageLine("i2", 60, 2, 1)] : []),
          usageLine("i3", 500, 4, 1),
        ],
      },
      other: {
        lines: [
          userLine(40),
          usageLine("o1", 70, 8, 1),
          usageLine("o2", 600, 16, 1),
        ],
      },
    }),
    {},
    records,
    sessionId,
    siblings
  );
};

const startsOf = (facts: ReturnType<typeof requestedRun>) => ({
  inputs: (facts.hostUsages ?? []).map((usage) => inputOf(usage, "host")),
  start: facts.captureSpan?.start,
});

test("the run starts at the user's last message before init, in the session that ran init alone", () => {
  const facts = requestedRun();
  const [init] = facts.hostUsages ?? [];

  assert.deepEqual(startsOf(facts), { inputs: [6, 16], start: 50 });
  assert.equal(init?.userTurns, 1);
  assert.deepEqual(
    init?.rows.map(({ stage }) => stage),
    ["spec"]
  );
  // From the request at 50 to the last call's end at 1000.
  assert.deepEqual(facts.stageTimes, { spec: 950 });
});

test("the run starts at the request also when its first call is recorded after init", () => {
  const facts = requestedRun({ answered: false });

  assert.deepEqual(startsOf(facts), { inputs: [4, 16], start: 50 });
  assert.equal(facts.hostUsages?.[0]?.userTurns, 1);
});

test("a run without its init session or a message before init starts at init", () => {
  const atInit = { inputs: [4, 16], start: 200 };

  assert.deepEqual(startsOf(requestedRun({ sessionId: "absent" })), atInit);
  assert.deepEqual(startsOf(requestedRun({ asked: false })), atInit);
});

test("turns from the request that another run's window holds are not counted again", () => {
  const sibling = {
    facts: requestedRun(),
    hostLog: [
      {
        window: {
          platform: "claude" as const,
          hostId: "init",
          startMs: 0,
          endMs: 100,
        },
        rows: [],
      },
    ],
  };

  assert.deepEqual(
    startsOf(requestedRun({ siblings: [sibling] })).inputs,
    [4, 16]
  );
});

const partialWithRecordAt = (at: number) =>
  requestedRun({
    records: [
      ledgerRow({
        seq: 1,
        key: "confirmed",
        by: "tool",
        kind: "confirm",
        at: isoTime(at),
        data: {},
      }),
    ],
  }).collection.partial;

test("a request before init leaves the unrecorded-call check at the creation time", () => {
  assert.deepEqual([partialWithRecordAt(80), partialWithRecordAt(150)], [0, 1]);
});

const opencodeAnswer = (createdMs: number, input: number) => ({
  depth: 0,
  createdMs,
  model: "p/m",
  effort: null,
  input,
  output: 1,
  reasoning: 0,
  cacheRead: 0,
  cacheWrite: 0,
});

test("a store that filters by the window in its query still gives the request", () => {
  const f = sessionFixture({ memory: true });
  writeCapture(
    f.session,
    "init.json",
    captureBody("lint-run", {
      start: 200,
      end: 1000,
      host: "opencode",
      hostId: "ses_init",
    })
  );

  const facts = sessionFacts(
    f.session,
    { records: [], lastSeq: 0 },
    "complete",
    {
      manifest: {
        ...readManifest(f.session),
        sessionId: "ses_init",
        createdAt: new Date(100).toISOString(),
      },
      host: "opencode",
      deps: {
        ...f.deps,
        clock: () => 9000,
        env: {},
        hostUsageFs: {
          ...claudeFamilyFs({}),
          readDb: opencodeDb("ses_init", () => ({
            messages: [opencodeAnswer(20, 1), opencodeAnswer(60, 2)],
            userMessageTimes: [10, 50],
          })),
        },
      },
    }
  );

  assert.equal(facts.captureSpan?.start, 50);
  assert.deepEqual(
    (facts.hostUsages ?? []).map((usage) => inputOf(usage, "host")),
    [2]
  );
});

const copilotMessage = (at: number, agentId?: string) => ({
  type: "user.message",
  timestamp: isoTime(at),
  agentId,
  data: { content: "prompt" },
});

const copilotReceipt = (
  at: number,
  sourceSessionId: string,
  agentId?: string
) => ({
  type: "session.usage_record",
  timestamp: isoTime(at),
  agentId,
  data: {
    usage: {
      model: "m",
      inputTokens: 10,
      outputTokens: 2,
      accounting: { sourceSessionId, sequence: at, usageId: `usage-${at}` },
    },
  },
});

const copilotWaitingRun = (unread: boolean, extend = false) => {
  const f = sessionFixture({ memory: true });

  for (const [hostId, start, end] of [
    ["parent", 1000, 1100],
    ["child", 1200, 1300],
    ...(extend
      ? [["expired", 1200, 1400] as const, ["unrelated", 7000, 8000] as const]
      : [["parent", 7000, 8000] as const]),
    ...(unread ? [["gone", 1400, 1500] as const] : []),
  ] as const) {
    writeCapture(
      f.session,
      `${hostId}-${start}.json`,
      captureBody("lint-run", { start, end, host: "copilot", hostId })
    );
  }

  const measured = measureRun(
    f.session,
    { records: [], lastSeq: 0 },
    "complete",
    {
      manifest: {
        ...readManifest(f.session),
        sessionId: "parent",
        createdAt: isoTime(1000),
      },
      host: "copilot",
      config: { state: "absent", message: "no config" },
      deps: {
        ...f.deps,
        clock: () => 9000,
        env: { HOME: "/home" },
        skillRoot: path.resolve("skills/dispatch"),
        hostUsageFs: usageFs({
          "/home/.copilot/session-state/parent/events.jsonl": lines(
            copilotMessage(200),
            copilotReceipt(500, "parent"),
            copilotMessage(1000, "actor"),
            copilotReceipt(1250, "child", "actor"),
            ...(extend ? [copilotReceipt(1275, "sibling", "other-actor")] : []),
            copilotMessage(1500, "launch-only"),
            copilotMessage(4000),
            ...(extend ? [copilotReceipt(7400, "expired", "late-actor")] : []),
            copilotReceipt(7500, "parent")
          ),
        }),
      },
    },
    extend
      ? [
          {
            facts: runFacts(),
            hostLog: [
              {
                window: {
                  platform: "copilot",
                  hostId: "sibling",
                  startMs: 1200,
                  endMs: 1300,
                },
                rows: [],
              },
            ],
          },
        ]
      : []
  );

  assert.ok(!("failure" in measured));

  return defined(measured.runs[0]);
};

test("Copilot extends an older parent capture to absorb an unread child without charging sibling receipts", () => {
  const facts = copilotWaitingRun(false, true);
  const host = defined(facts.hostUsages?.[0]);

  assert.equal(facts.hostUsages?.length, 3);
  assert.equal(facts.unreadHostSessions, 2);
  assert.equal(inputOf(host, "host"), 10);
  assert.equal(inputOf(host, "subagent"), 10);
});

test("Copilot absorbs the accounting child and recovers the request and measured wait", () => {
  const facts = copilotWaitingRun(false);
  const host = defined(facts.hostUsages?.[0]);

  assert.equal(facts.hostUsages?.length, 1);
  assert.equal(facts.unreadHostSessions ?? 0, 0);
  assert.equal(facts.captureSpan?.start, 200);
  assert.equal(host.userTurns, 2);
  assert.equal(inputOf(host, "host"), 20);
  assert.equal(inputOf(host, "subagent"), 10);
  // The child capture ends at 1300; the next main message arrives at 4000.
  assert.deepEqual(facts.userWaits, { spec: 2700 });
});

test("Copilot wait remains unmeasured when a captured session is unread", () => {
  const facts = copilotWaitingRun(true);

  assert.equal(facts.unreadHostSessions, 1);
  assert.equal(facts.userWaits, undefined);
});
