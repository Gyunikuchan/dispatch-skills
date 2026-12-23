import assert from "node:assert/strict";
import { test } from "node:test";

import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { deliveryReadiness } from "../../../skills/dispatch/scripts/toolkit/delivery-gates.ts";
import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { FILE_PLAN } from "../../helpers/artifacts.ts";
import { saveIntegrationRound } from "../../helpers/review-round.ts";
import { checkRepo } from "./helpers/check-fixture.ts";

// Two outputs that nobody edits by hand.
const generatedPlan = FILE_PLAN.replace(
  "- Purpose: implements behavior.\n",
  [
    "- Purpose: implements behavior.",
    "#### [GENERATED] gen.txt",
    '- Command: `node -e "0"`',
    "- Inputs: src/file.ts",
    "#### [GENERATED] gen-two.txt",
    '- Command: `node -e "0"`',
    "- Inputs: src/file.ts",
    "",
  ].join("\n")
);

const files = { "gen.txt": "gen\n", "gen-two.txt": "two\n" };

// The gate after a sync that hand-resolved `resolved`, with the checks current and the review at the merged head.
const gateAfterSync = async (resolved: string[]) => {
  const r = await checkRepo(generatedPlan, files);

  try {
    const checked = await r.run(["check", "run"]);

    assert.equal(checked.exit, 0, JSON.stringify(checked));

    const head = await r.gitOut(["rev-parse", "HEAD"], r.integration);

    saveIntegrationRound(r, head);
    await appendRecords(
      r.session,
      {
        kind: "integrate",
        by: "tool",
        data: {
          phase: "synced",
          from: head,
          to: head,
          head,
          merge: head,
          resolved,
        },
      },
      r.deps
    );

    const fold = foldLedger(r.session);

    return await deliveryReadiness(
      {
        session: r.session,
        manifest: readManifest(r.session),
        deps: r.deps,
        phases: {},
      },
      fold,
      r.integration
    );
  } finally {
    r.cleanup();
  }
};

test("a sync that hand-resolved only GENERATED paths owes no lite review, while a hand-resolved path owes one that names only that path", async () => {
  const generatedOnly = await gateAfterSync(["gen.txt", "gen-two.txt"]);

  assert.equal(generatedOnly?.reason, "verification-required");

  const mixed = await gateAfterSync(["gen.txt", "other.txt"]);

  assert.equal(mixed?.reason, "sync-review-required");
  assert.match(mixed?.message ?? "", /resolved other\.txt/u);
  assert.doesNotMatch(mixed?.message ?? "", /gen\.txt/u);
});
