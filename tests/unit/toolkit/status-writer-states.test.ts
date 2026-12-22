import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { main } from "../../../skills/dispatch/scripts/toolkit/cli.ts";
import {
  defined,
  flag,
  listOf,
  nullable,
  optional,
  readJson,
  text,
  withFields,
} from "../../helpers/guards.ts";
import { resumeSession } from "./helpers/resume-session.ts";
import type { Session } from "./helpers/resume-session.ts";
import { leaseNames } from "./helpers/session.ts";

const Section = withFields({
  criteria: listOf(text),
  writers: listOf(
    withFields({ task: text, state: text, untouched: optional(flag) })
  ),
  integration: withFields({
    undelivered: flag,
    pendingConflict: nullable(withFields({ task: text, paths: listOf(text) })),
    head: nullable(text),
    branch: nullable(text),
    state: text,
    closed: flag,
  }),
});

const ALL = ["SC1", "SC2", "contract"];

const status = async (s: Session) => {
  s.f.lines.length = 0;
  assert.equal(
    await main(["status", "show", "--session", s.f.session], s.f.deps),
    0
  );
  // Reading status holds no `session` lease, and none remains afterwards.
  assert.deepEqual(
    leaseNames(s.f.session).filter((n) => n === "session"),
    []
  );

  return readJson(defined(s.f.output().path), Section);
};

const criteria = async (s: Session) => {
  const view = await status(s);

  return view.criteria;
};

const undelivered = async (s: Session) => {
  const view = await status(s);

  return view.integration.undelivered;
};

const closed = async (s: Session) => {
  const view = await status(s);

  return view.integration.closed;
};

const writerOf = (view: Awaited<ReturnType<typeof status>>, task = "T1") =>
  defined(
    view.writers.find((row) => row.task === task),
    "writer"
  ).state;

test("status tracks a writer from launch to integration, and the integration head, branch and delivery", async () => {
  const s = await resumeSession();

  try {
    await s.open();
    const writer = await s.launch("T1");

    let view = await status(s);

    assert.equal(writerOf(view), "no-progress");
    assert.deepEqual(
      view.writers.map((row) => row.untouched),
      [true, undefined]
    );
    assert.equal(writerOf(view, "T2"), "unlaunched");
    assert.deepEqual(view.criteria, ALL);

    fs.writeFileSync(path.join(writer, "src/file.ts"), "changed\n");
    assert.equal(writerOf(await status(s)), "ready-to-submit");

    const candidate = await s.finish("T1");

    assert.equal(writerOf(await status(s)), "candidate-unintegrated");

    await s.integrate("T1", candidate);
    view = await status(s);
    assert.equal(writerOf(view), "integrated");
    assert.equal(view.integration.undelivered, true);
    assert.equal(view.integration.pendingConflict, null);
    assert.equal(view.integration.branch, "dispatch/test/integration");

    const rev = await s.git.run(["git", "rev-parse", "HEAD"], {
      cwd: s.integration,
    });

    assert.equal(view.integration.head, rev.stdout.trim());

    const head = view.integration.head ?? "";

    await s.add("integrate", {
      phase: "delivered",
      dest: { path: s.f.root, branch: "main" },
      from: s.base,
      source: head,
    });
    await s.add("integrate", {
      phase: "committed",
      commit: "c".repeat(40),
      source: head,
    });
    assert.equal(await undelivered(s), false);
  } finally {
    s.f.cleanup();
  }
});

