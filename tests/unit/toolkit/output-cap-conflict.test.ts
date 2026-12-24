import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { SUMMARY_MAX_BYTES } from "../../../skills/dispatch/scripts/toolkit/output.ts";
import { listOf, text, withFields, narrow } from "../../helpers/guards.ts";
import { integrationDir } from "../../helpers/ledger-setup.ts";
import { expectCall } from "../../helpers/session-call.ts";
import { PLAN, resumeSession } from "./helpers/resume-session.ts";

const PATHS = Array.from(
  { length: 60 },
  (_, i) => `src/conflict-${String(i).padStart(3, "0")}.ts`
);

// PLAN with T1 owning 60 files instead of src/file.ts.
const conflictPlan = PLAN.replace(
  "#### [MODIFY] src/file.ts\n- Purpose: implements behavior.",
  PATHS.map((p) => `#### [MODIFY] ${p}\n- Purpose: conflict.`).join("\n")
);

test("a conflict of 60 paths keeps every path in the result file and the printed summary within its byte cap", async () => {
  const s = await resumeSession(
    conflictPlan,
    Object.fromEntries(PATHS.map((p) => [p, "base\n"]))
  );

  try {
    await s.open();

    const writer = await s.launch("T1");
    const integration = integrationDir(s.f.session);

    for (const file of PATHS) {
      fs.writeFileSync(path.join(writer, file), "writer\n");
      fs.writeFileSync(path.join(integration, file), "integration\n");
    }

    await s.finish("T1");
    s.git.commit(integration, "conflicting change");

    const { output, value } = await expectCall(s.f, 0, [
      "worktree",
      "land",
      "T1",
    ]);

    assert.equal(output.reason, "conflict");
    assert.ok(
      Buffer.byteLength(output.summary) <= SUMMARY_MAX_BYTES,
      "the printed summary fits the cap"
    );

    assert.match(output.summary, /\+\d+ more in result/u);

    const { paths } = narrow(value, withFields({ paths: listOf(text) }));

    assert.deepEqual(paths.toSorted(), PATHS);
  } finally {
    s.f.cleanup();
  }
});
