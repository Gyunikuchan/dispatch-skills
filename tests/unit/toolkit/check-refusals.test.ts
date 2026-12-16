import assert from "node:assert/strict";
import { test } from "node:test";

import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import {
  appendRecords,
  foldLedger,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { sessionFixture } from "./helpers/session.ts";

const PLAN = [
  "# Work",
  "",
  "## Task Map",
  "| ID | Title | Outcome | Prerequisites | Criteria |",
  "| --- | --- | --- | --- | --- |",
  "| T1 | File | Works | none | SC1 |",
  "",
  "## Proposed Changes",
  "### T1 — File",
  "#### [MODIFY] src/file.ts",
  "- Purpose: implements behavior.",
  "",
  "## Success Criteria",
  "",
  "- [SC1] File works",
  "",
  "<details>",
  "<summary>Verification fields (1)</summary>",
  "",
  "- [SC1]",
  "  - Changes: src/file.ts",
  '  - Check: `node -e "process.exit(0)"`',
  "  - Evidence: check",
  "",
  "</details>",
  "",
  "## Agent Details",
  "",
  "<details>",
  "<summary>Worker constraints, automated tests & design traceability</summary>",
  "",
  "### Automated Tests & Seams",
  "- `node -e \"process.stdout.write('contract')\"`",
  "",
  "</details>",
  "",
].join("\n");

test("check run names every unknown criterion with the valid ones and records nothing before it touches Git", async () => {
  const f = sessionFixture({ memory: true });

  try {
    f.artifact("work.spec.md", "# Spec\n");
    f.artifact("work.plan.md", PLAN);
    await appendRecords(
      f.session,
      {
        kind: "bind",
        key: "bind",
        by: "orchestrator",
        data: { spec: "work.spec.md", plan: "work.plan.md" },
      },
      f.deps
    );

    const before = foldLedger(f.session).records.length;

    // The fixture's Git throws, so only a refusal that precedes every Git call exits with this reason.
    const exit = await main(
      ["check", "run", "--criteria", "SC9, SC1, SC8", "--session", f.session],
      f.deps
    );

    const { reason, summary } = f.output();

    assert.equal(exit, 1);
    assert.equal(reason, "invalid-input");
    assert.match(summary ?? "", /SC9, SC8/u);
    assert.equal(foldLedger(f.session).records.length, before);
  } finally {
    f.cleanup();
  }
});
