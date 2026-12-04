import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import {
  CATEGORIES,
  COMPONENTS,
  DIAGNOSTIC_LIMITS,
} from "../../skills/dispatch/scripts/toolkit/domain/diagnostics.ts";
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
    "Cache-read share",
    "User turns",
    "LLM turns",
    "Tool calls (tool turns)",
    "Rate basis",
    "Uncached input / turn",
    "Dispatch role",
    "Attempt id",
    "diagnostics.json",
  ]) {
    // NOTE: parity: diagnostics-render.ts and diagnostics-types.ts emit each column label.
    assert.ok(format.includes(`\`${label}\``), label);
  }

  for (const heading of [
    "### Spend & Turns by Role",
    "### Spend & Turns by Stage",
    "### Turns & context efficiency by agent",
    "### Responder yield",
    "## Review health",
  ]) {
    // NOTE: parity: diagnostics-render.ts emits each report heading.
    assert.ok(format.includes(heading), heading);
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
  assert.ok(instruction.includes("id: grounding-<phase>"));
  assert.ok(COMPONENTS.has("references/grounding.md"));
  assert.ok(instruction.includes("component: references/grounding.md"));
  assert.ok("information-access" in CATEGORIES);
  assert.ok(instruction.includes("category: information-access"));
});

// NOTE: the removed report labels must not return to the diagnostics code.
test("diagnostics code holds no removed report label", () => {
  const removed =
    /Measured duration|billed tokens|observed rows|total subagent coverage unknown|reviewerTurnsPartial|subject [0-9a-f]{16}|· attempt /iu;

  const texts = {
    "scripts/toolkit/domain/diagnostics-render.ts": read(
      "scripts/toolkit/domain/diagnostics-render.ts"
    ),
    "scripts/toolkit/diagnostics.ts": read("scripts/toolkit/diagnostics.ts"),
    "scripts/toolkit/domain/diagnostics-types.ts": read(
      "scripts/toolkit/domain/diagnostics-types.ts"
    ),
    "scripts/toolkit/domain/diagnostics-gates.ts": read(
      "scripts/toolkit/domain/diagnostics-gates.ts"
    ),
    "scripts/toolkit/domain/diagnostics-heuristics.ts": read(
      "scripts/toolkit/domain/diagnostics-heuristics.ts"
    ),
    "scripts/toolkit/domain/diagnostics-json.ts": read(
      "scripts/toolkit/domain/diagnostics-json.ts"
    ),
  };

  for (const [name, text] of Object.entries(texts)) {
    assert.doesNotMatch(text, removed, name);
  }
});
