import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { runEvidenceOf } from "../../../scripts/measure-evidence.ts";
import {
  isRecord,
  sortedJson,
} from "../../../skills/dispatch/scripts/lib/json.ts";
import type { PlatformId } from "../../../skills/dispatch/scripts/lib/platform-registry.ts";
import { resolvePricing } from "../../../skills/dispatch/scripts/lib/pricing.ts";
import { createSessionDb } from "../../../skills/dispatch/scripts/lib/session-db.ts";
import {
  canonicalRepositoryRoot,
  readManifest,
} from "../../../skills/dispatch/scripts/lib/session.ts";
import { readDelegateSession } from "../../../skills/dispatch/scripts/lib/usage/delegate.ts";
import type { HostStage } from "../../../skills/dispatch/scripts/lib/usage/rows.ts";
import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import { hostThreadOf } from "../../../skills/dispatch/scripts/toolkit/diagnostics-capture.ts";
import * as toolkitDiagnostics from "../../../skills/dispatch/scripts/toolkit/diagnostics.ts";
import {
  optionalDiagnostics,
  sessionFacts,
  writeDiagnosticsPair,
} from "../../../skills/dispatch/scripts/toolkit/diagnostics.ts";
import { costCoverage } from "../../../skills/dispatch/scripts/toolkit/domain/cost-coverage.ts";
import { sanitizeFacts } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-facts.ts";
import type {
  InvocationFacts,
  ReviewChoiceFacts,
  RunFacts,
} from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-facts.ts";
import { renderDiagnostics } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-render.ts";
import { normalizeUsage } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-usage.ts";
import type { RoundCausePrimary } from "../../../skills/dispatch/scripts/toolkit/domain/types.ts";
import {
  unitsOf,
  pricedRunsOf,
} from "../../../skills/dispatch/scripts/toolkit/domain/usage-units.ts";
import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { SUMMARY_MAX_BYTES } from "../../../skills/dispatch/scripts/toolkit/output.ts";
import { loadPlan } from "../../../skills/dispatch/scripts/toolkit/plan-view.ts";
import {
  defined,
  flag,
  nullable,
  numeric,
  optional,
  parseJson,
  readJson,
  text,
  withFields,
  pricedOf,
} from "../../helpers/guards.ts";
import type { JsonObject } from "../../helpers/guards.ts";
import { readHostUsage } from "../../helpers/host-usage.ts";
import { missingDb, lines, usageFs, query } from "../../helpers/usage-fs.ts";
import { fakeGit } from "./helpers/fake-git.ts";
import type { FakeGitState } from "./helpers/fake-git.ts";
import {
  captureRuns,
  dropDocs,
  listCaptures,
  patchManifest,
  sessionFixture,
  writeCapture,
  writeJson,
  captureBody,
} from "./helpers/session.ts";
import { specSource } from "./helpers/spec.ts";

const copilotCalls = (model: string) => {
  // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
  const fs = usageFs({
    "/home/.copilot/session-state/host/events.jsonl": lines(
      {
        type: "subagent.started",
        agentId: "child",
        data: { toolCallId: "child-call" },
      },
      ...[undefined, "child"].map((agentId, sequence) => ({
        type: "session.usage_record",
        timestamp: new Date(1000 + sequence).toISOString(),
        agentId,
        data: {
          usage: {
            accounting: {
              sourceSessionId: "source",
              sequence,
              usageId: `receipt-${sequence}`,
            },
            model,
            reasoningEffort: "high",
            inputTokens: 100,
            outputTokens: 20,
            copilotUsage: { totalNanoAiu: 200 },
            cost: 1,
            aiCreditsStatus: "complete",
          },
        },
      }))
    ),
  });

  const hostUsage = readHostUsage(
    "copilot",
    { ...query, env: () => "host" },
    fs
  );

  const read = readDelegateSession({
    ...query,
    platform: "copilot",
    cwd: "/work",
    fs,
    resumed: false,
  });

  assert.ok(read.usage);
  assert.ok(read.usage.actualModels);
  assert.ok(read.responses);

  const invocation = {
    phase: "implementation",
    platform: "copilot",
    model,
    surface: "cli" as const,
    launched: true,
    outcome: "ok",
    usageSource: "session" as const,
    usage: defined(normalizeUsage(read.usage)),
    reportedModels: read.usage.actualModels,
    responses: read.responses.map((r, i) => ({
      ...r,
      stage: "implementation" as const,
      agent: `delegate-${r.role === "subagent" ? "child-" : ""}${String(i + 1).padStart(16, "0")}`,
    })),
  };

  return { hostUsage, invocation };
};

test("Copilot qualified models survive public collection gates rendering and exact rates", () => {
  const model = "11111111-1111-1111-1111-111111111111/bedrock.claude-haiku-5-5";
  const { hostUsage, invocation } = copilotCalls(model);
  const rates = { [model]: { rates: { input: 1_000_000, output: 2_000_000 } } };

  const facts = sanitizeFacts({
    phases: [],
    reviews: [],
    invocations: [invocation],
    hostUsages: [hostUsage],
    provenance: [{ config: { pricing: rates } }],
  });

  assert.equal(facts.hostUsages?.[0]?.rows[0]?.model, model);
  assert.deepEqual(facts.invocations[0]?.reportedModels, [model]);
  assert.ok(
    facts.invocations[0]?.usage?.actors?.every((a) => a.model === model) ===
      true
  );
  assert.ok(
    Object.keys(facts.invocations[0]?.usage?.models ?? {}).every(
      (key) => key === `${model}#high`
    )
  );
  const pricing = facts.provenance?.[0]?.config?.["pricing"];
  assert.deepEqual(pricing, rates);

  const pricer = resolvePricing(
    { asOf: "2026-11-24", source: [], models: {} },
    pricing
  );

  assert.ok(pricer);
  assert.ok(
    unitsOf(facts, pricer).every(
      (u) =>
        pricedOf(u.cost)?.high === 140 &&
        pricedOf(u.cost).rateBasis?.match === "qualified"
    )
  );
  assert.match(renderDiagnostics([facts], pricer).text, new RegExp(model, "u"));

  for (const bad of [
    "11111111-1111-1111-1111-111111111111",
    "11111111-1111-1111-1111-111111111111/",
    `${model}/11111111-1111-1111-1111-111111111111`,
    "/home/private",
    "https://host.test/model",
    "private@example.com",
  ]) {
    const rejected = sanitizeFacts({
      phases: [],
      reviews: [],
      invocations: [
        {
          phase: "implementation",
          platform: "copilot",
          model: bad,
          surface: "cli",
          launched: true,
          outcome: "ok",
          reportedModels: [bad],
        },
      ],
    });

    assert.equal(rejected.invocations[0]?.model, "—");
    assert.equal(rejected.invocations[0]?.reportedModels, undefined);
  }
});

test("Copilot child receipt turns are not supplemented twice in summary role or stage", () => {
  const { invocation } = copilotCalls("custom/model");

  // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
  const { text } = renderDiagnostics([
    {
      phases: [{ key: "implementation", name: "implementation" }],
      reviews: [],
      invocations: [invocation],
    },
  ]);

  // NOTE: the host and subagent reader notes are gap units, so the lower bounds count them as unmeasured
  assert.match(text, /- Turns: User — · LLM ≥2 \(2 unmeasured\) ·/u);

  const cells = (label: string) =>
    defined(text.split("\n").find((line) => line.startsWith(`| ${label} |`)))
      .split("|")
      .map((v) => v.trim());

  assert.equal(cells("Subagents")[7], "≥1 (1 unmeasured)");
  assert.equal(cells("Platform delegates")[7], "1");
  assert.equal(cells("implementation")[7], "≥2 (1 unmeasured)");
});

test("Copilot accounting detail folds before the report cap with closed markup and exact rollups", () => {
  const { hostUsage } = copilotCalls(`model-${"x".repeat(88)}`);
  hostUsage.rows = Array.from({ length: 900 }, (_, i) => ({
    ...defined(hostUsage.rows[1]),
    phase: `phase-${i}`,
    input: 1,
    output: 1,
    turns: 1,
  }));

  for (const crowded of [false, true]) {
    const phases = crowded
      ? Array.from({ length: 1000 }, (_, i) => ({
          key: `phase-${i}-${"x".repeat(110)}`,
          name: "implementation",
        }))
      : [];

    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    const { text } = renderDiagnostics([
      { phases, reviews: [], invocations: [], hostUsages: [hostUsage] },
    ]);

    assert.ok(Buffer.byteLength(text) <= 131_072);
    assert.equal(
      (text.match(/<details>/gu) ?? []).length,
      (text.match(/<\/details>/gu) ?? []).length
    );
    assert.doesNotMatch(text, /Truncated at the report size limit/u);
    assert.equal(text.trim().endsWith("</details>"), true);

    // Compaction keeps the glossary fold between Tier-1 and the Tier-2 folds.
    assert.ok(
      text.indexOf("<summary>Glossary & metric definitions</summary>") > 0 &&
        text.indexOf("<summary>Glossary & metric definitions</summary>") <
          text.indexOf("<summary>Cost & token breakdown")
    );
    assert.match(text, /\| Subagents \|[^\n]*\| 1,800 \|/u);

    const note = defined(
      text
        .split("\n")
        .find((line) => line.startsWith("Detail coverage partial:"))
    );

    assert.match(
      note,
      new RegExp(
        `Detail coverage partial: ${crowded ? 900 : 868} accounting rows omitted`,
        "u"
      )
    );
    assert.match(note, /868 beyond the 32-row detail cap/u);

    if (crowded) {
      assert.match(
        note,
        /32 additional rows omitted at the report size limit/u
      );
    } else {
      assert.doesNotMatch(note, /report size limit/u);
    }
  }
});

test("Copilot reports separate billing coverage from USD estimates", () => {
  // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
  const { text } = renderDiagnostics([
    {
      phases: [],
      reviews: [],
      invocations: [
        {
          phase: "implementation",
          platform: "copilot",
          model: "custom/model",
          surface: "cli",
          launched: true,
          outcome: "ok",
          configuredEffort: "high",
          usage: {
            input: 70,
            output: 40,
            evidence: {
              tokens: "complete",
              lineage: "unknown",
              actor: "complete",
              billing: {
                coverage: "partial",
                totalNanoAiu: 200,
                statuses: ["pending"],
                multipliers: [2],
              },
            },
          },
        },
        {
          phase: "implementation",
          platform: "copilot",
          model: "custom/model",
          surface: "native",
          launched: false,
          outcome: "ok",
          effort: "max",
        },
      ],
    },
  ]);

  assert.match(text, /nano-AI units/u);
  assert.match(text, /200/u);
  assert.match(text, /partial/u);
  assert.match(text, /Configured effort/u);
  assert.match(text, /USD estimate/u);
});

test("renders copilot actor stages", () => {
  const evidence = {
    tokens: "complete",
    lineage: "complete",
    actor: "complete",
    billing: { coverage: "complete", totalNanoAiu: 5 },
  } as const;

  // Actor counters sum to the invocation's counters, so the allow-list keeps the actors.
  const { text: report } = renderDiagnostics([
    {
      phases: [{ key: "phase-impl", name: "implementation" }],
      reviews: [],
      invocations: [
        {
          phase: "phase-impl",
          platform: "copilot",
          model: "m",
          surface: "cli",
          launched: true,
          outcome: "ok",
          usage: {
            input: 11,
            output: 6,
            evidence,
            actors: [
              {
                role: "delegate",
                agent: "actor-1",
                model: "m",
                effort: "high",
                depth: 1,
                evidence,
                input: 10,
                output: 5,
              },
              {
                role: "subagent",
                agent: "actor-2",
                parent: "actor-1",
                model: "m2",
                effort: null,
                depth: 2,
                evidence,
                input: 1,
                output: 1,
              },
            ],
          },
        },
      ],
    },
  ]);

  const details = report.slice(report.indexOf("Accounting evidence"));

  assert.deepEqual(
    details
      .slice(0, details.indexOf("</details>"))
      .split("\n")
      .filter((line) => line.startsWith("| implementation |")),
    [
      "| implementation | delegate | actor-1 | m | high | 1 | complete / complete / complete | 5 | — | — / partial |",
      "| implementation | subagent | actor-2 | m2 | — | 2 | complete / complete / complete | 5 | — | — / partial |",
    ]
  );
});

