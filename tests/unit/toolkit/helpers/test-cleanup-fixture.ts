import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import type { JsonObject } from "../../../../skills/dispatch/scripts/lib/json.ts";
import { hasCleanupCheckpoint } from "../../../../skills/dispatch/scripts/toolkit/cleanup-checkpoint.ts";
import { foldLedger } from "../../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { rowsOf } from "../../../../skills/dispatch/scripts/toolkit/records.ts";
import { FILE_PLAN } from "../../../helpers/artifacts.ts";
import { narrow, text, withFields } from "../../../helpers/guards.ts";
import { checkRepo } from "./check-fixture.ts";
import type { CheckRepo } from "./check-fixture.ts";
import { skipLowApproval } from "./session.ts";

// Shared fixtures of the test-cleanup files: an integration at the checked, landed state and the cleanup payload helpers.
export const target = "tests/step.test.ts";

const source = FILE_PLAN.replace(
  "#### [MODIFY] src/file.ts",
  `#### [MODIFY] src/file.ts\n- Purpose: implements behavior.\n#### [NEW] ${target}`
);

assert.notEqual(source, FILE_PLAN, "the changed file heading is in the plan");

export const integrated = async () => {
  const r = await checkRepo(source);

  skipLowApproval(r);
  await r.level();

  const made = await r.run(["worktree", "create", "T1"]);

  assert.equal(made.output.ok, true, JSON.stringify(made));

  const { path: writerRel } = narrow(made.value, withFields({ path: text }));

  const writer = path.join(r.session, writerRel);

  fs.mkdirSync(path.join(writer, "tests"), { recursive: true });
  fs.writeFileSync(path.join(writer, target), "step\n");

  const landed = await r.run(["worktree", "land", "T1"]);

  assert.equal(landed.exit, 0, JSON.stringify(landed.output));

  const checked = await r.run(["check", "run"]);

  assert.equal(checked.output.ok, true);

  return r;
};

const cleanupFile = (r: CheckRepo, data: JsonObject) => {
  const file = path.join(r.session, "cleanup.json");

  fs.writeFileSync(file, JSON.stringify(data));

  return file;
};

export const commit = async (
  r: CheckRepo,
  data: JsonObject,
  hook?: Parameters<CheckRepo["run"]>[1],
  reason: string[] = ["--reason", "remove step tests"]
) =>
  await r.run(
    ["worktree", "commit", ...reason, "--test-cleanup", cleanupFile(r, data)],
    hook
  );

export const cleanups = (r: CheckRepo) =>
  rowsOf(foldLedger(r.session), "integrate", "test-cleanup");

export const removal = { deleted: 2, merged: 1 };

export const zeroCounts = { deleted: 0, merged: 0 };

export const hasCheckpoint = async (r: CheckRepo) =>
  await hasCleanupCheckpoint(
    foldLedger(r.session),
    r.deps,
    r.integration,
    await r.gitOut(["rev-parse", "HEAD"], r.integration)
  );

export const noReason: string[] = [];

export const crashAfterCommit: Parameters<CheckRepo["run"]>[1] = (point) => {
  if (point === "commit:after-commit") {
    throw new Error("crash");
  }
};

export const subject = async (r: CheckRepo) =>
  await r.gitOut(["log", "-1", "--format=%s"], r.integration);
