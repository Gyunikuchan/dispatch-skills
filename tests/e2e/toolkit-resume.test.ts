import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { main as entryMain } from "../../skills/dispatch/scripts/dispatch.ts";
import type { JsonValue } from "../../skills/dispatch/scripts/lib/json.ts";
import { storedTable } from "../../skills/dispatch/scripts/toolkit/claim-table.ts";
import {
  appendRecords,
  currentHashes,
  foldLedger,
} from "../../skills/dispatch/scripts/toolkit/ledger.ts";
import { nodeDeps } from "../../skills/dispatch/scripts/toolkit/node-deps.ts";
import { latest } from "../../skills/dispatch/scripts/toolkit/records.ts";
import { submit } from "../../skills/dispatch/scripts/toolkit/writers.ts";
import {
  defined,
  narrow,
  optional,
  text,
  withFields,
} from "../helpers/guards.ts";
import { DELIVER, toolkitRepo } from "./helpers/toolkit-repo.ts";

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

const dependentPlan = [
  "# Work",
  "",
  "## Task Map",
  "| ID | Title | Outcome | Prerequisites | Criteria |",
  "| --- | --- | --- | --- | --- |",
  "| T1 | File | Works | none | SC1 |",
  "| T2 | Other | Works | T1 | SC2 |",
  "",
  "## Proposed Changes",
  "### T1 — File",
  "#### [MODIFY] src/file.ts",
  "- Purpose: implements file.",
  "",
  "### T2 — Other",
  "#### [MODIFY] src/other.ts",
  "- Purpose: implements other.",
  "",
  "## Success Criteria",
  "- [SC1] File works",
  "  - Changes: src/file.ts",
  "  - Check: `node -e \"const fs=require('node:fs');process.exit(fs.readFileSync('src/file.ts','utf8').includes('fail-sc1')?1:0)\"`",
  "  - Evidence: check",
  "- [SC2] Other works",
  "  - Changes: src/other.ts",
  "  - Check: `node -e \"const fs=require('node:fs');process.exit(fs.readFileSync('src/other.ts','utf8').includes('fail-sc2')?1:0)\"`",
  "  - Evidence: check",
  "",
  "## Verification Plan",
  "### Automated Tests",
  "- `node -e \"process.stdout.write('contract')\"`",
  "",
].join("\n");

const createdPath = (value: JsonValue | null) =>
  narrow(defined(value), withFields({ path: text })).path;

