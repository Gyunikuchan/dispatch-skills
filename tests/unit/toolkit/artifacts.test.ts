import assert from "node:assert/strict";
import { test } from "node:test";

import { artifactHash } from "../../../skills/dispatch/scripts/toolkit/artifacts.ts";

const spec = (status: string) =>
  [
    "# Importer",
    "",
    `> **Status:** ${status}`,
    "",
    "## At a Glance",
    "",
    "- **What:** Import rows.",
    "",
    "## Requirements",
    "",
    "> **Status:** a quoted line outside the header block stays governed.",
    "",
  ].join("\n");

test("a spec hash ignores the Status line of its header block only", () => {
  const draft = artifactHash("spec", spec("draft"));

  assert.equal(
    artifactHash("spec", spec('approved by user — "Confirm" (2026-12-13)')),
    draft
  );

  const body = spec("draft").replace("Import rows.", "Import all rows.");
  assert.notEqual(artifactHash("spec", body), draft);

  const quoted = spec("draft").replace("a quoted line", "another quoted line");
  assert.notEqual(artifactHash("spec", quoted), draft);
});
