import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { isRecord } from "../../../skills/dispatch/scripts/lib/json.ts";
import type { PlatformId } from "../../../skills/dispatch/scripts/lib/platform-registry.ts";
import { resolvePricing } from "../../../skills/dispatch/scripts/lib/pricing.ts";
import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { readDelegateSession } from "../../../skills/dispatch/scripts/lib/usage/delegate.ts";
import type { CallEvidence } from "../../../skills/dispatch/scripts/lib/usage/store.ts";
import { hostThreadOf } from "../../../skills/dispatch/scripts/toolkit/capture-store.ts";
import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import { writeMeasured } from "../../../skills/dispatch/scripts/toolkit/diagnostics.ts";
import { COMPONENTS } from "../../../skills/dispatch/scripts/toolkit/domain/components.ts";
import { sanitizeFacts } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-facts.ts";
import type {
  InvocationFacts,
  ReviewChoiceFacts,
  RunFacts,
} from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-facts.ts";
import {
  parseDiagnostics,
  serializeDiagnostics,
} from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-json.ts";
import { renderDiagnostics } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-render.ts";
import { normalizeUsage } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-usage.ts";
import { formatDuration } from "../../../skills/dispatch/scripts/toolkit/domain/format.ts";
import {
  el,
  visibleText,
} from "../../../skills/dispatch/scripts/toolkit/domain/html.ts";
import { costValueText } from "../../../skills/dispatch/scripts/toolkit/domain/report-values.ts";
import type { RoundCausePrimary } from "../../../skills/dispatch/scripts/toolkit/domain/types.ts";
import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import { SUMMARY_MAX_BYTES } from "../../../skills/dispatch/scripts/toolkit/output.ts";
import { retroWarning } from "../../../skills/dispatch/scripts/toolkit/retro.ts";
import { measuredSections } from "../../../skills/dispatch/scripts/toolkit/walkthrough-measured.ts";
import { writeJson } from "../../helpers/files.ts";
import {
  defined,
  narrow,
  listOf,
  nullable,
  numeric,
  optional,
  parseJson,
  readJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import type { JsonObject } from "../../helpers/guards.ts";
import { readHostUsage } from "../../helpers/host-usage.ts";
import { recordPlanChecks, recordBound } from "../../helpers/ledger-setup.ts";
import { saveRound } from "../../helpers/review-round.ts";
import {
  capTiming,
  EMPTY_RUN,
  facts,
  invocation,
  reviewRow,
} from "../../helpers/run-facts.ts";
import { sessionFacts } from "../../helpers/session-facts.ts";
import { sessionFixture, createSession } from "../../helpers/session-world.ts";
import { minimalConfig } from "../../helpers/skill-copy.ts";
import { missingDb, lines, usageFs, query } from "../../helpers/usage-fs.ts";
import {
  diagnosedSession,
  reviewRun,
  roundSubject,
  usageLine,
} from "./helpers/diagnosed-session.ts";
import { openIntegration } from "./helpers/integration-git.ts";
import {
  reportPlan,
  reportFixture,
  invoke,
  recordDelivered,
} from "./helpers/report-fixture.ts";
import {
  captureRuns,
  dropDocs,
  failRename,
  listCaptures,
  patchManifest,
  writeCapture,
  captureBody,
} from "./helpers/session.ts";

const modelOf = (
  runs: readonly RunFacts[],
  pricer?: Parameters<typeof renderDiagnostics>[1]
) => renderDiagnostics(runs, pricer).model;

const exact = (value: number) => ({ state: "exact" as const, value });

const lowerBound = (value: number, unmeasured: number) => ({
  state: "lowerBound" as const,
  value,
  unmeasured,
});

const unavailable = { state: "unavailable" as const };

const copilotCalls = (model: string) => {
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
    ...EMPTY_RUN,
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

  const { tokensByStage, provenance } = modelOf([facts], pricer);

  assert.deepEqual(
    tokensByStage.map(({ platform, role, cost }) => [platform, role, cost]),
    ["host", "subagent", "subagent", "delegate"].map((role) => [
      "copilot",
      role,
      { low: 140, high: 140 },
    ])
  );
  assert.ok(tokensByStage.every((row) => row.model === model));
  assert.deepEqual(provenance.rateBasis.matchCounts, {
    billing: 0,
    qualified: 4,
    wildcard: 0,
    generic: 0,
  });

  for (const bad of [
    "11111111-1111-1111-1111-111111111111",
    "11111111-1111-1111-1111-111111111111/",
    `${model}/11111111-1111-1111-1111-111111111111`,
    "/home/private",
    "https://host.test/model",
    "private@example.com",
  ]) {
    const rejected = sanitizeFacts({
      ...EMPTY_RUN,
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

  const report = modelOf([
    {
      ...EMPTY_RUN,
      phases: [{ key: "implementation", name: "implementation" }],
      invocations: [invocation],
    },
  ]);

  // NOTE: the host and subagent reader notes are gap units, so the lower bounds count them as unmeasured
  assert.deepEqual(report.summary.userTurns, unavailable);
  assert.deepEqual(report.summary.llmTurns, lowerBound(2, 2));

  const turnsOf = (role: string) =>
    report.roles.find((row) => row.role === role)?.llmTurns;

  assert.deepEqual(turnsOf("subagent"), lowerBound(1, 1));
  assert.deepEqual(turnsOf("delegate"), exact(1));
  assert.deepEqual(
    report.stages.find((row) => row.stage === "implementation")?.llmTurns,
    lowerBound(2, 1)
  );
});

test("the model holds every Copilot accounting row with exact rollups", () => {
  const { hostUsage } = copilotCalls(`model-${"x".repeat(88)}`);
  hostUsage.rows = Array.from({ length: 900 }, () => ({
    ...defined(hostUsage.rows[1]),
    input: 1,
    output: 1,
    turns: 1,
  }));

  const report = modelOf([{ ...EMPTY_RUN, hostUsages: [hostUsage] }]);

  assert.equal(report.accounting.length, 900);
  assert.deepEqual(
    report.roles.find((row) => row.role === "subagent")?.tokens,
    exact(1800)
  );
});

test("renders copilot actor stages", () => {
  const evidence: CallEvidence = {
    tokens: "complete",
    lineage: "complete",
    actor: "complete",
    billing: { coverage: "complete", totalNanoAiu: 5, multipliers: [2] },
  };

  // Actor counters sum to the invocation's counters, so the allow-list keeps the actors.
  const report = modelOf([
    {
      ...EMPTY_RUN,
      phases: [{ key: "phase-impl", name: "implementation" }],
      invocations: [
        {
          phase: "phase-impl",
          platform: "copilot",
          model: "m",
          effort: "low",
          configuredEffort: "high",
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

  assert.partialDeepStrictEqual(report.invocations, [
    {
      effort: { state: "value", value: "low" },
      configuredEffort: { state: "value", value: "high" },
    },
  ]);
  assert.deepEqual(
    report.accounting.map((row) => [
      row.stage,
      row.role,
      row.actor,
      row.model,
      row.effort,
      row.depth,
      row.nanoAiu,
      row.multipliers,
      row.billingCoverage,
    ]),
    [
      [
        "implementation",
        "delegate",
        { state: "value", value: "actor-1" },
        { state: "value", value: "m" },
        { state: "value", value: "high" },
        exact(1),
        exact(5),
        [2],
        "partial",
      ],
      [
        "implementation",
        "subagent",
        { state: "value", value: "actor-2" },
        { state: "value", value: "m2" },
        { state: "unavailable" },
        exact(2),
        exact(5),
        [2],
        "partial",
      ],
    ]
  );
});

const hostRun = (hosts: readonly string[], measure = false) =>
  sanitizeFacts({
    ...EMPTY_RUN,
    hosts,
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

const hostsOf = (runs: readonly RunFacts[]) => {
  const { provenance, warnings } = modelOf(runs);

  return {
    hosts: provenance.hosts,
    os: provenance.os,
    coverage: warnings.filter((line) => line.startsWith("- Coverage warning:")),
  };
};

test("renders host lists from one and several hosts", () => {
  // The report names hosts without scoping which thread was measured.
  assert.deepEqual(hostsOf([hostRun(["claude"], true)]), {
    hosts: ["claude"],
    os: ["linux"],
    coverage: ["- Coverage warning: partial (rate table unavailable)"],
  });
  assert.deepEqual(
    hostsOf([hostRun(["claude"]), hostRun(["claude", "codex"])]),
    {
      hosts: ["claude", "codex"],
      os: ["linux"],
      coverage: [
        "- Coverage warning: partial (host usage unavailable, rate table unavailable, subagent usage unavailable)",
      ],
    }
  );
});

const renderedJsonPath = (session: string) =>
  path.join(session, "diagnostics.json");

const render = async (f: ReturnType<typeof sessionFixture>, exit = 0) => {
  f.lines.length = 0;
  assert.equal(
    await main(["diagnostics", "render", "--session", f.session], f.deps),
    exit
  );

  return f.output();
};

const writeRun = (session: string, run: RunFacts) =>
  writeMeasured(session, { runs: [run], pricer: undefined });

const storedAt = (session: string) => {
  const stored = parseDiagnostics(
    fs.readFileSync(renderedJsonPath(session), "utf-8")
  );

  assert.ok("report" in stored);

  return stored.report;
};

const reportOf = (f: { session: string }) => storedAt(f.session);

const claudeInput = (f: { session: string }) =>
  reportOf(f).tokensByPlatform?.find((row) => row.platform === "claude")?.input;

const renderValue = ({ value }: { value?: unknown }) =>
  narrow(
    value,
    withFields({
      path: optional(nullable(text)),
      warning: optional(text),
      warnings: optional(listOf(text)),
    })
  );

const configure = (
  f: ReturnType<typeof sessionFixture>,
  diagnostics: boolean
) => {
  writeJson(
    path.join(defined(f.deps.skillRoot), "config.jsonc"),
    minimalConfig({ diagnostics })
  );
};

const countedHostFs = (transcript: Buffer) => {
  const counter = { reads: 0 };

  return {
    counter,
    hostUsageFs: {
      list: (dir: string) => (dir.endsWith("projects") ? ["project"] : []),
      // The store has transcripts and no compaction call record, so a read counts transcripts only.
      stat: (file: string) =>
        file.endsWith(".record")
          ? null
          : { size: transcript.length, mtimeMs: 2000 },
      read: () => {
        counter.reads += 1;

        return transcript;
      },
      decompress: null,
      readDb: missingDb,
    },
  };
};

test("diagnostics render writes the pair when enabled, and touches no file when disabled", async () => {
  const f = diagnosedSession({ enabled: false });
  const json = renderedJsonPath(f.session);

  fs.writeFileSync(json, "keep\n");
  const off = await render(f);
  assert.deepEqual(
    [off.ok, off.value],
    [true, { path: null, diagnostics: "off" }]
  );
  assert.equal(fs.existsSync(path.join(f.session, "diagnostics.md")), false);
  assert.equal(fs.readFileSync(json, "utf-8"), "keep\n");

  configure(f, true);
  const output = await render(f);
  assert.equal(
    renderValue(output).path,
    path.join(f.session, "diagnostics.md")
  );
  assert.deepEqual(f.launches, []);
  assert.ok((reportOf(f).roles?.length ?? 0) > 0);
  assert.equal(
    readJson(json, withFields({ schemaVersion: numeric })).schemaVersion,
    7
  );
  assert.deepEqual(
    listCaptures(f.session),
    [],
    "render is not captured as a tool observation"
  );
});

test("a render prices from the skill rate table and its override, and estimates nothing without a table", async () => {
  const f = diagnosedSession();
  const skill = defined(f.deps.skillRoot);

  captureRuns(f.session, [
    {
      phase: "plan-review",
      attempt: 1,
      platform: "claude",
      model: "alpha",
      effort: "high",
      mode: "cli",
      surface: "cli",
      launched: true,
      outcome: "ok",
      usageSource: "stdout",
      usage: { input: 1_000_000, output: 0 },
    },
  ]);

  const costOf = async () => {
    await render(f);

    return reportOf(f).summary?.cost;
  };

  const table = path.join(skill, "references", "pricing.json");

  assert.deepEqual(await costOf(), unavailable, "missing table");
  fs.mkdirSync(path.dirname(table), { recursive: true });
  fs.writeFileSync(table, "{ not json");
  assert.deepEqual(await costOf(), unavailable, "unreadable table");

  writeJson(table, {
    asOf: "2026-11-19",
    source: ["https://example.test/pricing"],
    models: { alpha: { rates: { input: 2, output: 2 } } },
  });
  assert.deepEqual(await costOf(), { low: 2, high: 2 });

  writeJson(
    path.join(skill, "config.local.jsonc"),
    minimalConfig({
      diagnostics: true,
      pricing: { alpha: { rates: { input: 1, output: 1 } }, bad: "x" },
    })
  );
  assert.deepEqual(
    await costOf(),
    { low: 1, high: 1 },
    "an override replaces the shipped rate, and a malformed entry is ignored"
  );

  captureRuns(f.session, [
    {
      phase: "plan-review",
      attempt: 2,
      platform: "copilot",
      model: "alpha",
      mode: "cli",
      surface: "cli",
      launched: true,
      outcome: "ok",
      usageSource: "session",
      usage: {
        input: 1_000_000,
        output: 0,
        evidence: {
          tokens: "complete",
          lineage: "complete",
          actor: "complete",
          billing: {
            coverage: "complete",
            totalNanoAiu: 5e11,
            statuses: ["complete"],
            multipliers: [1],
          },
        },
      },
    },
  ]);
  fs.rmSync(table);
  assert.deepEqual(
    await costOf(),
    { low: 1, high: 1 },
    "Copilot override wins without the shipped table"
  );
  fs.writeFileSync(table, "{ not json");
  assert.deepEqual(
    await costOf(),
    { low: 1, high: 1 },
    "Copilot override wins with a corrupt shipped table"
  );
});

test("diagnostics render reads host usage only while enabled and prints no transcript text", async () => {
  const f = diagnosedSession({ enabled: false });

  patchManifest(f.session, { createdAt: new Date(1000).toISOString() });
  patchManifest(f.session, { host: "claude" });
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

  const { counter, hostUsageFs } = countedHostFs(line);
  f.deps.hostUsageFs = hostUsageFs;
  await render(f);
  assert.equal(counter.reads, 0);
  configure(f, true);
  await render(f);

  assert.equal(counter.reads, 1);
  assert.deepEqual(claudeInput(f), exact(12));

  for (const file of ["diagnostics.json", "diagnostics.md"]) {
    assert.doesNotMatch(
      fs.readFileSync(path.join(f.session, file), "utf-8"),
      /secret transcript/u
    );
  }
});

test("report render and complete collect host usage without gating outcomes", async () => {
  const f = await reportFixture(reportPlan(1), { diagnostics: false });

  patchManifest(f.session, { createdAt: new Date(1000).toISOString() });
  f.deps.clock = () => 2000;
  patchManifest(f.session, { host: "claude" });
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

  const { counter, hostUsageFs } = countedHostFs(line);
  f.deps.hostUsageFs = hostUsageFs;
  writeCapture(
    f.session,
    "work.json",
    captureBody("check-run", { start: 1000, end: 6000 })
  );
  writeJson(path.join(f.skillRoot, "references", "pricing.json"), {
    asOf: "2026-11-19",
    source: ["https://example.test/pricing"],
    models: { m: { rates: { input: 1_000_000, output: 0 } } },
  });
  const { head, tree } = await openIntegration(f);
  await recordPlanChecks(f, tree);
  await recordDelivered(f, head);

  const invokeResult = await invoke(f, "report", "render");

  assert.equal(invokeResult.exit, 0);

  const invokeResult2 = await invoke(f, "report", "complete");

  assert.equal(invokeResult2.exit, 0);
  // The page needs the usage, whatever the setting says.
  assert.equal(counter.reads, 2);
  fs.writeFileSync(
    path.join(f.skillRoot, "config.local.jsonc"),
    JSON.stringify(minimalConfig({ diagnostics: true }))
  );

  const invokeResult3 = await invoke(f, "report", "render");

  assert.equal(invokeResult3.exit, 0);
  assert.deepEqual(claudeInput(f), exact(12));

  const invokeResult4 = await invoke(f, "report", "complete");

  assert.equal(invokeResult4.exit, 0);
  assert.deepEqual(claudeInput(f), exact(12));

  const { summary } = readJson(
    path.join(f.session, "diagnostics.json"),
    withFields({
      summary: withFields({
        cost: withFields({ low: numeric, high: numeric }),
        captureSpanMs: withFields({ value: numeric }),
        userWaitMs: withFields({ value: numeric }),
      }),
    })
  );

  const page = fs.readFileSync(
    path.join(f.session, "report.walkthrough.html"),
    "utf-8"
  );

  for (const figure of [
    costValueText(summary.cost),
    formatDuration(summary.captureSpanMs.value),
  ]) {
    assert.ok(page.includes(`<dd>${figure}`), figure);
  }

  // The transcript holds no message of the user, so the run never waited.
  assert.equal(summary.userWaitMs.value, 0);
  assert.match(page, /Waiting for you<\/dt><dd>none</u);
});

test("diagnostics render warns on a missing host retro", async () => {
  const f = diagnosedSession();
  const retroPath = path.join(f.session, ".state", "retro.json");
  const missing = await render(f);
  assert.equal(missing.ok, true);

  const line = renderValue(missing).warning;
  assert.ok(line?.includes(retroPath) === true, line);
  assert.ok(line.includes("merge retro notes"), line);

  writeJson(retroPath, []);
  const merged = await render(f);
  assert.equal(merged.ok, true);
  assert.equal(renderValue(merged).warning, undefined);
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
  for (const { name, setup, kind, warning } of retroWarningCases) {
    const f = diagnosedSession();
    const state = path.join(f.session, ".state");
    fs.mkdirSync(state, { recursive: true });
    setup(path.join(state, "retro.json"));

    if ((kind ?? "") !== "") {
      const briefs = path.join(state, "briefs");
      fs.mkdirSync(briefs, { recursive: true });
      fs.writeFileSync(
        path.join(
          briefs,
          kind === "map" ? "explorer-map-1.md" : "explorer-1.md"
        ),
        "# Explorer\n"
      );
    }

    const output = await render(f);
    assert.equal(output.ok, true, name);

    const value = renderValue(output);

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
            ? "[{id,component,rule,category,evidence,impact,proposedFix}]"
            : "grounding-<phase>"
        )
      );
    }
  }
});

const renderedRetroWarning = async (notes: readonly unknown[]) => {
  const f = diagnosedSession();
  const references = path.join(defined(f.deps.skillRoot), "references");
  fs.mkdirSync(references);
  fs.writeFileSync(
    path.join(references, "review-rules.md"),
    "# Rules\n\n## Adjudicate\n"
  );
  writeJson(path.join(f.session, ".state", "retro.json"), notes);
  fs.mkdirSync(path.join(f.session, ".state", "briefs"));
  fs.writeFileSync(
    path.join(f.session, ".state", "briefs", "explorer-map-1.md"),
    "# Explorer\n"
  );
  const output = await render(f);
  assert.equal(output.ok, true);

  const { warning } = renderValue(output);

  return warning;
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
    "readme (unknown component)",
    "vibes (unknown category)",
    "blank (invalid text)",
    "ok-13 (over cap)",
  ]) {
    assert.ok(warning.includes(part), `${part}: ${warning}`);
  }

  assert.ok(!warning.includes("grounding-<phase>"), warning);
  assert.equal(await renderedRetroWarning([groundingItem]), undefined);
});

test("diagnostics render names a note without a valid rule and repeats none of its value", async () => {
  const warning = defined(
    await renderedRetroWarning([
      groundingItem,
      retroNote("absent"),
      retroNote("malformed", { rule: "private-rule" }),
      retroNote("unknown", {
        rule: "references/review-rules.md#private-heading",
      }),
      retroNote("valid", { rule: "references/review-rules.md#adjudicate" }),
      retroNote("none-found", { rule: "none" }),
    ])
  );

  assert.match(
    warning,
    /Retro notes without a valid rule: absent, malformed, unknown\. Accepted forms: none, or <file>\.md#<heading>/u
  );
  assert.doesNotMatch(warning, /private|valid,|none-found/u);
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

test("reserve responder renders beside the failed target slot on the critical-path slot", () => {
  const f = sessionFixture({ memory: true });

  writeRun(f.session, {
    ...EMPTY_RUN,
    outcome: "complete",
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
  });

  assert.partialDeepStrictEqual(reportOf(f).roundTiming, [
    {
      review: "review",
      round: 1,
      slot: "codex[0] → claude[0]",
      wallMs: exact(30),
      critical: true,
    },
    { slot: "native[0]", wallMs: exact(10), critical: false },
  ]);
});

const TIMING_REVIEW = "review-0123456789abcdef";

const timedRound = (
  slots: NonNullable<RunFacts["roundTiming"]>[number]["slots"]
) => {
  const f = sessionFixture({ memory: true });

  writeRun(f.session, {
    ...EMPTY_RUN,
    outcome: "complete",
    roundTiming: [{ review: TIMING_REVIEW, round: 1, slots }],
  });

  const json: unknown = JSON.parse(
    fs.readFileSync(renderedJsonPath(f.session), "utf-8")
  );

  return isRecord(json) ? json : {};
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
  const json = timedRound([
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

  assert.deepEqual(
    timingRows(json).map((row) => [
      row["slot"],
      row["critical"],
      row["lowerBound"],
      row["wallMs"],
      row["unmeasured"],
    ]),
    [
      ["codex[0]", true, true, exact(3000), { state: "notApplicable" }],
      ...[
        ["claude[0]", "killed"],
        ["gemini[0]", "no end"],
        ["agy[0]", "not launched"],
        ["native[0]", "native without timing"],
      ].map(([slot, value]) => [
        slot,
        false,
        false,
        unavailable,
        { state: "value", value },
      ]),
    ]
  );
  assert.deepEqual(roundWall(json)["wallMs"], exact(3000));
  assert.equal(roundWall(json)["lowerBound"], true);
});

test("round timing measures a slot by its valid attempt and times a native slot from its subagent", () => {
  const json = timedRound([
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
});

test("a killed attempt keeps its outcome and wrap-up through the sanitize round trip", () => {
  const attempt = {
    surface: "cli",
    startMs: 5,
    outcome: "timeout",
    wrapUp: true,
  };

  const sanitized = sanitizeFacts({
    ...EMPTY_RUN,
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

test("a design session render aggregates its completed increment sessions and warns on a missing one", async () => {
  const f = diagnosedSession();
  f.artifact("mission.spec.md", "# Mission\n");
  f.artifact("mission.design.md", "# Design\n");
  fs.mkdirSync(path.join(f.root, "docs"));
  fs.writeFileSync(path.join(f.root, "docs", "done.md"), "done\n");

  await recordBound(f, {
    spec: "mission.spec.md",
    design: "mission.design.md",
  });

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
          plan: "docs/done.plan.md",
        },
      },
      f.deps
    );
  };

  const incrementSession = (id: string, folder: string) =>
    createSession(f.root, folder, { sessionId: id, increment: id });

  incrementSession("I01", "20261023T0001Z-i01");
  incrementSession("I02", "20261023T0002Z-i02");
  await complete("I01", "20261023T0001Z-i01");
  await complete("I02", "20261023T0002Z-i02");
  await complete("I03", "20261023T0003Z-i03");

  const on = await render(f);

  assert.equal(reportOf(f).summary?.runs, 3);
  assert.deepEqual(renderValue(on).warnings, [
    "increment I03 session unreadable; omitted from report",
  ]);
});

test("a failed capture-row read leaves the render partial with one unreadable issue", async () => {
  const f = diagnosedSession();

  captureRuns(f.session, []);
  dropDocs(f.session);

  await render(f);
  assert.equal(reportOf(f).provenance?.collection?.state, "partial");

  const { collection } = sessionFacts(
    f.session,
    { records: [], lastSeq: 0 },
    "complete"
  );

  assert.equal(collection?.unreadable, 1);
  assert.equal(collection?.completed, 0);
});

test("reports linked restart work and unavailable coverage beside retry metrics", () => {
  const ref = "01234567-89ab-4def-8123-0123456789ab";

  const facts = {
    ...EMPTY_RUN,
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

  const selection = { ref, round: 2, generation: 1 };

  assert.deepEqual(modelOf([facts]).reviewRecovery, [
    {
      ...selection,
      executions: [
        { reused: exact(1), launched: unavailable, unresolved: exact(0) },
      ],
    },
  ]);
  assert.deepEqual(
    modelOf([{ ...facts, recoveryExecutions: [] }]).reviewRecovery,
    [{ ...selection, executions: [] }]
  );
});

// SECTION: Rounds past cap

const pastCapReview = "review-1234567890abcdef";

const pastCapRow = (round: number, extra: { cause?: RoundCausePrimary } = {}) =>
  reviewRow({
    phase: pastCapReview,
    round,
    accepted: 0,
    rejected: 0,
    ...extra,
  });

const pastCapRun = (cause: "failed" | "clean") => ({
  ...EMPTY_RUN,
  reviews: [pastCapRow(1), pastCapRow(2, { cause })],
  roundTiming: capTiming(pastCapReview, 1),
});

const pastCapCause = (cause: unknown) => ({ ...pastCapRow(2), cause });

test("no rounds-past-cap row without a recorded cap or a round above it", () => {
  const reviews = [pastCapRow(1), pastCapRow(2), pastCapRow(3)];

  for (const roundTiming of [[], capTiming(pastCapReview, 3)]) {
    const { reviewHealth } = modelOf([{ ...EMPTY_RUN, reviews, roundTiming }]);

    assert.equal(reviewHealth.roundRows.length, 3);
    assert.deepEqual(reviewHealth.pastCap, []);
  }
});

test("a multi-run report numbers each rounds-past-cap and review-choice row by its run", () => {
  assert.deepEqual(
    modelOf([
      pastCapRun("failed"),
      pastCapRun("clean"),
    ]).reviewHealth.pastCap.map((row) => [
      row.run,
      row.review,
      row.cap,
      row.rounds,
    ]),
    [
      [1, "review", 1, [{ round: 2, cause: "failed" }]],
      [2, "review", 1, [{ round: 2, cause: "clean" }]],
    ]
  );
  assert.partialDeepStrictEqual(
    modelOf([choiceRun(1), choiceRun(2)]).reviewHealth.choices,
    [
      { run: 1, review: "review", proposed: 1, alternative: 0 },
      { run: 2, review: "review", proposed: 2, alternative: 0 },
    ]
  );
});

test("the diagnostics allow-list keeps only known round causes and positive in-range caps", () => {
  const kept = sanitizeFacts({
    ...EMPTY_RUN,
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
    ...EMPTY_RUN,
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
  ...EMPTY_RUN,
  reviews: [pastCapRow(1)],
  reviewChoices: [choiceEntry({ proposed })],
});

test("review health lists fix-choice counts and step-backs in ledger order, and omits an empty part", () => {
  const choicesOf = (entry: ReturnType<typeof choiceEntry>) =>
    modelOf([
      { ...EMPTY_RUN, reviews: [pastCapRow(1)], reviewChoices: [entry] },
    ]).reviewHealth.choices;

  const stepBacks = [
    { round: 2, outcome: "patch" as const },
    { round: 2, outcome: "patch" as const },
    { round: 3, outcome: "rewrite" as const },
  ];

  const at = { run: 1, review: "review" };
  const steps = { kind: "step-backs", ...at, steps: stepBacks };
  const fix = { kind: "fix", ...at };

  assert.partialDeepStrictEqual(
    choicesOf(choiceEntry({ proposed: 3, alternative: 1, stepBacks })),
    [{ ...fix, proposed: 3, alternative: 1 }, steps]
  );
  assert.deepEqual(choicesOf(choiceEntry({ proposed: 2 })), [
    { ...fix, proposed: 2, alternative: 0 },
  ]);
  assert.partialDeepStrictEqual(choicesOf(choiceEntry({ stepBacks })), [steps]);
});

test("review health reports a run whose only review fact is a review-choice entry", () => {
  const { reviewHealth } = modelOf([
    {
      ...EMPTY_RUN,
      reviewChoices: [
        choiceEntry({
          alternative: 1,
          stepBacks: [{ round: 2, outcome: "re-author" }],
        }),
      ],
    },
  ]);

  assert.partialDeepStrictEqual(reviewHealth.choices, [
    { kind: "fix", proposed: 0, alternative: 1 },
    { kind: "step-backs", steps: [{ round: 2, outcome: "re-author" }] },
  ]);
  assert.deepEqual(reviewHealth.roundRows, []);
});

test("the diagnostics allow-list keeps review choices with four known fields and drops invalid parts and empty entries", () => {
  const kept = sanitizeFacts({
    ...EMPTY_RUN,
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

const verificationRun = (
  verification?: NonNullable<RunFacts["verification"]>
): RunFacts => ({
  ...EMPTY_RUN,
  outcome: "complete",
  ...(verification && { verification }),
});

test("verification sums runs without host usage and counts untimed cycles", () => {
  const timed = verificationRun({
    cycles: 1,
    durationMs: 60_000,
    verifiers: 1,
  });

  const untimed = verificationRun({
    cycles: 2,
    durationMs: 120_000,
    verifiers: 1,
    untimed: 1,
  });

  assert.deepEqual(modelOf([timed, untimed]).verification, {
    state: "value",
    cycles: 3,
    durationMs: 180_000,
    verifiers: 2,
    untimed: 1,
  });
  assert.deepEqual(modelOf([verificationRun()]).verification, unavailable);
});

// SECTION: Diagnostics JSON write

test("json write: an earlier diagnostics.json that cannot be removed fails the render and keeps the earlier pair", async () => {
  const f = diagnosedSession();

  const report = path.join(f.session, "diagnostics.md");

  fs.writeFileSync(report, "older report\n");
  fs.mkdirSync(renderedJsonPath(f.session));
  await render(f, 4);
  assert.equal(f.output().reason, "diagnostics-failed");
  assert.equal(fs.readFileSync(report, "utf-8"), "older report\n");
});

test("json write: a failed render keeps the earlier report and JSON", () => {
  const f = diagnosedSession();

  const report = path.join(f.session, "diagnostics.md");
  const stored = '{"schemaVersion":6}\n';

  fs.writeFileSync(report, "older report\n");
  fs.writeFileSync(renderedJsonPath(f.session), stored);

  assert.deepEqual(
    writeRun(
      f.session,
      Object.assign(structuredClone(EMPTY_RUN), { retroState: "bad" })
    ),
    { warning: "diagnostics render failed (error)" }
  );
  assert.equal(fs.readFileSync(report, "utf-8"), "older report\n");
  assert.equal(fs.readFileSync(renderedJsonPath(f.session), "utf-8"), stored);
});

test("json write: a report write failure keeps the older report and leaves no diagnostics.json", async (t) => {
  const f = diagnosedSession();

  try {
    const report = path.join(f.session, "diagnostics.md");

    fs.writeFileSync(report, "older report\n");
    fs.writeFileSync(renderedJsonPath(f.session), '{"schemaVersion":1}\n');
    failRename(t, report);

    const output = await render(f, 4);
    assert.equal(output.reason, "diagnostics-failed");
    assert.equal(renderValue(output).path ?? null, null);
    assert.equal(fs.existsSync(renderedJsonPath(f.session)), false);
    assert.equal(fs.readFileSync(report, "utf-8"), "older report\n");
  } finally {
    t.mock.restoreAll();
  }
});

test("json write: a JSON write failure keeps the new report, writes no JSON and warns before the retro warning", async (t) => {
  const f = diagnosedSession();

  try {
    fs.mkdirSync(path.join(f.session, ".state"), { recursive: true });
    fs.writeFileSync(path.join(f.session, ".state", "retro.json"), "{bad");
    failRename(t, renderedJsonPath(f.session));

    const output = await render(f);

    assert.equal(fs.existsSync(renderedJsonPath(f.session)), false);
    assert.ok(fs.existsSync(path.join(f.session, "diagnostics.md")));

    const retro = defined(retroWarning(f.session, defined(f.deps.skillRoot)));

    // A plain Error carries no code, so the JSON part names the fallback code and never the path.
    assert.equal(
      renderValue(output).warning,
      `diagnostics.json not written (error); ${retro}`
    );
  } finally {
    t.mock.restoreAll();
  }
});

test("json write: the pair writer's JSON holds no canary string", () => {
  const f = diagnosedSession();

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
    ...EMPTY_RUN,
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

  writeRun(f.session, canaryRun);

  const written = fs.readFileSync(renderedJsonPath(f.session), "utf-8");

  assert.equal(
    parseJson(written, withFields({ schemaVersion: numeric })).schemaVersion,
    7
  );
  assert.equal(written.includes("canary"), false);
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

const userLine = (at: number) =>
  JSON.stringify({
    type: "user",
    timestamp: new Date(at).toISOString(),
    message: { role: "user", content: "go" },
  });

interface CaptureSpec {
  name: string;
  host?: PlatformId;
  hostId?: string;
  /** The raw id whose hash this capture records without the id, as captures written before id tracking do. */
  hashOf?: string;
  start: number;
  end?: number;
  review?: string;
}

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

  for (const capture of spec.captures) {
    if (capture.review !== undefined) {
      saveRound(f.session, capture.review, 1);
    }

    writeCapture(
      f.session,
      `${capture.name}.json`,
      captureBody(
        capture.review === undefined ? "lint-run" : "review-run-plan",
        {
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
            capture.review === undefined
              ? []
              : [reviewRun(roundSubject(f.session, capture.review, 1))],
        }
      )
    );
  }

  const hostFs = usageFs(spec.transcripts);
  const platform = spec.platform === undefined ? "claude" : spec.platform;

  const deps = {
    ...f.deps,
    clock: () => spec.clock ?? 9000,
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
      host: platform,
      deps,
    }
  );

  check({ facts, session: f.session, reads: hostFs.reads });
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
    usageLine("e1", 1500, 10, 1),
    usageLine("e2", 2050, 20, 2),
    userLine(3000),
    usageLine("e3", 3000, 400, 40),
  ].join("\n"),
  [claudeSubagent(EARLIER)]: [
    usageLine("es1", 1800, 5, 1),
    usageLine("es2", 3000, 900, 90),
  ].join("\n"),
  [claudeTranscript(LATER)]: [
    userLine(3400),
    usageLine("l1", 3500, 100, 10),
    usageLine("l2", 5050, 200, 20),
    usageLine("l3", 7000, 300, 30),
    userLine(7100),
  ].join("\n"),
  [claudeSubagent(LATER)]: usageLine("ls1", 5060, 7, 1),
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

      const report = modelOf([facts]);
      assert.deepEqual(report.summary.userTurns, exact(3));

      for (const absent of [
        "other host threads unmeasured",
        "- Host warning",
        "host sessions unread",
      ]) {
        assert.ok(!JSON.stringify(report).includes(absent), absent);
      }
    }
  );
});

test("diagnostics render reads every host session outside any host and counts a capture with no end to its start", () => {
  renderHostSessions(
    {
      transcripts: {
        [claudeTranscript(EARLIER)]: [
          usageLine("a", 1999, 10, 1),
          usageLine("b", 2001, 20, 2),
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

      const report = modelOf([facts]);
      assert.match(JSON.stringify(report.warnings), /host sessions unread 1/u);
      assert.partialDeepStrictEqual(report.summary, {
        userTurns: { state: "lowerBound", value: 1 },
        subagents: { state: "lowerBound", value: 1 },
      });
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
          usageLine("t1", 6050, 50, 5),
        ].join("\n"),
        [claudeSubagent("third-session")]: usageLine("ts1", 6060, 4, 1),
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

      writeRun(session, facts);
      const report = storedAt(session);
      assert.match(JSON.stringify(report.warnings), /host sessions unread 1/u);
      assert.deepEqual(report.roundWorkload?.[0]?.hostTokens, unavailable);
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
          usageLine("e1", 2050, 12, 3),
          usageLine("e2", 6060, 40, 4),
        ].join("\n"),
        [claudeTranscript(LATER)]: [
          usageLine("l1", 6060, 50, 5),
          usageLine("l2", 8050, 22, 4),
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
        [claudeTranscript(rawEarlier)]: usageLine("e1", 2050, 12, 3),
        [claudeTranscript(rawLater)]: usageLine("l1", 5050, 22, 4),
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
      writeRun(session, facts);

      for (const file of ["diagnostics.json", "diagnostics.md"]) {
        const written = fs.readFileSync(path.join(session, file), "utf-8");

        for (const raw of [rawEarlier, rawLater]) {
          assert.ok(!written.includes(raw), `${file} holds ${raw}`);
        }
      }
    }
  );
});

test("the pair writer compares with earlier reports, and one that it cannot read leaves the report without a comparison", () => {
  const f = sessionFixture({ memory: true });

  const run: RunFacts = {
    ...EMPTY_RUN,
    verb: "implement",
    startedAtInstant: "2026-12-20T00:00:00.000Z",
  };

  const earlier = (day: number, captureSpanMs: unknown) => {
    const folder = path.join(
      path.dirname(f.session),
      `2026120${day}T0000Z-earlier`
    );

    fs.mkdirSync(folder, { recursive: true });
    writeJson(path.join(folder, "diagnostics.json"), {
      schemaVersion: serializeDiagnostics(modelOf([EMPTY_RUN])).schemaVersion,
      truncated: false,
      provenance: {
        startedAt: { state: "value", value: "2026-12-01T00:00:00.000Z" },
      },
      summary: {
        verb: { state: "value", value: "implement" },
        cost: { low: 1, high: 1 },
        captureSpanMs,
      },
    });
  };

  const comparison = () => {
    writeRun(f.session, run);

    return reportOf(f).summary?.comparison;
  };

  for (const day of [1, 2, 3]) {
    earlier(day, { state: "exact", value: 1000 });
  }

  assert.partialDeepStrictEqual(comparison(), { state: "compared", count: 3 });

  // A span that is no object makes the read of the earlier reports throw.
  earlier(4, 5);
  assert.deepEqual(comparison(), { state: "unavailable" });
});

// SECTION: the digest

const digestPricer = () =>
  resolvePricing(
    {
      asOf: "2026-11-23",
      source: ["test"],
      models: {
        "claude-opus-5-5": {
          rates: { input: 15, output: 75, cacheRead: 1.5, cacheWrite5m: 18.75 },
        },
      },
    },
    undefined
  );

const AGENTS = 200;
const BIG_REVIEW = "review-1234567890abcdef";

/** A run past every row limit: 200 agents, 15 context sources, 22 review rounds, 12 slow actions and 21 follow-ups. */
const bigRun = (followUps = 21) => {
  const agents = Array.from({ length: AGENTS }, (_, i) => `subagent-${i + 1}`);
  const usage = { model: "claude-opus-5-5", effort: null, output: 100 };

  return facts({
    startedAt: "2026-11-23T12:00:00Z",
    phases: [
      { key: BIG_REVIEW, name: "code review" },
      ...Array.from({ length: 12 }, (_, i) => ({
        key: `p${i}`,
        name: "implementation",
        outcome: "complete" as const,
        wallMs: 61_000 + i,
      })),
    ],
    invocations: agents.map((_, i) =>
      invocation({
        model: `gpt-6-sol-${i}`,
        usage: { input: 10 + i, output: 5 },
      })
    ),
    hostUsages: [
      {
        platform: "claude",
        rows: [
          {
            ...usage,
            stage: "implementation",
            role: "host",
            input: 10,
            cacheWrite: 1_500_000,
            cacheWrite5m: 1_500_000,
          },
          ...agents.map((agent, i) => ({
            ...usage,
            stage: "implementation" as const,
            role: "subagent" as const,
            agent,
            input: 1000 + i,
          })),
        ],
        responses: agents.map((agent) => ({
          stage: "implementation",
          role: "subagent",
          basis: "claude-assistant-message",
          coverage: "complete",
          observed: 2,
          uncachedInput: 3,
          agent,
        })),
        userTurnsByFollowUp: Array.from({ length: followUps }, () => 1),
        contextSources: {
          rows: [...COMPONENTS].slice(0, 15).map((name, i) => ({
            group: "dispatch-rules" as const,
            name,
            tokens: 100_000 - i,
            calls: 1,
            rereadTokens: 0,
          })),
          rewritten: 0,
          turns: 4,
          averageContext: 500,
          largestContext: 700,
          compactions: 1,
          toolTurns: 3,
          singleCallTurns: 2,
        },
      },
    ],
    followUps: Array.from({ length: followUps }, (_, i) => ({
      startMs: i,
      state: "open" as const,
    })),
    reviews: Array.from({ length: 22 }, (_, i) =>
      reviewRow({
        phase: BIG_REVIEW,
        round: i + 1,
        accepted: 1,
        rejected: 0,
      })
    ),
    reviewYield: {
      rows: [
        {
          kind: "platform",
          platform: "codex",
          model: "gpt-6-sol",
          effort: "low",
          rounds: 22,
          raised: { MUST: 0, SHOULD: 1, CONSIDER: 0 },
        },
      ],
      issues: [
        {
          key: `${BIG_REVIEW}/1/g1/R1-F001`,
          canonical: `${BIG_REVIEW}/1/g1/R1-F001`,
          severity: "SHOULD",
          ruling: "accepted",
          category: "security",
          rows: [0],
        },
      ],
    },
    observations: [
      retroNote("g1", { evidence: "a\n## Injected |cell| <img src=x>" }),
      retroNote("grounding-spec"),
    ],
  });
};

const sectionOf = (report: string, title: string) =>
  report.split("\n## ").find((part) => part.startsWith(`${title} [`)) ?? "";

/** The first table of a section, without its two head lines. */
const tableRows = (body: string) =>
  body
    .split("\n")
    .filter((line) => line.startsWith("|"))
    .slice(2);

const titlesOf = (report: string) =>
  [...report.matchAll(/^## (?<title>.+) \[/gmu)].map(
    (match) => match.groups?.["title"]
  );

/** Each bracketed key names a property of the JSON. */
const assertRealKeys = (
  report: string,
  model: Parameters<typeof serializeDiagnostics>[0]
) => {
  const json: unknown = serializeDiagnostics(model);

  for (const [, list] of report.matchAll(
    /^(?:## |Config )[^[\n]*\[(?<keys>[^\]]+)\]/gmu
  )) {
    for (const key of (list ?? "").split(", ")) {
      let at = json;

      for (const step of key.split(".")) {
        at = isRecord(at) ? at[step] : undefined;
      }

      assert.notEqual(at, undefined, `${key} is a JSON key`);
    }
  }
};

test("the digest of a full run cuts each long list to one line and names the key with all rows", () => {
  const { text: report, model } = renderDiagnostics([bigRun()], digestPricer());

  assertRealKeys(report, model);

  for (const [title, keys, rows] of [
    ["Agents by stage", "costDrivers", 15],
    ["Main agent context by source", "contextSources", 12],
    ["Review rounds", "reviewHealth.roundRows", 20],
    ["Follow-ups", "followUps", 21],
    ["Reviewers", "reviewHealth.yields", 1],
    ["Stages", "stages", undefined],
  ] as const) {
    const body = sectionOf(report, title);
    assert.ok(
      body.split("\n", 1).join("").includes(keys),
      `${title} names ${keys}`
    );

    if (rows !== undefined) {
      assert.equal(tableRows(body).length, rows, title);
    }
  }

  assert.match(
    sectionOf(report, "Agents by stage"),
    /^\d+ more agent rows: (?:≥)?\$[\d.]+/mu
  );
  assert.match(
    sectionOf(report, "Main agent context by source"),
    /^3 more sources: \$[\d.]+\./mu
  );
  assert.match(
    sectionOf(report, "Main agent context by source"),
    /^Without a source: .*compaction calls/mu
  );
  assert.match(sectionOf(report, "Review rounds"), /^2 more rounds: —\.$/mu);
  assert.match(sectionOf(report, "Review rounds"), /reviewHealth\.kinds/u);
  assert.equal(
    sectionOf(report, "Slow toolkit actions").match(/^- /gmu)?.length,
    10
  );
  assert.match(
    sectionOf(report, "Slow toolkit actions"),
    /^4 more actions: ≥2m 2s\.$/mu
  );
  assert.match(sectionOf(report, "Findings"), /Evidence: /u);
  assert.doesNotMatch(report, /<details>|```|█|\$0\.00/u);
});

const slowRound = (round: number, model?: string) => ({
  review: BIG_REVIEW,
  round,
  slots: [
    {
      slot: "opencode[3]",
      ...(model !== undefined && { model }),
      attempts: [{ startMs: 0, endMs: 90_000 }],
    },
    {
      slot: "claude[0]",
      model: "quick",
      attempts: [{ startMs: 0, endMs: 30_000 }],
    },
  ],
});

test("a review round names the model of its slowest reviewer, else its slot", () => {
  const { text: report } = renderDiagnostics([
    { ...bigRun(), roundTiming: [slowRound(1, "vendor/slow"), slowRound(2)] },
  ]);

  const [named, unnamed] = tableRows(sectionOf(report, "Review rounds"));

  assert.match(named ?? "", /\|vendor\/slow \(\+1m 0s\)\|/u);
  assert.match(unnamed ?? "", /\|opencode\[3\] \(\+1m 0s\)\|/u);
});

test("the digest holds a hostile retro note on one line", () => {
  const { text: report } = renderDiagnostics([bigRun()]);

  assert.ok(report.includes("a ## Injected |cell| &lt;img src=x>"), report);
  assert.doesNotMatch(report, /^## Injected|<img/mu);
});

test("the JSON holds every agent and follow-up while the walkthrough page lists twenty", () => {
  const model = modelOf([bigRun()], digestPricer());

  assert.ok(model.costDrivers.length >= AGENTS);
  assert.equal(model.invocations.length, AGENTS);
  assert.equal(model.followUps.length, 21);

  const pageOf = (followUps: number) => {
    const run = bigRun(followUps);

    const [spend] = measuredSections({
      runs: [{ ...run, collection: { ...run.collection, completed: 1 } }],
      pricer: digestPricer(),
    }).sections;

    return visibleText(el("main", {}, ...(spend === undefined ? [] : [spend])));
  };

  assert.match(pageOf(21), /1 more change not listed\./u);
  assert.doesNotMatch(pageOf(20), /not listed/u);
});

test("an unpriced digest shows agents and context sources and counts the rest without a cost", () => {
  const { text: report } = renderDiagnostics([bigRun()]);

  assert.equal(tableRows(sectionOf(report, "Agents by stage")).length, 15);
  assert.match(
    sectionOf(report, "Agents by stage"),
    /^\d+ more agent rows, cost not measured\.$/mu
  );
  assert.equal(
    tableRows(sectionOf(report, "Main agent context by source")).length,
    12
  );
  assert.match(
    sectionOf(report, "Main agent context by source"),
    /^3 more sources, cost not measured\.$/mu
  );
  assert.doesNotMatch(report, /Without a source|cache writes|\$\d/u);
});

test("the digest of an empty run prints no empty section and no zero cost", () => {
  const { text: report, model } = renderDiagnostics([EMPTY_RUN]);

  assertRealKeys(report, model);
  assert.deepEqual(titlesOf(report), ["Summary"]);
  assert.match(report, /Cost not estimated · time not measured/u);
  assert.doesNotMatch(report, /\$0/u);
});

test("the digest leaves out the sections that a run has no data for", () => {
  const { text: report } = renderDiagnostics(
    [facts({ invocations: [] })],
    digestPricer()
  );

  for (const title of [
    "Findings",
    "Agents by stage",
    "Main agent context by source",
    "Reviewers",
    "Review rounds",
    "Follow-ups",
    "Grounding",
  ]) {
    assert.ok(!titlesOf(report).includes(title), title);
  }
});

test("the digest of several runs names the run of a row and says that the time holds time between runs", () => {
  const { text: report, model } = renderDiagnostics(
    [
      { ...bigRun(), captureSpan: { start: 0, end: 60_000 } },
      { ...bigRun(), captureSpan: { start: 120_000, end: 180_000 } },
    ],
    digestPricer()
  );

  assertRealKeys(report, model);
  assert.match(report, / · 2 runs\. /u);
  assert.match(
    report,
    /from first to last record \(holds time between runs\)/u
  );
  assert.match(sectionOf(report, "Follow-ups"), /^\|run 2 1\|/mu);
  assert.match(sectionOf(report, "Grounding"), /^- run 2 /mu);
});

test("the review rounds of several runs name their run, also when one run alone has a review", () => {
  const { text: report } = renderDiagnostics([EMPTY_RUN, bigRun()]);
  const rounds = tableRows(sectionOf(report, "Review rounds"));

  assert.ok(rounds.length > 0);
  assert.ok(rounds.every((line) => line.startsWith("|run 2 ")));
});

test("the digest prints the cost once in the summary and no figure in a section header", () => {
  const { text: report } = renderDiagnostics([bigRun()], digestPricer());
  const summary = sectionOf(report, "Summary");
  const [cost] = /(?<=^- Cost )\$[\d.]+/mu.exec(summary) ?? [];

  assert.ok(cost !== undefined, report);
  assert.equal(summary.split(cost).length, 2, "cost");
  assert.ok(
    !report
      .split("\n")
      .some((line) => line.startsWith("## ") && /[$\d]/u.test(line)),
    "a section header holds no figure"
  );
});

const cellsOf = (line = "") => line.split("|").slice(1, -1);

const stagesTable = (overrides: Partial<RunFacts>, priced = true) => {
  const pricer = resolvePricing(
    {
      asOf: "2026-11-14",
      source: ["https://example.test/pricing"],
      models: { alpha: { rates: { input: 1, output: 1 } } },
    },
    undefined
  );

  const host = {
    role: "host" as const,
    agent: "host-1",
    model: "alpha",
    effort: "high",
    input: 1_000_000,
    output: 0,
  };

  const { text } = renderDiagnostics(
    [
      facts({
        invocations: [],
        captureSpan: { start: 0, end: 1_200_000 },
        stageTimes: {
          plan: 600_000,
          implementation: 599_000,
          verification: 1000,
        },
        hostUsages: [
          { platform: "claude", rows: [{ ...host, stage: "implementation" }] },
        ],
        ...overrides,
      }),
    ],
    priced ? pricer : undefined
  );

  const lines = text.split("\n");
  const head = lines.findIndex((line) => line.startsWith("|Stage|"));

  const columns = cellsOf(lines[head]);

  return {
    text,
    cell: (stage: string, column: string) =>
      cellsOf(lines.slice(head).find((line) => line.startsWith(`|${stage}|`)))[
        columns.indexOf(column)
      ],
  };
};

test("the Stages table gives the elapsed time of an overlapped stage and where its main agent cost is", () => {
  const stageOverlaps = {
    verification: { plan: 60_000, implementation: 600_000, delivery: 999 },
    implementation: { plan: 60_000 },
  };

  const { cell } = stagesTable({ stageOverlaps });

  assert.equal(cell("verification", "Time"), "1s");
  assert.equal(
    cell("verification", "Elapsed"),
    "11m 1s (10m 0s alongside implementation, 1m 0s alongside plan)"
  );
  assert.equal(
    cell("verification", "Main agent"),
    "counted in implementation and plan"
  );
  assert.equal(cell("plan", "Elapsed"), "");
  // A cost above zero stays, and so does one that was not measured.
  assert.equal(cell("implementation", "Main agent"), "$1.00");
  assert.doesNotMatch(
    stagesTable({ stageOverlaps }, false).text,
    /counted in/u
  );
});

test("overlaps under one second leave the diagnostics text as it was", () => {
  assert.equal(
    stagesTable({ stageOverlaps: { verification: { plan: 999 } } }).text,
    stagesTable({}).text
  );
});