test("renders integration review usage under code review", () => {
  const { text: report } = renderDiagnostics([
    {
      phases: [{ key: "phase-ir", name: "integration review" }],
      reviews: [],
      invocations: [
        {
          phase: "phase-ir",
          platform: "codex",
          model: "m",
          surface: "cli",
          launched: true,
          outcome: "ok",
          usage: { input: 100, output: 10 },
        },
      ],
    },
  ]);

  const stages = report.slice(report.indexOf("### Spend & Turns by Stage"));

  assert.deepEqual(
    stages
      .slice(0, stages.indexOf("\n## "))
      .split("\n")
      .filter((line) => /^\| [a-z]/u.test(line)),
    [
      "| code review | ██████████ 100% | — | 110 | — | — | — | — | 1 legacy source unknown |",
    ]
  );
});

const hostRun = (hosts: readonly string[], host: string, measure = false) =>
  sanitizeFacts({
    phases: [],
    reviews: [],
    invocations: [],
    hosts,
    host,
    ...(measure && {
      hostUsages: [
        {
          platform: "claude",
          rows: [
            {
              stage: "implementation",
              role: "host",
              model: "m",
              effort: null,
              input: 5,
              output: 1,
            },
          ],
        },
      ],
    }),
  });

const hostSummaryLines = (runs: readonly RunFacts[]) =>
  renderDiagnostics(runs)
    .text.split("\n")
    .filter(
      (line) =>
        line.startsWith("- Host:") || line.startsWith("- Coverage warning:")
    );

test("renders host lists from one and several hosts", () => {
  // An empty list falls back to the single host; the Summary names hosts without scoping which thread was measured.
  assert.deepEqual(hostSummaryLines([hostRun([], "claude", true)]), [
    "- Coverage warning: partial (rate table unavailable)",
    "- Host: claude · OS: —",
  ]);
  assert.deepEqual(hostSummaryLines([hostRun([], "codex", true)]), [
    "- Coverage warning: partial (rate table unavailable)",
    "- Host: codex · OS: —",
  ]);
  // Hosts repeated across runs list once.
  assert.deepEqual(
    hostSummaryLines([
      hostRun([], "claude"),
      hostRun(["claude", "codex"], "x"),
    ]),
    [
      "- Coverage warning: partial (host usage unavailable, rate table unavailable, subagent usage unavailable)",
      "- Host: claude, codex · OS: —",
    ]
  );
  assert.deepEqual(
    hostSummaryLines([hostRun(["claude", "codex"], "claude", true)]),
    [
      "- Coverage warning: partial (rate table unavailable)",
      "- Host: claude, codex · OS: —",
    ]
  );
});

const hostTest_HEAD = "a".repeat(40);
const hostTest_TREE = "b".repeat(40);

const hostTest_planSource = () =>
  [
    "# Report fixture",
    "",
    "## Task Map",
    "| ID | Title | Outcome | Prerequisites | Criteria |",
    "| --- | --- | --- | --- | --- |",
    "| T1 | Task 1 | Works | none | SC1 |",
    "",
    "## Proposed Changes",
    "",
    "### T1 — Task 1",
    "#### [NEW] src/task-1.ts",
    "- Purpose: implements the fixture behavior.",
    "",
    "## Success Criteria",
    "",
    "- [SC1] Criterion works (REQ-1 · check)",
    "",
    "## Agent Details",
    "",
    "<details>",
    "<summary>Worker constraints, automated tests & design traceability</summary>",
    "",
    "### Checks & Seams",
    "- `node verify-1.js`",
    "- `node contract-check.js`",
    "",
    "</details>",
    "",
  ].join("\n");

let hostTest_eventNumber = 0;

async function hostTest_append(
  f: ReturnType<typeof sessionFixture>,
  record: JsonObject
) {
  const file = f.artifact(
    `event-${(hostTest_eventNumber += 1)}.json`,
    JSON.stringify(record)
  );

  const result = await hostTest_invoke(f, "ledger", "append", file);
  assert.equal(result.exit, 0, result.output.summary);

  return result.output;
}

const hostTest_fixture = async () => {
  const f = sessionFixture({ memory: true });
  const skillRoot = path.join(f.root, "isolated-skill");
  fs.mkdirSync(skillRoot);
  fs.writeFileSync(
    path.join(skillRoot, "config.local.jsonc"),
    '{"diagnostics": false}\n'
  );
  f.deps.skillRoot = skillRoot;
  f.artifact("brief.spec.md", specSource());
  f.artifact("report.plan.md", hostTest_planSource());
  await hostTest_append(f, {
    kind: "bind",
    by: "tool",
    key: `bind:${(hostTest_eventNumber += 1)}`,
    data: { spec: "brief.spec.md", plan: "report.plan.md" },
  });

  return { ...f, skillRoot };
};

const hostTest_invoke = async (
  f: ReturnType<typeof sessionFixture>,
  tool: string,
  action: string,
  ...args: string[]
) => {
  f.lines.splice(0);

  const exit = await main(
    [tool, action, ...args, "--session", f.session],
    f.deps
  );

  assert.equal(f.lines.length, 1);

  return {
    exit,
    output: parseJson(
      defined(f.lines[0]),
      withFields({
        ok: flag,
        reason: optional(text),
        summary: text,
        path: nullable(text),
      })
    ),
  };
};

const hostTest_integrate = async (
  f: ReturnType<typeof sessionFixture>,
  state: FakeGitState,
  dest?: { path: string; branch: string }
) => {
  const target = dest ?? { path: f.root, branch: "main" };
  const worktree = path.join(f.session, ".state", "worktrees", "integration");
  fs.mkdirSync(worktree, { recursive: true });
  state.session = f.session;
  f.deps.run = fakeGit(state);
  await hostTest_append(f, {
    kind: "integrate",
    by: "tool",
    key: `integrate:opened:${(hostTest_eventNumber += 1)}`,
    data: {
      phase: "opened",
      path: ".state/worktrees/integration",
      branch: "dispatch/test/integration",
      base: "f".repeat(40),
      dest: target,
    },
  });

  return worktree;
};

const hostTest_evidence = async (
  f: ReturnType<typeof sessionFixture>,
  command: string,
  tree: string
) => {
  const data = {
    command,
    tree,
    clean: true,
    before: tree,
    after: tree,
    exit: 0,
  };

  const digest = crypto
    .createHash("sha256")
    .update(sortedJson(data))
    .digest("hex");

  const evidencePath = `.state/evidence/${digest}.json`;
  const evidenceFile = path.join(f.session, evidencePath);
  fs.mkdirSync(path.dirname(evidenceFile), { recursive: true });
  fs.writeFileSync(evidenceFile, JSON.stringify(data));
  await hostTest_append(f, {
    kind: "evidence",
    by: "tool",
    key: `evidence:${digest}`,
    data: { ...data, path: evidencePath },
  });

  return evidencePath;
};

const hostTest_evidenceForPlan = async (
  f: ReturnType<typeof sessionFixture>,
  tree: string
) => {
  const plan = loadPlan(foldLedger(f.session), readManifest(f.session));

  for (const command of plan.checks) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
    await hostTest_evidence(f, command, tree);
  }
};

const hostTest_gitState = (
  session: string,
  head = hostTest_HEAD,
  tree = hostTest_TREE,
  testedTree = tree
) => ({ session, head, tree, testedTree, changes: [], calls: [] });

const hostTest_deliver = async (
  f: ReturnType<typeof sessionFixture>,
  head: string,
  dest?: { path: string; branch: string }
) => {
  const target = dest ?? { path: f.root, branch: "main" };
  await hostTest_append(f, {
    kind: "integrate",
    by: "tool",
    key: `integrate:delivered:${(hostTest_eventNumber += 1)}`,
    data: {
      phase: "delivered",
      dest: target,
      from: head,
      source: head,
      noop: true,
    },
  });
};

// oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
const stageRow = (text: string) =>
  defined(
    defined(text.split("### Tokens by stage")[1])
      .split("\n")
      .find((line) =>
        line.startsWith("| delegate | claude | delegate | claude-sonnet-5-5")
      )
  );

