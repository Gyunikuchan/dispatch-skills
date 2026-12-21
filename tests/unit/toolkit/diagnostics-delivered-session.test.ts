import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { measureRuns, parsePairs } from "../../../scripts/measure-runs.ts";
import { parseJson } from "../../../skills/dispatch/scripts/lib/json.ts";
import { createSessionDb } from "../../../skills/dispatch/scripts/lib/session-db.ts";
import { canonicalRepositoryRoot } from "../../../skills/dispatch/scripts/lib/session.ts";
import { launchDigest } from "../../../skills/dispatch/scripts/lib/usage/dispatch-role.ts";
import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import { hostThreadOf } from "../../../skills/dispatch/scripts/toolkit/diagnostics-capture.ts";
import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import {
  defined,
  listOf,
  narrow,
  numeric,
  readJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { usageFs } from "../../helpers/usage-fs.ts";
import { resumeSession } from "./helpers/resume-session.ts";
import {
  patchManifest,
  sessionFixture,
  writeCapture,
  writeJson,
} from "./helpers/session.ts";

const PLAN = [
  "# Work",
  "",
  "## Task Map",
  "| ID | Title | Outcome | Prerequisites | Criteria |",
  "| --- | --- | --- | --- | --- |",
  "| T1 | File | Works | none | SC1 |",
  "",
  "## Proposed Changes",
  "### T1 — File",
  "#### [MODIFY] src/file.ts",
  "- Purpose: implements file.",
  "",
  "## Success Criteria",
  "",
  "- [SC1] File works (REQ-1 · check)",
  "",
  "## Agent Details",
  "",
  "<details>",
  "<summary>Worker constraints, automated tests & design traceability</summary>",
  "",
  "### Checks & Seams",
  '- `node -e "process.exit(0)"`',
  "- `node -e \"process.stdout.write('contract')\"`",
  "",
  "</details>",
  "",
].join("\n");

// A one-task session that delivered its source: the integrated task, its evidence on the delivered tree and the landed delivery.
const deliveredSession = async () => {
  // NOTE: the run measure resolves the session folder with `realpath.native`, which the memory FS does not model, so this session lives on disk.
  const s = await resumeSession(PLAN, {}, false);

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

test("report complete, diagnostics render and the run measure agree on a delivered session", async () => {
  const s = await deliveredSession();
  const { f } = s;

  try {
    const skill = path.join(f.root, "private-skill");

    fs.mkdirSync(skill, { recursive: true });
    fs.writeFileSync(
      path.join(skill, "config.local.jsonc"),
      JSON.stringify({ diagnostics: true })
    );
    f.deps.skillRoot = skill;

    const call = async (...args: string[]) => {
      f.lines.length = 0;

      const exit = await main([...args, "--session", f.session], f.deps);

      assert.equal(exit, 0, f.lines.join("\n"));

      return f.output();
    };

    // The model has no `--name-status` listing, so the walkthrough diff names the one file the task changed.
    s.git.fail((args) => args.includes("--name-status"), {
      exit: 0,
      stdout: "M\0src/file.ts\0",
    });

    const complete = await call("report", "complete");

    const completeValue = readJson(
      defined(complete.path),
      withFields({
        statuses: listOf(withFields({ criterion: text })),
      })
    );

    assert.ok(
      completeValue.statuses.some((status) => status.criterion === "contract")
    );

    await call("diagnostics", "render");

    const machineReadable = narrow(
      parseJson(
        fs.readFileSync(path.join(f.session, "diagnostics.json"), "utf-8")
      ),
      withFields({
        schemaVersion: numeric,
        provenance: withFields({
          verb: withFields({ state: text, value: text }),
        }),
      })
    );

    assert.equal(machineReadable.schemaVersion, 3);
    assert.deepEqual(machineReadable.provenance.verb, {
      state: "value",
      value: "implement",
    });

    const pairs = parsePairs({
      pairs: [
        {
          name: "delivered",
          sides: [
            {
              label: "current",
              session: f.session,
              host: "codex",
              reportComplete: path
                .relative(f.session, defined(complete.path))
                .split(path.sep)
                .join("/"),
            },
          ],
        },
      ],
    });

    const comparison = measureRuns(pairs, {
      baseDir: f.root,
      home: f.root,
      env: {},
      pricing: {
        path: "pricing.json",
        text: fs.readFileSync(
          path.resolve("skills/dispatch/references/pricing.json"),
          "utf-8"
        ),
      },
    });

    assert.deepEqual(
      comparison.pairs[0]?.sides[0]?.efficiency.verification?.criteria,
      [{ id: "SC1", state: "verified" }]
    );
  } finally {
    f.cleanup();
  }
});

// SECTION: design and increment sessions share one host session

// NOTE: an increment render reads with an empty environment, so its host store is the OS home.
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
  launches: { role: string; file: string }[]
) => {
  writeCapture(session, `${name}.json`, {
    host: "claude",
    hostId: HOST,
    hostThread: hostThreadOf("claude", HOST, session),
    capture: { state: "completed", start, end },
    phases: [],
    invocations: [],
    reviews: [],
    launches,
  });
};

const posix = (file: string) => file.split(path.sep).join("/");

/** A design session and one completed increment session per window, all captured on one Claude host session. */
const designWithIncrements = async (windows: [number, number][]) => {
  const f = sessionFixture({ memory: true });
  const skill = path.join(f.root, "skill");

  fs.mkdirSync(skill);
  writeJson(path.join(skill, "config.jsonc"), { diagnostics: true });

  const design = f.session;
  const designName = path.basename(design);

  const bind = {
    spec: "mission.spec.md",
    design: posix(
      path.relative(f.root, path.join(design, "mission.design.md"))
    ),
  };

  f.artifact("mission.spec.md", "# Mission\n");
  fs.writeFileSync(path.join(design, "mission.design.md"), "# Design\n");
  patchManifest(design, { createdAt: new Date(1000).toISOString() });
  await appendRecords(
    design,
    { kind: "bind", key: "bind", by: "tool", data: bind },
    f.deps
  );

  // The design captured its own work and the launch of the increment's child orchestrator.
  capture(design, "design", 1000, 1100, [
    {
      role: "child-orchestrator",
      file: launchDigest(".state/briefs/child-orchestrator-1.md"),
    },
  ]);

  const increments: { dir: string; name: string }[] = [];

  for (const [index, [start, end]] of windows.entries()) {
    const id = `I0${index + 1}`;

    const dir = path.join(
      f.root,
      ".scratch",
      "dispatch-skills",
      `2026102${index}T0001Z-i0${index + 1}`
    );

    fs.mkdirSync(dir, { recursive: true });
    createSessionDb(dir, {
      manifest: {
        schemaVersion: 1,
        folderName: path.basename(dir),
        sessionId: id,
        safeSessionId: id,
        repositoryRoot: canonicalRepositoryRoot(f.root),
        increment: id,
      },
    });
    patchManifest(dir, { createdAt: new Date(start).toISOString() });
    // oxlint-disable-next-line eslint/no-await-in-loop -- ledger appends run in order
    await appendRecords(
      dir,
      { kind: "bind", key: "bind", by: "tool", data: bind },
      f.deps
    );
    capture(dir, "increment", start, end, [
      { role: "writer", file: launchDigest(".state/briefs/writer-1.md") },
    ]);
    // oxlint-disable-next-line eslint/no-await-in-loop -- ledger appends run in order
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
          walkthrough: "mission.design.md",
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
      skillRoot: skill,
      clock: () => 9000,
      orchestrator: { platform: "claude" as const, model: "m" },
      env: { HOME, USERPROFILE: HOME, ...env },
      hostUsageFs: usageFs(files),
    });
    f.lines.length = 0;
    assert.equal(
      await main(["diagnostics", "render", "--session", dir], f.deps),
      0
    );

    return fs.readFileSync(path.join(dir, "diagnostics.md"), "utf-8");
  };

  return { f, designName, increments, render };
};

