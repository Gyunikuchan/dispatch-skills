import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { planOf } from "../../helpers/artifacts.ts";
import { defined } from "../../helpers/guards.ts";
import { resumeSession } from "./helpers/resume-session.ts";
import type { Session } from "./helpers/resume-session.ts";

const view = (next: string, reason: string, action: string) => ({
  next,
  reason,
  action,
});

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
    "a task that no writer launched is task-ready once the baseline has run",
    async (s) => {
      await s.evidence(await s.tree(s.integration));
    },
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
      view("continue", "verification-pending", "brief verifier")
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
      view("continue", "verification-pending", "brief verifier"),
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

test("resume walks checks, verification and review once every task is integrated, with or without a test path in the diff", async () => {
  for (const testPath of [undefined, "tests/a.test.ts"]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- each diff gets its own session
    const s = await resumeSession();

    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe one session
      await integratedBoth(s);

      if (testPath !== undefined) {
        fs.mkdirSync(path.join(s.integration, "tests"), { recursive: true });
        fs.writeFileSync(path.join(s.integration, testPath), "kept\n");
        s.git.commit(s.integration, "add a test");
      }

      // A pass on another tree proves nothing about the integrated one.
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe one session
      await s.add("evidence", {
        command: defined(s.plan().checks[0]),
        tree: "0".repeat(40),
        clean: true,
        before: "0".repeat(40),
        after: "0".repeat(40),
        exit: 0,
        path: ".state/evidence/stale.json",
      });

      const check = view("continue", "checks-pending", "check run");
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe one session
      assert.deepEqual(await s.resume(), check, testPath);

      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe one session
      await s.evidence(await s.tree(s.integration));

      const verify = view("continue", "verification-pending", "brief verifier");
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe one session
      assert.deepEqual(await s.resume(), verify, testPath);

      // The checks passed on the committed tree, not on the edited one.
      const stray = path.join(s.integration, "stray.txt");
      fs.writeFileSync(stray, "uncommitted\n");
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe one session
      assert.deepEqual(await s.resume(), check, testPath);
      fs.rmSync(stray);

      // The verifier is out: the review starts without its record.
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe one session
      await s.add("integrate", {
        phase: "verification-brief",
        cycle: 1,
        briefs: [".state/briefs/verifier.md"],
      });
      assert.deepEqual(
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential awaits build and observe one session
        await s.resume(),
        view("review", "review-pending", "review run"),
        testPath
      );
    } finally {
      s.f.cleanup();
    }
  }
});

test("the baseline is complete once every plan command has a recorded run, failed ones included", async () => {
  const s = await resumeSession();

  try {
    await s.open();
    assert.deepEqual(
      await s.resume(),
      view("continue", "baseline-pending", "check run")
    );

    await s.evidence(await s.tree(s.integration), 1);
    assert.deepEqual(
      await s.resume(),
      view("continue", "task-ready", "worktree create T1")
    );
  } finally {
    s.f.cleanup();
  }
});

test("a moved caller owes a new baseline only while the checkout holds no commit of its own", async () => {
  const s = await resumeSession();

  try {
    await s.open();
    await s.evidence(await s.tree(s.integration));
    fs.writeFileSync(path.join(s.f.root, "src/other.ts"), "moved\n");
    s.git.commit(s.f.root, "caller moves");

    assert.deepEqual(
      await s.resume(),
      view("continue", "baseline-pending", "check run")
    );

    fs.writeFileSync(path.join(s.integration, "src/file.ts"), "repair\n");
    s.git.commit(s.integration, "baseline repair");
    await s.evidence(await s.tree(s.integration));

    assert.deepEqual(
      await s.resume(),
      view("continue", "task-ready", "worktree create T1")
    );
  } finally {
    s.f.cleanup();
  }
});

test("a plan without commands goes to the first ready task before a checkout exists", async () => {
  const s = await resumeSession(
    planOf(
      [
        {
          id: "T1",
          title: "File",
          criteria: ["SC1"],
          files: ["[MODIFY] src/file.ts"],
        },
      ],
      {
        checks: [],
        criteria: [{ id: "SC1", title: "File works", evidence: "review" }],
      }
    )
  );

  try {
    assert.deepEqual(
      await s.resume(),
      view("continue", "task-ready", "worktree create T1")
    );
  } finally {
    s.f.cleanup();
  }
});