test("diagnostics render honors the enabled toggle across render, cost, failure and retro paths", async (t) => {
  // diagnostics render writes the session report when enabled and reports off when disabled
  {
    const f = sessionFixture({ memory: true });

    try {
      const skill = path.join(f.root, "skill");
      fs.mkdirSync(skill);
      f.deps.skillRoot = skill;
      writeJson(path.join(skill, "config.jsonc"), { diagnostics: false });
      assert.equal(
        await main(["diagnostics", "render", "--session", f.session], f.deps),
        0
      );
      assert.deepEqual(
        [f.output().ok, f.output().summary],
        [true, "diagnostics off"]
      );
      assert.equal(
        fs.existsSync(path.join(f.session, "diagnostics.md")),
        false
      );

      writeJson(path.join(skill, "config.jsonc"), { diagnostics: true });
      f.lines.length = 0;
      assert.equal(
        await main(["diagnostics", "render", "--session", f.session], f.deps),
        0
      );
      const output = f.output();
      assert.equal(output.ok, true);
      assert.deepEqual(
        f.launches,
        [],
        "rendering diagnostics does not invoke an inference delegate"
      );
      // eslint-disable-next-line typescript/no-unsafe-assignment -- test binds the untyped JSON/fixture surface for assertions; narrowing would not change assertions
      const result = JSON.parse(fs.readFileSync(defined(output.path), "utf-8"));
      // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      assert.equal(result.path, path.join(f.session, "diagnostics.md"));
      //oxlint-disable-next-line eslint/no-shadow, typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- local fixture binding intentionally mirrors shared name; test forwards the untyped fixture value under assertion; narrowing would not change assertions; test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      const text = fs.readFileSync(result.path, "utf-8");
      assert.match(text, /### Spend & Turns by Role/u);
      assert.match(
        text,
        /^\| Host \| — \| — \| — \| — \| — \| — \| — \| host usage unavailable/mu
      );
      assert.match(
        text,
        /^\| Platform delegates \| — \| — \| — \| — \| n\/a \| — \| — \| no recorded launches/mu
      );
      assert.deepEqual(
        listCaptures(f.session),
        [],
        "render is not captured as a tool observation"
      );

      writeJson(path.join(skill, "references", "pricing.json"), {
        asOf: "2026-11-19",
        source: ["https://example.test/pricing"],
        models: {
          alpha: { rates: { input: 1, output: 1 } },
          "actual/alpha": { rates: { input: 3, output: 3 } },
        },
      });
      captureRuns(f.session, [
        {
          phase: "plan-review",
          platform: "opencode",
          model: "configured/alpha",
          surface: "cli",
          launched: true,
          outcome: "ok",
          reportedModels: ["actual/alpha"],
          usageSource: "stdout",
          coverage: ["transcript unavailable"],
          usage: { input: 1_000_000, output: 0 },
        },
      ]);
      f.lines.length = 0;
      assert.equal(
        await main(["diagnostics", "render", "--session", f.session], f.deps),
        0
      );
      // eslint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-member-access -- test forwards the untyped fixture value under assertion; narrowing would not change assertions; test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
      const priced = fs.readFileSync(result.path, "utf-8");
      assert.match(
        priced,
        /^\| Platform delegates \| ██████████ 100% \| ~\$3\.00 \| 1,000,000 \| — \| n\/a \| — \| — \| 1 stdout fallback, transcript unavailable \|$/mu
      );
      assert.match(priced, /\| Phase \| Attempt id \| Platform \|/u);
      assert.match(priced, /1 qualified, 0 wildcard, 0 generic/u);
    } finally {
      f.cleanup();
    }
  }

  // cost cells render from the skill rate table and fall back to not estimated without a host or table
  {
    const f = sessionFixture({ memory: true });

    try {
      captureRuns(f.session, [
        {
          phase: "plan-review",
          attempt: 1,
          platform: "claude",
          model: "claude-sonnet-5-5",
          effort: "high",
          mode: "cli",
          surface: "cli",
          launched: true,
          outcome: "ok",
          usage: { input: 1_000_000, output: 0 },
        },
      ]);
      const fold = { records: [], lastSeq: 0 };
      const skill = path.join(f.root, "skill");
      fs.mkdirSync(skill);
      f.deps.skillRoot = skill;
      const host = { manifest: readManifest(f.session), deps: f.deps };

      const render = (withHost: boolean) =>
        fs.readFileSync(
          defined(
            optionalDiagnostics(
              f.session,
              fold,
              "complete",
              withHost ? host : undefined
            )
          ).path,
          "utf-8"
        );

      const table = path.join(skill, "references", "pricing.json");

      const shipped = fs.readFileSync(
        new URL(
          "../../../skills/dispatch/references/pricing.json",
          import.meta.url
        ),
        "utf-8"
      );

      assert.match(
        render(true),
        /^- Estimated cost not estimated \(rate table unavailable\)/mu,
        "missing table"
      );
      assert.ok(stageRow(render(true)).endsWith("| 1/1 measured | — | — |"));
      fs.mkdirSync(path.dirname(table), { recursive: true });
      fs.writeFileSync(table, "{ not json");
      assert.match(render(true), /not estimated/u, "unreadable table");
      fs.writeFileSync(table, shipped);
      assert.match(render(false), /not estimated/u, "no host");
      // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
      const text = render(true);
      assert.match(
        text,
        /^- Estimated cost ~\$2\.00 \(partial\) · priced 1 · unpriced 0/mu
      );
      assert.ok(
        stageRow(text).endsWith("| 1/1 measured | — | ~$2.00 |"),
        stageRow(text)
      );
      assert.match(
        text,
        /^\| Platform delegates \| ██████████ 100% \| ~\$2\.00 \| 1,000,000 \| — \| n\/a \| — \| — \| 1 legacy source unknown \|$/mu
      );
      assert.match(text, /table 2026-12-16 · UTC day .*1 shipped, 0 override/u);

      writeJson(path.join(skill, "config.local.jsonc"), {
        pricing: {
          "claude-sonnet-5-5": { rates: { input: 1, output: 1 } },
          bad: "x",
        },
      });
      assert.match(
        render(true),
        /^- Estimated cost ~\$1\.00/mu,
        "override replaces the shipped rate and a malformed entry is ignored"
      );
    } finally {
      f.cleanup();
    }
  }

  // diagnostics render keeps an older report when the write fails
  {
    const f = sessionFixture({ memory: true });

    try {
      const skill = path.join(f.root, "skill");
      fs.mkdirSync(skill);
      writeJson(path.join(skill, "config.jsonc"), { diagnostics: true });
      f.deps.skillRoot = skill;
      const file = path.join(f.session, "diagnostics.md");
      fs.writeFileSync(file, "older report\n");
      const rename = fs.renameSync;
      // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
      t.mock.method(fs, "renameSync", ((from: fs.PathLike, to: fs.PathLike) => {
        if (String(to) === file) {
          throw new Error("rename failure");
        }

        rename(from, to);
      }) as typeof fs.renameSync);
      assert.equal(
        await main(["diagnostics", "render", "--session", f.session], f.deps),
        4
      );
      const output = f.output();
      assert.equal(output.reason, "diagnostics-failed");
      assert.equal(
        output.summary,
        "diagnostics render failed; existing diagnostics.md unchanged"
      );
      assert.equal(
        // eslint-disable-next-line typescript/no-unsafe-member-access -- test reads the untyped JSON/fixture surface under assertion; narrowing would not change assertions
        JSON.parse(fs.readFileSync(defined(output.path), "utf-8")).path ?? null,
        null
      );
      assert.equal(fs.readFileSync(file, "utf-8"), "older report\n");
    } finally {
      t.mock.restoreAll();
      f.cleanup();
    }
  }

  // diagnostics render reads host usage only while enabled
  {
    const f = sessionFixture({ memory: true });

    try {
      const skill = path.join(f.root, "skill");
      fs.mkdirSync(skill);
      const config = path.join(skill, "config.local.jsonc");
      f.deps.skillRoot = skill;
      patchManifest(f.session, { createdAt: new Date(1000).toISOString() });
      f.deps.orchestrator = { platform: "claude" };
      f.deps.env = { CLAUDE_CODE_SESSION_ID: "thread" };
      f.deps.clock = () => 2000;

      const line = Buffer.from(
        [
          JSON.stringify({
            type: "assistant",
            timestamp: new Date(500).toISOString(),
            message: {
              id: "old",
              model: "m",
              usage: { input_tokens: 99, output_tokens: 3 },
            },
          }),
          JSON.stringify({
            type: "assistant",
            timestamp: new Date(1500).toISOString(),
            message: {
              id: "one",
              model: "m",
              usage: { input_tokens: 12, output_tokens: 3 },
              text: "secret transcript",
            },
          }),
          JSON.stringify({
            type: "assistant",
            timestamp: new Date(2500).toISOString(),
            message: {
              id: "late",
              model: "m",
              usage: { input_tokens: 99, output_tokens: 3 },
            },
          }),
        ].join("\n")
      );

      let reads = 0;
      f.deps.hostUsageFs = {
        list: (dir) => (dir.endsWith("projects") ? ["project"] : []),
        stat: () => ({ size: line.length, mtimeMs: 2000 }),
        read: () => {
          reads += 1;

          return line;
        },
        decompress: null,
        readDb: missingDb,
      };
      fs.writeFileSync(config, '{"diagnostics":false}');
      assert.equal(
        await main(["diagnostics", "render", "--session", f.session], f.deps),
        0
      );
      assert.equal(reads, 0);
      f.lines.splice(0);
      fs.writeFileSync(config, '{"diagnostics":true}');
      assert.equal(
        await main(["diagnostics", "render", "--session", f.session], f.deps),
        0
      );

      const rendered = fs.readFileSync(
        path.join(f.session, "diagnostics.md"),
        "utf-8"
      );

      assert.equal(reads, 1);
      assert.match(rendered, /\| claude \| 12 \|/u);
      assert.match(
        rendered,
        /^\| spec \| claude \| host \| m \| — \| 12 \| — \| — \| 3 \| — \| — \| — \| — \|$/mu
      );
      assert.doesNotMatch(rendered, /secret transcript/u);
      f.lines.splice(0);
      f.deps.hostUsageFs.list = () => {
        throw Object.assign(new Error("private"), { code: "EACCES" });
      };

      assert.equal(
        await main(["diagnostics", "render", "--session", f.session], f.deps),
        0
      );
      assert.match(
        fs.readFileSync(path.join(f.session, "diagnostics.md"), "utf-8"),
        /host unavailable: read-error:EACCES/u
      );
      f.lines.splice(0);
      patchManifest(f.session, { createdAt: "invalid" });
      assert.equal(
        await main(["diagnostics", "render", "--session", f.session], f.deps),
        0
      );
      assert.equal(reads, 1);
      assert.match(
        fs.readFileSync(path.join(f.session, "diagnostics.md"), "utf-8"),
        /host unavailable: invalid session start/u
      );
    } finally {
      f.cleanup();
    }
  }

  // report render and complete collect host usage without gating outcomes
  {
    const f = await hostTest_fixture();

    try {
      patchManifest(f.session, { createdAt: new Date(1000).toISOString() });
      f.deps.clock = () => 2000;
      f.deps.orchestrator = { platform: "claude" };
      f.deps.env = { CLAUDE_CODE_SESSION_ID: "thread" };

      const line = Buffer.from(
        JSON.stringify({
          type: "assistant",
          timestamp: new Date(1500).toISOString(),
          message: {
            id: "one",
            model: "m",
            usage: { input_tokens: 12, output_tokens: 3 },
          },
        })
      );

      let reads = 0;
      f.deps.hostUsageFs = {
        list: (dir) => (dir.endsWith("projects") ? ["project"] : []),
        stat: () => ({ size: line.length, mtimeMs: 2000 }),
        read: () => {
          reads += 1;

          return line;
        },
        decompress: null,
        readDb: missingDb,
      };
      await hostTest_integrate(f, hostTest_gitState(f.session));
      await hostTest_evidenceForPlan(f, hostTest_TREE);
      await hostTest_deliver(f, hostTest_HEAD);
      fs.writeFileSync(
        path.join(f.skillRoot, "config.local.jsonc"),
        '{"diagnostics":false}'
      );

      const hostTest_invokeResult = await hostTest_invoke(
        f,
        "report",
        "render"
      );

      assert.equal(hostTest_invokeResult.exit, 0);

      const hostTest_invokeResult2 = await hostTest_invoke(
        f,
        "report",
        "complete"
      );

      assert.equal(hostTest_invokeResult2.exit, 0);
      assert.equal(reads, 0);
      fs.writeFileSync(
        path.join(f.skillRoot, "config.local.jsonc"),
        '{"diagnostics":true}'
      );

      const hostTest_invokeResult3 = await hostTest_invoke(
        f,
        "report",
        "render"
      );

      assert.equal(hostTest_invokeResult3.exit, 0);
      assert.match(
        fs.readFileSync(path.join(f.session, "diagnostics.md"), "utf-8"),
        /\| claude \| 12 \|/u
      );

      const hostTest_invokeResult4 = await hostTest_invoke(
        f,
        "report",
        "complete"
      );

      assert.equal(hostTest_invokeResult4.exit, 0);
      assert.match(
        fs.readFileSync(path.join(f.session, "diagnostics.md"), "utf-8"),
        /\| claude \| 12 \|/u
      );
      f.deps.hostUsageFs.list = () => {
        throw Object.assign(new Error("private"), { code: "EACCES" });
      };

      const hostTest_invokeResult5 = await hostTest_invoke(
        f,
        "report",
        "render"
      );

      assert.equal(hostTest_invokeResult5.exit, 0);
      assert.match(
        fs.readFileSync(path.join(f.session, "diagnostics.md"), "utf-8"),
        /host unavailable: read-error:EACCES/u
      );

      const hostTest_invokeResult6 = await hostTest_invoke(
        f,
        "report",
        "complete"
      );

      assert.equal(hostTest_invokeResult6.exit, 0);
      assert.match(
        fs.readFileSync(path.join(f.session, "diagnostics.md"), "utf-8"),
        /host unavailable: read-error:EACCES/u
      );
    } finally {
      f.cleanup();
    }
  }

  // diagnostics render warns on missing host retro only when enabled
  {
    const f = sessionFixture({ memory: true });

    try {
      const skill = path.join(f.root, "skill");
      fs.mkdirSync(skill);
      const config = path.join(skill, "config.local.jsonc");
      f.deps.skillRoot = skill;
      const retroPath = path.join(f.session, ".state", "retro.json");

      fs.writeFileSync(config, '{"diagnostics": true}\n');
      assert.equal(
        await main(["diagnostics", "render", "--session", f.session], f.deps),
        0
      );
      let output = f.output();
      assert.equal(output.ok, true);

      let value = readJson(
        defined(output.path),
        withFields({ path: nullable(text), warning: optional(text) })
      );

      assert.ok(value.warning?.includes(retroPath) === true);
      assert.ok(value.warning?.includes("merge retro notes"));
      assert.ok(output.summary.includes(retroPath));
      assert.ok(output.summary.includes("merge retro notes"));

      f.lines.splice(0);
      writeJson(retroPath, []);
      assert.equal(
        await main(["diagnostics", "render", "--session", f.session], f.deps),
        0
      );
      output = f.output();
      assert.equal(output.ok, true);
      value = readJson(
        defined(output.path),
        withFields({ path: nullable(text), warning: optional(text) })
      );
      assert.equal(value.warning, undefined);
      assert.ok(!output.summary.includes("merge retro notes"));
    } finally {
      f.cleanup();
    }
  }
});

const groundingItem = {
  id: "grounding-spec",
  component: "references/grounding.md",
  category: "information-access",
  evidence:
    "map 1, nested 0, research 0, not-covered 0, yield 0/0, tokens unavailable",
  impact: "Keep the map scope.",
  proposedFix: "Keep the current discovery bounds.",
};

const retroWarningCases = [
  {
    name: "non-array retro",
    setup: (file: string) => {
      writeJson(file, {});
    },
    warning: "array",
  },
  {
    name: "malformed retro",
    setup: (file: string) => {
      fs.writeFileSync(file, "{");
    },
    warning: "array",
  },
  {
    name: "unreadable retro",
    setup: (file: string) => {
      fs.mkdirSync(file);
    },
    warning: "array",
  },
  {
    name: "map without grounding",
    setup: (file: string) => {
      writeJson(file, []);
    },
    kind: "map",
    warning: "grounding",
  },
  {
    name: "map with rejected grounding",
    setup: (file: string) => {
      writeJson(file, [{ id: groundingItem.id }]);
    },
    kind: "map",
    warning: "grounding",
    // The refused-note text and the missing-grounding text together.
    maxBytes: 350,
  },
  {
    name: "map with accepted grounding",
    setup: (file: string) => {
      writeJson(file, [groundingItem]);
    },
    kind: "map",
  },
  {
    name: "research only",
    setup: (file: string) => {
      writeJson(file, []);
    },
    kind: "research",
  },
];

test("retro warning handles malformed, missing-grounding and clean retros", async () => {
  for (const {
    name,
    setup,
    kind,
    warning,
    maxBytes = 240,
  } of retroWarningCases) {
    const f = sessionFixture({ memory: true });

    try {
      f.deps.skillRoot = path.join(f.root, "skill");
      writeJson(path.join(f.deps.skillRoot, "config.local.jsonc"), {
        diagnostics: true,
      });
      const state = path.join(f.session, ".state");
      fs.mkdirSync(state, { recursive: true });
      setup(path.join(state, "retro.json"));

      if ((kind ?? "") !== "") {
        writeJson(
          path.join(
            state,
            "results",
            "brief-explorer-00000000-0000-4000-8000-000000000001.json"
          ),
          {
            kind,
          }
        );
      }

      assert.equal(
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe fixture state
        await main(["diagnostics", "render", "--session", f.session], f.deps),
        0,
        name
      );
      const output = f.output();
      assert.equal(output.ok, true, name);

      const value = readJson(
        defined(output.path),
        withFields({ warning: optional(text) })
      );

      if ((warning ?? "") === "") {
        assert.equal(value.warning, undefined, name);
      } else {
        assert.ok(
          (value.warning ?? "") !== "",
          `${name}: expected a non-blocking retro warning`
        );
        assert.ok(defined(value.warning).includes(".state/retro.json"));
        assert.ok(
          defined(value.warning).includes(
            warning === "array"
              ? "[{id,component,category,evidence,impact,proposedFix}]"
              : "grounding-<phase>"
          )
        );
        assert.ok(Buffer.byteLength(defined(value.warning)) <= maxBytes);
        assert.ok(output.summary.includes(defined(value.warning)));
      }
    } finally {
      f.cleanup();
    }
  }
});

/** `diagnostics render` on `notes`, after a map explorer brief. */
const renderedRetroWarning = async (notes: readonly unknown[]) => {
  const f = sessionFixture({ memory: true });

  try {
    f.deps.skillRoot = path.join(f.root, "skill");
    writeJson(path.join(f.deps.skillRoot, "config.local.jsonc"), {
      diagnostics: true,
    });
    writeJson(path.join(f.session, ".state", "retro.json"), notes);
    writeJson(
      path.join(
        f.session,
        ".state",
        "results",
        "brief-explorer-00000000-0000-4000-8000-000000000001.json"
      ),
      { kind: "map" }
    );
    assert.equal(
      await main(["diagnostics", "render", "--session", f.session], f.deps),
      0
    );
    const output = f.output();
    assert.equal(output.ok, true);

    const { warning } = readJson(
      defined(output.path),
      withFields({ warning: optional(text) })
    );

    assert.ok(output.summary.includes(warning ?? ""));

    return warning;
  } finally {
    f.cleanup();
  }
};

const retroNote = (id: string, fields: Record<string, string> = {}) => ({
  ...groundingItem,
  id,
  ...fields,
});

test("diagnostics render names each refused note with its reason and accepted form", async () => {
  const accepted = Array.from({ length: 14 }, (_, i) => retroNote(`ok-${i}`));

  const warning = defined(
    await renderedRetroWarning([
      groundingItem,
      retroNote("ok-0"),
      retroNote("ok-0"),
      retroNote("bad id"),
      retroNote("readme", { component: "README.md" }),
      retroNote("vibes", { category: "vibes" }),
      retroNote("blank", { evidence: "" }),
      ...accepted,
    ])
  );

  for (const part of [
    "ok-0 (duplicate id)",
    "duplicate id: each id used once",
    "note 4 (invalid id)",
    "invalid id: 1-48 letters, digits, _ or -, no UUID or long hex string",
    "readme (unknown component)",
    "unknown component: a shipped Dispatch file",
    "vibes (unknown category)",
    "unknown category: correctness, token-economy,",
    "blank (invalid text)",
    "invalid text: evidence, impact and proposedFix",
    "ok-13 (over cap)",
    "over cap: at most 20 notes",
    "Fix .state/retro.json, then run diagnostics render.",
  ]) {
    assert.ok(warning.includes(part), `${part}: ${warning}`);
  }

  assert.ok(!warning.includes("grounding-<phase>"), warning);
  assert.equal(await renderedRetroWarning([groundingItem]), undefined);
});

test("diagnostics render bounds the refused-note warning and repeats no refused value", async () => {
  const warning = defined(
    await renderedRetroWarning(
      Array.from({ length: 20 }, (_, i) =>
        retroNote(`${"x".repeat(46)}${i + 10}`, {
          component: "src/private-component.ts",
          category: "private-category",
          evidence: "https://private.invalid/evidence",
        })
      )
    )
  );

  assert.equal(warning.split("(unknown component)").length - 1, 8, warning);
  assert.ok(warning.includes("+12 more"), warning);
  assert.ok(warning.includes("grounding-<phase>"), warning);
  assert.ok(Buffer.byteLength(warning) <= SUMMARY_MAX_BYTES, warning);
  assert.doesNotMatch(warning, /private/u);
});

test("subagent-1 alias numbers the first subagent independently of the host alias", () => {
  const f = sessionFixture({ memory: true });

  try {
    const markdown = fs.readFileSync(
      writeDiagnosticsPair(f.session, [
        {
          outcome: "complete",
          phases: [],
          invocations: [],
          reviews: [],
          hostUsages: [
            {
              platform: "claude",
              rows: [],
              responses: [
                {
                  stage: "plan",
                  role: "host",
                  agent: "host-1",
                  basis: "claude-assistant-message",
                  coverage: "complete",
                  observed: 1,
                },
                {
                  stage: "plan",
                  role: "subagent",
                  agent: "subagent-1",
                  basis: "claude-assistant-message",
                  coverage: "complete",
                  observed: 2,
                },
              ],
            },
          ],
        },
      ]).path,
      "utf-8"
    );

    assert.match(
      markdown,
      /\| plan \| subagent \| subagent-1 \| unknown \| [^|]* \| [^|]* \| claude-assistant-message \|/u
    );
    assert.doesNotMatch(markdown, /subagent-2/u);
  } finally {
    f.cleanup();
  }
});

test("reserve responder renders beside the failed target slot on the critical-path row", () => {
  const f = sessionFixture({ memory: true });

  try {
    const markdown = fs.readFileSync(
      writeDiagnosticsPair(f.session, [
        {
          outcome: "complete",
          phases: [],
          invocations: [],
          reviews: [],
          roundTiming: [
            {
              review: "review-0123456789abcdef",
              round: 1,
              slots: [
                {
                  slot: "codex[0]",
                  responder: "claude[0]",
                  attempts: [{ surface: "cli", startMs: 0, endMs: 30 }],
                },
                {
                  slot: "native[0]",
                  attempts: [{ surface: "cli", startMs: 0, endMs: 10 }],
                },
              ],
            },
          ],
        },
      ]).path,
      "utf-8"
    );

    assert.match(
      markdown,
      /\| review-0123456789abcdef \| 1 \| codex\[0\] → claude\[0\] \| <1s \| <1s \| <1s \| ✓ \|/u
    );
    assert.match(
      markdown,
      /\| review-0123456789abcdef \| 1 \| native\[0\] \| <1s \| <1s \| <1s \| — \|/u
    );
  } finally {
    f.cleanup();
  }
});

const TIMING_REVIEW = "review-0123456789abcdef";

/** The one round of `slots`, rendered once: its Markdown, its JSON and its efficiency span. */
const timedRound = (
  slots: NonNullable<RunFacts["roundTiming"]>[number]["slots"]
) => {
  const f = sessionFixture({ memory: true });

  try {
    const facts: RunFacts = {
      outcome: "complete",
      phases: [],
      invocations: [],
      reviews: [],
      roundTiming: [{ review: TIMING_REVIEW, round: 1, slots }],
    };

    const { path: markdown } = writeDiagnosticsPair(f.session, [facts]);

    const json: unknown = JSON.parse(
      fs.readFileSync(path.join(f.session, "diagnostics.json"), "utf-8")
    );

    const priced = pricedRunsOf([sanitizeFacts(facts)], undefined);

    return {
      markdown: fs.readFileSync(markdown, "utf-8"),
      json: isRecord(json) ? json : {},
      span: runEvidenceOf(
        defined(priced[0]),
        undefined,
        costCoverage(priced, undefined)
      ).criticalPath[0],
    };
  } finally {
    f.cleanup();
  }
};

const timingRows = (json: JsonObject) =>
  Array.isArray(json["roundTiming"])
    ? json["roundTiming"].filter(isRecord)
    : [];

const roundWall = (json: JsonObject) => {
  const health = json["reviewHealth"];

  const rows =
    isRecord(health) && Array.isArray(health["roundRows"])
      ? health["roundRows"]
      : [];

  return isRecord(rows[0]) ? rows[0] : {};
};

test("round timing marks a lower-bound critical slot and names each unmeasured slot's reason", () => {
  const { markdown, json, span } = timedRound([
    {
      slot: "codex[0]",
      attempts: [{ surface: "cli", startMs: 1000, endMs: 4000, outcome: "ok" }],
    },
    {
      slot: "claude[0]",
      attempts: [
        {
          surface: "cli",
          startMs: 1000,
          outcome: "timeout",
          wrapUp: true,
        },
      ],
    },
    {
      slot: "gemini[0]",
      attempts: [{ surface: "cli", startMs: 2000, outcome: "ok" }],
    },
    { slot: "agy[0]", attempts: [] },
    { slot: "native[0]", attempts: [{ surface: "native" }] },
  ]);

  const cell = (slot: string, ...cells: string[]) =>
    new RegExp(
      `\\| ${TIMING_REVIEW} \\| 1 \\| ${slot.replaceAll(/[[\]]/gu, "\\$&")} \\| ${cells.join(" \\| ")} \\|`,
      "u"
    );

  assert.match(
    markdown,
    cell("codex[0]", "<1s", "3s", "<1s", "✓ \\(lower bound\\)")
  );
  assert.match(markdown, cell("claude[0]", "—", "—", "—", "killed"));
  assert.match(markdown, cell("gemini[0]", "—", "—", "—", "no end"));
  assert.match(markdown, cell("agy[0]", "—", "—", "—", "not launched"));
  assert.match(
    markdown,
    cell("native[0]", "—", "—", "—", "native without timing")
  );
  assert.match(
    markdown,
    new RegExp(`\\| ${TIMING_REVIEW} \\| 1/1 \\| 3s \\(lower bound\\) \\|`, "u")
  );

  const rows = timingRows(json);

  assert.deepEqual(
    rows.map((row) => [
      row["slot"],
      row["critical"],
      row["lowerBound"],
      row["unmeasured"],
    ]),
    [
      ["codex[0]", true, true, { state: "notApplicable" }],
      ["claude[0]", false, false, { state: "value", value: "killed" }],
      ["gemini[0]", false, false, { state: "value", value: "no end" }],
      ["agy[0]", false, false, { state: "value", value: "not launched" }],
      [
        "native[0]",
        false,
        false,
        { state: "value", value: "native without timing" },
      ],
    ]
  );
  assert.deepEqual(roundWall(json)["wallMs"], { state: "exact", value: 3000 });
  assert.equal(roundWall(json)["lowerBound"], true);
  assert.deepEqual(span, {
    review: TIMING_REVIEW,
    round: 1,
    elapsedMs: null,
    finishingSlot: null,
  });
});

test("round timing measures a slot by its valid attempt and times a native slot from its subagent", () => {
  const { markdown, json, span } = timedRound([
    {
      slot: "codex[0]",
      attempts: [
        { surface: "cli", startMs: 1000, outcome: "timeout", wrapUp: true },
        { surface: "cli", startMs: 2000, endMs: 3000, outcome: "ok" },
      ],
    },
    {
      slot: "claude[0]",
      attempts: [
        { surface: "native" },
        { surface: "cli", startMs: 1000, endMs: 4000, outcome: "ok" },
      ],
    },
    {
      slot: "native[0]",
      attempts: [
        { surface: "native", startMs: 1000, endMs: 6000 },
        { surface: "native" },
      ],
    },
  ]);

  assert.doesNotMatch(markdown, /\(lower bound\)/u);
  assert.match(
    markdown,
    new RegExp(
      `\\| ${TIMING_REVIEW} \\| 1 \\| native\\[0\\] \\| <1s \\| 5s \\| <1s \\| ✓ \\|`,
      "u"
    )
  );
  assert.match(
    markdown,
    new RegExp(
      `\\| ${TIMING_REVIEW} \\| 1 \\| codex\\[0\\] \\| 1s \\| 1s \\| 3s \\| — \\|`,
      "u"
    )
  );

  assert.deepEqual(
    timingRows(json).map((row) => [
      row["slot"],
      row["critical"],
      row["slackMs"],
    ]),
    [
      ["codex[0]", false, { state: "exact", value: 3000 }],
      ["claude[0]", false, { state: "exact", value: 2000 }],
      ["native[0]", true, { state: "exact", value: 0 }],
    ]
  );
  assert.deepEqual(roundWall(json)["wallMs"], { state: "exact", value: 5000 });
  assert.equal(roundWall(json)["lowerBound"], false);
  assert.deepEqual(span, {
    review: TIMING_REVIEW,
    round: 1,
    elapsedMs: 5000,
    finishingSlot: "native[0]",
  });
});

test("a killed attempt keeps its outcome and wrap-up through the sanitize round trip", () => {
  const attempt = {
    surface: "cli",
    startMs: 5,
    outcome: "timeout",
    wrapUp: true,
  };

  const sanitized = sanitizeFacts({
    phases: [],
    reviews: [],
    invocations: [],
    roundTiming: [
      {
        review: TIMING_REVIEW,
        round: 1,
        slots: [
          {
            slot: "codex[0]",
            attempts: [
              attempt,
              { ...attempt, outcome: "Bad Value", wrapUp: 1 },
            ],
          },
        ],
      },
    ],
  });

  assert.deepEqual(sanitized.roundTiming?.[0]?.slots[0]?.attempts, [
    attempt,
    { surface: "cli", startMs: 5 },
  ]);
});

/** The reply value, which the result file at the reply `path` holds. */
const resultValue = (file: string | null) => {
  const value: unknown = JSON.parse(fs.readFileSync(defined(file), "utf-8"));

  assert.ok(isRecord(value));

  return value;
};

test("a design session render aggregates its completed increment sessions and warns on a missing one", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const skill = path.join(f.root, "skill");
    fs.mkdirSync(skill);
    f.deps.skillRoot = skill;
    f.artifact("mission.spec.md", "# Mission\n");
    f.artifact("mission.design.md", "# Design\n");
    fs.mkdirSync(path.join(f.root, "docs"));
    fs.writeFileSync(path.join(f.root, "docs", "done.md"), "done\n");

    await appendRecords(
      f.session,
      {
        kind: "bind",
        key: "bind",
        by: "tool",
        data: { spec: "mission.spec.md", design: "mission.design.md" },
      },
      f.deps
    );

    const complete = async (id: string, folder: string) => {
      await appendRecords(
        f.session,
        {
          kind: "increment",
          key: `increment:${id}:completed:1`,
          by: "orchestrator",
          data: {
            phase: "completed",
            increment: id,
            sessionDir: `.scratch/dispatch-skills/${folder}`,
            commit: "c".repeat(40),
            walkthrough: "docs/done.md",
          },
        },
        f.deps
      );
    };

    const incrementSession = (id: string, folder: string) => {
      const dir = path.join(f.root, ".scratch", "dispatch-skills", folder);
      fs.mkdirSync(dir, { recursive: true });
      createSessionDb(dir, {
        manifest: {
          schemaVersion: 1,
          folderName: folder,
          sessionId: id,
          safeSessionId: id,
          repositoryRoot: canonicalRepositoryRoot(f.root),
          increment: id,
        },
      });
    };

    incrementSession("I01", "20261023T0001Z-i01");
    incrementSession("I02", "20261023T0002Z-i02");
    await complete("I01", "20261023T0001Z-i01");
    await complete("I02", "20261023T0002Z-i02");
    await complete("I03", "20261023T0003Z-i03");

    // The result file at the reply `path` holds the reply value.
    const render = async () => {
      f.lines.length = 0;
      assert.equal(
        await main(["diagnostics", "render", "--session", f.session], f.deps),
        0
      );

      return f.output();
    };

    writeJson(path.join(skill, "config.jsonc"), { diagnostics: false });
    const off = await render();
    assert.equal(off.summary, "diagnostics off");
    assert.deepEqual(resultValue(off.path), { path: null });
    assert.equal(fs.existsSync(path.join(f.session, "diagnostics.md")), false);

    writeJson(path.join(skill, "config.jsonc"), { diagnostics: true });
    const on = await render();

    const report = fs.readFileSync(
      path.join(f.session, "diagnostics.md"),
      "utf-8"
    );

    assert.match(report, /- Runs: 3 ·/u);
    assert.deepEqual(resultValue(on.path)["warnings"], [
      "increment I03 session unreadable; omitted from report",
    ]);
    assert.match(on.summary, /increment I03 session unreadable/u);
  } finally {
    f.cleanup();
  }
});

