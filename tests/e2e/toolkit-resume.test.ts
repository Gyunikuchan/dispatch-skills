import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import type { JsonValue } from "../../skills/dispatch/scripts/lib/json.ts";
import { storedTable } from "../../skills/dispatch/scripts/toolkit/claim-table.ts";
import {
  appendRecords,
  foldLedger,
} from "../../skills/dispatch/scripts/toolkit/ledger.ts";
import {
  defined,
  narrow,
  optional,
  text,
  withFields,
} from "../helpers/guards.ts";
import { toolkitRepo } from "./helpers/toolkit-repo.ts";

type Repo = Awaited<ReturnType<typeof toolkitRepo>>;

const exitOf = async (r: Repo, args: string[]) => {
  const result = await r.run(args);

  return result.exit;
};

const resumeGuard = withFields({
  next: text,
  reason: text,
  action: text,
  cleanup: optional(text),
  round: optional(text),
  evidence: optional(text),
});

const resume = async (r: Repo) => {
  const status = await r.run(["status", "show", "--resume"]);

  assert.equal(status.exit, 0, JSON.stringify(status.output));

  return narrow(status.value, resumeGuard);
};

const resumePlan = [
  "# Work",
  "",
  "## Task Map",
  "| ID | Title | Outcome | Prerequisites | Criteria |",
  "| --- | --- | --- | --- | --- |",
  "| T1 | File | Works | none | SC1 |",
  "",
  "## Proposed Changes",
  "### T1 — File",
  "#### [MODIFY] src/file.ts",
  "- Purpose: implements file.",
  "",
  "## Success Criteria",
  "",
  "- [SC1] File works",
  "",
  "<details>",
  "<summary>Verification fields (1)</summary>",
  "",
  "- [SC1]",
  "  - Changes: src/file.ts",
  "  - Check: `node -e \"const fs=require('node:fs');process.exit(fs.readFileSync('src/file.ts','utf8').includes('fail-sc1')?1:0)\"`",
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

const createdPath = (value: JsonValue | null) =>
  narrow(defined(value), withFields({ path: text })).path;

describe("status show --resume across implementation phases", () => {
  // NOTE: the writer, conflict, abandon and T2 task-phase routes are unit cases (resume-task-phases.test.ts); this run keeps the routes that read real Git trees.
  it("routes the real-tree check, verification, and cleanup phases of an open integration with their actions", async () => {
    const r = await toolkitRepo(resumePlan);

    try {
      await r.level();

      // Baseline check opens integration while the task remains unlaunched.
      const baseline = await r.run(["check", "run"]);
      assert.equal(baseline.exit, 0);
      assert.deepEqual(await resume(r), {
        next: "continue",
        reason: "task-ready",
        action: "worktree create T1",
        cleanup: "unbound",
      });

      const created = await r.run(["worktree", "create", "T1"]);
      assert.equal(created.exit, 0);
      const wt = path.join(r.session, createdPath(created.value));

      assert.deepEqual(await resume(r), {
        next: "inspect",
        reason: "writer-open",
        action: "writer T1",
        cleanup: "unbound",
      });

      // The only task integrates with a failing check, so the tree-wide run is due until a repair passes it.
      fs.writeFileSync(path.join(wt, "src/file.ts"), "fail-sc1\n");
      const landed = await r.run(["worktree", "land", "T1"]);
      assert.equal(landed.output.reason, "checks-failed");

      const checksPending = {
        next: "continue",
        reason: "checks-pending",
        action: "check run",
        cleanup: "unbound",
      };

      assert.deepEqual(await resume(r), checksPending);

      const failedCheck = await r.run(["check", "run"]);
      assert.equal(failedCheck.output.ok, false);
      assert.deepEqual(await resume(r), checksPending);

      fs.writeFileSync(path.join(r.integration, "src/file.ts"), "ok-sc1\n");
      assert.equal(
        await exitOf(r, ["worktree", "commit", "--reason", "repair sc1"]),
        0
      );
      assert.deepEqual(await resume(r), checksPending);

      assert.equal(await exitOf(r, ["check", "run"]), 0);
      assert.deepEqual(await resume(r), {
        next: "continue",
        reason: "verification-pending",
        action: "brief verifier",
        cleanup: "unbound",
      });

      // Two verification cycles store their rows; routing reads the latest record as before.
      const head = r.git(["rev-parse", "HEAD"], r.integration);
      fs.mkdirSync(path.join(r.session, "verification"), { recursive: true });

      for (const [name, body] of [
        ["report.txt", "# Report"],
        ["check.txt", "ok"],
        [
          "claims-1.json",
          JSON.stringify({
            rows: [
              {
                id: "C1",
                req: "REQ-1",
                claim: "file works",
                grade: "inspected",
                source: ["src/file.ts"],
              },
            ],
          }),
        ],
        [
          "claims-2.json",
          JSON.stringify({
            rows: [
              {
                id: "C2",
                req: "REQ-2",
                claim: "other works",
                grade: "tested",
                evidence: ["verification/check.txt"],
                source: ["src/file.ts"],
              },
            ],
          }),
        ],
      ] as const) {
        fs.writeFileSync(path.join(r.session, "verification", name), body);
      }

      for (const cycle of [1, 2]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- cycle two carries the stored table of cycle one
        await appendRecords(
          r.session,
          {
            kind: "integrate",
            by: "orchestrator",
            data: {
              phase: "verification",
              cycle,
              outcome: "partial",
              head,
              reason: "verified",
              open: [],
              report: "verification/report.txt",
              claims: [`verification/claims-${cycle}.json`],
            },
          },
          r.deps
        );
      }

      const stored = defined(
        foldLedger(r.session).records.findLast(
          (row) => row.data.phase === "verification"
        )
      );

      assert.deepEqual(
        storedTable(stored.data).rows.map(({ id, cycle }) => `${id}@${cycle}`),
        ["C1@1", "C2@2"]
      );
      assert.deepEqual(await resume(r), {
        next: "continue",
        reason: "cleanup-pending",
        action: "test-cleanup",
        cleanup: "unbound",
      });

      // Cleanup commit moves HEAD, keeping cleanup=checkpoint while requiring a fresh check run.
      fs.mkdirSync(path.join(r.integration, "tests"), { recursive: true });
      fs.writeFileSync(
        path.join(r.integration, "tests/cleaned.test.ts"),
        "cleaned\n"
      );
      assert.equal(
        await exitOf(r, [
          "worktree",
          "commit",
          "--reason",
          "clean redundant tests",
          "--test-cleanup-json",
          JSON.stringify({ removed: [], deleted: 1, merged: 0 }),
        ]),
        0
      );
      assert.deepEqual(await resume(r), {
        next: "continue",
        reason: "checks-pending",
        action: "check run",
        cleanup: "checkpoint",
      });

      assert.equal(await exitOf(r, ["check", "run"]), 0);
      assert.deepEqual(await resume(r), {
        next: "review",
        reason: "review-pending",
        action: "review run",
        cleanup: "checkpoint",
      });
    } finally {
      r.cleanup();
    }
  });
});
