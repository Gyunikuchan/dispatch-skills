import assert from "node:assert/strict";
import { test } from "node:test";

import { mergeEvidence } from "../../../../skills/dispatch/scripts/lib/usage/folds.ts";
import type { CallEvidence } from "../../../../skills/dispatch/scripts/lib/usage/store.ts";
import { defined } from "../../../helpers/guards.ts";

const evidence = (multiplier: number): CallEvidence => ({
  tokens: "complete",
  lineage: "complete",
  actor: "complete",
  billing: {
    coverage: "complete",
    totalNanoAiu: 10,
    multipliers: [multiplier],
    statuses: ["complete"],
  },
});

test("Copilot billing folds retain partial subtotals without complete missing or capped evidence", () => {
  const missing = defined(
    mergeEvidence(
      [
        evidence(1),
        {
          ...evidence(2),
          lineage: "unknown",
          billing: { coverage: "unknown" },
        },
      ],
      true
    )
  );

  assert.equal(missing.billing.totalNanoAiu, 10);
  assert.equal(missing.billing.coverage, "partial");
  assert.equal(missing.lineage, "partial");
  assert.equal(missing.tokens, "complete");

  const capped = defined(
    mergeEvidence(
      Array.from({ length: 9 }, (_, i) => evidence(i)),
      true
    )
  );

  assert.equal(capped.billing.totalNanoAiu, 90);
  assert.equal(capped.billing.multipliers?.length, 8);
  assert.equal(capped.billing.coverage, "partial");
});
