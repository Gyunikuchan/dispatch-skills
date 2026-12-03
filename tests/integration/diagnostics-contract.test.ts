import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import {
  CATEGORIES,
  DIAGNOSTIC_LIMITS,
} from "../../skills/dispatch/scripts/toolkit/domain/diagnostics.ts";
import { OVERLAY_ROOT } from "./scan.ts";

const read = (name: string) =>
  fs.readFileSync(path.join(OVERLAY_ROOT, "skills/dispatch/", name), "utf-8");

test("phase prose records bounded retro observations as a JSON array", () => {
  const instruction = read("references/diagnostics.md");
  assert.ok(
    Buffer.byteLength(instruction.replaceAll(/\r?\n/gu, "\r\n")) <=
      DIAGNOSTIC_LIMITS.instructionBytes
  );
  assert.match(
    instruction,
    /merge your terse notes into the JSON array at `<session>\/\.state\/retro\.json` yourself/u
  );
  assert.match(
    instruction,
    /Without notes, add nothing; if no file, write `\[\]`/u
  );
  assert.match(instruction, /Then run `diagnostics render`/u);
  assert.match(
    instruction,
    /Collection or a failed merge is never a workflow gate/u
  );
  assert.ok(instruction.includes("JSON array"));
  assert.ok(instruction.includes("<session>/.state/retro.json"));
  assert.ok(
    instruction.includes("{id,component,category,evidence,impact,proposedFix}")
  );
  assert.ok(instruction.includes("unique ids"));
  assert.ok(instruction.includes("1-48 A-Za-z0-9_- chars"));

  for (const key of Object.keys(CATEGORIES)) {
    assert.ok(instruction.includes(`\`${key}\``), key);
  }

  assert.ok(
    instruction.includes(`at most ${DIAGNOSTIC_LIMITS.fieldBytes} bytes`)
  );
  assert.match(
    instruction,
    /Exclude repository, toolchain, and user-work issues/u
  );
  assert.match(instruction, /Fixes must hold on any repository and machine/u);
  assert.match(
    instruction,
    /no user source, objective, absolute paths, URLs, emails, UUIDs, or secrets/u
  );

  for (const term of [
    "valid empty",
    "missing",
    "unreadable",
    "malformed",
    "non-array",
    "workflow gate",
  ]) {
    assert.ok(instruction.includes(term), term);
  }

  assert.ok(read("SKILL.md").includes("returned `instructions`"));
});

test("phase prose completes the report before cleaning owned worktrees", () => {
  assert.match(
    read("references/verbs/implement.md"),
    /Complete the \[report\]\(\.\.\/toolkit\.md#report-complete\) after delivery and clean owned worktrees under \[worktree cleanup\]/u
  );
  assert.match(
    read("references/worktree-cleanup.md"),
    /report complete[\s\S]*worktree cleanup/u
  );

  assert.match(read("references/worktree-cleanup.md"), /unrelated/u);
});

test("diagnostics retain privacy and measurement guidance", () => {
  const human = read("references/readme/troubleshooting.md");
  const concepts = read("references/readme/concepts.md");

  const format = read("references/diagnostics-format.md");

  assert.ok(
    (read("references/toolkit.md").split("### diagnostics render")[1] ?? "")
      .split(/^#{2,3} /mu)[0]
      ?.includes("Format: [diagnostics format](diagnostics-format.md).") ===
      true
  );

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
    assert.ok(format.includes(`\`${label}\``), label);
  }

  assert.ok(format.includes("### Spend & Turns by Role"));
  assert.ok(format.includes("### Spend & Turns by Stage"));
  assert.ok(format.includes("### Turns & context efficiency by agent"));
  assert.ok(format.includes("### Responder yield"));
  assert.ok(format.includes("## Review health"));
  assert.ok(!format.includes("Review CLI attempt spans"));
  assert.ok(!format.includes("Review yield by slot"));
  assert.ok(
    concepts.includes("Captured CLI attempts retain reported provider usage")
  );
  assert.ok(concepts.includes("Native timing and usage"));

  for (const term of [
    "marks an unavailable value",
    "cost estimate in USD",
    "full conversation totals",
    "work, pauses and scheduling",
    "Review `diagnostics.md` before sharing it",
    "Total storage loss",
    "effective configuration",
    "Native slots",
    "No findings does not prove complete collection",
    "zero unpriced units",
    "matched input and event columns",
  ]) {
    assert.ok(human.includes(term), term);
  }
});

test("diagnostics instructions specify grounding retro items and yield format", () => {
  const instruction = read("references/diagnostics.md");
  assert.ok(instruction.includes("id: grounding-<phase>"));
  assert.ok(instruction.includes("component: references/grounding.md"));
  assert.ok(instruction.includes("category: information-access"));
  assert.ok(
    instruction.includes(
      "evidence: map <n>, nested <n>, research <n>, not-covered <n>, yield <changed>/<launched>, tokens <per explorer from launch notice, else unavailable>"
    )
  );
  assert.match(
    instruction,
    /`yield` counts nested and research explorers whose reply changed a REQ, DEC, scope or blast radius/u
  );
  assert.doesNotMatch(instruction, /\b(?:gap|scout)\b/iu);
  assert.doesNotMatch(read("SKILL.md"), /grounding-<phase>/u);
});

test("diagnostics code and docs hold no removed report label", () => {
  const removed =
    /Measured duration|billed tokens|observed rows|total subagent coverage unknown|reviewerTurnsPartial|subject [0-9a-f]{16}|· attempt /iu;

  const lines = read("references/toolkit.md").split(/\r?\n/u);
  const start = lines.indexOf("### diagnostics render");

  const next = lines.findIndex(
    (line, index) => index > start && /^(?:## |### )/u.test(line)
  );

  const section = lines.slice(start, next === -1 ? undefined : next).join("\n");

  assert.notEqual(start, -1);
  assert.ok(!section.includes("### integrate"));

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
    "references/toolkit.md#diagnostics-render": section,
    "references/diagnostics-format.md": read(
      "references/diagnostics-format.md"
    ),
    "references/readme/troubleshooting.md": read(
      "references/readme/troubleshooting.md"
    ),
  };

  for (const [name, text] of Object.entries(texts)) {
    assert.doesNotMatch(text, removed, name);
  }
});

test("retro guidance defines instruction-clarity triggers", () => {
  const instruction = read("references/diagnostics.md");

  for (const trigger of [
    /two Dispatch rules conflict/u,
    /wording forced a guess/u,
    /stale or dangling reference/u,
    /missing step/u,
    /misleading refusal or hint text/u,
  ]) {
    assert.match(instruction, trigger);
  }

  assert.match(
    instruction,
    /`component` is one rule home; `evidence` cites the other as skill-relative file and heading\. Quote no rule text\./u
  );
  assert.match(
    instruction,
    /recovery, handoff, workflow-order[^\n]*`correctness`/u
  );
  assert.match(instruction, /tool friction[^\n]*`instruction-clarity`/u);
});
