import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { BANDS } from "../../skills/dispatch/scripts/lib/usage/rows.ts";
import {
  CATEGORIES,
  COMPONENTS,
  DIAGNOSTIC_LIMITS,
} from "../../skills/dispatch/scripts/toolkit/domain/diagnostics-types.ts";
import type { ReportModel } from "../../skills/dispatch/scripts/toolkit/domain/diagnostics-types.ts";
import { OVERLAY_ROOT } from "./scan.ts";

const read = (name: string) =>
  fs.readFileSync(path.join(OVERLAY_ROOT, "skills/dispatch/", name), "utf-8");

test("retro instruction matches the toolkit's field, id, category and size contract", () => {
  const instruction = read("references/diagnostics.md");
  assert.ok(
    Buffer.byteLength(instruction.replaceAll(/\r?\n/gu, "\r\n")) <=
      DIAGNOSTIC_LIMITS.instructionBytes
  );
  // NOTE: parity: diagnostics.ts reads `.state/retro.json` and emits this item shape in its uncollected hint.
  assert.ok(instruction.includes("<session>/.state/retro.json"));
  assert.ok(
    instruction.includes("{id,component,category,evidence,impact,proposedFix}")
  );
  // NOTE: parity: diagnostics-gates.ts validates ids with /^[A-Za-z0-9_-]{1,48}$/.
  assert.ok(instruction.includes("1-48 A-Za-z0-9_- chars"));

  for (const key of Object.keys(CATEGORIES)) {
    assert.ok(instruction.includes(`\`${key}\``), key);
  }

  assert.ok(
    instruction.includes(`at most ${DIAGNOSTIC_LIMITS.fieldBytes} bytes`)
  );
  assert.ok(
    instruction.includes(`max ${DIAGNOSTIC_LIMITS.observations} items`)
  );
});

test("phase prose completes the report before cleaning owned worktrees", () => {
  // NOTE: gate: cleanup removes the worktrees that hold the report evidence, so the report completes first.
  assert.match(
    read("references/worktree-cleanup.md"),
    /report complete[\s\S]*worktree cleanup/u
  );
});

test("diagnostics retain privacy and format labels the renderer emits", () => {
  const format = read("references/diagnostics-format.md");

  for (const label of [
    "Tokens (all classes)",
    "User turns",
    "LLM turns",
    "Tool calls (tool turns)",
    "Rate basis",
    "New input / turn",
    "Coverage",
    "Rounds",
    "Raised (M/S/C)",
    "Dispatch role",
    "At stake",
    "Cache rebuilds",
    "Attempt id",
    "diagnostics.json",
  ]) {
    // NOTE: parity: diagnostics-render.ts and diagnostics-types.ts emit each column label.
    assert.ok(format.includes(`\`${label}\``), label);
  }

  for (const heading of [
    "### Spend & Turns by Role",
    "### Spend & Turns by Tier",
    "### Spend & Turns by Stage",
    "### Turns & context efficiency by agent",
    "### Responder yield",
    "## Review health",
  ]) {
    // NOTE: parity: diagnostics-render.ts emits each report heading.
    assert.ok(format.includes(heading), heading);
  }

  for (const token of [
    "Glossary & metric definitions",
    "Finding details",
    "| # | At stake | Component | Finding |",
    "spec-stage.md#readers-and-document-layers",
  ]) {
    // NOTE: parity: diagnostics-render.ts emits each Tier-1 fold and table the format document describes.
    assert.ok(format.includes(token), token);
  }

  // NOTE: gate: privacy line; the report can hold session detail, so the user reviews it before sharing.
  assert.ok(
    read("references/readme/troubleshooting.md").includes(
      "Review `diagnostics.md` before sharing it"
    )
  );
});

test("grounding retro item names a component and category the toolkit accepts", () => {
  const instruction = read("references/diagnostics.md");
  // NOTE: parity: the toolkit picks grounding rows by the `grounding-` id prefix and names `grounding-<phase>` in its hint.
  assert.ok(instruction.includes("id `grounding-<phase>`"));
  assert.ok(COMPONENTS.has("references/grounding.md"));
  assert.ok(instruction.includes("component `references/grounding.md`"));
  assert.ok("information-access" in CATEGORIES);
  assert.ok(instruction.includes("category `information-access`"));
  assert.ok(
    instruction.includes(
      // NOTE: parity: the triage retro view parses this evidence form.
      "evidence `changed <n>, missed <n>, host <model>, explorer <model>; <main fact>`"
    )
  );
});

// NOTE: `serializeDiagnostics` spreads the untruncated model, so the model type names the JSON keys.
type DiagnosticsJson = Extract<ReportModel, { truncated: false }>;

// `satisfies` refuses a missing or extra key, so each set lists exactly the serialized keys.
const JSON_KEYS = {
  provenance: true,
  warnings: true,
  reconcile: true,
  summary: true,
  reviewHealth: true,
  roles: true,
  tiers: true,
  stages: true,
  costDrivers: true,
  grounding: true,
  tokensByPlatform: true,
  tokensByStage: true,
  phases: true,
  recovery: true,
  roundTiming: true,
  roundWorkload: true,
  agents: true,
  findings: true,
  invocations: true,
  omitted: true,
} satisfies Record<Exclude<keyof DiagnosticsJson, "truncated">, true>;

const AGENT_KEYS = {
  rows: true,
  noLabel: true,
  responseRows: true,
} satisfies Record<keyof DiagnosticsJson["agents"], true>;

type Row<
  K extends
    | "tiers"
    | "grounding"
    | "tokensByPlatform"
    | "tokensByStage"
    | "phases"
    | "roundTiming"
    | "roundWorkload"
    | "invocations",