test("a failed capture-row read leaves the render partial with one unreadable issue", async () => {
  const f = sessionFixture({ memory: true });

  try {
    const skill = path.join(f.root, "skill");
    fs.mkdirSync(skill);
    writeJson(path.join(skill, "config.jsonc"), { diagnostics: true });
    f.deps.skillRoot = skill;
    captureRuns(f.session, []);
    dropDocs(f.session);

    assert.equal(
      await main(["diagnostics", "render", "--session", f.session], f.deps),
      0
    );
    assert.match(
      fs.readFileSync(path.join(f.session, "diagnostics.md"), "utf-8"),
      /Collection health: partial/u
    );

    const { collection } = toolkitDiagnostics.sessionFacts(
      f.session,
      { records: [], lastSeq: 0 },
      "complete"
    );

    assert.equal(collection?.unreadable, 1);
    assert.equal(collection?.completed, 0);
  } finally {
    f.cleanup();
  }
});

test("Overview lists each zero-invocation phase without folding", () => {
  const f = sessionFixture({ memory: true });

  try {
    for (const [call, start, end, invocations] of [
      ["ledger-append", 1000, 2000, []],
      ["lint-run", 2000, 4000, []],
      [
        "check-run",
        4000,
        5000,
        [
          {
            attempt: 1,
            platform: "claude",
            model: "m",
            mode: "cli",
            surface: "cli",
            launched: true,
            outcome: "ok",
            usage: { input: 10, output: 5 },
          },
        ],
      ],
    ] as const) {
      writeCapture(
        f.session,
        `${call}.json`,
        captureBody(call, { start, end, invocations })
      );
    }

    const fold = { records: [], lastSeq: 0 };

    const facts = sessionFacts(f.session, fold, "complete", {
      manifest: readManifest(f.session),
      deps: f.deps,
    });

    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    const text = fs.readFileSync(
      writeDiagnosticsPair(f.session, [facts]).path,
      "utf-8"
    );

    const overviewSection = defined(
      defined(text.split("### Phases")[1]).split("</details>")[0]
    );

    assert.match(overviewSection, /\| implementation · check-run \|/u);
    assert.match(
      overviewSection,
      /\| implementation · ledger-append \| ok \| 1s \|/u
    );
    assert.match(
      overviewSection,
      /\| implementation · lint-run \| ok \| 2s \|/u
    );
    assert.match(overviewSection, /\| all phases \|/u);

    // Driver, Host, User wait columns omitted when no row has a value; Wall is kept
    const header = defined(
      overviewSection.split("\n").find((l) => l.startsWith("| Phase |"))
    );

    assert.ok(
      header.includes("| Wall |") &&
        !header.includes("| Driver |") &&
        !header.includes("| Host |") &&
        !header.includes("| User wait |"),
      header
    );
  } finally {
    f.cleanup();
  }
});

