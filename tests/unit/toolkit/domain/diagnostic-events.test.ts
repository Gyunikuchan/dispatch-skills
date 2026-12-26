import assert from "node:assert/strict";
import { test } from "node:test";

import { MAX_RESPONSE_AGENTS } from "../../../../skills/dispatch/scripts/lib/usage/folds.ts";
import { isActorAgent } from "../../../../skills/dispatch/scripts/toolkit/domain/diagnostic-events.ts";

test("diagnostic actor aliases accept exactly the serials the usage collector mints", () => {
  const cap = MAX_RESPONSE_AGENTS;

  assert.deepEqual(
    [
      "actor-1",
      `actor-${cap}`,
      `actor-${cap + 1}`,
      "actor-0",
      "actor-01",
      "actor-x",
    ].map(isActorAgent),
    [true, true, false, false, false, false]
  );
});
