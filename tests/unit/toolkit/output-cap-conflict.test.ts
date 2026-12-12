import assert from "node:assert/strict";
import { test } from "node:test";

import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import { SUMMARY_MAX_BYTES } from "../../../skills/dispatch/scripts/toolkit/output.ts";
import {
  defined,
  listOf,
  readJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { PLAN, resumeSession } from "./helpers/resume-session.ts";

const PATHS = Array.from(
  { length: 60 },
  (_, i) => `src/conflict-${String(i).padStart(3, "0")}.ts`
);

// PLAN with T1 owning 60 files instead of src/file.ts.
const conflictPlan = PLAN.replace(
  "#### [MODIFY] src/file.ts\n- Purpose: implements file.",
  PATHS.map((p) => `#### [MODIFY] ${p}\n- Purpose: conflict.`).join("\n")
).replace("  - Changes: src/file.ts", `  - Changes: ${PATHS.join(", ")}`);

test("a conflict of 60 paths keeps every path in the result file and the printed summary within its byte cap", async () => {
  const s = await resumeSession(
    conflictPlan,
    Object.fromEntries(PATHS.map((p) => [p, "base\n"]))
  );

  try {
    await s.open();
    await s.launch("T1");
    await s.finish("T1");

    // The model holds no cherry-pick, so the pick stops with the unmerged paths that a real conflict leaves.
    s.git.fail(
      (args) => args.join(" ") === "rev-parse --verify CHERRY_PICK_HEAD",
      {
        exit: 1,
      }
    );
    s.git.fail((args) => args[0] === "cherry-pick", {
      exit: 1,
      stderr: "CONFLICT",
    });
    s.git.fail((args) => args.includes("--diff-filter=U"), {
      exit: 0,
      stdout: `${PATHS.join("\0")}\0`,
    });

    s.f.lines.length = 0;

    const exit = await main(
      ["worktree", "land", "T1", "--session", s.f.session],
      s.f.deps
    );

    const output = s.f.output();

    assert.equal(exit, 0, s.f.lines.join("\n"));
    assert.equal(output.reason, "conflict");
    assert.ok(
      Buffer.byteLength(output.summary) <= SUMMARY_MAX_BYTES,
      "the printed summary fits the cap"
    );

    assert.match(output.summary, /\+\d+ more in result/u);

    const { paths } = readJson(
      defined(output.path),
      withFields({ paths: listOf(text) })
    );

    assert.deepEqual(paths.toSorted(), PATHS);
  } finally {
    s.f.cleanup();
  }
});
