import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { checks } from "../../../skills/dispatch/scripts/toolkit/plan-view.ts";
import { defined } from "../../helpers/guards.ts";
import { resumeSession } from "./helpers/resume-session.ts";
import type { Session } from "./helpers/resume-session.ts";

const view = (
  next: string,
  reason: string,
  action: string,
  cleanup = "unbound"
) => ({ next, reason, action, cleanup });

const phaseRows: [
  string,
  (s: Session) => Promise<void>,
  ReturnType<typeof view>,
][] = [
  [
    "a task that no writer launched is task-ready",
    async () => {},
    view("continue", "task-ready", "worktree create T1"),
  ],
  [
    "a launched writer that made no change is writer-open",
    async (s) => {
      await s.launch("T1");
    },
    view("inspect", "writer-open", "writer T1"),
  ],
  [
    "a launched writer with an edited file is writer-open",
    async (s) => {
      const dir = await s.launch("T1");
      fs.writeFileSync(path.join(dir, "src/file.ts"), "edited\n");
    },
    view("inspect", "writer-open", "writer T1"),
  ],
  [
    "a launched writer whose worktree is gone is worktree-missing",
    async (s) => {
      await s.launch("T1", 1, false);
    },
    view("continue", "worktree-missing", "worktree create T1"),
  ],
  [
    "a finished writer whose candidate is not integrated is candidate-ready",
    async (s) => {
      await s.launch("T1");
      await s.finish("T1");
    },
    view("continue", "candidate-ready", "worktree land T1"),
  ],
  [
    "an integration that stopped on a conflict is integration-conflict",
    async (s) => {
      await s.launch("T1");
      const candidate = await s.finish("T1");
      await s.add("integrate", { phase: "started", task: "T1", candidate });
      await s.add("integrate", {
        phase: "conflict",
        task: "T1",
        paths: ["src/file.ts"],
      });
    },
    view("inspect", "integration-conflict", "worktree continue T1"),
  ],
  [
    "an aborted conflict is integration-abandoned",
    async (s) => {
      await s.launch("T1");
      const candidate = await s.finish("T1");
      await s.add("integrate", { phase: "started", task: "T1", candidate });
      await s.add("integrate", {
        phase: "conflict",
        task: "T1",
        paths: ["src/file.ts"],
      });
      await s.add("integrate", {
        phase: "abandoned",
        task: "T1",
        candidate,
        reason: "abort conflict",
      });
    },
    view("inspect", "integration-abandoned", "worktree create T1"),
  ],
  [
    "an abandoned launch is task-ready again",
    async (s) => {
      await s.launch("T1");
      await s.add("writer", {
        phase: "abandoned",
        task: "T1",
        launch: 1,
        reason: "retry launch",
      });
    },
    view("continue", "task-ready", "worktree create T1"),
  ],
  [
    "a relaunch after an abandoned launch is writer-open, not task-ready",
    async (s) => {
      await s.launch("T1");
      await s.add("writer", {
        phase: "abandoned",
        task: "T1",
        launch: 1,
        reason: "retry launch",
      });
      await s.launch("T1", 2);
    },
    view("inspect", "writer-open", "writer T1"),
  ],
];

for (const [name, setup, expected] of phaseRows) {
  test(`resume routes ${name}`, async () => {
    const s = await resumeSession();

    try {
      await s.open();
      await setup(s);
      assert.deepEqual(await s.resume(), expected);
    } finally {
      s.f.cleanup();
    }
  });
}

test("resume asks for the task check of an integrated task until a passing run follows the integration", async () => {
  const s = await resumeSession();

  try {
    await s.open();
    await s.launch("T1");
    await s.integrate("T1", await s.finish("T1"));
    const head = await s.tree(s.integration);

    const pending = view(
      "inspect",
      "task-check-pending",
      "check run --task T1"
    );

    assert.deepEqual(await s.resume(), pending);

    await s.evidence(head, 1, ["SC1"]);
    assert.deepEqual(await s.resume(), pending, "a failed run is no proof");

    await s.evidence(head, 0, ["SC1"]);
    assert.deepEqual(
      await s.resume(),
      view("continue", "task-ready", "worktree create T2"),
      "T2 starts once T1 is integrated and checked"
    );
  } finally {
    s.f.cleanup();
  }
});

