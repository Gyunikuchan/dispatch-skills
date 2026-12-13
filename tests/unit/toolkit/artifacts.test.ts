import assert from "node:assert/strict";
import { test } from "node:test";

import { canonicalMarkdown } from "../../../skills/dispatch/scripts/lib/canonical-markdown.ts";
import { sha256 } from "../../../skills/dispatch/scripts/lib/hash.ts";
import { artifactHash } from "../../../skills/dispatch/scripts/toolkit/artifacts.ts";
import { confirmGate } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { ledgerRow } from "./helpers/ledger-row.ts";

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

test("a confirmation of the full-source spec hash is missing-confirmation", () => {
  const source = spec("draft");
  const preUpgrade = `sha256:${sha256(canonicalMarkdown(source))}`;

  const fold = {
    records: [
      ledgerRow({
        seq: 1,
        kind: "confirm",
        by: "user",
        key: "confirm",
        at: "now",
        data: { spec: preUpgrade },
      }),
    ],
    lastSeq: 1,
  };

  assert.notEqual(preUpgrade, artifactHash("spec", source));
  assert.deepEqual(confirmGate(fold, artifactHash("spec", source)), {
    allowed: false,
    reason: "missing-confirmation",
  });
  assert.deepEqual(confirmGate(fold, preUpgrade), { allowed: true });
});