const stageTokens = (report: string) =>
  Number(
    /^\| spec \| [^|]+\| [^|]+\| (?<tokens>\d+) \|/mu.exec(report)?.groups?.[
      "tokens"
    ]
  );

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

test("a design report counts a host session once with its increment report and labels the increment orchestrator", async () => {
  const { f, designName, increments, render } = await designWithIncrements([
    [3000, 4000],
  ]);

  try {
    const [first] = increments;

    const files = {
      [path.join(CLAUDE_DIR, `${HOST}.jsonl`)]: hostTranscript(),
      [path.join(CLAUDE_DIR, HOST, "subagents", "agent-orchestrator.jsonl")]: [
        prompt(`Read ${designName}/.state/briefs/child-orchestrator-1.md`),
        assistant("o1", 3000, 60, 6),
        assistant("o2", 4000, 70, 7),
      ].join("\n"),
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
    assert.equal(stageTokens(standalone), 450);
    assert.equal(stageTokens(combined), 66 + stageTokens(standalone));

    for (const [report, run] of [
      [standalone, ""],
      [combined, "run 2 "],
    ] as const) {
      assert.match(
        report,
        new RegExp(`\\| spec \\| host \\| ${run}host-1 \\| host \\|`, "u")
      );
      assert.match(
        report,
        new RegExp(
          `\\| spec \\| subagent \\| ${run}subagent-1 \\| child-orchestrator \\|`,
          "u"
        )
      );
      assert.match(
        report,
        new RegExp(
          `\\| spec \\| subagent \\| ${run}subagent-2 \\| writer \\| m \\| — \\| claude-assistant-message \\| 2 \\|`,
          "u"
        )
      );
      assert.match(
        report,
        /\| Orchestrator \|[^\n]*\| 143 \|[^\n]*child-orchestrator/u
      );

      // The advisor call keeps its parent's agent, role and tier, and adds no turn.
      assert.match(
        report,
        new RegExp(
          `\\| spec \\| claude \\| subagent \\| ${run}subagent-2 \\| writer \\| coding \\| advisor-model \\(advisor\\) \\| — \\| — \\| [^|]+\\| [^|]+\\| 10 \\| 0% \\| 0 \\|`,
          "u"
        )
      );
    }
  } finally {
    f.cleanup();
  }
});

test("parallel increments with overlapping windows count a shared row once", async () => {
  const { f, render } = await designWithIncrements([
    [3000, 4000],
    [3500, 4500],
  ]);

  try {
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
    assert.match(combined, /- Runs: 3 /u);
  } finally {
    f.cleanup();
  }
});