test("resume keeps asking for a task check that predates the integration", async () => {
  const s = await resumeSession();

  try {
    await s.open();
    await s.evidence(await s.tree(s.integration), 0, ["SC1"]);
    await s.launch("T1");
    await s.integrate("T1", await s.finish("T1"));

    assert.deepEqual(
      await s.resume(),
      view("inspect", "task-check-pending", "check run --task T1")
    );
  } finally {
    s.f.cleanup();
  }
});

// SECTION: integrated tasks to review
const integratedBoth = async (s: Session) => {
  await s.open();
  await s.launch("T1");
  await s.integrate("T1", await s.finish("T1"));
  await s.evidence(await s.tree(s.integration), 0, ["SC1"]);
  await s.launch("T2");
  await s.integrate("T2", await s.finish("T2"));
};

test("resume walks checks, verification, cleanup and review once every task is integrated", async () => {
  const s = await resumeSession();

  try {
    await integratedBoth(s);

    // The task checks of T2 ran on an earlier tree, so the tree-wide run is still due.
    await s.evidence(await s.tree(s.integration), 0, ["SC2"]);
    await s.add("evidence", {
      criterion: "SC1",
      commandDigest: defined(
        checks(s.plan()).find((check) => check.criterion === "SC1")
      ).commandDigest,
      tree: "0".repeat(40),
      clean: true,
      before: "0".repeat(40),
      after: "0".repeat(40),
      exit: 0,
      path: ".state/evidence/stale.json",
    });
    assert.deepEqual(
      await s.resume(),
      view("continue", "checks-pending", "check run")
    );

    const head = await s.tree(s.integration);
    await s.evidence(head);
    assert.deepEqual(
      await s.resume(),
      view("continue", "verification-pending", "brief verifier")
    );

    const commit = await s.git.run(["git", "rev-parse", "HEAD"], {
      cwd: s.integration,
    });

    fs.mkdirSync(path.join(s.f.session, "verification"), { recursive: true });
    fs.writeFileSync(path.join(s.f.session, "verification/report.txt"), "# R");
    fs.writeFileSync(
      path.join(s.f.session, "verification/claims.json"),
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
      })
    );
    await s.add(
      "integrate",
      {
        phase: "verification",
        cycle: 1,
        outcome: "partial",
        head: commit.stdout.trim(),
        reason: "verified",
        open: [],
        report: "verification/report.txt",
        claims: ["verification/claims.json"],
      },
      "orchestrator"
    );
    assert.deepEqual(
      await s.resume(),
      view("continue", "cleanup-pending", "test-cleanup")
    );

    // A cleanup commit moves HEAD, so its checkpoint holds while the checks run again.
    fs.mkdirSync(path.join(s.integration, "tests"), { recursive: true });
    fs.writeFileSync(path.join(s.integration, "tests/a.test.ts"), "kept\n");
    const to = s.git.commit(s.integration, "cleanup");
    await s.add("integrate", {
      phase: "test-cleanup",
      from: commit.stdout.trim(),
      fromTree: head,
      to,
      removed: [],
      deleted: 1,
      merged: 0,
      trees: {},
      reason: "clean redundant tests",
    });
    assert.deepEqual(
      await s.resume(),
      view("continue", "checks-pending", "check run", "checkpoint")
    );

    await s.evidence(await s.tree(s.integration));
    assert.deepEqual(
      await s.resume(),
      view("review", "review-pending", "review run", "checkpoint")
    );
  } finally {
    s.f.cleanup();
  }
});