> = DiagnosticsJson[K][number];

const NESTED_KEYS = {
  provenance: {
    version: true,
    build: true,
    verb: true,
    level: true,
    hosts: true,
    os: true,
    startedAt: true,
    rateBasis: true,
    collection: true,
    retroState: true,
  } satisfies Record<keyof DiagnosticsJson["provenance"], true>,
  "reviewHealth.roundRows": {
    run: true,
    review: true,
    round: true,
    totalRounds: true,
    wallMs: true,
    lowerBound: true,
    hostTurns: true,
    reviewerTurns: true,
    accepted: true,
    rejected: true,
    recurring: true,
  } satisfies Record<
    keyof DiagnosticsJson["reviewHealth"]["roundRows"][number],
    true
  >,
  tiers: {
    userTurns: true,
    tier: true,
    label: true,
    roles: true,
    coverage: true,
    limited: true,
    share: true,
    cost: true,
    tokens: true,
    cacheHit: true,
    llmTurns: true,
    toolCalls: true,
    toolTurns: true,
  } satisfies Record<keyof Row<"tiers">, true>,
  recovery: {
    coverage: true,
    extraLaunches: true,
    reworkLaunches: true,
    nudges: true,
    wrapUps: true,
    writerRelaunches: true,
    failedAttempts: true,
    failedDriverMs: true,
    wasteCost: true,
    wasteShare: true,
    wastePartial: true,
    byCause: true,
    reviewChurn: true,
  } satisfies Record<keyof DiagnosticsJson["recovery"], true>,
  phases: {
    run: true,
    phase: true,
    outcome: true,
    wallMs: true,
    driverMs: true,
    hostMs: true,
    userMs: true,
    invocations: true,
    input: true,
    cacheRead: true,
    cacheWrite: true,
    output: true,
    coverage: true,
    cost: true,
  } satisfies Record<keyof Row<"phases">, true>,
  tokensByPlatform: {
    platform: true,
    reasoning: true,
    input: true,
    cacheRead: true,
    cacheWrite: true,
    output: true,
    coverage: true,
    costNotes: true,
    cost: true,
  } satisfies Record<keyof Row<"tokensByPlatform">, true>,
  tokensByStage: {
    stage: true,
    platform: true,
    role: true,
    model: true,
    effort: true,
    reasoning: true,
    input: true,
    cacheRead: true,
    cacheWrite: true,
    output: true,
    coverage: true,
    costNotes: true,
    cost: true,
  } satisfies Record<keyof Row<"tokensByStage">, true>,
  grounding: {
    run: true,
    phase: true,
    evidence: true,
    assessment: true,
    proposedChange: true,
  } satisfies Record<keyof Row<"grounding">, true>,
  roundTiming: {
    run: true,
    review: true,
    round: true,
    slot: true,
    startOffsetMs: true,
    wallMs: true,
    slackMs: true,
    critical: true,
    lowerBound: true,
    unmeasured: true,
  } satisfies Record<keyof Row<"roundTiming">, true>,
  reconcile: {
    check: true,
    passed: true,
    values: true,
  } satisfies Record<keyof DiagnosticsJson["reconcile"][number], true>,
  roundWorkload: {
    run: true,
    review: true,
    round: true,
    kind: true,
    callsTotal: true,
    hostTokens: true,
    hostTurns: true,
    reviewerTurns: true,
  } satisfies Record<keyof Row<"roundWorkload">, true>,
  invocations: {
    run: true,
    id: true,
    phase: true,
    platform: true,
    model: true,
    effort: true,
    durationMs: true,
    outcome: true,
  } satisfies Record<keyof Row<"invocations">, true>,
  "agents.rows": {
    run: true,
    id: true,
    dispatchRole: true,
    cost: true,
    costPartial: true,
  } satisfies Record<keyof DiagnosticsJson["agents"]["rows"][number], true>,
  "agents.responseRows": {
    stage: true,
    role: true,
    basis: true,
    agent: true,
    dispatchRole: true,
    observed: true,
    coverage: true,
    matchedObserved: true,
    matchedUncachedInput: true,
    newInputPerTurn: true,
    model: true,
    cost: true,
    tokens: true,
    cacheHit: true,
    llmTurns: true,
    toolCalls: true,
    toolTurns: true,
  } satisfies Record<
    keyof DiagnosticsJson["agents"]["responseRows"][number],
    true
  >,
};

test("diagnostics-format.md lists the serialized JSON keys and the stored prompt bands", () => {
  const format = read("references/diagnostics-format.md");

  // NOTE: parity: the doc copies the key list of `serializeDiagnostics` and the `BANDS` order of the usage rows.
  const keys = Object.keys(JSON_KEYS).map((key) =>
    key === "agents"
      ? `\`agents\` (${Object.keys(AGENT_KEYS)
          .map((sub) => `\`${sub}\``)
          .join(", ")})`
      : `\`${key}\``
  );

  assert.ok(
    format.includes(`When \`truncated\` is \`false\`: ${keys.join(", ")}.`),
    "diagnostics.json key list"
  );
  assert.ok(
    format.includes(
      `prompt-size bands ${BANDS.slice(0, -1)
        .map((band) => `\`${band}\``)
        .join(", ")} and \`${BANDS.at(-1)}\``
    ),
    "prompt-size band list"
  );

  // NOTE: parity: the doc names each provenance key the model serializes.
  for (const key of Object.keys(NESTED_KEYS.provenance)) {
    assert.ok(format.includes(`\`${key}\``), key);
  }
});
