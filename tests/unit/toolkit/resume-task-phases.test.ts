import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import {
  launchWave,
  openLaneState,
  writeLaneManifest,
} from "../../../skills/dispatch/scripts/toolkit/cleanup-lanes.ts";
import { openingSeq } from "../../../skills/dispatch/scripts/toolkit/integration-state.ts";
import { foldLedger } from "../../../skills/dispatch/scripts/toolkit/ledger.ts";
import { defined } from "../../helpers/guards.ts";
import { dropAttemptStates } from "./helpers/lane-manifest.ts";
import { resumeSession } from "./helpers/resume-session.ts";
import type { Session } from "./helpers/resume-session.ts";

const view = (
  next: string,
  reason: string,
  action: string,
  cleanup = "unbound"
) => ({ next, reason, action, cleanup });

const untouched = () => ({
  ...view("inspect", "writer-open", "writer T1"),
  untouched: true,
});

const report = (s: Session, launch: number) => {
  const file = path.join(s.f.session, `.state/briefs/T1-${launch}.report.md`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "DONE\n");
};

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
    untouched(),
  ],
  [
    "a launched writer with only a report file is writer-open and touched",
    async (s) => {
      await s.launch("T1");
      report(s, 1);
    },
    view("inspect", "writer-open", "writer T1"),
  ],
  [
    "a launched writer with a commit is writer-open and touched",
    async (s) => {
      const dir = await s.launch("T1");
      fs.writeFileSync(path.join(dir, "src/file.ts"), "committed\n");
      s.git.commit(dir, "work");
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
      report(s, 1);
      await s.launch("T1", 2);
    },
    untouched(),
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

test("resume offers the next task until every task has landed, then asks for check run until each plan command has a pass", async () => {
  const s = await resumeSession();

  try {
    await s.open();
    await s.launch("T1");
    await s.integrate("T1", await s.finish("T1"));

    assert.deepEqual(
      await s.resume(),
      view("continue", "task-ready", "worktree create T2"),
      "T2 starts without a check of T1"
    );

    await s.launch("T2");
    await s.integrate("T2", await s.finish("T2"));

    const check = view("continue", "checks-pending", "check run");
    assert.deepEqual(await s.resume(), check);

    const head = await s.tree(s.integration);
    await s.evidence(head, 1);
    assert.deepEqual(await s.resume(), check, "a failed run is no proof");

    await s.evidence(head, 0);
    assert.deepEqual(
      await s.resume(),
      view("continue", "cleanup-pending", "test-cleanup")
    );
  } finally {
    s.f.cleanup();
  }
});

test("resume lets a waiver of one failing command pass it, and holds a second failing command that no waiver names", async () => {
  const s = await resumeSession();

  try {
    await s.open();
    await s.launch("T1");
    await s.integrate("T1", await s.finish("T1"));
    await s.launch("T2");
    await s.integrate("T2", await s.finish("T2"));

    const [flaky, other] = s.plan().checks;
    const head = await s.tree(s.integration);
    await s.evidence(head, 0, [defined(other)]);
    await s.evidence(head, 1, [defined(flaky)]);

    const check = view("continue", "checks-pending", "check run");
    assert.deepEqual(await s.resume(), check);

    await s.add(
      "waiver",
      { command: defined(flaky), reason: "known flake" },
      "user",
      "skip the flaky command"
    );

    assert.deepEqual(
      await s.resume(),
      view("continue", "cleanup-pending", "test-cleanup"),
      "the waiver excuses the failing command"
    );

    await s.evidence(head, 1, [defined(other)]);
    assert.deepEqual(
      await s.resume(),
      check,
      "a later failure of another command is not waived"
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
  await s.launch("T2");
  await s.integrate("T2", await s.finish("T2"));
};

test("resume walks checks, cleanup, verification and review once every task is integrated", async () => {
  const s = await resumeSession();

  try {
    await integratedBoth(s);

    // A pass on another tree proves nothing about the integrated one.
    await s.add("evidence", {
      command: defined(s.plan().checks[0]),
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
      view("continue", "cleanup-pending", "test-cleanup")
    );

    const commit = await s.git.run(["git", "rev-parse", "HEAD"], {
      cwd: s.integration,
    });

    // A cleanup commit moves HEAD, so its checkpoint holds while the checks run again.
    fs.mkdirSync(path.join(s.integration, "tests"), { recursive: true });
    fs.writeFileSync(path.join(s.integration, "tests/a.test.ts"), "kept\n");
    const to = s.git.commit(s.integration, "cleanup");
    await s.add("integrate", {
      phase: "test-cleanup",
      from: commit.stdout.trim(),
      fromTree: head,
      to,
      deleted: 1,
      merged: 0,
      reason: "clean redundant tests",
    });
    assert.deepEqual(
      await s.resume(),
      view("continue", "checks-pending", "check run", "checkpoint")
    );

    await s.evidence(await s.tree(s.integration));
    assert.deepEqual(
      await s.resume(),
      view("continue", "verification-pending", "brief verifier", "checkpoint")
    );

    // The verifier is out: the review starts without its record.
    await s.add("integrate", {
      phase: "verification-brief",
      cycle: 1,
      briefs: [".state/briefs/verifier.md"],
    });
    assert.deepEqual(
      await s.resume(),
      view("review", "review-pending", "review run", "checkpoint")
    );
  } finally {
    s.f.cleanup();
  }
});

// SECTION: cleanup lanes on resume

/** Both tasks integrated, checks passed and verification recorded: the session waits at `cleanup-pending`. Returns the integration HEAD. */
const atCleanup = async (s: Session) => {
  await integratedBoth(s);
  await s.evidence(await s.tree(s.integration));

  const parsed = await s.git.run(["git", "rev-parse", "HEAD"], {
    cwd: s.integration,
  });

  const commit = parsed.stdout.trim();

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
      head: commit,
      reason: "verified",
      open: [],
      report: "verification/report.txt",
      claims: ["verification/claims.json"],
    },
    "orchestrator"
  );

  return commit;
};

const said = (value: unknown) => (typeof value === "string" ? value : "");

const LANE_FOLDER = ".state/cleanup";

/** Writes a manifest of two diff lanes and the sweep whose first wave is launched. */
const launchedLanes = (s: Session, head: string) => {
  const opened = openLaneState(
    s.f.session,
    {
      openingSeq: openingSeq(foldLedger(s.f.session)),
      base: s.base,
      head,
    },
    ["L1", "L2"].map((id) => ({
      id,
      kind: "diff",
      paths: [`tests/${id}.test.ts`],
      attempts: [],
    }))
  );

  writeLaneManifest(
    s.f.session,
    launchWave(s.f.session, opened, 5, "2026-01-01T00:00:00.000Z").manifest
  );
};

const manifestFile = (s: Session) =>
  path.join(s.f.session, LANE_FOLDER, "manifest.json");

test("resume names each open cleanup lane with its handle status and diagnostic, and changes nothing", async () => {
  const s = await resumeSession();

  try {
    const head = await atCleanup(s);
    const plain = view("continue", "cleanup-pending", "test-cleanup");

    assert.deepEqual(await s.resume(), plain);

    launchedLanes(s, head);
    fs.writeFileSync(
      path.join(s.f.session, LANE_FOLDER, "L1-1.report.md"),
      "Status: DONE\n\nNo block.\n"
    );

    const before = fs
      .readdirSync(path.join(s.f.session, LANE_FOLDER))
      .toSorted();

    const stored = fs.readFileSync(manifestFile(s), "utf-8");
    const status = "open since 2026-01-01T00:00:00.000Z; confirm the handle";

    const { evidence, ...rest } = await s.resume();

    assert.deepEqual(rest, {
      ...plain,
      openLanes: [
        {
          id: "L1",
          attempt: 1,
          reportPath: path.join(s.f.session, LANE_FOLDER, "L1-1.report.md"),
          status,
          diagnostic:
            "report .state/cleanup/L1-1.report.md has no cleanup JSON block",
        },
        {
          id: "L2",
          attempt: 2,
          reportPath: path.join(s.f.session, LANE_FOLDER, "L2-2.report.md"),
          status,
        },
      ],
    });

    assert.match(
      said(evidence),
      /--lane-failed '<lane-id>@<attempt>=<reason>'.*never on age/u
    );
    assert.equal(fs.readFileSync(manifestFile(s), "utf-8"), stored);
    assert.deepEqual(
      fs.readdirSync(path.join(s.f.session, LANE_FOLDER)).toSorted(),
      before
    );

    // Every attempt settled by a valid report leaves nothing open.
    for (const name of ["L1-1", "L2-2"]) {
      fs.writeFileSync(
        path.join(s.f.session, LANE_FOLDER, `${name}.report.md`),
        'Status: DONE\n\n```json\n{"deleted":0,"merged":0}\n```\n'
      );
    }

    assert.deepEqual(await s.resume(), plain);
  } finally {
    s.f.cleanup();
  }
});

test("resume names an unreadable lane manifest without deleting it and shows no lane state for a missing one", async () => {
  const s = await resumeSession();

  try {
    const head = await atCleanup(s);

    launchedLanes(s, head);

    // A manifest of an earlier version holds attempts without a state.
    dropAttemptStates(manifestFile(s));

    const stored = fs.readFileSync(manifestFile(s), "utf-8");
    const shown = await s.resume();

    assert.equal(shown["openLanes"], undefined);
    assert.ok(
      said(shown["evidence"]).includes(path.join(s.f.session, LANE_FOLDER)),
      said(shown["evidence"])
    );
    assert.match(said(shown["evidence"]), /delete that folder/u);
    assert.equal(fs.readFileSync(manifestFile(s), "utf-8"), stored);

    fs.rmSync(path.join(s.f.session, LANE_FOLDER), { recursive: true });

    const missing = await s.resume();

    assert.equal(missing["openLanes"], undefined);
    assert.equal(missing["evidence"], undefined);
  } finally {
    s.f.cleanup();
  }
});
