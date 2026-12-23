import assert from "node:assert/strict";
import { test } from "node:test";

import { BANDS } from "../../skills/dispatch/scripts/lib/usage/rows.ts";
import { COMPONENTS } from "../../skills/dispatch/scripts/toolkit/domain/components.ts";
import {
  CATEGORIES,
  DIAGNOSTIC_LIMITS,
} from "../../skills/dispatch/scripts/toolkit/domain/diagnostics-types.ts";
import type { ReportModel } from "../../skills/dispatch/scripts/toolkit/domain/diagnostics-types.ts";
import { readOverlay } from "./scan.ts";

const read = (name: string) =>
  readOverlay(`skills/dispatch/references/${name}`);

test("retro instruction matches the toolkit's field, id, category and size contract", () => {
  const instruction = read("diagnostics.md");
  // NOTE: 1843 is the measured CRLF size with the cause-and-cost item, the triggers for every category and the grounding-round counts.
  assert.ok(
    Buffer.byteLength(instruction.replaceAll(/\r?\n/gu, "\r\n")) <= 1843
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

  for (const limit of [
    DIAGNOSTIC_LIMITS.fieldBytes,
    DIAGNOSTIC_LIMITS.observations,
  ]) {
    assert.match(
      instruction,
      new RegExp(String.raw`\b${String(limit)}\b`, "u")
    );
  }
});

test("grounding retro item names a component and category the toolkit accepts", () => {
  const instruction = read("diagnostics.md");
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

const PROVENANCE_KEYS = {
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
} satisfies Record<keyof DiagnosticsJson["provenance"], true>;

test("diagnostics-format.md names each serialized JSON key and prompt band", () => {
  const format = read("diagnostics-format.md");

  for (const key of [
    ...Object.keys(JSON_KEYS),
    ...Object.keys(AGENT_KEYS),
    ...Object.keys(PROVENANCE_KEYS),
    ...BANDS,
  ]) {
    assert.ok(format.includes(`\`${key}\``), key);
  }
});