test("legend defines symbols and units, and empty Grounding is omitted", () => {
  const f = sessionFixture({ memory: true });

  try {
    const fold = { records: [], lastSeq: 0 };

    const facts = sessionFacts(f.session, fold, "complete", {
      manifest: readManifest(f.session),
      deps: f.deps,
    });

    // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
    const text = fs.readFileSync(
      writeDiagnosticsPair(f.session, [facts]).path,
      "utf-8"
    );

    assert.match(
      text,
      // NOTE: parity: diagnostics-render.ts emits this legend line that diagnostics-format.md defines.
      /`—` unavailable · `n\/a` not applicable · `≥` lower bound · `~` USD estimate/u
    );
    assert.match(text, /bars show cost-midpoint share/iu);
    assert.doesNotMatch(text, /### Grounding/u);
    assert.doesNotMatch(text, /Top findings:/u);
    assert.match(text, /## Findings\n\nNo findings\./u);
    assert.match(text, /<summary>Glossary & metric definitions<\/summary>/u);
    assert.doesNotMatch(text, /^Terms:$/mu);

    const overviewSection = defined(
      defined(text.split("### Phases")[1]).split("</details>")[0]
    );

    const table = overviewSection.split("\n").filter((l) => l.startsWith("|"));
    assert.equal(table[0], "| Phase | Outcome | Launches | Coverage | Cost |");
    assert.equal(table[1], "| --- | --- | ---: | ---: | ---: |");
  } finally {
    f.cleanup();
  }
});

test("round workload render reads each host session once and flags over-budget turns", async () => {
  // round host tokens come from the same single read of the host session, not a second round-window read
  {
    const f = sessionFixture({ memory: true });

    try {
      const skill = path.join(f.root, "skill");
      fs.mkdirSync(skill);
      f.deps.skillRoot = skill;
      fs.writeFileSync(
        path.join(skill, "config.local.jsonc"),
        '{"diagnostics":true}'
      );
      patchManifest(f.session, { createdAt: new Date(1000).toISOString() });

      const roundDir = path.join(
        f.session,
        ".state",
        "reviews",
        "plan-w",
        "round-1"
      );

      writeJson(path.join(roundDir, "round.json"), {
        round: 1,
        generation: 1,
        cap: 4,
        roster: [],
      });
      fs.mkdirSync(path.join(roundDir, "gen-1"), { recursive: true });

      const subject = crypto
        .createHash("sha256")
        .update(path.join(roundDir, "gen-1"))
        .digest("hex")
        .slice(0, 16);

      const label = crypto
        .createHash("sha256")
        .update(path.join(f.session, ".state", "reviews", "plan-w"))
        .digest("hex")
        .slice(0, 16);

      f.deps.orchestrator = { platform: "claude" };
      f.deps.env = { CLAUDE_CODE_SESSION_ID: "thread" };
      f.deps.clock = () => 4000;

      const line = Buffer.from(
        JSON.stringify({
          type: "assistant",
          timestamp: new Date(1550).toISOString(),
          message: {
            id: "one",
            model: "m",
            usage: { input_tokens: 12, output_tokens: 3 },
          },
        })
      );

      let reads = 0;
      f.deps.hostUsageFs = {
        list: (dir: string) => (dir.endsWith("projects") ? ["project"] : []),
        stat: () => ({ size: line.length, mtimeMs: 2000 }),
        read: () => {
          reads += 1;

          return line;
        },
        decompress: null,
        readDb: missingDb,
      };

      const writeRun = () => {
        writeCapture(
          f.session,
          "run.json",
          captureBody("review-run-plan", {
            start: 1500,
            end: 1600,
            invocations: [
              {
                subject,
                attempt: 1,
                platform: "claude",
                model: "m",
                surface: "cli",
                launched: true,
                outcome: "ok",
              },
            ],
          })
        );
      };

      assert.equal(
        await main(["diagnostics", "render", "--session", f.session], f.deps),
        0
      );
      assert.equal(reads, 1);
      assert.match(
        fs.readFileSync(path.join(f.session, "diagnostics.md"), "utf-8"),
        new RegExp(`\\| review-${label} \\| 1 \\| — \\| — \\|`, "u")
      );

      writeRun();
      f.lines.splice(0);
      assert.equal(
        await main(["diagnostics", "render", "--session", f.session], f.deps),
        0
      );
      assert.equal(reads, 2);
      assert.match(
        fs.readFileSync(path.join(f.session, "diagnostics.md"), "utf-8"),
        new RegExp(
          `\\| review-${label} \\| 1 \\| 1: review-run-plan 1 \\| 15 \\|`,
          "u"
        )
      );
    } finally {
      f.cleanup();
    }
  }

  // round turns: renders observed turns and flags only plan and design rounds over budget
  {
    const f = sessionFixture({ memory: true });

    try {
      // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
      const text = fs.readFileSync(
        writeDiagnosticsPair(f.session, [
          {
            outcome: "complete",
            phases: [],
            invocations: [],
            reviews: [],
            roundWorkload: [
              {
                review: "review-aaaaaaaaaaaaaaaa",
                kind: "plan",
                round: 1,
                calls: { total: 6, phases: [] },
                hostTurns: 26,
              },
              {
                review: "review-bbbbbbbbbbbbbbbb",
                kind: "design",
                round: 2,
                calls: { total: 6, phases: [] },
              },
              {
                review: "review-cccccccccccccccc",
                kind: "code",
                round: 3,
                calls: { total: 7, phases: [] },
                hostTurns: 30,
              },
            ],
          },
        ]).path,
        "utf-8"
      );

      for (const row of [
        "| review-aaaaaaaaaaaaaaaa | 1 | 6 | — |",
        "| review-bbbbbbbbbbbbbbbb | 2 | 6 | — |",
        "| review-cccccccccccccccc | 3 | 7 | — |",
      ]) {
        assert.ok(text.includes(row), row);
      }

      const budget = text
        .split("\n")
        .find((line) => line.startsWith("Advisory budget"));

      assert.equal(
        budget,
        "Advisory budget (lightweight fix review): <=10 toolkit calls, <=25 host turns; over: review-aaaaaaaaaaaaaaaa round 1"
      );
    } finally {
      f.cleanup();
    }
  }

  // round turns: renders code review workloads without the advisory budget
  {
    const f = sessionFixture({ memory: true });

    try {
      // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
      const text = fs.readFileSync(
        writeDiagnosticsPair(f.session, [
          {
            outcome: "complete",
            phases: [],
            invocations: [],
            reviews: [],
            roundWorkload: [
              {
                review: "review-cccccccccccccccc",
                kind: "code",
                round: 1,
                calls: { total: 7, phases: [] },
                hostTurns: 30,
              },
            ],
          },
        ]).path,
        "utf-8"
      );

      assert.match(text, /\| review-cccccccccccccccc \| 1 \| 7 \| — \|/u);
      assert.doesNotMatch(text, /Advisory budget per round/u);
    } finally {
      f.cleanup();
    }
  }
});

test("reports linked restart work and unavailable coverage beside retry metrics", () => {
  const ref = "01234567-89ab-4def-8123-0123456789ab";

  const facts = {
    phases: [],
    invocations: [],
    reviews: [],
    recoverySelections: [
      {
        ref,
        review: "code-integration" as const,
        targetHash: "a".repeat(64),
        round: 2,
        generation: 1,
      },
    ],
    recoveryExecutions: [{ ref, reused: 1, unresolved: 0 }],
  };

  // oxlint-disable-next-line eslint/no-shadow -- local fixture binding intentionally mirrors shared name
  const { text } = renderDiagnostics([facts]);
  assert.match(text, /Explicit review recovery/u);
  assert.match(
    text,
    /Code integration R2.*reused 1.*launched uncollected.*unresolved 0/u
  );
  assert.match(
    renderDiagnostics([{ ...facts, recoveryExecutions: [] }]).text,
    /Execution uncollected/u
  );
});

// SECTION: Rounds past cap

const pastCapReview = "review-1234567890abcdef";

const pastCapLines = (report: string) =>
  report.split("\n").filter((line) => line.startsWith("- Rounds past cap:"));

const pastCapRow = (
  round: number,
  extra: { cap?: number; cause?: RoundCausePrimary } = {}
) => ({
  phase: pastCapReview,
  round,
  accepted: 0,
  rejected: 0,
  ...extra,
});

const pastCapRun = (cause: "failed" | "clean") => ({
  phases: [],
  invocations: [],
  reviews: [pastCapRow(1, { cap: 1 }), pastCapRow(2, { cap: 1, cause })],
});

const pastCapCause = (cause: unknown) => ({ ...pastCapRow(2), cause });

const subjectKey = (index: number) =>
  `review-${index.toString(16).padStart(16, "0")}`;

test("the rounds-past-cap bullet survives the review-health row fold", () => {
  // 30 reviews of 100 rounds exceed the report cap, so the health rows fold.
  const keys = Array.from({ length: 30 }, (_, i) => subjectKey(i));

  const { text: report } = renderDiagnostics([
    {
      phases: [],
      invocations: [],
      reviews: [
        {
          phase: defined(keys[0]),
          round: 99,
          accepted: 1,
          rejected: 0,
          cause: "recurring",
        },
      ],
      roundTiming: keys.flatMap((review) =>
        Array.from({ length: 100 }, (_, i) => ({
          review,
          round: i + 1,
          cap: 98,
          slots: [
            { slot: "codex[0]", attempts: [{ startMs: 0, endMs: 1000 }] },
          ],
        }))
      ),
    },
  ]);

  assert.match(report, /\d+ review round rows omitted\./u);
  assert.doesNotMatch(report, /\| review-000000000000001d \| 100\/100 \|/u);

  // The bullets stop at the list cap of eight lines, then print the omitted count of the other twenty-two.
  const bullets = pastCapLines(report);
  assert.equal(bullets.length, 9);
  assert.equal(
    bullets[0],
    "- Rounds past cap: review-0000000000000000 (cap 98): R99 recurring, R100 unrecorded"
  );
  assert.equal(
    bullets[7],
    "- Rounds past cap: review-0000000000000007 (cap 98): R99 unrecorded, R100 unrecorded"
  );
  assert.equal(bullets[8], "- Rounds past cap: +22 omitted at the list cap");
});

test("no rounds-past-cap bullet without a recorded cap or a round above it", () => {
  for (const reviews of [
    [pastCapRow(1), pastCapRow(2), pastCapRow(3)],
    [1, 2, 3].map((round) => pastCapRow(round, { cap: 3 })),
  ]) {
    const { text: report } = renderDiagnostics([
      { phases: [], invocations: [], reviews },
    ]);

    assert.match(report, /## Review health/u);
    assert.doesNotMatch(report, /Rounds past cap/u);
  }
});

test("a multi-run report prefixes each rounds-past-cap bullet with its run number", () => {
  assert.deepEqual(
    pastCapLines(
      renderDiagnostics([pastCapRun("failed"), pastCapRun("clean")]).text
    ),
    [
      "- Rounds past cap: run 1 review-1234567890abcdef (cap 1): R2 failed",
      "- Rounds past cap: run 2 review-1234567890abcdef (cap 1): R2 clean",
    ]
  );
});

test("the diagnostics allow-list keeps only known round causes and positive in-range caps", () => {
  const kept = sanitizeFacts({
    phases: [],
    invocations: [],
    reviews: [
      pastCapCause("fix-induced"),
      pastCapCause("unknown-origin"),
      pastCapCause("bogus"),
      pastCapCause({ primary: "recurring" }),
      pastCapCause(undefined),
    ],
  }).reviews.map((review) => review.cause);

  assert.deepEqual(kept, [
    "fix-induced",
    "unknown-origin",
    undefined,
    undefined,
    undefined,
  ]);

  const caps = sanitizeFacts({
    phases: [],
    invocations: [],
    reviews: [],
    roundTiming: [3, 0, -1, 1.5, 1001, "2"].map((cap, i) => ({
      review: pastCapReview,
      round: i + 1,
      cap,
      slots: [],
    })),
  }).roundTiming?.map((timing) => timing.cap);

  assert.deepEqual(caps, [
    3,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
});

// SECTION: Review choices

const choiceEntry = (
  extra: {
    phase?: string;
    proposed?: number;
    alternative?: number;
    stepBacks?: ReviewChoiceFacts["stepBacks"];
  } = {}
) => ({
  phase: pastCapReview,
  proposed: 0,
  alternative: 0,
  stepBacks: [],
  ...extra,
});

const choiceRun = (proposed: number) => ({
  phases: [],
  invocations: [],
  reviews: [pastCapRow(1)],
  reviewChoices: [choiceEntry({ proposed })],
});

const choiceLines = (report: string) =>
  report
    .split("\n")
    .filter((line) => /^- (?:Fix choices|Step-backs):/u.test(line));

test("review health lists fix-choice counts and each step-back in ledger order per review", () => {
  const { text: report } = renderDiagnostics([
    {
      phases: [],
      invocations: [],
      reviews: [pastCapRow(1), pastCapRow(2)],
      reviewChoices: [
        choiceEntry({
          proposed: 3,
          alternative: 1,
          stepBacks: [
            { round: 2, outcome: "patch" },
            { round: 2, outcome: "patch" },
            { round: 3, outcome: "rewrite" },
          ],
        }),
      ],
    },
  ]);

  assert.deepEqual(choiceLines(report), [
    "- Fix choices: review-1234567890abcdef: 3 proposed, 1 alternative",
    "- Step-backs: review-1234567890abcdef: R2 patch, R2 patch, R3 rewrite",
  ]);
  assert.match(report, /\| review-1234567890abcdef \| 2\/2 \|/u);
});

test("review health omits the part of a review-choice entry that has nothing to show", () => {
  const linesOf = (entry: ReturnType<typeof choiceEntry>) =>
    choiceLines(
      renderDiagnostics([
        {
          phases: [],
          invocations: [],
          reviews: [pastCapRow(1)],
          reviewChoices: [entry],
        },
      ]).text
    );

  assert.deepEqual(linesOf(choiceEntry({ proposed: 2 })), [
    "- Fix choices: review-1234567890abcdef: 2 proposed, 0 alternative",
  ]);
  assert.deepEqual(
    linesOf(choiceEntry({ stepBacks: [{ round: 4, outcome: "user" }] })),
    ["- Step-backs: review-1234567890abcdef: R4 user"]
  );
});

test("review health renders for a run whose only review fact is a review-choice entry", () => {
  const { text: report } = renderDiagnostics([
    {
      phases: [],
      invocations: [],
      reviews: [],
      reviewChoices: [
        choiceEntry({
          alternative: 1,
          stepBacks: [{ round: 2, outcome: "re-author" }],
        }),
      ],
    },
  ]);

  const [health = ""] = defined(report.split("## Review health")[1]).split(
    "\n## "
  );

  assert.deepEqual(choiceLines(health), [
    "- Fix choices: review-1234567890abcdef: 0 proposed, 1 alternative",
    "- Step-backs: review-1234567890abcdef: R2 re-author",
  ]);
  assert.doesNotMatch(health, /\| Review \|/u);
});

test("review health renders as before when no review has a fix choice or step-back", () => {
  const base = {
    phases: [],
    invocations: [],
    reviews: [pastCapRow(1, { cap: 1 }), pastCapRow(2, { cap: 1 })],
  };

  const plain = renderDiagnostics([base]).text;

  assert.equal(renderDiagnostics([{ ...base, reviewChoices: [] }]).text, plain);
  assert.deepEqual(choiceLines(plain), []);
  assert.doesNotMatch(
    renderDiagnostics([{ phases: [], invocations: [], reviews: [] }]).text,
    /## Review health/u
  );
});

test("a multi-run report prefixes each review-choice line with its run number", () => {
  assert.deepEqual(
    choiceLines(renderDiagnostics([choiceRun(1), choiceRun(2)]).text),
    [
      "- Fix choices: run 1 review-1234567890abcdef: 1 proposed, 0 alternative",
      "- Fix choices: run 2 review-1234567890abcdef: 2 proposed, 0 alternative",
    ]
  );
});

test("the diagnostics allow-list keeps review choices with four known fields and drops invalid parts and empty entries", () => {
  const kept = sanitizeFacts({
    phases: [],
    invocations: [],
    reviews: [],
    reviewChoices: [
      {
        phase: pastCapReview,
        proposed: 3,
        alternative: 1,
        stepBacks: [
          { round: 2, outcome: "patch" },
          { round: 0, outcome: "patch" },
          { round: 3, outcome: "bogus" },
          { round: 4, outcome: "user", extra: "x" },
        ],
        extra: "x",
      },
      { phase: pastCapReview, proposed: -1, alternative: "2", stepBacks: "x" },
      {
        phase: "/home/user/review",
        proposed: 1,
        alternative: 1,
        stepBacks: [],
      },
    ],
  }).reviewChoices;

  assert.deepEqual(kept, [
    {
      phase: pastCapReview,
      proposed: 3,
      alternative: 1,
      stepBacks: [
        { round: 2, outcome: "patch" },
        { round: 4, outcome: "user" },
      ],
    },
  ]);
});

const verificationRow = (stage: HostStage, input: number) => ({
  stage,
  role: "host" as const,
  model: "m",
  effort: null,
  input,
  output: 1,
});

const verificationRun = (
  verification?: NonNullable<RunFacts["verification"]>
): RunFacts => ({
  outcome: "complete",
  phases: [],
  invocations: [],
  reviews: [],
  ...(verification && { verification }),
});

test("verification stage renders its stage row between implementation and code review and one aggregate line", () => {
  const { text: report } = renderDiagnostics([
    {
      ...verificationRun({ cycles: 2, durationMs: 849_000, verifiers: 2 }),
      hostUsages: [
        {
          platform: "claude",
          rows: [
            verificationRow("code review", 300),
            verificationRow("verification", 200),
            verificationRow("implementation", 100),
          ],
        },
      ],
    },
  ]);

  const stageTable = report.slice(report.indexOf("### Spend & Turns by Stage"));

  const order = ["implementation", "verification", "code review"].map((name) =>
    stageTable.indexOf(`| ${name} |`)
  );

  assert.ok(
    order.every((at) => at > 0),
    stageTable
  );
  assert.deepEqual(
    order,
    order.toSorted((a, b) => a - b)
  );
  assert.ok(
    report.indexOf("- Verification: 2 cycles · 14m 9s · 2 reports returned\n") >
      report.indexOf("### Spend & Turns by Stage")
  );
});

test("verification stage aggregate line renders without host usage, sums runs and names untimed cycles", () => {
  const { text: report } = renderDiagnostics([
    verificationRun({ cycles: 1, durationMs: 60_000, verifiers: 1 }),
    verificationRun({
      cycles: 2,
      durationMs: 120_000,
      verifiers: 1,
      untimed: 1,
    }),
  ]);

  assert.ok(
    report.includes(
      "- Verification: 3 cycles · 3m 0s · 2 reports returned (1 without a recorded start)\n"
    ),
    report
  );
  assert.equal(
    renderDiagnostics([verificationRun()]).text.includes("- Verification:"),
    false
  );
});

// SECTION: Diagnostics JSON write

const jsonWriteFixture = () => {
  const f = sessionFixture({ memory: true });
  const skill = path.join(f.root, "skill");

  fs.mkdirSync(skill);
  f.deps.skillRoot = skill;
  writeJson(path.join(skill, "config.jsonc"), { diagnostics: true });

  return f;
};

const renderedJsonPath = (session: string) =>
  path.join(session, "diagnostics.json");

// The warning lives in the result file that the output names, not in the summary line.
const jsonWarningOf = (f: ReturnType<typeof jsonWriteFixture>) =>
  defined(
    readJson(defined(f.output().path), withFields({ warning: optional(text) }))
      .warning
  );

test("json write: each render writes diagnostics.json beside diagnostics.md from the same render", async () => {
  const f = jsonWriteFixture();

  try {
    assert.equal(
      await main(["diagnostics", "render", "--session", f.session], f.deps),
      0
    );

    const json = readJson(
      renderedJsonPath(f.session),
      withFields({ schemaVersion: numeric })
    );

    assert.equal(json.schemaVersion, 5);
    assert.equal(fs.existsSync(path.join(f.session, "diagnostics.md")), true);
  } finally {
    f.cleanup();
  }
});

test("json write: an earlier diagnostics.json that cannot be removed fails the render and keeps the earlier pair", async () => {
  const f = jsonWriteFixture();

  try {
    const report = path.join(f.session, "diagnostics.md");

    fs.writeFileSync(report, "older report\n");
    fs.mkdirSync(renderedJsonPath(f.session));
    assert.equal(
      await main(["diagnostics", "render", "--session", f.session], f.deps),
      4
    );
    assert.equal(f.output().reason, "diagnostics-failed");
    assert.equal(fs.readFileSync(report, "utf-8"), "older report\n");
  } finally {
    f.cleanup();
  }
});

test("json write: a report write failure leaves no diagnostics.json", async (t) => {
  const f = jsonWriteFixture();

  try {
    const report = path.join(f.session, "diagnostics.md");
    const rename = fs.renameSync;

    fs.writeFileSync(report, "older report\n");
    fs.writeFileSync(renderedJsonPath(f.session), '{"schemaVersion":1}\n');
    // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
    t.mock.method(fs, "renameSync", ((from: fs.PathLike, to: fs.PathLike) => {
      if (String(to) === report) {
        throw new Error("rename failure");
      }

      rename(from, to);
    }) as typeof fs.renameSync);

    assert.equal(
      await main(["diagnostics", "render", "--session", f.session], f.deps),
      4
    );
    assert.equal(fs.existsSync(renderedJsonPath(f.session)), false);
    assert.equal(fs.readFileSync(report, "utf-8"), "older report\n");
  } finally {
    t.mock.restoreAll();
    f.cleanup();
  }
});

test("json write: a JSON write failure keeps the new report, writes no JSON and warns with exit 0", async (t) => {
  const f = jsonWriteFixture();

  try {
    const rename = fs.renameSync;

    // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
    t.mock.method(fs, "renameSync", ((from: fs.PathLike, to: fs.PathLike) => {
      if (String(to) === renderedJsonPath(f.session)) {
        throw new Error("rename failure");
      }

      rename(from, to);
    }) as typeof fs.renameSync);

    assert.equal(
      await main(["diagnostics", "render", "--session", f.session], f.deps),
      0
    );
    const warning = jsonWarningOf(f);

    assert.equal(fs.existsSync(renderedJsonPath(f.session)), false);
    assert.match(
      fs.readFileSync(path.join(f.session, "diagnostics.md"), "utf-8"),
      /^# Dispatch diagnostics/u
    );
    // A plain Error carries no code, so the JSON part names the fallback code; a retro warning, when present, follows it.
    const [jsonPart] = warning.split("; ");

    assert.equal(jsonPart, "diagnostics.json not written (error)");
    assert.equal(defined(jsonPart).includes(f.session), false);
  } finally {
    t.mock.restoreAll();
    f.cleanup();
  }
});

test("json write: the JSON warning comes first and the retro warning follows it whole", async (t) => {
  const f = jsonWriteFixture();

  try {
    const rename = fs.renameSync;

    fs.mkdirSync(path.join(f.session, ".state"), { recursive: true });
    fs.writeFileSync(path.join(f.session, ".state", "retro.json"), "{bad");
    // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture establishes this shape before the assertion
    t.mock.method(fs, "renameSync", ((from: fs.PathLike, to: fs.PathLike) => {
      if (String(to) === renderedJsonPath(f.session)) {
        throw new Error("rename failure");
      }

      rename(from, to);
    }) as typeof fs.renameSync);

    assert.equal(
      await main(["diagnostics", "render", "--session", f.session], f.deps),
      0
    );
    const retro = toolkitDiagnostics.retroWarning(f.session);

    assert.ok(retro !== undefined && retro !== "");
    assert.equal(
      jsonWarningOf(f),
      `diagnostics.json not written (error); ${retro}`
    );
  } finally {
    t.mock.restoreAll();
    f.cleanup();
  }
});

test("json write: a re-render after an interrupted write repairs the pair", async () => {
  const f = jsonWriteFixture();

  try {
    fs.writeFileSync(path.join(f.session, "diagnostics.md"), "older report\n");
    assert.equal(
      await main(["diagnostics", "render", "--session", f.session], f.deps),
      0
    );
    assert.equal(
      readJson(
        renderedJsonPath(f.session),
        withFields({ schemaVersion: numeric })
      ).schemaVersion,
      5
    );
  } finally {
    f.cleanup();
  }
});

test("json write: the disabled path writes and removes no diagnostics.json", async () => {
  const f = jsonWriteFixture();

  try {
    writeJson(path.join(f.root, "skill", "config.jsonc"), {
      diagnostics: false,
    });
    fs.writeFileSync(renderedJsonPath(f.session), "keep\n");
    assert.equal(
      await main(["diagnostics", "render", "--session", f.session], f.deps),
      0
    );
    assert.equal(
      fs.readFileSync(renderedJsonPath(f.session), "utf-8"),
      "keep\n"
    );
  } finally {
    f.cleanup();
  }
});

test("json write: the pair writer's JSON holds no canary string", () => {
  const f = jsonWriteFixture();

  try {
    // The canary strings sit in facts that the report never prints, so the written JSON must not carry them.
    // The extra raw fields arrive through a spread, which skips the excess-property check the report types impose.
    const canaryInvocationExtras = {
      resume: "resume-canary",
      sessionId: "canary-session",
      stdoutPath: "C:/canary/out",
    };

    const canaryInvocation: InvocationFacts = {
      phase: "review",
      platform: "codex",
      model: "gpt-6-sol",
      surface: "cli",
      launched: true,
      outcome: "ok",
      ...canaryInvocationExtras,
    };

    const canaryExtras = {
      objective: "objective-canary",
      argument: "argument-canary",
      sessionPath: "C:/sessions/canary",
      pins: "/home/canary",
    };

    const canaryRun: RunFacts = {
      phases: [
        {
          key: "review",
          name: "canary phase",
          outcome: "complete",
          wallMs: 1000,
        },
      ],
      invocations: [canaryInvocation],
      reviews: [],
      ...canaryExtras,
    };

    toolkitDiagnostics.writeDiagnosticsPair(f.session, [canaryRun], undefined);

    const written = fs.readFileSync(renderedJsonPath(f.session), "utf-8");

    assert.equal(
      parseJson(written, withFields({ schemaVersion: numeric })).schemaVersion,
      5
    );
    assert.equal(written.includes("canary"), false);
  } finally {
    f.cleanup();
  }
});

test("reconcile: a failed check warns in both files and the pair still writes", () => {
  const f = jsonWriteFixture();

  try {
    const key = "review-0123456789abcdef/1/g1/R1-F001";

    // The yield fold holds no row for the finding, so the findings files and the yield rows disagree.
    const run: RunFacts = {
      phases: [{ key: "review", name: "review", outcome: "complete" }],
      invocations: [],
      reviews: [],
      reviewYield: {
        rows: [],
        issues: [{ key, canonical: key, severity: "MUST", rows: [] }],
      },
      yieldIssues: { distinct: 1, unresolved: 0 },
    };

    const written = toolkitDiagnostics.writeDiagnosticsPair(
      f.session,
      [run],
      undefined
    );

    const warning = "- Coverage warning: reconcile yield-total: 1 != 0";
    const json = fs.readFileSync(renderedJsonPath(f.session), "utf-8");

    assert.ok(fs.readFileSync(written.path, "utf-8").includes(warning));
    assert.ok(json.includes(JSON.stringify(warning)));
    assert.ok(
      json.includes('{"check":"yield-total","passed":false,"values":[1,0]}')
    );
  } finally {
    f.cleanup();
  }
});

// SECTION: host sessions across one Dispatch session

const HOME = "/home";
const SESSION_CREATED = 1000;

const claudeTranscript = (id: string) =>
  `${HOME}/.claude/projects/p/${id}.jsonl`;

const claudeSubagent = (id: string) =>
  `${HOME}/.claude/projects/p/${id}/subagents/agent-1.jsonl`;

const agyTranscript = (id: string) =>
  `${HOME}/.gemini/antigravity/brain/${id}/.system_generated/logs/transcript.jsonl`;

const assistantLine = (id: string, at: number, input: number, output: number) =>
  JSON.stringify({
    type: "assistant",
    timestamp: new Date(at).toISOString(),
    message: {
      id,
      model: "m",
      usage: { input_tokens: input, output_tokens: output },
    },
  });

const userLine = (at: number) =>
  JSON.stringify({
    type: "user",
    timestamp: new Date(at).toISOString(),
    message: { role: "user", content: "go" },
  });

interface CaptureSpec {
  name: string;
  host?: PlatformId;
  /** The raw host id this capture records. */
  hostId?: string;
  /** The raw id whose hash this capture records without the id, as captures written before id tracking do. */
  hashOf?: string;
  start: number;
  end?: number;
  /** The review this capture ran a round of. */
  review?: string;
}

// A review round of one generation, and the subject its captures name.
const reviewRoundSubject = (session: string, review: string) => {
  const roundDir = path.join(session, ".state", "reviews", review, "round-1");

  writeJson(path.join(roundDir, "round.json"), {
    round: 1,
    generation: 1,
    cap: 4,
    roster: [],
  });
  fs.mkdirSync(path.join(roundDir, "gen-1"), { recursive: true });

  return crypto
    .createHash("sha256")
    .update(path.join(roundDir, "gen-1"))
    .digest("hex")
    .slice(0, 16);
};

/** Renders one Dispatch session whose captures come from the given host sessions, over fake host transcripts. */
const renderHostSessions = (
  spec: {
    transcripts: Record<string, string>;
    captures: CaptureSpec[];
    env?: Record<string, string>;
    platform?: PlatformId | null;
    clock?: number;
  },
  check: (run: {
    facts: RunFacts;
    session: string;
    reads: readonly string[];
  }) => void
) => {
  const f = sessionFixture({ memory: true });

  try {
    for (const capture of spec.captures) {
      const subject =
        capture.review === undefined
          ? undefined
          : reviewRoundSubject(f.session, capture.review);

      writeCapture(
        f.session,
        `${capture.name}.json`,
        captureBody(subject === undefined ? "lint-run" : "review-run-plan", {
          start: capture.start,
          end: capture.end,
          ...(capture.host !== undefined && { host: capture.host }),
          ...(capture.host !== undefined &&
            capture.hostId !== undefined && {
              hostId: capture.hostId,
              hostThread: hostThreadOf(capture.host, capture.hostId, f.session),
            }),
          ...(capture.host !== undefined &&
            capture.hashOf !== undefined && {
              hostThread: hostThreadOf(capture.host, capture.hashOf, f.session),
            }),
          invocations:
            subject === undefined
              ? []
              : [
                  {
                    subject,
                    attempt: 1,
                    platform: "claude",
                    model: "m",
                    surface: "cli",
                    launched: true,
                    outcome: "ok",
                  },
                ],
        })
      );
    }

    const hostFs = usageFs(spec.transcripts);
    const platform = spec.platform === undefined ? "claude" : spec.platform;

    const deps = {
      ...f.deps,
      clock: () => spec.clock ?? 9000,
      orchestrator: platform === null ? null : { platform, model: "m" },
      env: { HOME, USERPROFILE: HOME, ...spec.env },
      hostUsageFs: hostFs,
    };

    const facts = sessionFacts(
      f.session,
      { records: [], lastSeq: 0 },
      "complete",
      {
        manifest: {
          ...readManifest(f.session),
          createdAt: new Date(SESSION_CREATED).toISOString(),
        },
        deps,
      }
    );

    check({ facts, session: f.session, reads: hostFs.reads });
  } finally {
    f.cleanup();
  }
};

const tokensOf = (
  usage:
    | { rows: { role: string; input: number; output: number }[] }
    | undefined,
  role: "host" | "subagent"
) =>
  defined(usage)
    .rows.filter((row) => row.role === role)
    .reduce((sum, row) => sum + row.input + row.output, 0);

const agyHostModel = (facts: RunFacts) =>
  (facts.hostUsages ?? [])
    .find((usage) => usage.platform === "agy")
    ?.rows.find((row) => row.role === "host")?.model;

const hostLabels = (facts: RunFacts) =>
  (facts.hostUsages ?? []).flatMap((usage) =>
    (usage.responses ?? []).map((response) => response.agent)
  );

// Earlier session: plan work, last capture ends at 2100. Later session: renders at 9000 and last captured at 5100.
const EARLIER = "earlier-session";
const LATER = "later-session";

const twoSessionTranscripts = () => ({
  [claudeTranscript(EARLIER)]: [
    userLine(1100),
    assistantLine("e1", 1500, 10, 1),
    assistantLine("e2", 2050, 20, 2),
    userLine(3000),
    assistantLine("e3", 3000, 400, 40),
  ].join("\n"),
  [claudeSubagent(EARLIER)]: [
    assistantLine("es1", 1800, 5, 1),
    assistantLine("es2", 3000, 900, 90),
  ].join("\n"),
  [claudeTranscript(LATER)]: [
    userLine(3400),
    assistantLine("l1", 3500, 100, 10),
    assistantLine("l2", 5050, 200, 20),
    assistantLine("l3", 7000, 300, 30),
    userLine(7100),
  ].join("\n"),
  [claudeSubagent(LATER)]: assistantLine("ls1", 5060, 7, 1),
});

const earlierCapture: CaptureSpec = {
  name: "earlier",
  host: "claude",
  hostId: EARLIER,
  start: 2000,
  end: 2100,
};

const twoSessionCaptures: CaptureSpec[] = [
  earlierCapture,
  { name: "later", host: "claude", hostId: LATER, start: 5000, end: 5100 },
];

test("diagnostics render reads every host session once and sums their windows", () => {
  renderHostSessions(
    {
      transcripts: twoSessionTranscripts(),
      captures: twoSessionCaptures,
      env: { CLAUDE_CODE_SESSION_ID: LATER },
    },
    ({ facts, reads }) => {
      const [rendering, earlier] = facts.hostUsages ?? [];

      // The rendering session counts to render time; the earlier one stops at its last capture.
      assert.deepEqual(
        [tokensOf(rendering, "host"), tokensOf(earlier, "host")],
        [660, 33]
      );
      assert.deepEqual(
        [tokensOf(rendering, "subagent"), tokensOf(earlier, "subagent")],
        [8, 6]
      );
      assert.deepEqual([rendering?.userTurns, earlier?.userTurns], [2, 1]);
      assert.deepEqual(
        [rendering?.subagentCount, earlier?.subagentCount],
        [1, 1]
      );

      for (const id of [EARLIER, LATER]) {
        assert.equal(
          reads.filter((file) => file.endsWith(`${id}.jsonl`)).length,
          1
        );
      }

      const labels = hostLabels(facts);
      assert.ok(labels.length >= 4);
      assert.equal(new Set(labels).size, labels.length);
      assert.equal(facts.unreadHostSessions, undefined);

      const report = renderDiagnostics([facts]).text;
      assert.match(report, /- Turns: User 3 /u);
      assert.ok(!report.includes("other host threads unmeasured"));
      assert.ok(!report.includes("- Host warning"));
      assert.ok(!report.includes("host sessions unread"));
    }
  );
});

test("diagnostics render reads every host session outside any host and counts a capture with no end to its start", () => {
  renderHostSessions(
    {
      transcripts: {
        [claudeTranscript(EARLIER)]: [
          assistantLine("a", 1999, 10, 1),
          assistantLine("b", 2001, 20, 2),
        ].join("\n"),
      },
      captures: [
        { name: "open", host: "claude", hostId: EARLIER, start: 2000 },
      ],
      env: {},
    },
    ({ facts }) => {
      assert.equal(facts.hostUsages?.length, 1);
      assert.equal(tokensOf(facts.hostUsages?.[0], "host"), 11);
      assert.equal(facts.hostUsages?.[0]?.unavailable, undefined);
    }
  );
});

test("diagnostics render reads every host session and counts hash-only threads as one unread session", () => {
  renderHostSessions(
    {
      transcripts: twoSessionTranscripts(),
      captures: [
        earlierCapture,
        ...[3000, 3200, 3400].map((start, i): CaptureSpec => ({
          name: `legacy-${i}`,
          host: "claude",
          hashOf: "lost-session",
          start,
          end: start + 50,
        })),
      ],
      env: {},
    },
    ({ facts }) => {
      // No rendering session id: no rendering record and no `no host id` reason beside the captured sessions.
      assert.deepEqual(
        (facts.hostUsages ?? []).map((usage) => usage.unavailable),
        [undefined, "host id not captured"]
      );
      assert.equal(tokensOf(facts.hostUsages?.[0], "host"), 33);
      assert.equal(facts.unreadHostSessions, 1);

      const report = renderDiagnostics([facts]).text;
      assert.match(report, /host sessions unread 1/u);
      assert.match(report, /- Turns: User ≥1 /u);
      assert.match(report, /- Subagents: ≥1 /u);
    }
  );
});

test("diagnostics render reads every host session and marks a missing transcript between two readable ones", () => {
  const MISSING = "missing-session";
  const transcripts = twoSessionTranscripts();

  renderHostSessions(
    {
      transcripts: {
        ...transcripts,
        [claudeTranscript("third-session")]: [
          assistantLine("t1", 6050, 50, 5),
        ].join("\n"),
        [claudeSubagent("third-session")]: assistantLine("ts1", 6060, 4, 1),
      },
      captures: [
        earlierCapture,
        {
          name: "missing",
          host: "claude",
          hostId: MISSING,
          start: 3000,
          end: 3100,
          review: "plan-m",
        },
        {
          name: "third",
          host: "claude",
          hostId: "third-session",
          start: 6000,
          end: 6100,
          review: "plan-t",
        },
      ],
      env: { CLAUDE_CODE_SESSION_ID: EARLIER },
    },
    ({ facts, session }) => {
      assert.deepEqual(
        (facts.hostUsages ?? []).map((usage) => usage.unavailable),
        [undefined, "host id file missing", undefined]
      );
      assert.equal(facts.unreadHostSessions, 1);

      const labels = hostLabels(facts);
      assert.equal(new Set(labels).size, labels.length);
      assert.ok((facts.hostUsages?.[2]?.responses ?? []).length > 0);

      const [missing, third] = facts.roundWorkload ?? [];
      assert.equal(missing?.hostTokens, undefined);
      assert.equal(third?.hostTokens, 55);

      const written = writeDiagnosticsPair(session, [facts]);
      const report = fs.readFileSync(written.path, "utf-8");
      assert.match(report, /host sessions unread 1/u);
      assert.match(report, /\| review-[0-9a-f]{16} \| 1 \| [^|]+ \| — \|/u);
    }
  );
});

test("diagnostics render reads every host session without pricing another session's transcript from the rendering host's model", () => {
  const AGY = "agy-session";

  const transcripts = {
    [agyTranscript(AGY)]: lines({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      created_at: new Date(2000).toISOString(),
      input_tokens: 30,
      output_tokens: 3,
    }),
  };

  const captures: CaptureSpec[] = [
    { name: "agy", host: "agy", hostId: AGY, start: 2000, end: 2100 },
  ];

  // The agy session renders itself: its own model variable names the model.
  renderHostSessions(
    {
      transcripts,
      captures,
      platform: "agy",
      env: {
        ANTIGRAVITY_MODEL: "gemini-4-argon",
        ANTIGRAVITY_CONVERSATION_ID: AGY,
      },
    },
    ({ facts }) => {
      assert.equal(agyHostModel(facts), "gemini-4-argon");
    }
  );

  // A claude host renders it: the claude host's agy model variable never prices the agy transcript.
  renderHostSessions(
    {
      transcripts,
      captures,
      env: { ANTIGRAVITY_MODEL: "gemini-4-argon" },
    },
    ({ facts }) => {
      assert.equal(agyHostModel(facts), "unknown");
    }
  );
});

test("round host tokens come from the round's host session", () => {
  const rounds = [
    { review: "plan-a", host: EARLIER, start: 2000 },
    { review: "plan-b", host: EARLIER, start: 6000 },
    { review: "plan-c", host: LATER, start: 8000 },
  ];

  renderHostSessions(
    {
      transcripts: {
        [claudeTranscript(EARLIER)]: [
          assistantLine("e1", 2050, 12, 3),
          assistantLine("e2", 6060, 40, 4),
        ].join("\n"),
        [claudeTranscript(LATER)]: [
          assistantLine("l1", 6060, 50, 5),
          assistantLine("l2", 8050, 22, 4),
        ].join("\n"),
      },
      captures: [
        {
          name: "plan-a",
          host: "claude",
          hostId: EARLIER,
          start: 2000,
          end: 2100,
          review: "plan-a",
        },
        {
          name: "plan-b",
          host: "claude",
          hostId: EARLIER,
          start: 6000,
          end: 6100,
          review: "plan-b",
        },
        // A capture of the other session inside the second round's window: the round spans two sessions.
        {
          name: "lint",
          host: "claude",
          hostId: LATER,
          start: 6050,
          end: 6080,
        },
        // Written before host ids were recorded: only the hash of the rendering session's id.
        {
          name: "plan-c",
          host: "claude",
          hashOf: LATER,
          start: rounds[2]?.start ?? 0,
          end: 8100,
          review: "plan-c",
        },
      ],
      env: { CLAUDE_CODE_SESSION_ID: LATER },
    },
    ({ facts }) => {
      const [first, spanning, legacy] = facts.roundWorkload ?? [];
      assert.deepEqual([first?.hostTokens, first?.hostTurns], [15, 1]);
      assert.deepEqual(
        [spanning?.hostTokens, spanning?.hostTurns],
        [undefined, undefined]
      );
      assert.deepEqual([legacy?.hostTokens, legacy?.hostTurns], [26, 1]);
    }
  );
});

test("multi-host report holds no raw host id", () => {
  const rawEarlier = "raw-earlier-id-4471";
  const rawLater = "raw-later-id-9032";

  renderHostSessions(
    {
      transcripts: {
        [claudeTranscript(rawEarlier)]: assistantLine("e1", 2050, 12, 3),
        [claudeTranscript(rawLater)]: assistantLine("l1", 5050, 22, 4),
      },
      captures: [
        {
          name: "earlier",
          host: "claude",
          hostId: rawEarlier,
          start: 2000,
          end: 2100,
        },
        {
          name: "later",
          host: "claude",
          hostId: rawLater,
          start: 5000,
          end: 5100,
        },
      ],
      env: { CLAUDE_CODE_SESSION_ID: rawLater },
    },
    ({ facts, session }) => {
      assert.equal(tokensOf(facts.hostUsages?.[1], "host"), 15);

      const capture = JSON.stringify(
        listCaptures(session).find(({ name }) => name === "earlier.json")?.body
      );

      assert.ok(capture.includes(rawEarlier));
      writeDiagnosticsPair(session, [facts]);

      for (const file of ["diagnostics.json", "diagnostics.md"]) {
        const written = fs.readFileSync(path.join(session, file), "utf-8");

        for (const raw of [rawEarlier, rawLater]) {
          assert.ok(!written.includes(raw), `${file} holds ${raw}`);
        }
      }
    }
  );
});