test("status lists the criteria without evidence at the tested tree, and none once it holds", async () => {
  const s = await resumeSession();

  try {
    await s.open();
    const tree = await s.tree(s.integration);

    assert.deepEqual(await criteria(s), ALL);

    await s.evidence(tree);
    assert.deepEqual(await criteria(s), []);

    // An edit and an untracked file change the tested tree; restoring them restores the evidence.
    const tracked = path.join(s.integration, "src/file.ts");
    const original = fs.readFileSync(tracked);
    const extra = path.join(s.integration, "extra");

    fs.writeFileSync(extra, "extra");
    fs.writeFileSync(tracked, "dirty");
    assert.deepEqual(await criteria(s), ALL);

    fs.writeFileSync(tracked, original);
    fs.rmSync(extra);
    assert.deepEqual(await criteria(s), []);

    // A commit moves HEAD to a new tree, which the evidence does not cover.
    fs.writeFileSync(tracked, "fix\n");
    s.git.commit(s.integration, "repair");
    assert.deepEqual(await criteria(s), ALL);

    await s.evidence(await s.tree(s.integration));
    assert.deepEqual(await criteria(s), []);
  } finally {
    s.f.cleanup();
  }
});

test("status reports a missing writer worktree, a pending conflict with its task and paths, a missing integration and a closed one", async () => {
  const s = await resumeSession();

  try {
    await s.open();
    await s.launch("T1", 1, false);
    assert.equal(writerOf(await status(s)), "missing-worktree");

    await s.launch("T1", 2);
    const candidate = await s.finish("T1", 2);

    await s.add("integrate", { phase: "started", task: "T1", candidate });
    await s.add("integrate", {
      phase: "conflict",
      task: "T1",
      paths: ["src/file.ts"],
    });

    const conflicted = await status(s);

    const pending = defined(conflicted.integration.pendingConflict);

    assert.equal(pending.task, "T1");
    assert.deepEqual(pending.paths, ["src/file.ts"]);

    fs.rmSync(s.integration, { recursive: true, force: true });

    const missing = await status(s);

    assert.equal(missing.integration.state, "missing");
    assert.deepEqual(missing.criteria, ALL);

    await s.add("integrate", { phase: "closed", reason: "done" });
    assert.equal(await closed(s), true);
  } finally {
    s.f.cleanup();
  }
});

test("worktree create restores a writer checkout that was removed from disk", async () => {
  const s = await resumeSession();

  try {
    await s.open();
    const writer = await s.launch("T1");

    fs.rmSync(writer, { recursive: true, force: true });
    assert.equal(writerOf(await status(s)), "missing-worktree");

    s.f.lines.length = 0;
    assert.equal(
      await main(
        ["worktree", "create", "T1", "--session", s.f.session],
        s.f.deps
      ),
      0
    );
    assert.ok(fs.existsSync(path.join(writer, "src/file.ts")));
    assert.equal(writerOf(await status(s)), "no-progress");
  } finally {
    s.f.cleanup();
  }
});

test("check run restores a delivered integration checkout that was removed and records evidence for every criterion", async () => {
  const s = await resumeSession();

  try {
    await s.open();
    await s.launch("T1");

    const candidate = await s.finish("T1");

    await s.integrate("T1", candidate);

    const head = await s.git.run(["git", "rev-parse", "HEAD"], {
      cwd: s.integration,
    });

    // Git keeps the integration branch when the checkout directory goes.
    await s.git.run(
      ["git", "branch", "dispatch/test/integration", head.stdout.trim()],
      { cwd: s.f.root }
    );
    fs.rmSync(s.integration, { recursive: true, force: true });

    const missing = await status(s);

    assert.equal(missing.integration.state, "missing");
    assert.deepEqual(missing.criteria, ALL);

    // The model holds Git only, so each plan command passes through a shell stub.
    const gitRun = s.f.deps.run;

    s.f.deps.run = async (argv, options) =>
      argv[0] === "git"
        ? await gitRun(argv, options)
        : { exit: 0, stdout: "", stderr: "" };

    s.f.lines.length = 0;
    assert.equal(
      await main(["check", "run", "--session", s.f.session], s.f.deps),
      0,
      s.f.lines.join("\n")
    );
    assert.ok(fs.existsSync(path.join(s.integration, "src/file.ts")));

    const restored = await status(s);

    assert.equal(restored.integration.state, "present");
    assert.deepEqual(restored.criteria, []);
  } finally {
    s.f.cleanup();
  }
});
