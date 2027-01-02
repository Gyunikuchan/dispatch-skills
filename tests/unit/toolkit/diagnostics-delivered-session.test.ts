import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { parseJson } from "../../../skills/dispatch/scripts/lib/json.ts";
import { hostThreadOf } from "../../../skills/dispatch/scripts/toolkit/capture-store.ts";
import { parseDiagnostics } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-json.ts";
import { launchDigest } from "../../../skills/dispatch/scripts/toolkit/domain/dispatch-role.ts";
import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import { FILE_PLAN } from "../../helpers/artifacts.ts";
import {
  defined,
  listOf,
  narrow,
  numeric,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { expectCall } from "../../helpers/session-call.ts";
import { createSession } from "../../helpers/session-world.ts";
import { minimalConfig } from "../../helpers/skill-copy.ts";
import { writeStory } from "../../helpers/story.ts";
import { usageFs } from "../../helpers/usage-fs.ts";
import { diagnosedSession } from "./helpers/diagnosed-session.ts";
import { resumeSession } from "./helpers/resume-session.ts";
import { patchManifest, writeCapture, captureBody } from "./helpers/session.ts";

const deliveredSession = async () => {
  const s = await resumeSession(FILE_PLAN);

  await s.open();
  await s.launch("T1");
  await s.integrate("T1", await s.finish("T1"));

  const tree = await s.tree(s.integration);

  const rev = await s.git.run(["git", "rev-parse", "HEAD"], {
    cwd: s.integration,
  });

  const head = rev.stdout.trim();

  await s.evidence(tree);
  await s.add("integrate", {
    phase: "delivered",
    dest: { path: s.f.root, branch: "main" },
    from: head,
    source: head,
    noop: true,
  });

  return s;
};

test("report complete and diagnostics render read a delivered session", async () => {
  const s = await deliveredSession();
  const { f } = s;

  const skill = path.join(f.root, "private-skill");

  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(
    path.join(skill, "config.local.jsonc"),
    JSON.stringify(minimalConfig({ diagnostics: true }))
  );
  f.deps.skillRoot = skill;

  const call = async (...args: string[]) => {
    const { output } = await expectCall(f, 0, args);

    return output;
  };

  // The model has no `--name-status` listing, so the walkthrough diff names the one file the task changed.
  s.git.fail((args) => args.includes("--name-status"), {
    exit: 0,
    stdout: "M\0src/file.ts\0",
  });

  await writeStory(f);

  const complete = await call("report", "complete");

  const completeValue = narrow(
    complete.value,
    withFields({
      statuses: listOf(withFields({ criterion: text, state: text })),
    })
  );

  assert.deepEqual(
    completeValue.statuses.map(({ criterion, state }) => [criterion, state]),
    [
      ["SC1", "verified"],
      ["contract", "verified"],
    ]
  );

  await call("diagnostics", "render");

  const machineReadable = narrow(
    parseJson(
      fs.readFileSync(path.join(f.session, "diagnostics.json"), "utf-8")
    ),
    withFields({
      schemaVersion: numeric,
    })
  );

  assert.equal(machineReadable.schemaVersion, 7);
});

// SECTION: design and increment sessions share one host session

// NOTE: an increment render reads the render's environment without its session ID, so its host store is this home unless a store variable moves it.
const HOME = os.homedir();
const HOST = "shared-host";
const CLAUDE_DIR = path.join(HOME, ".claude", "projects", "p");

const usageOf = (input: number, output: number) => ({
  input_tokens: input,
  output_tokens: output,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
});

const assistant = (id: string, at: number, input: number, output: number) =>
  JSON.stringify({
    type: "assistant",
    timestamp: new Date(at).toISOString(),
    message: { id, model: "m", usage: usageOf(input, output) },
  });

/** A message of one main call (110 tokens) and one advisor call of another model (10 tokens). */
const advised = (id: string, at: number) =>
  JSON.stringify({
    type: "assistant",
    timestamp: new Date(at).toISOString(),
    message: {
      id,
      model: "m",
      usage: {
        ...usageOf(100, 10),
        iterations: [
          { type: "message", ...usageOf(100, 10) },
          { type: "advisor_message", model: "advisor-model", ...usageOf(7, 3) },
        ],
      },
    },
  });

const prompt = (content: string) =>
  JSON.stringify({
    type: "user",
    timestamp: new Date(0).toISOString(),
    message: { role: "user", content },
  });

const capture = (
  session: string,
  name: string,
  start: number,
  end: number,
  launches: { role: string; file: string }[],
  hostId: string | null = HOST
) => {
  writeCapture(
    session,
    `${name}.json`,
    captureBody("lint-run", {
      start,
      end,
      ...(hostId !== null && {
        host: "claude",
        hostId,
        hostThread: hostThreadOf("claude", hostId, session),
      }),
      launches,
    })
  );
};

const posix = (file: string) => file.split(path.sep).join("/");

/** A design session and one completed increment session per window, all captured on one Claude host session unless the increments name their own, or none (`null`). */
const designWithIncrements = async (
  windows: [number, number][],
  incrementHost: string | null = HOST
) => {
  const f = diagnosedSession();

  const design = f.session;

  const bind = {
    spec: "mission.spec.md",
    design: posix(
      path.relative(f.root, path.join(design, "mission.design.md"))
    ),
  };

  f.artifact("mission.spec.md", "# Mission\n");
  fs.writeFileSync(path.join(design, "mission.design.md"), "# Design\n");
  patchManifest(design, {
    host: "claude",
    createdAt: new Date(1000).toISOString(),
  });
  await appendRecords(
    design,
    { kind: "bind", key: "bind", by: "tool", data: bind },
    f.deps
  );

  capture(design, "design", 1000, 1100, []);

  const increments: { dir: string; name: string }[] = [];

  for (const [index, [start, end]] of windows.entries()) {
    const id = `I0${index + 1}`;

    const dir = createSession(f.root, `2026102${index}T0001Z-i0${index + 1}`, {
      sessionId: id,
      increment: id,
      host: "claude",
      createdAt: new Date(start).toISOString(),
    });

    await appendRecords(
      dir,
      { kind: "bind", key: "bind", by: "tool", data: bind },
      f.deps
    );
    capture(
      dir,
      "increment",
      start,
      end,
      [{ role: "writer", file: launchDigest(".state/briefs/writer-1.md") }],
      incrementHost
    );
    await appendRecords(
      design,
      {
        kind: "increment",
        key: `increment:${id}:completed:1`,
        by: "orchestrator",
        data: {
          phase: "completed",
          increment: id,
          sessionDir: posix(path.relative(f.root, dir)),
          commit: "c".repeat(40),
          plan: "mission.design.md",
        },
      },
      f.deps
    );
    increments.push({ dir, name: path.basename(dir) });
  }

  const render = async (
    dir: string,
    files: Record<string, string>,
    env: Record<string, string>
  ) => {
    Object.assign(f.deps, {
      clock: () => 9000,
      env: { HOME, USERPROFILE: HOME, ...env },
      hostUsageFs: usageFs(files),
    });

    await expectCall(f, 0, ["diagnostics", "render", "--session", dir]);

    const stored = parseDiagnostics(
      fs.readFileSync(path.join(dir, "diagnostics.json"), "utf-8")
    );

    assert.ok("report" in stored);

    return stored.report;
  };

  return { f, increments, render };
};

type Report = Awaited<
  ReturnType<Awaited<ReturnType<typeof designWithIncrements>>["render"]>
>;

const stageTokens = (report: Report) => {
  const tokens = report.stages?.find((row) => row.stage === "spec")?.tokens;
  assert.ok(tokens && "value" in tokens);

  return tokens.value;
};

// Host rows: 11, 22, 33, 44 and 55 tokens at 1500, 3000, 3500, 4000 and 5000. Subagent rows sit in 3000..4000.
const hostTranscript = (...extra: string[]) =>
  [
    assistant("d1", 1500, 10, 1),
    assistant("edge-start", 3000, 20, 2),
    assistant("inside", 3500, 30, 3),
    assistant("edge-end", 4000, 40, 4),
    ...extra,
    assistant("after", 5000, 50, 5),
  ].join("\n");

test("a design report counts a host session once with its increment report", async () => {
  const { f, increments, render } = await designWithIncrements([[3000, 4000]]);

  const [first] = increments;

  const files = {
    [path.join(CLAUDE_DIR, `${HOST}.jsonl`)]: hostTranscript(),
    [path.join(CLAUDE_DIR, HOST, "subagents", "agent-writer.jsonl")]: [
      prompt(`Read ${first?.name}/.state/briefs/writer-1.md`),
      assistant("w1", 3600, 80, 8),
      advised("w2", 3700),
    ].join("\n"),
  };

  const standalone = await render(defined(first).dir, files, {});

  const combined = await render(f.session, files, {
    CLAUDE_CODE_SESSION_ID: HOST,
  });

  // Both window edges belong to the increment; the design keeps the rows outside the window (11 and 55 tokens).
  assert.equal(stageTokens(standalone), 307);
  assert.equal(stageTokens(combined), 66 + stageTokens(standalone));

  for (const [report, run] of [
    [standalone, ""],
    [combined, "run 2 "],
  ] as const) {
    const responseOf = (agent: string) =>
      report.agents?.responseRows?.find(
        (row) =>
          row.stage === "spec" &&
          row.agent?.state === "value" &&
          row.agent.value === `${run}${agent}`
      );

    assert.partialDeepStrictEqual(responseOf("host-1"), {
      role: "host",
      dispatchRole: "host",
    });
    assert.partialDeepStrictEqual(responseOf("subagent-1"), {
      role: "subagent",
      dispatchRole: "writer",
      model: { state: "value", value: "m" },
      cost: { state: "unavailable" },
      basis: "claude-assistant-message",
      observed: { state: "exact", value: 2 },
    });

    // The advisor call keeps its parent's agent, role and tier, and adds no turn.
    const advisedDriver = report.costDrivers?.find(
      (row) => row.agent === `${run}subagent-1`
    );

    assert.partialDeepStrictEqual(advisedDriver, {
      dispatchRoles: ["writer"],
      tiers: ["coding"],
      platform: "claude",
    });
    assert.partialDeepStrictEqual(
      advisedDriver?.models?.filter((used) => used.advisor === true),
      [{ model: "advisor-model" }]
    );
  }
});

test("increments with overlapping windows count a shared row once", async () => {
  const { f, render } = await designWithIncrements([
    [3000, 4000],
    [3500, 4500],
  ]);

  // The row at 4400 belongs to the second window only; the rows at 3500 and 4000 sit in both.
  const files = {
    [path.join(CLAUDE_DIR, `${HOST}.jsonl`)]: hostTranscript(
      assistant("late", 4400, 90, 9)
    ),
  };

  const combined = await render(f.session, files, {
    CLAUDE_CODE_SESSION_ID: HOST,
  });

  // All six host rows count once: 11 + 22 + 33 + 44 + 99 + 55.
  assert.equal(stageTokens(combined), 264);
  assert.equal(combined.summary?.runs, 3);
});

test("one conversation that runs a design and two increments is counted once, each part under its own session", async () => {
  const { f, render } = await designWithIncrements([
    [2000, 3000],
    [4000, 5000],
  ]);

  // Turns before, in and between the increments, and after: 11, 22, 33, 44 and 55 tokens.
  const files = {
    [path.join(CLAUDE_DIR, `${HOST}.jsonl`)]: [
      assistant("before", 1500, 10, 1),
      assistant("first", 2500, 20, 2),
      assistant("between", 3500, 30, 3),
      assistant("second", 4500, 40, 4),
      assistant("after", 5500, 50, 5),
    ].join("\n"),
  };

  const report = await render(f.session, files, {
    CLAUDE_CODE_SESSION_ID: HOST,
  });

  assert.equal(stageTokens(report), 165);
  assert.deepEqual(
    report.agents?.responseRows?.map((row) => [
      row.agent?.state === "value" && row.agent.value,
      row.tokens,
    ]),
    [
      ["run 1 host-1", { state: "exact", value: 99 }],
      ["run 2 host-1", { state: "exact", value: 22 }],
      ["run 3 host-1", { state: "exact", value: 44 }],
    ]
  );
});

/** The reconcile warnings of a design report whose increment ran on its own host session with one subagent. */
const reconcileWarnings = async (incrementAgent: string) => {
  const { f, render } = await designWithIncrements(
    [[3000, 4000]],
    "increment-host"
  );

  const files = Object.fromEntries(
    [
      [HOST, "design-agent"],
      ["increment-host", incrementAgent],
    ].flatMap(([host = "", agent]) => [
      [path.join(CLAUDE_DIR, `${host}.jsonl`), assistant(host, 3400, 10, 1)],
      [
        path.join(CLAUDE_DIR, host, "subagents", `agent-${agent}.jsonl`),
        assistant("shared", 3500, 30, 3),
      ],
    ])
  );

  const report = await render(f.session, files, {
    CLAUDE_CODE_SESSION_ID: HOST,
  });

  // Both runs hold their host row and their subagent row.
  assert.equal(stageTokens(report), 88);

  return report.warnings?.filter((line) => line.includes("reconcile "));
};

test("a usage row that two host sessions hold warns that the runs counted it twice, and rows of two subagents do not", async () => {
  // One shared row, counted by each of the two runs.
  assert.deepEqual(await reconcileWarnings("design-agent"), [
    "- Coverage warning: reconcile usage-counted-once: 2 != 0",
  ]);
  assert.deepEqual(await reconcileWarnings("increment-agent"), []);
});

const responseAgents = (report: Report) =>
  report.agents?.responseRows?.flatMap((row) =>
    row.agent?.state === "value" ? [String(row.agent.value)] : []
  ) ?? [];

test("a design report reads an increment's host usage from a moved host store", async () => {
  const { f, render } = await designWithIncrements(
    [[3000, 4000]],
    "increment-host"
  );

  const store = path.join(f.root, "moved-store");
  const projects = path.join(store, "projects", "p");

  const report = await render(
    f.session,
    {
      [path.join(projects, `${HOST}.jsonl`)]: assistant("d1", 1500, 10, 1),
      [path.join(projects, "increment-host.jsonl")]: assistant(
        "i1",
        3500,
        20,
        2
      ),
    },
    { CLAUDE_CODE_SESSION_ID: HOST, CLAUDE_CONFIG_DIR: store }
  );

  assert.equal(stageTokens(report), 33);
  assert.ok(responseAgents(report).includes("run 2 host-1"));
});

test("an increment whose captures name no host takes no usage of the rendering session", async () => {
  const { f, render } = await designWithIncrements([[3000, 4000]], null);

  const report = await render(
    f.session,
    { [path.join(CLAUDE_DIR, `${HOST}.jsonl`)]: hostTranscript() },
    { CLAUDE_CODE_SESSION_ID: HOST }
  );

  assert.equal(stageTokens(report), 165);
  assert.deepEqual(
    responseAgents(report).filter((agent) => agent.startsWith("run 2 ")),
    []
  );
});
