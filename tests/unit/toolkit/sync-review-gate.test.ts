import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { readManifest } from "../../../skills/dispatch/scripts/lib/session.ts";
import { deliveryReadiness } from "../../../skills/dispatch/scripts/toolkit/delivery-gates.ts";
import { integrationRecord } from "../../../skills/dispatch/scripts/toolkit/integration-state.ts";
import { appendRecords } from "../../../skills/dispatch/scripts/toolkit/ledger-append.ts";
import {
  currentHashes,
  foldLedger,
} from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { binding } from "../../../skills/dispatch/scripts/toolkit/records.ts";
import { FILE_PLAN } from "../../helpers/artifacts.ts";
import { defined } from "../../helpers/guards.ts";
import { checkRepo } from "./helpers/check-fixture.ts";
import type { CheckRepo } from "./helpers/check-fixture.ts";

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

// A finished clean review round at `head`, as `review run` leaves it.
const reviewed = (r: CheckRepo, head: string) => {
  const { records } = foldLedger(r.session);

  const dir = path.join(r.session, ".state/reviews/code-integration/round-1");
  const hashes = currentHashes(r.root, binding(foldLedger(r.session)));

  const { base } = defined(
    integrationRecord(foldLedger(r.session)),
    "opened"
  ).data;

  fs.mkdirSync(path.join(dir, "gen-1/slots"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "round.json"),
    JSON.stringify({
      round: 1,
      startSeq: records.length,
      generation: 1,
      cap: 3,
      roster: [{ slot: "reviewer" }, { slot: "unused-reserve", reserve: true }],
      mode: "full",
      scope: "Full review",
      artifacts: hashes,
      spec: { path: path.join(r.root, "work.spec.md"), hash: hashes.spec },
      target: { base, head },
    })
  );
  fs.writeFileSync(
    path.join(dir, "gen-1/slots/reviewer.json"),
    JSON.stringify({
      slot: "reviewer",
      state: "done",
      text: '{"status":"CLEAN","findings":[]}',
    })
  );
  fs.writeFileSync(
    path.join(dir, "findings.json"),
    JSON.stringify({
      review: "code-integration",
      round: 1,
      failed: [],
      findings: [],
    })
  );
};

// The gate after a sync that hand-resolved `resolved`, with the checks current and the review at the merged head.
const gateAfterSync = async (resolved: string[]) => {
  const r = await checkRepo(generatedPlan, files);

  try {
    const checked = await r.run(["check", "run"]);

    assert.equal(checked.exit, 0, JSON.stringify(checked));

    const head = await r.gitOut(["rev-parse", "HEAD"], r.integration);

    reviewed(r, head);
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
