import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import type { JsonObject } from "../../../skills/dispatch/scripts/lib/json.ts";
import { hasCleanupCheckpoint } from "../../../skills/dispatch/scripts/toolkit/cleanup-checkpoint.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { narrow, text, withFields } from "../../helpers/guards.ts";
import { snapshot } from "./repo-snapshot.ts";
import { planSource, toolkitRepo } from "./toolkit-repo.ts";

// Shared fixtures of the test-cleanup e2e files: an integration at the checked, landed state and the cleanup payload helpers.
export const target = "tests/step.test.ts";

const source = planSource.replace(
  "#### [MODIFY] src/file.ts",
  `#### [MODIFY] src/file.ts\n- Purpose: implements behavior.\n#### [NEW] ${target}`
);

assert.notEqual(source, planSource, "the changed file heading is in the plan");

export type Repo = Awaited<ReturnType<typeof toolkitRepo>>;

// Each call gets its own copy of one build.
const integratedState = snapshot("test-cleanup-integrated", async () => {
  const r = await toolkitRepo(source);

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

  return { r };
});

export const integrated = async () => {
  const { r } = await integratedState();

  return r;
};

export const cleanupFile = (r: Repo, data: JsonObject) => {
  const file = path.join(r.session, "cleanup.json");

  fs.writeFileSync(file, JSON.stringify(data));

  return file;
};

export const commit = async (
  r: Repo,
  data: JsonObject,
  hook?: Parameters<Repo["run"]>[1],
  reason: string[] = ["--reason", "remove step tests"]
) =>
  await r.run(
    ["worktree", "commit", ...reason, "--test-cleanup", cleanupFile(r, data)],
    hook
  );

export const cleanups = (r: Repo) =>
  foldLedger(r.session).records.filter(
    (row) => row.data.phase === "test-cleanup"
  );

export const removal = { deleted: 2, merged: 1 };

export const zeroCounts = { deleted: 0, merged: 0 };

export const hasCheckpoint = async (r: Repo) =>
  await hasCleanupCheckpoint(
    foldLedger(r.session),
    r.deps,
    r.integration,
    r.git(["rev-parse", "HEAD"], r.integration)
  );

export const noReason: string[] = [];

export const crashAfterCommit: Parameters<Repo["run"]>[1] = (point) => {
  if (point === "commit:after-commit") {
    throw new Error("crash");
  }
};

export const subject = (r: Repo) =>
  r.git(["log", "-1", "--format=%s"], r.integration);
