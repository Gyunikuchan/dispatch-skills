import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { readConfig } from "../../../skills/dispatch/scripts/lib/config.ts";
import { isRecord } from "../../../skills/dispatch/scripts/lib/json.ts";
import type { PlatformId } from "../../../skills/dispatch/scripts/lib/platform-registry.ts";
import { resolvePricing } from "../../../skills/dispatch/scripts/lib/pricing.ts";
import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { readDelegateSession } from "../../../skills/dispatch/scripts/lib/usage/delegate.ts";
import type { CallEvidence } from "../../../skills/dispatch/scripts/lib/usage/store.ts";
import { hostThreadOf } from "../../../skills/dispatch/scripts/toolkit/capture-store.ts";
import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import {
  optionalDiagnostics,
  writeDiagnosticsPair,
} from "../../../skills/dispatch/scripts/toolkit/diagnostics.ts";
import { sanitizeFacts } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-facts.ts";
import type {
  InvocationFacts,
  ReviewChoiceFacts,
  RunFacts,
} from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-facts.ts";
import { serializeDiagnostics } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-json.ts";
import { renderDiagnostics } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-render.ts";
import { normalizeUsage } from "../../../skills/dispatch/scripts/toolkit/domain/diagnostics-usage.ts";
import { formatDuration } from "../../../skills/dispatch/scripts/toolkit/domain/format.ts";
import { costValueText } from "../../../skills/dispatch/scripts/toolkit/domain/report-values.ts";
import type { RoundCausePrimary } from "../../../skills/dispatch/scripts/toolkit/domain/types.ts";
import { unitsOf } from "../../../skills/dispatch/scripts/toolkit/domain/usage-units.ts";
import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import { SUMMARY_MAX_BYTES } from "../../../skills/dispatch/scripts/toolkit/output.ts";
import { retroWarning } from "../../../skills/dispatch/scripts/toolkit/retro.ts";
import { writeJson } from "../../helpers/files.ts";
import {
  defined,
  listOf,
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
import { recordPlanChecks, recordBound } from "../../helpers/ledger-setup.ts";
import { saveRound } from "../../helpers/review-round.ts";
import { capTiming, EMPTY_RUN, reviewRow } from "../../helpers/run-facts.ts";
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
import { reportRow, reportTable } from "./helpers/report-table.ts";
import {
  captureRuns,
  dropDocs,
  failRename,
  listCaptures,
  patchManifest,
  writeCapture,
  captureBody,
} from "./helpers/session.ts";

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
  assert.ok(
    unitsOf(facts, pricer, 1).every(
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

  const { text } = renderDiagnostics([
    {
      ...EMPTY_RUN,
      phases: [{ key: "implementation", name: "implementation" }],
      invocations: [invocation],
    },
  ]);

  // NOTE: the host and subagent reader notes are gap units, so the lower bounds count them as unmeasured
  assert.match(text, /- Turns: User — · LLM ≥2 \(2 unmeasured\) ·/u);

  const roles = "### Spend & Turns by Role";
  const stages = "### Spend & Turns by Stage";

  assert.equal(
    reportRow(text, roles, { Role: "Subagents" })["LLM turns"],
    "≥1 (1 unmeasured)"
  );
  assert.equal(
    reportRow(text, roles, { Role: "Platform delegates" })["LLM turns"],
    "1"
  );
  assert.equal(
    reportRow(text, stages, { Stage: "implementation" })["LLM turns"],
    "≥2 (1 unmeasured)"
  );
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

    const { text } = renderDiagnostics([
      { ...EMPTY_RUN, phases, hostUsages: [hostUsage] },
    ]);

    assert.ok(Buffer.byteLength(text) <= 131_072);
    assert.equal(
      (text.match(/<details>/gu) ?? []).length,
      (text.match(/<\/details>/gu) ?? []).length
    );
    assert.doesNotMatch(text, /Truncated at the report size limit/u);
    assert.equal(text.trim().endsWith("</details>"), true);

    assert.ok(
      text.indexOf("<summary>What do the terms and columns mean?</summary>") >
        0 &&
        text.indexOf("<summary>What do the terms and columns mean?</summary>") <
          text.indexOf("<summary>How many tokens and dollars")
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

test("renders copilot actor stages", () => {
  const evidence: CallEvidence = {
    tokens: "complete",
    lineage: "complete",
    actor: "complete",
    billing: { coverage: "complete", totalNanoAiu: 5, multipliers: [2] },
  };

  // Actor counters sum to the invocation's counters, so the allow-list keeps the actors.
  const { text: report } = renderDiagnostics([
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

  assert.match(
    report,
    /\| Effort \| Configured effort \|.*\n.*\n.* \| low \| high \|/u
  );

  const details = report.slice(report.indexOf("What billing records"));

  assert.deepEqual(
    details
      .slice(0, details.indexOf("</details>"))
      .split("\n")
      .filter((line) => line.startsWith("| implementation |")),
    [
      "| implementation | delegate | actor-1 | m | high | 1 | complete / complete / complete | 5 | 2 | — / partial |",
      "| implementation | subagent | actor-2 | m2 | — | 2 | complete / complete / complete | 5 | 2 | — / partial |",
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

const hostSummaryLines = (runs: readonly RunFacts[]) =>
  renderDiagnostics(runs)
    .text.split("\n")
    .filter(
      (line) =>
        line.startsWith("- Host:") || line.startsWith("- Coverage warning:")
    );

test("renders host lists from one and several hosts", () => {
  // The Summary names hosts without scoping which thread was measured.
  assert.deepEqual(hostSummaryLines([hostRun(["claude"], true)]), [
    "- Coverage warning: partial (rate table unavailable)",
    "- Host: claude · OS: linux",
  ]);
  assert.deepEqual(
    hostSummaryLines([hostRun(["claude"]), hostRun(["claude", "codex"])]),
    [
      "- Coverage warning: partial (host usage unavailable, rate table unavailable, subagent usage unavailable)",
      "- Host: claude, codex · OS: linux",
    ]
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

const reportOf = (f: { session: string }) =>
  fs.readFileSync(path.join(f.session, "diagnostics.md"), "utf-8");

const renderValue = ({ path: file }: { path: string | null }) =>
  readJson(
    defined(file),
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
      stat: () => ({ size: transcript.length, mtimeMs: 2000 }),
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
  assert.deepEqual([off.ok, off.summary], [true, "diagnostics off"]);
  assert.equal(fs.existsSync(path.join(f.session, "diagnostics.md")), false);
  assert.equal(fs.readFileSync(json, "utf-8"), "keep\n");

  configure(f, true);
  const output = await render(f);
  assert.equal(
    renderValue(output).path,
    path.join(f.session, "diagnostics.md")
  );
  assert.deepEqual(f.launches, []);
  assert.match(reportOf(f), /### Spend & Turns by Role/u);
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

test("a render prices from the skill rate table and its override, and estimates nothing without a table", () => {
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

  const costLine = () => {
    const { path: report } = optionalDiagnostics(
      f.session,
      { records: [], lastSeq: 0 },
      "complete",
      {
        manifest: readManifest(f.session),
        host: f.caller.host,
        deps: f.deps,
        config: readConfig(skill),
      }
    );

    return fs
      .readFileSync(defined(report), "utf-8")
      .split("\n")
      .find((line) => line.startsWith("- Cost:"));
  };

  const table = path.join(skill, "references", "pricing.json");

  const unpriced = /^- Cost: not estimated \(rate table unavailable\)/u;

  assert.match(defined(costLine()), unpriced, "missing table");
  fs.mkdirSync(path.dirname(table), { recursive: true });
  fs.writeFileSync(table, "{ not json");
  assert.match(defined(costLine()), unpriced, "unreadable table");

  writeJson(table, {
    asOf: "2026-11-19",
    source: ["https://example.test/pricing"],
    models: { alpha: { rates: { input: 2, output: 2 } } },
  });
  assert.match(defined(costLine()), /^- Cost: ~\$2\.00 /u);

  writeJson(path.join(skill, "config.local.jsonc"), {
    pricing: { alpha: { rates: { input: 1, output: 1 } }, bad: "x" },
  });
  assert.match(
    defined(costLine()),
    /^- Cost: ~\$1\.00 /u,
    "an override replaces the shipped rate, and a malformed entry is ignored"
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

  const rendered = reportOf(f);

  assert.equal(counter.reads, 1);
  assert.match(rendered, /\| claude \| 12 \|/u);
  assert.doesNotMatch(rendered, /secret transcript/u);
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
  assert.match(reportOf(f), /\| claude \| 12 \|/u);

  const invokeResult4 = await invoke(f, "report", "complete");

  assert.equal(invokeResult4.exit, 0);
  assert.match(reportOf(f), /\| claude \| 12 \|/u);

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

  for (const line of [renderValue(missing).warning, missing.summary]) {
    assert.ok(line?.includes(retroPath) === true, line);
    assert.ok(line.includes("merge retro notes"), line);
  }

  writeJson(retroPath, []);
  const merged = await render(f);
  assert.equal(merged.ok, true);
  assert.equal(renderValue(merged).warning, undefined);
  assert.ok(!merged.summary.includes("merge retro notes"));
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
      assert.ok(output.summary.includes(defined(value.warning)));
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
  writeJson(
    path.join(
      f.session,
      ".state",
      "results",
      "brief-explorer-00000000-0000-4000-8000-000000000001.json"
    ),
    { kind: "map" }
  );
  const output = await render(f);
  assert.equal(output.ok, true);

  const { warning } = renderValue(output);

  assert.ok(output.summary.includes(warning ?? ""));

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

test("reserve responder renders beside the failed target slot on the critical-path row", () => {
  const f = sessionFixture({ memory: true });

  const markdown = fs.readFileSync(
    writeDiagnosticsPair(f.session, [
      {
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
      },
    ]).path,
    "utf-8"
  );

  assert.match(
    markdown,
    /\| review \| 1 \| codex\[0\] → claude\[0\] \| <1s \| <1s \| <1s \| ✓ \|/u
  );
  assert.match(
    markdown,
    /\| review \| 1 \| native\[0\] \| <1s \| <1s \| <1s \| — \|/u
  );
});

const TIMING_REVIEW = "review-0123456789abcdef";

const timedRound = (
  slots: NonNullable<RunFacts["roundTiming"]>[number]["slots"]
) => {
  const f = sessionFixture({ memory: true });

  const { path: markdown } = writeDiagnosticsPair(f.session, [
    {
      ...EMPTY_RUN,
      outcome: "complete",
      roundTiming: [{ review: TIMING_REVIEW, round: 1, slots }],
    },
  ]);

  const json: unknown = JSON.parse(
    fs.readFileSync(path.join(f.session, "diagnostics.json"), "utf-8")
  );

  return {
    markdown: fs.readFileSync(markdown, "utf-8"),
    json: isRecord(json) ? json : {},
  };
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

const cell = (slot: string, ...cells: string[]) =>
  new RegExp(
    `\\| review \\| 1 \\| ${slot.replaceAll(/[[\]]/gu, "\\$&")} \\| ${cells.join(" \\| ")} \\|`,
    "u"
  );

test("round timing marks a lower-bound critical slot and names each unmeasured slot's reason", () => {
  const { markdown } = timedRound([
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
  assert.match(markdown, /\| review \| 1 \| 3s \(lower bound\) \|/u);
});

test("round timing measures a slot by its valid attempt and times a native slot from its subagent", () => {
  const { json } = timedRound([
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

  const report = reportOf(f);

  assert.match(report, /- Runs: 3 ·/u);
  assert.deepEqual(renderValue(on).warnings, [
    "increment I03 session unreadable; omitted from report",
  ]);
  assert.match(on.summary, /increment I03 session unreadable/u);
});

test("a failed capture-row read leaves the render partial with one unreadable issue", async () => {
  const f = diagnosedSession();

  captureRuns(f.session, []);
  dropDocs(f.session);

  await render(f);
  assert.match(reportOf(f), /Collection health: partial/u);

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

  const { text } = renderDiagnostics([facts]);
  // The recovery list opens the collapsed execution section and is not a Summary line.
  assert.match(
    text,
    /<details>\r?\n<summary>[^\n]*<\/summary>\r?\n\r?\n- Explicit review recovery/u
  );
  assert.equal(text.split("Explicit review recovery").length, 2);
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

test("no rounds-past-cap bullet without a recorded cap or a round above it", () => {
  const reviews = [pastCapRow(1), pastCapRow(2), pastCapRow(3)];

  for (const roundTiming of [[], capTiming(pastCapReview, 3)]) {
    const { text: report } = renderDiagnostics([
      { ...EMPTY_RUN, reviews, roundTiming },
    ]);

    assert.match(report, /### Review health/u);
    assert.doesNotMatch(report, /Rounds past cap/u);
  }
});

test("a multi-run report prefixes each rounds-past-cap and review-choice line with its run number", () => {
  assert.deepEqual(
    pastCapLines(
      renderDiagnostics([pastCapRun("failed"), pastCapRun("clean")]).text
    ),
    [
      "- Rounds past cap: run 1 review (cap 1): R2 failed",
      "- Rounds past cap: run 2 review (cap 1): R2 clean",
    ]
  );
  assert.deepEqual(
    choiceLines(renderDiagnostics([choiceRun(1), choiceRun(2)]).text),
    [
      "- Fix choices: run 1 review: 1 proposed, 0 alternative",
      "- Fix choices: run 2 review: 2 proposed, 0 alternative",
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

const choiceLines = (report: string) =>
  report
    .split("\n")
    .filter((line) => /^- (?:Fix choices|Step-backs):/u.test(line));

test("review health lists fix-choice counts and step-backs in ledger order, and omits an empty part", () => {
  const linesOf = (entry: ReturnType<typeof choiceEntry>) =>
    choiceLines(
      renderDiagnostics([
        { ...EMPTY_RUN, reviews: [pastCapRow(1)], reviewChoices: [entry] },
      ]).text
    );

  const stepBacks = [
    { round: 2, outcome: "patch" as const },
    { round: 2, outcome: "patch" as const },
    { round: 3, outcome: "rewrite" as const },
  ];

  assert.deepEqual(
    linesOf(choiceEntry({ proposed: 3, alternative: 1, stepBacks })),
    [
      "- Fix choices: review: 3 proposed, 1 alternative",
      "- Step-backs: review: R2 patch, R2 patch, R3 rewrite",
    ]
  );
  assert.deepEqual(linesOf(choiceEntry({ proposed: 2 })), [
    "- Fix choices: review: 2 proposed, 0 alternative",
  ]);
  assert.deepEqual(linesOf(choiceEntry({ stepBacks })), [
    "- Step-backs: review: R2 patch, R2 patch, R3 rewrite",
  ]);
});

test("review health renders for a run whose only review fact is a review-choice entry", () => {
  const { text: report } = renderDiagnostics([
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

  const [health = ""] = defined(report.split("### Review health")[1]).split(
    "\n## "
  );

  assert.deepEqual(choiceLines(health), [
    "- Fix choices: review: 0 proposed, 1 alternative",
    "- Step-backs: review: R2 re-author",
  ]);
  assert.doesNotMatch(health, /\| Review \|/u);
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

const verificationLine = (...runs: RunFacts[]) =>
  renderDiagnostics(runs)
    .text.split("\n")
    .find((line) => line.startsWith("- Verification:"));

test("the verification line sums runs without host usage and names only untimed cycles", () => {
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

  assert.equal(
    verificationLine(timed),
    "- Verification: 1 cycle · 1m 0s · 1 report returned"
  );
  assert.equal(
    verificationLine(timed, untimed),
    "- Verification: 3 cycles · 3m 0s · 2 reports returned (1 without a recorded start)"
  );
  assert.equal(verificationLine(verificationRun()), undefined);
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

  assert.throws(
    () =>
      writeDiagnosticsPair(f.session, [
        Object.assign(structuredClone(EMPTY_RUN), { retroState: "bad" }),
      ]),
    TypeError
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
    assert.match(reportOf(f), /^# Dispatch diagnostics/u);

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

  writeDiagnosticsPair(f.session, [canaryRun], undefined);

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

      const written = writeDiagnosticsPair(session, [facts]);
      const report = fs.readFileSync(written.path, "utf-8");
      assert.match(report, /host sessions unread 1/u);
      assert.equal(
        reportTable(report, "### Review round workload")[0]?.["Host tokens"],
        "—"
      );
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
      schemaVersion: serializeDiagnostics({ truncated: true }).schemaVersion,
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

  const report = () =>
    fs.readFileSync(writeDiagnosticsPair(f.session, [run]).path, "utf-8");

  for (const day of [1, 2, 3]) {
    earlier(day, { state: "exact", value: 1000 });
  }

  assert.match(report(), /- Against earlier runs: .+ · 3 earlier runs$/mu);

  // A span that is no object makes the read of the earlier reports throw.
  earlier(4, 5);
  assert.match(report(), /- Against earlier runs: —$/mu);
});
