import assert from "node:assert/strict";
import { test } from "node:test";

import { BANDS } from "../../skills/dispatch/scripts/lib/usage/counters.ts";
import { COMPONENTS } from "../../skills/dispatch/scripts/toolkit/domain/components.ts";
import { FIELD_BYTES } from "../../skills/dispatch/scripts/toolkit/domain/diagnostics-gates.ts";
import { serializeDiagnostics } from "../../skills/dispatch/scripts/toolkit/domain/diagnostics-json.ts";
import { renderDiagnostics } from "../../skills/dispatch/scripts/toolkit/domain/diagnostics-render.ts";
import {
  CATEGORIES,
  MAX_OBSERVATIONS,
} from "../../skills/dispatch/scripts/toolkit/domain/retro-notes.ts";
import { EMPTY_RUN, invocation } from "../helpers/run-facts.ts";
import { readOverlay } from "./scan.ts";

const read = (name: string) =>
  readOverlay(`skills/dispatch/references/${name}`);

test("retro instruction matches the toolkit's field, id, category and size contract", () => {
  const instruction = read("diagnostics.md");
  // retro.ts reads `.state/retro.json` and states this item shape in its uncollected hint.
  assert.ok(instruction.includes("<session>/.state/retro.json"));
  assert.ok(
    instruction.includes(
      "{id,component,rule,category,evidence,impact,proposedFix}"
    )
  );
  // diagnostics-gates.ts validates ids with /^[A-Za-z0-9_-]{1,48}$/.
  assert.ok(instruction.includes("1-48 A-Za-z0-9_- chars"));

  for (const key of Object.keys(CATEGORIES)) {
    assert.ok(instruction.includes(`\`${key}\``), key);
  }

  for (const limit of [FIELD_BYTES, MAX_OBSERVATIONS]) {
    assert.match(
      instruction,
      new RegExp(String.raw`\b${String(limit)}\b`, "u")
    );
  }
});

test("grounding retro item names a component and category the toolkit accepts", () => {
  const instruction = read("diagnostics.md");
  // The toolkit picks grounding rows by the `grounding-` id prefix and names `grounding-<phase>` in its hint.
  assert.ok(instruction.includes("id `grounding-<phase>`"));
  assert.ok(COMPONENTS.has("references/grounding.md"));
  assert.ok(instruction.includes("component `references/grounding.md`"));
  assert.ok("information-access" in CATEGORIES);
  assert.ok(instruction.includes("category `information-access`"));
  assert.ok(
    instruction.includes(
      // The triage retro view parses this evidence form.
      "evidence `changed <n>, missed <n>, host <model>, explorer <model>; <main fact>`"
    )
  );
});

test("diagnostics-format.md names each serialized JSON key and prompt band", () => {
  const format = read("diagnostics-format.md");
  const { model } = renderDiagnostics([EMPTY_RUN]);

  for (const key of [
    ...Object.keys(serializeDiagnostics(model)),
    ...Object.keys(model.agents),
    ...Object.keys(model.provenance),
    ...BANDS,
  ]) {
    assert.ok(format.includes(`\`${key}\``), key);
  }
});

test("diagnostics serializes the documented Copilot billing rate basis", () => {
  const { model } = renderDiagnostics([
    {
      ...EMPTY_RUN,
      invocations: [
        invocation({
          platform: "copilot",
          model: "unlisted-model",
          usage: {
            input: 1000,
            output: 100,
            evidence: {
              tokens: "complete",
              lineage: "complete",
              actor: "complete",
              billing: {
                coverage: "complete",
                totalNanoAiu: 1e9,
                statuses: ["complete"],
                multipliers: [1],
              },
            },
          },
        }),
      ],
    },
  ]);

  const { rateBasis } = serializeDiagnostics(model).provenance;

  assert.equal(rateBasis.originCounts.billing, 1);
  assert.equal(rateBasis.matchCounts.billing, 1);
  assert.match(
    read("diagnostics-format.md"),
    /`originCounts` and `matchCounts` each include a `billing` count/u
  );
});
