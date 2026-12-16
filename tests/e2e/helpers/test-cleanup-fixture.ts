import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import type { JsonObject } from "../../../skills/dispatch/scripts/lib/json.ts";
import { hasCleanupCheckpoint } from "../../../skills/dispatch/scripts/toolkit/cleanup-checkpoint.ts";
import { integrate } from "../../../skills/dispatch/scripts/toolkit/integrate.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { submit } from "../../../skills/dispatch/scripts/toolkit/writers.ts";
import {
  listOf,
  narrow,
  optional,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { snapshot } from "./repo-snapshot.ts";
import { planSource, toolkitRepo } from "./toolkit-repo.ts";

// Shared fixtures of the test-cleanup e2e files: an integration at the checked, landed state and the cleanup payload helpers.
export const isStatuses = listOf(
  withFields({ criterion: text, state: text, reason: optional(text) })
);

export const target = "tests/step.test.ts";

export const source = planSource
  .replace(
    "#### [MODIFY] src/file.ts",
    `#### [MODIFY] src/file.ts\n- Purpose: implements behavior.\n#### [NEW] ${target}`
  )
  .replace(
    "  - Changes: src/file.ts",
    `  - Changes: src/file.ts, ${target}\n  - Tests: ${target}`
  );

export const twoCriteriaSource = [
  "# Work",
  "",
  "## Task Map",
  "| ID | Title | Outcome | Prerequisites | Criteria |",
  "| --- | --- | --- | --- | --- |",
  "| T1 | File | Works | none | SC1 |",
  "| T2 | Other | Works | none | SC2 |",
  "",
  "## Proposed Changes",
  "### T1 — File",
  "#### [MODIFY] src/file.ts",
  "- Purpose: implements behavior.",
  `#### [NEW] ${target}`,
  "- Purpose: implements behavior.",
  "",
  "### T2 — Other",
  "#### [NEW] src/other.ts",
  "- Purpose: implements behavior.",
  "#### [NEW] tests/other.test.ts",
  "- Purpose: tests other behavior.",
  "",
  "## Success Criteria",
  "",
  "- [SC1] File works",
  "- [SC2] Other works",
  "",
  "<details>",
  "<summary>Verification fields (2)</summary>",
  "",
  "- [SC1]",
  `  - Changes: src/file.ts, ${target}`,
  `  - Tests: ${target}`,
  '  - Check: `node -e "process.exit(0)"`',
  "  - Evidence: check",
  "- [SC2]",
  "  - Changes: src/other.ts, tests/other.test.ts",
  "  - Tests: tests/other.test.ts",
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

export type Repo = Awaited<ReturnType<typeof toolkitRepo>>;

// Each call gets its own copy of one build per argument list.
const integratedState = snapshot(
  "test-cleanup-integrated",
  async (verify: boolean, plan: string) => {
    const r = await toolkitRepo(plan);

    await r.level();

    const made = await r.run(["worktree", "create", "T1"]);

    assert.equal(made.output.ok, true, JSON.stringify(made));

    const { path: writerRel } = narrow(made.value, withFields({ path: text }));

    const writer = path.join(r.session, writerRel);

    fs.mkdirSync(path.join(writer, "tests"), { recursive: true });
    fs.writeFileSync(path.join(writer, target), "step\n");

    if (verify) {
      const landed = await r.run(["worktree", "land", "T1"]);

      assert.equal(landed.exit, 0, JSON.stringify(landed.output));

      const checked = await r.run(["check", "run"]);

      assert.equal(checked.output.ok, true);

      return { r };
    }

    // Only the submit and integrate steps of `worktree land` run, so the session holds no check evidence.
    const step = async (handler: typeof submit) => {
      const result = await r.run(
        ["worktree", "land", "T1"],
        undefined,
        true,
        undefined,
        { handler }
      );

      assert.equal(result.exit, 0, JSON.stringify(result.output));
    };

    await step(submit);
    await step(integrate);

    return { r };
  }
);

export const integrated = async (verify = true, plan = source) => {
  const { r } = await integratedState(verify, plan);

  return r;
};

export const integrateTaskTwo = async (r: Repo) => {
  const made = await r.run(["worktree", "create", "T2"]);

  assert.equal(made.output.ok, true, JSON.stringify(made));

  const { path: writerRel } = narrow(made.value, withFields({ path: text }));

  const writer = path.join(r.session, writerRel);

  fs.mkdirSync(path.join(writer, "tests"), { recursive: true });
  fs.writeFileSync(path.join(writer, "src/other.ts"), "other\n");
  fs.writeFileSync(path.join(writer, "tests/other.test.ts"), "other test\n");

  const landed = await r.run(["worktree", "land", "T2"]);

  assert.equal(landed.exit, 0, JSON.stringify(landed.output));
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

export const removal = { removed: ["SC1"], deleted: 2, merged: 1 };

export const zeroCounts = { removed: [], deleted: 0, merged: 0 };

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
