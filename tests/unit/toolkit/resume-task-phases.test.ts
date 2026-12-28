import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { planOf } from "../../helpers/artifacts.ts";
import { defined } from "../../helpers/guards.ts";
import { callTool } from "../../helpers/session-call.ts";
import { resumeSession } from "./helpers/resume-session.ts";
import type { Session } from "./helpers/resume-session.ts";
import { patchManifest } from "./helpers/session.ts";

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

    await s.open();
    await setup(s);
    assert.deepEqual(await s.resume(), expected);
  });
}

const refusal = async (s: Session, ...args: string[]) => {
  const { exit, output } = await callTool(s.f, ["worktree", ...args]);

  assert.equal(exit, 4, JSON.stringify(output));

  return output.reason;
};

test("resume names the task whose landing stopped before its `done` record, and that landing finishes", async () => {
  const s = await resumeSession();

  await s.open();
  await s.launch("T1");
  await s.finish("T1");
  await s.launch("T2");
  await s.finish("T2");

  const land = ["worktree", "land", "T2", "--no-check"];

  const stopped = await callTool(s.f, land, {
    hook: () => {
      throw new Error("stopped");
    },
  });

  assert.equal(stopped.exit, 2, JSON.stringify(stopped));

  assert.deepEqual(
    await s.resume(),
    view("continue", "candidate-ready", "worktree land T2")
  );
  assert.equal(
    await refusal(s, "land", "T1", "--no-check"),
    "integration-pending"
  );

  const landed = await callTool(s.f, land);

  assert.equal(landed.exit, 0, JSON.stringify(landed));
  assert.deepEqual(
    await s.resume(),
    view("continue", "candidate-ready", "worktree land T1")
  );
});

test("a spec edit after its confirmation resumes with the refusal of the writer brief, then of the landing", async () => {
  const s = await resumeSession();
  const spec = path.join(s.f.root, "work.spec.md");

  const unconfirmed = {
    ...view("inspect", "gate-blocked", "status show"),
    evidence: "missing-confirmation",
  };

  patchManifest(s.f.session, { host: "claude" });
  await s.open();
  fs.writeFileSync(spec, "another mission");
  assert.deepEqual(await s.resume(), unconfirmed);
  assert.equal(await s.guide(), undefined);
  assert.equal(
    await refusal(s, "create", "T1", "--brief"),
    unconfirmed.evidence
  );

  fs.writeFileSync(spec, "mission");
  await s.launch("T1");
  await s.finish("T1");
  fs.writeFileSync(spec, "another mission");
  assert.deepEqual(await s.resume(), unconfirmed);
  assert.equal(
    await refusal(s, "land", "T1", "--no-check"),
    unconfirmed.evidence
  );
});

test("resume offers the next task until every task has landed, then asks for check run", async () => {
  const s = await resumeSession();

  await s.open();
  await s.launch("T1");
  await s.integrate("T1", await s.finish("T1"));

  assert.deepEqual(
    await s.resume(),
    view("continue", "task-ready", "worktree create T2"),
    "T2 starts without a check of T1"
  );
  assert.equal(await s.guide(), "references/verbs/implement.md");

  await s.launch("T2");
  await s.integrate("T2", await s.finish("T2"));

  assert.deepEqual(
    await s.resume(),
    view("continue", "checks-pending", "check run")
  );
  assert.equal(await s.guide(), "references/verbs/implement-finish.md");
});

// SECTION: integrated tasks to review
const integratedBoth = async (s: Session) => {
  await s.open();
  await s.launch("T1");
  await s.integrate("T1", await s.finish("T1"));
  await s.launch("T2");
  await s.integrate("T2", await s.finish("T2"));
};

test("resume holds a failing command until the user waives it", async () => {
  const s = await resumeSession();

  await integratedBoth(s);

  const [flaky, other] = s.plan().checks;
  const head = await s.tree(s.integration);
  await s.evidence(head, 0, [defined(other)]);
  await s.evidence(head, 1, [defined(flaky)]);

  assert.deepEqual(
    await s.resume(),
    view("continue", "checks-pending", "check run")
  );

  await s.add(
    "waiver",
    { command: defined(flaky), reason: "known flake" },
    "user",
    "skip the flaky command"
  );

  assert.deepEqual(
    await s.resume(),
    view("continue", "verification-pending", "brief verifier")
  );
});

test("resume asks for verification of the checked tree, then for a review while the verifier is out", async () => {
  const s = await resumeSession();

  await integratedBoth(s);

  await s.evidence(await s.tree(s.integration));

  const verify = view("continue", "verification-pending", "brief verifier");
  assert.deepEqual(await s.resume(), verify);

  // The checks passed on the committed tree, not on the edited one.
  const stray = path.join(s.integration, "stray.txt");
  fs.writeFileSync(stray, "uncommitted\n");
  assert.deepEqual(
    await s.resume(),
    view("continue", "checks-pending", "check run")
  );
  fs.rmSync(stray);

  // The verifier is out: the review starts without its record.
  await s.add("integrate", {
    phase: "verification-brief",
    cycle: 1,
    briefs: [".state/briefs/verifier.md"],
  });
  assert.deepEqual(
    await s.resume(),
    view("review", "review-pending", "review run")
  );
});

test("the baseline is complete once every plan command has a recorded run, failed ones included", async () => {
  const s = await resumeSession();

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
});

test("a moved caller owes a new baseline only while the checkout holds no commit of its own", async () => {
  const s = await resumeSession();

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
});

test("a task waits for its prerequisites, before and after a checkout exists", async () => {
  const s = await resumeSession(
    planOf(
      [
        {
          id: "T2",
          title: "Dependent",
          prerequisites: "T1",
          criteria: ["SC2"],
          files: ["[MODIFY] src/other.ts"],
        },
        {
          id: "T1",
          title: "File",
          criteria: ["SC1"],
          files: ["[MODIFY] src/file.ts"],
        },
      ],
      {
        checks: [],
        criteria: [
          { id: "SC1", title: "File works", evidence: "review" },
          { id: "SC2", title: "Dependent works", evidence: "review" },
        ],
      }
    )
  );

  const ready = view("continue", "task-ready", "worktree create T1");

  assert.deepEqual(await s.resume(), ready);
  await s.open();
  assert.deepEqual(await s.resume(), ready);
});