describe("status show --resume across implementation phases", () => {
  it("routes every open-integration writer, check, verification, and cleanup phase with its action", async () => {
    const r = await toolkitRepo(dependentPlan, {
      "src/other.ts": "initial other\n",
    });

    try {
      await r.level();

      // Baseline check opens integration while both tasks remain unlaunched.
      const baseline = await r.run(["check", "run"]);
      assert.equal(baseline.exit, 0);
      assert.deepEqual(await resume(r), {
        next: "continue",
        reason: "task-ready",
        action: "worktree create T1",
        cleanup: "unbound",
      });

      const created1 = await r.run(["worktree", "create", "T1"]);
      assert.equal(created1.exit, 0);
      const wt1 = path.join(r.session, createdPath(created1.value));

      assert.deepEqual(await resume(r), {
        next: "inspect",
        reason: "writer-open",
        action: "writer T1",
        cleanup: "unbound",
      });

      // Missing worktree before submit routes to worktree create.
      fs.rmSync(wt1, { recursive: true, force: true });
      assert.deepEqual(await resume(r), {
        next: "continue",
        reason: "worktree-missing",
        action: "worktree create T1",
        cleanup: "unbound",
      });

      const restored1 = await r.run(["worktree", "create", "T1"]);
      assert.equal(restored1.exit, 0);

      fs.writeFileSync(path.join(wt1, "src/file.ts"), "writer-1\n");
      assert.deepEqual(await resume(r), {
        next: "inspect",
        reason: "writer-open",
        action: "writer T1",
        cleanup: "unbound",
      });

      // The submit step alone leaves the candidate ready for the land rerun.
      const submitted = await r.run(
        ["worktree", "land", "T1"],
        undefined,
        true,
        undefined,
        { handler: submit }
      );

      assert.equal(submitted.exit, 0, JSON.stringify(submitted.output));
      assert.deepEqual(await resume(r), {
        next: "continue",
        reason: "candidate-ready",
        action: "worktree land T1",
        cleanup: "unbound",
      });

      // Conflict in integration routes to worktree continue.
      fs.writeFileSync(
        path.join(r.integration, "src/file.ts"),
        "integration\n"
      );
      assert.equal(
        await exitOf(r, ["worktree", "commit", "--reason", "conflict"]),
        0
      );
      const conflicted = await r.run(["worktree", "land", "T1"]);
      assert.equal(conflicted.output.reason, "conflict");
      assert.deepEqual(await resume(r), {
        next: "inspect",
        reason: "integration-conflict",
        action: "worktree continue T1",
        cleanup: "unbound",
      });

      // Aborting conflicted integration routes to worktree create.
      assert.equal(
        await exitOf(r, [
          "worktree",
          "abort",
          "T1",
          "--reason",
          "abort conflict",
        ]),
        0
      );
      assert.deepEqual(await resume(r), {
        next: "inspect",
        reason: "integration-abandoned",
        action: "worktree create T1",
        cleanup: "unbound",
      });

      // Relaunch, abandon, then relaunch again: open launch must report writer-open, not task-ready.
      const created2 = await r.run(["worktree", "create", "T1"]);
      assert.equal(created2.exit, 0);
      assert.equal(
        await exitOf(r, [
          "worktree",
          "abandon",
          "T1",
          "--reason",
          "retry launch",
        ]),
        0
      );
      assert.deepEqual(await resume(r), {
        next: "continue",
        reason: "task-ready",
        action: "worktree create T1",
        cleanup: "unbound",
      });

      const created3 = await r.run(["worktree", "create", "T1"]);
      assert.equal(created3.exit, 0);
      const wt3 = path.join(r.session, createdPath(created3.value));
      assert.deepEqual(await resume(r), {
        next: "inspect",
        reason: "writer-open",
        action: "writer T1",
        cleanup: "unbound",
      });

      // Land T1 with a failing task check, then verify task-check-pending after the land check step and after check run.
      fs.writeFileSync(path.join(wt3, "src/file.ts"), "fail-sc1\n");
      const landedT1 = await r.run(["worktree", "land", "T1"]);
      assert.equal(landedT1.output.reason, "checks-failed");
      assert.deepEqual(await resume(r), {
        next: "inspect",
        reason: "task-check-pending",
        action: "check run --task T1",
        cleanup: "unbound",
      });

      const failedTaskCheck = await r.run(["check", "run", "--task", "T1"]);
      assert.equal(failedTaskCheck.output.ok, false);
      assert.deepEqual(await resume(r), {
        next: "inspect",
        reason: "task-check-pending",
        action: "check run --task T1",
        cleanup: "unbound",
      });

      fs.writeFileSync(path.join(r.integration, "src/file.ts"), "ok-sc1\n");
      assert.equal(
        await exitOf(r, ["worktree", "commit", "--reason", "repair sc1"]),
        0
      );
      assert.equal(await exitOf(r, ["check", "run", "--task", "T1"]), 0);

      // Dependent task T2 becomes task-ready once prerequisite T1 is integrated and checked.
      assert.deepEqual(await resume(r), {
        next: "continue",
        reason: "task-ready",
        action: "worktree create T2",
        cleanup: "unbound",
      });

      const createdT2 = await r.run(["worktree", "create", "T2"]);
      assert.equal(createdT2.exit, 0);
      const wtT2 = path.join(r.session, createdPath(createdT2.value));
      fs.writeFileSync(path.join(wtT2, "src/other.ts"), "fail-sc2\n");
      const landedT2 = await r.run(["worktree", "land", "T2"]);
      assert.equal(landedT2.output.reason, "checks-failed");

      const failedAll = await r.run(["check", "run"]);
      assert.equal(failedAll.output.ok, false);
      assert.deepEqual(await resume(r), {
        next: "continue",
        reason: "checks-pending",
        action: "check run",
        cleanup: "unbound",
      });

      fs.writeFileSync(path.join(r.integration, "src/other.ts"), "ok-sc2\n");
      assert.equal(
        await exitOf(r, ["worktree", "commit", "--reason", "repair sc2"]),
        0
      );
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
                source: ["src/other.ts"],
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
      fs.writeFileSync(path.join(r.integration, "src/other.ts"), "cleaned\n");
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

  it("keeps checks-pending when a later task integrates on a new tree while earlier task evidence stays on the previous tree", async () => {
    const r = await toolkitRepo(dependentPlan, {
      "src/other.ts": "initial other\n",
    });

    try {
      await r.level();
      const c1 = await r.run(["worktree", "create", "T1"]);
      fs.writeFileSync(
        path.join(r.session, createdPath(c1.value), "src/file.ts"),
        "t1-ok\n"
      );
      assert.equal(await exitOf(r, ["worktree", "land", "T1"]), 0);

      const c2 = await r.run(["worktree", "create", "T2"]);
      fs.writeFileSync(
        path.join(r.session, createdPath(c2.value), "src/other.ts"),
        "t2-ok\n"
      );
      assert.equal(await exitOf(r, ["worktree", "land", "T2"]), 0);
      assert.equal(
        await exitOf(r, ["check", "run", "--criteria", "SC2,contract"]),
        0
      );

      assert.deepEqual(await resume(r), {
        next: "continue",
        reason: "checks-pending",
        action: "check run",
        cleanup: "unbound",
      });
    } finally {
      r.cleanup();
    }
  });

  it("routes delivery interruption, delivery completion, and closed-wins terminal orders", async () => {
    // Crash at deliver:after-started -> delivery-pending -> landed -> landed-then-closed
    {
      const r = await toolkitRepo();

      try {
        await r.level();
        const c1 = await r.run(["worktree", "create", "T1"]);
        fs.writeFileSync(
          path.join(r.session, createdPath(c1.value), "src/file.ts"),
          "deliver\n"
        );
        assert.equal(await exitOf(r, ["worktree", "land", "T1"]), 0);
        assert.equal(await exitOf(r, ["check", "run"]), 0);

        const crashed = await r.run(DELIVER, (at) => {
          if (at === "deliver:after-started") {
            throw new Error("simulated crash");
          }
        });

        assert.equal(crashed.exit, 2);
        assert.deepEqual(await resume(r), {
          next: "continue",
          reason: "delivery-pending",
          action: "worktree deliver",
          cleanup: "unbound",
        });

        assert.equal(await exitOf(r, DELIVER), 0);
        assert.deepEqual(await resume(r), {
          next: "continue",
          reason: "delivered",
          action: "report complete",
          cleanup: "unbound",
        });

        assert.equal(
          await exitOf(r, [
            "worktree",
            "close",
            "--reason",
            "delivered then closed",
          ]),
          0
        );
        assert.deepEqual(await resume(r), {
          next: "inspect",
          reason: "closed",
          action: "worktree cleanup",
          cleanup: "unbound",
        });
      } finally {
        r.cleanup();
      }
    }

    // landed-then-closed
    {
      const r = await toolkitRepo();

      try {
        await r.level();
        const c1 = await r.run(["worktree", "create", "T1"]);
        fs.writeFileSync(
          path.join(r.session, createdPath(c1.value), "src/file.ts"),
          "commit\n"
        );
        assert.equal(await exitOf(r, ["worktree", "land", "T1"]), 0);
        assert.equal(await exitOf(r, ["check", "run"]), 0);
        assert.equal(await exitOf(r, DELIVER), 0);
        assert.deepEqual(await resume(r), {
          next: "continue",
          reason: "delivered",
          action: "report complete",
          cleanup: "unbound",
        });
        assert.equal(
          await exitOf(r, [
            "worktree",
            "close",
            "--reason",
            "landed then closed",
          ]),
          0
        );
        assert.deepEqual(await resume(r), {
          next: "inspect",
          reason: "closed",
          action: "worktree cleanup",
          cleanup: "unbound",
        });
      } finally {
        r.cleanup();
      }
    }

    // closed-then-landed and a repeated landing after close
    {
      const r = await toolkitRepo();

      try {
        await r.level();
        const c1 = await r.run(["worktree", "create", "T1"]);
        fs.writeFileSync(
          path.join(r.session, createdPath(c1.value), "src/file.ts"),
          "close-first\n"
        );
        assert.equal(await exitOf(r, ["worktree", "land", "T1"]), 0);
        assert.equal(await exitOf(r, ["check", "run"]), 0);
        assert.equal(
          await exitOf(r, ["worktree", "close", "--reason", "close early"]),
          0
        );
        assert.equal(await exitOf(r, DELIVER), 0);
        assert.deepEqual(await resume(r), {
          next: "inspect",
          reason: "closed",
          action: "worktree cleanup",
          cleanup: "unbound",
        });

        assert.equal(await exitOf(r, DELIVER), 0);
        assert.deepEqual(await resume(r), {
          next: "inspect",
          reason: "closed",
          action: "worktree cleanup",
          cleanup: "unbound",
        });
      } finally {
        r.cleanup();
      }
    }
  });
});

const parseJsonValue: (text: string) => JsonValue = JSON.parse;

const designOf = (rows: readonly (readonly [string, string])[]) =>
  [
    "# Importer design",
    "",
    `> **Parent:** \`mission.spec.md\` · sha256:${"a".repeat(64)}`,
    "> **Decide:** none",
    "> **Risk:** med — touches ingestion",
    `> **Increments:** ${rows.length}`,
    "",
    "## At a Glance",
    "- Stage the importer.",
    "",
    "## Approach",
    "REQ-1 strategy",
    "",
    "## Architecture & Boundaries",
    "How.",
    "",
    "## Alternatives & Decisions",
    "Chosen.",
    "",
    "## Risks, Security & Operations",
    "Risks.",
    "",
    "## Increment Dependency Graph",
    "| ID | Priority | Summary | Prerequisites | Paths |",
    "| --- | --- | --- | --- | --- |",
    ...rows.map(
      ([id, prerequisites], index) =>
        `| ${id} | ${index + 1} | Step ${id} | ${prerequisites} | src/${id.toLowerCase()}.ts |`
    ),
    "",
    "## Increment Details",
    ...rows.flatMap(([id]) => [
      `### ${id} Step`,
      `- ${id} behaviour is implemented.`,
      "<details>",
      "<summary>Increment contract</summary>",
      "",
      `- Scope: src/${id.toLowerCase()}.ts`,
      "- Non-scope: other modules",
      `- Affected contracts: ${id} contract`,
      `- Validation: node --test ${id}`,
      `- Rollback boundary: revert ${id}`,
      "- Parallel safety: Safe",
      "</details>",
      "",
    ]),
    "## Final Integration",
    "Run everything.",
    "",
    "## Review Findings & Resolutions",
    "*No reviews conducted yet.*",
    "",
  ].join("\n");

describe("status show --resume on a design session", () => {
  it("lists the ready increment, then reports it active once session seed-increment seeds it", async () => {
    const root = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "design-resume-"))
    );

    fs.mkdirSync(path.join(root, ".git"));
    fs.writeFileSync(path.join(root, "mission.spec.md"), "mission");
    fs.writeFileSync(
      path.join(root, "work.design.md"),
      designOf([
        ["I01", "none"],
        ["I02", "I01"],
      ])
    );

    const lines: string[] = [];

    const deps = {
      ...nodeDeps(),
      cwd: () => root,
      stdout: (line: string) => {
        lines.push(line);
      },
    };

    const run = async (args: string[]) => {
      lines.length = 0;
      const exit = await entryMain(args, deps);

      return {
        exit,
        output: narrow(
          parseJsonValue(defined(lines.at(-1))),
          withFields({ path: optional(text) })
        ),
      };
    };

    try {
      const init = await run([
        "session",
        "init",
        "--objective",
        "Design the importer",
        "--session-id",
        "design-1",
        "--host",
        "claude",
      ]);

      const design = defined(init.output.path);

      const append = async (record: Parameters<typeof appendRecords>[1]) =>
        await appendRecords(design, record, deps);

      await append({
        kind: "bind",
        key: "bind",
        by: "tool",
        data: { spec: "mission.spec.md", design: "work.design.md" },
      });
      await append({
        kind: "level",
        key: "level",
        by: "orchestrator",
        data: { level: "medium" },
      });

      const hashes = currentHashes(root, latest(foldLedger(design), "bind"));

      await append({
        kind: "confirm",
        key: "confirm",
        by: "user",
        quote: "confirmed",
        data: { spec: defined(hashes.spec) },
      });
      await append({
        kind: "approval",
        key: "approval",
        by: "user",
        quote: "approved",
        data: { spec: defined(hashes.spec), design: defined(hashes.design) },
      });

      const resumed = async () => {
        const result = await run([
          "status",
          "show",
          "--resume",
          "--session",
          design,
        ]);

        assert.equal(result.exit, 0);

        return parseJsonValue(
          fs.readFileSync(defined(result.output.path), "utf-8")
        );
      };

      assert.deepEqual(await resumed(), {
        next: "continue",
        reason: "increment-ready",
        action: "session seed-increment",
        increments: [
          {
            id: "I01",
            state: "ready",
            action:
              "session seed-increment --design-session <session> --increment I01 --host <platform>",
          },
        ],
      });

      const seeded = await run([
        "session",
        "seed-increment",
        "--design-session",
        design,
        "--increment",
        "I01",
        "--host",
        "claude",
      ]);

      assert.equal(seeded.exit, 0);

      assert.deepEqual(await resumed(), {
        next: "inspect",
        reason: "increment-active",
        action: "brief orchestrator",
        increments: [
          {
            id: "I01",
            state: "seeded",
            action: "brief orchestrator --increment I01",
          },
        ],
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
