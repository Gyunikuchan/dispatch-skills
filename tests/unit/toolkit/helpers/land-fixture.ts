import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { parseJson } from "../../../../skills/dispatch/scripts/lib/json.ts";
import { foldLedger } from "../../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { rowsOf } from "../../../../skills/dispatch/scripts/toolkit/records.ts";
import { addCriterion, FILE_PLAN } from "../../../helpers/artifacts.ts";
import {
  defined,
  listOf,
  narrow,
  nullable,
  numeric,
  text,
  withFields,
} from "../../../helpers/guards.ts";
import { createdPath } from "../../../helpers/session-results.ts";
import type { CheckRepo } from "./check-fixture.ts";

const landSummary = withFields({
  tasks: listOf(
    withFields({
      task: text,
      launch: numeric,
      steps: withFields({ submit: text, integrate: text }),
      commit: text,
    })
  ),
  check: text,
});

export const summaryOf = (envelope: { summary: string }) => {
  const { tasks, check } = narrow(parseJson(envelope.summary), landSummary);

  return { tasks, check, only: defined(tasks[0]) };
};

export const landValue = withFields({
  tasks: listOf(
    withFields({
      task: text,
      launch: numeric,
      steps: withFields({ submit: text, integrate: text }),
      commit: text,
    })
  ),
  check: nullable(
    withFields({
      executed: numeric,
      reused: numeric,
      failed: listOf(text),
      checks: listOf(withFields({ command: text })),
    })
  ),
});

export const exited = async (r: CheckRepo, args: string[]) => {
  const { exit } = await r.run(args);

  return exit;
};

export const shape = (r: Pick<CheckRepo, "session">) =>
  foldLedger(r.session).records.map(
    ({ kind, data }) => `${kind}:${"phase" in data ? data.phase : ""}`
  );

export const write = async (
  r: CheckRepo,
  task = "T1",
  content = "writer\n"
) => {
  const fold = foldLedger(r.session);

  if (
    rowsOf(fold, "writer", "launched").length === 0 &&
    rowsOf(fold, "evidence").length === 0
  ) {
    const baseline = await r.run(["check", "run"]);

    assert.equal(baseline.exit, 0, JSON.stringify(baseline));
  }

  const made = await r.run(["worktree", "create", task]);

  assert.equal(made.exit, 0, JSON.stringify(made));

  fs.writeFileSync(
    path.join(r.session, createdPath(made), "src/file.ts"),
    content
  );
};

export const conflictInIntegration = async (r: CheckRepo) => {
  fs.writeFileSync(path.join(r.integration, "src/file.ts"), "integration\n");

  const prepared = await r.run(["worktree", "commit", "--reason", "prepare"]);

  assert.equal(prepared.exit, 0);
};

export const twoTasks = addCriterion(
  FILE_PLAN.replace(
    "| T1 | File | Works | none | SC1 |",
    "| T1 | File | Works | none | SC1 |\n| T2 | Other | Works | none | SC2 |"
  ).replace(
    "## Success Criteria",
    "### T2 — Other\n#### [MODIFY] src/file.ts\n- Purpose: other.\n\n## Success Criteria"
  ),
  {
    id: "SC2",
    title: "Other works",
    evidence: "check",
  }
);

// T2 adds a file of its own, so the two tasks land without a conflict.
export const independentTasks = twoTasks.replace(
  "### T2 — Other\n#### [MODIFY] src/file.ts",
  "### T2 — Other\n#### [NEW] src/other.ts"
);

assert.notEqual(independentTasks, twoTasks, "the T2 entry is in the plan");

/** Oldest first. */
export const doneRows = (r: Pick<CheckRepo, "session">) =>
  rowsOf(foldLedger(r.session), "integrate", "done");

export const ledgerEvidence = (r: Pick<CheckRepo, "session">) =>
  rowsOf(foldLedger(r.session), "evidence");
